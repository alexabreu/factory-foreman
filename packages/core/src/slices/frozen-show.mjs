// Where a slice's show scripts live (D82): never on a branch. The test engineer
// writes them in the checkout's ignored state folder (.factory-foreman/<issue>/show/<s>/);
// slice tests --save freezes them into a media commit under slices/<s>/show/ (D66),
// kept by the App's hidden ref, and pins each by its hash in the slice record.
// Replays read them back from that commit, here or on GitHub, and refuse any
// that are missing or changed.
//
// A slice frozen before D82 has its show scripts in its tests commit, and no
// `showMedia`: those still replay from there.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { localMedia } from '../media/media.mjs'
import { Refusal } from '../errors.mjs'

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const PLAIN = /^[\w-][\w.-]*\.json$/

export const showFolder = (s) => `slices/${s}/show`
export const showDir = (ctx, s) => join(ctx.stateDir(), 'show', String(s))
export const isLegacy = (tests) => !tests?.showMedia

// The scripts waiting in the state folder: [{ name, path, key, bytes, hash }], and what's wrong with the folder.
export function draftShowScripts(ctx, s) {
  const dir = showDir(ctx, s)
  const files = []
  const problems = []
  if (!existsSync(dir)) return { dir, files, problems }
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name)
    if (!statSync(path).isFile()) { problems.push(`${path} is a folder; show scripts sit directly in ${dir}.`); continue }
    if (!PLAIN.test(name)) { problems.push(`${path} isn't a show script: name each one plainly, ending in .json (letters, digits, -, _ and .).`); continue }
    const bytes = readFileSync(path)
    files.push({ name, path, key: `${showFolder(s)}/${name}`, bytes, hash: sha256(bytes) })
  }
  return { dir, files, problems }
}

// The frozen show scripts, as [{ path, script }], and the problems that stop a replay.
export async function frozenShowScripts(ctx, slice, { cwd } = {}) {
  const tests = slice.tests ?? {}
  const scripts = []
  const problems = []
  if (isLegacy(tests)) {
    // Before D82: in the tests commit, checked against the branch by iterate.
    for (const path of Object.keys(tests.show ?? {})) {
      const r = await ctx.exec([ 'git', 'show', `${tests.commit}:${path}` ], { cwd, timeout: 60_000 })
      if (r.code !== 0) problems.push(`${path} isn't in the tests commit ${String(tests.commit).slice(0, 7)}.`)
      else scripts.push({ path, script: JSON.parse(r.stdout) })
    }
    return { scripts, problems }
  }
  const at = tests.showMedia.slice(0, 12)
  let stored = null
  for (const [ path, digest ] of Object.entries(tests.show ?? {})) {
    let bytes = localMedia(ctx, tests.showMedia, path)
    if (!bytes) {
      try {
        // Made in another checkout and never published: nothing here can read it.
        stored ??= await ctx.github().mediaStored(ctx.issue(), tests.showMedia)
        if (!stored) {
          problems.push(`Slice ${slice.n}'s frozen show scripts (media ${at}) aren't published yet: run factory-foreman slice tests ${slice.n} --save again in the checkout that froze them.`)
          break
        }
        bytes = await ctx.github().blob(tests.showMedia, path)
      } catch (error) {
        throw new Refusal(`Reading the frozen show script ${path} from GitHub failed (this needs network access): ${String(error.stderr || error.message).trim().split('\n').at(-1)}`)
      }
    }
    if (!bytes) problems.push(`${path} was frozen by slice tests in media ${at} and is gone.`)
    else if (sha256(bytes) !== digest) problems.push(`${path} was frozen by slice tests in media ${at} and has changed.`)
    else scripts.push({ path, script: JSON.parse(String(bytes)) })
  }
  return { scripts, problems }
}
