// The feature PR's body (D81): decisions with and without D80's Why and
// Considered, screenshots read from an iteration's comment, and a visual
// criterion with none; opening it from an issue's records, and what the App
// refuses. The whole flow, from slices to the PR, is in slices.test.mjs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { featureBody, iterationShots, openFeature, readDecision, writeFeaturePr } from '../src/commands/feature.mjs'
import { decisionRow } from '../src/issue/decisions.mjs'
import { hash, recordComment } from '../src/issue/records.mjs'
import { postSliceRecord } from '../src/slices/state.mjs'
import { fakeGitHub } from './fixtures/github.mjs'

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
  assert.match(body, /## Decisions\n\n- \*\*Counts go up by one\*\* \(Shape v1, `@ana`, 2026-12-01\)\n- \*\*Reset to zero\*\* \(Design v1, `@ben`, 2026-12-02\)\n {2}- Why: Readers expect it\n {2}- Considered: Reset to the start\n/)
  // The last shot of each side: where the base stopped, where the head ended.
  assert.ok(body.includes(`### AC-1: The count shows\n\n| Before | After |\n| --- | --- |\n| ![AC-1 before \\| x](${pinned('b.png')}) | ![AC-1 after \\| x](${pinned('c.png')}) |\n\nFrom slice 1, iteration 2.`), body)
  assert.match(body, /### AC-3: Reset is greyed out at zero\n\nNo screenshots: slice 2's final iteration recorded none\./)
  assert.match(body, /## Slices\n\n1\. Counter \(AC-1\): #8\n2\. Reset \(AC-2, AC-3\): #9\n\nCloses #7\n$/)
  const plain = featureBody({ n: 7, problem: 'p', shape: { version: 'v1', url: 'u' }, design: { version: 'v1', url: 'u' }, decisions: [], looks: [], slices: [] })
  assert.match(plain, /## Decisions\n\nNone recorded\.\n\n## What it looks like\n\nNo visual criteria\./)
})

// An issue as the factory leaves it: an approved Shape (with visual criteria) and
// Design, and both slices merged by the App, each with an iteration's screenshots.
async function finished() {
  const world = fakeGitHub({ permissions: { ana: 'write', ben: 'write' } })
  world.addIssue(7, '').title = 'Counter @team'
  const gh = world.as('ana')
  const approved = async (step, body, extra = {}) => {
    const number = await gh.createArtifact(7, step, body, 'app')
    await gh.comment(7, recordComment(`${step} v1`, { type: 'checkpoint', repo: world.repo, issue: 7, step: step.toLowerCase(), version: 'v1', artifact: { number, version: 1 }, hash: hash(body), author: 'ana', ...extra }), 'app')
    const cp = world.issues.get(7).comments.at(-1).id
    await world.as('ben').comment(7, recordComment('Approved.', { type: 'approval', repo: world.repo, issue: 7, step: step.toLowerCase(), version: 'v1', checkpoint: cp, hash: hash(body), approver: 'ben' }), 'user')
  }
  await approved('Shape', 'Readers count things.\n\n## Problem\nThere\'s no counter.\n\nMore about it.\n\n## Who it\'s for\nAnyone.\n\n## Out of scope\nSaving.\n\n## Acceptance criteria\n| ID | Criterion | Visual |\n| --- | --- | --- |\n| AC-1 | The count shows | yes |\n| AC-2 | Reset sets zero | no |\n| AC-3 | Reset greys out at zero | yes |')
  await approved('Design', 'Two slices.\n\n## Approach\nPlain.\n\n## Slices\n1. Counter (AC-1)\n2. Reset (AC-1, AC-2, AC-3)', { shapeVersion: 'v1' })
  for (const s of [ 1, 2 ]) {
    const head = String(s).repeat(40)
    const evidence = `${s}${'e'.repeat(39)}`
    const pr = await gh.createPr({ head: `factory-foreman/7-slice-${s}`, base: 'factory-foreman/7', title: `Slice ${s}`, body: '' })
    const shot = (side) => `![AC-1 ${side} slice ${s}](https://github.com/owner/sandbox/blob/${evidence}/slices/${s}/iter-1/agent-browser-${side}.png?raw=true)`
    await gh.comment(pr, `**Iteration 1** of slice ${s}\n${shot('before')}\n${shot('after')}`, 'app')
    // No repo stands in for GitHub here, so the head is the slice's recorded one.
    await gh.mergeSlice({ issue: 7, slice: s, pr, sha: (await gh.pr(pr)).headRefOid })
    world.issues.get(pr).pr.merged.sha = head
    await postSliceRecord(gh, { issue: 7, slice: { n: s, branch: `factory-foreman/7-slice-${s}`, base: { branch: 'factory-foreman/7', sha: 'b'.repeat(40) }, pr, iterations: [ { k: 1, head, evidence } ], owner: 'ana', state: 'merged', merged: { sha: head } }, text: `Slice ${s} merged.` })
  }
  return { world, gh, ctx: { config: () => ({ approvals: {} }) } }
}

test('openFeature: each visual criterion shows the last owning slice\'s before and after, or says it has none; mentions don\'t ping', async () => {
  const { world, gh, ctx } = await finished()
  const out = await openFeature(ctx, gh, 7)
  const pr = world.issues.get(out.json.pr)
  assert.equal(pr.title, 'Counter `@team` (#7)')
  assert.match(pr.body, /^There's no counter\.\n\n/)
  assert.ok(pr.body.includes('### AC-1: The count shows\n\n| Before | After |\n| --- | --- |\n| ![AC-1 before slice 2](https://github.com/owner/sandbox/blob/2eee'), pr.body)
  assert.doesNotMatch(pr.body, /slice 1\]\(/)
  assert.match(pr.body, /From slice 2, iteration 1\./)
  assert.match(pr.body, /### AC-3: Reset greys out at zero\n\nNo screenshots: slice 2's final iteration recorded none\./)
  assert.doesNotMatch(pr.body, /### AC-2/)
  assert.match(pr.body, /## Decisions\n\nNone recorded\./)
})

test('the App\'s feature-pr write refuses an unmerged slice, a branch past the last merge, and a PR it didn\'t open', async () => {
  const unmerged = await finished()
  unmerged.world.issues.get(9).state = 'OPEN'
  await assert.rejects(writeFeaturePr(unmerged.world.as(unmerged.world.botLogin), 7, {}), /slice 2's #9 isn't merged from this repo/)
  const moved = await finished()
  moved.world.heads.set('factory-foreman/7', 'f'.repeat(40))
  await assert.rejects(writeFeaturePr(moved.world.as(moved.world.botLogin), 7, {}), /factory-foreman\/7 is at fffffff, not at the merge of the last slice/)
  const theirs = await finished()
  await theirs.gh.createPr({ head: 'factory-foreman/7', base: 'main', title: 'mine', body: 'hand-written', draft: false })
  await assert.rejects(writeFeaturePr(theirs.world.as(theirs.world.botLogin), 7, {}), /opened by @ana, not the factory's App, so it isn't rewritten/)
  assert.equal([ ...theirs.world.issues.values() ].find((i) => i.pr?.head === 'factory-foreman/7').body, 'hand-written')
})
