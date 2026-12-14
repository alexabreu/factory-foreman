// factory-foreman start [<issue>]
// Sets a repo up and starts an issue, in one command with one checklist. It
// checks gh, the GitHub remote, the App and publishing, and agent-browser,
// writes a starter config when there's none, and with an issue cuts
// factory-foreman/<issue> from the default branch. Read-only on GitHub, never
// asks, never overwrites a config, and safe to run again.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_FILE, loadConfig, resolveConfig } from '../config/load.mjs'
import { Refusal } from '../errors.mjs'
import { repoFromRemote } from '../github/gh.mjs'
import { PUBLISHER, publishQueue } from '../github/publish.mjs'
import { issueBranch } from '../slices/plan.mjs'
import { INSTALL as AGENT_BROWSER_INSTALL } from './wireframes.mjs'

const DOCS = 'https://github.com/alexabreu/factory-foreman/blob/main'
const APP = PUBLISHER.bot.replace(/\[bot\]$/, '')
export const LINKS = Object.freeze({
  gh: 'https://cli.github.com',
  ghLogin: 'https://cli.github.com/manual/gh_auth_login',
  remote: 'https://docs.github.com/en/get-started/getting-started-with-git/managing-remote-repositories',
  installApp: `https://github.com/apps/${APP}/installations/new`,
  publisher: `${DOCS}/docs/github-app.md#running-the-publisher`,
  config: `${DOCS}/packages/core/README.md#slices`,
  agentBrowser: 'https://github.com/vercel-labs/agent-browser',
})

// ── The starter config ──────────────────────────────────────────────────────

// The package manager: packageManager first, then the lockfile, else npm.
export function packageManager(pkg, has) {
  const named = /^(npm|pnpm|yarn|bun)@/.exec(pkg?.packageManager ?? '')?.[1]
  if (named) return named
  if (has('pnpm-lock.yaml')) return 'pnpm'
  if (has('yarn.lock')) return 'yarn'
  if (has('bun.lockb') || has('bun.lock')) return 'bun'
  return 'npm'
}

// Playwright's testDir from its config, or the usual folder.
function playwrightDir(read, has) {
  for (const f of [ 'playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs' ]) {
    const dir = /testDir\s*:\s*['"`]\.?\/?([^'"`]+?)\/?['"`]/.exec(read(f) ?? '')?.[1]
    if (dir) return dir
  }
  return has('tests') && !has('e2e') ? 'tests' : 'e2e'
}

// A config for a repo's package.json: its package manager, test runner and dev
// server. `has(name)` says whether a file or folder exists at the root; `read(name)` reads one.
export function starterConfig(pkg, { has = () => false, read = () => null } = {}) {
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies }
  const scripts = pkg?.scripts ?? {}
  const pm = packageManager(pkg, has)
  const bin = (name, ...args) => [ ...{ npm: [ 'npx' ], pnpm: [ 'pnpm', 'exec' ], yarn: [ 'yarn' ], bun: [ 'bunx' ] }[pm], name, ...args ]
  const script = (name) => [ pm, 'run', name ]
  const found = { packageManager: pm, tests: null, preview: null }
  const config = { version: 1 }

  const unit = deps.vitest ? bin('vitest', 'run') : deps.jest ? bin('jest') : null
  const unitFiles = [ '**/*.{test,spec}.{ts,tsx,js,jsx,mjs}' ]
  if (deps['@playwright/test']) {
    found.tests = 'playwright'
    config.tests = { ac: { files: [ `${playwrightDir(read, has)}/**/*.{spec,test,e2e}.{ts,tsx,js,mjs}` ], run: bin('playwright', 'test') } }
  } else if (unit) {
    found.tests = deps.vitest ? 'vitest' : 'jest'
    config.tests = { ac: { files: unitFiles, run: unit } }
  }

  const checks = []
  if (scripts.typecheck) checks.push({ name: 'types', run: script('typecheck') })
  else if (deps.typescript) checks.push({ name: 'types', run: bin('tsc', '--noEmit') })
  if (scripts.lint) checks.push({ name: 'lint', run: script('lint') })
  // With Playwright as the AC tests, the unit tests are a light check.
  if (found.tests === 'playwright' && unit) checks.push({ name: 'unit', run: unit })
  if (checks.length) config.checks = { tiers: { slice: checks } }

  const port = '4173'
  const server = deps.next ? [ 'next', bin('next', 'dev', '--port', port) ]
    : deps.astro ? [ 'astro', bin('astro', 'dev', '--port', port) ]
      : deps.vite ? [ 'vite', bin('vite', '--port', port, '--strictPort') ]
        : null
  if (server) {
    found.preview = server[0]
    config.preview = { start: server[1], url: `http://localhost:${port}` }
    config.tests = { ...config.tests, show: { files: [ 'show/**/*.json' ] } }
  }
  return { config, found }
}

// ── The checks ──────────────────────────────────────────────────────────────

const ok = (text) => ({ state: 'ok', text })
const fix = (text) => ({ state: 'fix', text })
const unsure = (text) => ({ state: 'unsure', text })
const MARK = { ok: '✓', fix: '✗', unsure: '?', skip: '–' }
const errText = (error) => String(error?.stderr || error?.message || error)
const notFound = (error) => /HTTP 404|Not Found/i.test(errText(error))

async function git(ctx, args, cwd = ctx.cwd) {
  const r = await ctx.exec([ 'git', ...args ], { cwd, timeout: 120_000 })
  return { ok: r.code === 0, out: String(r.stdout).trim(), err: String(r.stderr).trim().split('\n').filter((l) => l && !l.startsWith('hint:')).at(-1) ?? '' }
}

async function signedIn(ctx, gh) {
  try {
    const login = (await gh([ 'api', 'user', '--jq', '.login' ])).trim()
    return { login, line: ok(`gh is signed in as @${login}.`) }
  } catch (error) {
    if (error instanceof Refusal) return { line: fix(`gh isn't installed. Install it (${LINKS.gh}), then run gh auth login.`) }
    return { line: fix(`gh isn't signed in. Run gh auth login (${LINKS.ghLogin}), then run this again.`) }
  }
}

// The GitHub repo is origin's. FACTORY_FOREMAN_REPO can name it when origin isn't
// a github.com URL (a mirror), but never a different repo than origin's: start
// fetches and cuts the branch from origin.
async function remote(ctx, gh, root, login) {
  const url = (await git(ctx, [ 'remote', 'get-url', 'origin' ], root)).out
  const fromOrigin = repoFromRemote(url)
  const named = ctx.env.FACTORY_FOREMAN_REPO
  if (named && fromOrigin && named.toLowerCase() !== fromOrigin.toLowerCase()) return { line: fix(`FACTORY_FOREMAN_REPO is ${named}, but origin is ${fromOrigin}, and start fetches and branches from origin. Unset FACTORY_FOREMAN_REPO, or point origin at it: git remote set-url origin https://github.com/${named}.git`) }
  const repo = named || fromOrigin
  if (!repo && url) return { line: fix(`origin (${url}) isn't on github.com. Point it at the GitHub repo: git remote set-url origin https://github.com/<owner>/<repo>.git (${LINKS.remote}).`) }
  if (!repo) return { line: fix(`This repo has no origin remote. Add its GitHub repo: git remote add origin https://github.com/<owner>/<repo>.git (${LINKS.remote}).`) }
  if (!login) return { repo, line: ok(`The repo is ${repo} on GitHub.`) }
  try {
    const defaultBranch = (await gh([ 'api', `repos/${repo}`, '--jq', '.default_branch' ])).trim()
    return { repo, defaultBranch, line: ok(`The repo is ${repo} on GitHub; its default branch is ${defaultBranch}.`) }
  } catch (error) {
    if (notFound(error)) return { line: fix(`@${login} can't see ${repo} on GitHub. Check origin's URL, or ask the repo's owner for access (https://github.com/${repo}).`) }
    return { line: fix(`Reading ${repo} on GitHub failed: ${errText(error).trim()}`) }
  }
}

// GitHub tells only the App itself where it's installed, so a person's login
// can't ask. A result the App has published here is proof it was installed.
async function appInstalled(gh, repo) {
  try {
    const refs = JSON.parse(await gh([ 'api', `repos/${repo}/git/matching-refs/factory-foreman/publish/` ]) || '[]')
    if (refs.some((r) => r.ref.endsWith('/result'))) return ok(`The factory-foreman App has published here (${repo}).`)
  } catch (error) {
    if (!notFound(error)) return unsure(`Couldn't tell whether the factory-foreman App is installed on ${repo}: ${errText(error).trim()}`)
  }
  return unsure(`Can't confirm the factory-foreman App is installed on ${repo}: GitHub tells only the App, and it hasn't published here yet. If it isn't installed, install it on ${repo} (${LINKS.installApp}).`)
}

export const PUBLISH_FIX = `Ask the factory-foreman owner to add you as a collaborator on ${PUBLISHER.repo} (write access), then accept the invite.`

async function canPublish(gh, repo, login) {
  let push = false
  try {
    push = await publishQueue({ repo, run: gh }).canDispatch()
  } catch (error) {
    if (!notFound(error)) return fix(`Checking whether @${login} can publish failed: ${errText(error).trim()}`)
  }
  if (push) return ok(`@${login} can publish: they have write access to ${PUBLISHER.repo}.`)
  return fix(`@${login} can't publish yet: publishing starts a workflow in ${PUBLISHER.repo}, which needs write access there. ${PUBLISH_FIX} Why: ${LINKS.publisher}`)
}

async function agentBrowser(ctx, visual) {
  const r = await ctx.exec([ 'agent-browser', '--version' ], { timeout: 30_000 })
  if (r.code === 0) return ok('agent-browser is installed, for wireframes and show scripts.')
  const text = `agent-browser isn't installed. ${AGENT_BROWSER_INSTALL} (${LINKS.agentBrowser})`
  // Only a repo with a preview does visual work.
  return visual ? fix(text) : unsure(`${text} Only visual work needs it.`)
}

// The one verdict on a loaded config, whether start wrote it or found it: a
// slice can't open without AC tests, so a config without them isn't done.
const acMissing = (loaded) => !loaded.tests?.ac?.files?.length || !loaded.tests?.ac?.run?.length
const AC_TODO = `set tests.ac.files and tests.ac.run to the repo's acceptance tests (${LINKS.config})`
const problems = (error) => error.details?.errors?.join('; ') ?? error.message

function config(root, { onGitHub = null, defaultBranch } = {}) {
  const file = join(root, CONFIG_FILE)
  // The checkout is behind: the issue branch, cut from GitHub's default branch, has the config there.
  if (!existsSync(file) && onGitHub) {
    if (acMissing(onGitHub)) return { line: fix(`${defaultBranch} on GitHub has ${CONFIG_FILE}, but it names no AC tests: ${AC_TODO}. Then push it to ${defaultBranch}.`), wrote: false, loaded: onGitHub }
    return { line: ok(`${CONFIG_FILE} isn't in this checkout, but ${defaultBranch} on GitHub has one, and the issue branch is cut from there.`), wrote: false, loaded: onGitHub }
  }
  if (existsSync(file)) {
    let loaded
    try {
      loaded = loadConfig(root)
    } catch (error) {
      return { line: fix(`${CONFIG_FILE} is there but not valid, so it was left as it is. Fix it: ${problems(error)} (${LINKS.config})`), wrote: false }
    }
    if (acMissing(loaded)) return { line: fix(`${CONFIG_FILE} is there, left as it is, but names no AC tests: ${AC_TODO}.`), wrote: false, loaded }
    return { line: ok(`${CONFIG_FILE} is there and valid; left as it is.`), wrote: false, loaded }
  }
  const has = (name) => existsSync(join(root, name))
  const read = (name) => (has(name) ? readFileSync(join(root, name), 'utf8') : null)
  let pkg = null
  if (has('package.json')) {
    try {
      pkg = JSON.parse(read('package.json'))
    } catch (error) {
      return { line: fix(`package.json isn't valid JSON (${error.message}), so no ${CONFIG_FILE} was written. Fix it and run this again.`), wrote: false }
    }
  }
  const { config: starter, found } = starterConfig(pkg, { has, read })
  writeFileSync(file, `${JSON.stringify(starter, null, 2)}\n`)
  let loaded
  try {
    loaded = loadConfig(root)
  } catch (error) {
    // A starter that doesn't validate is factory-foreman's bug: don't leave it behind.
    rmSync(file, { force: true })
    return { line: fix(`The starter ${CONFIG_FILE} didn't validate (${problems(error)}), so none was written. Write one by hand (${LINKS.config}) and report this.`), wrote: false }
  }
  const what = [ pkg ? found.packageManager : null, found.tests ?? 'no test runner found', found.preview ? `${found.preview} preview` : null ].filter(Boolean).join(', ')
  if (acMissing(loaded)) return { line: fix(`Wrote ${CONFIG_FILE} (${what}), but it names no AC tests: ${AC_TODO}. Then commit it to the default branch.`), wrote: true, found, loaded }
  return { line: ok(`Wrote ${CONFIG_FILE} (${what}). Read it, then commit it to the default branch.`), wrote: true, found, loaded }
}

// Slices and the App's merges read the config from the default branch on GitHub
// (D68), so the issue branch waits until origin's default branch has a valid one.
async function defaultConfig(ctx, root, branch) {
  const fetched = await git(ctx, [ 'fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}` ], root)
  if (!fetched.ok) return { line: fix(`Fetching ${branch} from origin failed: ${fetched.err}. Check your connection and your access to origin, then run start again.`) }
  const todo = `Commit ${CONFIG_FILE} to ${branch} and push it (or merge a PR), then run start again.`
  const shown = await git(ctx, [ 'show', `origin/${branch}:${CONFIG_FILE}` ], root)
  if (!shown.ok) return { line: fix(`${branch} on GitHub has no ${CONFIG_FILE} yet, and slices and the App's merges read it there. ${todo}`) }
  // The same loader as the working tree's config: presets and defaults included.
  let value
  try {
    value = resolveConfig(JSON.parse(shown.out), root)
  } catch (error) {
    return { line: fix(`${CONFIG_FILE} on ${branch} on GitHub isn't valid (${error instanceof SyntaxError ? `not JSON: ${error.message}` : problems(error)}). Fix it there: ${todo.replace('Commit', 'commit')}`) }
  }
  if (acMissing(value)) return { line: fix(`${CONFIG_FILE} on ${branch} on GitHub names no AC tests: ${AC_TODO}. Fix it there: ${todo.replace('Commit', 'commit')}`), value }
  return { line: ok(`${branch} on GitHub has a valid ${CONFIG_FILE}.`), value }
}

// What uncommitted work a branch switch would carry along.
async function changes(ctx, root) {
  // Not git()'s trimmed output: a porcelain line's status starts with a space.
  const status = await ctx.exec([ 'git', 'status', '--porcelain', '--untracked-files=normal' ], { cwd: root, timeout: 120_000 })
  return String(status.stdout).split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^.* -> /, ''))
}

// Cuts factory-foreman/<n> from the default branch, or uses the one there is,
// and switches to it. Pushes nothing: slice open pushes it when it needs it.
async function issue(ctx, gh, { root, repo, defaultBranch, n }) {
  let info
  try {
    info = JSON.parse(await gh([ 'issue', 'view', String(n), '-R', repo, '--json', 'number,title,state' ]))
  } catch (error) {
    if (/Could not resolve to an issue|Not Found/i.test(errText(error))) return { line: fix(`#${n} isn't an issue in ${repo}. Check the number: https://github.com/${repo}/issues`) }
    return { line: fix(`Reading issue #${n} failed: ${errText(error).trim()}`) }
  }
  if (info.state !== 'OPEN') return { line: fix(`#${n} "${info.title}" is ${String(info.state).toLowerCase()}. Reopen it on GitHub (https://github.com/${repo}/issues/${n}), or pick an open one.`) }
  const branch = issueBranch(n)
  const current = (await git(ctx, [ 'branch', '--show-current' ], root)).out
  if (current === branch) return { branch, line: ok(`You're on ${branch}, for #${n} "${info.title}".`) }
  const dirty = await changes(ctx, root)
  if (dirty.length) {
    const shown = dirty.slice(0, 5).join(', ') + (dirty.length > 5 ? ` and ${dirty.length - 5} more` : '')
    return { line: fix(`${branch} wasn't cut or switched to: you have uncommitted changes (${shown}), and they'd go along to it. Commit them on ${current || 'this branch'}, or set them aside with git stash push -u -m "before factory-foreman start ${n}", then run start again.`) }
  }
  let made = 'already there'
  if (!(await git(ctx, [ 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}` ], root)).ok) {
    const listed = await git(ctx, [ 'ls-remote', '--heads', 'origin', branch ], root)
    if (!listed.ok) return { line: fix(`Reading origin failed: ${listed.err}. Check your connection and your access to origin, then run start again.`) }
    const onOrigin = Boolean(listed.out)
    const from = onOrigin ? branch : defaultBranch
    if (onOrigin) {
      const fetched = await git(ctx, [ 'fetch', '--quiet', 'origin', `+refs/heads/${from}:refs/remotes/origin/${from}` ], root)
      if (!fetched.ok) return { line: fix(`Fetching ${from} from origin failed: ${fetched.err}. Check your connection and your access to origin, then run start again.`) }
    }
    const cut = await git(ctx, [ 'branch', ...(onOrigin ? [ '--track' ] : [ '--no-track' ]), branch, `origin/${from}` ], root)
    if (!cut.ok) return { line: fix(`Making ${branch} failed: ${cut.err}`) }
    made = onOrigin ? `made from the one on origin` : `cut from ${defaultBranch}`
  }
  const switched = await git(ctx, [ 'switch', branch ], root)
  if (!switched.ok) return { branch, line: fix(`${branch} is ${made}, but switching to it failed: ${switched.err}. Then run start again.`) }
  return { branch, line: ok(`${branch} is ${made}, for #${n} "${info.title}"; you're on it now.`) }
}

export async function start(ctx, { positionals = [] } = {}) {
  const raw = positionals[0]?.replace(/^#/, '')
  if (raw !== undefined && !/^[1-9]\d*$/.test(raw)) throw new Refusal(`"${positionals[0]}" isn't an issue number. Run factory-foreman start <issue>, like factory-foreman start 212.`)
  const n = raw === undefined ? null : Number(raw)
  const lines = []
  const add = (label, line) => { lines.push({ label, ...line }); return line }
  const skip = (label, why) => add(label, { state: 'skip', text: `Skipped: ${why}` })

  const gh = ctx.gh()
  const top = await git(ctx, [ 'rev-parse', '--show-toplevel' ])
  const root = top.ok ? top.out : null
  const auth = await signedIn(ctx, gh)
  add('gh', auth.line)
  let where = {}
  if (!root) add('repo', fix(`${ctx.cwd} isn't in a git repository. Run factory-foreman start from the repo's folder.`))
  else where = await remote(ctx, gh, root, auth.login)
  if (root) add('repo', where.line)
  const online = Boolean(auth.login && where.defaultBranch)
  if (online) add('app', await appInstalled(gh, where.repo))
  else skip('app', 'needs gh signed in and the GitHub repo.')
  if (auth.login) add('publish', await canPublish(gh, where.repo, auth.login))
  else skip('publish', 'needs gh signed in.')
  const fromGitHub = online ? await defaultConfig(ctx, root, where.defaultBranch) : null
  const conf = root ? config(root, { onGitHub: fromGitHub?.value, defaultBranch: where.defaultBranch }) : null
  add('agent-browser', await agentBrowser(ctx, Boolean(conf?.loaded?.preview)))
  if (conf) add('config', conf.line)
  else skip('config', 'needs a git repository.')
  const onDefault = fromGitHub ? add('default-config', fromGitHub.line) : skip('default-config', 'needs gh signed in and the GitHub repo.')

  let started = null
  if (n !== null) {
    if (online && conf?.loaded && conf.line.state === 'ok' && onDefault.state === 'ok') started = await issue(ctx, gh, { root, repo: where.repo, defaultBranch: where.defaultBranch, n })
    if (started) add('issue', started.line)
    else skip('issue', `fix the ✗ lines above, then run factory-foreman start ${n} again.`)
  }

  const failed = lines.some((l) => l.state === 'fix')
  const next = n === null
    ? (failed ? 'Next: fix the ✗ lines, then run factory-foreman start again.' : 'Next: pick an issue and run factory-foreman start <issue>.')
    : started?.branch && started.line.state === 'ok'
      ? `Next: draft the Shape (factory-foreman draft shape).${failed ? ' Fix the ✗ lines before its checkpoint, which needs them.' : ''}`
      : `Next: fix the ✗ lines, then run factory-foreman start ${n} again.`
  const out = [ `factory-foreman start${n ? ` #${n}` : ''}`, ...lines.map((l) => `${MARK[l.state]} ${l.text}`), next ].join('\n')
  return { code: failed ? 2 : 0, out, json: { ok: !failed, checks: lines, ...(conf?.wrote ? { wrote: CONFIG_FILE } : {}), ...(started?.branch ? { branch: started.branch } : {}), next } }
}
