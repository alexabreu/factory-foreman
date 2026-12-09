// Approving from a Claude Code chat: instead of refusing `factory-foreman
// approve …` or `slice merge …` in the agent's shell, the guard has Claude
// Code ask the person, in the chat, with what the command would do.
//
// The CLI does the real work (src/approval/ask.mjs there): run with
// --ask-ticket, it checks everything, writes a one-shot ticket for exactly
// this command, and describes it. This file only shows that description in
// Claude Code's permission prompt and has the command carry the ticket.
//
// The agent's text never reaches a shell here: the hook runs the CLI it finds
// itself, with the command's arguments as plain words, before anyone is asked.
//
// Claude Code only. Codex runs a command whose hook says "ask" instead of
// asking, so anything not plainly Claude Code is refused as before. So are
// modes where Claude Code wouldn't ask.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

// Modes where Claude Code asks the person. In auto mode the hook's "ask" goes to the person,
// not the classifier (Claude Code's hooks docs; checked live 9 Dec: the prompt waited for a tap).
const ASKS = [ 'default', 'acceptEdits', 'plan', 'auto' ]
// Where the CLI keeps tickets; the CLI owns this path (src/approval/ask.mjs).
const asksDir = () => process.env.FACTORY_FOREMAN_ASKS_DIR || join(homedir(), '.factory-foreman', 'asks')
const NONCE = /^[a-f0-9]{32}$/
// The command that runs after Allow is the CLI the hook described with, by path, so both are the same program.
const quote = (w) => (/^[\w./=:@%+,-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`)

// Claude Code sets CLAUDE_PROJECT_DIR for its command hooks; Codex's payload carries turn_id and model.
export const fromClaudeCode = (p) => process.env.CLAUDE_PROJECT_DIR !== undefined && typeof p?.tool_use_id === 'string' && typeof p?.transcript_path === 'string' &&
  typeof p?.permission_mode === 'string' && p.turn_id === undefined && p.model === undefined && ![ 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_SANDBOX' ].some((k) => process.env[k] !== undefined)

// The CLI's arguments when the words are one plain factory-foreman command, else null.
// Accepted: factory-foreman …, npx factory-foreman …, pnpm exec factory-foreman …, <…>/node_modules/.bin/factory-foreman ….
function cliArgs(words) {
  const at = words[0] === 'factory-foreman' || /(^|\/)node_modules\/\.bin\/factory-foreman$/.test(words[0] ?? '') ? 1
    : words[0] === 'npx' && words[1] === 'factory-foreman' ? 2 : words[0] === 'pnpm' && words[1] === 'exec' && words[2] === 'factory-foreman' ? 3 : -1
  const rest = at === -1 ? null : words.slice(at)
  return rest && !rest.some((w) => /[$`]|^--ask-ticket/.test(w)) ? rest : null
}
const plain = (command, lex) => {
  // Outside quotes, nothing a shell would treat as a separator, group, redirect or substitution.
  if (/[;&|()<>#\n$`\\]/.test(command.replace(/'[^']*'|"[^"\\$`]*"/g, ''))) return null
  const nested = []
  const cmds = lex(command, nested)
  return cmds.length === 1 && !nested.length ? cliArgs(cmds[0]) : null
}
const PLAIN = 'To be asked about it in the chat, run it as one plain command: `factory-foreman approve …` (or slice merge, or slice tests --replace), with nothing before it and no chains, pipes, redirects, variables or comments.'
const modeRefusal = (mode) => `In ${mode} mode Claude Code wouldn't ask you, so approvals, merges and test replacements are refused here. Switch to default mode, or run it in your own terminal.`

// The CLI the hook runs: the person's choice (FACTORY_FOREMAN_CLI) or the one on
// Claude Code's own PATH. Never one in the repo, which the agent could have
// replaced, since the hook runs outside the agent's sandbox.
function findCli() {
  const runnable = (f) => { try { accessSync(f, constants.X_OK); return true } catch { return false } }
  const candidates = [ process.env.FACTORY_FOREMAN_CLI, ...(process.env.PATH ?? '').split(delimiter).filter((d) => d.startsWith('/')).map((d) => join(d, 'factory-foreman')) ]
  return candidates.find((f) => f && runnable(f)) ?? null
}
// Claude Code's environment, without what makes Node load other code.
const cleanEnv = (extra) => Object.fromEntries([ ...Object.entries(process.env).filter(([ k ]) => !/^(NODE_OPTIONS|NODE_PATH|NODE_REPL_EXTERNAL_MODULE|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*)$/.test(k)), ...Object.entries(extra) ])

// A command carrying a ticket (the hook's rewrite, if Claude Code checks it
// again, or anyone repeating it) is asked about again, with the ticket's own
// description: a ticket alone never approves without a person answering.
function askAgain(payload, nonce) {
  let summary = 'a factory-foreman approval, merge or test replacement'
  try { summary = JSON.parse(readFileSync(join(asksDir(), `${nonce}.json`), 'utf8')).summary ?? summary } catch { /* described by the command alone */ }
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `${summary}\n\nAllow confirms it as you: it's posted under your GitHub login. Deny leaves it undone.` } }
}

function chatAsk(payload, args) {
  if (!/^[\w-]{1,128}$/.test(payload.tool_use_id)) return { refuse: 'The tool call id looks wrong, so the approval can\'t be tied to it.' }
  const cli = findCli()
  if (!cli) return { refuse: 'The approve hook can\'t find factory-foreman on Claude Code\'s PATH (or FACTORY_FOREMAN_CLI), so it can\'t ask you about this.' }
  // The CLI describes what would happen and writes the ticket. It reads GitHub, so allow time.
  const run = spawnSync(cli, [ ...args, '--ask-ticket', payload.tool_use_id ], { cwd: payload.cwd, env: cleanEnv({ FACTORY_FOREMAN_ASK_SESSION: String(payload.session_id ?? '') }), encoding: 'utf8', timeout: 60_000, shell: false })
  if (run.status !== 0) return { refuse: String(run.stderr || run.stdout || run.error?.message || `it exited with code ${run.status}`).trim().replace(/^Refused: /, '').split('\n').slice(0, 12).join('\n') }
  let said
  try { said = JSON.parse(run.stdout) } catch { return { refuse: 'factory-foreman didn\'t say what it would do, so you can\'t be asked about it.' } }
  if (!NONCE.test(said?.nonce ?? '') || typeof said.summary !== 'string') return { refuse: 'factory-foreman\'s description was malformed.' }
  return { ask: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `${said.summary}\n\nAllow confirms it as you: it's posted under your GitHub login. Deny leaves it undone.`, updatedInput: { ...payload.tool_input, command: `FACTORY_FOREMAN_ASK=${said.nonce} ${[ cli, ...args ].map(quote).join(' ')}` } } } }
}

// The chat's answer for a command, or null to leave it to the guard's own rules.
export function chatDecision(payload, command, reason, { lex }) {
  if (!fromClaudeCode(payload)) return null
  const ticket = /^FACTORY_FOREMAN_ASK=([a-f0-9]{32}) (.*)$/s.exec(command ?? '')
  if (ticket && !/FACTORY_FOREMAN_ASK/.test(ticket[2]) && existsSync(join(asksDir(), `${ticket[1]}.json`))) {
    if (!ASKS.includes(payload.permission_mode)) return { refuse: modeRefusal(payload.permission_mode) }
    return plain(ticket[2], lex) ? { ask: askAgain(payload, ticket[1]) } : { refuse: PLAIN }
  }
  if (!/^factory-foreman (approve|slice merge|slice tests --replace) is for a person/.test(reason ?? '')) return null
  if (!ASKS.includes(payload.permission_mode)) return { refuse: modeRefusal(payload.permission_mode) }
  const args = plain(command, lex)
  return args ? chatAsk(payload, args) : { refuse: PLAIN }
}

// A relayed approval (the person confirmed in a channel they turned on in
// their own settings; see the CLI's src/approval/ask.mjs) goes through as one
// plain `factory-foreman` command naming that channel, the action and what was
// shown, and who approves, each once. Every other approve or merge from an
// agent's shell is still refused, and so is an agent touching those settings.
const userDir = () => process.env.FACTORY_FOREMAN_USER_DIR || join(homedir(), '.factory-foreman')
// Mirrors the CLI's rule (src/approval/ask.mjs relayChannels): the person's own
// file, not a link or writable by others, and no reserved names. The hook has
// no dependencies, so the rule is repeated here and a test keeps the two equal.
const RESERVED = new Set([ 'terminal', 'chat', 'claude-code-ask', 'relayed' ])
const relayChannels = (action = 'approve') => {
  try {
    const file = join(userDir(), 'config.json'); const st = lstatSync(file)
    if (!st.isFile() || (st.mode & 0o022) || (process.getuid && st.uid !== process.getuid())) return []
    const approvals = JSON.parse(readFileSync(file, 'utf8'))?.approvals
    const named = (list) => (Array.isArray(list) ? list.filter((c) => typeof c === 'string' && /^[\w-]{1,40}$/.test(c) && !RESERVED.has(c)) : [])
    const on = named(approvals?.relay)
    return action === 'replace' ? on.filter((c) => named(approvals?.relayReplace).includes(c)) : on
  } catch { return [] }
}
export function relayedAllowed(command, { lex }) {
  if (typeof command !== 'string' || !/^\s*factory-foreman\s/.test(command)) return false
  const args = plain(command, lex)
  if (!args || args.some((w) => w === '--' || /[*?[\]{}~]/.test(w))) return false
  const action = args[0] === 'approve' ? 'approve' : args[0] === 'slice' && args[1] === 'merge' ? 'merge' : args[0] === 'slice' && args[1] === 'tests' && args.includes('--replace') ? 'replace' : null
  if (!action) return false
  const value = (flag) => { const at = args.flatMap((w, i) => (w === flag || w.startsWith(`${flag}=`) ? [ i ] : [])); const v = at.length !== 1 ? null : args[at[0]].includes('=') ? args[at[0]].slice(flag.length + 1) : args[at[0] + 1] ?? null; return v && !v.startsWith('-') ? v : null }
  const relay = /^([\w-]{1,40}):[\w.:-]{1,200}$/.exec(value('--relayed') ?? '')
  return Boolean(relay && new RegExp(`^${action}:[0-9a-f]{7,64}$`, 'i').test(value('--expect') ?? '') && /^@?[\w-]{1,39}$/.test(value('--as') ?? '') && relayChannels(action).includes(relay[1]))
}
// The person's own factory-foreman settings and tickets aren't the agent's to
// write. A file edit is checked by its paths only: Claude Code's Write/Edit
// carry file_path; Codex's apply_patch carries the patch in tool_input.command,
// with the paths in its *** headers; Copilot's camelCase payload names path.
const caseless = process.platform === 'darwin' || process.platform === 'win32'
const real = (p) => { try { return realpathSync(p) } catch { return p } }
const fold = (p) => (caseless ? p.toLowerCase() : p)
export function editedPaths(payload) {
  const name = String(payload?.tool_name ?? payload?.toolName ?? '')
  const args = payload?.tool_input ?? payload?.toolInput ?? (typeof payload?.toolArgs === 'object' ? payload.toolArgs : null) ?? {}
  if (name === 'apply_patch') return [ ...String(args.command ?? args.input ?? '').matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm) ].map((m) => (m[1] ?? m[2]).trim())
  const one = args.file_path ?? args.notebook_path ?? args.path ?? args.filePath
  return /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(name) || (one !== undefined && args.command === undefined) ? [ one ].filter(Boolean).map(String) : null
}
export const touchesOwnSettings = (payload) => {
  const paths = editedPaths(payload)
  if (!paths) return false
  const roots = [ userDir(), join(homedir(), '.factory-foreman') ].flatMap((d) => [ d, real(d) ]).map((d) => fold(`${resolve(d)}/`))
  return paths.some((f) => { const full = resolve(String(payload?.cwd ?? homedir()), f.replace(/^~(?=\/)/, homedir())); return [ full, real(full) ].some((p) => roots.some((r) => fold(`${p}/`).startsWith(r))) })
}
