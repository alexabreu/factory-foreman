import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { nodeOk, problems } from '../apm/guard/doctor.mjs'

const root = new URL('../', import.meta.url)
const json = (path) => JSON.parse(readFileSync(new URL(path, root), 'utf8'))
const { version } = json('package.json')

test('the Claude Code plugin: its manifest names files that exist, and the repo\'s marketplace lists it', () => {
  const plugin = json('.claude-plugin/plugin.json')
  assert.equal(plugin.name, 'factory-foreman')
  assert.equal(plugin.version, version)
  for (const path of [ plugin.skills, plugin.hooks, ...plugin.agents ]) assert.ok(path.startsWith('./') && existsSync(new URL(path, root)), path)
  assert.equal(plugin.agents.length, 6)
  const market = JSON.parse(readFileSync(new URL('../../../.claude-plugin/marketplace.json', import.meta.url), 'utf8'))
  assert.deepEqual(market.plugins.map((p) => [ p.name, p.source ]), [ [ 'factory-foreman', './packages/core' ] ])
})

test('the plugin\'s hooks run its own guard, capture and setup check, by the plugin root', () => {
  const hooks = json('hooks/claude.json').hooks
  const command = (event, i = 0) => hooks[event][i].hooks[0].command
  assert.match(command('SessionStart'), /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/apm\/guard\/doctor\.mjs"$/)
  assert.equal(hooks.PreToolUse[0].matcher, 'Bash')
  for (const i of [ 0, 1 ]) assert.match(command('PreToolUse', i), /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/apm\/guard\/approve-guard\.mjs" --harness claude$/)
  for (const event of [ 'PreCompact', 'SessionEnd', 'Stop' ]) assert.match(command(event), /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/apm\/guard\/capture-hook\.mjs"$/)
})

test('the Codex plugin: the same plugin folder, its own manifest and hooks, and the rule its setup installs', () => {
  const plugin = json('.codex-plugin/plugin.json')
  const claude = json('.claude-plugin/plugin.json')
  assert.deepEqual([ plugin.name, plugin.version, plugin.skills ], [ claude.name, version, claude.skills ])
  for (const path of [ plugin.skills, plugin.hooks ]) assert.ok(path.startsWith('./') && existsSync(new URL(path, root)), path)
  const hooks = json(plugin.hooks).hooks
  const command = (event, i = 0) => hooks[event][i].hooks[0].command
  assert.match(command('SessionStart'), /^node "\$\{PLUGIN_ROOT\}\/apm\/guard\/doctor\.mjs"$/)
  // The guard sees every shell command and file edit, and Codex's approval prompt for shell commands.
  assert.deepEqual([ hooks.PreToolUse[0].matcher, hooks.PreToolUse[1].matcher, hooks.PermissionRequest[0].matcher ], [ 'Bash', 'apply_patch|Edit|Write', 'Bash' ])
  for (const [ event, i ] of [ [ 'PreToolUse', 0 ], [ 'PreToolUse', 1 ], [ 'PermissionRequest', 0 ] ]) assert.match(command(event, i), /^node "\$\{PLUGIN_ROOT\}\/apm\/guard\/approve-guard\.mjs" --harness codex$/)
  assert.match(command('Stop'), /^node "\$\{PLUGIN_ROOT\}\/apm\/guard\/capture-hook\.mjs"$/)
  // The rule makes Codex ask about exactly the commands the hooks check, in each form they accept.
  const rules = readFileSync(new URL('codex/factory-foreman.rules', root), 'utf8')
  const patterns = [ ...rules.matchAll(/pattern = (\[.*\]),/g) ].map((m) => JSON.parse(m[1]).join(' '))
  assert.deepEqual(patterns.sort(), [ 'approve', 'slice merge', 'slice tests --replace' ].flatMap((t) => [ 'factory-foreman', 'npx factory-foreman', 'pnpm exec factory-foreman' ].map((h) => `${h} ${t}`)).sort())
  assert.ok([ ...rules.matchAll(/decision = "(\w+)"/g) ].every((m) => m[1] === 'prompt'))
})

// Where Codex is installed, Codex itself reads the rule (and checks each rule's match examples as it loads).
test('Codex reads the rule: it asks about approvals, merges and test replacements, and nothing else', { skip: !spawnSync('codex', [ '--version' ]).stdout?.length && 'Codex isn\'t installed' }, () => {
  const check = (...command) => JSON.parse(execFileSync('codex', [ 'execpolicy', 'check', '--rules', fileURLToPath(new URL('codex/factory-foreman.rules', root)), '--', ...command ], { encoding: 'utf8' })).decision ?? null
  assert.equal(check('factory-foreman', 'approve', 'slice', '2', '--issue', '7'), 'prompt')
  assert.equal(check('pnpm', 'exec', 'factory-foreman', 'slice', 'tests', '--replace', '2'), 'prompt')
  assert.equal(check('npx', 'factory-foreman', 'slice', 'merge', '2'), 'prompt')
  assert.equal(check('factory-foreman', 'slice', 'tests', '2', '--save'), null)
  assert.equal(check('factory-foreman', 'show'), null)
})

test('the plugin\'s bin runs its own CLI', () => {
  assert.equal(execFileSync(fileURLToPath(new URL('bin/factory-foreman', root)), [ '--version' ], { encoding: 'utf8' }).trim(), version)
})

test('the setup check speaks only in a factory-foreman repo, and names what\'s missing', () => {
  const repo = mkdtempSync(join(tmpdir(), 'ff-repo-'))
  const gh = (status, error) => () => ({ status, error })
  assert.deepEqual(problems({ cwd: repo, version: 'v18.0.0', run: gh(1) }), [])
  writeFileSync(join(repo, 'factory-foreman.config.json'), '{}')
  assert.deepEqual(problems({ cwd: repo, version: 'v24.3.0', run: gh(0) }), [])
  const found = problems({ cwd: repo, version: 'v22.1.0', run: gh(1) })
  assert.match(found[0], /Node v22\.1\.0 is too old/)
  assert.match(found[1], /isn't signed in/)
  assert.match(problems({ cwd: repo, version: 'v24.3.0', run: gh(null, new Error('ENOENT')) })[0], /isn't installed/)
  assert.deepEqual([ 'v22.18.0', 'v22.20.1', 'v24.2.0', 'v26.0.0', 'v22.17.9', 'v24.1.0', 'v23.9.0', 'x' ].map(nodeOk), [ true, true, true, true, false, false, false, false ])
  // As a hook: silent when all is well, and never fails on bad input.
  const hook = fileURLToPath(new URL('apm/guard/doctor.mjs', root))
  for (const input of [ '', 'not json', '{}' ]) execFileSync(process.execPath, [ hook ], { input })
})

test('the setup file: executable, parses, and installs from this repo\'s marketplace with auto-update on', { skip: process.platform === 'win32' && 'a macOS file' }, () => {
  const file = fileURLToPath(new URL('../../../setup/Set up factory-foreman.command', import.meta.url))
  assert.ok(statSync(file).mode & 0o100, 'executable')
  execFileSync('bash', [ '-n', file ])
  if (spawnSync('zsh', [ '--version' ]).status === 0) execFileSync('zsh', [ '-n', file ])
  const text = readFileSync(file, 'utf8')
  assert.match(text, /^REPO=alexabreu\/factory-foreman$/m)
  assert.match(text, /plugin marketplace add "\$REPO"/)
  assert.match(text, /repo: 'alexabreu\/factory-foreman' \}, autoUpdate: true/)
})
