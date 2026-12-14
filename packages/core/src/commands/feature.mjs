// factory-foreman feature open
//
// Once every slice of the approved Design is merged into factory-foreman/<n>,
// the App opens the feature PR from it into the repo's default branch, or
// updates the one already open (D81). The team's normal review merges it.
//
// Its body is for that review: the problem, the approved Shape and Design, each
// decision with its why and what else was considered, the before and after of
// every visual criterion from the final iteration of the slice that owns it,
// and the slices with their PRs.
import { Refusal } from '../errors.mjs'
import { DECISIONS, tableRows } from '../issue/decisions.mjs'
import { byBot, edited, isBotLogin } from '../issue/records.mjs'
import { inert } from '../issue/sections.mjs'
import { evidenceFolder } from '../media/media.mjs'
import { MAX_BODY } from '../github/publish.mjs'
import { issueBranch } from '../slices/plan.mjs'
import { parseTableRow } from '../steps/structure.mjs'
import { allSlices, approvedPair } from './slice.mjs'

// One line of text: no markup that would end a list item or hide what follows.
const line = (s) => inert(String(s ?? '')).replace(/\s+/g, ' ').trim()

// A Decisions row, with or without D80's Why and Considered cells. Approval rows
// are left out: the body links the approved versions already.
export function readDecision(row) {
  const cells = parseTableRow(row).map((c) => c.replace(/<!-- note:[\w-]*\s*-->/g, '').trim())
  const [ date, text, why, considered, by, step ] = cells.length === 4 ? [ cells[0], cells[1], '', '', cells[2], cells[3] ] : cells.length === 6 ? cells : []
  if (!text || /^Approved (Shape|Design) v\d+(\.\d+)?$/.test(text)) return null
  return { date, text, why, considered, by, step }
}

// The screenshots an iteration's comment shows, by criterion and side. Only the
// App's own unedited comments count, and only images pinned at the iteration's
// evidence commit. Labels start "AC-n before" or "AC-n after" (agent-browser.mjs).
const IMAGE = /!\[([^\]]*)\]\((https:\/\/github\.com\/[^\s()|]+)\)/g
export function iterationShots(comments, { botLogin, repo, s, iteration }) {
  if (!iteration?.evidence) return []
  const pinned = `https://github.com/${repo}/blob/${iteration.evidence}/${evidenceFolder(s, iteration.k)}/`
  const shots = []
  for (const c of comments) {
    if (!isBotLogin(c.login, c.type, botLogin) || edited(c)) continue
    for (const [ , alt, url ] of c.body.matchAll(IMAGE)) {
      const m = alt.match(/^(AC-\d+) (before|after)\b/)
      if (m && url.startsWith(pinned) && !shots.some((x) => x.url === url)) shots.push({ ac: m[1], side: m[2], alt, url })
    }
  }
  return shots
}

// A table cell: a | in the label would end it.
const image = (shot) => (shot ? `![${line(shot.alt).replace(/\|/g, '\\|')}](${shot.url})` : '(none)')

// The PR body, from what openFeature gathered.
export function featureBody({ n, problem, shape, design, decisions, looks, slices }) {
  const out = [ line(problem), '', `Built from the approved [Shape ${shape.version}](${shape.url}) and [Design ${design.version}](${design.url}).`, '', '## Decisions', '' ]
  if (!decisions.length) out.push('None recorded.')
  for (const d of decisions) {
    out.push(`- **${line(d.text)}** (${[ d.step, d.by, d.date ].filter(Boolean).map(line).join(', ')})`)
    if (d.why) out.push(`  - Why: ${line(d.why)}`)
    if (d.considered) out.push(`  - Considered: ${line(d.considered)}`)
  }
  out.push('', '## What it looks like', '')
  if (!looks.length) out.push('No visual criteria.')
  for (const l of looks) {
    out.push(`### ${l.id}: ${line(l.criterion)}`, '')
    const last = (side) => l.shots.filter((x) => x.side === side).at(-1)
    if (!l.shots.length) out.push(`No screenshots: ${l.slice ? `slice ${l.slice}'s final iteration recorded none` : 'no slice owns it'}.`)
    else out.push('| Before | After |', '| --- | --- |', `| ${image(last('before'))} | ${image(last('after'))} |`, '', `From slice ${l.slice}, iteration ${l.k}.`)
    out.push('')
  }
  out.push('## Slices', '', ...slices.map((s) => `${s.n}. ${line(s.title)}${s.acs.length ? ` (${s.acs.join(', ')})` : ''}: #${s.pr}`), '', `Closes #${n}`)
  return `${out.join('\n')}\n`
}

// Opens or updates the feature PR. With `after`, only when that slice is the
// Design's last (a merge calls it so); null otherwise.
export async function openFeature(ctx, github, n, { after = null } = {}) {
  const { state, shape, design } = await approvedPair(ctx, github, n)
  if (after !== null && after !== design.slices.at(-1)?.n) return null
  const slices = await allSlices(ctx, github, n, design)
  const unfinished = design.slices.filter((s) => slices[s.n]?.state !== 'merged').map((s) => (slices[s.n] ? `slice ${s.n} is open (#${slices[s.n].pr})` : `slice ${s.n} isn't open yet`))
  if (unfinished.length) throw new Refusal(`The feature isn't finished: ${unfinished.join(', ')}. The feature PR opens once every slice of the Design is merged.`)
  const existing = await github.prForBranch(issueBranch(n))
  if (existing?.state === 'MERGED') throw new Refusal(`The feature PR, #${existing.number}, is already merged.`)

  const decisions = []
  const artifact = (await github.artifacts(n)).filter((a) => a.name === DECISIONS).sort((a, b) => a.number - b.number)[0]
  if (artifact) {
    const latest = (await github.history(n, artifact.number)).versions.filter((v) => byBot(v, github.botLogin)).at(-1)
    decisions.push(...tableRows(latest?.body).map(readDecision).filter(Boolean))
  }
  const looks = []
  for (const c of shape.criteria.filter((x) => x.visual)) {
    const owner = design.slices.find((s) => s.acs.includes(c.id))
    const slice = owner && slices[owner.n]
    const iteration = slice?.iterations?.find((it) => it.head === slice.merged?.sha) ?? slice?.iterations?.at(-1)
    const shots = iteration?.evidence ? iterationShots(await github.comments(slice.pr), { botLogin: github.botLogin, repo: github.repo, s: owner.n, iteration }) : []
    looks.push({ id: c.id, criterion: c.criterion, slice: owner?.n ?? null, k: iteration?.k ?? null, shots: shots.filter((x) => x.ac === c.id) })
  }
  const link = (step) => {
    const cp = state.steps[step].approvedCheckpoint
    return { version: cp.version, url: cp.comment.url ?? `https://github.com/${github.repo}/issues/${n}/artifacts/${cp.artifact.number}` }
  }
  const body = featureBody({
    n,
    problem: shape.section('Problem').trim().split(/\n\s*\n/)[0] || shape.lead,
    shape: link('shape'),
    design: link('design'),
    decisions,
    looks,
    slices: design.slices.map((s) => ({ ...s, pr: slices[s.n].pr })),
  })
  if (body.length > MAX_BODY) throw new Refusal(`The feature PR's body would be ${body.length} characters, over GitHub's ${MAX_BODY}.`)
  const title = `${line(state.issue.title).slice(0, 240)} (#${n})`
  const result = await github.featurePr({ issue: n, title, body })
  return {
    out: `${result.opened ? 'Opened' : 'Updated'} the feature PR, #${result.pr}, from ${issueBranch(n)} into ${result.base}. Your repo's review merges it.`,
    json: { ...result, title, body },
  }
}

const SUBCOMMANDS = {
  open: async (ctx) => {
    const github = ctx.github()
    await github.appReady()
    return openFeature(ctx, github, ctx.issue())
  },
}
export async function feature(ctx, args) {
  const sub = args.positionals[0]
  if (!SUBCOMMANDS[sub]) throw new Refusal(`factory-foreman feature ${Object.keys(SUBCOMMANDS).join('|')}`)
  return SUBCOMMANDS[sub](ctx, args)
}
