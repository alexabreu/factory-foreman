// Whether a slice PR's head may be merged, from GitHub alone: who approved that
// head, and whether CI is green there. One home for the rule: the CLI checks it
// before asking the App to merge, and the publish workflow checks the approval
// again as the App before merging (D68), so a batch can't merge a head nobody
// approved. The workflow skips CI: the App can't read checks or commit statuses.
import { Refusal } from '../errors.mjs'
import { sliceApprovers } from '../issue/records.mjs'

const WRITE = new Set([ 'admin', 'maintain', 'write' ])
// Skipped and neutral checks don't block a merge, but they aren't CI that ran: one check must succeed.
export const GREEN = new Set([ 'success', 'neutral', 'skipped' ])
export const ciRan = (checks) => checks.some((c) => c.state === 'success')
const short = (sha) => String(sha).slice(0, 7)

// `approved` is an approval this command just posted, which a read may not show yet.
// `where` ends each refusal (for a PR merged on GitHub already).
export async function sliceMergeGate(github, { issue, slice, pr, head, second, approved = null, where = '', ci = true }) {
  const reviews = await github.prReviews(pr)
  const latest = new Map()
  for (const r of reviews) if (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED' || r.state === 'DISMISSED') latest.set(r.login, r)
  const blocking = [ ...latest.values() ].filter((r) => r.state === 'CHANGES_REQUESTED')
  if (blocking.length) throw new Refusal(`@${blocking.map((r) => r.login).join(', @')} requested changes on #${pr}${where}.`)
  const approvers = []
  for (const r of latest.values()) if (r.state === 'APPROVED' && r.commit === head && r.type !== 'Bot' && WRITE.has(await github.permission(r.login))) approvers.push(r.login)
  // GitHub won't let a PR's author approve it, so a person may approve the head
  // with factory-foreman approve slice instead, unless a second approver is required.
  if (!second && approved?.head === head && !approvers.includes(approved.login)) approvers.push(approved.login)
  if (!second) for (const login of await sliceApprovers(await github.comments(pr), { permission: (l) => github.permission(l), repo: github.repo, issue, slice, pr, head })) if (!approvers.includes(login)) approvers.push(login)
  if (!approvers.length) throw new Refusal(`#${pr} isn't approved at its head ${short(head)} by someone with write access${second ? ' in a GitHub review (this repo requires a second approver)' : `: approve it on GitHub, or, if you opened it, run factory-foreman approve slice ${slice}`}. An approval of an earlier commit doesn't count${where}.`)
  if (!ci) return { approvers, checks: null }
  const checks = await github.checksAt(head)
  const red = checks.filter((c) => !GREEN.has(c.state))
  if (!checks.length) throw new Refusal(`No CI has reported on ${short(head)} yet; merge once it's green${where}.`)
  if (red.length) throw new Refusal(`CI isn't green at ${short(head)}: ${red.map((c) => `${c.name} (${c.state})`).join(', ')}${where}.`)
  if (!ciRan(checks)) throw new Refusal(`No CI check succeeded at ${short(head)}: ${checks.map((c) => `${c.name} (${c.state})`).join(', ')}. Merge once one has run and passed${where}.`)
  return { approvers, checks }
}
