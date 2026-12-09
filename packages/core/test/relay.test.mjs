import assert from 'node:assert/strict'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { relay } from '../src/commands/relay.mjs'
import { relayChannels } from '../src/approval/ask.mjs'
import { relayRule } from '../src/approval/claude-settings.mjs'
import { main } from '../src/cli.mjs'

const person = (home, answer, { env = {}, isTTY = true } = {}) => {
  const asked = []
  return { asked, ctx: { env: { FACTORY_FOREMAN_USER_DIR: home, CLAUDE_CONFIG_DIR: `${home}-claude`, ...env }, isTTY, prompt: async (q) => { asked.push(q); return answer } } }
}

test('relay on: a person in their own terminal turns a channel on after y; the file is theirs alone and keeps their other settings', async () => {
  const home = join(mkdtempSync(join(tmpdir(), 'ff-relay-')), 'settings')
  const no = person(home, 'n')
  assert.equal((await relay(no.ctx, { positionals: [ 'on', 'claude-app' ] })).out, 'Nothing changed.')
  assert.deepEqual(relayChannels(no.ctx.env), [])
  const yes = person(home, 'y')
  assert.match((await relay(yes.ctx, { positionals: [ 'on', 'claude-app' ] })).out, /^Approvals relayed from claude-app are on\. Added the rule to .*settings\.json\.$/)
  assert.match(yes.asked[0], /tap Approve on a claude-app card, an agent will approve a Shape, a Design or a slice, merge a slice, or replace a slice.s frozen tests before its build, under your GitHub login/)
  assert.match(yes.asked[0], /Nothing checks the tap itself/)
  assert.match(yes.asked[0], /factory-foreman relay off claude-app/)
  assert.deepEqual(readdirSync(home), [ 'config.json' ])
  assert.deepEqual(relayChannels(yes.ctx.env), [ 'claude-app' ])
  assert.equal(lstatSync(join(home, 'config.json')).mode & 0o777, 0o600)
  assert.equal(lstatSync(home).mode & 0o777, 0o700)
  // Already on: nothing is asked.
  const again = person(home, 'y')
  assert.match((await relay(again.ctx, { positionals: [ 'on', 'claude-app' ] })).out, /already on/)
  assert.equal(again.asked.length, 0)
  // An opt-in from before it covered replacing tests is asked again, and then covers it.
  writeFileSync(join(home, 'config.json'), JSON.stringify({ approvals: { relay: [ 'claude-app' ] } }), { mode: 0o600 })
  assert.deepEqual(relayChannels(again.ctx.env, 'replace'), [])
  const renew = person(home, 'y')
  assert.equal((await relay(renew.ctx, { positionals: [ 'on', 'claude-app' ] })).out, 'Approvals relayed from claude-app are on.')
  assert.match(renew.asked[0], /replace a slice.s frozen tests/)
  assert.deepEqual(relayChannels(renew.ctx.env, 'replace'), [ 'claude-app' ])
  // Other settings survive, and off removes only that channel.
  writeFileSync(join(home, 'config.json'), JSON.stringify({ other: 1, approvals: { relay: [ 'claude-app', 'slack' ], x: true } }))
  await relay(person(home, 'yes').ctx, { positionals: [ 'off', 'claude-app' ] })
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')), { other: 1, approvals: { relay: [ 'slack' ], relayReplace: [], x: true } })
  // Off also clears a replace opt-in left without its channel.
  writeFileSync(join(home, 'config.json'), JSON.stringify({ approvals: { relay: [], relayReplace: [ 'claude-app' ] } }), { mode: 0o600 })
  assert.equal((await relay(person(home, 'y').ctx, { positionals: [ 'off', 'claude-app' ] })).out, 'Approvals relayed from claude-app are off.')
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).approvals.relayReplace, [])
})

test('relay refuses an agent\'s shell, no terminal, a reserved or bad channel name, and a settings file it can\'t trust', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ff-relay-'))
  await assert.rejects(relay(person(root, 'y', { env: { CLAUDECODE: '1' } }).ctx, { positionals: [ 'on', 'claude-app' ] }), /Only a person .* this is Claude Code's shell/)
  await assert.rejects(relay(person(root, 'y', { isTTY: false }).ctx, { positionals: [ 'on', 'claude-app' ] }), /there is no interactive terminal/)
  await assert.rejects(relay(person(root, 'y').ctx, { positionals: [ 'on', 'terminal' ] }), /Name what to turn on or off/)
  await assert.rejects(relay(person(root, 'y').ctx, { positionals: [ 'maybe', 'claude-app' ] }), /Name what to turn on or off/)
  writeFileSync(join(root, 'real.json'), '{}')
  symlinkSync(join(root, 'real.json'), join(root, 'config.json'))
  await assert.rejects(relay(person(root, 'y').ctx, { positionals: [ 'on', 'claude-app' ] }), /is a link or not a plain file/)
  const bad = mkdtempSync(join(tmpdir(), 'ff-relay-'))
  writeFileSync(join(bad, 'config.json'), '[1]')
  await assert.rejects(relay(person(bad, 'y').ctx, { positionals: [ 'on', 'claude-app' ] }), /isn't the settings factory-foreman expects/)
})

test('relay on mends what would be ignored: a settings file others can write, and a loose folder; closed input is a no', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ff-relay-'))
  chmodSync(home, 0o755)
  writeFileSync(join(home, 'config.json'), JSON.stringify({ approvals: { relay: [ 'claude-app' ] } }))
  chmodSync(join(home, 'config.json'), 0o664)
  assert.deepEqual(relayChannels({ FACTORY_FOREMAN_USER_DIR: home }), [])
  const closed = { env: { FACTORY_FOREMAN_USER_DIR: home, CLAUDE_CONFIG_DIR: `${home}-claude` }, isTTY: true, prompt: async () => { throw new Error('closed') } }
  assert.equal((await relay(closed, { positionals: [ 'on', 'claude-app' ] })).out, 'Nothing changed.')
  const yes = person(home, 'y')
  assert.match((await relay(yes.ctx, { positionals: [ 'on', 'claude-app' ] })).out, /^Approvals relayed from claude-app are on\. Added the rule to .*settings\.json\.$/)
  assert.deepEqual(relayChannels(yes.ctx.env), [ 'claude-app' ])
  assert.equal(lstatSync(join(home, 'config.json')).mode & 0o777, 0o600)
  assert.equal(lstatSync(home).mode & 0o777, 0o700)
  // A settings folder that's a link isn't used.
  const root = mkdtempSync(join(tmpdir(), 'ff-relay-'))
  mkdirSync(join(root, 'real'))
  symlinkSync(join(root, 'real'), join(root, 'linked'))
  await assert.rejects(relay(person(join(root, 'linked'), 'y').ctx, { positionals: [ 'on', 'claude-app' ] }), /isn't a folder of yours/)
  // Nor settings whose approvals aren't an object.
  const odd = mkdtempSync(join(tmpdir(), 'ff-relay-'))
  writeFileSync(join(odd, 'config.json'), JSON.stringify({ approvals: 'yes' }))
  await assert.rejects(relay(person(odd, 'y').ctx, { positionals: [ 'on', 'claude-app' ] }), /isn't the settings factory-foreman expects/)
})

test('relay is a command, and refuses Codex\'s shell too', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ff-relay-'))
  await assert.rejects(relay(person(home, 'y', { env: { CODEX_SANDBOX: 'seatbelt' } }).ctx, { positionals: [ 'on', 'claude-app' ] }), /Codex's shell/)
  const got = await main([ 'relay', 'on', 'claude-app' ], () => person(home, 'n').ctx)
  assert.deepEqual([ got.code, got.out ], [ 0, 'Nothing changed.' ])
})

test('relay on adds one rule to Claude Code\'s own settings, keeping the rest; off takes it out; a file it can\'t trust is left alone', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ff-relay-'))
  const claude = join(`${home}-claude`, 'settings.json')
  mkdirSync(`${home}-claude`)
  writeFileSync(claude, JSON.stringify({ model: 'x', autoMode: { allow: [ 'Pushing to my fork is fine' ], soft_deny: [ '$defaults' ] } }))
  const yes = person(home, 'y')
  const on = await relay(yes.ctx, { positionals: [ 'on', 'claude-app' ] })
  assert.equal(on.json.claudeSettings, claude)
  assert.match(yes.asked[0], /a rule is added to .*settings\.json \(autoMode allow; nothing else changes\)/)
  assert.deepEqual(JSON.parse(readFileSync(claude, 'utf8')), { model: 'x', autoMode: { allow: [ 'Pushing to my fork is fine', relayRule('claude-app') ], soft_deny: [ '$defaults' ] } })
  // Already on everywhere: nothing is asked. With the rule gone, it's asked again.
  assert.match((await relay(person(home, 'y').ctx, { positionals: [ 'on', 'claude-app' ] })).out, /already on/)
  writeFileSync(claude, JSON.stringify({ autoMode: { allow: [ '$defaults', 'factory-foreman approvals relayed from claude-app: older words' ] } }))
  const renew = person(home, 'y')
  assert.match((await relay(renew.ctx, { positionals: [ 'on', 'claude-app' ] })).out, /^Approvals relayed from claude-app are on\. Added the rule to .*settings\.json\.$/)
  assert.deepEqual(JSON.parse(readFileSync(claude, 'utf8')).autoMode.allow, [ '$defaults', relayRule('claude-app') ])
  // With no allow list, Claude Code's own entries stay in force alongside the rule.
  writeFileSync(claude, JSON.stringify({ autoMode: { soft_deny: [ 'x' ] } }))
  await relay(person(home, 'y').ctx, { positionals: [ 'on', 'claude-app' ] })
  assert.deepEqual(JSON.parse(readFileSync(claude, 'utf8')).autoMode, { soft_deny: [ 'x' ], allow: [ '$defaults', relayRule('claude-app') ] })
  // What Claude Code writes while the question is open is kept.
  const racing = person(home, 'y')
  racing.ctx.prompt = async () => { writeFileSync(claude, JSON.stringify({ theme: 'dark', autoMode: { allow: [ '$defaults' ] } })); return 'y' }
  writeFileSync(claude, JSON.stringify({ autoMode: { allow: [ '$defaults' ] } }))
  await relay(racing.ctx, { positionals: [ 'on', 'claude-app' ] })
  assert.deepEqual(JSON.parse(readFileSync(claude, 'utf8')), { theme: 'dark', autoMode: { allow: [ '$defaults', relayRule('claude-app') ] } })
  const off = person(home, 'y')
  assert.match((await relay(off.ctx, { positionals: [ 'off', 'claude-app' ] })).out, /are off\. Took the rule out of .*settings\.json\.$/)
  assert.match(off.asked[0], /Its rule comes out of/)
  assert.deepEqual(JSON.parse(readFileSync(claude, 'utf8')).autoMode.allow, [ '$defaults' ])
  // Settings that aren't valid JSON aren't touched; the relay still turns on, and says so.
  writeFileSync(claude, '{ not json')
  const bad = person(home, 'y')
  const out = (await relay(bad.ctx, { positionals: [ 'on', 'claude-app' ] })).out
  assert.match(bad.asked[0], /may still stop a relayed tap .* isn't valid JSON, so it isn't changed/)
  assert.match(out, /are on\. Claude Code's settings weren't changed: .* isn't valid JSON/)
  assert.equal(readFileSync(claude, 'utf8'), '{ not json')
  assert.deepEqual(relayChannels(bad.ctx.env, 'replace'), [ 'claude-app' ])
  assert.match((await relay(person(home, 'y').ctx, { positionals: [ 'on', 'claude-app' ] })).out, /already on\. Claude Code's settings aren't changed: .* isn't valid JSON/)
  assert.match(relayRule('claude-app'), /never count as a tap/)
  // A file fixed while the question was open isn't changed: the question said it wouldn't be.
  const fixing = person(home, 'y')
  fixing.ctx.prompt = async () => { writeFileSync(claude, '{}'); return 'y' }
  await relay(person(home, 'y').ctx, { positionals: [ 'off', 'claude-app' ] })
  writeFileSync(claude, '{ not json')
  await relay(fixing.ctx, { positionals: [ 'on', 'claude-app' ] })
  assert.equal(readFileSync(claude, 'utf8'), '{}')
  assert.doesNotMatch(relayRule('claude-app'), /checks the flags against/)
})
