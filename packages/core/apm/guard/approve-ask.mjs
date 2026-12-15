// Approving from a Claude Code chat: instead of refusing `factory-foreman
// approve …`, `slice merge …` or `note --keep …` in the agent's shell, the guard has Claude
// Code ask the person, in the chat, with what the command would do. A merge
// through gh is asked about too, in one fixed shape (merge-ask.mjs, D75).
//
// The CLI does the real work (src/approval/ask.mjs there): run with
// --ask-ticket, it checks everything, writes a one-shot ticket for exactly
// this command, and describes it. This file only shows that description in
// Claude Code's permission prompt and has the command carry the ticket.
//
// The agent's text never reaches a shell here: the hook runs the CLI it finds
// itself, with the command's arguments as plain words, before anyone is asked.
//
// Claude Code's hooks file runs the guard with --harness claude, Codex's with
// --harness codex (codex-ask.mjs: Codex has no "ask" for a hook). Anything else
// is refused as before. So are modes where the app wouldn't ask the person.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NONCE, asksDir, quote, ranDirectly, withoutLoaders } from '../../src/approval/tickets.mjs'
import { codexDecision } from './codex-ask.mjs'
import { mergeDecision } from './merge-ask.mjs'
export { quote, ranDirectly }

// Modes where Claude Code asks the person. In auto mode the hook's "ask" goes to the person,
// not the classifier (Claude Code's hooks docs; checked live 9 Dec: the prompt waited for a tap).
const ASKS = [ 'default', 'acceptEdits', 'plan', 'auto' ]
// A Claude Code PreToolUse payload, from the hooks file that says it's Claude Code (--harness claude).
const claudePayload = (p) => typeof p?.tool_use_id === 'string' && typeof p?.transcript_path === 'string' && typeof p?.permission_mode === 'string'

// The CLI's arguments when the words are one plain factory-foreman command, else null.
// Accepted: factory-foreman …, npx factory-foreman …, pnpm exec factory-foreman …, <…>/node_modules/.bin/factory-foreman ….
function cliArgs(words) {
  const at = words[0] === 'factory-foreman' || /(^|\/)node_modules\/\.bin\/factory-foreman$/.test(words[0] ?? '') ? 1
    : words[0] === 'npx' && words[1] === 'factory-foreman' ? 2 : words[0] === 'pnpm' && words[1] === 'exec' && words[2] === 'factory-foreman' ? 3 : -1
  const rest = at === -1 ? null : words.slice(at)
  return rest && !rest.some((w) => /[$`]|^--ask-ticket/.test(w)) ? rest : null
}
// The words of one plain command, else null: outside quotes, nothing a shell would treat as a separator, group,
// redirect or substitution, so what the person is asked about is all that runs.
const single = (command, lex) => {
  if (/[;&|()<>#\n$`\\]/.test(command.replace(/'[^']*'|"[^"\\$`]*"/g, ''))) return null
  const nested = []
  const cmds = lex(command, nested)
  return cmds.length === 1 && !nested.length && !cmds[0].some((w) => /[$`]/.test(w)) ? cmds[0] : null
}
export const plain = (command, lex) => { const words = single(command, lex); return words ? cliArgs(words) : null }
// The refusals the person is asked about instead (approve-guard.mjs's verdict).
export const ASKED = /^factory-foreman (approve|slice merge|slice tests --replace|note --keep|note --edit|note --drop) is for a person/
// Which refusals are merges or reviews: merge-ask.mjs takes only a merge, in one fixed shape.
const MERGE_REASON = /^(gh pr merge is for a person|Writing pull request reviews or merges through gh api)/
const PLAIN = 'To be asked about it in the chat, run it as one plain command: `factory-foreman approve …` (or slice merge, slice tests --replace, or note --keep, --edit or --drop), with nothing before it and no chains, pipes, redirects, variables or comments.'
const modeRefusal = (mode) => `In ${mode} mode Claude Code wouldn't ask you, so approvals, merges, test replacements and kept notes are refused here. Switch to default mode, or run it in your own terminal.`

// The CLI the hook runs: the plugin's own, shipped beside this hook. Never one
// in the repo or on PATH, which the agent could have replaced, since the hook
// runs outside the agent's sandbox. The command that runs after Allow is that
// same program, by path.
// Found from this file's own place in the plugin, not from the environment, which a project's settings could change.
export const PLUGIN_ROOT = fileURLToPath(new URL('../../', import.meta.url))
// Installed plugins live in the app's own cache; a plugin loaded from a checkout (--plugin-dir) is the developer's to edit.
const configDirs = () => [ process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME, join(homedir(), '.claude'), join(homedir(), '.codex') ].filter(Boolean)
const installed = () => configDirs().some((d) => PLUGIN_ROOT.startsWith(join(resolve(d), 'plugins') + '/'))
// A shell command that changes something under an app's plugins folder: any
// mention of one together with a command that writes. Reads are fine.
const WRITES = /(^|[\s;&|(`])(rm|mv|cp|ln|sed\s+-i|perl\s+-p?i|tee|chmod|chown|install|rsync|truncate|dd|curl|wget|git|unzip|tar|patch|python3?|node|cat\s*>)\b|>/
// An issue's notes log (.factory-foreman/<n>/log.jsonl, in any case, for case-insensitive disks) is the CLI's to write (D83).
// Like the rest of the guard, it stops honest mistakes; the receipts are what a confirmation is checked against.
const LOG = /(^|\/)\.factory-foreman\/[^/]+\/log\.jsonl$/i
export const touchesLog = (command) => /log\.jsonl/i.test(command) && WRITES.test(command)
export const touchesPlugins = (command) => /(\.claude|\.codex|CLAUDE_CONFIG_DIR|CODEX_HOME)/.test(command) && /plugins/.test(command) && WRITES.test(command)
export function findCli() {
  const cli = join(PLUGIN_ROOT, 'bin', 'factory-foreman')
  try { accessSync(cli, constants.X_OK); return cli } catch { return null }
}
// Claude Code's environment, without what makes Node load other code.
export const cleanEnv = (extra) => ({ ...withoutLoaders(process.env), ...extra })

// A command carrying a ticket (the hook's rewrite, if Claude Code checks it
// again, or anyone repeating it) is asked about again, with the ticket's own
// description: a ticket alone never approves without a person answering.
function askAgain(payload, nonce) {
  let summary = 'a factory-foreman approval, merge, test replacement or kept note'
  let args = null
  try { const ticket = JSON.parse(readFileSync(join(asksDir(), `${nonce}.json`), 'utf8')); summary = ticket.summary ?? summary; args = ticket.argv } catch { /* described by the command alone */ }
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `${summary}\n\n${footer(args)}` } }
}

// How many notes a `note --keep` names: the words after --keep, up to the next option.
const kept = (args) => { const at = args.indexOf('--keep'); if (at === -1) return 1; let k = 0; while (at + 1 + k < args.length && !args[at + 1 + k].startsWith('--')) k++; return k }
// What Allow and Deny do, after the CLI's description of what is asked.
const footer = (args) => (!Array.isArray(args) ? 'Allow confirms it as you: it\'s posted under your GitHub login. Deny leaves it undone.'
  : args[0] === 'approve' ? 'Allow approves it as you, under your GitHub login. Deny leaves it unapproved.'
    : args[0] === 'note' && args.includes('--drop') ? 'Allow drops it as you, under your GitHub login. Deny leaves it kept.'
      : args[0] === 'note' ? (kept(args) > 1 ? 'Allow keeps them as yours, under your GitHub login. Deny leaves them unconfirmed.' : 'Allow keeps it as yours, under your GitHub login. Deny leaves it unconfirmed.')
        : 'Allow confirms it as you: it\'s posted under your GitHub login. Deny leaves it undone.')

function chatAsk(payload, args) {
  if (!/^[\w-]{1,128}$/.test(payload.tool_use_id)) return { refuse: 'The tool call id looks wrong, so the approval can\'t be tied to it.' }
  const cli = findCli()
  if (!cli) return { refuse: 'The approve hook can\'t find the plugin\'s own factory-foreman, so it can\'t ask you about this. Reinstall the factory-foreman plugin.' }
  // The CLI describes what would happen and writes the ticket. It reads GitHub, so allow time.
  const run = spawnSync(cli, [ ...args, '--ask-ticket', payload.tool_use_id ], { cwd: payload.cwd, env: cleanEnv({ FACTORY_FOREMAN_ASK_SESSION: String(payload.session_id ?? '') }), encoding: 'utf8', timeout: 60_000, shell: false })
  if (run.status !== 0) return { refuse: String(run.stderr || run.stdout || run.error?.message || `it exited with code ${run.status}`).trim().replace(/^Refused: /, '').split('\n').slice(0, 12).join('\n') }
  let said
  try { said = JSON.parse(run.stdout) } catch { return { refuse: 'factory-foreman didn\'t say what it would do, so you can\'t be asked about it.' } }
  // Nothing to ask (dropping a note no one has confirmed): the command runs as it is, and the CLI checks again.
  if (said?.pass === true) return { pass: true }
  if (!NONCE.test(said?.nonce ?? '') || typeof said.summary !== 'string') return { refuse: 'factory-foreman\'s description was malformed.' }
  return { ask: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `${said.summary}\n\n${footer(args)}`, updatedInput: { ...payload.tool_input, command: `FACTORY_FOREMAN_ASK=${said.nonce} ${[ cli, ...args ].map(quote).join(' ')}` } } } }
}

// The chat's answer for a command, or null to leave it to the guard's own rules.
export function chatDecision(payload, command, reason, { lex, harness }) {
  if (harness === 'codex') return codexDecision(payload, command, reason, { lex })
  if (harness !== 'claude' || !claudePayload(payload)) return null
  const ticket = /^FACTORY_FOREMAN_ASK=([a-f0-9]{32}) (.*)$/s.exec(command ?? '')
  if (ticket && !/FACTORY_FOREMAN_ASK/.test(ticket[2]) && existsSync(join(asksDir(), `${ticket[1]}.json`))) {
    if (!ASKS.includes(payload.permission_mode)) return { refuse: modeRefusal(payload.permission_mode) }
    return plain(ticket[2], lex) ? { ask: askAgain(payload, ticket[1]) } : { refuse: PLAIN }
  }
  if (MERGE_REASON.test(reason ?? '') && /\bmerge\b/.test(command)) {
    if (!ASKS.includes(payload.permission_mode)) return { refuse: modeRefusal(payload.permission_mode) }
    return mergeDecision(payload, command, single(command, lex))
  }
  if (!ASKED.test(reason ?? '')) return null
  if (!ASKS.includes(payload.permission_mode)) return { refuse: modeRefusal(payload.permission_mode) }
  const args = plain(command, lex)
  return args ? chatAsk(payload, args) : { refuse: PLAIN }
}

const userDir = () => process.env.FACTORY_FOREMAN_USER_DIR || join(homedir(), '.factory-foreman')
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
  if (paths.some((f) => LOG.test(resolve(String(payload?.cwd ?? homedir()), String(f)).replace(/\\/g, '/')))) return true
  const roots = [ userDir(), join(homedir(), '.factory-foreman'), ...(installed() ? [ PLUGIN_ROOT ] : []) ].flatMap((d) => [ d, real(d) ]).map((d) => fold(`${resolve(d)}/`))
  return paths.some((f) => { const full = resolve(String(payload?.cwd ?? homedir()), f.replace(/^~(?=\/)/, homedir())); return [ full, real(full) ].some((p) => roots.some((r) => fold(`${p}/`).startsWith(r))) })
}

// Whether the session works in a repo that uses factory-foreman: a factory-foreman.config.json in
// its folder or a parent, up to the repo's root. The plugin is installed for the person, so its
// rules on gh merges and reviews apply only there, never in their other projects. No folder in
// the payload counts as one (it fails closed).
export function factoryRepo(cwd) {
  if (typeof cwd !== 'string' || !cwd) return true
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'factory-foreman.config.json'))) return true
    if (existsSync(join(dir, '.git')) || dirname(dir) === dir) return false
  }
}
