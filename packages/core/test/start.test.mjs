// factory-foreman start: the starter config from package.json, never
// overwriting, the failure messages (gh faked), and running it twice.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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

test('start writes a starter config, cuts the issue branch from the default branch, and says to draft the Shape', async () => {
  const { cwd } = repo({ pkg: { packageManager: 'pnpm@10', devDependencies: { vitest: '5', vite: '8' } } })
  const { gh, calls } = fakeGh()
  const result = await startIn(cwd, gh)('7')
  assert.equal(result.code, 0, result.out)
  assert.match(result.out, /^factory-foreman start #7\n✓ gh is signed in as @ana\.\n✓ The repo is owner\/sandbox on GitHub; its default branch is main\./)
  assert.match(result.out, /✓ The factory-foreman App has published to owner\/sandbox before/)
  assert.match(result.out, /✓ @ana can publish/)
  assert.match(result.out, /✓ agent-browser is installed/)
  assert.match(result.out, /✓ Wrote factory-foreman\.config\.json \(pnpm, vitest, vite preview\)\. Read it, then commit it to the default branch\./)
  assert.match(result.out, /✓ factory-foreman\/7 is cut from main, for #7 "Reading list"; you're on it now\./)
  assert.match(result.out, /\nNext: draft the Shape \(factory-foreman draft shape\)\.$/)
  assert.equal(run(cwd, 'branch', '--show-current'), 'factory-foreman/7')
  assert.equal(run(cwd, 'rev-parse', 'factory-foreman/7'), run(cwd, 'rev-parse', 'main'))
  assert.equal(loadConfig(cwd).tests.ac.run.join(' '), 'pnpm exec vitest run')
  // Read-only on GitHub, and nothing pushed.
  assert.ok(calls.every((c) => !/-X|POST|PATCH|create|edit/.test(c)), calls.join('\n'))
  assert.equal(run(cwd, 'ls-remote', '--heads', 'origin', 'factory-foreman/7'), '')
})

test('running start again changes nothing and says so', async () => {
  const { cwd } = repo({ pkg: { devDependencies: { jest: '30' } } })
  const go = startIn(cwd, fakeGh().gh)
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

test('an existing config is never overwritten, even an invalid one', async () => {
  const { cwd } = repo({ pkg: { devDependencies: { vitest: '5' } } })
  const mine = '{ "version": 1, "stackDepth": 2 }\n'
  writeFileSync(join(cwd, 'factory-foreman.config.json'), mine)
  assert.match((await startIn(cwd, fakeGh().gh)()).out, /✓ factory-foreman\.config\.json is there and valid; left as it is\./)
  assert.equal(readFileSync(join(cwd, 'factory-foreman.config.json'), 'utf8'), mine)
  const broken = '{ "version": 1, "stackDepth": 0 }\n'
  writeFileSync(join(cwd, 'factory-foreman.config.json'), broken)
  const result = await startIn(cwd, fakeGh().gh)('7')
  assert.equal(result.code, 2)
  assert.match(result.out, /✗ factory-foreman\.config\.json is there but not valid, so it was left as it is\. Fix it: .*stackDepth: must be at least 1/)
  assert.match(result.out, /– Skipped: fix the ✗ lines above, then run factory-foreman start 7 again\./)
  assert.equal(readFileSync(join(cwd, 'factory-foreman.config.json'), 'utf8'), broken)
  assert.equal(run(cwd, 'branch', '--show-current'), 'main')
})

test('each failure says what to do, with a link, and exits 2', async () => {
  const { cwd } = repo({ pkg: { devDependencies: { vite: '8' } } })
  const noGh = await startIn(cwd, fakeGh({ missing: true }).gh)('7')
  assert.equal(noGh.code, 2)
  assert.match(noGh.out, /✗ gh isn't installed\. Install it \(https:\/\/cli\.github\.com\), then run gh auth login\./)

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
  assert.match(noRemote.out, /✗ origin \(.*origin\.git\) isn't on github\.com\. Add its GitHub repo: git remote add origin https:\/\/github\.com\/<owner>\/<repo>\.git \(https:\/\/docs\.github\.com\//)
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
