import { extract } from '../capture/extract.mjs'
import { Refusal } from '../errors.mjs'
import { KINDS, appendLog, newId, noPersonInLoop, noteContext, readLog, summary } from '../state/local.mjs'

// factory-foreman note "<text>" [--kind decision|rejected|question] [--why <text>] [--considered <text>] [--blocking] [--step s] [--slice n]
// factory-foreman note --keep <id> | --drop <id> | --edit <id> ["<text>"] [--why <text>] [--considered <text>]
// factory-foreman note --extract --transcript <path> [--session <id>] [--event <name>]
export async function note(ctx, { positionals, flags }) {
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
  for (const op of [ 'keep', 'drop', 'edit' ]) if (flags[op] !== undefined) return confirm(ctx, op, flags[op], positionals, flags)

  const text = positionals.join(' ').trim()
  if (!text) throw new Refusal('Say what to note: factory-foreman note "<text>".')
  const kind = flags.kind ?? 'decision'
  if (!KINDS.includes(kind)) throw new Refusal(`--kind is one of ${KINDS.join(', ')}.`)
  if (flags.step !== undefined && ![ 'shape', 'design' ].includes(flags.step)) throw new Refusal('--step is shape or design.')
  if (flags.slice !== undefined && !/^[1-9]\d*$/.test(String(flags.slice))) throw new Refusal('--slice is a slice number, like 2.')
  if (flags.blocking && kind !== 'question') throw new Refusal('--blocking only goes with --kind question.')
  if (kind === 'question' && CONTEXT.some((f) => flags[f] !== undefined)) throw new Refusal('--why and --considered go with a decision or a rejected option, not a question.')
  const entry = {
    id: newId(),
    at: ctx.now().toISOString(),
    kind,
    text,
    ...(kind === 'question' ? {} : { why: summary(flags.why), considered: summary(flags.considered) }),
    step: flags.step ?? null,
    slice: flags.slice ? Number(flags.slice) : null,
    author: ctx.author(),
    harness: ctx.harness,
    session: ctx.env.FACTORY_FOREMAN_SESSION ?? null,
    source: 'note',
    // With no person in the session, even a note written by hand is the person's to confirm.
    confirmed: !noPersonInLoop(ctx.env),
    ...(flags.blocking ? { blocking: true } : {}),
  }
  appendLog(ctx.stateDir(), entry)
  return { out: `Noted ${kind}${entry.step ? ` for ${entry.step}` : ''} (${entry.id}): ${text}${entry.confirmed ? '' : '. Left unconfirmed: this session has no person in it, so the person keeps, edits or drops it.'}`, json: entry }
}

// What a decision carries besides its text (D80).
const CONTEXT = [ 'why', 'considered' ]

// Keeping, editing or dropping an extracted entry appends an op to the log.
// An edit changes the text, the why or what was considered, or any of them.
function confirm(ctx, op, id, positionals, flags) {
  if (typeof id !== 'string' || !id.trim()) throw new Refusal(`Name the entry: factory-foreman note --${op} <id>${op === 'edit' ? ' "<text>"' : ''}.`)
  // Confirming what was decided is the person's: a session with no person in it leaves notes as they are.
  if (noPersonInLoop(ctx.env)) throw new Refusal(`Notes are the person's to keep, edit or drop, and this session has no person in it. Leave them: checkpoint posts without them and names them, and the person settles them later with factory-foreman note --keep, --edit or --drop.`)
  const dir = ctx.stateDir()
  const entry = readLog(dir).find((e) => e.id === id)
  if (!entry) throw new Refusal(`No note ${id} in #${ctx.issue()}'s log (dropped ones can't be changed). factory-foreman draft lists the unconfirmed ones.`)
  const text = positionals.join(' ').trim()
  const fields = Object.fromEntries(CONTEXT.filter((f) => typeof flags[f] === 'string').map((f) => [ f, summary(flags[f]) ]))
  if (op !== 'edit' && Object.keys(fields).length) throw new Refusal(`--${op} doesn't change a note: change its --why or --considered with --edit ${id}.`)
  if (op === 'edit' && !text && !Object.keys(fields).length) throw new Refusal(`Give the new text, --why or --considered: factory-foreman note --edit ${id} "<text>".`)
  if (op === 'edit' && entry.kind === 'question' && Object.keys(fields).length) throw new Refusal('--why and --considered go with a decision or a rejected option, not a question.')
  const change = op === 'edit' ? { ...(text ? { text } : {}), ...fields } : {}
  appendLog(dir, { op, id, at: ctx.now().toISOString(), by: ctx.author(), ...change })
  const done = op === 'keep' ? 'Kept' : op === 'drop' ? 'Dropped' : 'Edited and kept'
  const after = { ...entry, ...change }
  return { out: `${done} ${id}: ${after.text}${op === 'drop' ? '' : noteContext(after)}`, json: { op, id, ...change } }
}
