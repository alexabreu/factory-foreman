import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { main } from '../setup/settings.mjs'

const REPO = 'alexabreu/factory-foreman'
const helper = fileURLToPath(new URL('../setup/settings.mjs', import.meta.url))
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const run = (args) => { const lines = []; const ok = main([ '--repo', REPO, ...args ], (l) => lines.push(l)); return { ok, out: lines.join('\n') } }
const temp = () => mkdtempSync(join(tmpdir(), 'ff-setup-'))

test('the setup file: executable, parses, and hands this repo to the settings helper', { skip: process.platform === 'win32' && 'a macOS file' }, () => {
  const file = fileURLToPath(new URL('../../../setup/Set up factory-foreman.command', import.meta.url))
  assert.ok(statSync(file).mode & 0o100, 'executable')
  if (spawnSync('zsh', [ '--version' ]).status === 0) execFileSync('zsh', [ '-n', file ])
  const text = readFileSync(file, 'utf8')
  assert.match(text, /^REPO=alexabreu\/factory-foreman$/m)
  assert.match(text, /plugin marketplace add "\$REPO"/)
  assert.doesNotMatch(text, /marketplace remove/)
  assert.match(text, /args=\(--repo "\$REPO"/)
})

test('a missing settings file: its folder is made, auto-update is on, and there\'s no backup', () => {
  const file = join(temp(), 'claude', 'settings.json')
  assert.equal(run([ '--claude', file ]).ok, true)
  assert.deepEqual(read(file), { extraKnownMarketplaces: { 'factory-foreman': { source: { source: 'github', repo: REPO }, autoUpdate: true } } })
  assert.equal(existsSync(`${file}.factory-foreman-backup`), false)
})

test('two edits to one file: one write, one backup of the original, other keys kept; a second run changes nothing', () => {
  const file = join(temp(), 'settings.json')
  const before = { theme: 'dark', autoMode: { allow: [ '$defaults', `factory-foreman approvals relayed from claude-app`, 'mine' ] }, extraKnownMarketplaces: { other: { source: { source: 'github', repo: 'a/b' } } } }
  writeFileSync(file, JSON.stringify(before))
  const { ok, out } = run([ '--claude', file ])
  assert.equal(ok, true)
  assert.match(out, /turned on auto-update for factory-foreman; took out the old relayed-approval rule \(backup beside it\)/)
  const after = read(file)
  assert.equal(after.theme, 'dark')
  assert.deepEqual(after.autoMode, { allow: [ '$defaults', 'mine' ] })
  assert.deepEqual(Object.keys(after.extraKnownMarketplaces), [ 'other', 'factory-foreman' ])
  assert.deepEqual(JSON.parse(readFileSync(`${file}.factory-foreman-backup`, 'utf8')), before)
  const text = readFileSync(file, 'utf8')
  assert.deepEqual(run([ '--claude', file ]), { ok: true, out: '' })
  assert.equal(readFileSync(file, 'utf8'), text)
  assert.deepEqual(JSON.parse(readFileSync(`${file}.factory-foreman-backup`, 'utf8')), before)
})

test('a factory-foreman marketplace from somewhere else is left alone, with a note', () => {
  const file = join(temp(), 'settings.json')
  const before = { extraKnownMarketplaces: { 'factory-foreman': { source: { source: 'directory', path: '/src/ff' } } } }
  writeFileSync(file, JSON.stringify(before))
  const { ok, out } = run([ '--claude', file ])
  assert.equal(ok, true)
  assert.match(out, /Note: .*not alexabreu\/factory-foreman, so auto-update was left as it is/)
  assert.deepEqual(read(file), before)
})

test('a file with comments is refused, untouched, and the run fails', () => {
  const file = join(temp(), 'settings.json')
  const text = '{\n  // mine\n  "theme": "dark"\n}\n'
  writeFileSync(file, text)
  const { ok, out } = run([ '--claude', file ])
  assert.equal(ok, false)
  assert.match(out, /isn't plain JSON \(comments aren't supported\), so it was left alone/)
  assert.equal(readFileSync(file, 'utf8'), text)
  assert.equal(existsSync(`${file}.factory-foreman-backup`), false)
})

test('the relay setting goes from factory-foreman\'s config; without --claude, Claude Code\'s settings aren\'t touched', () => {
  const dir = temp()
  const config = join(dir, 'config.json')
  writeFileSync(config, JSON.stringify({ approvals: { relay: [ 'claude-app' ] }, keep: 1 }))
  const r = spawnSync(process.execPath, [ helper, '--repo', REPO, '--foreman', config ], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout)
  assert.deepEqual(read(config), { keep: 1 })
  assert.equal(existsSync(join(dir, 'settings.json')), false)
  assert.equal(spawnSync(process.execPath, [ helper ], { encoding: 'utf8' }).status, 1)
})
