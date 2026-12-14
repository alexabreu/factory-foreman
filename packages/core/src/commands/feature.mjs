// factory-foreman feature open
//
// Once every slice of the approved Design is merged into factory-foreman/<n>,
// the App opens the feature PR from it into the repo's default branch, or
// updates the one it opened before (D81). The team's normal review merges it.
// The publish workflow builds and checks it itself (writeFeaturePr): the batch
// names only the issue.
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
import { readSlice } from '../slices/state.mjs'
import { loadIssue } from './common.mjs'
import { pairFrom } from './slice.mjs'

// One line of text: no markup that would end a list item or hide what follows,
// and @mentions as code, so the PR notifies nobody.
const line = (s) => inert(String(s ?? '')).replace(/\s+/g, ' ').trim().replace(/(^|[^\w`])@([\w-]+(?:\/[\w.-]+)?)/g, '$1`@$2`')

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

const short = (sha) => String(sha).slice(0, 7)

// Everything the feature PR is made of, read from the issue's trusted records:
// the approved Shape and Design, the App's slice records and iteration comments,
// and the App's versions of the Decisions artifact. While a Design slice isn't
// merged, only { unfinished } (what's left, in words).
export async function featureContent(github, n, policy = {}) {
  const state = await loadIssue(github, n, policy)
  const { shape, design } = pairFrom(state, n)
  const read = {}
  for (const s of design.slices) {
    const found = await readSlice(github, n, s.n)
    if (found) read[s.n] = found
  }
  const unfinished = design.slices.filter((s) => read[s.n]?.slice.state !== 'merged').map((s) => (read[s.n] ? `slice ${s.n} is open (#${read[s.n].slice.pr})` : `slice ${s.n} isn't open yet`))
  if (unfinished.length) return { unfinished }

  const decisions = []
  const artifact = (await github.artifacts(n)).filter((a) => a.name === DECISIONS).sort((a, b) => a.number - b.number)[0]
  if (artifact) {
    const latest = (await github.history(n, artifact.number)).versions.filter((v) => byBot(v, github.botLogin)).at(-1)
    decisions.push(...tableRows(latest?.body).map(readDecision).filter(Boolean))
  }
  const looks = shape.criteria.filter((c) => c.visual).map((c) => {
    // A later slice that owns it again shows it as it ended up.
    const owner = design.slices.filter((s) => s.acs.includes(c.id)).at(-1)
    const slice = owner && read[owner.n].slice
    const iteration = slice?.iterations?.find((it) => it.head === slice.merged?.sha) ?? slice?.iterations?.at(-1)
    const shots = iterationShots(owner ? read[owner.n].comments : [], { botLogin: github.botLogin, repo: github.repo, s: owner?.n, iteration })
    return { id: c.id, criterion: c.criterion, slice: owner?.n ?? null, k: iteration?.k ?? null, shots: shots.filter((x) => x.ac === c.id) }
  })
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
    slices: design.slices.map((s) => ({ ...s, pr: read[s.n].slice.pr })),
  })
  if (body.length > MAX_BODY) throw new Refusal(`The feature PR's body would be ${body.length} characters, over GitHub's ${MAX_BODY}.`)
  return { unfinished: [], title: `${line(state.issue.title).slice(0, 240)} (#${n})`, body, design, slices: Object.fromEntries(Object.entries(read).map(([ k, v ]) => [ k, v.slice ])) }
}

// The feature PR open from the issue branch, if any: refused when it's merged, into
// another branch, or opened by anyone but the App (whose text it would overwrite).
export async function featureTarget(github, n, base) {
  const branch = issueBranch(n)
  const pr = await github.prForBranch(branch)
  if (pr?.state === 'MERGED') throw new Refusal(`The feature PR, #${pr.number}, is already merged.`)
  if (pr?.state !== 'OPEN') return null
  if (pr.baseRefName !== base) throw new Refusal(`#${pr.number} is ${branch} into ${pr.baseRefName}, not ${base}. Close it, or point it at ${base}, then run factory-foreman feature open again.`)
  const { author } = await github.prMeta(pr.number)
  if (!isBotLogin(author.login, author.type, github.botLogin)) throw new Refusal(`#${pr.number} from ${branch} was opened by @${author.login}, not the factory's App, so it isn't rewritten. Close it and run factory-foreman feature open again.`)
  return pr.number
}

// The feature-pr write, as the publish workflow makes it as the App (D81): every
// slice merged and recorded by the App, the issue branch at the last one's merge,
// and the title and body built here from the records, never taken from the batch.
export async function writeFeaturePr(github, n, policy) {
  const content = await featureContent(github, n, policy)
  if (content.unfinished.length) throw new Refusal(`the feature isn't finished: ${content.unfinished.join(', ')}`)
  const branch = issueBranch(n)
  for (const s of content.design.slices) {
    const pr = await github.pr(content.slices[s.n].pr)
    if (pr?.state !== 'MERGED' || pr.isCrossRepository !== false) throw new Refusal(`slice ${s.n}'s #${content.slices[s.n].pr} isn't merged from this repo`)
  }
  const last = content.slices[content.design.slices.at(-1).n]
  const lastPr = await github.pr(last.pr)
  if (lastPr.baseRefName !== branch) throw new Refusal(`the last slice's #${last.pr} was merged into ${lastPr.baseRefName}, not ${branch}`)
  const merge = (await github.prMeta(last.pr)).mergeCommit
  const head = await github.branchHead(branch)
  if (!merge || head !== merge) throw new Refusal(`${branch} is at ${short(head)}, not at the merge of the last slice (#${last.pr}, ${short(merge)}); the feature PR shows only what the slices merged`)
  const base = await github.defaultBranch()
  const open = await featureTarget(github, n, base)
  if (open) {
    await github.editPr(open, { title: content.title, body: content.body })
    return { pr: open, base, opened: false }
  }
  return { pr: await github.createPr({ head: branch, base, title: content.title, body: content.body, draft: false }), base, opened: true }
}

// Opens or updates the feature PR. With `auto` (after a merge), nothing while a
// slice isn't merged; otherwise that's a refusal. The CLI checks what it can
// first, for a plain refusal; the workflow checks it all again.
export async function openFeature(ctx, github, n, { auto = false } = {}) {
  const content = await featureContent(github, n, ctx.config().approvals)
  if (content.unfinished.length) {
    if (auto) return null
    throw new Refusal(`The feature isn't finished: ${content.unfinished.join(', ')}. The feature PR opens once every slice of the Design is merged.`)
  }
  await featureTarget(github, n, await github.defaultBranch())
  const result = await github.featurePr({ issue: n })
  return {
    out: `${result.opened ? 'Opened' : 'Updated'} the feature PR, #${result.pr}, from ${issueBranch(n)} into ${result.base}. Your repo's review merges it.`,
    json: { ...result, title: content.title, body: content.body },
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
