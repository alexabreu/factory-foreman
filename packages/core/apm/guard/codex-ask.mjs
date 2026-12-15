// Approving from a Codex chat. A Codex hook can allow or deny but can't make
// Codex ask, so a rule in the person's own Codex settings does: it makes Codex
// ask before any `factory-foreman approve`, `slice merge` or `slice tests
// --replace` (codex/factory-foreman.rules, copied into ~/.codex/rules/). These
// hooks check that the person is the one Codex will ask, and tie the run to it:
//
// - PreToolUse: one plain command, in a chat set to "Ask for approval" (not
//   "Approve for me", where Codex's auto review answers, nor Full access). The
//   plugin's CLI checks it and writes a ticket for this tool call. The hook
//   decides nothing, so Codex's own rule then asks the person.
// - PermissionRequest: Codex is about to ask the person about this command, so
//   the newest ticket for the same words in the same chat is marked asked. The
//   payload carries no tool call id; a newer identical ask replaces an older
//   ticket, so of two identical calls at once, one Approve approves one at most.
// - The command runs with CODEX_TOOL_CALL_ID, and the CLI uses up that call's
//   ticket only if it was asked (src/approval/ask.mjs).
//
// Which reviewer answers isn't in the hook payload (permission_mode reads
// "default" either way): it's in the chat's own record, the transcript's
// latest turn_context (checked live 9 Dec: approvals_reviewer "user" for
// "Ask for approval", "auto_review" for "Approve for me").
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { openTickets } from '../../src/approval/tickets.mjs'
import { ASKED, cleanEnv, findCli, plain } from './approve-ask.mjs'

// The latest turn_context is near the end: each turn writes one. Further back than this, the chat can't be read.
const TAIL = 8 * 1024 * 1024
// The chat's latest approval settings, from the end of its transcript; null if unreadable.
export function chatApprovals(transcript) {
  let fd
  try {
    fd = openSync(transcript, 'r')
    const size = fstatSync(fd).size
    const buf = Buffer.alloc(Math.min(size, TAIL))
    readSync(fd, buf, 0, buf.length, size - buf.length)
    const lines = buf.toString('utf8').split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"turn_context"')) continue
      try { const o = JSON.parse(lines[i]); if (o.type === 'turn_context') return { policy: o.payload?.approval_policy, reviewer: o.payload?.approvals_reviewer } } catch { /* a cut first line */ }
    }
    return null
  } catch { return null } finally { if (fd !== undefined) closeSync(fd) }
}

// Why Codex wouldn't put this to the person, or null when it would.
export function notAsked(transcript) {
  const chat = typeof transcript === 'string' ? chatApprovals(transcript) : null
  if (!chat?.policy || !chat.reviewer) return 'factory-foreman can\'t tell from this Codex chat who would approve, so approvals, merges and test replacements are refused here. Run it in your own terminal.'
  if (chat.policy === 'never') return 'This Codex chat has Full access, so Codex wouldn\'t ask you: approvals, merges and test replacements are refused here. Switch the chat to "Ask for approval", or run it in your own terminal.'
  if (chat.reviewer !== 'user') return 'This Codex chat is set to "Approve for me", so Codex\'s auto review would answer instead of you: approvals, merges and test replacements are refused here. Switch the chat to "Ask for approval", or run it in your own terminal.'
  return null
}

// The forms the rule makes Codex ask about: factory-foreman, npx factory-foreman or pnpm exec factory-foreman, then
// approve, slice merge, slice tests --replace, or note --keep, --edit or --drop, in that order.
const FORM = /^(npx |pnpm exec )?factory-foreman (approve|slice merge|slice tests --replace|note --keep|note --edit|note --drop)( |$)/
const PLAIN = 'To be asked about it in Codex, run it as one plain command starting `factory-foreman approve …`, `factory-foreman slice merge …`, `factory-foreman slice tests --replace …`, or `factory-foreman note --keep …`, `--edit …` or `--drop …`, with nothing before it and no chains, pipes, redirects, variables or comments.'
const sameArgs = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const denyRequest = (message) => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message } } })

// PreToolUse: check it and write the ticket; no decision, so Codex's rule asks the person.
function check(payload, args) {
  if (!/^[\w-]{1,128}$/.test(payload.tool_use_id ?? '')) return { refuse: 'Codex didn\'t pass a tool call id, so the approval can\'t be tied to it.' }
  const cli = findCli()
  if (!cli) return { refuse: 'The approve hook can\'t find the plugin\'s own factory-foreman, so it can\'t check this. Reinstall the factory-foreman plugin.' }
  const run = spawnSync(cli, [ ...args, '--ask-ticket', payload.tool_use_id ], { cwd: payload.cwd, env: cleanEnv({ FACTORY_FOREMAN_ASK_SESSION: String(payload.session_id ?? ''), FACTORY_FOREMAN_ASK_HARNESS: 'codex' }), encoding: 'utf8', timeout: 60_000, shell: false })
  if (run.status !== 0) return { refuse: String(run.stderr || run.stdout || run.error?.message || `it exited with code ${run.status}`).trim().replace(/^Refused: /, '').split('\n').slice(0, 12).join('\n') }
  return { pass: true }
}

// PermissionRequest: mark the newest open ticket for this command in this chat as asked. Asking again about the same
// call (Codex retrying outside its sandbox, say) marks it again: each mark is a real prompt to the person.
function markAsked(payload, args) {
  const now = Date.now()
  const open = openTickets().filter((t) => t.harness === 'codex' && t.session === payload.session_id && t.expires > now && sameArgs(t.argv, args)).sort((a, b) => b.expires - a.expires)
  const none = denyRequest('factory-foreman\'s hook didn\'t check this command first, so it can\'t be approved here. Ask the agent to run it again.')
  if (!open.length) return { respond: none }
  const { file, ...ticket } = open[0]
  const next = `${file}.asked-${process.pid}`
  writeFileSync(next, JSON.stringify({ ...ticket, asked: true, turn: payload.turn_id ?? null }), { flag: 'wx', mode: 0o600 })
  // Used up or replaced meanwhile: don't bring it back.
  if (!existsSync(file)) { rmSync(next, { force: true }); return { respond: none } }
  renameSync(next, file)
  return { pass: true }
}

// The chat's answer for a Codex command, or null to leave it to the guard's own rules.
export function codexDecision(payload, command, reason, { lex }) {
  if (typeof payload?.session_id !== 'string' || typeof payload?.tool_input?.command !== 'string') return null
  if (!ASKED.test(reason ?? '')) return null
  const request = payload.hook_event_name === 'PermissionRequest'
  const refuse = (why) => (request ? { respond: denyRequest(why) } : { refuse: why })
  const args = FORM.test(command.trim()) ? plain(command, lex) : null
  if (!args) return refuse(PLAIN)
  const why = notAsked(payload.transcript_path)
  if (why) return refuse(why)
  return request ? markAsked(payload, args) : check(payload, args)
}
