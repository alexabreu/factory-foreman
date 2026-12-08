// Publishes media (wireframes under design/, slice evidence under
// slices/<n>/iter-<k>/) to a hidden ref of the issue's repo (D66): each publish is
// one commit with no parent, holding only that folder, kept by
// refs/factory-foreman/media/<n>/<commit>. No branch, tag or release shows it, the
// issue branch never carries it, and the ref keeps it reachable for good. The
// commit is the developer's, pushed with their own git credentials, like the
// batches the App publishes from (D21); the App only posts the links. It's built
// and pushed from a bare repo of its own in the ignored state folder, so nothing is
// written to the target's .git (read-only in Codex's sandbox). Links pin the
// commit, so what a version or iteration shows never changes.
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Refusal } from '../errors.mjs'

export const mediaRef = (n, commit) => `refs/factory-foreman/media/${n}/${commit}`
export const pinnedUrl = (repo, commit, path) => `https://github.com/${repo}/blob/${commit}/${path.split('/').map(encodeURIComponent).join('/')}?raw=true`

async function git(ctx, args, what, opts = {}) {
  const result = await ctx.exec([ 'git', ...args ], { timeout: 120_000, ...opts })
  if (result.code !== 0) {
    const why = String(result.stderr).split('\n').filter((l) => l.trim() && !l.startsWith('hint:')).at(-1) ?? ''
    throw new Refusal(`${what} failed: ${why.trim()}`, { stderr: String(result.stderr) })
  }
  return result.stdout.trim()
}

// Config entries the target has and the media repo wouldn't (its own file, its
// includes, includeIf blocks that match only the target), as GIT_CONFIG_*
// environment variables for git in the media repo, so no secret shows in a
// process list.
const KEYS = '^(core\\.sshcommand|credential\\..*|http\\..*|url\\..*|user\\.signingkey|gpg\\..*|commit\\.gpgsign)$'
export async function carriedConfig(ctx, mediaDir) {
  const entries = async (args) => (await ctx.exec([ 'git', ...args, 'config', '--includes', '--null', '--get-regexp', KEYS ])).stdout.split('\0').filter(Boolean)
  const theirs = await entries([ '--git-dir', mediaDir ])
  const carried = []
  for (const entry of await entries([])) {
    const i = theirs.indexOf(entry)
    if (i === -1) carried.push(entry); else theirs.splice(i, 1)
  }
  const env = { GIT_CONFIG_COUNT: String(carried.length) }
  carried.forEach((entry, i) => { const nl = entry.indexOf('\n'); env[`GIT_CONFIG_KEY_${i}`] = entry.slice(0, nl); env[`GIT_CONFIG_VALUE_${i}`] = entry.slice(nl + 1) })
  return env
}

// A tree holding `leaf` at the folder's path: design, or slices/2/iter-1.
async function nested(mktree, parts, leaf) {
  let tree = leaf
  for (const part of [ ...parts ].reverse()) tree = await mktree([ `040000 tree ${tree}\t${part}` ])
  return tree
}

// files: [{ name, path }] (name is the file's name inside `folder`).
export async function publishMedia(ctx, { n, folder, files, message, what }) {
  const url = await git(ctx, [ 'remote', 'get-url', '--push', 'origin' ], 'Reading the origin remote')
  const repo = ctx.github().repo
  // The repo origin names, before any insteadOf rewrite of where it goes.
  const named = (await ctx.exec([ 'git', 'config', 'remote.origin.pushurl' ])).stdout.trim() || (await ctx.exec([ 'git', 'config', 'remote.origin.url' ])).stdout.trim()
  // owner/repo at the end of either URL, whatever the host: SSH aliases and ssh.github.com included.
  const tail = (u) => u.match(/[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1]?.toLowerCase()
  if (![ tail(named), tail(url) ].includes(repo.toLowerCase())) throw new Refusal(`origin pushes to ${named || url}, but this issue is on ${repo}: ${what} must live in ${repo}, where they're linked.`)
  const config = async (key) => (await ctx.exec([ 'git', 'config', key ])).stdout.trim()
  const author = { name: await config('user.name'), email: await config('user.email') }
  if (!author.name || !author.email) throw new Refusal(`Set your git user.name and user.email: the commit of ${what} is yours.`)
  const mediaDir = join(dirname(ctx.stateDir()), 'media.git')
  if (!existsSync(join(mediaDir, 'HEAD'))) await git(ctx, [ 'init', '--quiet', '--bare', mediaDir ], 'Creating the media repo')
  const configEnv = await carriedConfig(ctx, mediaDir)
  const top = await git(ctx, [ 'rev-parse', '--show-toplevel' ], 'Finding the repo root')
  const a = (args, w, opts = {}) => git(ctx, [ '--git-dir', mediaDir, ...args ], w, { cwd: top, ...opts, env: { ...ctx.env, ...configEnv, ...opts.env } })

  const mktree = async (lines) => {
    const result = await ctx.exec([ 'git', '--git-dir', mediaDir, 'mktree' ], { cwd: top, input: lines.length ? `${lines.join('\n')}\n` : '' })
    if (result.code !== 0) throw new Refusal(`Building the commit of ${what} failed: ${String(result.stderr).trim()}`)
    return result.stdout.trim()
  }
  const entries = []
  const names = new Set()
  for (const f of files) {
    if (!/^[\w.-]+$/.test(f.name) || /^\.+$/.test(f.name)) throw new Refusal(`${f.name} isn't a plain file name.`)
    if (names.has(f.name)) throw new Refusal(`Two files are both called ${f.name}; each needs its own name.`)
    names.add(f.name)
    entries.push(`100644 blob ${await a([ 'hash-object', '-w', '--', f.path ], `Storing ${f.name}`)}\t${f.name}`)
  }
  const leaf = await mktree(entries)
  const parts = folder.split('/')
  if (parts.some((p) => !/^[\w.-]+$/.test(p) || /^\.+$/.test(p))) throw new Refusal(`${folder} isn't a plain folder path.`)
  const tree = await nested(mktree, parts, leaf)
  // The same files in the same folder reuse the commit made for them before, so
  // rendering again without a change keeps every link as it was.
  const built = `refs/built/${n}/${tree}`
  let commit = (await ctx.exec([ 'git', '--git-dir', mediaDir, 'rev-parse', '--verify', '--quiet', `${built}^{commit}` ])).stdout.trim()
  if (!commit) {
    const env = { ...ctx.env, GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email }
    // Signed when the developer signs their commits.
    const sign = (await ctx.exec([ 'git', 'config', '--bool', 'commit.gpgsign' ])).stdout.trim() === 'true'
    commit = await a([ 'commit-tree', ...(sign ? [ '-S' ] : []), tree, '-m', message ], `Committing ${what}`, { env })
    await a([ 'update-ref', built, commit ], 'Recording the media commit')
  }
  const ref = mediaRef(n, commit)
  // Pushed again when reused, in case it never got there; the ref is named by its
  // own commit, so one already there holds exactly this and the push is a no-op.
  try {
    await a([ 'push', '--quiet', url, `${commit}:${ref}` ], 'push')
  } catch (error) {
    throw new Refusal(`Pushing ${what} to ${repo} failed (this needs network access and the right to push to ${repo}): ${error.message.replace(/^push failed: /, '')}`)
  }
  return { commit, ref, repo, url: (name) => pinnedUrl(repo, commit, `${folder}/${name}`) }
}
