// Every GitHub call goes through `gh`, one function per call, so a change in
// gh (issue artifacts are still preview) is fixed in one place.
//
// Each write says who it is: `app` is queued for the publish workflow, which
// posts as the factory's App (publish.mjs); `user` posts as this gh login (the
// developer's, or the App's own inside the publish workflow).
import { execFile } from 'node:child_process'
import { Refusal } from '../errors.mjs'
import { uploadBlob } from './publish.mjs'

export function ghRunner({ bin = 'gh', env = process.env, cwd } = {}) {
  return (args, { input, timeout = 0 } = {}) => new Promise((resolve, reject) => {
    const childEnv = { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }
    const child = execFile(bin, args, { env: childEnv, cwd, timeout, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) {
        if (error.code === 'ENOENT') return reject(new Refusal('gh is not installed. Install it from https://cli.github.com and run gh auth login.'))
        const failure = new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${(stderr || error.message).trim()}`)
        failure.stderr = stderr
        return reject(failure)
      }
      resolve(stdout)
    })
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

// owner/repo from git@github.com:owner/repo.git or https://github.com/owner/repo(.git)
export function repoFromRemote(url) {
  return url.match(/(?:^|@|\/\/)github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1] ?? null
}

const json = (text) => (text.trim() ? JSON.parse(text) : null)

export function createGitHub({ repo, run: gh, publish = null, botLogin }) {
  // Every call publishes the App's queued writes first, so GitHub sees writes and reads in order.
  const run = async (args, options) => { if (publish) await publish.flush(); return gh(args, options) }
  // An App write is queued; it never falls through to the developer's own login.
  const app = (op) => {
    if (!publish) throw new Refusal('No publisher is set up for factory-foreman.')
    return publish.enqueue(op)
  }
  const R = [ '-R', repo ]
  let viewer

  return {
    repo,
    botLogin,

    async viewer() {
      viewer ??= (await run([ 'api', 'user', '--jq', '.login' ])).trim()
      return viewer
    },

    async permission(login) {
      try {
        return (await run([ 'api', `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`, '--jq', '.permission' ])).trim()
      } catch (error) {
        // Not a collaborator is "none"; anything else is an error, not a quiet "no".
        if (/HTTP 404|Not Found/.test(error.stderr ?? error.message)) return 'none'
        throw error
      }
    },

    // A file's bytes at a commit, or null when there is no such file there.
    // Read through the blobs API, which serves files the contents API won't (over 1 MB).
    async blob(commit, path) {
      try {
        const sha = (await run([ 'api', `repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${commit}`, '--jq', '.sha' ])).trim()
        if (!sha) return null
        const content = (await run([ 'api', `repos/${repo}/git/blobs/${sha}`, '--jq', '.content' ])).replace(/\s/g, '')
        return Buffer.from(content, 'base64')
      } catch (error) {
        if (/HTTP 404|Not Found|No commit found/i.test(error.stderr ?? error.message)) return null
        throw error
      }
    },

    // A lightweight tag at a commit, as the developer; one already there at that
    // commit is fine, one at another commit is an error.
    // An annotated tag is followed to its commit.
    async ensureTag(name, sha) {
      try {
        await run([ 'api', '-X', 'POST', `repos/${repo}/git/refs`, '-f', `ref=refs/tags/${name}`, '-f', `sha=${sha}` ])
        return
      } catch (error) {
        if (!/Reference already exists/i.test(error.stderr ?? error.message)) throw error
        let target
        try {
          target = (await run([ 'api', `repos/${repo}/git/ref/tags/${name.split('/').map(encodeURIComponent).join('/')}`, '--jq', '.object.type + " " + .object.sha' ])).trim().split(' ')
          for (let depth = 0; target[0] === 'tag' && depth < 5; depth++) target = (await run([ 'api', `repos/${repo}/git/tags/${target[1]}`, '--jq', '.object.type + " " + .object.sha' ])).trim().split(' ')
        } catch {
          throw error
        }
        if (target[1] !== sha) throw new Error(`tag ${name} already points at ${String(target[1]).slice(0, 12)}`, { cause: error })
      }
    },

    // Pull requests, for slices. Opening, merging and retargeting go out as
    // the developer; the factory's records on them as the App.
    async createPr({ head, base, title, body, draft = true }) {
      const out = await run([ 'pr', 'create', ...R, '--head', head, '--base', base, '--title', title, '--body-file', '-', ...(draft ? [ '--draft' ] : []) ], { input: body })
      const number = Number(out.trim().match(/\/pull\/(\d+)\s*$/)?.[1])
      if (!number) throw new Error(`gh pr create didn't return a pull request URL: ${out.trim()}`)
      return number
    },

    async pr(n) {
      return json(await run([ 'pr', 'view', String(n), ...R, '--json', 'number,url,state,isDraft,isCrossRepository,headRefName,headRefOid,baseRefName,author' ]))
    },

    // This repo's own pull request for a branch: an open one first, then a merged
    // one; a closed one only when there's nothing else. Forks' PRs never count.
    async prForBranch(branch) {
      const prs = (json(await run([ 'pr', 'list', ...R, '--head', branch, '--state', 'all', '--json', 'number,state,baseRefName,url,isCrossRepository' ])) ?? []).filter((p) => !p.isCrossRepository)
      return prs.find((p) => p.state === 'OPEN') ?? prs.find((p) => p.state === 'MERGED') ?? prs[0] ?? null
    },

    async prReviews(n) {
      const pages = json(await run([ 'api', '--paginate', '--slurp', `repos/${repo}/pulls/${n}/reviews?per_page=100` ])) ?? []
      return pages.flat().map((r) => ({ login: r.user?.login, type: r.user?.type, state: r.state, commit: r.commit_id, at: r.submitted_at }))
    },

    // Check runs and commit statuses at a commit.
    async checksAt(sha) {
      const runs = json(await run([ 'api', '--paginate', '--slurp', `repos/${repo}/commits/${sha}/check-runs?per_page=100` ])) ?? []
      // The combined status covers every commit status, however many pages they span.
      const status = json(await run([ 'api', `repos/${repo}/commits/${sha}/status` ])) ?? {}
      return [
        ...runs.flatMap((p) => p.check_runs ?? []).map((c) => ({ name: c.name, state: c.status === 'completed' ? c.conclusion : c.status, url: c.html_url })),
        ...(status.total_count ? [ { name: 'commit statuses', state: status.state, url: null } ] : []),
      ]
    },

    async runsFor(sha) {
      const out = json(await run([ 'api', `repos/${repo}/actions/runs?head_sha=${sha}&per_page=20` ])) ?? {}
      return (out.workflow_runs ?? []).map((r) => ({ name: r.name, url: r.html_url, state: r.status }))
    },

    // The App merges a slice PR at exactly that head (D68): the publish workflow
    // checks the approval again and marks it ready. Waits for it, so the merge is done here.
    async mergeSlice({ issue, slice, pr, sha }) {
      const merged = app({ op: 'merge-slice', issue, slice, pr, sha })
      await publish.flush()
      const result = await merged
      if (result?.merged !== sha) throw new Error(`The publish run didn't report #${pr} merged at ${sha.slice(0, 7)}.`)
      return result
    },

    // The App opens the feature PR, or updates the one it opened (D81); waits for its number.
    // The workflow reads what goes in it from the issue's records itself.
    async featurePr({ issue }) {
      const done = app({ op: 'feature-pr', issue })
      await publish.flush()
      const result = await done
      if (!Number.isInteger(result?.pr)) throw new Error(`The publish run didn't report the feature PR of #${issue}.`)
      return result
    },

    async defaultBranch() {
      return (await run([ 'api', `repos/${repo}`, '--jq', '.default_branch' ])).trim()
    },

    // Who opened a PR and, once merged, its merge commit (the REST view: an App is "<slug>[bot]", type Bot).
    async prMeta(n) {
      const p = json(await run([ 'api', `repos/${repo}/pulls/${n}` ])) ?? {}
      return { author: { login: p.user?.login ?? null, type: p.user?.type ?? null }, mergeCommit: p.merge_commit_sha ?? null }
    },

    // A branch's head commit on GitHub, or null.
    async branchHead(branch) {
      try {
        return (await run([ 'api', `repos/${repo}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`, '--jq', '.object.sha' ])).trim() || null
      } catch (error) {
        if (/HTTP 404|Not Found/.test(error.stderr ?? error.message)) return null
        throw error
      }
    },

    async editPr(n, { title, body }) {
      await run([ 'api', '-X', 'PATCH', `repos/${repo}/pulls/${n}`, '--input', '-' ], { input: JSON.stringify({ title, body }) })
    },

    async markReady(n) {
      await run([ 'pr', 'ready', String(n), ...R ])
    },

    async setPrBase(n, base) {
      await run([ 'api', '-X', 'PATCH', `repos/${repo}/pulls/${n}`, '-f', `base=${base}` ])
    },

    async addAssignee(n, login) {
      await run([ 'api', '-X', 'POST', `repos/${repo}/issues/${n}/assignees`, '-f', `assignees[]=${login}` ])
    },

    // A missing issue reads as null; gh reports it as an error.
    async issue(n) {
      try {
        return json(await run([ 'issue', 'view', String(n), ...R, '--json', 'number,title,body,url,state' ]))
      } catch (error) {
        if (/Could not resolve to an issue/i.test(error.stderr ?? '')) return null
        throw error
      }
    },

    // Fails early, before anything is posted, when this login can't publish as the App.
    async appReady() {
      if (!publish || !botLogin) throw new Refusal('No publisher is set up for factory-foreman.')
      if (!(await publish.canDispatch())) throw new Refusal(`Publishing as the App starts a workflow in ${publish.publisher.repo}, which needs write access there; @${await this.viewer()} doesn't have it. Ask its owner.`)
    },

    // Publishes the App's queued writes; the CLI calls it when a command ends.
    async flush() {
      if (publish) await publish.flush()
    },

    // Media (D66). Files go up as raw blobs from this login (no commit, no author,
    // and in no order with the App's writes, so nothing queued is published first);
    // the App makes the commit the CLI built, in the next batch.
    async uploadBlob(bytes) {
      return uploadBlob(gh, repo, bytes)
    },

    // Read with the raw login, so asking doesn't publish what's queued first.
    async mediaStored(n, commit) {
      try {
        return (await gh([ 'api', `repos/${repo}/git/ref/factory-foreman/media/${n}/${commit}`, '--jq', '.object.sha' ])).trim() === commit
      } catch (error) {
        if (/HTTP 404|Not Found/.test(error.stderr ?? error.message)) return false
        throw error
      }
    },

    storeMedia(n, { commit, date, files }) {
      return app({ op: 'store-media', issue: n, commit, date, files })
    },

    async setBody(n, body, who = 'app') {
      if (who === 'app') { app({ op: 'set-body', issue: n, body }); return }
      await run([ 'issue', 'edit', String(n), ...R, '--body-file', '-' ], { input: body })
    },

    async comments(n) {
      const pages = json(await run([ 'api', '--paginate', '--slurp', `repos/${repo}/issues/${n}/comments?per_page=100` ])) ?? []
      return pages.flat().map((c) => ({ id: c.id, login: c.user?.login, type: c.user?.type, body: c.body ?? '', createdAt: c.created_at, updatedAt: c.updated_at, url: c.html_url }))
    },

    async comment(n, body, who) {
      if (who === 'app') { app({ op: 'comment', issue: n, body }); return }
      const out = json(await run([ 'api', '-X', 'POST', `repos/${repo}/issues/${n}/comments`, '--input', '-' ], { input: JSON.stringify({ body }) }))
      return { id: out?.id, url: out?.html_url }
    },

    async artifacts(n) {
      return json(await run([ 'issue', 'artifact', 'list', String(n), ...R, '--json', 'number,name,updatedAt' ])) ?? []
    },

    // Every version, oldest first: { version, createdAt, actor, name, body }.
    async history(n, number) {
      const out = json(await run([ 'issue', 'artifact', 'view', String(n), String(number), ...R, '--json', 'number,name,versions' ]))
      const versions = [ ...(out?.versions ?? []) ].sort((a, b) => a.version - b.version)
      return { number: out?.number ?? number, name: out?.name, versions }
    },

    // A new artifact's number is needed at once, so this publishes what's queued.
    async createArtifact(n, name, body, who = 'app') {
      if (who === 'app') {
        const created = app({ op: 'create-artifact', issue: n, name, body })
        await publish.flush()
        const number = (await created)?.artifact
        if (!Number.isInteger(number)) throw new Error(`Published the ${name} artifact on #${n} but the publish run didn't report its number.`)
        return number
      }
      const out = await run([ 'issue', 'artifact', 'create', String(n), ...R, '--name', name, '--body-file', '-' ], { input: body })
      const number = Number(out.match(/\/artifacts\/(\d+)/)?.[1])
      if (number) return number
      const found = (await this.artifacts(n)).filter((a) => a.name === name).sort((a, b) => b.number - a.number)[0]
      if (!found) throw new Error(`Created the ${name} artifact on #${n} but can't find it.`)
      return found.number
    },

    async editArtifact(n, number, body, who = 'app') {
      if (who === 'app') { app({ op: 'edit-artifact', issue: n, artifact: number, body }); return }
      await run([ 'issue', 'artifact', 'edit', String(n), String(number), ...R, '--body-file', '-' ], { input: body })
    },
  }
}
