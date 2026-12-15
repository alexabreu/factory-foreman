import { confirm as askPerson, plainText, requireTerminal } from '../approval/ask.mjs'
import { digest } from '../approval/tickets.mjs'
import { extract } from '../capture/extract.mjs'
import { Refusal } from '../errors.mjs'
import { CONTEXT, KINDS, appendLog, contextOf, newId, noPersonInLoop, noteContext, proposedLabel, proposer, readLog, summary, takesContext } from '../state/local.mjs'

// factory-foreman note "<text>" [--kind decision|rejected|question] [--why <text>] [--considered <text>] [--blocking] [--step s] [--slice n]
// factory-foreman note --keep <id> [<id>…] | --drop <id> | --edit <id> ["<text>"] [--why <text>] [--considered <text>]
// factory-foreman note --extract --transcript <path> [--session <id>] [--event <name>]
//
// A decision or rejected option the agent notes is a proposal (D83): the
// person makes it theirs with --keep or --edit, which they confirm themselves,
// like an approval (src/approval/ask.mjs). --drop stays the agent's: dropping
// a proposal credits no one.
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
  // Only keeping or editing a note is asked about.
  if (flags['ask-ticket'] !== undefined) throw new Refusal('Only note --keep and --edit are asked about.')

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
// changes the text, the why or what was considered, or any of them. Keeping
// and editing are the person's own act: they're asked, and the note is
// credited to their GitHub login. --keep takes several ids, for one ask.
async function settle(ctx, op, first, positionals, flags, argv) {
  const ids = [ ...new Set(op === 'keep' ? [ first, ...positionals ] : [ first ]) ]
  if (ids.some((id) => typeof id !== 'string' || !id.trim())) throw new Refusal(`Name the entry: factory-foreman note --${op} <id>${op === 'edit' ? ' "<text>"' : op === 'keep' ? ' [<id>…]' : ''}.`)
  if (op === 'drop' && positionals.length) throw new Refusal('--drop takes one id at a time.')
  const fields = Object.fromEntries(CONTEXT.filter((f) => typeof flags[f] === 'string').map((f) => [ f, summary(flags[f]) ]))
  const changing = Object.keys(fields).length > 0
  if (op !== 'edit' && changing) throw new Refusal(`--${op} doesn't change a note: change its --why or --considered with --edit ${ids[0]}.`)
  // Confirming what was decided is the person's: a session with no person in it leaves notes as they are.
  if (noPersonInLoop(ctx.env)) throw new Refusal(`Notes are the person's to keep, edit or drop, and this session has no person in it. Leave them: checkpoint posts without them and names them, and the person settles them later with factory-foreman note --keep, --edit or --drop.`)
  if (op === 'drop' && flags['ask-ticket'] !== undefined) throw new Refusal('Only note --keep and --edit are asked about.')
  if (op !== 'drop') requireTerminal(ctx, flags, op === 'keep' ? 'Keeping a note' : 'Editing a note')
  const dir = ctx.stateDir()
  const log = readLog(dir)
  const entries = ids.map((id) => {
    const entry = log.find((e) => e.id === id)
    if (!entry) throw new Refusal(`No note ${id} in #${ctx.issue()}'s log (dropped ones can't be changed). factory-foreman draft lists the unconfirmed ones.`)
    return entry
  })
  const text = op === 'edit' ? positionals.join(' ').trim() : ''
  if (op === 'edit' && !text && !changing) throw new Refusal(`Give the new text, --why or --considered: factory-foreman note --edit ${ids[0]} "<text>".`)
  refuseContext(entries[0].kind, changing)
  const change = op === 'edit' ? { ...(text ? { text } : {}), ...fields } : {}
  const at = ctx.now().toISOString()
  if (op === 'drop') {
    appendLog(dir, { op, id: ids[0], at, by: ctx.author() })
    return { out: `Dropped ${ids[0]}: ${entries[0].text}`, json: { op, id: ids[0] } }
  }

  const github = ctx.github()
  const login = await github.viewer()
  const n = ctx.issue()
  const after = entries.map((e) => ({ ...e, ...change }))
  const how = await askPerson(ctx, { flags, argv, bind: `note-${op}:${github.repo}:${n}:${login}:${digest(JSON.stringify(after.map((e) => [ e.id, e.kind, e.text, e.why ?? null, e.considered ?? null ])))}`, summary: askSummary(op, n, login, entries, after), question: op === 'edit' ? `Keep it, as edited, as yours on #${n}?` : `Keep ${entries.length === 1 ? 'it' : entries.length === 2 ? 'both' : `all ${entries.length}`} as yours on #${n}?`, no: op === 'edit' ? 'Not edited.' : 'Not kept.' })
  if (how.describe) return how.describe
  for (const id of ids) appendLog(dir, { op, id, at, by: login, via: how.via, ...change })
  const done = op === 'keep' ? 'Kept' : 'Edited and kept'
  return { out: after.map((e) => `${done} ${e.id} as @${login}'s: ${e.text}${noteContext(e)}`).join('\n'), json: { op, ids, by: login, via: how.via, ...change } }
}

// What the person is asked, in plain words: each note's text, why and what
// was considered, who proposed it, and that it'll be credited to them.
const KIND = { decision: 'Decision', rejected: 'Rejected', question: 'Question' }
const sentence = (s) => plainText(s).replace(/\.+$/, '')
const said = (e) => `${KIND[e.kind] ?? 'Note'}: ${sentence(e.text)}${takesContext(e.kind) ? `. Why: ${sentence(e.why) || 'none given'}. Considered: ${sentence(e.considered) || 'none given'}.` : ''}`
// The model and effort come from the agent's environment, so they're shown as plain text too.
const origin = (e) => (e.proposed ? plainText(proposedLabel(e)) : 'From the conversation')
function askSummary(op, n, login, before, after) {
  const credit = `posted to #${n} under @${login} by the next checkpoint`
  if (op === 'edit') return [ `Edit note ${before[0].id} on #${n} and keep it as yours, ${credit}. ${origin(before[0])}.`, `  Was: ${said(before[0])}`, `  Now: ${said(after[0])}` ].join('\n')
  return [ `Keep ${after.length === 1 ? 'this note' : `these ${after.length} notes`} on #${n} as yours, ${credit}:`, ...after.map((e, i) => `  ${i + 1}. ${said(e)} (${origin(e)}, ${e.id})`) ].join('\n')
}
