// factory-foreman slice open|tests|review|iterate|merge|list
//
// A slice is one numbered piece of the approved Design, built on its own branch
// (factory-foreman/<issue>-slice-<n>) and draft pull request, stacked on the
// slice below it. Its AC tests are written first, from the approved Shape and
// Design only, checked to fail at base and frozen; every iteration then has to
// pass the AC gate, the light checks, a settled code review and its show
// scripts before it's pushed.
//
// The rules a slice is held to (tests, checks, budgets, shared files,
// reviewers) are read from the config at the slice's base, never from the
// slice itself, and a slice may not change the config.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildMedia, evidenceFolder, localMedia, publishMedia } from '../media/media.mjs'
import { CONFIG_FILE, loadConfig } from '../config/load.mjs'
import { evidenceSection, loadProviders } from '../evidence/providers.mjs'
import { Refusal } from '../errors.mjs'
import { isApproved } from '../issue/records.mjs'
import { inert, setSection, updateBody } from '../issue/sections.mjs'
import { SLICE_REVIEW_OUTPUT, checkSettlements, namedFindings } from '../review/briefs.mjs'
import { runChecks } from '../slices/checks.mjs'
import { acGate } from '../slices/gate.mjs'
import { GREEN, ciRan, sliceMergeGate } from '../slices/merge-gate.mjs'
import { acsIn, issueBranch, iterationTag, sliceBranch, slicePlan } from '../slices/plan.mjs'
import { draftShowScripts, frozenShowScripts, isLegacy, showDir, showFolder } from '../slices/frozen-show.mjs'
import { SET_PREVIEW, checkShowScript, replayShowScripts } from '../slices/show.mjs'
import { loadSlice, postSliceRecord, writeSlice } from '../slices/state.mjs'
import { inCodexSandbox } from '../state/local.mjs'
import { confirm, confirmPath, requireTerminal } from '../approval/ask.mjs'
import { parseDraft, withoutChanges } from '../steps/structure.mjs'
import { matchesAny } from '../util/glob.mjs'
import { changedFiles, currentBranch, git, gitTest, head, lineCounts, requireWritableGit, topLevel } from '../util/git.mjs'
import { approvedBody, loadIssue } from './common.mjs'
import { openFeature } from './feature.mjs'

const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const short = (sha) => String(sha).slice(0, 7)

export function sliceNumber(raw, sub, usage = `slice ${sub}`) {
  if (!/^[1-9]\d*$/.test(String(raw ?? ''))) throw new Refusal(`Name the slice: factory-foreman ${usage} <n>.`)
  return Number(raw)
}

function requireTestConfig(config) {
  const ac = config.tests?.ac ?? {}
  const missing = [ !ac.files?.length && 'tests.ac.files', !ac.run?.length && 'tests.ac.run' ].filter(Boolean)
  if (missing.length) {
    throw new Refusal(`Slices need to know where the AC tests are and how to run them: set ${missing.join(', ')} in ${CONFIG_FILE}, for example:\n  "tests": { "ac": { "files": ["e2e/**/*.e2e.ts"], "run": ["npx", "playwright", "test"] } }\nThe runner gets the AC test files as arguments and must write JUnit XML where evidence.reports finds it.`)
  }
}

// The config as it is at a commit: what a slice is held to is its base's.
async function configAt(ctx, sha) {
  const file = await ctx.exec([ 'git', 'show', `${sha}:${CONFIG_FILE}` ], { timeout: 60_000 })
  if (file.code !== 0) {
    // A config only in the working tree would let a slice set its own rules.
    if (existsSync(join(await topLevel(ctx), CONFIG_FILE))) throw new Refusal(`${CONFIG_FILE} isn't committed at the slice's base (${short(sha)}); slices are held to the committed one. Commit it on the base branch first.`)
    return ctx.config()
  }
  const dir = mkdtempSync(join(tmpdir(), 'ffc-'))
  try {
    writeFileSync(join(dir, CONFIG_FILE), file.stdout)
    return loadConfig(await topLevel(ctx), { file: join(dir, CONFIG_FILE) })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// The approved Shape and Design a slice pins, checked to belong together. A
// minor amendment keeps its version's approval, so pins use the approved vN.
async function approvedPair(ctx, github, n) {
  return pairFrom(await loadIssue(github, n, ctx.config().approvals), n)
}

// The same, from an issue already loaded.
export function pairFrom(state, n) {
  const shapeBody = approvedBody(state.steps.shape)
  const designBody = approvedBody(state.steps.design)
  if (!shapeBody || !designBody) throw new Refusal(`Slices need an approved Shape and Design on #${n}${shapeBody ? '' : ' (Shape isn\'t approved)'}${designBody ? '' : ' (Design isn\'t approved)'}.`)
  const shapeVersion = state.steps.shape.approved.version
  const designVersion = state.steps.design.approved.version
  const designCp = state.steps.design.approvedCheckpoint
  const warnings = []
  if (designCp.shapeVersion && designCp.shapeVersion.replace(/\.\d+$/, '') !== shapeVersion) throw new Refusal(`Design ${designVersion} was written against Shape ${designCp.shapeVersion}, but the approved Shape is ${shapeVersion}. Amend the Design against Shape ${shapeVersion} and approve it first.`)
  if (!designCp.shapeVersion) warnings.push(`Design ${designVersion} doesn't record which Shape it was written against; pinning it with Shape ${shapeVersion}.`)
  const waiting = state.steps.shape.latest && !isApproved(state.steps.shape) ? state.steps.shape.latest.version : null
  if (waiting) warnings.push(`Shape ${waiting} awaits approval. These slices pin Shape ${shapeVersion}; if ${waiting} is approved they go stale until the Design is amended.`)
  return {
    state,
    shapeBody,
    designBody,
    shape: parseDraft(shapeBody),
    design: parseDraft(designBody),
    pinned: { shape: { version: shapeVersion, hash: state.steps.shape.approvedCheckpoint.hash }, design: { version: designVersion, hash: designCp.hash } },
    warnings,
  }
}

const isStale = (slice, pinned) => slice.pinned.shape.version !== pinned.shape.version || slice.pinned.design.version !== pinned.design.version

// Every slice of the Design, from its PR record.
async function allSlices(ctx, github, n, design) {
  const out = {}
  for (const s of design.slices) {
    const found = await loadSlice(ctx, github, n, s.n)
    if (found) out[s.n] = found
  }
  return out
}

// The issue body's Slices checklist, from the approved Design and the slices' records.
async function updateChecklist(ctx, github, n) {
  const state = await loadIssue(github, n, ctx.config().approvals)
  const body = approvedBody(state.steps.design)
  if (!body) return
  const design = parseDraft(body)
  const slices = await allSlices(ctx, github, n, design)
  const lines = design.slices.map((s) => {
    const st = slices[s.n]
    return `- [${st?.state === 'merged' ? 'x' : ' '}] ${s.n}. ${s.title}${s.acs.length ? ` (${s.acs.join(', ')})` : ''}${st?.pr ? ` — #${st.pr}${st.state === 'open' && st.iterations?.length ? `, iteration ${st.iterations.length}` : ''}` : ''}`
  })
  await updateBody(github, n, (b) => setSection(b, 'slices', `### Slices\n${lines.join('\n')}`))
}

async function remoteSha(ctx, branch) {
  const out = await git(ctx, [ 'ls-remote', 'origin', `refs/heads/${branch}` ], `Reading ${branch} on origin`)
  return out.split(/\s/)[0] || null
}

// ── open ────────────────────────────────────────────────────────────────────
async function open(ctx, { positionals }) {
  const n = ctx.issue()
  const s = sliceNumber(positionals[1], 'open')
  const github = ctx.github()
  await requireWritableGit(ctx, 'slice open')
  await github.appReady()
  const { shape, design, pinned, warnings } = await approvedPair(ctx, github, n)
  const config = ctx.config()
  const plan = slicePlan({ shape, design }, s)
  const slices = await allSlices(ctx, github, n, design)
  if (slices[s]?.state === 'open') throw new Refusal(`Slice ${s} is already open: #${slices[s].pr} on ${slices[s].branch}.`)
  if (slices[s]?.state === 'merged') throw new Refusal(`Slice ${s} is already merged (#${slices[s].pr}).`)
  const opened = Object.values(slices).filter((x) => x.state === 'open')
  if (opened.length >= config.stackDepth) throw new Refusal(`${opened.length} slices are open (${opened.map((x) => x.n).join(', ')}); the stack depth is ${config.stackDepth}. Merge one first.`)
  const unopened = design.slices.filter((x) => x.n < s && !slices[x.n]).map((x) => x.n)
  if (unopened.length) throw new Refusal(`Open slice ${unopened[0]} first: slices stack in order.`)
  const branch = sliceBranch(n, s)

  // The base: the open slice below, or the issue branch once everything below is merged.
  const prev = s > 1 ? slices[s - 1] : null
  const baseBranch = prev?.state === 'open' ? prev.branch : issueBranch(n)
  let baseSha = await remoteSha(ctx, baseBranch)
  const unpushed = !baseSha
  if (unpushed) {
    if (baseBranch !== issueBranch(n) || !(await gitTest(ctx, [ 'rev-parse', '--verify', '--quiet', `refs/heads/${baseBranch}` ]))) throw new Refusal(`${baseBranch} isn't on origin. Push it first.`)
    baseSha = await git(ctx, [ 'rev-parse', `refs/heads/${baseBranch}` ], `Reading ${baseBranch}`)
  } else {
    await git(ctx, [ 'fetch', '--quiet', 'origin', `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}` ], `Fetching ${baseBranch}`)
  }
  // The slice is held to the config at its base: check it before anything is
  // pushed or opened, so a missing setting doesn't strand a branch or a PR.
  requireTestConfig(await configAt(ctx, baseSha))
  if (unpushed) {
    await git(ctx, [ 'push', '--quiet', 'origin', `refs/heads/${baseBranch}:refs/heads/${baseBranch}` ], `Pushing ${baseBranch}`)
    baseSha = await remoteSha(ctx, baseBranch)
    await git(ctx, [ 'fetch', '--quiet', 'origin', `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}` ], `Fetching ${baseBranch}`)
  }

  // GitHub won't open a pull request with no commits, so the slice starts with an
  // empty one; its tree is the base's. A run that stopped partway is picked up:
  // an existing start commit on the base, and a PR already opened for the branch.
  let start = await remoteSha(ctx, branch)
  if (start) {
    await git(ctx, [ 'fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}` ], `Fetching ${branch}`)
    const parent = await git(ctx, [ 'rev-parse', `${start}^` ], `Reading ${branch}`)
    const sameTree = (await git(ctx, [ 'rev-parse', `${start}^{tree}` ], `Reading ${branch}`)) === (await git(ctx, [ 'rev-parse', `${baseSha}^{tree}` ], `Reading ${baseBranch}`))
    if (parent !== baseSha || !sameTree) throw new Refusal(`${branch} is already on origin with other work; it isn't a slice start on ${baseBranch} at ${short(baseSha)}. Delete or rename it first.`)
  } else {
    start = await git(ctx, [ 'commit-tree', `${baseSha}^{tree}`, '-p', baseSha, '-m', `Open slice ${s}: ${plan.title} (#${n})` ], 'Starting the slice')
    await git(ctx, [ 'push', '--quiet', 'origin', `${start}:refs/heads/${branch}` ], `Pushing ${branch}`)
  }
  const local = await gitTest(ctx, [ 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}` ])
  if (!local) await git(ctx, [ 'branch', branch, start ], `Creating ${branch}`)

  const owner = await github.viewer()
  const existing = await github.prForBranch(branch)
  if (existing?.state === 'MERGED') throw new Refusal(`${branch} was already merged (#${existing.number}).`)
  const body = [
    `Slice ${s} of #${n}: **${plan.title}**.`,
    '',
    `Owns ${plan.acs.join(', ')}${plan.visual.length ? ` (visual: ${plan.visual.join(', ')})` : ''}${plan.files.length ? ` and ${plan.files.map((f) => `\`${f}\``).join(', ')}` : ''}.`,
    `Pinned to Shape ${pinned.shape.version} and Design ${pinned.design.version}.`,
    '',
    `Next: \`factory-foreman slice tests ${s}\` writes and freezes its AC tests.`,
  ].join('\n')
  const pr = (existing?.state === 'OPEN' ? existing.number : null) ?? await github.createPr({ head: branch, base: baseBranch, title: `Slice ${s}: ${plan.title} (#${n})`, body, draft: true })
  await github.addAssignee(pr, owner)
  const slice = writeSlice(ctx.stateDir(), { n: s, branch, base: { branch: baseBranch, sha: baseSha }, start, pr, pinned, tests: null, iterations: [], owner, state: 'open' })
  await postSliceRecord(github, { issue: n, slice, text: `**Slice ${s} opened** by @${owner}, pinned to Shape ${pinned.shape.version} and Design ${pinned.design.version}.` })
  await updateChecklist(ctx, github, n)
  return {
    out: [ ...warnings.map((w) => `Note: ${w}`), `Opened slice ${s} (${plan.title}): #${pr}, branch ${branch} from ${baseBranch} at ${short(baseSha)}.`, `Switch to it (git fetch origin ${branch} && git switch ${branch}), then: factory-foreman slice tests ${s}` ].join('\n'),
    json: slice,
  }
}

// ── tests ───────────────────────────────────────────────────────────────────
function testsBrief({ n, s, plan, shapeBody, designBody, pinned, config, dir }) {
  return [
    `You are the test-verification-engineer. Write the acceptance tests for slice ${s} of issue #${n}, before any of its code exists. Read only the approved Shape (${pinned.shape.version}) and Design (${pinned.design.version}) below; don't read or assume the implementation.`,
    '',
    `Slice ${s}: ${plan.title}. It owns ${plan.acs.join(', ')}${plan.visual.length ? `; visual: ${plan.visual.join(', ')}` : ''}.`,
    `Contracts it builds (test against these names only): ${JSON.stringify(plan.contracts)}`,
    '',
    'Rules:',
    `- At least one test per AC, with the AC id in the test's title, e.g. test('${plan.acs[0]}: …'). Test files match ${config.tests.ac.files.join(', ')}.`,
    '- Find elements only by the contracts\' test ids; import only the files the contracts name.',
    '- Each AC test must fail before the slice is built for a reason the slice fixes (in a file the base already has, only the tests you add; its earlier tests must still pass): an assertion, an import of a file the slice adds, or waiting for a test id its contract adds. A test that passes now, or fails any other way, is refused when you freeze.',
    plan.visual.length ? `- One show script per visual AC (${plan.visual.join(', ')}), a JSON file in ${dir} (not committed: show scripts never go on a branch; that folder is ignored, and slice tests --save freezes them off the branch, by the App): { "ac": "AC-n", "says": "what a reviewer sees", "url": "/", "steps": [ { "fill": "<test id>", "text": "…" }, { "click": "<test id>" }, { "check": "<test id>" }, { "select": "<test id>", "value": "…" }, { "wait": "<test id>" } ] }. Where a contract's test id is a control's accessible name, a fill, click or check step takes { "role": "button", "name": "<that name>" }; a wait also takes milliseconds, e.g. { "wait": 15000 }, for an app that loads before its controls exist. The url is the page the app shows on its own (a Storybook story: its iframe.html?id=… page).` : '- This slice has no visual AC, so no show scripts.',
    `- Commit only the test files, as one commit on the slice branch, then run: factory-foreman slice tests ${s} --save${plan.visual.length ? '. That freezes the show scripts too: editing them afterwards changes nothing, and only slice tests --replace swaps them' : ''}`,
    '',
    `<shape version="${pinned.shape.version}">`, withoutChanges(shapeBody).trim(), '</shape>',
    '',
    `<design version="${pinned.design.version}">`, withoutChanges(designBody).trim(), '</design>',
  ].join('\n')
}

async function tests(ctx, { positionals, flags, argv = [] }) {
  const n = ctx.issue()
  const s = sliceNumber(positionals[1], 'tests')
  const github = ctx.github()
  const slice = await loadSlice(ctx, github, n, s)
  if (slice?.state !== 'open') throw new Refusal(`Slice ${s} isn't open. Open it first: factory-foreman slice open ${s}.`)
  const { shape, design, shapeBody, designBody, pinned } = await approvedPair(ctx, github, n)
  if (isStale(slice, pinned)) throw new Refusal(`Slice ${s} is pinned to Shape ${slice.pinned.shape.version} and Design ${slice.pinned.design.version}, but the approved ones are ${pinned.shape.version} and ${pinned.design.version}. It's stale: its tests would be written against the wrong versions.`)
  const config = await configAt(ctx, slice.base.sha)
  const plan = slicePlan({ shape, design }, s)
  requireTestConfig(config)
  if (!flags.save) {
    if (slice.tests) throw new Refusal(`Slice ${s}'s AC tests are frozen (${short(slice.tests.commit)}).`)
    const brief = testsBrief({ n, s, plan, shapeBody, designBody, pinned, config, dir: showDir(ctx, s) })
    return { out: `=== test-verification-engineer (run as a subagent: the test-verification-engineer agent) ===\n${brief}`, json: { slice: s, brief } }
  }

  // A frozen test that's wrong can be replaced until the build is pushed. The
  // replacement goes through the same base check, and a person confirms it: an
  // agent could build locally and write tests to fit, so it's never its call.
  const replacing = slice.tests && flags.replace
  if (slice.tests && !replacing) {
    // Frozen, but the show scripts' media never reached GitHub (a run stopped in between): publish it from here.
    if (slice.tests.showMedia && !(await github.mediaStored(n, slice.tests.showMedia))) {
      await publishMedia(ctx, github, n, slice.tests.showMedia)
      return { out: `Published slice ${s}'s frozen show scripts (${short(slice.tests.showMedia)}).`, json: slice.tests }
    }
    throw new Refusal(`Slice ${s}'s AC tests are already frozen (${short(slice.tests.commit)}). Before the build starts, slice tests --replace ${s} --save replaces them.`)
  }
  if (!slice.tests && flags.replace) throw new Refusal(`Slice ${s}'s AC tests aren't frozen yet: slice tests ${s} --save freezes them.`)
  if (replacing) {
    if (slice.iterations?.length) throw new Refusal(`Slice ${s} has ${slice.iterations.length} iteration(s), so its AC tests stay as frozen at ${short(slice.tests.commit)}.`)
    requireTerminal(ctx, flags, 'Replacing frozen AC tests')
    const pushed = await remoteSha(ctx, slice.branch)
    if (pushed !== slice.tests.commit) throw new Refusal(`${slice.branch} on origin is at ${short(pushed || 'nothing')}, not the frozen tests ${short(slice.tests.commit)}: the build has started, so the AC tests stay as they are.`)
  }
  await requireWritableGit(ctx, 'slice tests --save')
  if ((await currentBranch(ctx)) !== slice.branch) throw new Refusal(`Switch to ${slice.branch} first.`)
  const tip = await head(ctx)
  const commits = (await git(ctx, [ 'rev-list', `${slice.start}..${tip}` ], 'Listing the slice\'s commits')).split('\n').filter(Boolean)
  // Show scripts wait in the ignored state folder, never on the branch (D82).
  const drafts = draftShowScripts(ctx, s)
  const showHashes = Object.fromEntries(drafts.files.map((f) => [ f.key, f.hash ]))
  // A slice frozen before D82 with committed show scripts always counts as changed: they move off the branch.
  const sameShow = replacing && !(isLegacy(slice.tests) && Object.keys(slice.tests.show ?? {}).length) && JSON.stringify(showHashes) === JSON.stringify(slice.tests.show ?? {})
  if (replacing && tip === slice.tests.commit && sameShow) throw new Refusal(`${slice.branch} is still at the frozen tests ${short(tip)} and the show scripts in ${drafts.dir} are as frozen: amend the tests commit or change the show scripts, then replace.`)
  if (commits.length !== 1) throw new Refusal(`The AC tests must be the slice's first commit, alone: ${slice.branch} has ${commits.length} commit(s) since it was opened. ${commits.length ? 'Squash the tests into one commit with nothing else in it.' : 'Commit the tests first.'}`)
  const files = await changedFiles(ctx, slice.start, tip)
  const acGlobs = config.tests.ac.files
  const showGlobs = config.tests.show?.files ?? []
  const problems = [ ...drafts.problems ]
  for (const f of files) {
    // A repo from before D82 that still commits its show scripts is told where they go now.
    if (matchesAny(f, showGlobs) && !matchesAny(f, acGlobs)) problems.push(`${f} is a show script, and show scripts no longer go on a branch: move it to ${drafts.dir}/ and amend the tests commit without it; slice tests --save freezes it from there.`)
    else if (!matchesAny(f, acGlobs)) problems.push(`${f} isn't an AC test (${acGlobs.join(', ')}); the tests commit holds only those.`)
  }
  const deleted = await changedFiles(ctx, slice.start, tip, 'D')
  for (const f of deleted) problems.push(`${f} is deleted; the tests commit only adds or changes tests.`)
  const testFiles = files.filter((f) => matchesAny(f, acGlobs) && !deleted.includes(f))
  const contents = Object.fromEntries(await Promise.all(testFiles.map(async (f) => [ f, await git(ctx, [ 'show', `${tip}:${f}` ], `Reading ${f}`) ])))
  if (!testFiles.length) problems.push('The commit has no AC test files.')
  const covered = new Set(testFiles.flatMap((f) => [ ...acsIn(contents[f], f) ]))
  for (const ac of plan.acs) if (!covered.has(ac)) problems.push(`${ac} has no test: put "${ac}" in a test's title (or the file's name).`)
  const shown = new Set()
  const parsed = new Map()
  for (const f of drafts.files) {
    let script
    try { script = JSON.parse(String(f.bytes)) } catch (error) { problems.push(`${f.path} isn't JSON: ${error.message}`); continue }
    const bad = checkShowScript(script)
    if (bad.length) problems.push(`${f.path}: ${bad.join('; ')}.`)
    else if (!plan.acs.includes(script.ac)) problems.push(`${f.path} shows ${script.ac}, which slice ${s} doesn't own.`)
    else { shown.add(script.ac); parsed.set(f.key, script) }
  }
  for (const ac of plan.visual) if (!shown.has(ac)) problems.push(`${ac} is visual and has no show script in ${drafts.dir}.`)
  if (problems.length) throw new Refusal(`Slice ${s}'s AC tests can't be frozen yet:\n  - ${problems.join('\n  - ')}`, { problems })
  // The show scripts as a media commit made here (D66), so the record pins it and
  // the App keeps it by a hidden ref; exactly the bytes checked above. The same
  // files make the same commit, so the person's approval binds to their content.
  const media = drafts.files.length ? await buildMedia(ctx, { n, folder: showFolder(s), files: drafts.files.map((f) => ({ name: f.name, path: f.path })) }) : null
  const moved = drafts.files.filter((f) => !localMedia(ctx, media.commit, f.key)?.equals(f.bytes))
  if (moved.length) throw new Refusal(`${moved.map((f) => f.path).join(', ')} changed while slice tests was reading it; save again.`)

  // A person confirms before anything runs: the chat hook asks from outside the
  // agent's sandbox, so it never runs the agent's tests. The base check follows.
  let how = null
  if (replacing) {
    how = await confirm(ctx, { flags, argv, bind: `replace-tests:${github.repo}:${n}:${s}:${slice.tests.commit}:${tip}:${media?.commit ?? 'none'}`, summary: `Slice ${s} of #${n}: replace its frozen AC tests ${short(slice.tests.commit)} with ${short(tip)} (${testFiles.join(', ')}). Nothing is built on origin yet. Read the new tests first; after your yes they go through the base check, and nothing is replaced unless each fails at base for the right reason.\n${showChanges(slice.tests, drafts.files, parsed, media)}`, question: `Replace slice ${s}'s AC tests with ${short(tip)}?`, no: 'Not replaced.' })
    if (how.describe) return how.describe
  }

  // Before freezing: each test must fail at base for a reason the slice fixes.
  const owned = await ownedNew(ctx, plan, slice.base.sha)
  const gate = await (ctx.acGate ?? acGate)(ctx, { base: slice.base.sha, tests: testFiles, testsCommit: tip, owned, testIds: plan.testIds, acs: plan.acs, config, baseOnly: true })
  if (!gate.ok) throw new Refusal(`Slice ${s}'s AC tests don't fail at base for the right reasons, so they can't be frozen:\n  - ${gate.problems.join('\n  - ')}\nFix the tests (a new tests commit replacing this one) and save again.`, { gate })

  // The media first, so the branch never names show scripts GitHub doesn't have.
  if (media) { await publishMedia(ctx, github, n, media.commit); await github.flush() }
  await git(ctx, [ 'push', '--quiet', ...(replacing ? [ `--force-with-lease=refs/heads/${slice.branch}:${slice.tests.commit}` ] : []), 'origin', `${tip}:refs/heads/${slice.branch}` ], `Pushing ${slice.branch}`)
  const frozen = { commit: tip, ...(replacing ? { replaced: [ ...(slice.tests.replaced ?? []), { commit: slice.tests.commit, via: how.via } ] } : {}), files: Object.fromEntries(testFiles.map((f) => [ f, sha256(contents[f]) ])), show: showHashes, ...(media ? { showMedia: media.commit } : {}) }
  const updated = writeSlice(ctx.stateDir(), { ...slice, tests: frozen })
  await postSliceRecord(github, { issue: n, slice: updated, text: `**AC tests ${replacing ? `replaced** for slice ${s} (were ${short(slice.tests.commit)}), frozen` : 'frozen** for slice ' + s} at ${short(tip)}: ${testFiles.length} test file(s) covering ${plan.acs.join(', ')}${media ? `, ${drafts.files.length} show script(s) kept off the branch at ${short(media.commit)}` : ''}. Each fails at base ${short(slice.base.sha)} for the right reason (${[ ...new Set(gate.base.map((b) => b.kind)) ].join(', ')}).` })
  return { out: `${replacing ? `Replaced slice ${s}'s AC tests (were ${short(slice.tests.commit)}); froze them` : `Froze slice ${s}'s AC tests`} at ${short(tip)}: ${[ ...testFiles, ...drafts.files.map((f) => f.key) ].join(', ')}. Build the slice, then: factory-foreman slice review ${s}, then slice iterate ${s}.`, json: frozen }
}

// What the person approving a replacement reads about the show scripts: each
// one's AC, what it says a reviewer sees and its hash, against what was frozen.
function showChanges(frozen, files, parsed, media) {
  const before = isLegacy(frozen) ? Object.fromEntries(Object.keys(frozen.show ?? {}).map((k) => [ k, null ])) : frozen.show ?? {}
  const lines = files.map((f) => {
    const script = parsed.get(f.key)
    const was = !(f.key in before) ? 'new' : before[f.key] === f.hash ? 'unchanged' : 'changed'
    return `  - ${f.name} (${was}): ${script.ac}, says ${JSON.stringify(String(script.says ?? ''))}, sha256 ${f.hash.slice(0, 12)}`
  })
  const gone = Object.keys(before).filter((k) => !files.some((f) => f.key === k)).map((k) => `  - ${k.split('/').pop()} (removed${isLegacy(frozen) ? ', was on the branch' : ''})`)
  if (!lines.length && !gone.length) return 'Show scripts: none.'
  return [ `Show scripts${media ? ` (media ${short(media.commit)})` : ''}:`, ...lines, ...gone ].join('\n')
}

// The slice's own files that base doesn't have yet: the ones a test may import before they exist.
async function ownedNew(ctx, plan, base) {
  const out = []
  for (const f of plan.files) if (!(await gitTest(ctx, [ 'cat-file', '-e', `${base}:${f}` ]))) out.push(f)
  return out
}

// ── review ──────────────────────────────────────────────────────────────────
const reviewPath = (dir, s, sha) => join(dir, 'reviews', `slice-${s}-${sha}.json`)

async function review(ctx, { positionals, flags }) {
  const saving = positionals[1] === 'save'
  const s = sliceNumber(positionals[saving ? 2 : 1], saving ? 'review save' : 'review')
  const n = ctx.issue()
  const github = ctx.github()
  const slice = await loadSlice(ctx, github, n, s)
  if (!slice?.tests) throw new Refusal(`Freeze slice ${s}'s AC tests first: factory-foreman slice tests ${s}.`)
  const config = await configAt(ctx, slice.base.sha)
  const reviewers = (config.reviewers.slice ?? []).map((r) => r.split('?')[0])
  const tip = await head(ctx)
  if (saving) {
    if (typeof flags.findings !== 'string') throw new Refusal(`Name the settled findings: factory-foreman slice review save ${s} --findings <file>.`)
    let findings
    try { findings = namedFindings(JSON.parse(readFileSync(flags.findings, 'utf8')), reviewers) } catch (error) { throw new Refusal(`Can't read ${flags.findings} as JSON: ${error.message}`) }
    const problems = checkSettlements(findings, reviewers, { bare: true })
    if (problems.length) throw new Refusal(`The review can't be saved yet:\n  - ${problems.join('\n  - ')}`, { problems })
    mkdirSync(join(ctx.stateDir(), 'reviews'), { recursive: true })
    writeFileSync(reviewPath(ctx.stateDir(), s, tip), `${JSON.stringify({ slice: s, head: tip, savedAt: ctx.now().toISOString(), reviewers: Object.fromEntries(reviewers.map((r) => [ r, findings.reviewers[r] ])) }, null, 2)}\n`)
    return { out: `Saved the review of slice ${s} at ${short(tip)}. A new commit needs a new review.`, json: { slice: s, head: tip } }
  }
  const diff = await git(ctx, [ 'diff', `${slice.tests.commit}..${tip}` ], 'Reading the slice\'s diff')
  const briefs = reviewers.map((reviewer) => ({ reviewer, brief: [
    `You are the ${reviewer} reviewer. Follow your agent instructions (the ${reviewer} agent), and load the repo's standards skill for your role if it has one.`,
    `Review slice ${s} of issue #${n} at ${short(tip)}: the change since its frozen AC tests. The tests aren't yours to change, but say if one doesn't really test its criterion.`,
    '', '<diff>', diff, '</diff>', '',
    SLICE_REVIEW_OUTPUT,
  ].join('\n') }))
  return { out: [ `Review of slice ${s} at ${short(tip)}.`, ...briefs.flatMap((b) => [ '', `=== ${b.reviewer} (run as a subagent: the ${b.reviewer} agent) ===`, b.brief ]), '', `Settle every finding, then: factory-foreman slice review save ${s} --findings <file>` ].join('\n'), json: { slice: s, head: tip, briefs } }
}

// ── iterate ─────────────────────────────────────────────────────────────────
async function iterate(ctx, { positionals }) {
  const n = ctx.issue()
  const branchNow = await currentBranch(ctx)
  const s = positionals[1] ? sliceNumber(positionals[1], 'iterate') : Number(branchNow.match(/-slice-(\d+)$/)?.[1])
  if (!s) throw new Refusal('Which slice? factory-foreman slice iterate <n>, or run it on the slice\'s branch.')
  const github = ctx.github()
  if (inCodexSandbox(ctx.env)) throw new Refusal(`slice iterate runs the AC tests in a browser and pushes, which Codex's sandbox can't do. Ask the person to run it in their own terminal: cd ${JSON.stringify(ctx.cwd)} && factory-foreman slice iterate ${s} --issue ${n}`)
  await requireWritableGit(ctx, 'slice iterate')
  await github.appReady()
  const slice = await loadSlice(ctx, github, n, s)
  if (slice?.state !== 'open') throw new Refusal(`Slice ${s} isn't open.`)
  if (!slice.tests) throw new Refusal(`Slice ${s}'s AC tests aren't frozen yet: factory-foreman slice tests ${s}.`)
  if (branchNow !== slice.branch) throw new Refusal(`Switch to ${slice.branch} first.`)
  const tip = await head(ctx)
  // The same commit again: make sure its tag is there, and stop.
  const last = slice.iterations?.at(-1)
  if (last?.head === tip) {
    await github.ensureTag(last.tag, tip)
    return { out: `${short(tip)} is already iteration ${last.k} of slice ${s} (${last.tag}). Commit the next change first.`, json: { iteration: last } }
  }
  const dirty = (await git(ctx, [ 'status', '--porcelain' ], 'Reading the working tree')).split('\n').filter(Boolean)
  if (dirty.length) throw new Refusal(`Commit or stash your changes first; an iteration is what's committed:\n  ${dirty.slice(0, 10).join('\n  ')}`)
  const hidden = (await git(ctx, [ 'ls-files', '-v' ], 'Reading the index')).split('\n').filter((l) => /^[a-zS] /.test(l))
  if (hidden.length) throw new Refusal(`Some files are marked assume-unchanged or skip-worktree, so the working tree may not be what's committed: ${hidden.slice(0, 5).map((l) => l.slice(2)).join(', ')}. Clear the marks first.`)
  const config = await configAt(ctx, slice.base.sha)
  const { shape, design, pinned, warnings } = await approvedPair(ctx, github, n)
  if (isStale(slice, pinned)) warnings.push(`Slice ${s} is pinned to Shape ${slice.pinned.shape.version} and Design ${slice.pinned.design.version}; the approved ones are now ${pinned.shape.version} and ${pinned.design.version}.`)
  const plan = slicePlan({ shape, design }, s)
  requireTestConfig(config)
  const top = await topLevel(ctx)
  const problems = []

  // Frozen tests are exactly as frozen on the branch; show scripts in their media
  // commit (D82), or, frozen before D82, on the branch too.
  const frozen = { ...slice.tests.files, ...(isLegacy(slice.tests) ? slice.tests.show : {}) }
  for (const [ path, digest ] of Object.entries(frozen)) {
    const now = await ctx.exec([ 'git', 'show', `${tip}:${path}` ], { timeout: 60_000 })
    if (now.code !== 0) problems.push(`${path} was frozen by slice tests and is gone.`)
    else if (sha256(now.stdout.replace(/\n$/, '')) !== digest) problems.push(`${path} was frozen by slice tests and has changed.`)
  }
  const sinceTests = await changedFiles(ctx, slice.tests.commit, tip)
  for (const f of sinceTests) if (!frozen[f] && (matchesAny(f, config.tests.ac.files) || matchesAny(f, config.tests.show?.files ?? []))) problems.push(`${f} is a new AC test or show script; the slice's tests were frozen at ${short(slice.tests.commit)}.`)
  const show = await frozenShowScripts(ctx, slice, { cwd: top })
  problems.push(...show.problems)

  // Only owned and shared files, within the line budget; never the config.
  const changed = (await changedFiles(ctx, slice.start, tip)).filter((f) => !frozen[f])
  for (const f of changed) {
    if (f === CONFIG_FILE) problems.push(`${CONFIG_FILE} is the rules a slice is held to; a slice can't change it. Change it in its own pull request.`)
    else if (!plan.files.includes(f) && !matchesAny(f, config.sharedFiles)) problems.push(`${f} isn't one of slice ${s}'s files (${plan.files.join(', ') || 'none listed'}) or a shared file; change it in the slice that owns it, or amend the Design.`)
  }
  const lines = (await lineCounts(ctx, slice.start, tip)).filter((c) => !frozen[c.path]).reduce((sum, c) => sum + c.lines, 0)
  if (lines > config.budgets.sliceLines) problems.push(`The slice changes ${lines} lines; the budget is ${config.budgets.sliceLines}. Split it, or amend the Design.`)

  // A settled review of exactly this commit.
  const reviewers = (config.reviewers.slice ?? []).map((r) => r.split('?')[0])
  if (reviewers.length && !existsSync(reviewPath(ctx.stateDir(), s, tip))) problems.push(`The code review of ${short(tip)} isn't saved: factory-foreman slice review ${s}, settle every finding, then slice review save ${s} --findings <file>.`)
  if (problems.length) throw new Refusal(`Slice ${s} can't iterate yet:\n  - ${problems.join('\n  - ')}`, { problems })

  // Light checks, the AC gate, then the show scripts (read as frozen).
  const checks = await runChecks(ctx, { checks: config.checks.tiers.slice, changed, cwd: top })
  const failed = checks.filter((c) => !c.ok)
  if (failed.length) throw new Refusal(`Light checks failed:\n${failed.map((c) => `  - ${c.name} (exit ${c.code}):\n${c.tail.replace(/^/gm, '      ')}`).join('\n')}`, { checks })
  const owned = await ownedNew(ctx, plan, slice.base.sha)
  if (Object.keys(slice.tests.show).length && !config.preview) throw new Refusal(`Slice ${s} has show scripts, which replay against the running app: ${SET_PREVIEW}.`)
  const providers = await (ctx.loadProviders ?? loadProviders)(config, top)
  const evidenceDir = mkdtempSync(join(tmpdir(), 'ffv-'))
  try {
    const gate = await (ctx.acGate ?? acGate)(ctx, { base: slice.base.sha, head: tip, tests: Object.keys(slice.tests.files), testsCommit: slice.tests.commit, owned, testIds: plan.testIds, acs: plan.acs, config, providers, evidenceDir, slice })
    if (!gate.ok) throw new Refusal(`The AC gate refused slice ${s} at ${short(tip)}:\n  - ${gate.problems.join('\n  - ')}`, { gate })
    // Show scripts must replay at head. The agent-browser provider does that
    // (with screenshots); without it they're replayed here as a plain check.
    let shows = []
    if (!providers.some((p) => p.name === 'agent-browser')) {
      const { scripts } = show
      shows = scripts.length ? await (ctx.replayShow ?? replayShowScripts)(ctx, { scripts, preview: config.preview, cwd: top }) : []
      const unshown = shows.filter((r) => !r.ok)
      if (unshown.length) throw new Refusal(`Show scripts don't replay at ${short(tip)}:\n${unshown.map((r) => `  - ${r.path} (${r.ac}) stops at step ${r.failed.step}: ${r.failed.error}`).join('\n')}`, { shows })
    }
    const evidence = [ ...(gate.evidence ?? []) ]
    for (const p of providers.filter((x) => !x.headRun)) {
      // Each provider writes into a folder of its own.
      const out = join(evidenceDir, p.name.replace(/[^\w.-]/g, '-'))
      mkdirSync(out, { recursive: true })
      evidence.push({ name: p.name, ...(await p.collect({ ctx, slice, base: slice.base.sha, head: tip, config, top, cwd: top, out })) })
    }
    const unwell = evidence.filter((e) => !e.ok)
    if (unwell.length) throw new Refusal(`Evidence for slice ${s} at ${short(tip)} isn't right:\n${unwell.map((e) => `  - ${e.name}: ${e.summary}`).join('\n')}`, { evidence })
    return await pushIteration(ctx, { n, s, slice, tip, github, config, reviewers, checks, gate, shows, evidence, changed, lines, warnings })
  } finally {
    rmSync(evidenceDir, { recursive: true, force: true })
  }
}

// Publishes the evidence, pushes the slice, posts the iteration and tags it.
async function pushIteration(ctx, { n, s, slice, tip, github, config, reviewers, checks, gate, shows, evidence, changed, lines, warnings }) {
  const k = (slice.iterations?.length ?? 0) + 1
  // Evidence first, as a media commit under slices/<n>/iter-<k>/ made here, so
  // the comment can link it pinned; the App publishes it with the comment. A
  // retry with the same files makes the same commit.
  const files = evidence.flatMap((e) => e.files.map((f) => ({ ...f, published: `${e.name}-${f.name}`.replace(/[^\w.-]/g, '-') })))
  const published = files.length ? await buildMedia(ctx, { n, folder: evidenceFolder(s, k), files: files.map((f) => ({ name: f.published, path: f.path })) }) : null

  // Push, record, then tag: a rerun on the same commit only re-tags.
  await git(ctx, [ 'push', '--quiet', 'origin', `HEAD:refs/heads/${slice.branch}` ], `Pushing ${slice.branch}`)
  const tag = iterationTag(n, s, k)
  const runs = await github.runsFor(tip)
  const iteration = { k, head: tip, tag, lines, at: ctx.now().toISOString(), ...(published ? { evidence: published.commit } : {}) }
  const updated = writeSlice(ctx.stateDir(), { ...slice, iterations: [ ...(slice.iterations ?? []), iteration ] })
  const text = [
    `**Iteration ${k}** of slice ${s} at ${short(tip)} (\`${tag}\`).`,
    '',
    `- Light checks: ${checks.length ? checks.map((c) => `${c.name} ${c.skipped ? 'skipped' : 'passed'}`).join(', ') : 'none configured'}.`,
    `- AC gate: ${gate.base.length} test(s) fail at base ${short(slice.base.sha)} for the right reason (${[ ...new Set(gate.base.map((b) => b.kind)) ].join(', ')}); ${gate.head.length} pass at head.`,
    `- Code review: settled by ${reviewers.join(', ') || 'no reviewers configured'}.`,
    `- Show scripts: ${!Object.keys(slice.tests.show).length ? 'none (no visual criteria)' : shows.length ? `${shows.length} replay at head` : 'replayed by agent-browser (below)'}.`,
    `- Diff: ${changed.length} file(s), ${lines} of ${config.budgets.sliceLines} lines.`,
    `- CI: ${runs.length ? runs.map((r) => `[${inert(r.name).replace(/[[\]]/g, '')}](${r.url})`).join(', ') : 'not started yet'}.`,
    ...(evidence.length ? [ '', `**Evidence**${published ? ` (pinned at ${short(published.commit)})` : ''}:`, evidenceSection(evidence.map((e) => ({ ...e, summary: inert(e.summary ?? ''), files: e.files.map((f) => ({ ...f, label: inert(f.label), published: f.published ?? `${e.name}-${f.name}`.replace(/[^\w.-]/g, '-') })) })), (name) => published.url(name)) ] : []),
  ].join('\n')
  if (published) await publishMedia(ctx, github, n, published.commit)
  await postSliceRecord(github, { issue: n, slice: updated, text })
  await github.ensureTag(tag, tip)
  await updateChecklist(ctx, github, n)
  return { out: [ ...warnings.map((w) => `Note: ${w}`), `Iteration ${k} of slice ${s} pushed at ${short(tip)} and tagged ${tag}.${files.length ? ` Evidence: ${files.length} file(s) at ${short(published.commit)}.` : ''}`, `Next: ask the person whether to publish slice ${s}. On publish, run factory-foreman approve slice ${s}; their Allow approves it, and the App merges it once CI is green.` ].join('\n'), json: { iteration, gate, checks, shows, evidence: evidence.map((e) => ({ name: e.name, ok: e.ok, summary: e.summary, files: e.files.map((f) => ({ label: f.label, kind: f.kind, url: published?.url(f.published ?? `${e.name}-${f.name}`.replace(/[^\w.-]/g, '-')) })) })) } }
}

// ── merge (a person: in their chat when the harness asks them, or in their terminal) ─────────────────────────────────
// One line on CI at a head, for cards.
export function ciSummary(checks) {
  if (!checks.length) return 'no CI yet'
  const red = checks.filter((c) => !GREEN.has(c.state))
  if (red.length) return `CI not green: ${red.map((c) => `${c.name} (${c.state})`).join(', ')}`
  return ciRan(checks) ? `CI green (${checks.length} check(s))` : `no CI check succeeded (${checks.length} skipped or neutral)`
}

async function restack(ctx, github, n, s, slice) {
  const above = await loadSlice(ctx, github, n, s + 1)
  if (above?.state !== 'open') return []
  await github.setPrBase(above.pr, slice.base.branch)
  const moved = writeSlice(ctx.stateDir(), { ...above, base: { ...above.base, branch: slice.base.branch } })
  await postSliceRecord(github, { issue: n, slice: moved, text: `Slice ${s} merged, so slice ${s + 1} now targets ${slice.base.branch}.` })
  return [ s + 1 ]
}

// Everything slice merge requires, checked; refuses with the first thing missing.
// `readOnly` changes nothing on GitHub (before the person has confirmed); `approved` counts an approval
// just posted, which GitHub's listing may not show yet.
export async function mergeChecks(ctx, github, n, s, { readOnly = false, approved = null } = {}) {
  const slice = await loadSlice(ctx, github, n, s)
  if (!slice) throw new Refusal(`Slice ${s} isn't open.`)
  if (slice.state === 'merged') {
    if (readOnly) throw new Refusal(`Slice ${s} isn't open; it is merged.`)
    // A rerun after a stop between the merge and the restack finishes the restack.
    const restacked = await restack(ctx, github, n, s, slice)
    if (restacked.length) await updateChecklist(ctx, github, n)
    throw new Refusal(`Slice ${s} isn't open; it is merged.${restacked.length ? ` Slice ${restacked.join(', ')} now targets ${slice.base.branch}.` : ''}`)
  }
  for (let k = 1; k < s; k++) {
    const below = await loadSlice(ctx, github, n, k)
    if (below?.state !== 'merged') throw new Refusal(`Merge slice ${k} first: slices merge in order.`)
  }
  const pr = await github.pr(slice.pr)
  if (pr.headRefName !== slice.branch || pr.baseRefName !== slice.base.branch) throw new Refusal(`#${slice.pr} is ${pr.headRefName} into ${pr.baseRefName}, but slice ${s} is ${slice.branch} into ${slice.base.branch}. Put its base back before merging.`)
  const sha = pr.headRefOid
  if (pr.isCrossRepository) throw new Refusal(`#${slice.pr} comes from a fork, so it isn't slice ${s}'s PR.`)
  if (pr.state !== 'OPEN' && pr.state !== 'MERGED') throw new Refusal(`#${slice.pr} is ${pr.state.toLowerCase()}.`)
  if (!slice.iterations?.some((it) => it.head === sha)) throw new Refusal(`#${slice.pr}'s head ${short(sha)} isn't an iteration; ${pr.state === 'MERGED' ? `it was merged on GitHub outside the slice's checks. Record it by hand.` : `run factory-foreman slice iterate ${s} on it first.`}`)
  // The same gates whether it's merged here or was merged on GitHub already.
  const where = pr.state === 'MERGED' ? ' (it was merged on GitHub; record it by hand if that was right)' : ''
  const { approvers, checks } = await sliceMergeGate(github, { issue: n, slice: s, pr: slice.pr, head: sha, second: ctx.config().approvals.requireSecondApprover, approved, where })
  return { slice, pr, sha, approvers, checks }
}

// Merges a slice that passed mergeChecks (or records one merged on GitHub), then restacks.
export async function finishMerge(ctx, github, n, s, { slice, pr, sha }, via = null) {
  const how = !via ? '' : ` (confirmed ${via === 'claude-code-ask' ? 'in the chat' : via === 'codex-ask' ? 'in the Codex chat' : 'in a terminal'})`
  if (pr.state === 'MERGED') {
    const merged = writeSlice(ctx.stateDir(), { ...slice, state: 'merged', merged: { sha, at: ctx.now().toISOString() } })
    await postSliceRecord(github, { issue: n, slice: merged, text: `**Slice ${s} merged** at ${short(sha)} into ${slice.base.branch} (merged on GitHub; checks confirmed)${how}.` })
    const restacked = await restack(ctx, github, n, s, slice)
    await updateChecklist(ctx, github, n)
    return withFeaturePr(ctx, github, n, { out: `#${slice.pr} was already merged at ${short(sha)}; recorded it.${restacked.length ? ` Slice ${restacked.join(', ')} now targets ${slice.base.branch}.` : ''}`, json: { slice: s, sha, restacked } })
  }
  // The App merges it through the publish workflow, which checks the approval again
  // again and merges only this head (D68): never the developer's own login.
  await github.mergeSlice({ issue: n, slice: s, pr: slice.pr, sha })
  const merged = writeSlice(ctx.stateDir(), { ...slice, state: 'merged', merged: { sha, at: ctx.now().toISOString() } })
  await postSliceRecord(github, { issue: n, slice: merged, text: `**Slice ${s} merged** at ${short(sha)} into ${slice.base.branch}${how}.` })
  const restacked = await restack(ctx, github, n, s, slice)
  await updateChecklist(ctx, github, n)
  return withFeaturePr(ctx, github, n, { out: `Merged slice ${s} (#${slice.pr}) at ${short(sha)} into ${slice.base.branch}.${restacked.length ? ` Slice ${restacked.join(', ')} now targets ${slice.base.branch}.` : ''}`, json: { slice: s, sha, restacked } })
}

// Once every slice of the Design is merged, the factory opens the feature PR (D81).
// The merge stands whatever happens there: a feature PR that doesn't open is
// reported, with the command that opens it.
async function withFeaturePr(ctx, github, n, merged) {
  // The merge's own writes publish first, so a failure there is the merge's.
  await github.flush()
  try {
    const feature = await openFeature(ctx, github, n, { auto: true })
    return feature ? { out: `${merged.out}\n${feature.out}`, json: { ...merged.json, feature: feature.json } } : merged
  } catch (error) {
    return { ...merged, out: `${merged.out}\nThe feature PR didn't open: ${error.message} Once that's fixed: factory-foreman feature open` }
  }
}

async function merge(ctx, { positionals, flags = {}, argv = [] }) {
  const s = sliceNumber(positionals[1], 'merge')
  requireTerminal(ctx, flags, 'slice merge')
  const n = ctx.issue()
  const github = ctx.github()
  await github.appReady()
  // Nothing is written on GitHub until the person has confirmed.
  const ready = await mergeChecks(ctx, github, n, s, { readOnly: confirmPath(ctx, flags) !== 'terminal' })
  const { slice, pr, sha, approvers, checks } = ready
  const summary = pr.state === 'MERGED'
    ? `#${slice.pr} was merged on GitHub at ${short(sha)}, approved by @${approvers.join(', @')} with CI green.`
    : `Slice ${s} (#${slice.pr}) at ${short(sha)} into ${pr.baseRefName}, approved by @${approvers.join(', @')}, CI green (${checks.length} check(s)).`
  const how = await confirm(ctx, { flags, argv, bind: `merge:${github.repo}:${n}:${s}:${slice.pr}:${sha}:${pr.baseRefName}:${pr.state}`, summary, question: pr.state === 'MERGED' ? `Record slice ${s} as merged?` : `Merge slice ${s}?`, no: pr.state === 'MERGED' ? 'Not recorded.' : 'Not merged.' })
  if (how.describe) return how.describe
  return finishMerge(ctx, github, n, s, ready, how.via)
}

// ── list ────────────────────────────────────────────────────────────────────
async function list(ctx) {
  const n = ctx.issue()
  const github = ctx.github()
  const state = await loadIssue(github, n, ctx.config().approvals)
  const body = approvedBody(state.steps.design)
  const slices = body ? await allSlices(ctx, github, n, parseDraft(body)) : {}
  const rows = Object.values(slices).sort((a, b) => a.n - b.n).map((x) => `${x.n}. ${x.state}, #${x.pr}, @${x.owner}, ${x.iterations?.length ?? 0} iteration(s), Shape ${x.pinned.shape.version} / Design ${x.pinned.design.version}${x.tests ? '' : ', tests not frozen'}`)
  return { out: rows.length ? rows.join('\n') : `No slices open on #${n}.`, json: slices }
}

// Every Design slice from its PR record, for status.
export async function slicesFor(ctx, github, n, designBody) {
  return designBody ? allSlices(ctx, github, n, parseDraft(designBody)) : {}
}

const SUBCOMMANDS = { open, tests, review, iterate, merge, list }
export async function slice(ctx, args) {
  const sub = args.positionals[0]
  if (!SUBCOMMANDS[sub]) throw new Refusal(`factory-foreman slice ${Object.keys(SUBCOMMANDS).join('|')} <n>`)
  return SUBCOMMANDS[sub](ctx, args)
}
