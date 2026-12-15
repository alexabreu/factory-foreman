import { confirm as askPerson, issueName, plainText, requireTerminal, writeReceipt } from '../approval/ask.mjs'
import { digest } from '../approval/tickets.mjs'
import { extract } from '../capture/extract.mjs'
import { Refusal } from '../errors.mjs'
import { CONTEXT, KINDS, appendLog, changeOf, contextOf, newId, noteDigest, noPersonInLoop, noteContext, proposedLabel, proposer, readLog, summary, takesContext } from '../state/local.mjs'

// factory-foreman note "<text>" [--kind decision|rejected|question] [--why <text>] [--considered <text>] [--blocking] [--step s] [--slice n]
// factory-foreman note --keep <id> [<id>…] | --drop <id> | --edit <id> ["<text>"] [--why <text>] [--considered <text>]
// factory-foreman note --extract --transcript <path> [--session <id>] [--event <name>]
//
// A decision or rejected option the agent notes is a proposal (D83): the
// person makes it theirs with --keep or --edit, which they confirm themselves,
// like an approval (src/approval/ask.mjs). Dropping an unconfirmed note stays
// the agent's, since it credits no one; dropping one the person kept is theirs.
export async function note(ctx, { positionals, flags, argv = [] }) {
  if (flags.extract) {
    // Runs from session hooks: report problems on stderr, never fail.
    try {
      const result = await extract(ctx, { transcript: typeof flags.transcript === 'string' ? flags.transcript : null, session: typeof flags.session === 'string' ? flags.session : null, event: typeof flags.event === 'string' ? flags.event : null })
      return { out: result.out, err: result.err, json: result }
    } catch (error) {
      return { out: '', err: `capture: ${error.message}`, json: { error: error.message } }
    }
  }
  for (const field of CONTEXT) if (flags[field] === true) throw new Refusal(`--${field} takes text: --${field} "<a sentence>", or "" for none.`)
  for (const op of [ 'keep', 'drop', 'edit' ]) if (flags[op] !== undefined) return settle(ctx, op, flags[op], positionals, flags, argv)
  // Only keeping, editing or dropping a kept note is asked about.
  if (flags['ask-ticket'] !== undefined) throw new Refusal('Only note --keep, --edit and --drop are asked about.')

  const text = positionals.join(' ').trim()
  if (!text) throw new Refusal('Say what to note: factory-foreman note "<text>".')
  const kind = flags.kind ?? 'decision'
  if (!KINDS.includes(kind)) throw new Refusal(`--kind is one of ${KINDS.join(', ')}.`)
  if (flags.step !== undefined && ![ 'shape', 'design' ].includes(flags.step)) throw new Refusal('--step is shape or design.')
  if (flags.slice !== undefined && !/^[1-9]\d*$/.test(String(flags.slice))) throw new Refusal('--slice is a slice number, like 2.')
  if (flags.blocking && kind !== 'question') throw new Refusal('--blocking only goes with --kind question.')
  refuseContext(kind, CONTEXT.some((f) => flags[f] !== undefined))
  // A question is only asked; a decision or rejected option is the person's to make.
  const proposal = takesContext(kind)
  const entry = {
    id: newId(),
    at: ctx.now().toISOString(),
    kind,
    text,
    ...contextOf(kind, flags),
    step: flags.step ?? null,
    slice: flags.slice ? Number(flags.slice) : null,
    author: ctx.author(),
    harness: ctx.harness,
    session: ctx.env.FACTORY_FOREMAN_SESSION ?? null,
    source: 'note',
    // With no person in the session, even a question is the person's to confirm.
    confirmed: !proposal && !noPersonInLoop(ctx.env),
    ...(proposal ? { proposed: true, ...proposer(ctx.env) } : {}),
    ...(flags.blocking ? { blocking: true } : {}),
  }
  appendLog(ctx.stateDir(), entry)
  const what = `${kind}${entry.step ? ` for ${entry.step}` : ''} (${entry.id}): ${text}`
  if (proposal) return { out: `${proposedLabel(entry)} ${what}. It's a proposal until the person keeps it: ${noPersonInLoop(ctx.env) ? 'this session has no person in it, so they keep, edit or drop it later.' : `when they agree, run factory-foreman note --keep ${entry.id} and they confirm it.`}`, json: entry }
  return { out: `Noted ${what}${entry.confirmed ? '' : '. Left unconfirmed: this session has no person in it, so the person keeps, edits or drops it.'}`, json: entry }
}

// --why and --considered on a question are refused, not dropped.
function refuseContext(kind, given) {
  if (given && !takesContext(kind)) throw new Refusal('--why and --considered go with a decision or a rejected option, not a question.')
}

// Keeping, editing or dropping a note appends an op to the log. An edit
// changes the text, the why or what was considered, or any of them. Keeping,
// editing, and dropping a note the person kept are the person's own act:
// they're asked, the CLI keeps a receipt where the agent can't write, and the
// op names it (readLog counts it only then). --keep takes several ids, for one ask.
async function settle(ctx, op, first, positionals, flags, argv) {
  const ids = [ ...new Set(op === 'keep' ? [ first, ...positionals ] : [ first ]) ]
  if (ids.some((id) => typeof id !== 'string' || !id.trim())) throw new Refusal(`Name the entry: factory-foreman note --${op} <id>${op === 'edit' ? ' "<text>"' : op === 'keep' ? ' [<id>…]' : ''}.`)
  if (op === 'drop' && positionals.length) throw new Refusal('--drop takes one id at a time.')
  const fields = Object.fromEntries(CONTEXT.filter((f) => typeof flags[f] === 'string').map((f) => [ f, flags[f] ]))
  const changing = Object.keys(fields).length > 0
  if (op !== 'edit' && changing) throw new Refusal(`--${op} doesn't change a note: change its --why or --considered with --edit ${ids[0]}.`)
  // Confirming what was decided is the person's: a session with no person in it leaves notes as they are.
  if (noPersonInLoop(ctx.env)) throw new Refusal(`Notes are the person's to keep, edit or drop, and this session has no person in it. Leave them: checkpoint posts without them and names them, and the person settles them later with factory-foreman note --keep, --edit or --drop.`)
  const dir = ctx.stateDir()
  const log = readLog(dir, { env: ctx.env })
  const entries = ids.map((id) => {
    const entry = log.find((e) => e.id === id)
    if (!entry) throw new Refusal(`No note ${id} in #${ctx.issue()}'s log (dropped ones can't be changed). factory-foreman draft lists the unconfirmed ones.`)
    return entry
  })
  const text = op === 'edit' ? positionals.join(' ') : ''
  if (op === 'edit' && !text.trim() && !changing) throw new Refusal(`Give the new text, --why or --considered: factory-foreman note --edit ${ids[0]} "<text>".`)
  refuseContext(entries[0].kind, changing)
  const at = ctx.now().toISOString()
  // Dropping a note no one has confirmed asks no one.
  if (op === 'drop' && !entries[0].confirmed) {
    // The hook asking: nothing to ask, so it lets the command run, and this checks again then.
    if (flags['ask-ticket'] !== undefined) return { out: JSON.stringify({ pass: true }), json: { pass: true } }
    appendLog(dir, { op, id: ids[0], at, by: ctx.author() })
    return { out: `Dropped ${ids[0]}: ${entries[0].text}`, json: { op, id: ids[0] } }
  }
  requireTerminal(ctx, flags, op === 'keep' ? 'Keeping a note' : op === 'edit' ? 'Editing a note' : 'Dropping a kept note')

  const github = ctx.github()
  const login = await github.viewer()
  const n = ctx.issue()
  let issue = null
  try { issue = await github.issue(n) } catch { /* named by its number alone */ }
  // What's kept is exactly what's shown: one line each, control characters stripped.
  const after = entries.map((e) => normalized({ ...e, ...(op === 'edit' ? { ...(text.trim() ? { text } : {}), ...fields } : {}) }))
  // Each op carries only what differs from the log; dropping changes nothing.
  const changes = after.map((e, i) => (op === 'drop' ? {} : Object.fromEntries(Object.entries(changeOf(e)).filter(([ f, v ]) => v !== (entries[i][f] ?? '')))))
  // Each note as it reads once this is done: what the ticket and the receipt both bind.
  const bound = entries.map((e, i) => noteDigest({ ...e, ...changes[i] }))
  const { summary: shown, question } = askText(op, issueName(n, issue), login, entries, after)
  // The ticket is bound to the very text the person reads, labels included.
  const how = await askPerson(ctx, { flags, argv, bind: `note-${op}:${github.repo}:${n}:${login}:${ids.join(',')}:${bound.join(',')}:${digest(`${shown}\n${question}`)}`, summary: shown, question, no: op === 'drop' ? 'Not dropped.' : op === 'edit' ? 'Not edited.' : 'Not kept.' })
  if (how.describe) return how.describe
  const ops = ids.map((id, i) => ({ op, id, at, by: login, ...changes[i] }))
  const receipt = writeReceipt(ctx, how, { op, by: login, notes: Object.fromEntries(ids.map((id, i) => [ id, bound[i] ])) })
  for (const o of ops) appendLog(dir, { ...o, via: how.via, receipt })
  if (op === 'drop') return { out: `Dropped ${ids[0]}, which @${login} had kept: ${entries[0].text}`, json: { op, ids, by: login, via: how.via } }
  const done = op === 'keep' ? 'Kept' : 'Edited and kept'
  return { out: after.map((e) => `${done} ${e.id} as @${login}'s: ${e.text}${noteContext(e)}`).join('\n'), json: { op, ids, by: login, via: how.via, ...(op === 'edit' ? changes[0] : {}) } }
}

// A note as it's shown and kept: its text on one line, its why and what was considered as a short line each.
const normalized = (e) => ({ ...e, text: plainText(e.text), ...(takesContext(e.kind) ? Object.fromEntries(CONTEXT.map((f) => [ f, summary(plainText(e[f])) ])) : {}) })

// What the person is asked, in plain words: each note first, then why and what
// was considered, with who proposed it and its id in brackets at the end.
// Brackets in the text itself are shown as they are; the ids are always last.
const NOUN = { decision: [ 'decision', 'decisions' ], rejected: [ 'rejected option', 'rejected options' ], question: [ 'question', 'questions' ] }
const stop = (s) => (/[.!?…]$/.test(s) ? s : `${s}.`)
const said = (e) => `${stop(e.text)}${takesContext(e.kind) ? ` Why: ${stop(e.why || 'none given')} Considered: ${stop(e.considered || 'none given')}` : ''}`
// The model and effort come from the agent's environment, so they're shown as plain text too.
const origin = (e) => `${e.kind === 'decision' ? '' : `${NOUN[e.kind]?.[0] ?? 'note'}, `}${e.proposed ? plainText(proposedLabel(e)) : 'from the conversation'}, ${e.id}`
function askText(op, issue, login, before, after) {
  // A rejected option is a decision too; its own line says it was rejected.
  const kinds = new Set(after.map((e) => (e.kind === 'question' ? 'question' : 'decision')))
  const many = after.length > 1
  const noun = kinds.size === 1 ? NOUN[[ ...kinds ][0]][many ? 1 : 0] : many ? 'notes' : 'note'
  const posted = `Posted to the issue under @${login} at the next checkpoint.`
  if (op === 'edit') return { summary: [ `You're editing this ${noun} on ${issue} and keeping it:`, `- Was: ${said(before[0])} [${origin(before[0])}]`, `- Now: ${said(after[0])}`, posted ].join('\n'), question: `Keep it, as edited, as @${login}?` }
  if (op === 'drop') return { summary: [ `You're dropping this ${noun} on ${issue}, which was kept:`, `- ${said(after[0])} [${origin(after[0])}]`, 'It won\'t be posted.' ].join('\n'), question: `Drop it as @${login}?` }
  return { summary: [ `You're keeping ${many ? `these ${after.length} ${noun}` : `this ${noun}`} on ${issue}:`, ...after.map((e) => `- ${said(e)} [${origin(e)}]`), posted ].join('\n'), question: `Keep ${many ? (after.length === 2 ? 'both' : `all ${after.length}`) : 'it'} as @${login}?` }
}
