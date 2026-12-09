// `factory-foreman verify <record> --transcript <path>`: checks an approval
// record made in a Claude Code chat against that chat's transcript. It finds
// the tool call the record names (by digest), checks it ran the approve command
// for what the record says, in that session, and that it wasn't refused. It
// can't prove a person tapped Allow: the transcript doesn't record who did. It
// shows the record came from a real approve command in a real chat, which is
// the honest-agent bar (D67).
import { readFileSync } from 'node:fs'
import { Refusal } from '../errors.mjs'
import { digest } from './tickets.mjs'

const lines = (text) => text.split('\n').flatMap((l) => { try { return l.trim() ? [ JSON.parse(l) ] : [] } catch { return [] } })
const items = (entry) => (Array.isArray(entry?.message?.content) ? entry.message.content : [])

// The words the approve command must carry for this record.
const expected = (r) => (r.type === 'slice-approval' ? [ 'approve', 'slice', String(r.slice) ] : [ 'approve', r.step, r.version ])

export function verifyRecord(record, transcript) {
  if (!record || ![ 'approval', 'slice-approval' ].includes(record.type)) throw new Refusal('That isn\'t an approval record.')
  if (record.via !== 'claude-code-ask') throw new Refusal(`This record was confirmed ${record.via ? `via ${record.via}` : 'in a terminal'}, not in a Claude Code chat, so there's no transcript to check it against.`)
  if (!record.call) throw new Refusal('This record predates tool call digests, so it can\'t be matched to a transcript.')
  const entries = lines(transcript)
  const use = entries.flatMap((e) => items(e).filter((i) => i?.type === 'tool_use' && digest(i.id) === record.call).map((i) => ({ e, i })))[0]
  if (!use) throw new Refusal('No tool call in this transcript matches the record.')
  if (record.session && digest(use.e.sessionId) !== record.session) throw new Refusal('The matching tool call is from a different session than the record names.')
  const words = String(use.i.input?.command ?? '').split(/\s+/)
  if (!words.some((w) => /(^|\/)factory-foreman$/.test(w)) || !expected(record).every((w) => words.includes(w))) throw new Refusal(`The matching tool call ran something else: ${use.i.input?.command ?? '(no command)'}`)
  const result = entries.flatMap((e) => items(e).filter((i) => i?.type === 'tool_result' && i.tool_use_id === use.i.id))[0]
  if (!result) throw new Refusal('The matching tool call has no result in this transcript, so it may not have run.')
  if (result.is_error) throw new Refusal('The matching tool call was refused or failed.')
  return { out: `The record matches tool call ${use.i.id} in session ${use.e.sessionId}: \`${use.i.input.command}\`, which ran. The transcript doesn't record who tapped Allow.`, json: { ok: true, toolUse: use.i.id, session: use.e.sessionId, command: use.i.input.command } }
}

export function verify(argv) {
  const at = argv.indexOf('--transcript')
  const file = argv.find((a, i) => !a.startsWith('--') && i !== at + 1)
  if (!file || at === -1 || !argv[at + 1]) throw new Refusal('Usage: factory-foreman verify <record.json> --transcript <session.jsonl>')
  let record
  try { record = JSON.parse(readFileSync(file, 'utf8')) } catch { throw new Refusal(`Can't read a record from ${file}.`) }
  return verifyRecord(record, readFileSync(argv[at + 1], 'utf8'))
}
