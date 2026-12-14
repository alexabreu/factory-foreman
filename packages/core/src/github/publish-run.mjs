// The publish workflow's side of publish.mjs: makes one batch of the App's writes.
// It runs with the App's installation token for the target repo as gh's login, so
// each write goes out as this login ('user' below means the App itself here).
//
// Inputs come from the environment, never from the command line:
//   REPO    the target repo, owner/name
//   REF     refs/factory-foreman/publish/<id>/batch
//   SHA     the batch blob the dispatcher stored
//   ACTOR   who dispatched the run (github.actor)
//   RUN_URL this run, for the results
import { pathToFileURL } from 'node:url'
import { CONFIG_FILE } from '../config/load.mjs'
import { sliceMergeGate } from '../slices/merge-gate.mjs'
import { issueBranch, sliceBranch } from '../slices/plan.mjs'
import { createGitHub, ghRunner } from './gh.mjs'
import { BATCH_REF, PUBLISHER, REPO, checkBatch, mediaMessage } from './publish.mjs'

const WRITE = new Set([ 'admin', 'maintain', 'write' ])
// The asynchronous merge API (the one that merges stacked PRs) is in this REST API version.
const MERGE_API = [ '-H', 'X-GitHub-Api-Version: 2026-03-10' ]
const MERGE_WAIT = 5 * 60_000

export async function publishRun({ env, run = ghRunner({ env }), log = console.log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now }) {
  const { REPO: repo, REF: ref, SHA: sha, ACTOR: actor, RUN_URL: runUrl = '' } = env
  if (!REPO.test(repo ?? '')) throw new Error('REPO isn\'t owner/name.')
  const id = BATCH_REF.exec(ref ?? '')?.[1]
  if (!id) throw new Error('REF isn\'t refs/factory-foreman/publish/<id>/batch.')
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('SHA isn\'t a full blob id.')
  if (!/^[\w-]+(\[bot\])?$/.test(actor ?? '')) throw new Error('ACTOR isn\'t a GitHub login.')
  const api = async (args, input) => JSON.parse(await run([ 'api', ...args ], input === undefined ? {} : { input: JSON.stringify(input) }))
  const github = createGitHub({ repo, run, botLogin: null })

  // Whoever dispatched the run must be able to write to the target repo themselves.
  const permission = await github.permission(actor)
  if (!WRITE.has(permission)) throw new Error(`@${actor} can't write to ${repo} (${permission}), so the App won't write there for them.`)
  // The batch is the blob the ref names now, so nobody else's batch is read.
  const at = (await api([ `repos/${repo}/git/ref/${ref.replace(/^refs\//, '')}` ])).object
  if (at?.sha !== sha || at?.type !== 'blob') throw new Error(`${ref} is at ${String(at?.type)} ${String(at?.sha).slice(0, 12)}, not blob ${sha.slice(0, 12)}.${at?.type === 'commit' ? ' An older factory-foreman stored it: update factory-foreman and run the command again.' : ''}`)
  // A batch is published once: a re-run of an old run would post its writes again.
  try {
    await run([ 'api', `repos/${repo}/git/ref/factory-foreman/publish/${id}/result` ])
    throw new Error(`Batch ${id} was already published (its result is stored); a batch isn't published twice.`)
  } catch (error) {
    if (!/HTTP 404|Not Found/.test(error.stderr ?? '')) throw error
  }
  const content = (await run([ 'api', `repos/${repo}/git/blobs/${sha}`, '--jq', '.content' ])).replace(/\s/g, '')
  const ops = checkBatch(JSON.parse(Buffer.from(content, 'base64').toString('utf8')), repo)

  // A media commit, made as the App from blobs the CLI uploaded: the same commit
  // the CLI built, or nothing. Its ref is named by it, so one already there is it.
  async function storeMedia(op) {
    const tree = await api([ '-X', 'POST', `repos/${repo}/git/trees`, '--input', '-' ], { tree: op.files.map((f) => ({ path: f.path, mode: '100644', type: 'blob', sha: f.blob })) })
    const who = { ...PUBLISHER.author, date: op.date }
    const commit = await api([ '-X', 'POST', `repos/${repo}/git/commits`, '--input', '-' ], { message: `${mediaMessage(op.issue)}\n`, tree: tree.sha, parents: [], author: who, committer: who })
    if (commit.sha !== op.commit) throw new Error(`the media commit came out as ${String(commit.sha).slice(0, 12)}, not ${op.commit.slice(0, 12)}`)
    try {
      await api([ '-X', 'POST', `repos/${repo}/git/refs`, '--input', '-' ], { ref: `refs/factory-foreman/media/${op.issue}/${op.commit}`, sha: op.commit })
    } catch (error) {
      if (!/Reference already exists/i.test(error.stderr ?? error.message)) throw error
      // Named by its commit, so one already there must hold it; anything else is someone else's.
      const there = (await api([ `repos/${repo}/git/ref/factory-foreman/media/${op.issue}/${op.commit}` ])).object?.sha
      if (there !== op.commit) throw new Error(`refs/factory-foreman/media/${op.issue}/${op.commit.slice(0, 12)} already points at ${String(there).slice(0, 12)}`, { cause: error })
    }
    return { commit: op.commit }
  }

  // A slice merge (D68): the CLI's checks, made again here as the App, so a batch
  // merges only a slice PR (not a fork's) into its issue branch, at the head that
  // was approved. The base must be the issue branch: the asynchronous merge API
  // also merges every open PR below a stacked one.
  // CI is the CLI's check alone: the App has no permission to read checks or
  // commit statuses. GitHub holds the merge to that head too.
  async function mergeSlice(op) {
    const pr = await github.pr(op.pr)
    if (pr.state !== 'OPEN') throw new Error(`#${op.pr} is ${String(pr.state).toLowerCase()}`)
    if (pr.isCrossRepository !== false) throw new Error(`#${op.pr} comes from a fork`)
    if (pr.headRefName !== sliceBranch(op.issue, op.slice) || pr.baseRefName !== issueBranch(op.issue)) throw new Error(`#${op.pr} is ${pr.headRefName} into ${pr.baseRefName}, not slice ${op.slice} of #${op.issue} into ${issueBranch(op.issue)}`)
    if (pr.headRefOid !== op.sha) throw new Error(`#${op.pr}'s head is ${String(pr.headRefOid).slice(0, 7)}, not ${op.sha.slice(0, 7)}`)
    await sliceMergeGate(github, { issue: op.issue, slice: op.slice, pr: op.pr, head: op.sha, second: await secondApprover(), ci: false })
    // Ready only once it passed: a refused merge leaves a draft a draft.
    if (pr.isDraft) await github.markReady(op.pr)
    const started = await api([ ...MERGE_API, '-X', 'PUT', `repos/${repo}/pulls/${op.pr}/merge-async`, '--input', '-' ], { sha: op.sha, merge_method: 'merge', merge_action: 'direct_merge' })
    const uuid = started?.details?.uuid
    if (started?.status === 'pending' && !/^[\w-]+$/.test(uuid ?? '')) throw new Error(`GitHub started merging #${op.pr} but gave no request id to follow; once it's merged, run the command again to record it`)
    let status = started
    const until = now() + MERGE_WAIT
    while (status?.status === 'pending' && now() < until) {
      await sleep(3000)
      // A failed read while GitHub merges isn't the merge failing: read again.
      try {
        status = await api([ ...MERGE_API, `repos/${repo}/pulls/${op.pr}/merge-async/${uuid}` ])
      } catch (error) {
        log(`Reading the merge of #${op.pr} failed; reading again: ${String(error.stderr || error.message).trim().split('\n').at(-1)}`)
      }
    }
    if (status?.status === 'enqueued' || status?.status === 'pending') throw new Error(`GitHub's merge of #${op.pr} is still ${status.status === 'enqueued' ? 'in a merge queue' : 'pending'}; once it's merged, run the command again to record it`)
    if (status?.status !== 'merged') throw new Error(`GitHub's merge of #${op.pr} ended ${status?.status ?? 'without a status'}${pr.isDraft ? ' (it was marked ready for review first)' : ''}: ${JSON.stringify(status?.details ?? {})}`)
    // Merged, and at the head that was approved.
    const after = await github.pr(op.pr)
    if (after.state !== 'MERGED' || after.headRefOid !== op.sha) throw new Error(`#${op.pr} is ${String(after.state).toLowerCase()} at ${String(after.headRefOid).slice(0, 7)} after the merge, not merged at ${op.sha.slice(0, 7)}`)
    return { merged: op.sha }
  }

  // The feature PR (D81): the issue branch into the default branch, opened as the
  // App, or the open one's title and body brought up to date. The CLI checked every
  // slice is merged; the team's review merges it, never the App.
  async function featurePr(op) {
    const head = issueBranch(op.issue)
    const base = await defaultBranch()
    const pr = await github.prForBranch(head)
    if (pr?.state === 'OPEN') {
      if (pr.baseRefName !== base) throw new Error(`#${pr.number} is ${head} into ${pr.baseRefName}, not ${base}`)
      await github.editPr(pr.number, { title: op.title, body: op.body })
      return { pr: pr.number, base, opened: false }
    }
    if (pr?.state === 'MERGED') throw new Error(`${head} was already merged (#${pr.number})`)
    return { pr: await github.createPr({ head, base, title: op.title, body: op.body, draft: false }), base, opened: true }
  }

  async function defaultBranch() {
    return (await run([ 'api', `repos/${repo}`, '--jq', '.default_branch' ])).trim()
  }

  // approvals.requireSecondApprover, from the target repo's config on its default
  // branch: not the issue branch, which any writer can push to. The App doesn't
  // resolve presets, so a config that extends one and doesn't set it here counts as
  // requiring a second approver. No config file refuses the merge.
  async function secondApprover() {
    const branch = await defaultBranch()
    let config
    try {
      const content = (await run([ 'api', `repos/${repo}/contents/${CONFIG_FILE}?ref=${encodeURIComponent(branch)}`, '--jq', '.content' ])).replace(/\s/g, '')
      config = JSON.parse(Buffer.from(content, 'base64').toString('utf8'))
    } catch (error) {
      if (/HTTP 404|Not Found/.test(error.stderr ?? '')) throw new Error(`${repo} has no ${CONFIG_FILE} on ${branch}, so the App won't merge its slices`, { cause: error })
      throw error
    }
    const set = config?.approvals?.requireSecondApprover
    return typeof set === 'boolean' ? set : (config?.extends?.length ?? 0) > 0
  }

  const results = []
  let error = null
  for (const op of ops) {
    try {
      let result = {}
      if (op.op === 'set-body') await github.setBody(op.issue, op.body, 'user')
      else if (op.op === 'comment') result = await github.comment(op.issue, op.body, 'user')
      else if (op.op === 'create-artifact') result = { artifact: await github.createArtifact(op.issue, op.name, op.body, 'user') }
      else if (op.op === 'store-media') result = await storeMedia(op)
      else if (op.op === 'merge-slice') result = await mergeSlice(op)
      else if (op.op === 'feature-pr') result = await featurePr(op)
      else await github.editArtifact(op.issue, op.artifact, op.body, 'user')
      results.push({ op: op.op, ...result })
      log(`${results.length}. ${op.op} on #${op.issue}: done`)
    } catch (failure) {
      error = `${op.op} on #${op.issue} failed: ${String(failure.stderr || failure.message).trim().split('\n').slice(-2).join(' / ')}`
      log(error)
      break
    }
  }

  // The results sit next to the batch, for the CLI to read.
  const body = { version: 1, batch: sha, actor, run: runUrl, results, ...(error ? { error } : {}) }
  const blob = await api([ '-X', 'POST', `repos/${repo}/git/blobs`, '--input', '-' ], { content: Buffer.from(JSON.stringify(body, null, 2)).toString('base64'), encoding: 'base64' })
  const tree = await api([ '-X', 'POST', `repos/${repo}/git/trees`, '--input', '-' ], { tree: [ { path: 'results.json', mode: '100644', type: 'blob', sha: blob.sha } ] })
  const commit = await api([ '-X', 'POST', `repos/${repo}/git/commits`, '--input', '-' ], { message: `factory-foreman publish ${id}: results`, tree: tree.sha, parents: [] })
  await api([ '-X', 'POST', `repos/${repo}/git/refs`, '--input', '-' ], { ref: `refs/factory-foreman/publish/${id}/result`, sha: commit.sha })
  if (error) throw new Error(error)
  return body
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  publishRun({ env: process.env }).catch((error) => {
    process.stderr.write(`::error::${error.message.replace(/[\r\n]+/g, ' ')}\n`)
    process.exitCode = 1
  })
}
