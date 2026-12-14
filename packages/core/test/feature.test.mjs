// The feature PR's body (D81): decisions with and without D80's Why and
// Considered, screenshots read from an iteration's comment, and a visual
// criterion with none. Opening it end to end is in slices.test.mjs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { featureBody, iterationShots, readDecision } from '../src/commands/feature.mjs'
import { decisionRow } from '../src/issue/decisions.mjs'

const C = 'c'.repeat(40)
const pinned = (path) => `https://github.com/owner/sandbox/blob/${C}/slices/1/iter-2/${path}?raw=true`

test('a decision reads from a row with or without Why and Considered; approval rows are left out', () => {
  assert.deepEqual(readDecision(decisionRow({ date: '2026-12-01', text: 'Counts go up by one', by: '@ana', step: 'Shape v1', id: 'n1' })), { date: '2026-12-01', text: 'Counts go up by one', why: '', considered: '', by: '@ana', step: 'Shape v1' })
  assert.deepEqual(readDecision('| 2026-12-02 | Reset to zero, not to the start <!-- note:n2 --> | Readers expect it | Reset to the start \\| no reset | @ben | Design v1 |'), { date: '2026-12-02', text: 'Reset to zero, not to the start', why: 'Readers expect it', considered: 'Reset to the start | no reset', by: '@ben', step: 'Design v1' })
  assert.equal(readDecision('| 2026-12-03 | Approved Shape v1 | @ben | Shape v1 |'), null)
  assert.equal(readDecision('| 2026-12-03 | Approved Design v2 |  |  | @ben | Design v2 |'), null)
  assert.equal(readDecision('| a | b | c |'), null)
})

test('screenshots come from the App\'s unedited comments, pinned at the iteration\'s evidence commit', () => {
  const app = (body, extra = {}) => ({ login: 'foreman[bot]', type: 'Bot', body, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', ...extra })
  const comments = [
    app(`**Iteration 2**\n  <br>AC-1 before base, page open<br>![AC-1 before base, page open](${pinned('agent-browser-base-AC-1-open.png')})\n  <br>AC-1 before base, stopped at step 1<br>![AC-1 before base, stopped at step 1](${pinned('agent-browser-base-AC-1-step-01.png')})\n  <br>AC-1 after head, after step 1<br>![AC-1 after head, after step 1](${pinned('agent-browser-head-AC-1-step-01.png')})\n![AC-2 after](${pinned('shots-after.png')})\n![a wireframe](${pinned('x.png')})`),
    // Another iteration's commit, someone else's comment, and an edited one don't count.
    app(`![AC-1 after head](https://github.com/owner/sandbox/blob/${'d'.repeat(40)}/slices/1/iter-1/a.png?raw=true)`),
    { login: 'ana', type: 'User', body: `![AC-1 after head](${pinned('forged.png')})` },
    app(`![AC-1 after head](${pinned('edited.png')})`, { updatedAt: '2026-12-01T01:00:00Z' }),
  ]
  const shots = iterationShots(comments, { botLogin: 'foreman[bot]', repo: 'owner/sandbox', s: 1, iteration: { k: 2, evidence: C } })
  assert.deepEqual(shots.map((x) => [ x.ac, x.side, x.url.split('/').pop() ]), [
    [ 'AC-1', 'before', 'agent-browser-base-AC-1-open.png?raw=true' ],
    [ 'AC-1', 'before', 'agent-browser-base-AC-1-step-01.png?raw=true' ],
    [ 'AC-1', 'after', 'agent-browser-head-AC-1-step-01.png?raw=true' ],
    [ 'AC-2', 'after', 'shots-after.png?raw=true' ],
  ])
  assert.deepEqual(iterationShots(comments, { botLogin: 'foreman[bot]', repo: 'owner/sandbox', s: 1, iteration: { k: 2 } }), [])
})

test('the body: the problem, the approved versions, decisions, before and after per visual criterion, the slices, Closes', () => {
  const shot = (side, file) => ({ ac: 'AC-1', side, alt: `AC-1 ${side} | x`, url: pinned(file) })
  const body = featureBody({
    n: 7,
    problem: 'There\'s no counter.\nReaders <!-- count --> by hand.',
    shape: { version: 'v2', url: 'https://github.com/owner/sandbox/issues/7#c1' },
    design: { version: 'v1.1', url: 'https://github.com/owner/sandbox/issues/7#c2' },
    decisions: [
      { date: '2026-12-01', text: 'Counts go up by one', why: '', considered: '', by: '@ana', step: 'Shape v1' },
      { date: '2026-12-02', text: 'Reset to zero', why: 'Readers expect it', considered: 'Reset to the start', by: '@ben', step: 'Design v1' },
    ],
    looks: [
      { id: 'AC-1', criterion: 'The count shows', slice: 1, k: 2, shots: [ shot('before', 'a.png'), shot('before', 'b.png'), shot('after', 'c.png') ] },
      { id: 'AC-3', criterion: 'Reset is greyed out at zero', slice: 2, k: 1, shots: [] },
    ],
    slices: [ { n: 1, title: 'Counter', acs: [ 'AC-1' ], pr: 8 }, { n: 2, title: 'Reset', acs: [ 'AC-2', 'AC-3' ], pr: 9 } ],
  })
  assert.ok(body.startsWith('There\'s no counter. Readers &lt;!-- count --> by hand.\n\nBuilt from the approved [Shape v2](https://github.com/owner/sandbox/issues/7#c1) and [Design v1.1](https://github.com/owner/sandbox/issues/7#c2).'), body)
  assert.match(body, /## Decisions\n\n- \*\*Counts go up by one\*\* \(Shape v1, @ana, 2026-12-01\)\n- \*\*Reset to zero\*\* \(Design v1, @ben, 2026-12-02\)\n {2}- Why: Readers expect it\n {2}- Considered: Reset to the start\n/)
  // The last shot of each side: where the base stopped, where the head ended.
  assert.ok(body.includes(`### AC-1: The count shows\n\n| Before | After |\n| --- | --- |\n| ![AC-1 before \\| x](${pinned('b.png')}) | ![AC-1 after \\| x](${pinned('c.png')}) |\n\nFrom slice 1, iteration 2.`), body)
  assert.match(body, /### AC-3: Reset is greyed out at zero\n\nNo screenshots: slice 2's final iteration recorded none\./)
  assert.match(body, /## Slices\n\n1\. Counter \(AC-1\): #8\n2\. Reset \(AC-2, AC-3\): #9\n\nCloses #7\n$/)
  const plain = featureBody({ n: 7, problem: 'p', shape: { version: 'v1', url: 'u' }, design: { version: 'v1', url: 'u' }, decisions: [], looks: [], slices: [] })
  assert.match(plain, /## Decisions\n\nNone recorded\.\n\n## What it looks like\n\nNo visual criteria\./)
})
