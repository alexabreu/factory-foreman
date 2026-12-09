import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { decide } from '../apm/guard/approve-guard.mjs'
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
  for (const i of [ 0, 1 ]) assert.match(command('PreToolUse', i), /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/apm\/guard\/approve-guard\.mjs"$/)
  for (const event of [ 'PreCompact', 'SessionEnd', 'Stop' ]) assert.match(command(event), /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/apm\/guard\/capture-hook\.mjs"$/)
})

test('the plugin\'s bin runs its own CLI', () => {
  assert.equal(execFileSync(fileURLToPath(new URL('bin/factory-foreman', root)), [ '--version' ], { encoding: 'utf8' }).trim(), version)
})

test('the approve hook runs the plugin\'s own CLI before anything on PATH', () => {
  const plugin = mkdtempSync(join(tmpdir(), 'ff-plugin-'))
  const other = mkdtempSync(join(tmpdir(), 'ff-path-'))
  mkdirSync(join(plugin, 'bin'))
  const cli = '#!/bin/sh\nprintf \'{"summary":"Approve Design v2 on #1","nonce":"%s"}\' "$(printf a%.0s $(seq 32))"\n'
  writeFileSync(join(plugin, 'bin', 'factory-foreman'), cli, { mode: 0o755 })
  writeFileSync(join(other, 'factory-foreman'), cli, { mode: 0o755 })
  const saved = { PATH: process.env.PATH, CLAUDE_PLUGIN_ROOT: process.env.CLAUDE_PLUGIN_ROOT, CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR, FACTORY_FOREMAN_ASKS_DIR: process.env.FACTORY_FOREMAN_ASKS_DIR }
  Object.assign(process.env, { PATH: `${other}:${process.env.PATH}`, CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_PROJECT_DIR: other, FACTORY_FOREMAN_ASKS_DIR: mkdtempSync(join(tmpdir(), 'ff-asks-')) })
  try {
    const out = decide({ session_id: 's', transcript_path: '/t.jsonl', cwd: other, permission_mode: 'default', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'factory-foreman approve design v2' } })
    assert.match(JSON.parse(out.stdout).hookSpecificOutput.updatedInput.command, new RegExp(`^FACTORY_FOREMAN_ASK=a{32} ${join(plugin, 'bin', 'factory-foreman')} approve design v2$`))
  } finally {
    for (const [ k, v ] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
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
