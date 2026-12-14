// Media for an issue (D66): wireframes under design/, slice evidence under
// slices/<s>/iter-<k>/. Nothing is committed under the developer's name.
//
// buildMedia makes the commit locally, in a bare repo of its own in the ignored
// state folder (nothing is written to the target's .git, which is read-only in
// Codex's sandbox), with the App as author and committer and no parent, so its
// links are known before anything is published. publishMedia uploads its files as
// raw blobs and queues the App's store-media write, which makes that same commit on
// GitHub and keeps it by refs/factory-foreman/media/<n>/<commit>. Links pin the
// commit, so what a version or iteration shows never changes.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Refusal } from '../errors.mjs'
import { PUBLISHER, mediaMessage } from '../github/publish.mjs'

// Where an iteration's evidence sits in its media commit.
export const evidenceFolder = (s, k) => `slices/${s}/iter-${k}`
export const mediaRef = (n, commit) => `refs/factory-foreman/media/${n}/${commit}`
export const pinnedUrl = (repo, commit, path) => `https://github.com/${repo}/blob/${commit}/${path.split('/').map(encodeURIComponent).join('/')}?raw=true`
export const mediaDir = (ctx) => join(dirname(ctx.stateDir()), 'media.git')
const PLAIN = (name) => /^[\w-][\w.-]*$/.test(name)

async function git(ctx, args, what, opts = {}) {
  const result = await ctx.exec([ 'git', '--git-dir', mediaDir(ctx), ...args ], { timeout: 120_000, ...opts })
  if (result.code !== 0) throw new Refusal(`${what} failed: ${String(result.stderr).trim().split('\n').at(-1)}`, { stderr: String(result.stderr) })
  return result.stdout
}

// files: [{ name, path }] (name is the file's name inside `folder`).
export async function buildMedia(ctx, { n, folder, files }) {
  const parts = folder.split('/')
  if (!parts.every(PLAIN)) throw new Refusal(`${folder} isn't a plain folder path.`)
  const names = new Set()
  for (const f of files) {
    if (!PLAIN(f.name)) throw new Refusal(`${f.name} isn't a plain file name.`)
    if (names.has(f.name)) throw new Refusal(`Two files are both called ${f.name}; each needs its own name.`)
    names.add(f.name)
  }
  const dir = mediaDir(ctx)
  if (!existsSync(join(dir, 'HEAD'))) {
    // SHA-1 whatever the developer's default, as GitHub's blob and commit ids are.
    const made = await ctx.exec([ 'git', 'init', '--quiet', '--bare', '--object-format=sha1', dir ])
    if (made.code !== 0) throw new Refusal(`Creating the media repo failed: ${String(made.stderr).trim()}`)
  }
  const mktree = async (lines) => (await git(ctx, [ 'mktree' ], 'Building the media commit', { input: lines.length ? `${lines.join('\n')}\n` : '' })).trim()
  const entries = []
  for (const f of files) entries.push(`100644 blob ${(await git(ctx, [ 'hash-object', '-w', '--no-filters', '--', f.path ], `Storing ${f.name}`)).trim()}\t${f.name}`)
  let tree = await mktree(entries)
  for (const part of [ ...parts ].reverse()) tree = await mktree([ `040000 tree ${tree}\t${part}` ])
  // The same files in the same folder, by the same identity, reuse the commit made
  // for them before, so building them again keeps every link as it was.
  const { name, email } = PUBLISHER.author
  const who = createHash('sha1').update(`${name}\n${email}\n${mediaMessage(n)}`).digest('hex').slice(0, 12)
  const built = `refs/built/${n}/${who}/${tree}`
  const known = await ctx.exec([ 'git', '--git-dir', dir, 'rev-parse', '--verify', '--quiet', `${built}^{commit}` ])
  let commit = known.code === 0 ? known.stdout.trim() : ''
  if (!commit) {
    // To the second, as git stores it, so the App can make the same commit.
    const date = new Date(Math.floor(ctx.now().getTime() / 1000) * 1000).toISOString().replace('.000Z', 'Z')
    const env = { ...ctx.env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date }
    // Never signed: the App makes it again on GitHub, from the same fields.
    commit = (await git(ctx, [ '-c', 'i18n.commitEncoding=UTF-8', 'commit-tree', '--no-gpg-sign', tree, '-m', mediaMessage(n) ], 'Making the media commit', { env })).trim()
    await git(ctx, [ 'update-ref', built, commit ], 'Recording the media commit')
  }
  return { commit, url: (name) => pinnedUrl(ctx.github().repo, commit, `${folder}/${name}`) }
}

// A file of a media commit made in this checkout, or null.
export function localMedia(ctx, commit, path) {
  const dir = mediaDir(ctx)
  if (!existsSync(join(dir, 'HEAD'))) return null
  const result = spawnSync('git', [ '--git-dir', dir, 'cat-file', 'blob', `${commit}:${path}` ], { maxBuffer: 256 * 1024 * 1024 })
  return result.status === 0 ? result.stdout : null
}

// Uploads the commit's files and queues the App's store-media write; does nothing
// if GitHub already has it. The write goes out with the command's next batch.
export async function publishMedia(ctx, github, n, commit) {
  if (await github.mediaStored(n, commit)) return
  const dir = mediaDir(ctx)
  const head = existsSync(join(dir, 'HEAD')) ? await ctx.exec([ 'git', '--git-dir', dir, 'log', '-1', '--format=%ct%n%an <%ae>%n%cn <%ce>%n%s', commit, '--' ]) : { code: 1 }
  if (head.code !== 0) throw new Refusal(`The media at ${commit.slice(0, 12)} was made in another checkout and isn't on GitHub yet: make it again here (for wireframes, factory-foreman wireframes design).`)
  const [ seconds, author, committer, subject ] = head.stdout.split('\n')
  const app = `${PUBLISHER.author.name} <${PUBLISHER.author.email}>`
  if (author !== app || committer !== app || subject !== mediaMessage(n)) throw new Refusal(`The media at ${commit.slice(0, 12)} wasn't made for #${n} by this version of factory-foreman: make it again.`)
  const date = new Date(Number(seconds) * 1000).toISOString().replace('.000Z', 'Z')
  const files = []
  for (const line of (await git(ctx, [ 'ls-tree', '-r', '-z', commit ], 'Reading the media commit')).split('\0').filter(Boolean)) {
    const [ meta, path ] = line.split('\t')
    const blob = meta.split(' ')[2]
    const bytes = spawnSync('git', [ '--git-dir', dir, 'cat-file', 'blob', blob ], { maxBuffer: 256 * 1024 * 1024 })
    if (bytes.status !== 0) throw new Refusal(`Reading ${path} from the media commit failed.`)
    let uploaded
    try {
      uploaded = await github.uploadBlob(bytes.stdout)
    } catch (error) {
      throw new Refusal(`Uploading ${path} to ${github.repo} failed (this needs network access): ${String(error.stderr || error.message).trim().split('\n').at(-1)}`)
    }
    if (uploaded !== blob) throw new Refusal(`Uploading ${path} gave blob ${uploaded.slice(0, 12)}, not ${blob.slice(0, 12)}.`)
    files.push({ path, blob })
  }
  github.storeMedia(n, { commit, date, files })
}
