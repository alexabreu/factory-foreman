// Phase 3a: slices open stacked on each other, freeze their AC tests, iterate
// through light checks, a settled review and the AC gate, and a person merges
// them once the PR is approved and CI is green. Real git with a bare origin, a
// fake GitHub, and a tiny test runner that writes JUnit, so the gate's base
// and head runs are real.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { digest } from '../src/approval/tickets.mjs'
import { main } from '../src/cli.mjs'
import { lex } from '../apm/guard/approve-guard.mjs'
import { plain } from '../apm/guard/approve-ask.mjs'
import { PUBLISHER } from '../src/github/publish.mjs'
import { DEFAULTS } from '../src/config/load.mjs'
import { acGate, asserts, classify, newTestIds, parseJUnit } from '../src/slices/gate.mjs'
import { loadProviders } from '../src/evidence/providers.mjs'
import { recordComment } from '../src/issue/records.mjs'
import { mediaDir } from '../src/media/media.mjs'
import { frozenShowScripts } from '../src/slices/frozen-show.mjs'
import { sliceRecord } from '../src/slices/state.mjs'
import { checkSettlements, namedFindings } from '../src/review/briefs.mjs'
import { acsIn, affectedSlices } from '../src/slices/plan.mjs'
import { stateDir, worktreeDraftPath } from '../src/state/local.mjs'
import { parseDraft } from '../src/steps/structure.mjs'
import { globToRegExp, matchesAny } from '../src/util/glob.mjs'
import { fakeGitHub } from './fixtures/github.mjs'

const SHAPE = `---
step: shape
base: 0
---
Readers want a counter they can add to and reset.

## Problem
There's no counter.

## Who it's for
Anyone counting things.

## Out of scope
Saving the count.

## Acceptance criteria
| ID | Criterion | Visual |
| --- | --- | --- |
| AC-1 | Adding one increases the count by one | no |
| AC-2 | Reset sets the count to zero | no |
`

const DESIGN = `---
step: design
base: 0
---
A counter module and a reset module, each tested through its exports.

## Approach
Pure functions in src/.

## Contracts
\`\`\`contract
{ "name": "counter", "testIds": ["count"], "files": ["src/counter.mjs"], "slice": 1 }
\`\`\`

\`\`\`contract
{ "name": "reset", "testIds": ["reset-button"], "files": ["src/reset.mjs"] }
\`\`\`

## Slices
1. Counter (AC-1)
   files: src/counter.mjs, src/app.mjs
2. Reset (AC-2)
   files: src/reset.mjs
`

// A test runner like any repo's: runs the files it's given, writes JUnit.
const RUNNER = `import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
const cases = []
for (const file of process.argv.slice(2)) {
  let tests
  try { tests = (await import(pathToFileURL(resolve(file)).href)).default } catch (e) { cases.push({ name: file, error: e.message }); continue }
  for (const t of tests) { if (t.skip) { cases.push({ name: t.name, file, skip: true }); continue } try { await t.run(); cases.push({ name: t.name, file }) } catch (e) { cases.push({ name: t.name, file, error: e.name + ': ' + e.message }) } }
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
mkdirSync('test-results', { recursive: true })
writeFileSync('test-results/ac.xml', '<testsuite>' + cases.map((c) => '<testcase name="' + esc(c.name) + '"' + (c.file ? ' file="' + esc(c.file) + '"' : '') + '>' + (c.error ? '<failure message="' + esc(c.error) + '"/>' : c.skip ? '<skipped/>' : '') + '</testcase>').join('') + '</testsuite>')
process.exitCode = cases.some((c) => c.error) ? 1 : 0
`

const CONFIG = {
  reviewers: { shape: [], design: [], slice: [ 'code-reviewer' ] },
  secondOpinion: null,
  tests: { ac: { files: [ 'e2e/**/*.ac.mjs' ], run: [ 'node', 'run-ac.mjs' ], cwd: '.', timeout: 60_000 }, show: { files: [ 'show/**/*.json' ] } },
  checks: { tiers: { slice: [ { name: 'syntax', run: [ 'node', '--check', 'src/app.mjs' ], when: 'changed:src/**' } ] } },
}

function developer(world, login, { isTTY = false, answer = '', config = {} } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'ff-slice-'))
  execFileSync('git', [ 'init', '-q', '-b', 'main' ], { cwd })
  let minute = 0
  const dev = { cwd, exec: null }
  const ctx = () => ({
    cwd,
    env: {},
    harness: 'terminal',
    isTTY,
    now: () => new Date(Date.parse('2026-11-10T12:00:00Z') + (minute++) * 60_000),
    config: () => ({ ...structuredClone(DEFAULTS), ...structuredClone(CONFIG), ...config }),
    issue: () => 7,
    stateDir: () => stateDir(cwd, 7),
    draftPath: (step) => worktreeDraftPath(cwd, 7, step),
    author: () => login,
    github: () => world.as(login),
    prompt: async () => answer,
    exec: async (argv, opts = {}) => {
      if (dev.exec) { const stubbed = dev.exec(argv, opts); if (stubbed) return stubbed }
      const r = spawnSync(argv[0], argv.slice(1), { cwd: opts.cwd ?? cwd, encoding: 'utf8', input: opts.input, env: { ...process.env, ...(opts.env ?? {}) }, timeout: opts.timeout })
      return { code: r.status ?? (r.error ? 127 : 1), stdout: r.stdout ?? '', stderr: r.stderr ?? String(r.error?.message ?? '') }
    },
  })
  const g = (...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
  return Object.assign(dev, { g, ctx, run: (...argv) => main(argv, ctx), dir: () => stateDir(cwd, 7) })
}

const writeDraft = (file, body) => {
  const head = readFileSync(file, 'utf8').match(/^---\n[\s\S]*?\n---\n/)[0]
  writeFileSync(file, head + body.replace(/^---\n[\s\S]*?\n---\n/, ''))
}
const put = (dev, path, text) => { mkdirSync(join(dev.cwd, path, '..'), { recursive: true }); writeFileSync(join(dev.cwd, path), text) }
const commit = (dev, message, ...paths) => { dev.g('add', '--', ...paths); dev.g('commit', '-q', '-m', message) }
const ok = (r) => { assert.equal(r.code, 0, r.err); return r }

// An issue with an approved Shape and Design, and a repo on its issue branch.
async function feature({ config = {}, shape = SHAPE, design = DESIGN, blobs = {} } = {}) {
  const world = fakeGitHub({ permissions: { ana: 'write', ben: 'write', eve: 'read' }, blobs: new Map(Object.entries(blobs)) })
  world.addIssue(7, 'Readers want a counter.')
  const remote = mkdtempSync(join(tmpdir(), 'ff-origin-'))
  execFileSync('git', [ 'init', '-q', '--bare', remote ])
  world.gitDir = remote
  const ana = developer(world, 'ana', { config })
  const ben = developer(world, 'ben', { isTTY: true, answer: 'y', config })
  ana.g('config', 'user.name', 'Ana'); ana.g('config', 'user.email', 'ana@example.com')
  put(ana, 'src/app.mjs', 'export const name = "app"\n')
  put(ana, 'run-ac.mjs', RUNNER)
  commit(ana, 'start', 'src/app.mjs', 'run-ac.mjs')
  // origin names the GitHub repo; insteadOf sends it to the bare repo standing in for GitHub.
  ana.g('remote', 'add', 'origin', 'https://github.com/owner/sandbox.git')
  ana.g('config', `url.${remote}.insteadOf`, 'https://github.com/owner/sandbox.git')
  ana.g('checkout', '-q', '-b', 'factory-foreman/7')
  ana.g('push', '-q', 'origin', 'factory-foreman/7')
  await ana.run('draft', 'shape'); writeDraft(join(ana.dir(), 'shape.md'), shape); ok(await ana.run('checkpoint', 'shape'))
  ok(await ben.run('approve', 'shape', 'v1'))
  await ana.run('draft', 'design'); writeDraft(join(ana.dir(), 'design.md'), design); ok(await ana.run('checkpoint', 'design'))
  ok(await ben.run('approve', 'design', 'v1'))
  return { world, remote, ana, ben, origin: (...a) => execFileSync('git', [ '--git-dir', remote, ...a ], { encoding: 'utf8' }).trim() }
}

const TEST_1 = `import assert from 'node:assert/strict'
import { add } from '../src/counter.mjs'
export default [ { name: 'AC-1: adding one increases the count by one', run: () => assert.equal(add(1), 2) } ]
`

async function frozenSlice1(f) {
  const { ana } = f
  ok(await ana.run('slice', 'open', '1'))
  ana.g('switch', '-q', 'factory-foreman/7-slice-1')
  put(ana, 'e2e/AC-1.ac.mjs', TEST_1)
  commit(ana, 'AC tests for slice 1', 'e2e/AC-1.ac.mjs')
  ok(await ana.run('slice', 'tests', '1', '--save'))
}

async function reviewed(dev, s) {
  const file = join(dev.cwd, '..', `findings-${s}-${Date.now()}.json`)
  writeFileSync(file, JSON.stringify({ reviewers: { 'code-reviewer': [] } }))
  return ok(await dev.run('slice', 'review', 'save', String(s), '--findings', file))
}

test('slice open cuts a stacked branch and draft PR, pinned to the approved pair, within the stack depth', async () => {
  const f = await feature()
  const { ana, world, origin } = f
  const opened = ok(await ana.run('slice', 'open', '1', '--json'))
  const one = JSON.parse(opened.out)
  assert.equal(one.branch, 'factory-foreman/7-slice-1')
  assert.equal(one.base.branch, 'factory-foreman/7')
  assert.deepEqual([ one.pinned.shape.version, one.pinned.design.version ], [ 'v1', 'v1' ])
  // The opening commit has the base's tree, so the PR starts empty.
  assert.equal(origin('rev-parse', `${one.start}^{tree}`), origin('rev-parse', 'factory-foreman/7^{tree}'))
  assert.equal(origin('rev-parse', 'refs/heads/factory-foreman/7-slice-1'), one.start)
  const pr = world.issues.get(one.pr)
  assert.deepEqual([ pr.pr.base, pr.pr.draft, pr.pr.assignees ], [ 'factory-foreman/7', true, [ 'ana' ] ])
  assert.match(pr.comments.at(-1).body, /factory-foreman:record \{"type":"slice"/)
  assert.equal(pr.comments.at(-1).login, 'foreman[bot]')
  assert.match(world.issues.get(7).body, /- \[ \] 1\. Counter \(AC-1\) — #\d+\n- \[ \] 2\. Reset \(AC-2\)/)
  // Slice 2 stacks on slice 1; a third isn't in the Design; a second open of 1 is refused.
  const two = JSON.parse(ok(await ana.run('slice', 'open', '2', '--json')).out)
  assert.equal(two.base.branch, 'factory-foreman/7-slice-1')
  assert.match((await ana.run('slice', 'open', '3')).err, /Slice 3 isn't in the approved Design/)
  assert.match((await ana.run('slice', 'open', '1')).err, /already open/)
  // Another checkout reads the slice back from its PR record.
  const other = JSON.parse(ok(await f.ben.run('slice', 'list', '--json')).out)
  assert.deepEqual([ other['1'].branch, other['2'].base.branch, other['1'].pinned.design.version ], [ 'factory-foreman/7-slice-1', 'factory-foreman/7-slice-1', 'v1' ])
})

test('slice open refuses without approvals, out of order, or past the stack depth', async () => {
  const f = await feature({ config: { stackDepth: 1 } })
  const { ana } = f
  assert.match((await ana.run('slice', 'open', '2')).err, /Open slice 1 first/)
  ok(await ana.run('slice', 'open', '1'))
  assert.match((await ana.run('slice', 'open', '2')).err, /1 slices are open \(1\); the stack depth is 1/)
  const world = fakeGitHub({ permissions: { ana: 'write' } })
  world.addIssue(7, '')
  const lone = developer(world, 'ana')
  assert.match((await lone.run('slice', 'open', '1')).err, /need an approved Shape and Design|isn't inside a git|origin/)
})

test('slice open refuses missing test settings before any branch or PR exists', async () => {
  const f = await feature({ config: { tests: { ac: { files: null, run: null, cwd: '.', timeout: 1000 }, show: { files: null } } } })
  const issues = f.world.issues.size
  assert.match((await f.ana.run('slice', 'open', '1')).err, /set tests\.ac\.files, tests\.ac\.run/)
  assert.equal(f.origin('branch', '--list', 'factory-foreman/7-slice-1'), '')
  assert.equal(f.world.issues.size, issues)
  // A config only in the working tree isn't the base's: refused the same way.
  put(f.ana, 'factory-foreman.config.json', '{ "version": 1 }\n')
  assert.match((await f.ana.run('slice', 'open', '1')).err, /isn't committed at the slice's base/)
  assert.equal(f.origin('branch', '--list', 'factory-foreman/7-slice-1'), '')
  assert.equal(f.world.issues.size, issues)
})

test('slice tests briefs the test-verification-engineer, then freezes only a lone commit of tests covering every AC', async () => {
  const f = await feature()
  const { ana } = f
  ok(await ana.run('slice', 'open', '1'))
  ana.g('switch', '-q', 'factory-foreman/7-slice-1')
  const brief = ok(await ana.run('slice', 'tests', '1')).out
  assert.match(brief, /run as a subagent: the test-verification-engineer agent/)
  assert.match(brief, /It owns AC-1/)
  assert.match(brief, /"testIds":\["count"\]/)
  assert.match(brief, /<shape version="v1">[\s\S]*<design version="v1">/)
  assert.doesNotMatch(brief, /"name":"reset"/)
  // No commit yet; a source file in the tests commit; a test that names no AC.
  assert.match((await ana.run('slice', 'tests', '1', '--save')).err, /0 commit\(s\)/)
  put(ana, 'e2e/counter.ac.mjs', TEST_1.replace('AC-1: ', ''))
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'tests and code', 'e2e/counter.ac.mjs', 'src/counter.mjs')
  const err = (await ana.run('slice', 'tests', '1', '--save')).err
  assert.match(err, /src\/counter\.mjs isn't an AC test/)
  assert.match(err, /AC-1 has no test/)
  ana.g('reset', '-q', '--hard', 'HEAD~1')
  put(ana, 'e2e/AC-1.ac.mjs', TEST_1)
  commit(ana, 'AC tests', 'e2e/AC-1.ac.mjs')
  const frozen = JSON.parse(ok(await ana.run('slice', 'tests', '1', '--save', '--json')).out)
  assert.deepEqual(Object.keys(frozen.files), [ 'e2e/AC-1.ac.mjs' ])
  assert.equal(f.origin('rev-parse', 'refs/heads/factory-foreman/7-slice-1'), frozen.commit)
  assert.match((await ana.run('slice', 'tests', '1')).err, /frozen/)
  // Missing config is a refusal with an example.
  const bare = developer(f.world, 'ana', { config: { tests: { ac: { files: null, run: null, cwd: '.', timeout: 1000 }, show: { files: null } } } })
  assert.match((await bare.run('slice', 'tests', '1')).err, /set tests\.ac\.files, tests\.ac\.run in factory-foreman\.config\.json[\s\S]*"run": \["npx", "playwright", "test"\]/)
})

test('slice iterate: the AC gate passes a test failing on a missing file the slice adds, then pushes, tags and posts', async () => {
  const f = await feature()
  const { ana, world, origin } = f
  await frozenSlice1(f)
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  put(ana, 'src/app.mjs', 'export { add } from "./counter.mjs"\nexport const name = "app"\n')
  commit(ana, 'counter', 'src/counter.mjs', 'src/app.mjs')
  // No saved review yet.
  assert.match((await ana.run('slice', 'iterate', '1')).err, /code review of [0-9a-f]{7} isn't saved/)
  await reviewed(ana, 1)
  const it = JSON.parse(ok(await ana.run('slice', 'iterate', '1', '--json')).out)
  assert.equal(it.iteration.k, 1)
  assert.deepEqual(it.gate.base.map((b) => [ b.kind, b.ok ]), [ [ 'import', true ] ])
  assert.deepEqual(it.gate.head.map((h) => h.outcome), [ 'passed' ])
  assert.deepEqual(it.checks.map((c) => [ c.name, c.ok ]), [ [ 'syntax', true ] ])
  const tip = ana.g('rev-parse', 'HEAD')
  assert.equal(origin('rev-parse', 'refs/heads/factory-foreman/7-slice-1'), tip)
  assert.equal(world.tags.get('factory-foreman/7/slice-1/iter-1'), tip)
  const pr = world.issues.get(world.issues.get(7) && [ ...world.issues.values() ].find((i) => i.pr?.head === 'factory-foreman/7-slice-1').number)
  assert.match(pr.comments.at(-1).body, /\*\*Iteration 1\*\* of slice 1[\s\S]*AC gate: 1 test\(s\) fail at base [0-9a-f]{7} for the right reason \(import\)/)
  // A second iteration is K=2 and needs its own review.
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1 // one more\n')
  commit(ana, 'tidy', 'src/counter.mjs')
  assert.match((await ana.run('slice', 'iterate')).err, /isn't saved/)
  await reviewed(ana, 1)
  assert.equal(JSON.parse(ok(await ana.run('slice', 'iterate', '--json')).out).iteration.k, 2)
  assert.equal(world.tags.get('factory-foreman/7/slice-1/iter-2'), ana.g('rev-parse', 'HEAD'))
})

test('slice review save takes a bare list of findings when the slice has one reviewer', async () => {
  const f = await feature()
  const { ana } = f
  await frozenSlice1(f)
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  const file = join(ana.cwd, '..', `bare-${Date.now()}.json`)
  writeFileSync(file, JSON.stringify([ { id: 'F1', severity: 'minor', text: 'Name the export' } ]))
  assert.match((await ana.run('slice', 'review', 'save', '1', '--findings', file)).err, /code-reviewer finding F1 isn't settled/)
  writeFileSync(file, JSON.stringify([ { id: 'F1', severity: 'minor', text: 'Name the export', settlement: 'overruled', reason: 'It is named' } ]))
  ok(await ana.run('slice', 'review', 'save', '1', '--findings', file))
  assert.deepEqual(namedFindings([], [ 'a', 'b' ]), [])
  assert.match(checkSettlements([], [ 'a', 'b' ])[0], /needs \{ "reviewers": \{ "<name>": \[ … \] \} \}\.$/)
  assert.match(checkSettlements({}, [ 'a' ], { bare: true })[0], /, or just the list of findings\.$/)
  // A Shape or Design save takes only the named form, so it doesn't offer the list.
  assert.match(checkSettlements([], [ 'a' ])[0], /needs \{ "reviewers": \{ "<name>": \[ … \] \} \}\.$/)
})

test('slice tests --replace: a person swaps frozen tests before the build is pushed, through the same base check', async () => {
  const f = await feature()
  const { ana, world } = f
  await frozenSlice1(f)
  const first = ana.g('rev-parse', 'HEAD')
  // A person at a terminal confirms; an agent's shell is refused.
  const person = (...argv) => main(argv, () => ({ ...ana.ctx(), isTTY: true, prompt: async () => 'y' }))
  const replace = [ 'slice', 'tests', '1', '--save', '--replace' ]
  assert.match((await ana.run('slice', 'tests', '1', '--save')).err, /already frozen .*tests --replace 1 --save replaces them/)
  assert.match((await person(...replace)).err, /still at the frozen tests/)
  put(ana, 'e2e/AC-1.ac.mjs', `${TEST_1}// fixed\n`)
  ana.g('add', 'e2e/AC-1.ac.mjs'); ana.g('commit', '-q', '--amend', '--no-edit')
  assert.match((await ana.run(...replace)).err, /Replacing frozen AC tests must be confirmed by a person/)
  // A local build on top: the tests must still be the slice's only commit.
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  assert.match((await person(...replace)).err, /must be the slice's first commit, alone/)
  ana.g('reset', '-q', '--hard', 'HEAD~1')
  // A replacement that passes at base is refused like any test.
  put(ana, 'e2e/AC-1.ac.mjs', "export default [ { name: 'AC-1: always fine', run: () => {} } ]\n")
  ana.g('add', 'e2e/AC-1.ac.mjs'); ana.g('commit', '-q', '--amend', '--no-edit')
  assert.match((await person(...replace)).err, /"AC-1: always fine" already passes/)
  put(ana, 'e2e/AC-1.ac.mjs', `${TEST_1}// fixed\n`)
  ana.g('add', 'e2e/AC-1.ac.mjs'); ana.g('commit', '-q', '--amend', '--no-edit')
  const second = ana.g('rev-parse', 'HEAD')
  // An agent's shell can't replace tests, whatever it claims about a card (D67): it's refused before anything runs.
  const home = mkdtempSync(join(tmpdir(), 'ff-home-'))
  writeFileSync(join(home, 'config.json'), JSON.stringify({ approvals: { relay: [ 'claude-app' ], relayReplace: [ 'claude-app' ] } }), { mode: 0o600 })
  const agent = (...argv) => main(argv, () => ({ ...ana.ctx(), isTTY: false, env: { ...ana.ctx().env, CLAUDECODE: '1', FACTORY_FOREMAN_USER_DIR: home } }))
  assert.match((await agent(...replace, '--relayed', 'claude-app:card-9', '--tapped-at', '2026-01-02T03:04:05Z', '--expect', `replace:${second.slice(0, 7)}`, '--as', 'ana')).err, /must be confirmed by a person/)
  const first2 = JSON.parse(ok(await person(...replace, '--json')).out)
  assert.equal(first2.commit, second)
  assert.deepEqual(first2.replaced, [ { commit: first, via: 'terminal' } ])
  assert.equal(f.origin('rev-parse', 'factory-foreman/7-slice-1'), second)
  const pr = [ ...world.issues.values() ].find((i) => i.pr?.head === 'factory-foreman/7-slice-1')
  assert.ok(pr.comments.some((c) => c.body.includes(`**AC tests replaced** for slice 1 (were ${first.slice(0, 7)})`)))
  // Again, from a terminal: the list of replaced commits grows.
  put(ana, 'e2e/AC-1.ac.mjs', `${TEST_1}// fixed again\n`)
  ana.g('add', 'e2e/AC-1.ac.mjs'); ana.g('commit', '-q', '--amend', '--no-edit')
  const third = ana.g('rev-parse', 'HEAD')
  // The person is asked before any test runs, and what's pushed is what they saw, even if HEAD moves meanwhile.
  const asked = []
  const gated = []
  const slow = (...argv) => main(argv, () => ({ ...ana.ctx(), isTTY: true, acGate: (...a) => { gated.push(a[1].testsCommit); return acGate(...a) }, prompt: async (q) => { asked.push(`${q} [gate runs so far: ${gated.length}]`); ana.g('commit', '-q', '--allow-empty', '-m', 'moved'); return 'y' } }))
  const replaced = JSON.parse(ok(await slow(...replace, '--json')).out)
  assert.match(asked.join('\n'), /\[gate runs so far: 0\]/)
  assert.deepEqual(gated, [ third ])
  assert.match(asked.join('\n'), /after your yes they go through the base check/)
  assert.equal(replaced.commit, third)
  assert.deepEqual(replaced.replaced.map((r) => [ r.commit, r.via ]), [ [ first, 'terminal' ], [ second, 'terminal' ] ])
  assert.equal(f.origin('rev-parse', 'factory-foreman/7-slice-1'), third)
  // Once the build is pushed and iterated, the tests stay as they are.
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  await reviewed(ana, 1)
  const iterated = ok(await ana.run('slice', 'iterate', '1')).out
  // Since D68 the App merges after approve slice: the person never merges it themselves.
  assert.match(iterated, /Next: ask the person whether to publish slice 1\. On publish, run factory-foreman approve slice 1; their Allow approves it, and the App merges it once CI is green\.$/)
  assert.doesNotMatch(iterated, /the person merges it/)
  assert.match((await person(...replace)).err, /has 1 iteration\(s\), so its AC tests stay as frozen/)
})

test('slice tests freezes AC tests added to a file of earlier tests: only the tests it adds must fail at base', async () => {
  const f = await feature()
  const { ana } = f
  // The base already has the file, with a passing test, a skipped one and an
  // earlier feature's AC-1.
  const earlier = "import assert, { equal } from 'node:assert/strict'\nconst test = (name, run, skip) => ({ name, run, skip })\nexport default [\n  test('an earlier test that passes', () => assert.equal(1, 1)),\n  test('an earlier skipped test', () => {}, true),\n  test('AC-1: an earlier feature', () => assert.equal(1, 1)),\n"
  put(ana, 'e2e/counter.ac.mjs', `${earlier} ]\n`)
  commit(ana, 'earlier tests', 'e2e/counter.ac.mjs')
  ana.g('push', '-q', 'origin', 'factory-foreman/7')
  ok(await ana.run('slice', 'open', '1'))
  ana.g('switch', '-q', 'factory-foreman/7-slice-1')
  put(ana, 'e2e/counter.ac.mjs', `${earlier} ]\n// tests\n`)
  commit(ana, 'AC tests', 'e2e/counter.ac.mjs')
  const save = async (text) => {
    put(ana, 'e2e/counter.ac.mjs', text)
    ana.g('add', 'e2e/counter.ac.mjs'); ana.g('commit', '-q', '--amend', '--no-edit')
    return (await ana.run('slice', 'tests', '1', '--save')).err
  }
  assert.match(await save(`${earlier} ]\n// AC-1 to come\n`), /e2e\/counter\.ac\.mjs runs no test that the tests commit adds/)
  // An earlier feature's AC-1 test doesn't cover this slice's AC-1, and a new test can't take an earlier one's name.
  assert.match(await save(`${earlier} test('adding one', async () => { const { add } = await import('../src/counter.mjs'); assert.equal(add(1), 2) }) ]\n`), /At base, no test the tests commit adds names AC-1/)
  assert.match(await save(`${earlier} test('AC-1: an earlier feature', async () => { const { add } = await import('../src/counter.mjs'); assert.equal(add(1), 2) }) ]\n`), /has a test named like an earlier one \("AC-1: an earlier feature"\)/)
  // The tests commit only adds: an earlier test removed, or one that now fails, is refused.
  assert.match(await save(`${earlier.replace("  test('an earlier test that passes', () => assert.equal(1, 1)),\n", '')} test('AC-1: adding one', async () => { const { add } = await import('../src/counter.mjs'); assert.equal(add(1), 2) }) ]\n`), /no longer runs its earlier test "an earlier test that passes"/)
  assert.match(await save(`${earlier.replace('assert.equal(1, 1)),\n  test(\'an earlier skipped', 'assert.equal(1, 2)),\n  test(\'an earlier skipped')} test('AC-1: adding one', async () => { const { add } = await import('../src/counter.mjs'); assert.equal(add(1), 2) }) ]\n`), /earlier test "an earlier test that passes" passed before the tests commit and is failed after it/)
  // A new test that passes already is still refused.
  assert.match(await save(`${earlier} test('AC-1: always fine', () => {}) ]\n`), /At base, "AC-1: always fine" already passes/)
  // So is one that fails only on a top-level import and checks nothing: the earlier tests' checks don't count.
  assert.match(await save(`import { add } from '../src/counter.mjs'\n${earlier} test('AC-1: loads', () => { add(1) }) ]\n`), /e2e\/counter\.ac\.mjs fails only on importing what the slice adds, and nothing the tests commit writes in the file checks a value/)
  // It fails as a whole on the import; its check uses an assertion an earlier line imports.
  put(ana, 'e2e/counter.ac.mjs', `import { add } from '../src/counter.mjs'\n${earlier} test('AC-1: adding one increases the count by one', () => equal(add(1), 2)) ]\n`)
  ana.g('add', 'e2e/counter.ac.mjs'); ana.g('commit', '-q', '--amend', '--no-edit')
  const frozen = JSON.parse(ok(await ana.run('slice', 'tests', '1', '--save', '--json')).out)
  assert.deepEqual(Object.keys(frozen.files), [ 'e2e/counter.ac.mjs' ])
  // At head the earlier skipped test may stay skipped; only the new test covers AC-1.
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  await reviewed(ana, 1)
  ok(await ana.run('slice', 'iterate', '1'))
})

test('slice iterate refuses a hollow test, a file outside the slice, a changed frozen test and failing checks', async () => {
  const f = await feature()
  const { ana } = f
  ok(await ana.run('slice', 'open', '1'))
  ana.g('switch', '-q', 'factory-foreman/7-slice-1')
  // Hollow: imports an existing file under a wrong name, so it can never reach
  // the code. Caught before freezing, so the tests can still be fixed.
  put(ana, 'e2e/AC-1.ac.mjs', TEST_1.replace('../src/counter.mjs', '../src/ap.mjs'))
  commit(ana, 'AC tests', 'e2e/AC-1.ac.mjs')
  const hollow = (await ana.run('slice', 'tests', '1', '--save')).err
  assert.match(hollow, /don't fail at base for the right reasons[\s\S]*imports .*src\/ap\.mjs, which isn't a file the slice adds/)
  // A package the repo hasn't installed (no node_modules) asks for an install.
  put(ana, 'e2e/AC-1.ac.mjs', `import 'left-pad'\n${TEST_1}`)
  ana.g('add', 'e2e/AC-1.ac.mjs'); ana.g('commit', '-q', '--amend', '--no-edit')
  assert.match((await ana.run('slice', 'tests', '1', '--save')).err, /imports the package left-pad, but the repo's dependencies aren't installed \(no node_modules\): install them first/)
  // A test that passes already doesn't test the slice either.
  put(ana, 'e2e/AC-1.ac.mjs', "export default [ { name: 'AC-1: always fine', run: () => {} } ]\n")
  ana.g('add', 'e2e/AC-1.ac.mjs'); ana.g('commit', '-q', '--amend', '--no-edit')
  assert.match((await ana.run('slice', 'tests', '1', '--save')).err, /At base, "AC-1: always fine" already passes/)
  // One that fails at base only on the import and checks nothing would pass at head as soon as the file loads.
  put(ana, 'e2e/AC-1.ac.mjs', "import { add } from '../src/counter.mjs'\n// assert.equal(add(1), 2)\nexport default [ { name: 'AC-1: loads', run: () => { add(1) } } ]\n")
  ana.g('add', 'e2e/AC-1.ac.mjs'); ana.g('commit', '-q', '--amend', '--no-edit')
  assert.match((await ana.run('slice', 'tests', '1', '--save')).err, /e2e\/AC-1\.ac\.mjs fails only on importing what the slice adds, and nothing the tests commit writes in the file checks a value/)
  put(ana, 'e2e/AC-1.ac.mjs', TEST_1)
  ana.g('add', 'e2e/AC-1.ac.mjs'); ana.g('commit', '-q', '--amend', '--no-edit')
  ok(await ana.run('slice', 'tests', '1', '--save'))
  // At head, a test that does nothing once the import resolves still has to pass;
  // an empty module the slice adds makes it fail, which the gate refuses.
  put(ana, 'src/counter.mjs', 'export const add = () => 0\n')
  commit(ana, 'wrong counter', 'src/counter.mjs')
  await reviewed(ana, 1)
  assert.match((await ana.run('slice', 'iterate', '1')).err, /At head, "AC-1: adding one increases the count by one" fails/)
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  // A file another slice owns, and a frozen test edited.
  put(ana, 'src/reset.mjs', 'export const reset = () => 0\n')
  put(ana, 'e2e/AC-1.ac.mjs', `${TEST_1}// edited\n`)
  commit(ana, 'sneak', 'src/reset.mjs', 'e2e/AC-1.ac.mjs')
  await reviewed(ana, 1)
  const scoped = (await ana.run('slice', 'iterate', '1')).err
  assert.match(scoped, /src\/reset\.mjs isn't one of slice 1's files/)
  assert.match(scoped, /e2e\/AC-1\.ac\.mjs was frozen by slice tests and has changed/)
  ana.g('reset', '-q', '--hard', 'HEAD~1')
  // A config the slice brings with it doesn't set its rules.
  put(ana, 'factory-foreman.config.json', '{ "version": 1, "sharedFiles": ["**"], "budgets": { "sliceLines": 99999 } }\n')
  commit(ana, 'loosen the rules', 'factory-foreman.config.json')
  assert.match((await ana.run('slice', 'review', '1')).err, /factory-foreman\.config\.json isn't committed at the slice's base/)
  assert.match((await ana.run('slice', 'iterate', '1')).err, /factory-foreman\.config\.json isn't committed at the slice's base/)
  ana.g('reset', '-q', '--hard', 'HEAD~1')
  // A light check that fails stops the iteration before anything runs or pushes.
  put(ana, 'src/app.mjs', 'export const = broken\n')
  commit(ana, 'broken', 'src/app.mjs')
  await reviewed(ana, 1)
  assert.match((await ana.run('slice', 'iterate', '1')).err, /Light checks failed:[\s\S]*syntax \(exit 1\)/)
  // Uncommitted work isn't an iteration.
  put(ana, 'src/counter.mjs', 'x')
  assert.match((await ana.run('slice', 'iterate', '1')).err, /Commit or stash your changes first/)
})

test('slice merge: a person merges the iterated head once approved there and CI is green, and the slice above restacks', async () => {
  const f = await feature()
  const { ana, ben, world } = f
  await frozenSlice1(f)
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  await reviewed(ana, 1)
  ok(await ana.run('slice', 'iterate', '1'))
  const first = ana.g('rev-parse', 'HEAD')
  ok(await ana.run('slice', 'open', '2'))
  const prOf = (branch) => [ ...world.issues.values() ].find((i) => i.pr?.head === branch)
  const pr1 = prOf('factory-foreman/7-slice-1')
  // Not in an agent's shell; not without approval at the head; not with red or missing CI.
  const agent = developer(world, 'ben', { isTTY: false, answer: 'y' })
  assert.match((await agent.run('slice', 'merge', '1')).err, /must be confirmed by a person/)
  assert.match((await ben.run('slice', 'merge', '1')).err, /isn't approved at its head/)
  pr1.pr.reviews.push({ login: 'ben', type: 'User', state: 'APPROVED', commit: first, at: '2026-11-10T13:00:00Z' })
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1 // tidy\n')
  commit(ana, 'tidy', 'src/counter.mjs')
  await reviewed(ana, 1)
  ok(await ana.run('slice', 'iterate', '1'))
  const second = ana.g('rev-parse', 'HEAD')
  assert.match((await ben.run('slice', 'merge', '1')).err, /isn't approved at its head .*earlier commit doesn't count/)
  pr1.pr.reviews.push({ login: 'eve', type: 'User', state: 'APPROVED', commit: second, at: '2026-11-10T13:05:00Z' })
  assert.match((await ben.run('slice', 'merge', '1')).err, /isn't approved at its head/)
  pr1.pr.reviews.push({ login: 'ben', type: 'User', state: 'APPROVED', commit: second, at: '2026-11-10T13:10:00Z' })
  assert.match((await ben.run('slice', 'merge', '1')).err, /No CI has reported/)
  world.checks = new Map([ [ second, [ { name: 'CI', state: 'failure' } ] ] ])
  assert.match((await ben.run('slice', 'merge', '1')).err, /CI isn't green at [0-9a-f]{7}: CI \(failure\)/)
  // Checks that were all skipped (a path filter, say) aren't CI that ran.
  world.checks = new Map([ [ second, [ { name: 'CI', state: 'skipped' }, { name: 'Lint', state: 'neutral' } ] ] ])
  assert.match((await ben.run('slice', 'merge', '1')).err, /No CI check succeeded at [0-9a-f]{7}: CI \(skipped\), Lint \(neutral\)/)
  assert.match((await ben.run('slice', 'merge', '2')).err, /Merge slice 1 first/)
  world.checks = new Map([ [ second, [ { name: 'CI', state: 'success' } ] ] ])
  const merged = ok(await ben.run('slice', 'merge', '1'))
  assert.match(merged.out, /Merged slice 1 .* at [0-9a-f]{7} into factory-foreman\/7\. Slice 2 now targets factory-foreman\/7/)
  assert.deepEqual([ pr1.pr.merged.sha, pr1.pr.merged.by ], [ second, 'foreman[bot]' ])
  assert.equal(pr1.pr.draft, false)
  assert.equal(prOf('factory-foreman/7-slice-2').pr.base, 'factory-foreman/7')
  assert.match(world.issues.get(7).body, /- \[x\] 1\. Counter \(AC-1\) — #\d+/)
  assert.match((await ben.run('slice', 'merge', '1')).err, /isn't open; it is merged/)
})

test('approve slice: the PR author approves its head in their terminal, and slice merge takes it in place of a GitHub review', async () => {
  const f = await feature()
  const { ana, world } = f
  await frozenSlice1(f)
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  await reviewed(ana, 1)
  ok(await ana.run('slice', 'iterate', '1'))
  const first = ana.g('rev-parse', 'HEAD')
  const pr1 = [ ...world.issues.values() ].find((i) => i.pr?.head === 'factory-foreman/7-slice-1')
  world.checks = new Map([ [ first, [ { name: 'CI', state: 'pending' } ] ] ])
  const anaHere = developer(world, 'ana', { isTTY: true, answer: 'y' })
  // Not from an agent's shell, not without write access, not before it's approved.
  assert.match((await ana.run('approve', 'slice', '1')).err, /must be confirmed by a person/)
  assert.match((await developer(world, 'eve', { isTTY: true, answer: 'y' }).run('approve', 'slice', '1')).err, /@eve needs write access/)
  assert.match((await anaHere.run('approve', 'slice', 'x')).err, /Name the slice/)
  assert.match((await anaHere.run('slice', 'merge', '1')).err, /isn't approved at its head .*run factory-foreman approve slice 1\./)
  // A record someone else posts in ana's name isn't hers.
  const record = (approver, head) => `<!-- factory-foreman:record ${JSON.stringify({ type: 'slice-approval', repo: 'owner/sandbox', issue: 7, slice: 1, pr: pr1.number, head, approver, at: 'x' })} -->`
  await world.as('ben').comment(pr1.number, record('ana', first), 'user')
  assert.match((await anaHere.run('slice', 'merge', '1')).err, /isn't approved at its head/)
  const approved = ok(await anaHere.run('approve', 'slice', '1'))
  // With CI still running, approving doesn't merge yet.
  assert.match(approved.out, /Approved slice 1 \(#\d+\) at [0-9a-f]{7}\. Not merged yet: CI isn't green.* Once that's done, run factory-foreman slice merge 1; the person's Allow has the App merge it\./)
  const posted = pr1.comments.at(-1)
  assert.equal(posted.login, 'ana')
  assert.equal(JSON.parse(posted.body.match(/record (\{.*\}) -->/)[1]).via, 'terminal')
  // An edited approval isn't trusted.
  world.checks = new Map([ [ first, [ { name: 'CI', state: 'success' } ] ] ])
  world.as('ana').editComment(pr1.number, posted.id, posted.body)
  assert.match((await anaHere.run('slice', 'merge', '1')).err, /isn't approved at its head/)
  world.checks = new Map([ [ first, [ { name: 'CI', state: 'pending' } ] ] ])
  ok(await anaHere.run('approve', 'slice', '1'))
  // A new commit needs a new approval.
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1 // tidy\n')
  commit(ana, 'tidy', 'src/counter.mjs')
  await reviewed(ana, 1)
  ok(await ana.run('slice', 'iterate', '1'))
  const second = ana.g('rev-parse', 'HEAD')
  world.checks = new Map([ [ second, [ { name: 'CI', state: 'success' } ] ] ])
  assert.match((await anaHere.run('slice', 'merge', '1')).err, /isn't approved at its head/)
  world.checks = new Map([ [ second, [ { name: 'CI', state: 'pending' } ] ] ])
  ok(await anaHere.run('approve', 'slice', '1'))
  world.checks = new Map([ [ second, [ { name: 'CI', state: 'success' } ] ] ])
  // With a second approver required, only a GitHub review counts.
  const strict = developer(world, 'ana', { isTTY: true, answer: 'y', config: { approvals: { requireSecondApprover: true } } })
  assert.match((await strict.run('approve', 'slice', '1')).err, /requires a second approver/)
  assert.match((await strict.run('slice', 'merge', '1')).err, /in a GitHub review \(this repo requires a second approver\)/)
  const merged = ok(await anaHere.run('slice', 'merge', '1'))
  assert.match(merged.out, /Merged slice 1/)
  assert.deepEqual([ pr1.pr.merged.sha, pr1.pr.merged.by ], [ second, 'foreman[bot]' ])
})

test('feature open is refused until every slice is merged; the last merge opens the feature PR, and running it again updates it', async () => {
  const f = await feature()
  const { ana, world } = f
  const anaHere = developer(world, 'ana', { isTTY: true, answer: 'y' })
  const green = () => { world.checks = new Map([ [ ana.g('rev-parse', 'HEAD'), [ { name: 'CI', state: 'success' } ] ] ]) }
  assert.match((await ana.run('feature', 'open')).err, /The feature isn't finished: slice 1 isn't open yet, slice 2 isn't open yet\./)
  assert.match((await ana.run('feature', 'close')).err, /factory-foreman feature open/)
  await frozenSlice1(f)
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  await reviewed(ana, 1)
  ok(await ana.run('slice', 'iterate', '1'))
  assert.match((await ana.run('feature', 'open')).err, /slice 1 is open \(#\d+\), slice 2 isn't open yet/)
  // The App checks it too, whoever dispatches the write.
  await assert.rejects(world.as('ana').featurePr({ issue: 7 }), /the feature isn't finished: slice 1 is open/)
  green()
  // Not the last slice: the merge says nothing about a feature PR.
  assert.doesNotMatch(ok(await anaHere.run('approve', 'slice', '1')).out, /feature PR/)
  ok(await ana.run('slice', 'open', '2'))
  ana.g('switch', '-q', 'factory-foreman/7-slice-2')
  put(ana, 'e2e/AC-2.ac.mjs', `import assert from 'node:assert/strict'\nimport { reset } from '../src/reset.mjs'\nexport default [ { name: 'AC-2: reset sets the count to zero', run: () => assert.equal(reset(), 0) } ]\n`)
  commit(ana, 'AC tests for slice 2', 'e2e/AC-2.ac.mjs')
  ok(await ana.run('slice', 'tests', '2', '--save'))
  put(ana, 'src/reset.mjs', 'export const reset = () => 0\n')
  commit(ana, 'reset', 'src/reset.mjs')
  await reviewed(ana, 2)
  ok(await ana.run('slice', 'iterate', '2'))
  green()
  // A decision from before D80, one with its why and what was considered, and the approvals.
  const gh = world.as('ana')
  const decisions = (await gh.artifacts(7)).find((a) => a.name === 'Decisions').number
  const before = (await gh.history(7, decisions)).versions.at(-1).body
  await gh.editArtifact(7, decisions, `${before}\n| 2026-11-10 | Counts go up by one | @ana | Shape v1 |\n| 2026-11-11 | Reset to zero | Readers expect it | Reset to the start | @ben | Design v1 |`, 'app')
  // The publish run fails: the merge stands, and says how to open the feature PR.
  world.failFeature = true
  const last = ok(await anaHere.run('approve', 'slice', '2'))
  assert.match(last.out, /Merged slice 2 [\s\S]*\nThe feature PR didn't open: Publishing as the App stopped .* Once that's fixed: factory-foreman feature open$/)
  assert.equal([ ...world.issues.values() ].find((i) => i.pr?.head === 'factory-foreman/7-slice-2').state, 'MERGED')
  assert.equal([ ...world.issues.values() ].find((i) => i.pr?.head === 'factory-foreman/7'), undefined)
  const opened = ok(await ana.run('feature', 'open'))
  const pr = [ ...world.issues.values() ].find((i) => i.pr?.head === 'factory-foreman/7')
  assert.match(opened.out, new RegExp(`^Opened the feature PR, #${pr.number}, from factory-foreman/7 into main\\. Your repo's review merges it\\.$`))
  assert.deepEqual([ pr.title, pr.pr.base, pr.pr.draft, pr.pr.author ], [ 'Issue 7 (#7)', 'main', false, 'foreman[bot]' ])
  const prs = [ 1, 2 ].map((k) => [ ...world.issues.values() ].find((i) => i.pr?.head === `factory-foreman/7-slice-${k}`).number)
  assert.match(pr.body, /^There's no counter\.\n\nBuilt from the approved \[Shape v1\]\(https:\/\/github\.com\/owner\/sandbox\/issues\/7#c\) and \[Design v1\]/)
  assert.match(pr.body, /## Decisions\n\n- \*\*Counts go up by one\*\* \(Shape v1, `@ana`, 2026-11-10\)\n- \*\*Reset to zero\*\* \(Design v1, `@ben`, 2026-11-11\)\n {2}- Why: Readers expect it\n {2}- Considered: Reset to the start\n/)
  assert.doesNotMatch(pr.body, /Approved Shape v1/)
  assert.match(pr.body, /## What it looks like\n\nNo visual criteria\./)
  assert.ok(pr.body.endsWith(`## Slices\n\n1. Counter (AC-1): #${prs[0]}\n2. Reset (AC-2): #${prs[1]}\n\nCloses #7\n`), pr.body)
  // Again: the same PR, brought up to date; the App never merges it, and a merged one is refused.
  pr.body = 'stale'
  assert.match(ok(await ana.run('feature', 'open')).out, new RegExp(`Updated the feature PR, #${pr.number},`))
  assert.match(pr.body, /Closes #7/)
  assert.equal(world.log.filter((e) => e.op === 'featurePr').length, 2)
  // A PR from the branch that someone else opened isn't rewritten, here or by the App.
  pr.pr.author = 'ana'
  assert.match((await ana.run('feature', 'open')).err, new RegExp(`#${pr.number} from factory-foreman/7 was opened by @ana, not the factory's App`))
  await assert.rejects(world.as('ana').featurePr({ issue: 7 }), /opened by @ana, not the factory's App/)
  pr.pr.author = world.botLogin
  // The issue branch moved past the last slice's merge: the App refuses.
  world.heads.set('factory-foreman/7', 'e'.repeat(40))
  await assert.rejects(world.as('ana').featurePr({ issue: 7 }), /factory-foreman\/7 is at eeeeeee, not at the merge of the last slice/)
  pr.state = 'MERGED'
  assert.match((await ana.run('feature', 'open')).err, new RegExp(`The feature PR, #${pr.number}, is already merged\\.`))
})

test('chat approval: the hook\'s describe run writes a one-shot ticket; the allowed run uses it, approves and merges', async () => {
  const f = await feature()
  const { ana, world } = f
  await frozenSlice1(f)
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  await reviewed(ana, 1)
  ok(await ana.run('slice', 'iterate', '1'))
  const head = ana.g('rev-parse', 'HEAD')
  const pr1 = [ ...world.issues.values() ].find((i) => i.pr?.head === 'factory-foreman/7-slice-1')
  world.checks = new Map([ [ head, [ { name: 'CI', state: 'success' } ] ] ])
  const asks = mkdtempSync(join(tmpdir(), 'ff-asks-'))
  // An agent's shell, as Claude Code runs it: no terminal, CLAUDECODE set.
  const agentEnv = { CLAUDECODE: '1', FACTORY_FOREMAN_ASKS_DIR: asks, FACTORY_FOREMAN_ASK_SESSION: 's-1' }
  const inChat = (env) => { const d = developer(world, 'ana', { isTTY: false }); const base = d.ctx; d.ctx = () => ({ ...base(), env }); d.run = (...argv) => main(argv, d.ctx); return d }
  const hook = inChat(agentEnv)
  // The titles only describe the slice: if the issue can't be read, the prompt goes without them.
  const blind = inChat(agentEnv)
  const sighted = blind.ctx
  blind.ctx = () => { const c = sighted(); const g = c.github(); return { ...c, github: () => Object.assign(Object.create(Object.getPrototypeOf(g)), g, { artifacts: async () => { throw new Error('down') } }) } }
  blind.run = (...argv) => main(argv, blind.ctx)
  assert.match(JSON.parse(ok(await blind.run('approve', 'slice', '1', '--ask-ticket', 'toolu_0')).out).summary, /^You're approving slice 1 of #7\nPR #\d+ at commit [0-9a-f]{7}, iteration 1, CI green/)
  // The describe run checks everything, writes a ticket, and says what would happen.
  const described = ok(await hook.run('approve', 'slice', '1', '--ask-ticket', 'toolu_1'))
  const { summary, nonce } = JSON.parse(described.out)
  // Plain context first (which slice of which issue, in words), then the PR's details, then what Allow does.
  assert.match(summary, /^You're approving slice 1 of #7 “Issue 7”: Counter\nPR #\d+ at commit [0-9a-f]{7}, iteration 1, CI green \(1 check\(s\)\)\. Read its diff and evidence first\.\nApproving has the App merge it into factory-foreman\/7 once CI is green\.\nApprove slice 1 as @ana\?$/)
  assert.match(nonce, /^[a-f0-9]{32}$/)
  // The ticket keeps the words the hooks read from the command, so a Codex PermissionRequest can find it.
  assert.deepEqual(JSON.parse(readFileSync(join(asks, `${nonce}.json`), 'utf8')).argv, plain('factory-foreman approve slice 1', lex))
  assert.equal(pr1.comments.filter((c) => c.login === 'ana').length, 0)
  // A headless run has nobody to ask.
  assert.match((await inChat({ ...agentEnv, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }).run('approve', 'slice', '1', '--ask-ticket', 'toolu_9')).err, /no person in it to ask/)
  // Without a ticket, or with a made-up one, or for another command, it refuses.
  assert.match((await inChat({ CLAUDECODE: '1', FACTORY_FOREMAN_ASKS_DIR: asks }).run('approve', 'slice', '1')).err, /must be confirmed by a person/)
  assert.match((await inChat({ ...agentEnv, FACTORY_FOREMAN_ASK: 'f'.repeat(32) }).run('approve', 'slice', '1')).err, /ticket is gone/)
  assert.match((await inChat({ ...agentEnv, FACTORY_FOREMAN_ASK: nonce }).run('approve', 'slice', '1', '--json')).err, /ticket is for a different command/)
  // That ticket is used up now; a fresh one is allowed once and merges.
  const again = JSON.parse(ok(await hook.run('approve', 'slice', '1', '--ask-ticket', 'toolu_2')).out)
  const allowed = ok(await inChat({ ...agentEnv, FACTORY_FOREMAN_ASK: again.nonce }).run('approve', 'slice', '1'))
  assert.match(allowed.out, /Approved slice 1 .* Merged slice 1/)
  assert.deepEqual([ pr1.pr.merged.sha, pr1.pr.merged.by ], [ head, 'foreman[bot]' ])
  const approval = pr1.comments.find((c) => c.login === 'ana')
  assert.deepEqual(JSON.parse(approval.body.match(/record (\{.*\}) -->/)[1]).via, 'claude-code-ask')
  assert.match(pr1.comments.at(-1).body, /Slice 1 merged.* \(confirmed in the chat\)/)
  // Replaying the used ticket is refused (the slice is merged too, which is refused first).
  assert.match((await inChat({ ...agentEnv, FACTORY_FOREMAN_ASK: again.nonce }).run('approve', 'slice', '1')).err, /isn't open|ticket is gone/)
})

test('chat approval: a change between the prompt and the run is refused, and tickets expire', async () => {
  const world = fakeGitHub({ permissions: { ana: 'write' } })
  world.addIssue(7, '')
  const asks = mkdtempSync(join(tmpdir(), 'ff-asks-'))
  const { confirm } = await import('../src/approval/ask.mjs')
  let now = Date.parse('2026-11-11T12:00:00Z')
  const ctx = (env) => ({ env: { FACTORY_FOREMAN_ASKS_DIR: asks, ...env }, now: () => new Date(now) })
  const mint = async (bind) => JSON.parse((await confirm(ctx({}), { flags: { 'ask-ticket': 't1' }, argv: [ 'approve', 'design', 'v1', '--ask-ticket', 't1' ], bind, summary: 's' })).describe.out).nonce
  const n1 = await mint('a')
  await assert.rejects(confirm(ctx({ FACTORY_FOREMAN_ASK: n1 }), { flags: {}, argv: [ 'approve', 'design', 'v1' ], bind: 'b' }), /changed before it ran/)
  const n2 = await mint('a')
  now += 11 * 60_000
  await assert.rejects(confirm(ctx({ FACTORY_FOREMAN_ASK: n2 }), { flags: {}, argv: [ 'approve', 'design', 'v1' ], bind: 'a' }), /expired/)
  now -= 11 * 60_000
  // A newer ask for the same thing replaces the older ticket; others stay.
  const old = await mint('a')
  const other = await mint('c')
  const n3 = await mint('a')
  await assert.rejects(confirm(ctx({ FACTORY_FOREMAN_ASK: old }), { flags: {}, argv: [ 'approve', 'design', 'v1' ], bind: 'a' }), /ticket is gone/)
  assert.ok(existsSync(join(asks, `${other}.json`)))
  assert.deepEqual(await confirm(ctx({ FACTORY_FOREMAN_ASK: n3, FACTORY_FOREMAN_ASK_SESSION: 'x' }), { flags: {}, argv: [ 'approve', 'design', 'v1' ], bind: 'a' }), { via: 'claude-code-ask', session: null, call: digest('t1'), nonce: n3 })
  await assert.rejects(confirm(ctx({ FACTORY_FOREMAN_ASK: 'nope' }), { flags: {}, argv: [], bind: 'a' }), /malformed/)
})

test('chat approval in Codex: the run uses its own tool call\'s ticket, and only if Codex asked the person', async () => {
  const asks = mkdtempSync(join(tmpdir(), 'ff-asks-'))
  const { confirm } = await import('../src/approval/ask.mjs')
  const now = Date.now() // the hook checks expiry against the real clock
  const ctx = (env) => ({ env: { FACTORY_FOREMAN_ASKS_DIR: asks, CODEX_THREAD_ID: 'th-1', ...env }, now: () => new Date(now) })
  // What a command gets from the CLI: the whole command, as for `factory-foreman approve design v1`.
  const argv = [ 'approve', 'design', 'v1' ]
  const run = (call, env = {}) => confirm(ctx({ CODEX_TOOL_CALL_ID: call, ...env }), { flags: {}, argv, bind: 'a' })
  // The Codex hook's describe run, then (when Codex is about to ask the person) its PermissionRequest mark.
  const mint = async (call) => JSON.parse((await confirm(ctx({ FACTORY_FOREMAN_ASK_HARNESS: 'codex', FACTORY_FOREMAN_ASK_SESSION: 'th-1' }), { flags: { 'ask-ticket': call }, argv: [ ...argv, '--ask-ticket', call ], bind: 'a', summary: 's' })).describe.out).nonce
  const asked = (nonce) => { const f = join(asks, `${nonce}.json`); writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), asked: true })) }
  // A call the hook never checked: no plugin, or the hook wasn't trusted.
  await assert.rejects(run('exec-9'), /Codex hook didn't check this command/)
  // Checked, but Codex never asked (its rule isn't set up): refused, and the ticket is used up.
  await mint('exec-1')
  await assert.rejects(run('exec-1'), /Codex didn't ask you about this command/)
  await assert.rejects(run('exec-1'), /Codex hook didn't check this command/)
  // Asked, but in another chat; or a Claude Code ticket for the same id.
  asked(await mint('exec-2'))
  await assert.rejects(run('exec-2', { CODEX_THREAD_ID: 'th-2' }), /another Codex chat/)
  await confirm(ctx({ FACTORY_FOREMAN_ASK_SESSION: 'th-1' }), { flags: { 'ask-ticket': 'exec-3' }, argv: [ ...argv, '--ask-ticket', 'exec-3' ], bind: 'a', summary: 's' })
  await assert.rejects(run('exec-3'), /Codex hook didn't check this command/)
  // Asked in this chat, marked by the plugin's own PermissionRequest hook: approved once, recorded as Codex's ask.
  await mint('exec-4')
  const { decide } = await import('../apm/guard/approve-guard.mjs')
  const transcript = join(asks, 'chat.jsonl')
  writeFileSync(transcript, `${JSON.stringify({ type: 'turn_context', payload: { approval_policy: 'on-request', approvals_reviewer: 'user' } })}\n`)
  const before = process.env.FACTORY_FOREMAN_ASKS_DIR
  process.env.FACTORY_FOREMAN_ASKS_DIR = asks
  try {
    assert.equal(decide({ session_id: 'th-1', turn_id: 'tu-1', transcript_path: transcript, cwd: asks, hook_event_name: 'PermissionRequest', model: 'gpt', permission_mode: 'default', tool_name: 'Bash', tool_input: { command: 'factory-foreman approve design v1' } }, { harness: 'codex' }), null)
  } finally { if (before === undefined) delete process.env.FACTORY_FOREMAN_ASKS_DIR; else process.env.FACTORY_FOREMAN_ASKS_DIR = before }
  // The ticket used up is named, so a note's confirmation can keep a receipt under it (D83).
  const { nonce, ...how } = await run('exec-4')
  assert.deepEqual(how, { via: 'codex-ask', session: digest('th-1'), call: digest('exec-4') })
  assert.match(nonce, /^[a-f0-9]{32}$/)
  await assert.rejects(run('exec-4'), /Codex hook didn't check this command/)
})

test('status shows slices from their PR records: a local edit changes nothing, a newer approved Design makes a slice stale', async () => {
  const f = await feature()
  const { ana, ben } = f
  ok(await ana.run('slice', 'open', '1'))
  assert.match(ok(await ana.run('status')).out, /Slices:\n- 1\. open, #\d+, @ana, 0 iteration\(s\), pinned to Shape v1 \/ Design v1$/m)
  // The local cache isn't trusted: editing it changes nothing.
  const file = join(ana.dir(), 'slices.json')
  const all = JSON.parse(readFileSync(file, 'utf8'))
  all.slices['1'].pinned.design.version = 'v0'
  all.slices['1'].tests = { commit: 'f'.repeat(40), files: { 'e2e/x.ac.mjs': 'forged' }, show: {} }
  writeFileSync(file, JSON.stringify(all))
  assert.match(ok(await ana.run('status')).out, /pinned to Shape v1 \/ Design v1$/m)
  assert.equal(JSON.parse(ok(await ana.run('slice', 'list', '--json')).out)['1'].tests, null)
  // A material Design amendment, approved, leaves slice 1 pinned below it.
  await ana.run('draft', 'design', '--reset')
  writeDraft(join(ana.dir(), 'design.md'), DESIGN.replace('"testIds": ["count"]', '"testIds": ["count", "plus"]'))
  ok(await ana.run('amend', 'design', '--reason', 'a second test id'))
  ok(await ben.run('approve', 'design', 'v2'))
  assert.match(ok(await ana.run('status')).out, /pinned to Shape v1 \/ Design v1 \(STALE: newer approved versions\)/)
  // A minor amendment keeps the approval, so pins don't go stale and slices still open.
  await ana.run('draft', 'shape', '--reset')
  writeDraft(join(ana.dir(), 'shape.md'), SHAPE.replace('There\'s no counter.', 'There is no counter.'))
  ok(await ana.run('amend', 'shape', '--reason', 'wording'))
  assert.doesNotMatch((await ana.run('slice', 'open', '2')).err ?? '', /written against Shape/)
})

test('the gate classifies base failures: assertion, import of an added file, locator on a new test id', () => {
  const ctx = { owned: [ 'src/counter.mjs' ], testIds: [ 'count' ] }
  assert.deepEqual(classify("AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n1 !== 2", ctx).kind, 'assertion')
  assert.equal(classify("Cannot find module '/tmp/x/base/src/counter.mjs' imported from /tmp/x/base/e2e/a.mjs", ctx).ok, true)
  assert.equal(classify("Cannot find module '/tmp/x/base/src/ap.mjs' imported from /tmp/x/base/e2e/a.mjs", ctx).ok, false)
  assert.equal(classify('Failed to resolve import "./counter" from "e2e/a.ts". Does the file exist?', { ...ctx, owned: [ 'e2e/counter.ts' ] }).ok, true)
  assert.equal(classify("Cannot find package 'left-pad'", ctx).ok, false)
  // A package that can't be found where nothing is installed: install first, not a wrong import.
  assert.match(classify("Error: Cannot find module '@playwright/test' imported from /tmp/ffg-Ab12/a/e2e/a.e2e.ts", { ...ctx, installed: false }).why, /^imports the package @playwright\/test, but the repo's dependencies aren't installed \(no node_modules\): install them first$/)
  assert.match(classify("Cannot find package 'left-pad'", ctx).why, /isn't a file the slice adds/)
  assert.equal(classify('Failed to resolve import "./counter" from "e2e/a.ts". Does the file exist?', { ...ctx, owned: [ 'e2e/counter.ts' ], installed: false }).ok, true)
  assert.match(classify("Cannot find module '../x' imported from /tmp/x/base/e2e/a.mjs", { ...ctx, installed: false }).why, /isn't a file the slice adds/)
  assert.match(classify("Cannot find module '/tmp/x/base/src/ap.mjs' imported from /tmp/x/base/e2e/a.mjs", { ...ctx, installed: false }).why, /isn't a file the slice adds/)
  assert.deepEqual(classify("locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for getByTestId('count')", ctx), { kind: 'locator', detail: 'count', ok: true, why: "waits for test id count, which the slice's contract adds" })
  assert.equal(classify("Error: expect(locator).toBeVisible() failed\nLocator: getByTestId('summary')\nReceived: <element(s) not found>", ctx).ok, false)
  // An element that's there but wrong is an assertion, which counts.
  assert.equal(classify("expect(locator).toHaveText(expected) failed\nLocator: getByTestId('summary')\nExpected: \"1 unread\"\nReceived: \"2 unread\"", ctx).kind, 'assertion')
  assert.equal(classify('TypeError: Cannot read properties of undefined', ctx).ok, false)
  assert.deepEqual(parseJUnit('<testsuite><testcase name="a &amp; b" classname="e2e/a.ts"/><testcase name="c"><failure message="x &lt; y">trace</failure></testcase><testcase name="d"><skipped/></testcase></testsuite>').map((c) => [ c.name, c.outcome, c.text ]), [ [ 'a & b', 'passed', '' ], [ 'c', 'failed', 'x < y\ntrace' ], [ 'd', 'skipped', '' ] ])
})

test('AC coverage reads test titles and file names, not comments; globs and affected slices', () => {
  assert.deepEqual([ ...acsIn("// AC-9\ntest('AC-1: x', () => {})\ndescribe.only(`AC-2`, () => {})", 'e2e/a.ts') ], [ 'AC-1', 'AC-2' ])
  assert.deepEqual([ ...acsIn('', 'e2e/AC-3.e2e.ts') ], [ 'AC-3' ])
  assert.ok(matchesAny('e2e/x.e2e.ts', [ 'e2e/**/*.e2e.ts' ]))
  assert.ok(matchesAny('e2e/a/b/x.e2e.ts', [ 'e2e/**/*.e2e.ts' ]))
  assert.ok(!matchesAny('src/x.ts', [ 'e2e/**' ]))
  assert.ok(globToRegExp('show/*.{json,yaml}').test('show/a.yaml'))
  const design = parseDraft(DESIGN)
  const shape = parseDraft(SHAPE)
  assert.deepEqual(affectedSlices({ step: 'shape', before: shape, after: parseDraft(SHAPE.replace('Reset sets the count to zero', 'Reset sets the count to zero at once')), design }), [ 2 ])
  assert.deepEqual(affectedSlices({ step: 'design', before: design, after: parseDraft(DESIGN.replace('"testIds": ["count"]', '"testIds": ["counter"]')) }), [ 1 ])
  assert.deepEqual(affectedSlices({ step: 'design', before: design, after: parseDraft(DESIGN.replace('   files: src/reset.mjs', '   files: src/reset.mjs, src/app.mjs')) }), [ 2 ])
  assert.deepEqual(affectedSlices({ step: 'design', before: design, after: parseDraft(DESIGN.replace('Pure functions in src/.', 'Pure functions.')) }), [])
})

test('slices pin the approved Shape the Design was written against: a waiting Shape warns, an approved newer one refuses', async () => {
  const f = await feature()
  const { ana, ben, world } = f
  const design = world.issues.get(7).comments.map((c) => c.body).find((b) => /"step":"design"/.test(b) && /"type":"checkpoint"/.test(b))
  assert.match(design, /"shapeVersion":"v1"/)
  // Shape v2 posted, not yet approved: slice 1 opens, with a note.
  await ana.run('draft', 'shape', '--reset')
  writeDraft(join(ana.dir(), 'shape.md'), SHAPE.replace('Reset sets the count to zero', 'Reset sets the count to zero at once'))
  ok(await ana.run('checkpoint', 'shape'))
  const opened = ok(await ana.run('slice', 'open', '1'))
  assert.match(opened.out, /^Note: Shape v2 awaits approval\. These slices pin Shape v1; if v2 is approved they go stale/m)
  // Once v2 is approved, Design v1 (written against v1) no longer pairs with it.
  ok(await ben.run('approve', 'shape', 'v2'))
  assert.match((await ana.run('slice', 'open', '2')).err, /Design v1 was written against Shape v1, but the approved Shape is v2/)
  assert.match(ok(await ana.run('status')).out, /- 1\. open, .*pinned to Shape v1 \/ Design v1 \(STALE/)
})

test('a test id named only in a show script or factory-foreman file is still new at base', async () => {
  const dev = developer(null, 'ana'); dev.g('config', 'user.name', 'Ana'); dev.g('config', 'user.email', 'ana@example.com')
  put(dev, 'src/app.mjs', 'export const ids = [ "count" ]\n')
  put(dev, 'show/AC-2.json', '{ "steps": [ { "click": "clear-read" } ] }\n')
  put(dev, 'tools/.factory-foreman/7/x.json', '{ "id": "reset-button" }\n')
  commit(dev, 'base', 'src/app.mjs', 'show/AC-2.json')
  dev.g('add', '-f', 'tools/.factory-foreman/7/x.json'); dev.g('commit', '-q', '-m', 'state')
  const fresh = await newTestIds(dev.ctx(), { base: dev.g('rev-parse', 'HEAD'), testIds: [ 'count', 'clear-read', 'reset-button' ], top: dev.cwd, show: CONFIG.tests.show.files })
  assert.deepEqual(fresh, [ 'clear-read', 'reset-button' ])
  // git failing isn't an answer: the gate refuses rather than call the id new.
  await assert.rejects(newTestIds(dev.ctx(), { base: 'no-such-ref', testIds: [ 'count' ], top: dev.cwd }), /Looking for test id count at no-such-ref failed: fatal/)
})

test('the gate tells a test file that checks something from one that only runs code', () => {
  for (const src of [
    "assert.equal(add(1), 2)", "assert(ok)", "await expect(page.getByTestId('x')).toBeVisible()", "expect.soft(n).toBe(1)", "expect(n).not.toBe(0)", "await expect.poll(() => n).toBe(1)",
    "n.should.equal(1)", "should(n).equal(1)", "t.assert.ok(x)", "await assert.rejects(f())", "expect<number>(n).toBe(1)", "expectTypeOf(n).toBeNumber()",
    "import { equal, ok } from 'node:assert/strict'\nequal(add(1), 2)", "import { strict as a } from 'node:assert'\na.equal(add(1), 2)", "import { expect as e } from 'chai'\ne(n).to.equal(1)",
    "const u = 'http://x'; expect(n).toBe(1)", "const r = /'/; expect(n).toBe(1)", "render(<div>Don't save</div>)\nexpect(n).toBe(1)", "const r = /\"/\nexpect(n).toBe(1)", "s.replace(/[^']+/g, '')\nexpect(n).toBe(1)",
    "import { test, expect as check } from '@playwright/test'\ntest('AC-1', () => check(n).toBe(1))", "import * as A from 'node:assert'\nA.equal(n, 1)", "expect<Array<number>>(n).toEqual([])", "const r = /a\\/\\//; expect(n).toBe(1)", "const u = `${base}//x`; expect(n).toBe(1)",
  ]) assert.ok(asserts(src), src)
  for (const src of [
    "add(1)", "// assert.equal(add(1), 2)\nadd(1)", "/* expect(x).toBe(1) */ add(1)", "const expected = 2; add(expected)", "import { assertNever } from './x.mjs'\nassertNever(x)",
    "const s = 'assert(x)'; add(1)", "const s = `expect(x)`; add(1)", "console.assert(add(1) === 2)", "expect.assertions(1); add(1)", "expect.hasAssertions(); add(1)",
    "import { equal } from './helpers.mjs'\nequal(add(1), 2)",
    "import { test } from '@playwright/test'\nimport { add } from '../src/counter'\ntest('AC-1', () => { add(1) })",
    "import { test as base, type Page } from '@playwright/test'\nbase('AC-1', async ({ page }: { page: Page }) => { await page.goto('/') })",
    "import { describe, it, vi } from 'vitest'\ndescribe('x', () => { it('AC-1', () => { vi.fn()(1) }) })",
  ]) assert.ok(!asserts(src), src)
})

test('the gate reads the failure, not the code frame quoting the test', () => {
  const ctx = { owned: [ 'src/counter.mjs' ], testIds: [ 'count' ] }
  // A page that won't load, with expect( and a test id only in the quoted source.
  const crash = "page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:4173/\n  3 | test('AC-1', async ({ page }) => {\n> 4 |   await page.goto('/')\n  5 |   await expect(page.getByTestId('count')).toHaveText('1')\nCall log:\n  - navigating to \"http://localhost:4173/\", waiting until \"load\""
  assert.equal(classify(crash, ctx).ok, false)
  assert.equal(classify("TypeError: Cannot read properties of undefined (reading 'x')\n> 7 |   expect(add(1)).toEqual(2)", ctx).ok, false)
  assert.equal(classify("page.goto: Timeout 30000ms exceeded.\n> 9 | await page.getByTestId('count').click()", ctx).ok, false)
  // Imports match by path, not by suffix text.
  assert.equal(classify("Cannot find module './unter' imported from e2e/a.mjs", ctx).ok, false)
  assert.equal(classify("Failed to resolve import \"./\" from \"e2e/a.ts\"", ctx).ok, false)
  assert.equal(classify('Failed to resolve import "../src/counter" from "e2e/a.ts". Does the file exist?', ctx).ok, true)
  assert.equal(classify('Failed to resolve import "../lib/counter" from "e2e/a.ts". Does the file exist?', ctx).ok, false)
  // Vitest and Playwright JUnit: nested suites, CDATA bodies, file attributes.
  const xml = '<testsuites><testsuite name="e2e/a.spec.ts" file="e2e/a.spec.ts"><testcase name="AC-1: x" classname="e2e/a.spec.ts"><failure message="expect(received).toBe(expected)" type="AssertionError"><![CDATA[AssertionError: expected 1 to be 2 // Object.is equality\n ❯ e2e/a.spec.ts:4:20]]></failure><system-out>log</system-out></testcase></testsuite></testsuites>'
  const [ c ] = parseJUnit(xml)
  assert.deepEqual([ c.name, c.file, c.outcome ], [ 'AC-1: x', 'e2e/a.spec.ts', 'failed' ])
  assert.equal(classify(c.text, ctx).kind, 'assertion')
})

test('open picks up where a stopped run left off; iterate on the same commit only re-tags; merge records a PR merged on GitHub and checks its base', async () => {
  const f = await feature()
  const { ana, ben, world } = f
  // createPr fails once: the branch is pushed, the PR isn't.
  const as = world.as.bind(world)
  let failOnce = true
  world.as = (login) => { const gh = as(login); return { ...gh, createPr: async (o) => { if (failOnce) { failOnce = false; throw new Error('gh pr create failed: network') } return gh.createPr(o) } } }
  assert.equal((await ana.run('slice', 'open', '1')).code, 1)
  ok(await ana.run('slice', 'open', '1'))
  world.as = as
  ana.g('switch', '-q', 'factory-foreman/7-slice-1')
  put(ana, 'e2e/AC-1.ac.mjs', TEST_1)
  commit(ana, 'AC tests', 'e2e/AC-1.ac.mjs')
  ok(await ana.run('slice', 'tests', '1', '--save'))
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  await reviewed(ana, 1)
  ok(await ana.run('slice', 'iterate', '1'))
  const tip = ana.g('rev-parse', 'HEAD')
  world.tags.delete('factory-foreman/7/slice-1/iter-1')
  assert.match(ok(await ana.run('slice', 'iterate', '1')).out, /is already iteration 1 of slice 1/)
  assert.equal(world.tags.get('factory-foreman/7/slice-1/iter-1'), tip)
  // Someone retargets the PR: merge refuses until it's put back.
  const pr = [ ...world.issues.values() ].find((i) => i.pr?.head === 'factory-foreman/7-slice-1')
  pr.pr.reviews.push({ login: 'ben', type: 'User', state: 'APPROVED', commit: tip, at: '2026-11-10T13:00:00Z' })
  world.checks = new Map([ [ tip, [ { name: 'CI', state: 'success' } ] ] ])
  pr.pr.base = 'main'
  assert.match((await ben.run('slice', 'merge', '1')).err, /is factory-foreman\/7-slice-1 into main, but slice 1 is factory-foreman\/7-slice-1 into factory-foreman\/7/)
  pr.pr.base = 'factory-foreman/7'
  // Merged on GitHub by hand: merge records it instead of refusing forever.
  pr.state = 'MERGED'
  pr.pr.merged = { sha: tip, by: 'ben' }
  assert.match(ok(await ben.run('slice', 'merge', '1')).out, /was already merged at [0-9a-f]{7}; recorded it/)
  assert.match(world.issues.get(7).body, /- \[x\] 1\. Counter/)
})

test('real reporters: Playwright and Vitest JUnit, and a Playwright run that stops on a missing import', () => {
  const fixture = (name) => readFileSync(new URL(`./fixtures/junit/${name}`, import.meta.url), 'utf8')
  const ctx = { owned: [ 'src/remove.ts', 'src/undo.ts' ], testIds: [ 'remove' ] }
  const pw = parseJUnit(fixture('playwright.xml'))
  assert.deepEqual(pw.map((c) => [ c.name, c.file, c.type ]), [ [ 'AC-1: assertion fails', 'fail.e2e.ts', 'expect.toHaveText' ], [ 'AC-2: waits for a missing test id', 'fail.e2e.ts', 'TimeoutError' ], [ 'AC-3: plain toBe', 'fail.e2e.ts', 'expect.toBe' ] ])
  // An element found with the wrong text is an assertion; a test id never found is a locator wait.
  assert.deepEqual(pw.map((c) => { const r = classify(c.text, ctx, c.type); return [ r.kind, r.ok ] }), [ [ 'assertion', true ], [ 'locator', true ], [ 'assertion', true ] ])
  assert.equal(classify(pw[1].text, { ...ctx, testIds: [] }, pw[1].type).ok, false)
  const vt = parseJUnit(fixture('vitest.xml'))
  assert.deepEqual(vt.map((c) => [ c.name, c.file, c.type ]), [ [ 'src/fail.test.ts', 'src/fail.test.ts', 'Error' ], [ 'AC-6: vitest assertion', 'src/fail2.test.ts', 'AssertionError' ] ])
  assert.deepEqual(vt.map((c) => { const r = classify(c.text, ctx, c.type); return [ r.kind, r.ok ] }), [ [ 'import', true ], [ 'assertion', true ] ])
  // Playwright reports nothing when a file can't import; the gate reads its output.
  const out = fixture('playwright-import.txt')
  assert.deepEqual(classify(out, ctx), { kind: 'import', detail: '/work/src/remove', ok: true, why: 'imports /work/src/remove, which the slice adds' })
  assert.equal(classify(out, { ...ctx, owned: [ 'src/undo.ts' ] }).ok, false)
  assert.match(classify("Error: Cannot find module '/tmp/ffg-Ab12/a/src/readingList' imported from /tmp/ffg-Ab12/a/e2e/x.e2e.ts", ctx).why, /^imports src\/readingList, which isn't a file the slice adds/)
  // A chained locator (a row, then its new button) that ends in the test's own timeout.
  const chained = parseJUnit(fixture('playwright-chained.xml'))
  assert.deepEqual(chained.map((c) => classify(c.text, { owned: [], testIds: [ 'item-remove' ] }, c.type)), [ { kind: 'locator', detail: 'item-remove', ok: true, why: "waits for test id item-remove, which the slice's contract adds" } ])
  assert.equal(classify(chained[0].text, { owned: [], testIds: [] }, chained[0].type).detail, 'item-remove')
  assert.equal(classify(chained[0].text, { owned: [], testIds: [] }, chained[0].type).ok, false)
  // Only the chain's final target may be new; ids before it must exist at base; unions and nested filters don't count; every error must be such a wait.
  const wait = (expr, head = 'Error: locator.click: Test timeout of 30000ms exceeded.') => `${head}\nCall log:\n  - waiting for ${expr}\n`
  const ids = { owned: [], testIds: [ 'item-remove' ], known: [ 'item', 'summary' ] }
  assert.equal(classify(wait("getByTestId('item').filter({ hasText: 'Dune' }).getByTestId('item-remove')"), ids).ok, true)
  assert.match(classify(wait("getByTestId('itemz').getByTestId('item-remove')"), ids).why, /waits on test id itemz, which neither base nor the slice's contract has/)
  assert.equal(classify(wait("getByTestId('item').filter({ hasNot: getByTestId('item-remove') })"), ids).ok, false)
  assert.equal(classify(wait("getByTestId('itemz').or(getByTestId('item-remove'))"), ids).ok, false)
  assert.equal(classify(`${wait("getByTestId('summaryy')", 'Error: expect(locator).toHaveText(expected) failed')}\n${wait("getByTestId('item-remove')")}`, ids).ok, false)
  assert.equal(classify(`${wait("getByTestId('item-remove')", 'Error: expect(locator).toBeVisible() failed\n\nLocator: getByTestId(\'item-remove\')\nReceived: <element(s) not found>')}\n\n\nError: page.waitForTimeout: Test ended.\n`, ids).ok, false)
  assert.equal(classify("Error: expect(locator).toHaveText(expected) failed\nCall log:\n  - Expect \"toHaveText\" with timeout 500ms\n  - waiting for getByTestId('item-remove') getByTestId('summary') with timeout 500ms\n  - locator resolved to <p>\nTimeout 500ms exceeded.", ids).kind, 'assertion')
  // The same cases from a real Playwright run: only waits that end on the new id, through ids base has, count.
  const real = parseJUnit(fixture('playwright-locators.xml')).map((c) => { const r = classify(c.text, { owned: [], testIds: [ 'item-remove' ], known: [ 'item', 'summary', 'new-title', 'add' ] }, c.type); return [ c.name, r.kind, r.ok ] })
  assert.deepEqual(real, [ [ 'real chain', 'locator', true ], [ 'a typo parent', 'locator', false ], [ 'b hasNot', 'locator', false ], [ 'c or', 'locator', false ], [ 'soft typo then new', 'locator', false ], [ 'custom message', 'assertion', true ], [ 'found wrong text', 'assertion', true ], [ 'soft new then hang', 'other', false ], [ 'expect new visible', 'locator', true ] ])
  const real2 = Object.fromEntries(parseJUnit(fixture('playwright-locators-2.xml')).map((c) => [ c.name, classify(c.text, { owned: [], testIds: [ 'item-remove' ], known: [ 'item', 'summary', 'new-title', 'add', 'filter', 'item-title', 'item-toggle' ] }, c.type).ok ]))
  assert.deepEqual(real2, {
    'role chain': true, 'css parent': true, 'nth first': true, frame: true, 'count new': true, 'visible new': true, 'unquoted css': true, 'quoted css': true,
    'text array existing': true, 'count existing': true, 'checked existing': true, 'hidden new not': true, 'escaped quote': true,
    'soft found then hang': false, 'soft new then promise hang': false, 'soft new then throw string': false, 'soft new then goto bad': false,
    'has filter': false, 'regex id': false, 'typo then new': false, 'typo count': false,
  })
  // Sections from real runs: hook timeouts head the pending error, toPass's call log and diffs with blank lines stay in one error.
  const known = [ 'item', 'items', 'summary', 'new-title', 'add', 'filter', 'item-title', 'item-toggle' ]
  const verdicts = Object.fromEntries([ 'x', 'y', 'z' ].flatMap((f) => parseJUnit(fixture(`playwright-sections-${f}.xml`)).map((c) => [ c.name, classify(c.text, { owned: [], testIds: [ 'item-remove' ], known }, c.type).ok ])))
  assert.deepEqual(verdicts, {
    'x timeout in click': true, 'x timeout in expect': true, 'x timeout in expect existing': true, 'x multiline diff': true, 'x multiline diff new id after': true, 'x aria': true,
    'x screenshot existing': false, 'x screenshot new': true, 'x text array new': true, 'x poll': true, 'x toPass': true, 'x step': true, 'x two soft new': true,
    'y hook hang': false, 'y hook goto': false, 'y toPass hang': true, 'before › z beforeEach new': true, 'after › z afterEach new only': false,
  })
  // Hooks: a pending wait on the new id passes; a hang or throw elsewhere next to one doesn't.
  const hooks = Object.fromEntries([ 'q2', 'q5', 'q6' ].flatMap((f) => parseJUnit(fixture(`playwright-hooks-${f}.xml`)).map((c) => [ c.name, classify(c.text, { owned: [], testIds: [ 'item-remove' ], known }, c.type).ok ])))
  assert.deepEqual(Object.entries(hooks).filter(([ , ok ]) => ok).map(([ name ]) => name).sort(), [ 'be click › q6 be pending click', 'be expect › q6 be pending expect' ])
  assert.ok(Object.keys(hooks).length >= 9)
  // A Vitest string diff with a line starting "waiting for" isn't a Playwright call log.
  assert.equal(classify('AssertionError: expected \'a\' to be \'b\'\n\n- Expected\n+ Received\n\n- waiting for x\n+ done', ctx, 'AssertionError').kind, 'assertion')
  // Nested suites and tests straight under <testsuites> (node's reporter) all count.
  const nested = parseJUnit('<testsuites><testsuite name="e" file="e2e/a.mjs"/><testsuite name="a" file="e2e/b.mjs"><testsuite name="d"><testcase name="AC-1 x"/></testsuite><testcase name="AC-2 y"><failure message="AssertionError: no" type="AssertionError"/></testcase></testsuite><testcase name="AC-3 z" file="e2e/c.mjs"/></testsuites>')
  assert.deepEqual(nested.map((c) => [ c.name, c.file, c.outcome ]), [ [ 'AC-1 x', 'e2e/b.mjs', 'passed' ], [ 'AC-2 y', 'e2e/b.mjs', 'failed' ], [ 'AC-3 z', 'e2e/c.mjs', 'passed' ] ])
})

test('merge records a GitHub merge only with approval at the head and green CI; a closed slice can be opened again; forks are ignored', async () => {
  const f = await feature()
  const { ana, ben, world } = f
  await frozenSlice1(f)
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  await reviewed(ana, 1)
  ok(await ana.run('slice', 'iterate', '1'))
  const tip = ana.g('rev-parse', 'HEAD')
  const pr = [ ...world.issues.values() ].find((i) => i.pr?.head === 'factory-foreman/7-slice-1')
  // Merged on GitHub with no approval and no CI: not recorded.
  pr.state = 'MERGED'
  pr.pr.merged = { sha: tip, by: 'ana' }
  assert.match((await ben.run('slice', 'merge', '1')).err, /isn't approved at its head .*it was merged on GitHub; record it by hand/)
  // A fork's PR from a branch of the same name is ignored.
  world.issues.set(99, { number: 99, title: 'fork', body: '', url: 'x', state: 'OPEN', comments: [], artifacts: [], pr: { head: 'factory-foreman/7-slice-2', base: 'factory-foreman/7', fork: true, reviews: [], assignees: [] } })
  assert.equal(JSON.parse(ok(await ana.run('slice', 'list', '--json')).out)['2'], undefined)
  // Slice 2 opened, then its PR closed unmerged: it can be opened again.
  pr.state = 'OPEN'; pr.pr.merged = null
  const two = JSON.parse(ok(await ana.run('slice', 'open', '2', '--json')).out)
  world.issues.get(two.pr).state = 'CLOSED'
  assert.equal(JSON.parse(ok(await ana.run('slice', 'list', '--json')).out)['2'], undefined)
  const again = JSON.parse(ok(await ana.run('slice', 'open', '2', '--json')).out)
  assert.notEqual(again.pr, two.pr)
})

test('evidence providers: built in or a package from the repo, refused when malformed', async () => {
  const top = mkdtempSync(join(tmpdir(), 'ff-prov-'))
  writeFileSync(join(top, 'package.json'), '{ "name": "t", "type": "module" }')
  assert.deepEqual((await loadProviders({ evidence: { providers: null } }, top)).map((p) => p.name), [ 'agent-browser' ])
  mkdirSync(join(top, 'node_modules', 'my-evidence'), { recursive: true })
  writeFileSync(join(top, 'node_modules', 'my-evidence', 'package.json'), '{ "name": "my-evidence", "type": "module", "exports": "./index.mjs" }')
  writeFileSync(join(top, 'node_modules', 'my-evidence', 'index.mjs'), "export default { name: 'mine', collect: async () => ({ ok: true, files: [], links: [], summary: 'x' }) }\n")
  assert.deepEqual((await loadProviders({ evidence: { providers: [ 'agent-browser', 'my-evidence' ] } }, top)).map((p) => p.name), [ 'agent-browser', 'mine' ])
  await assert.rejects(loadProviders({ evidence: { providers: [ 'not-installed' ] } }, top), /isn't installed in this repo/)
  mkdirSync(join(top, 'node_modules', 'bad-evidence'), { recursive: true })
  writeFileSync(join(top, 'node_modules', 'bad-evidence', 'package.json'), '{ "name": "bad-evidence", "type": "module", "exports": "./index.mjs" }')
  writeFileSync(join(top, 'node_modules', 'bad-evidence', 'index.mjs'), "export default { name: 'mine' }\n")
  await assert.rejects(loadProviders({ evidence: { providers: [ 'bad-evidence' ] } }, top), /isn't an evidence provider/)
})

test('slice iterate publishes evidence under slices/<n>/iter-<k>/ and links it pinned; a gate provider records the head run; a failing provider stops it', async () => {
  const f = await feature()
  const { ana, world, origin } = f
  await frozenSlice1(f)
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  await reviewed(ana, 1)
  // A provider like the Playwright one (adjusts the head run, collects from its
  // checkout) and one like agent-browser (collects afterwards).
  const seen = []
  const recorder = {
    name: 'recorder',
    headRun: ({ run, env }) => { seen.push(run.join(' ')); return { run: [ ...run ], env: { ...env, RECORDING: '1' } } },
    collect: ({ cwd, out }) => { writeFileSync(join(out, 'run.webm'), `video from ${cwd.split('/').pop()}`); return { ok: true, files: [ { path: join(out, 'run.webm'), name: 'run.webm', kind: 'video', label: 'AC-1 run' } ], links: [], summary: '1 video' } },
  }
  const shots = { name: 'shots', collect: ({ out }) => { writeFileSync(join(out, 'after.png'), 'png'); return { ok: true, files: [ { path: join(out, 'after.png'), name: 'after.png', kind: 'image', label: 'AC-1 after' } ], links: [], summary: '1 screenshot' } } }
  ana.loadProviders = [ recorder, shots ]
  const runIt = (...a) => main(a, () => ({ ...ana.ctx(), loadProviders: async () => ana.loadProviders }))
  const it = JSON.parse(ok(await runIt('slice', 'iterate', '1', '--json')).out)
  assert.deepEqual(seen, [ 'node run-ac.mjs e2e/AC-1.ac.mjs' ])
  const commit7 = it.iteration.evidence
  assert.ok(commit7)
  // The App stored the commit the CLI made, from blobs the developer uploaded.
  assert.deepEqual(world.media.get(`7/${commit7}`).files.map((f) => f.path), [ 'slices/1/iter-1/recorder-run.webm', 'slices/1/iter-1/shots-after.png' ])
  assert.ok(world.log.some((e) => e.op === 'storeMedia' && e.commit === commit7 && e.by === world.botLogin))
  assert.equal(origin('for-each-ref', 'refs/factory-foreman', 'refs/heads/factory-foreman-assets'), '')
  // Collected from the gate's head checkout ("b"), before it was removed.
  assert.equal(String(await world.as('ana').blob(commit7, 'slices/1/iter-1/recorder-run.webm')), 'video from b')
  const pr = [ ...world.issues.values() ].find((i) => i.pr?.head === 'factory-foreman/7-slice-1')
  const comment = pr.comments.at(-1).body
  assert.match(comment, /\*\*Evidence\*\* \(pinned at [0-9a-f]{7}\)/)
  assert.ok(comment.includes(`[AC-1 run](https://github.com/owner/sandbox/blob/${commit7}/slices/1/iter-1/recorder-run.webm?raw=true)`), comment)
  assert.ok(comment.includes(`![AC-1 after](https://github.com/owner/sandbox/blob/${commit7}/slices/1/iter-1/shots-after.png?raw=true)`), comment)
  // A provider that isn't ok stops the iteration before anything is pushed.
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1 // again\n')
  commit(ana, 'again', 'src/counter.mjs')
  await reviewed(ana, 1)
  ana.loadProviders = [ { name: 'broken', collect: () => ({ ok: false, files: [], links: [], summary: 'no videos were recorded' }) } ]
  const before = origin('rev-parse', 'refs/heads/factory-foreman/7-slice-1')
  assert.match((await runIt('slice', 'iterate', '1')).err, /Evidence for slice 1 at [0-9a-f]{7} isn't right:\n {2}- broken: no videos were recorded/)
  assert.equal(origin('rev-parse', 'refs/heads/factory-foreman/7-slice-1'), before)
})

test('core holds no test framework: no Playwright imports or names in its source', () => {
  const files = execFileSync('git', [ 'ls-files', '--cached', '--others', '--exclude-standard', 'src' ], { cwd: new URL('../', import.meta.url), encoding: 'utf8' }).split('\n').filter(Boolean)
  for (const file of files) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(text, /from ['"]@?playwright|require\(['"]@?playwright/, file)
  }
})

test('a media commit is the App\'s, made locally with no parent; the same files make the same commit; bad names are refused', async () => {
  const f = await feature()
  const { ana } = f
  const { buildMedia, publishMedia } = await import('../src/media/media.mjs')
  const ctx = ana.ctx()
  const file = (name, text) => { const p = join(ana.cwd, '..', `${name}-${Date.now()}-${Math.random()}`); writeFileSync(p, text); return p }
  const one = await buildMedia(ctx, { n: 7, folder: 'slices/1/iter-1', files: [ { name: 'shot.png', path: file('b', 's1') } ] })
  const media = (...a) => execFileSync('git', [ '--git-dir', join(ana.cwd, '.factory-foreman', 'media.git'), ...a ], { encoding: 'utf8' }).trim()
  assert.equal(media('ls-tree', '-r', '--name-only', one.commit), 'slices/1/iter-1/shot.png')
  assert.equal(media('log', '-1', '--format=%P|%an|%cn|%s', one.commit), '|my-factory-foreman[bot]|my-factory-foreman[bot]|factory-foreman media for #7')
  assert.equal(one.url('shot.png'), `https://github.com/owner/sandbox/blob/${one.commit}/slices/1/iter-1/shot.png?raw=true`)
  // Later, the same bytes: the same commit, so links don't change.
  ctx.now = () => new Date('2030-01-01T00:00:00Z')
  assert.equal((await buildMedia(ctx, { n: 7, folder: 'slices/1/iter-1', files: [ { name: 'shot.png', path: file('c', 's1') } ] })).commit, one.commit)
  // Publishing uploads each file and queues one store-media write; a stored commit isn't sent again.
  const gh = f.world.as('ana')
  await publishMedia(ctx, gh, 7, one.commit)
  await publishMedia(ctx, gh, 7, one.commit)
  assert.equal(f.world.log.filter((e) => e.op === 'storeMedia').length, 1)
  assert.equal(String(await gh.blob(one.commit, 'slices/1/iter-1/shot.png')), 's1')
  await assert.rejects(publishMedia(ctx, gh, 7, 'e'.repeat(40)), /made in another checkout and isn't on GitHub yet/)
  // What the workflow is sent rebuilds exactly this commit: a tree from the paths and
  // blobs, then the App's identity at that date, no parent, and the message.
  const sent = []
  await publishMedia(ctx, { repo: 'owner/sandbox', mediaStored: async () => false, uploadBlob: gh.uploadBlob, storeMedia: (n, op) => sent.push(op) }, 7, one.commit)
  const op = sent[0]
  const index = join(ana.cwd, '..', `index-${Date.now()}`)
  for (const f of op.files) execFileSync('git', [ '--git-dir', join(ana.cwd, '.factory-foreman', 'media.git'), 'update-index', '--add', '--cacheinfo', `100644,${f.blob},${f.path}` ], { env: { ...process.env, GIT_INDEX_FILE: index } })
  const tree = execFileSync('git', [ '--git-dir', join(ana.cwd, '.factory-foreman', 'media.git'), 'write-tree' ], { env: { ...process.env, GIT_INDEX_FILE: index }, encoding: 'utf8' }).trim()
  const who = `${PUBLISHER.author.name} <${PUBLISHER.author.email}> ${Date.parse(op.date) / 1000} +0000`
  const rebuilt = execFileSync('git', [ 'hash-object', '-t', 'commit', '--stdin' ], { input: `tree ${tree}\nauthor ${who}\ncommitter ${who}\n\nfactory-foreman media for #7\n`, encoding: 'utf8' }).trim()
  assert.equal(rebuilt, one.commit)
  await assert.rejects(buildMedia(ctx, { n: 7, folder: 'x/../y', files: [ { name: 'a.png', path: file('h', '1') } ] }), /isn't a plain folder path/)
  await assert.rejects(buildMedia(ctx, { n: 7, folder: 'x', files: [ { name: 'a.png', path: file('e', '1') }, { name: 'a.png', path: file('f', '2') } ] }), /both called a\.png/)
  await assert.rejects(buildMedia(ctx, { n: 7, folder: 'x', files: [ { name: '..', path: file('g', '1') } ] }), /isn't a plain file name/)
})

test('the agent-browser provider replays at base and head from checkouts: base trouble is evidence, a head failure isn\'t ok', async () => {
  const f = await feature()
  const { ana } = f
  const { agentBrowserEvidence } = await import('../src/evidence/agent-browser.mjs')
  ok(await ana.run('slice', 'open', '1'))
  ana.g('switch', '-q', 'factory-foreman/7-slice-1')
  put(ana, 'show/AC-1.json', JSON.stringify({ ac: 'AC-1', says: 'adds one', steps: [ { click: 'count' } ] }))
  commit(ana, 'show', 'show/AC-1.json')
  const testsCommit = ana.g('rev-parse', 'HEAD')
  const slice = { tests: { commit: testsCommit, show: { 'show/AC-1.json': 'x' } } }
  const out = mkdtempSync(join(tmpdir(), 'ff-ab-'))
  const calls = []
  const replay = (fail) => async (ctx, { cwd, shots }) => {
    calls.push([ shots.prefix, cwd.split('/').pop() ])
    if (fail === 'throw') throw new Error("The preview server isn't up")
    writeFileSync(join(shots.dir, `${shots.prefix}-AC-1-open.png`), 'png')
    return [ { path: 'show/AC-1.json', ac: 'AC-1', ok: !fail, failed: fail ? { step: 1, error: 'no element' } : null, shots: [ { path: join(shots.dir, `${shots.prefix}-AC-1-open.png`), moment: 'open' } ] } ]
  }
  const run = (base, head) => agentBrowserEvidence.collect({ ctx: { ...ana.ctx(), replayShow: async (c, o) => (o.shots.prefix === 'base' ? base : head)(c, o) }, slice, base: ana.g('rev-parse', 'factory-foreman/7'), head: testsCommit, config: { preview: { start: [ 'x' ], url: 'http://localhost:1' } }, top: ana.cwd, out })
  const good = await run(replay('fail'), replay(null))
  assert.equal(good.ok, true)
  assert.deepEqual(calls, [ [ 'base', 'a' ], [ 'head', 'b' ] ])
  assert.deepEqual(good.files.map((x) => x.label), [ 'AC-1 before (base), page open', 'AC-1 after (head), page open' ])
  const noBase = await run(replay('throw'), replay(null))
  assert.equal(noBase.ok, true)
  assert.match(noBase.summary, /the app didn't run at base \(The preview server isn't up\)/)
  const badHead = await run(replay('fail'), replay('fail'))
  assert.equal(badHead.ok, false)
  assert.match(badHead.summary, /AC-1 stops at step 1 at head: no element/)
})

test('the evidence section is text: provider names, labels, summaries and links can\'t add markup or records', async () => {
  const { evidenceSection } = await import('../src/evidence/providers.mjs')
  const section = evidenceSection([ { name: 'x<!-- factory-foreman:record {"a":"', summary: 'ok\n<!-- factory-foreman:record {', files: [ { kind: 'image', label: 'a](http://evil)[b', published: 'p.png' } ], links: [ { label: 'l', url: 'javascript:alert(1)' }, { label: 'r', url: 'https://example.com/r' } ] } ], (n) => `https://github.com/o/r/blob/c/${n}?raw=true`)
  assert.doesNotMatch(section, /<!--/)
  assert.doesNotMatch(section, /javascript:/)
  assert.match(section, /!\[ahttp:\/\/evilb\]\(https:\/\/github\.com\/o\/r\/blob\/c\/p\.png\?raw=true\)/)
  assert.match(section, /\[r\]\(https:\/\/example\.com\/r\)/)
})

test('a retried iteration publishes its evidence once, at the same commit, when the slice push failed first', async () => {
  const f = await feature()
  const { ana, world } = f
  await frozenSlice1(f)
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  await reviewed(ana, 1)
  // The same screenshot on the retry (reuse checks the bytes).
  const shots = { name: 'shots', collect: ({ out }) => { writeFileSync(join(out, 'after.png'), 'png'); return { ok: true, files: [ { path: join(out, 'after.png'), name: 'after.png', kind: 'image', label: 'AC-1 after' } ], links: [], summary: '1 screenshot' } } }
  const runIt = (...a) => main(a, () => ({ ...ana.ctx(), loadProviders: async () => [ shots ] }))
  // The slice push fails once, before anything is published.
  const flag = join(ana.cwd, '..', `fail-push-${Date.now()}`)
  writeFileSync(flag, '1')
  writeFileSync(join(ana.cwd, '.git', 'hooks', 'pre-push'), `#!/bin/sh\n[ -f "${flag}" ] && { rm -f "${flag}"; echo "network down" >&2; exit 1; }\nexit 0\n`, { mode: 0o755 })
  assert.equal((await runIt('slice', 'iterate', '1')).code, 2)
  assert.equal(world.media?.size ?? 0, 0)
  const it = JSON.parse(ok(await runIt('slice', 'iterate', '1', '--json')).out)
  assert.deepEqual([ ...world.media.keys() ], [ `7/${it.iteration.evidence}` ])
})

// Show scripts (D82): written in the ignored state folder, frozen into a media
// commit by slice tests --save, replayed from there; never on the branch.
const PREVIEW = { preview: { start: [ 'node', '-e', '' ], url: 'http://localhost:1' } }
const SCRIPT = { ac: 'AC-1', says: 'adds one', url: '/', steps: [ { click: 'count' } ] }
const KEY = 'slices/1/show/AC-1.json'
const sha = (t) => createHash('sha256').update(t).digest('hex')
const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const showRun = (dev, replayed) => (...argv) => main(argv, () => ({ ...dev.ctx(), loadProviders: async () => [], replayShow: async (ctx, { scripts }) => { replayed.push(...scripts); return scripts.map(({ path, script }) => ({ path, ac: script.ac, says: script.says, ok: true, failed: null, shots: [] })) } }))
const media = (dev, ...a) => execFileSync('git', [ '--git-dir', mediaDir(dev.ctx()), ...a ], { encoding: 'utf8' }).trim()

test('show scripts are frozen off the branch: --save keeps them in a media commit, pinned by hash, and only an approved --replace changes them', async () => {
  const f = await feature({ config: PREVIEW })
  const { ana, world } = f
  ok(await ana.run('slice', 'open', '1'))
  ana.g('switch', '-q', 'factory-foreman/7-slice-1')
  const dir = join(ana.dir(), 'show', '1')
  assert.match(ok(await ana.run('slice', 'tests', '1')).out, /Commit only the test files/)
  // A committed show script is refused with where it goes now.
  put(ana, 'e2e/AC-1.ac.mjs', TEST_1)
  put(ana, 'show/AC-1.json', JSON.stringify(SCRIPT))
  commit(ana, 'AC tests', 'e2e/AC-1.ac.mjs', 'show/AC-1.json')
  assert.match((await ana.run('slice', 'tests', '1', '--save')).err, new RegExp(`show/AC-1\\.json is a show script, and show scripts no longer go on a branch: move it to ${esc(dir)}/ and amend the tests commit without it`))
  ana.g('rm', '-q', '--cached', 'show/AC-1.json'); ana.g('commit', '-q', '--amend', '--no-edit')
  rmSync(join(ana.cwd, 'show'), { recursive: true })
  // Only plain .json files in the folder.
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'notes.txt'), 'x')
  assert.match((await ana.run('slice', 'tests', '1', '--save')).err, /notes\.txt isn't a show script/)
  rmSync(join(dir, 'notes.txt'))
  writeFileSync(join(dir, 'AC-1.json'), JSON.stringify(SCRIPT))
  // The media is stored before the branch is pushed: a failed push leaves it on GitHub, nothing frozen.
  const flag = join(ana.cwd, '..', `fail-push-${Date.now()}`)
  writeFileSync(flag, '1')
  writeFileSync(join(ana.cwd, '.git', 'hooks', 'pre-push'), `#!/bin/sh\n[ -f "${flag}" ] && { rm -f "${flag}"; echo "network down" >&2; exit 1; }\nexit 0\n`, { mode: 0o755 })
  assert.match((await ana.run('slice', 'tests', '1', '--save')).err, /Pushing factory-foreman\/7-slice-1 failed/)
  assert.equal(world.media.size, 1)
  const frozen = JSON.parse(ok(await ana.run('slice', 'tests', '1', '--save', '--json')).out)
  assert.deepEqual(frozen.show, { [KEY]: sha(JSON.stringify(SCRIPT)) })
  assert.match(frozen.showMedia, /^[0-9a-f]{40}$/)
  assert.deepEqual([ ...world.media.keys() ], [ `7/${frozen.showMedia}` ])
  // Nothing under show/ on the branch, and the working tree stays clean.
  assert.doesNotMatch(f.origin('ls-tree', '-r', '--name-only', 'factory-foreman/7-slice-1'), /show/)
  assert.equal(ana.g('status', '--porcelain'), '')

  // Replacing needs a change: the tests commit, or the show scripts.
  const person = (...argv) => main(argv, () => ({ ...ana.ctx(), isTTY: true, prompt: async () => 'y' }))
  const replace = [ 'slice', 'tests', '1', '--save', '--replace', '--json' ]
  assert.match((await person(...replace)).err, /still at the frozen tests [0-9a-f]{7} and the show scripts in .* are as frozen/)
  // In the chat, the person approves what the scripts say; a swap after the prompt is refused.
  const asks = mkdtempSync(join(tmpdir(), 'ff-asks-'))
  const agentEnv = { CLAUDECODE: '1', FACTORY_FOREMAN_ASKS_DIR: asks, FACTORY_FOREMAN_ASK_SESSION: 's-1' }
  const chat = (env, ...argv) => main(argv, () => ({ ...ana.ctx(), isTTY: false, env }))
  const fixed = { ...SCRIPT, says: 'adds exactly one' }
  writeFileSync(join(dir, 'AC-1.json'), JSON.stringify(fixed))
  const asked = JSON.parse(ok(await chat(agentEnv, ...replace, '--ask-ticket', 'toolu_1')).out)
  assert.match(asked.summary, new RegExp(`Show scripts \\(media [0-9a-f]{7}\\):\\n  - AC-1\\.json \\(changed\\): AC-1, says "adds exactly one", sha256 ${sha(JSON.stringify(fixed)).slice(0, 12)}`))
  writeFileSync(join(dir, 'AC-1.json'), JSON.stringify({ ...fixed, steps: [ { click: 'elsewhere' } ] }))
  assert.match((await chat({ ...agentEnv, FACTORY_FOREMAN_ASK: asked.nonce }, ...replace)).err, /What you were asked to approve changed before it ran/)
  writeFileSync(join(dir, 'AC-1.json'), JSON.stringify(fixed))
  const again = JSON.parse(ok(await chat(agentEnv, ...replace, '--ask-ticket', 'toolu_2')).out)
  const replaced = JSON.parse(ok(await chat({ ...agentEnv, FACTORY_FOREMAN_ASK: again.nonce }, ...replace)).out)
  assert.notEqual(replaced.showMedia, frozen.showMedia)
  assert.deepEqual(replaced.replaced.map((r) => r.via), [ 'claude-code-ask' ])
  // Edited after freezing: changes nothing, the replay reads the frozen copy.
  writeFileSync(join(dir, 'AC-1.json'), JSON.stringify({ ...SCRIPT, says: 'edited later' }))

  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  await reviewed(ana, 1)
  const replayed = []
  const run = showRun(ana, replayed)
  // A show script committed after the tests commit is refused.
  put(ana, 'show/AC-1.json', JSON.stringify(SCRIPT))
  commit(ana, 'sneak', 'show/AC-1.json')
  assert.match((await run('slice', 'iterate', '1')).err, /show\/AC-1\.json is a new AC test or show script/)
  ana.g('reset', '-q', '--hard', 'HEAD~1')
  // Tampered in the local media repo: refused before anything runs.
  const tampered = JSON.stringify({ ...fixed, steps: [ { click: 'other' } ] })
  const blob = media(ana, 'rev-parse', `${replaced.showMedia}:${KEY}`)
  const forged = execFileSync('git', [ '--git-dir', mediaDir(ana.ctx()), 'hash-object', '-w', '--stdin' ], { input: tampered, encoding: 'utf8' }).trim()
  media(ana, 'replace', blob, forged)
  assert.match((await run('slice', 'iterate', '1')).err, /slices\/1\/show\/AC-1\.json was frozen by slice tests in media [0-9a-f]{12} and has changed/)
  media(ana, 'replace', '-d', blob)
  // From GitHub, with no local media repo: tampered, gone, or never published.
  rmSync(mediaDir(ana.ctx()), { recursive: true, force: true })
  world.blobs.set(`${replaced.showMedia}:${KEY}`, Buffer.from(tampered))
  assert.match((await run('slice', 'iterate', '1')).err, /slices\/1\/show\/AC-1\.json was frozen by slice tests in media [0-9a-f]{12} and has changed/)
  world.blobs.delete(`${replaced.showMedia}:${KEY}`)
  const stored = world.media.get(`7/${replaced.showMedia}`)
  world.media.set(`7/${replaced.showMedia}`, { ...stored, files: [] })
  assert.match((await run('slice', 'iterate', '1')).err, /slices\/1\/show\/AC-1\.json was frozen by slice tests in media [0-9a-f]{12} and is gone/)
  world.media.delete(`7/${replaced.showMedia}`)
  assert.match((await run('slice', 'iterate', '1')).err, /frozen show scripts \(media [0-9a-f]{12}\) aren't published yet: run factory-foreman slice tests 1 --save again in the checkout that froze them/)
  world.media.set(`7/${replaced.showMedia}`, stored)
  assert.deepEqual(replayed, [])
  // Read back from GitHub, as frozen.
  const it = JSON.parse(ok(await run('slice', 'iterate', '1', '--json')).out)
  assert.deepEqual(replayed, [ { path: KEY, script: fixed } ])
  assert.deepEqual(it.shows.map((r) => [ r.path, r.ok ]), [ [ KEY, true ] ])
  // Another checkout reads the same frozen scripts from the record.
  const slice = JSON.parse(ok(await f.ben.run('slice', 'list', '--json')).out)['1']
  assert.deepEqual((await frozenShowScripts(f.ben.ctx(), slice)).scripts, [ { path: KEY, script: fixed } ])
})

test('slice tests --save publishes frozen show scripts a stopped run left unpublished', async () => {
  const f = await feature({ config: PREVIEW })
  const { ana, world } = f
  ok(await ana.run('slice', 'open', '1'))
  ana.g('switch', '-q', 'factory-foreman/7-slice-1')
  put(ana, 'e2e/AC-1.ac.mjs', TEST_1)
  commit(ana, 'AC tests', 'e2e/AC-1.ac.mjs')
  mkdirSync(join(ana.dir(), 'show', '1'), { recursive: true })
  writeFileSync(join(ana.dir(), 'show', '1', 'AC-1.json'), JSON.stringify(SCRIPT))
  const frozen = JSON.parse(ok(await ana.run('slice', 'tests', '1', '--save', '--json')).out)
  world.media.delete(`7/${frozen.showMedia}`)
  assert.match(ok(await ana.run('slice', 'tests', '1', '--save')).out, /Published slice 1's frozen show scripts/)
  assert.ok(world.media.has(`7/${frozen.showMedia}`))
  assert.match((await ana.run('slice', 'tests', '1', '--save')).err, /already frozen/)
})

test('a slice with a visual AC: the brief names the folder, --save needs its show script, and agent-browser replays it from the media ref', async () => {
  const png = Buffer.from('a wireframe')
  const wire = 'a'.repeat(40)
  const shape = SHAPE.replace('| AC-1 | Adding one increases the count by one | no |', '| AC-1 | Adding one increases the count by one | yes |')
  const design = `${DESIGN.replace('## Slices', '## Visual behaviors\n- AC-1: the count shows one more.\n\n## Slices')}\n## Wireframes\n### AC-1\n![AC-1 normal, sha256:${sha(png)}](https://github.com/owner/sandbox/blob/${wire}/design/AC-1.png?raw=true)\n`
  const f = await feature({ config: PREVIEW, shape, design, blobs: { [`${wire}:design/AC-1.png`]: png } })
  const { ana } = f
  ok(await ana.run('slice', 'open', '1'))
  ana.g('switch', '-q', 'factory-foreman/7-slice-1')
  const dir = join(ana.dir(), 'show', '1')
  const brief = ok(await ana.run('slice', 'tests', '1')).out
  assert.match(brief, new RegExp(`One show script per visual AC \\(AC-1\\), a JSON file in ${esc(dir)} \\(not committed`))
  assert.match(brief, /That freezes the show scripts too/)
  put(ana, 'e2e/AC-1.ac.mjs', TEST_1)
  commit(ana, 'AC tests', 'e2e/AC-1.ac.mjs')
  assert.match((await ana.run('slice', 'tests', '1', '--save')).err, new RegExp(`AC-1 is visual and has no show script in ${esc(dir)}`))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'AC-1.json'), JSON.stringify(SCRIPT))
  const frozen = JSON.parse(ok(await ana.run('slice', 'tests', '1', '--save', '--json')).out)
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  await reviewed(ana, 1)
  // The built-in agent-browser provider replays the frozen script at base and head.
  const seen = []
  const replayShow = async (ctx, { scripts, shots }) => {
    seen.push(...scripts.map((x) => `${shots.prefix} ${x.path} ${x.script.says}`))
    const file = join(shots.dir, `${shots.prefix}-AC-1-open.png`)
    writeFileSync(file, 'png')
    return scripts.map(({ path, script }) => ({ path, ac: script.ac, says: script.says, ok: true, failed: null, shots: [ { path: file, moment: 'open' } ] }))
  }
  const it = JSON.parse(ok(await main([ 'slice', 'iterate', '1', '--json' ], () => ({ ...ana.ctx(), replayShow }))).out)
  assert.deepEqual(seen, [ `base ${KEY} adds one`, `head ${KEY} adds one` ])
  assert.match(it.evidence.find((e) => e.name === 'agent-browser').summary, /1 show script\(s\) replayed at base and head/)
  // The provider refuses scripts that don't match what was frozen.
  const { agentBrowserEvidence } = await import('../src/evidence/agent-browser.mjs')
  const slice = { n: 1, tests: { ...frozen, show: { [KEY]: 'f'.repeat(64) } } }
  await assert.rejects(agentBrowserEvidence.collect({ ctx: { ...ana.ctx(), replayShow }, slice, base: frozen.commit, head: frozen.commit, config: PREVIEW, top: ana.cwd, out: mkdtempSync(join(tmpdir(), 'ff-ab-')) }), /Slice 1's show scripts can't be replayed:\n {2}- slices\/1\/show\/AC-1\.json was frozen by slice tests in media [0-9a-f]{12} and has changed/)
})

// As an older factory-foreman froze it: the show script in the tests commit, no showMedia.
async function legacySlice(f) {
  const { ana, world } = f
  ok(await ana.run('slice', 'open', '1'))
  ana.g('switch', '-q', 'factory-foreman/7-slice-1')
  put(ana, 'e2e/AC-1.ac.mjs', TEST_1)
  put(ana, 'show/AC-1.json', JSON.stringify(SCRIPT))
  commit(ana, 'AC tests', 'e2e/AC-1.ac.mjs', 'show/AC-1.json')
  const tip = ana.g('rev-parse', 'HEAD')
  ana.g('push', '-q', 'origin', 'factory-foreman/7-slice-1')
  const hash = (t) => sha(t.replace(/\n$/, ''))
  const slice = { ...JSON.parse(ok(await ana.run('slice', 'list', '--json')).out)['1'], tests: { commit: tip, files: { 'e2e/AC-1.ac.mjs': hash(TEST_1) }, show: { 'show/AC-1.json': hash(JSON.stringify(SCRIPT)) } } }
  await world.as('ana').comment(slice.pr, recordComment('AC tests frozen (before D82).', sliceRecord(world.repo, 7, slice)), 'app')
  return tip
}

test('a slice frozen before D82 keeps replaying its committed show scripts from its tests commit, still frozen', async () => {
  const f = await feature({ config: PREVIEW })
  const { ana } = f
  await legacySlice(f)
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  const replayed = []
  const run = showRun(ana, replayed)
  // Changed on the branch: refused as before.
  put(ana, 'show/AC-1.json', JSON.stringify({ ...SCRIPT, says: 'changed' }))
  commit(ana, 'tweak', 'show/AC-1.json')
  assert.match((await run('slice', 'iterate', '1')).err, /show\/AC-1\.json was frozen by slice tests and has changed/)
  ana.g('reset', '-q', '--hard', 'HEAD~1')
  await reviewed(ana, 1)
  ok(await run('slice', 'iterate', '1'))
  assert.deepEqual(replayed, [ { path: 'show/AC-1.json', script: SCRIPT } ])
})

test('replacing a slice frozen before D82 moves its show scripts off the branch', async () => {
  const f = await feature({ config: PREVIEW })
  const { ana } = f
  const old = await legacySlice(f)
  const asked = []
  const person = (...argv) => main(argv, () => ({ ...ana.ctx(), isTTY: true, prompt: async (q) => { asked.push(q); return 'y' } }))
  const replace = [ 'slice', 'tests', '1', '--save', '--replace', '--json' ]
  // Still committed: refused with where they go.
  assert.match((await person(...replace)).err, /show\/AC-1\.json is a show script, and show scripts no longer go on a branch/)
  const dir = join(ana.dir(), 'show', '1')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'AC-1.json'), JSON.stringify(SCRIPT))
  ana.g('rm', '-q', '--cached', 'show/AC-1.json'); ana.g('commit', '-q', '--amend', '--no-edit')
  rmSync(join(ana.cwd, 'show'), { recursive: true })
  const replaced = JSON.parse(ok(await person(...replace)).out)
  assert.match(asked.join('\n'), /AC-1\.json \(new\): AC-1, says "adds one", sha256 [0-9a-f]{12}\n {2}- AC-1\.json \(removed, was on the branch\)/)
  assert.deepEqual(Object.keys(replaced.show), [ KEY ])
  assert.match(replaced.showMedia, /^[0-9a-f]{40}$/)
  assert.deepEqual(replaced.replaced.map((r) => r.commit), [ old ])
  assert.doesNotMatch(f.origin('ls-tree', '-r', '--name-only', 'factory-foreman/7-slice-1'), /show/)
  put(ana, 'src/counter.mjs', 'export const add = (n) => n + 1\n')
  commit(ana, 'counter', 'src/counter.mjs')
  await reviewed(ana, 1)
  const replayed = []
  ok(await showRun(ana, replayed)('slice', 'iterate', '1'))
  assert.deepEqual(replayed, [ { path: KEY, script: SCRIPT } ])
})
