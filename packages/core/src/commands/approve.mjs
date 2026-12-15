import { Refusal } from '../errors.mjs'
import { hash, isApproved, parseLabel, recordComment } from '../issue/records.mjs'
import { writeDecisions } from '../issue/decisions.mjs'
import { inert, setSection, updateBody, withDecisionsLine } from '../issue/sections.mjs'
import { statusLine } from '../issue/status.mjs'
import { parseDraft } from '../steps/structure.mjs'
import { loadSlice } from '../slices/state.mjs'
import { ciSummary, finishMerge, mergeChecks, sliceNumber } from './slice.mjs'
import { confirm, requireTerminal } from '../approval/ask.mjs'
import { approvedBody, loadIssue, requireStep, title, today } from './common.mjs'

const WRITE = new Set([ 'admin', 'maintain', 'write' ])
// Control characters are stripped, so the text shown is the text approved.
const plain = (s) => String(s ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim()
// '#7 “Its title”', or '#7' when it has none. Curly quotes in the title become
// straight ones, so the title can't close the quote and add text that reads as context.
const issueName = (n, issue) => { const t = plain(issue?.title).replace(/[“”]/g, '"'); return t ? `#${n} “${t}”` : `#${n}` }

// factory-foreman approve <shape|design> v<N>
// Confirmed by the person (in their chat when the harness asks them, or at
// their terminal with y/N), after being shown what is being approved, and
// posted under the approver's own login.
export async function approve(ctx, { positionals, flags = {}, argv = [] }) {
  if (positionals[0] === 'slice') return approveSlice(ctx, positionals[1], { flags, argv })
  const step = requireStep(positionals[0])
  const version = positionals[1]
  const label = parseLabel(version ?? '')
  if (!label) throw new Refusal(`Name the version: factory-foreman approve ${step} v<N>.`)
  if (label.minor) throw new Refusal(`${version} is a minor amendment: it carries v${label.major}'s approval, so there is nothing to approve. A material change gets its own version (v<N>) to approve.`)
  requireTerminal(ctx, flags, 'Approving')

  const n = ctx.issue()
  const github = ctx.github()
  const config = ctx.config()
  await github.appReady()
  const state = await loadIssue(github, n, config.approvals)
  const info = state.steps[step]
  if (!info.latest) throw new Refusal(`${title(step)} has no posted version on #${n}.`)
  if (info.latest.version !== version) throw new Refusal(`${version} isn't the latest ${title(step)}; ${info.latest.version} is. Read it and approve that one.`)
  if (isApproved(info)) throw new Refusal(`${title(step)} ${version} is already approved.`)
  const current = info.current
  if (!current || current.version !== info.latest.artifact.version || hash(current.body) !== info.latest.hash) {
    throw new Refusal(`${title(step)} was changed on GitHub after ${version} was posted, so ${version} can't be approved as is. Checkpoint the change first.`)
  }

  const approver = await github.viewer()
  if (!WRITE.has(await github.permission(approver))) throw new Refusal(`@${approver} needs write access to ${github.repo} to approve.`)
  if (config.approvals.requireSecondApprover && approver === info.latest.author) throw new Refusal(`This repo requires a second approver: @${approver} posted ${version}, so someone else approves it.`)

  // Show what is being approved, then ask once. The terminal checks above are
  // the protection; the question guards against approving the wrong thing.
  // Plain context leads (what, then who posted it); ids and versions go in brackets or last.
  const shown = parseDraft(current.body)
  const items = step === 'shape' ? shown.criteria.map((c) => `- ${plain(c.criterion)} (${plain(c.id)}${c.visual ? ', visual' : ''})`) : shown.slices.map((s) => `- ${plain(s.title)} (slice ${s.n}${s.acs.length ? `: ${plain(s.acs.join(', '))}` : ''})`)
  // An amendment says why it changed what the person approved before.
  const since = info.latest.since ?? info.latest.previous
  const why = info.latest.amend && since ? [ `Changed since ${plain(since)}, because ${plain(info.latest.reason)}` ] : []
  const summary = [ `You're approving the ${title(step)} (${version}) for ${issueName(n, state.issue)}:`, ...why, ...(items.length ? items : [ plain(shown.lead) ]), `Posted by @${plain(info.latest.author)}${state.issue.url ? `: ${plain(state.issue.url)}` : '.'}` ].join('\n')
  const how = await confirm(ctx, { flags, argv, bind: `approve:${github.repo}:${n}:${step}:${version}:${info.latest.comment.id}:${info.latest.hash}:${approver}`, summary, question: `Approve this ${title(step)} as @${approver}?`, no: 'Not approved.' })
  if (how.describe) return how.describe
  // Someone may have checkpointed while the person was reading and typing.
  const fresh = (await loadIssue(github, n, config.approvals)).steps[step]
  if (fresh.latest?.comment.id !== info.latest.comment.id) throw new Refusal(`${title(step)} ${fresh.latest?.version ?? '?'} was posted while you were confirming, so ${version} isn't the latest any more. Read it and approve that one.`)

  const now = ctx.now()
  const record = { type: 'approval', repo: github.repo, issue: n, step, version, checkpoint: info.latest.comment.id, artifact: info.latest.artifact, hash: info.latest.hash, approver, at: now.toISOString(), via: how.via, ...(how.session ? { session: how.session } : {}), ...(how.call ? { call: how.call } : {}) }
  await github.comment(n, recordComment(`Approved **${title(step)} ${version}**.`, record), 'user')

  const draft = parseDraft(current.body)
  const states = (await loadIssue(github, n, config.approvals)).steps
  const section = `## ${title(step)} ${version} (approved)\n\n${inert(draft.lead)}\n\n<details><summary>Full ${title(step)} ${version}</summary>\n\n${inert(current.body.trim())}\n\n</details>`
  const row = { date: today(now), text: `Approved ${title(step)} ${version}`, by: `@${approver}`, step: `${title(step)} ${version}` }
  // The approval is recorded either way; a failed Decisions write is reported, not fatal.
  let count = 0
  let warning = null
  try {
    count = await writeDecisions(github, n, [ row ], { body: state.issue.body })
  } catch (error) {
    warning = `The approval is recorded, but the Decisions artifact wasn't updated (${error.message}).`
  }
  await updateBody(github, n, (b) => setSection(withDecisionsLine(setSection(b, step, section), count), 'status', statusLine(states)))
  return { out: `Approved ${title(step)} ${version} on #${n}.`, json: record, ...(warning ? { err: warning } : {}) }
}

// factory-foreman approve slice <k>
// Approves the slice PR's current head for slice merge, for a person who
// can't approve on GitHub because they opened the PR. Same terminal rules as
// a step approval, posted under the approver's login on the slice PR, bound
// to the head commit: a new commit needs a new approval.
async function approveSlice(ctx, which, { flags, argv }) {
  const k = sliceNumber(which, 'approve', 'approve slice')
  requireTerminal(ctx, flags, 'Approving')
  const n = ctx.issue()
  const github = ctx.github()
  const config = ctx.config()
  if (config.approvals.requireSecondApprover) throw new Refusal(`This repo requires a second approver, so slice ${k} is approved in a GitHub review of its PR by someone other than its author.`)
  await github.appReady()
  const slice = await loadSlice(ctx, github, n, k)
  if (!slice || slice.state !== 'open') throw new Refusal(`Slice ${k} isn't open.`)
  const pr = await github.pr(slice.pr)
  if (pr.state !== 'OPEN') throw new Refusal(`#${slice.pr} is ${String(pr.state).toLowerCase()}.`)
  const sha = pr.headRefOid
  const short = (x) => String(x).slice(0, 7)
  const iteration = slice.iterations?.find((it) => it.head === sha)
  if (!iteration) throw new Refusal(`#${slice.pr}'s head ${short(sha)} isn't an iteration: run factory-foreman slice iterate ${k} on it first.`)
  const approver = await github.viewer()
  if (!WRITE.has(await github.permission(approver))) throw new Refusal(`@${approver} needs write access to ${github.repo} to approve.`)
  const checks = await github.checksAt(sha)
  const ci = ciSummary(checks)
  // The issue's and slice's titles (from the approved Design) say what it is before its ids.
  // They only describe it: if they can't be read, the prompt goes without them.
  let state = null
  let sliceTitle = ''
  try {
    state = await loadIssue(github, n, config.approvals)
    const designBody = approvedBody(state.steps.design)
    sliceTitle = designBody ? plain(parseDraft(designBody).slices.find((s) => s.n === k)?.title) : ''
  } catch { /* described without the titles */ }
  const summary = [
    `You're approving slice ${k} of ${issueName(n, state?.issue)}${sliceTitle ? `: ${sliceTitle}` : ''}`,
    `PR #${slice.pr} at commit ${short(sha)}, iteration ${iteration.k ?? slice.iterations.indexOf(iteration) + 1}, ${ci}. Read its diff and evidence first.`,
    `Approving has the App merge it into ${plain(slice.base.branch)} once CI is green.`,
  ].join('\n')
  const how = await confirm(ctx, { flags, argv, bind: `slice-approval:${github.repo}:${n}:${k}:${slice.pr}:${sha}:${slice.base.branch}:${approver}`, summary, question: `Approve slice ${k} as @${approver}?`, no: 'Not approved.' })
  if (how.describe) return how.describe
  // A push while the person was reading moves the head: approve what they saw only.
  if ((await github.pr(slice.pr)).headRefOid !== sha) throw new Refusal(`#${slice.pr} moved while you were confirming, so ${short(sha)} isn't its head any more. Read the new head and approve that.`)
  const record = { type: 'slice-approval', repo: github.repo, issue: n, slice: k, pr: slice.pr, head: sha, approver, at: ctx.now().toISOString(), via: how.via, ...(how.session ? { session: how.session } : {}), ...(how.call ? { call: how.call } : {}) }
  await github.comment(slice.pr, recordComment(`Approved **slice ${k}** at ${short(sha)}.`, record), 'user')
  // Approving is merging, once everything slice merge needs is there.
  let ready
  try {
    ready = await mergeChecks(ctx, github, n, k, { approved: { login: approver, head: sha } })
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    return { out: `Approved slice ${k} (#${slice.pr}) at ${short(sha)}. Not merged yet: ${error.message} Once that's done, run factory-foreman slice merge ${k}; the person's Allow has the App merge it.`, json: { ...record, merged: false } }
  }
  if (ready.sha !== sha) return { out: `Approved slice ${k} (#${slice.pr}) at ${short(sha)}, but its head moved; not merged.`, json: { ...record, merged: false } }
  const merged = await finishMerge(ctx, github, n, k, ready, how.via)
  return { out: `Approved slice ${k} (#${slice.pr}) at ${short(sha)}. ${merged.out}`, json: { ...record, merged: true, restacked: merged.json.restacked } }
}
