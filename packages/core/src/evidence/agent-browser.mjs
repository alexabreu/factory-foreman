// The built-in evidence provider: each frozen show script replayed with
// agent-browser against the app at the slice's base and at its head, with a
// screenshot once the page is open and after each step. At base
// the script is expected to stop early (the feature isn't there yet); at head
// it must run to the end.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exportAt } from '../slices/gate.mjs'
import { frozenShowScripts } from '../slices/frozen-show.mjs'
import { replayShowScripts } from '../slices/show.mjs'
import { Refusal } from '../errors.mjs'

// The App takes at most 100 files in one media write, and other providers'
// evidence goes in the same write; SHOTS leaves them room but doesn't reserve it.
// Past SHOTS screenshots, each script keeps only its page open and where it
// ended (its last shot: the last step, or the one that failed).
export const SHOTS = 60
export function withinBudget(results, budget = SHOTS) {
  const all = results.reduce((sum, r) => sum + (r.shots ?? []).length, 0)
  if (all <= budget) return { keep: (r) => r.shots ?? [], dropped: 0 }
  const ends = (r) => (r.shots ?? []).filter((s, i, list) => s.moment === 'open' || i === list.length - 1)
  return { keep: ends, dropped: all - results.reduce((sum, r) => sum + ends(r).length, 0) }
}

export const agentBrowserEvidence = {
  name: 'agent-browser',
  async collect({ ctx, slice, base, head, config, top, out }) {
    // As frozen (D82): from their media commit, or the tests commit before D82.
    const { scripts, problems } = await frozenShowScripts(ctx, slice, { cwd: top })
    if (problems.length) throw new Refusal(`Slice ${slice.n}'s show scripts can't be replayed:\n  - ${problems.join('\n  - ')}`, { problems })
    if (!scripts.length) return { ok: true, files: [], links: [], summary: 'no show scripts (no visual criteria)' }
    const replay = ctx.replayShow ?? replayShowScripts
    // Both sides run from clean checkouts of their commits, so nothing ignored in
    // the working tree (a stale build, a local .env) shapes what's shown. At
    // base the app may not even start: that's evidence too, not a stop.
    const work = mkdtempSync(join(tmpdir(), 'ffe-'))
    let atBase
    let atHead
    let baseNote = null
    try {
      for (const [ side, sha ] of [ [ 'base', base ], [ 'head', head ] ]) {
        const dir = join(work, side === 'base' ? 'a' : 'b')
        await exportAt(ctx, { sha, into: dir, top, packages: config.exportPackages })
        if (side === 'base') {
          try {
            atBase = await replay(ctx, { scripts, preview: config.preview, cwd: dir, shots: { dir: out, prefix: 'base' } })
          } catch (error) {
            atBase = []
            baseNote = `the app didn't run at base (${error.message})`
          }
        } else {
          atHead = await replay(ctx, { scripts, preview: config.preview, cwd: dir, shots: { dir: out, prefix: 'head' } })
        }
      }
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
    const files = []
    const { keep, dropped } = withinBudget([ ...atBase, ...atHead ])
    for (const [ side, results ] of [ [ 'before', atBase ], [ 'after', atHead ] ]) {
      for (const r of results) {
        for (const s of keep(r)) {
          files.push({ path: s.path, name: s.path.split('/').pop(), kind: 'image', label: `${r.ac} ${side} (${side === 'before' ? 'base' : 'head'}), ${s.moment === 'open' ? 'page open' : `${r.failed?.step === s.step ? 'stopped at' : 'after'} step ${s.step}: ${s.says}`}` })
        }
      }
    }
    const broken = atHead.filter((r) => !r.ok)
    return {
      ok: !broken.length,
      files,
      links: [],
      summary: `${broken.length ? `${broken.map((r) => `${r.ac} stops at step ${r.failed.step} at head: ${r.failed.error}`).join('; ')}` : `${scripts.length} show script(s) replayed at base and head${baseNote ? `; ${baseNote}` : ''}`}${dropped ? `; ${dropped} in-between step screenshot(s) left out to stay within the upload limit` : ''}`,
    }
  },
}
