import assert from 'node:assert/strict'
import test from 'node:test'
import { checkShowScript, stepArgs } from '../src/slices/show.mjs'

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
