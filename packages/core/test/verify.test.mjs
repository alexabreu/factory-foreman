import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { digest } from '../src/approval/tickets.mjs'
import { verifyRecord } from '../src/approval/verify.mjs'
import { main } from '../src/cli.mjs'

const transcript = (command, { error = false, id = 'toolu_9', session = 'sess-1' } = {}) => [
  { sessionId: session, type: 'assistant', message: { content: [ { type: 'text', text: 'asking' }, { type: 'tool_use', id, name: 'Bash', input: { command } } ] } },
  { sessionId: session, type: 'user', message: { content: [ { type: 'tool_result', tool_use_id: id, is_error: error, content: 'Approved Design v2 on #1.' } ] } },
].map((e) => JSON.stringify(e)).join('\n')

const record = { type: 'approval', step: 'design', version: 'v2', via: 'claude-code-ask', session: digest('sess-1'), call: digest('toolu_9') }

test('verify matches a chat approval record to the tool call that ran it', () => {
  assert.match(verifyRecord(record, transcript('factory-foreman approve design v2 --issue 1')).out, /matches tool call toolu_9 in session sess-1/)
  assert.match(verifyRecord({ ...record, type: 'slice-approval', slice: 3 }, transcript('/x/bin/factory-foreman approve slice 3')).out, /which ran/)
})

test('verify refuses records that don\'t match, ran something else, failed, or weren\'t from a chat', () => {
  const refused = (r, t) => { try { verifyRecord(r, t); return null } catch (error) { return error.message } }
  assert.match(refused(record, transcript('factory-foreman approve design v2', { id: 'toolu_other' })), /No tool call/)
  assert.match(refused(record, transcript('factory-foreman approve design v2', { session: 'sess-2' })), /different session/)
  assert.match(refused(record, transcript('factory-foreman approve shape v2')), /ran something else/)
  assert.match(refused(record, transcript('echo factory approve design v2')), /ran something else/)
  assert.match(refused(record, transcript('factory-foreman approve design v2', { error: true })), /refused or failed/)
  assert.match(refused(record, transcript('factory-foreman approve design v2').split('\n')[0]), /no result/)
  assert.match(refused({ ...record, via: undefined }, ''), /in a terminal/)
  assert.match(refused({ ...record, call: undefined }, ''), /predates/)
  assert.match(refused({ type: 'note' }, ''), /isn't an approval record/)
})

test('the verify command reads a record file and a transcript', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ff-verify-'))
  writeFileSync(join(dir, 'r.json'), JSON.stringify(record))
  writeFileSync(join(dir, 't.jsonl'), transcript('factory-foreman approve design v2'))
  const ok = await main([ 'verify', join(dir, 'r.json'), '--transcript', join(dir, 't.jsonl'), '--json' ])
  assert.equal(ok.code, 0)
  assert.equal(JSON.parse(ok.out).toolUse, 'toolu_9')
  assert.equal((await main([ 'verify', join(dir, 'r.json') ])).code, 2)
})

test('verify wants the approve command itself, for the record\'s issue', () => {
  const refused = (r, t) => { try { verifyRecord(r, t); return null } catch (error) { return error.message } }
  assert.match(refused(record, transcript('echo factory-foreman approve design v2')), /ran something else/)
  assert.match(refused({ ...record, issue: 7 }, transcript('factory-foreman approve design v2 --issue 5')), /ran something else/)
  assert.equal(refused({ ...record, issue: 7 }, transcript('pnpm exec factory-foreman approve design v2 --issue 7')), null)
})
