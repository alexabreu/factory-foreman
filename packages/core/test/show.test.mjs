import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { checkShowScript, describeStep, replayShowScripts, stepArgs } from '../src/slices/show.mjs'
import { withinBudget } from '../src/evidence/agent-browser.mjs'

test('a show step targets a test id, or a role and accessible name for fill, click and check', () => {
  assert.deepEqual(stepArgs({ click: 'add' }), [ 'click', '[data-testid="add"]' ])
  assert.deepEqual(stepArgs({ click: { role: 'button', name: 'Toggle waypoint labels' } }),
    [ 'find', 'role', 'button', 'click', '--name', 'Toggle waypoint labels', '--exact' ])
  assert.deepEqual(stepArgs({ fill: { role: 'textbox', name: 'Title' }, text: 'Dune' }),
    [ 'find', 'role', 'textbox', 'fill', 'Dune', '--name', 'Title', '--exact' ])
  const ok = { ac: 'AC-1', steps: [ { wait: 'layers' }, { click: { role: 'button', name: 'Layers' } } ] }
  assert.deepEqual(checkShowScript(ok), [])
  const bad = checkShowScript({ ac: 'AC-1', steps: [
    { wait: { role: 'button', name: 'Layers' } },
    { click: { role: 'button' } },
    { click: '' },
    { click: 'a', check: 'b' },
  ] })
  assert.match(bad[0], /step 1: wait takes a test id/)
  assert.match(bad[1], /step 2: a \{ "role", "name" \} target needs both/)
  assert.match(bad[2], /step 3: click needs a test id/)
  assert.match(bad[3], /step 4 must have exactly one of/)
  assert.deepEqual(stepArgs({ wait: 15000 }), [ 'wait', '15000' ])
  assert.deepEqual(checkShowScript({ ac: 'AC-1', steps: [ { wait: 15000 } ] }), [])
  const odd = checkShowScript({ ac: 'AC-1', steps: [ { wait: 0 }, { wait: 1.5 }, { fill: 'title', text: '--json' }, { click: { role: 'button', name: '--help' } } ] })
  assert.match(odd[0], /step 1: a wait in milliseconds/)
  assert.match(odd[1], /step 2: a wait in milliseconds/)
  assert.match(odd[2], /step 3: a text, name or role can't start with --/)
  assert.match(odd[3], /step 4: a text, name or role can't start with --/)
})

test('describeStep names a step in a few words for its screenshot', () => {
  assert.equal(describeStep({ click: { role: 'button', name: 'Layers' } }), 'click "Layers"')
  assert.equal(describeStep({ click: 'add' }), 'click add')
  assert.equal(describeStep({ wait: 1500 }), 'wait 1.5 s')
  assert.equal(describeStep({ wait: 200 }), 'wait 200 ms')
  assert.equal(describeStep({ fill: 'title', text: 'Dune' }), 'fill title with "Dune"')
  assert.equal(describeStep({ select: 'units', value: 'ft' }), 'select "ft" in units')
})

test('replay screenshots the page once open and after every step, up to the one that fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ff-shots-'))
  const server = createServer((_, res) => res.end('ok'))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  server.close()
  const calls = []
  const ctx = { env: {}, exec: async (argv) => {
    calls.push(argv.slice(3))
    if (argv[3] === 'screenshot') writeFileSync(argv[4], 'png')
    return { code: argv[3] === 'find' ? 1 : 0, stdout: '', stderr: argv[3] === 'find' ? 'no element' : '' }
  } }
  try {
    const preview = { start: [ process.execPath, '-e', `require('node:http').createServer((q, s) => s.end('ok')).listen(${new URL(url).port}, '127.0.0.1')` ], url }
    const scripts = [ { path: 'show/AC-1.json', script: { ac: 'AC-1', url: '/', steps: [ { wait: 100 }, { click: 'add' }, { click: { role: 'button', name: 'Missing' } }, { click: 'never' } ] } } ]
    const [ result ] = await replayShowScripts(ctx, { scripts, preview, cwd: dir, shots: { dir, prefix: 'head' } })
    assert.deepEqual(result.failed, { step: 3, error: 'no element' })
    assert.deepEqual(result.shots.map((s) => [ basename(s.path), s.step ?? null, s.says ?? null ]), [
      [ 'head-AC-1-open.png', null, null ],
      [ 'head-AC-1-step-01.png', 1, 'wait 100 ms' ],
      [ 'head-AC-1-step-02.png', 2, 'click add' ],
      [ 'head-AC-1-step-03.png', 3, 'click "Missing"' ],
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('past the screenshot budget, each script keeps its page open and where it ended', () => {
  // A replay shoots each step it runs, the failing one included, then stops.
  const run = (n, failedAt = null) => ({ failed: failedAt ? { step: failedAt } : null, shots: [ { moment: 'open' }, ...Array.from({ length: failedAt ?? n }, (_, i) => ({ moment: `step-${i + 1}`, step: i + 1 })) ] })
  const small = [ run(3), run(2, 2) ]
  assert.deepEqual(withinBudget(small, 10).keep(small[0]).length, 4)
  assert.equal(withinBudget(small, 10).dropped, 0)
  const big = [ run(20), run(5, 3), { failed: { step: 'open' }, shots: [] } ]
  const { keep, dropped } = withinBudget(big, 10)
  assert.deepEqual(keep(big[0]).map((s) => s.moment), [ 'open', 'step-20' ])
  assert.deepEqual(keep(big[1]).map((s) => s.moment), [ 'open', 'step-3' ])
  assert.deepEqual(keep(big[2]), [])
  assert.equal(dropped, 25 - 4)
})
