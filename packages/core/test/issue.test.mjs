import assert from 'node:assert/strict'
import { test } from 'node:test'
import { byBot, hash, nextVersion, parseRecords, recordComment, stepState, trustedRecords } from '../src/issue/records.mjs'
import { addChangelogLine, getSection, inert, setSection, updateBody, withDecisionsLine } from '../src/issue/sections.mjs'
import { decisionRow, tableRows, upgradeRow, writeDecisions } from '../src/issue/decisions.mjs'
import { fakeGitHub } from './fixtures/github.mjs'
import { statusLine } from '../src/issue/status.mjs'

test('sections keep the person\'s text and sit in a fixed order', () => {
  let body = 'Written by a person.'
  body = setSection(body, 'changelog', '## Changelog\n- one')
  body = setSection(body, 'shape', '## Shape v1')
  body = setSection(body, 'status', '**Status:** x')
  body = setSection(body, 'decisions', '## Decisions')
  const order = [ 'status', 'shape', 'decisions', 'changelog' ].map((n) => body.indexOf(`<!-- factory-foreman:${n} -->`))
  assert.deepEqual([ ...order ].sort((a, b) => a - b), order)
  assert.ok(body.indexOf('Written by a person.') < order[1])
  body = setSection(body, 'shape', '## Shape v2')
  assert.equal(getSection(body, 'shape'), '## Shape v2')
  assert.equal(body.match(/<!-- factory-foreman:shape -->/g).length, 1)
  assert.equal(getSection('no markers', 'shape'), null)
})

test('decision rows escape pipes and newlines; the body only counts them', () => {
  assert.equal(decisionRow({ date: 'd', text: 'a | b\nc', by: '@x', step: 'Shape v1' }), '| d | a \\| b c |  |  | @x | Shape v1 |')
  assert.equal(decisionRow({ date: 'd', text: 'Lists', why: 'Fewer taps | less to learn', considered: 'Tabs: <hidden> on small screens', by: '@x', step: 'Shape v1', id: 'n1' }), '| d | Lists <!-- note:n1 --> | Fewer taps \\| less to learn | Tabs: &lt;hidden> on small screens | @x | Shape v1 |')
  assert.equal(getSection(withDecisionsLine('', 1), 'decisions'), '## Decisions\n\n1 decision so far: see the Decisions artifact on this issue.')
  assert.equal(withDecisionsLine('x', 0), 'x')
})

test('the Decisions artifact keeps every row any App version held, and takes over an old body table', async () => {
  const world = fakeGitHub()
  world.addIssue(7, '')
  const gh = world.as('ana')
  const old = setSection('', 'decisions', '## Decisions\n\n| Date | Decision | By | Step |\n| --- | --- | --- | --- |\n| d0 | Old one | @x | Shape v1 |')
  assert.equal(await writeDecisions(gh, 7, [ { date: 'd1', text: 'First', by: '@a', step: 'Shape v2' } ], { body: old }), 2)
  assert.equal(await writeDecisions(gh, 7, [ { date: 'd2', text: 'Second', by: '@a', step: 'Design v1' } ]), 3)
  // A row someone dropped by hand (a non-App version) comes back.
  const a = world.issues.get(7).artifacts[0]
  a.versions.push({ version: a.versions.length + 1, name: 'Decisions', body: '# Decisions\n\n| Date | Decision | By | Step |\n| --- | --- | --- | --- |\n| d2 | Second | @a | Design v1 |', createdAt: 'x', actor: { login: 'mallory' } })
  assert.equal(await writeDecisions(gh, 7, []), 3)
  assert.deepEqual(tableRows(a.versions.at(-1).body), [ '| d0 | Old one |  |  | @x | Shape v1 |', '| d1 | First |  |  | @a | Shape v2 |', '| d2 | Second |  |  | @a | Design v1 |' ])
  assert.equal(world.issues.get(7).artifacts.length, 1)
})

test('a decision written again (a retry after a write that partly landed) is one row; separators without the outer pipe are not rows', async () => {
  const world = fakeGitHub()
  world.addIssue(7, '')
  const gh = world.as('ana')
  assert.equal(await writeDecisions(gh, 7, [ { date: 'd1', text: 'Use a | pipe', by: '@a', step: 'Shape v1', id: 'n1' } ]), 1)
  assert.equal(await writeDecisions(gh, 7, [ { date: 'd2', text: 'Use a | pipe', by: '@a', step: 'Shape v2', id: 'n1' } ]), 1)
  // The same words decided again later, as another note, are another row.
  assert.equal(await writeDecisions(gh, 7, [ { date: 'd3', text: 'Use a | pipe', by: '@a', step: 'Design v1', id: 'n2' } ]), 2)
  assert.match(tableRows(world.issues.get(7).artifacts[0].versions.at(-1).body)[0], /^\| d1 \| Use a \\\| pipe <!-- note:n1 --> \| {2}\| {2}\| @a \| Shape v1 \|$/)
  assert.deepEqual(tableRows('| A | B |\n|---|---\n| x | y |'), [ '| x | y |' ])
})

test("two Decisions artifacts from a race: the first is the one, and the other's rows join it; separator variants aren't rows", async () => {
  const world = fakeGitHub()
  world.addIssue(7, '')
  const gh = world.as('ana')
  await gh.createArtifact(7, 'Decisions', '# Decisions\n\n| Date | Decision | By | Step |\n| :-- | :--: | --: | --- |\n| a | One | @x | Shape v1 |', 'app')
  await gh.createArtifact(7, 'Decisions', '# Decisions\n\n| When | What | Who | Where |\n|---|---|---|---|\n| b | Two | @y | Shape v1 |', 'app')
  assert.equal(await writeDecisions(gh, 7, [ { date: 'c', text: 'Three', by: '@z', step: 'Design v1' } ]), 3)
  assert.deepEqual(tableRows(world.issues.get(7).artifacts[0].versions.at(-1).body), [ '| a | One |  |  | @x | Shape v1 |', '| b | Two |  |  | @y | Shape v1 |', '| c | Three |  |  | @z | Design v1 |' ])
})

test('rows from before Why and Considered are upgraded once: the merge across formats keeps one of each, by text or by note id', async () => {
  // Upgrading gives what decisionRow writes, and upgrading again changes nothing.
  assert.equal(upgradeRow('|d|Use a \\| pipe|@x|Shape v1|'), decisionRow({ date: 'd', text: 'Use a | pipe', by: '@x', step: 'Shape v1' }))
  const six = decisionRow({ date: 'd', text: 'A', why: 'B', considered: 'C', by: '@x', step: 'S' })
  assert.equal(upgradeRow(six), six)
  assert.equal(upgradeRow(upgradeRow('| d | A | @x | S |')), upgradeRow('| d | A | @x | S |'))
  assert.equal(upgradeRow('| a | b | c |'), '| a | b | c |')

  const world = fakeGitHub()
  world.addIssue(7, '')
  const gh = world.as('ana')
  // An artifact written before D80: one plain row and one from a note.
  await gh.createArtifact(7, 'Decisions', '# Decisions\n\n| Date | Decision | By | Step |\n| --- | --- | --- | --- |\n| d0 | Old one | @x | Shape v1 |\n| d1 | Lists <!-- note:n1 --> | @a | Shape v1 |', 'app')
  const a = world.issues.get(7).artifacts[0]
  // Nothing new: an old table that holds every row isn't rewritten just for its format.
  assert.equal(await writeDecisions(gh, 7, []), 2)
  assert.equal(a.versions.length, 1)
  // The same note again, now with a why, is still one row: its id is there, and the row stays as it was.
  assert.equal(await writeDecisions(gh, 7, [ { date: 'd2', text: 'Lists', why: 'Fewer taps', by: '@a', step: 'Shape v2', id: 'n1' } ]), 2)
  assert.equal(a.versions.length, 1)
  assert.doesNotMatch(a.versions.at(-1).body, /Fewer taps/)
  // A new row rewrites the table in the new format, the old rows upgraded and not repeated.
  assert.equal(await writeDecisions(gh, 7, [ { date: 'd3', text: 'New', why: 'Because', considered: 'Old way: slow', by: '@b', step: 'Design v1', id: 'n2' } ]), 3)
  const body = a.versions.at(-1).body
  assert.match(body, /^# Decisions\n\n\| Date \| Decision \| Why \| Considered \| By \| Step \|\n\| --- \| --- \| --- \| --- \| --- \| --- \|\n/)
  assert.deepEqual(tableRows(body), [ '| d0 | Old one |  |  | @x | Shape v1 |', '| d1 | Lists <!-- note:n1 --> |  |  | @a | Shape v1 |', '| d3 | New <!-- note:n2 --> | Because | Old way: slow | @b | Design v1 |' ])
  // Old and new versions together still merge to three, and nothing new is written.
  const versions = a.versions.length
  assert.equal(await writeDecisions(gh, 7, [ { date: 'd4', text: 'New', by: '@b', step: 'Design v2', id: 'n2' } ]), 3)
  assert.equal(a.versions.length, versions)
  // A pre-D80 body table joins the same way.
  const old = setSection('', 'decisions', '## Decisions\n\n| Date | Decision | By | Step |\n| --- | --- | --- | --- |\n| d0 | Old one | @x | Shape v1 |')
  assert.equal(await writeDecisions(gh, 7, [], { body: old }), 3)
  assert.equal(a.versions.length, versions)
})

test('a record survives a "--" in its text and round-trips', () => {
  const record = { type: 'checkpoint', step: 'shape', version: 'v1', note: 'a -- b -->' }
  const body = recordComment('Visible.', record)
  assert.ok(!body.slice(body.indexOf('<!--') + 4, body.lastIndexOf('-->')).includes('-->'))
  const [ parsed ] = parseRecords([ { id: 1, login: 'b', type: 'Bot', body } ])
  assert.equal(parsed.note, 'a -- b -->')
})

test('state: an approval counts only for its checkpoint, after it, with the same hash', async () => {
  let id = 0
  const at = (k) => `2026-11-10T00:00:0${k}Z`
  const cp = (version, h) => { id++; return { id, login: 'bot[bot]', type: 'Bot', createdAt: at(id), updatedAt: at(id), body: recordComment('x', { type: 'checkpoint', step: 'shape', version, hash: h, artifact: { number: 1, version: 1 } }) } }
  const ap = (login, version, h, checkpoint, when = id + 1) => { id++; return { id, login, type: 'User', createdAt: at(when), updatedAt: at(when), body: recordComment('x', { type: 'approval', step: 'shape', version, hash: h, approver: login, checkpoint }) } }
  const comments = [ cp('v1', hash('a')), cp('v2', hash('b')) ]
  comments.push(ap('ana', 'v1', hash('a'), 1), ap('ana', 'v2', hash('other'), 2), ap('ana', 'v2', hash('b'), 1))
  const records = await trustedRecords(comments, { botLogin: 'bot[bot]', permission: async () => 'write' })
  const state = stepState(records, 'shape')
  assert.equal(state.latest.version, 'v2')
  assert.equal(state.approved.version, 'v1')
  assert.equal(statusLine({ shape: state, design: stepState(records, 'design') }), '**Status:** Shape v2 awaiting approval (v1 approved) · Design not started')
})

test('an edited comment is never trusted, even the App\'s', async () => {
  const body = recordComment('x', { type: 'approval', step: 'shape', version: 'v1', approver: 'cto' })
  const records = parseRecords([ { id: 1, login: 'cto', type: 'User', body, createdAt: '2026-11-10T00:00:00Z', updatedAt: '2026-11-10T00:05:00Z' } ])
  assert.deepEqual(records, [])
})

test('records for another repo or issue are ignored', async () => {
  const c = { id: 1, login: 'bot[bot]', type: 'Bot', createdAt: 't', updatedAt: 't', body: recordComment('x', { type: 'checkpoint', step: 'shape', version: 'v1', repo: 'o/other', issue: 7 }) }
  assert.deepEqual(await trustedRecords([ c ], { botLogin: 'bot[bot]', permission: async () => 'write', repo: 'o/r', issue: 7 }), [])
})

test('a second approver is enforced when reading records, not only when approving', async () => {
  const c1 = { id: 1, login: 'bot[bot]', type: 'Bot', createdAt: '2026-11-10T00:00:01Z', body: recordComment('x', { type: 'checkpoint', step: 'shape', version: 'v1', hash: 'h', author: 'ana' }) }
  const c2 = { id: 2, login: 'ana', type: 'User', createdAt: '2026-11-10T00:00:02Z', body: recordComment('x', { type: 'approval', step: 'shape', version: 'v1', hash: 'h', approver: 'ana', checkpoint: 1 }) }
  const records = await trustedRecords([ c1, c2 ], { botLogin: 'bot[bot]', permission: async () => 'write' })
  assert.equal(stepState(records, 'shape').approved.version, 'v1')
  assert.equal(stepState(records, 'shape', { requireSecondApprover: true }).approved, null)
})

test('table cells and inserted draft text can\'t open markers or close details', () => {
  assert.equal(decisionRow({ date: 'd', text: '<!-- factory-foreman:status -->', by: '@x' }).match(/<!-- factory-foreman:status -->/g), null)
  assert.equal(inert('a <!-- b --> </details> c'), 'a &lt;!-- b --> &lt;/details> c')
})

test('a fresh checkpoint with no approval yet is awaiting approval', () => {
  assert.equal(statusLine({ shape: { latest: { version: 'v1' }, approved: null }, design: {} }), '**Status:** Shape v1 awaiting approval · Design not started')
})

test('labels count from the App\'s comments only, and a huge one is ignored', () => {
  const comment = (version, login = 'ff[bot]') => ({ id: 1, login, type: 'Bot', body: recordComment('x', { step: 'shape', version }), createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' })
  const next = (c) => nextVersion(stepState([], 'shape', { comments: [ c ], botLogin: 'ff[bot]' }))
  for (const version of [ 'v99999999999999999', `v${'9'.repeat(400)}` ]) assert.equal(next(comment(version)), 'v1')
  assert.equal(next(comment('v41')), 'v42', 'an edited App comment still counts')
  assert.equal(next({ ...comment('v999999', 'mallory'), type: 'User' }), 'v1', 'someone else\'s label is ignored')
})

test('labels stop at v999999 instead of repeating', () => {
  const comments = [ { id: 1, login: 'ff[bot]', type: 'Bot', body: recordComment('x', { step: 'shape', version: 'v999999' }), createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } ]
  assert.throws(() => nextVersion(stepState([], 'shape', { comments, botLogin: 'ff[bot]' })), /reached v999999/)
})

test('a marker quoted in the person\'s text is left alone', () => {
  const body = 'Note: the bot owns `<!-- factory-foreman:shape -->` blocks.\n\n```\n<!-- factory-foreman:shape -->\n```\n\nIMPORTANT user paragraph.'
  const once = setSection(body, 'shape', 'one')
  const twice = setSection(once, 'shape', 'two')
  assert.match(twice, /IMPORTANT user paragraph\./)
  assert.equal(getSection(twice, 'shape'), 'two')
  assert.equal(twice.split('<!-- /factory-foreman:shape -->').length, 2)
  assert.match(setSection('Text.\r\n<!-- factory-foreman:shape -->\r\nold\r\n<!-- /factory-foreman:shape -->\r\nAfter.', 'shape', 'new'), /Text\.\r\n<!-- factory-foreman:shape -->\nnew\n<!-- \/factory-foreman:shape -->\r\nAfter\./)
})

test('byBot is true only for the App\'s own login', () => {
  assert.equal(byBot({ actor: { login: 'ff[bot]' } }, 'ff[bot]'), true)
  assert.equal(byBot({ actor: { login: 'ff', type: 'Bot' } }, 'ff[bot]'), true)
  assert.equal(byBot({ actor: { login: 'ff', type: 'User' } }, 'ff[bot]'), false)
  assert.equal(byBot({ actor: null }, 'ff[bot]'), false)
  assert.equal(byBot({ actor: { login: 'ff[bot]' } }, null), false)
})

test('an unclosed fence in the person\'s text doesn\'t hide our sections', () => {
  let body = 'Paste:\n```\nlog output'
  for (let i = 0; i < 3; i++) body = addChangelogLine(body, `- line ${i}`)
  assert.equal(body.split('<!-- factory-foreman:changelog -->').length, 2)
  assert.match(getSection(body, 'changelog'), /- line 0\n- line 1\n- line 2/)
})

test('lines already there are recognised through CRLF and trailing space', () => {
  const body = addChangelogLine('Text.', '- once').replace(/\n/g, '\r\n').replace('- once', '- once  ')
  assert.equal(addChangelogLine(body, '- once'), body)
  const status = '<!-- factory-foreman:status --> \r\nold\r\n<!-- /factory-foreman:status -->\r\nText.'
  assert.equal(setSection(status, 'status', 'new').split('<!-- factory-foreman:status').length, 2)
})

test('updateBody applies the change again when someone writes over it, and accepts GitHub\'s rewrites', async () => {
  let stored = 'Text.'
  let interlope = true
  const github = {
    issue: async () => ({ body: stored }),
    setBody: async (n, body) => {
      stored = body
      if (interlope) { interlope = false; stored = 'Text.\n\nTheirs.' }
      else stored = stored.replace(/\n/g, '\r\n').trimEnd()
    },
  }
  const result = await updateBody(github, 7, (b) => addChangelogLine(b, '- ours'))
  assert.match(result, /Theirs\./)
  assert.match(result, /- ours/)
})
