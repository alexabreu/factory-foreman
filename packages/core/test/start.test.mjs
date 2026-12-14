// factory-foreman start: the starter config from package.json, never
// overwriting, the failure messages (gh faked), and running it twice.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { context, main } from '../src/cli.mjs'
import { PUBLISH_FIX, starterConfig } from '../src/commands/start.mjs'
import { loadConfig } from '../src/config/load.mjs'
import { Refusal } from '../src/errors.mjs'

const has = (...names) => (name) => names.includes(name)

test('a pnpm repo with vitest, playwright and vite gets AC tests, light checks and a preview', () => {
  const pkg = { packageManager: 'pnpm@10.33.4', scripts: { typecheck: 'tsc --noEmit', lint: 'eslint .' }, devDependencies: { '@playwright/test': '1', vitest: '5', vite: '8', typescript: '7' } }
  const { config, found } = starterConfig(pkg, { has: has('playwright.config.ts'), read: () => 'export default { testDir: \'./e2e\' }' })
  assert.deepEqual(found, { packageManager: 'pnpm', tests: 'playwright', preview: 'vite' })
  assert.deepEqual(config, {
    version: 1,
    tests: { ac: { files: [ 'e2e/**/*.{spec,test,e2e}.{ts,tsx,js,mjs}' ], run: [ 'pnpm', 'exec', 'playwright', 'test' ] }, show: { files: [ 'show/**/*.json' ] } },
    checks: { tiers: { slice: [ { name: 'types', run: [ 'pnpm', 'run', 'typecheck' ] }, { name: 'lint', run: [ 'pnpm', 'run', 'lint' ] }, { name: 'unit', run: [ 'pnpm', 'exec', 'vitest', 'run' ] } ] } },
    preview: { start: [ 'pnpm', 'exec', 'vite', '--port', '4173', '--strictPort' ], url: 'http://localhost:4173' },
  })
})

test('an npm repo with jest only uses jest for the AC tests, and has no preview', () => {
  const { config, found } = starterConfig({ devDependencies: { jest: '30', typescript: '7' } }, { has: has('package-lock.json') })
  assert.deepEqual(found, { packageManager: 'npm', tests: 'jest', preview: null })
  assert.deepEqual(config.tests, { ac: { files: [ '**/*.{test,spec}.{ts,tsx,js,jsx,mjs}' ], run: [ 'npx', 'jest' ] } })
  assert.deepEqual(config.checks.tiers.slice, [ { name: 'types', run: [ 'npx', 'tsc', '--noEmit' ] } ])
  assert.equal(config.preview, undefined)
})

test('the lockfile names the package manager; a Next app previews with next dev; tests/ is Playwright\'s folder', () => {
  const yarn = starterConfig({ dependencies: { next: '16' }, devDependencies: { vitest: '5' } }, { has: has('yarn.lock') })
  assert.deepEqual(yarn.config.tests.ac.run, [ 'yarn', 'vitest', 'run' ])
  assert.deepEqual(yarn.config.preview.start, [ 'yarn', 'next', 'dev', '--port', '4173' ])
  const pw = starterConfig({ devDependencies: { '@playwright/test': '1' } }, { has: has('bun.lock', 'tests') })
  assert.deepEqual(pw.config.tests.ac, { files: [ 'tests/**/*.{spec,test,e2e}.{ts,tsx,js,mjs}' ], run: [ 'bunx', 'playwright', 'test' ] })
})

test('no package.json, or no test runner, still gives a valid config', () => {
  assert.deepEqual(starterConfig(null), { config: { version: 1 }, found: { packageManager: 'npm', tests: null, preview: null } })
})

// ── The command, with gh faked and git for real ─────────────────────────────

const base = () => mkdtempSync(join(tmpdir(), 'ff-start-'))
const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: [ 'ignore', 'pipe', 'pipe' ] }).trim()

// A clone whose origin is a bare repo with main, standing in for GitHub.
function repo({ pkg } = {}) {
  const dir = base()
  const origin = join(dir, 'origin.git')
  const cwd = join(dir, 'clone')
  run(dir, 'init', '-q', '--bare', '-b', 'main', origin)
  run(dir, 'init', '-q', '-b', 'main', cwd)
  run(cwd, 'config', 'user.email', 'ana@example.com')
  run(cwd, 'config', 'user.name', 'ana')
  run(cwd, 'config', 'commit.gpgsign', 'false')
  if (pkg) writeFileSync(join(cwd, 'package.json'), JSON.stringify(pkg))
  run(cwd, 'add', '-A')
  run(cwd, 'commit', '-q', '--allow-empty', '-m', 'first')
  run(cwd, 'remote', 'add', 'origin', origin)
  run(cwd, 'push', '-q', 'origin', 'main')
  return { dir, cwd, origin }
}

// A folder on PATH holding git, and agent-browser when asked for.
function pathWith({ agentBrowser = true } = {}) {
  const bin = base()
  const gitBin = execFileSync('sh', [ '-c', 'command -v git' ], { encoding: 'utf8' }).trim()
  if (agentBrowser) { writeFileSync(join(bin, 'agent-browser'), '#!/bin/sh\necho 0.1.0\n'); chmodSync(join(bin, 'agent-browser'), 0o755) }
  return `${bin}:${dirname(gitBin)}`
}

// gh as a function of its args, the way github.test.mjs fakes it.
function fakeGh({ login = 'ana', loggedIn = true, installed = true, missing = false, push = true, repoSeen = true, issue = { number: 7, title: 'Reading list', state: 'OPEN' } } = {}) {
  const calls = []
  const fail = (message) => { const e = new Error(`gh failed: ${message}`); e.stderr = message; throw e }
  const gh = async (args) => {
    calls.push(args.join(' '))
    if (missing) throw new Refusal('gh is not installed. Install it from https://cli.github.com and run gh auth login.')
    const [ cmd, path ] = args
    if (!loggedIn) fail('gh: To get started with GitHub CLI, please run:  gh auth login')
    if (cmd === 'api' && path === 'user') return `${login}\n`
    if (cmd === 'api' && path === 'repos/owner/sandbox') return repoSeen ? 'main\n' : fail('gh: Not Found (HTTP 404)')
    if (cmd === 'api' && path === 'repos/alexabreu/factory-foreman') return push ? 'true\n' : fail('gh: Not Found (HTTP 404)')
    if (cmd === 'api' && path.startsWith('repos/owner/sandbox/git/matching-refs/')) return JSON.stringify(installed ? [ { ref: 'refs/factory-foreman/publish/a1b2c3d4/batch' }, { ref: 'refs/factory-foreman/publish/a1b2c3d4/result' } ] : [])
    if (cmd === 'issue' && path === 'view') return issue ? JSON.stringify(issue) : fail('GraphQL: Could not resolve to an issue or pull request with the number of 7.')
    throw new Error(`unexpected gh ${args.join(' ')}`)
  }
  return { gh, calls }
}

function startIn(cwd, gh, { path = pathWith(), env = {} } = {}) {
  return (...argv) => main([ 'start', ...argv ], ({ flags }) => ({ ...context({ cwd, env: { ...process.env, PATH: path, FACTORY_FOREMAN_REPO: 'owner/sandbox', ...env }, flags }), gh: () => gh }))
}

// Commits the config and pushes it to main on origin, as the person would.
function pushConfig(cwd) {
  run(cwd, 'add', 'factory-foreman.config.json')
  run(cwd, 'commit', '-q', '-m', 'factory-foreman config')
  run(cwd, 'push', '-q', 'origin', 'HEAD:main')
}

test('start writes a starter config, waits for it on GitHub, then cuts the issue branch and says to draft the Shape', async () => {
  const { cwd } = repo({ pkg: { packageManager: 'pnpm@10', devDependencies: { vitest: '5', vite: '8' } } })
  const { gh, calls } = fakeGh()
  const first = await startIn(cwd, gh)('7')
  assert.equal(first.code, 2, first.out)
  assert.match(first.out, /^factory-foreman start #7\n✓ gh is signed in as @ana\.\n✓ The repo is owner\/sandbox on GitHub; its default branch is main\./)
  assert.match(first.out, /✓ The factory-foreman App has published here \(owner\/sandbox\)\./)
  assert.match(first.out, /✓ @ana can publish/)
  assert.match(first.out, /✓ agent-browser is installed/)
  assert.match(first.out, /✓ Wrote factory-foreman\.config\.json \(pnpm, vitest, vite preview\)\. Read it, then commit it to the default branch\./)
  // Slices and the App's merges read the config from main on GitHub, so the branch waits for it.
  assert.match(first.out, /✗ main on GitHub has no factory-foreman\.config\.json yet, and slices and the App's merges read it there\. Commit factory-foreman\.config\.json to main and push it \(or merge a PR\), then run start again\./)
  assert.match(first.out, /– Skipped: fix the ✗ lines above, then run factory-foreman start 7 again\./)
  assert.equal(run(cwd, 'branch', '--list', 'factory-foreman/7'), '')
  assert.equal(loadConfig(cwd).tests.ac.run.join(' '), 'pnpm exec vitest run')

  pushConfig(cwd)
  const result = await startIn(cwd, gh)('7')
  assert.equal(result.code, 0, result.out)
  assert.match(result.out, /✓ main on GitHub has a valid factory-foreman\.config\.json\./)
  assert.match(result.out, /✓ factory-foreman\/7 is cut from main, for #7 "Reading list"; you're on it now\./)
  assert.match(result.out, /\nNext: draft the Shape \(factory-foreman draft shape\)\.$/)
  assert.equal(run(cwd, 'branch', '--show-current'), 'factory-foreman/7')
  assert.equal(run(cwd, 'rev-parse', 'factory-foreman/7'), run(cwd, 'rev-parse', 'origin/main'))
  // Read-only on GitHub, and nothing pushed.
  assert.ok(calls.every((c) => !/-X|POST|PATCH|create|edit/.test(c)), calls.join('\n'))
  assert.equal(run(cwd, 'ls-remote', '--heads', 'origin', 'factory-foreman/7'), '')
})

test('a config committed but not pushed to the default branch still holds the branch back', async () => {
  const { cwd } = repo({ pkg: { devDependencies: { vitest: '5' } } })
  await startIn(cwd, fakeGh().gh)()
  run(cwd, 'add', 'factory-foreman.config.json')
  run(cwd, 'commit', '-q', '-m', 'config, not pushed')
  const result = await startIn(cwd, fakeGh().gh)('7')
  assert.equal(result.code, 2)
  assert.match(result.out, /✓ factory-foreman\.config\.json is there and valid; left as it is\./)
  assert.match(result.out, /✗ main on GitHub has no factory-foreman\.config\.json yet.*push it \(or merge a PR\)/)
  assert.equal(run(cwd, 'branch', '--list', 'factory-foreman/7'), '')
  // An invalid one on GitHub says so.
  run(cwd, 'push', '-q', 'origin', 'HEAD:main')
  const other = join(dirname(cwd), 'other')
  run(dirname(cwd), 'clone', '-q', join(dirname(cwd), 'origin.git'), other)
  writeFileSync(join(other, 'factory-foreman.config.json'), '{ "version": 2 }\n')
  run(other, '-c', 'user.name=ben', '-c', 'user.email=ben@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-am', 'break it')
  run(other, 'push', '-q', 'origin', 'HEAD:main')
  assert.match((await startIn(cwd, fakeGh().gh)('7')).out, /✗ factory-foreman\.config\.json on main on GitHub isn't valid \(\$\.version: must be 1\)\. Fix it there: commit factory-foreman\.config\.json to main and push it/)
})

test('running start again changes nothing and says so', async () => {
  const { cwd } = repo({ pkg: { devDependencies: { jest: '30' } } })
  const go = startIn(cwd, fakeGh().gh)
  await go()
  pushConfig(cwd)
  assert.equal((await go('7')).code, 0)
  const config = readFileSync(join(cwd, 'factory-foreman.config.json'), 'utf8')
  const head = run(cwd, 'rev-parse', 'HEAD')
  const again = await go('7')
  assert.equal(again.code, 0, again.out)
  assert.match(again.out, /✓ factory-foreman\.config\.json is there and valid; left as it is\./)
  assert.match(again.out, /✓ You're on factory-foreman\/7, for #7 "Reading list"\./)
  assert.equal(readFileSync(join(cwd, 'factory-foreman.config.json'), 'utf8'), config)
  assert.equal(run(cwd, 'rev-parse', 'HEAD'), head)
  // From another branch, it switches back to the one there is.
  run(cwd, 'switch', '-q', 'main')
  const back = await go('#7')
  assert.match(back.out, /✓ factory-foreman\/7 is already there, for #7 "Reading list"; you're on it now\./)
  assert.equal(run(cwd, 'branch', '--show-current'), 'factory-foreman/7')
})

test('a repo with no test runner gets the same ✗ on every run', async () => {
  const { cwd } = repo({ pkg: { devDependencies: { vite: '8' } } })
  const first = await startIn(cwd, fakeGh().gh)()
  assert.equal(first.code, 2)
  assert.match(first.out, /✗ Wrote factory-foreman\.config\.json \(npm, no test runner found, vite preview\), but it names no AC tests: set tests\.ac\.files and tests\.ac\.run to the repo's acceptance tests \(https:\/\/.*#slices\)\. Then commit it to the default branch\./)
  const again = await startIn(cwd, fakeGh().gh)()
  assert.equal(again.code, 2)
  assert.match(again.out, /✗ factory-foreman\.config\.json is there, left as it is, but names no AC tests: set tests\.ac\.files and tests\.ac\.run/)
})

test('a workspaces root is read like any package.json: its own runner, or none', () => {
  const root = { private: true, workspaces: [ 'packages/*' ], packageManager: 'pnpm@10', devDependencies: { vitest: '5', typescript: '7' } }
  assert.deepEqual(starterConfig(root, { has: has('pnpm-workspace.yaml', 'pnpm-lock.yaml') }).config, {
    version: 1,
    tests: { ac: { files: [ '**/*.{test,spec}.{ts,tsx,js,jsx,mjs}' ], run: [ 'pnpm', 'exec', 'vitest', 'run' ] } },
    checks: { tiers: { slice: [ { name: 'types', run: [ 'pnpm', 'exec', 'tsc', '--noEmit' ] } ] } },
  })
  assert.equal(starterConfig({ workspaces: [ 'apps/*' ] }, { has: has('yarn.lock') }).found.tests, null)
})

test('uncommitted changes hold the branch back, and it says what to do', async () => {
  const { cwd } = repo({ pkg: { devDependencies: { vitest: '5' } } })
  await startIn(cwd, fakeGh().gh)()
  pushConfig(cwd)
  writeFileSync(join(cwd, 'package.json'), '{"devDependencies":{"vitest":"6"}}')
  writeFileSync(join(cwd, 'notes.txt'), 'mine')
  const result = await startIn(cwd, fakeGh().gh)('7')
  assert.equal(result.code, 2)
  assert.match(result.out, /✗ factory-foreman\/7 wasn't cut or switched to: you have uncommitted changes \(package\.json, notes\.txt\), and they'd go along to it\. Commit them on main, or set them aside with git stash push -u -m "before factory-foreman start 7", then run start again\./)
  assert.equal(run(cwd, 'branch', '--list', 'factory-foreman/7'), '')
  assert.equal(run(cwd, 'branch', '--show-current'), 'main')
})

test('a checkout behind GitHub takes the config from there; a branch only on origin is checked out from it', async () => {
  const { dir, cwd, origin } = repo({ pkg: { devDependencies: { vitest: '5' } } })
  const other = join(dir, 'other')
  run(dir, 'clone', '-q', origin, other)
  writeFileSync(join(other, 'factory-foreman.config.json'), JSON.stringify(starterConfig({ devDependencies: { vitest: '5' } }).config))
  run(other, 'add', '.')
  run(other, '-c', 'user.name=ben', '-c', 'user.email=ben@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'config')
  run(other, 'push', '-q', 'origin', 'HEAD:main')
  run(other, 'push', '-q', 'origin', 'HEAD:refs/heads/factory-foreman/7')
  const result = await startIn(cwd, fakeGh().gh)('7')
  assert.equal(result.code, 0, result.out)
  assert.match(result.out, /✓ factory-foreman\.config\.json isn't in this checkout, but main on GitHub has one, and the issue branch is cut from there\./)
  assert.match(result.out, /✓ factory-foreman\/7 is made from the one on origin, for #7 "Reading list"; you're on it now\./)
  assert.equal(run(cwd, 'rev-parse', 'HEAD'), run(other, 'rev-parse', 'HEAD'))
  assert.equal(run(cwd, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/factory-foreman/7')
})

test('a config on GitHub that gets its AC tests from a preset passes, as the local one would', async () => {
  const { dir, cwd, origin } = repo({ pkg: { name: 'app' } })
  writeFileSync(join(cwd, '.gitignore'), 'node_modules/\n')
  run(cwd, 'add', '.gitignore')
  run(cwd, 'commit', '-q', '-m', 'ignore node_modules')
  run(cwd, 'push', '-q', 'origin', 'main')
  // Someone else pushes a config whose tests.ac comes from the team's preset.
  const other = join(dir, 'other')
  run(dir, 'clone', '-q', origin, other)
  writeFileSync(join(other, 'factory-foreman.config.json'), JSON.stringify({ version: 1, extends: [ 'team-preset' ] }))
  run(other, 'add', '.')
  run(other, '-c', 'user.name=ben', '-c', 'user.email=ben@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'config')
  run(other, 'push', '-q', 'origin', 'HEAD:main')
  // Without the preset installed, it can't be resolved, so it isn't a pass.
  const missing = await startIn(cwd, fakeGh().gh)('7')
  assert.equal(missing.code, 2)
  assert.match(missing.out, /✗ factory-foreman\.config\.json on main on GitHub isn't valid \(extends: can't find team-preset\/preset\.json/)
  assert.equal(run(cwd, 'branch', '--list', 'factory-foreman/7'), '')
  // That run wrote a starter here, with no runner to find; the one on GitHub is the config to use.
  rmSync(join(cwd, 'factory-foreman.config.json'))
  const preset = join(cwd, 'node_modules', 'team-preset')
  mkdirSync(preset, { recursive: true })
  writeFileSync(join(preset, 'package.json'), JSON.stringify({ name: 'team-preset', exports: { './preset.json': './preset.json' } }))
  writeFileSync(join(preset, 'preset.json'), JSON.stringify({ tests: { ac: { files: [ 'e2e/**/*.e2e.ts' ], run: [ 'npx', 'playwright', 'test' ] } } }))
  const result = await startIn(cwd, fakeGh().gh)('7')
  assert.equal(result.code, 0, result.out)
  assert.match(result.out, /✓ main on GitHub has a valid factory-foreman\.config\.json\./)
  assert.match(result.out, /✓ factory-foreman\.config\.json isn't in this checkout, but main on GitHub has one/)
  assert.match(result.out, /✓ factory-foreman\/7 is cut from main/)
})

test('a failed fetch says so and cuts nothing', async () => {
  const { cwd } = repo({ pkg: { devDependencies: { vitest: '5' } } })
  run(cwd, 'remote', 'set-url', 'origin', join(cwd, 'gone.git'))
  const result = await startIn(cwd, fakeGh().gh)('7')
  assert.equal(result.code, 2)
  assert.match(result.out, /✗ Fetching main from origin failed: .+\. Check your connection and your access to origin, then run start again\./)
  assert.equal(run(cwd, 'branch', '--list', 'factory-foreman/7'), '')
})

test('an existing config is never overwritten, even an invalid one', async () => {
  const { cwd } = repo({ pkg: { devDependencies: { vitest: '5' } } })
  const mine = '{ "version": 1, "stackDepth": 2, "tests": { "ac": { "files": ["e2e/**"], "run": ["npx", "playwright", "test"] } } }\n'
  writeFileSync(join(cwd, 'factory-foreman.config.json'), mine)
  assert.match((await startIn(cwd, fakeGh().gh)()).out, /✓ factory-foreman\.config\.json is there and valid; left as it is\./)
  assert.equal(readFileSync(join(cwd, 'factory-foreman.config.json'), 'utf8'), mine)
  const broken = '{ "version": 1, "stackDepth": 0 }\n'
  writeFileSync(join(cwd, 'factory-foreman.config.json'), broken)
  const result = await startIn(cwd, fakeGh().gh)('7')
  assert.equal(result.code, 2)
  assert.match(result.out, /✗ factory-foreman\.config\.json is there but not valid, so it was left as it is\. Fix it: \$\.stackDepth: must be at least 1/)
  assert.match(result.out, /– Skipped: fix the ✗ lines above, then run factory-foreman start 7 again\./)
  assert.equal(readFileSync(join(cwd, 'factory-foreman.config.json'), 'utf8'), broken)
  assert.equal(run(cwd, 'branch', '--show-current'), 'main')
})

test('each failure says what to do, with a link, and exits 2', async () => {
  const { cwd } = repo({ pkg: { devDependencies: { vite: '8', vitest: '5' } } })
  const noGh = await startIn(cwd, fakeGh({ missing: true }).gh)('7')
  assert.equal(noGh.code, 2)
  assert.match(noGh.out, /✗ gh isn't installed\. Install it \(https:\/\/cli\.github\.com\), then run gh auth login\./)
  // The config it wrote, on GitHub, so the issue checks below are reached.
  pushConfig(cwd)

  const out = await startIn(cwd, fakeGh({ loggedIn: false }).gh)()
  assert.match(out.out, /✗ gh isn't signed in\. Run gh auth login \(https:\/\/cli\.github\.com\/manual\/gh_auth_login\), then run this again\./)
  assert.match(out.out, /– Skipped: needs gh signed in\./)

  const noPush = await startIn(cwd, fakeGh({ push: false, installed: false }).gh)()
  assert.equal(noPush.code, 2)
  assert.ok(noPush.out.includes(`✗ @ana can't publish yet: publishing starts a workflow in alexabreu/factory-foreman, which needs write access there. ${PUBLISH_FIX} Why: https://`))
  assert.equal(PUBLISH_FIX, 'Ask the factory-foreman owner to add you as a collaborator on alexabreu/factory-foreman (write access), then accept the invite.')
  assert.match(noPush.out, /\? Can't confirm the factory-foreman App is installed on owner\/sandbox: .* install it on owner\/sandbox \(https:\/\/github\.com\/apps\/my-factory-foreman\/installations\/new\)\./)
  // The config written by an earlier run asks for a preview, so visual work needs agent-browser.
  const noBrowser = await startIn(cwd, fakeGh().gh, { path: pathWith({ agentBrowser: false }) })()
  assert.match(noBrowser.out, /✗ agent-browser isn't installed\. Install agent-browser .* \(https:\/\/github\.com\/vercel-labs\/agent-browser\)/)

  const hidden = await startIn(cwd, fakeGh({ repoSeen: false }).gh)('7')
  assert.match(hidden.out, /✗ @ana can't see owner\/sandbox on GitHub\. Check origin's URL, or ask the repo's owner for access \(https:\/\/github\.com\/owner\/sandbox\)\./)

  const noIssue = await startIn(cwd, fakeGh({ issue: null }).gh)('7')
  assert.match(noIssue.out, /✗ #7 isn't an issue in owner\/sandbox\. Check the number: https:\/\/github\.com\/owner\/sandbox\/issues/)
  const closed = await startIn(cwd, fakeGh({ issue: { number: 7, title: 'Old', state: 'CLOSED' } }).gh)('7')
  assert.match(closed.out, /✗ #7 "Old" is closed\. Reopen it on GitHub/)
  assert.equal(run(cwd, 'branch', '--list', 'factory-foreman/7'), '')
})

test('without a GitHub remote, or outside a repo, it says how to fix it', async () => {
  const { cwd } = repo()
  const noRemote = await startIn(cwd, fakeGh().gh, { env: { FACTORY_FOREMAN_REPO: '' } })()
  assert.match(noRemote.out, /✗ origin \(.*origin\.git\) isn't on github\.com\. Point it at the GitHub repo: git remote set-url origin https:\/\/github\.com\/<owner>\/<repo>\.git \(https:\/\/docs\.github\.com\//)
  run(cwd, 'remote', 'set-url', 'origin', 'git@github.com:owner/elsewhere.git')
  assert.match((await startIn(cwd, fakeGh().gh)()).out, /✗ FACTORY_FOREMAN_REPO is owner\/sandbox, but origin is owner\/elsewhere, and start fetches and branches from origin\. Unset FACTORY_FOREMAN_REPO, or point origin at it: git remote set-url origin https:\/\/github\.com\/owner\/sandbox\.git/)
  run(cwd, 'remote', 'remove', 'origin')
  assert.match((await startIn(cwd, fakeGh().gh, { env: { FACTORY_FOREMAN_REPO: '' } })()).out, /✗ This repo has no origin remote\. Add its GitHub repo: git remote add origin/)
  const outside = base()
  mkdirSync(join(outside, 'plain'))
  // The ceiling keeps git from finding a repo around the temp folder.
  const result = await startIn(join(outside, 'plain'), fakeGh().gh, { env: { GIT_CEILING_DIRECTORIES: outside } })()
  assert.equal(result.code, 2)
  assert.match(result.out, /✗ .*plain isn't in a git repository\. Run factory-foreman start from the repo's folder\./)
})

test('a bad issue number is refused', async () => {
  const { cwd } = repo()
  assert.deepEqual(await startIn(cwd, fakeGh().gh)('seven'), { code: 2, err: 'Refused: "seven" isn\'t an issue number. Run factory-foreman start <issue>, like factory-foreman start 212.' })
})
