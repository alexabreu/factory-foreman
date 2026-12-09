// factory-foreman relay <on|off> <channel>
// Turns relayed approvals from a channel (a card tapped in the Claude app) on or
// off, in the person's own settings file. Only a person does this: it runs in a
// real terminal, not an agent's shell (the approve guard refuses it there too),
// and asks y/N first. It writes nothing else.
import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { Refusal } from '../errors.mjs'
import { RESERVED, relayChannels, userConfigFile } from '../approval/ask.mjs'
import { claudeRelayPlan, writeClaudeSettings } from '../approval/claude-settings.mjs'
import { agentShell } from '../state/local.mjs'

const ownedBy = (st) => !process.getuid || st.uid === process.getuid()

// The settings folder, made or checked: a real folder of theirs, private to them.
function settingsFolder(dir) {
  let st = null
  try { st = lstatSync(dir) } catch { /* not made yet */ }
  if (!st) mkdirSync(dir, { recursive: true, mode: 0o700 })
  else if (st.isSymbolicLink() || !st.isDirectory() || !ownedBy(st)) throw new Refusal(`${dir} isn't a folder of yours; fix it by hand first.`)
  chmodSync(dir, 0o700)
}

export async function relay(ctx, { positionals }) {
  const [ state, channel ] = positionals
  if (![ 'on', 'off' ].includes(state) || !/^[\w-]{1,40}$/.test(channel ?? '') || RESERVED.has(channel)) {
    throw new Refusal('Name what to turn on or off: factory-foreman relay on claude-app.')
  }
  const blocked = agentShell({ env: ctx.env, isTTY: ctx.isTTY })
  if (blocked) throw new Refusal(`Only a person turns relayed approvals on or off, in their own terminal. Here ${blocked}.`)

  const file = userConfigFile(ctx.env)
  let config = {}
  let st = null
  try { st = lstatSync(file) } catch { /* no settings yet */ }
  if (st) {
    if (!st.isFile()) throw new Refusal(`${file} is a link or not a plain file; fix it by hand first.`)
    try { config = JSON.parse(readFileSync(file, 'utf8')) } catch { throw new Refusal(`${file} isn't valid JSON; fix it by hand first.`) }
    const object = (v) => v && typeof v === 'object' && !Array.isArray(v)
    if (!object(config) || (config.approvals !== undefined && !object(config.approvals))) throw new Refusal(`${file} isn't the settings factory-foreman expects; fix it by hand first.`)
  }
  const list = Array.isArray(config.approvals?.relay) ? config.approvals.relay : []
  const replaces = Array.isArray(config.approvals?.relayReplace) ? config.approvals.relayReplace : []
  // On "already" only when it's in effect: a file others could write is ignored, so it's rewritten.
  // Claude Code's safety check is told too, in the person's own Claude Code settings.
  const claude = claudeRelayPlan(ctx.env, channel, state === 'on')
  const claudeDone = claude.same || claude.why
  // An older opt-in (approve and merge only) is asked again, with what it now covers.
  if (claudeDone && (state === 'on' ? relayChannels(ctx.env, 'replace').includes(channel) : !list.includes(channel) && !replaces.includes(channel))) {
    return { out: `Approvals relayed from ${channel} are already ${state}.${claude.why ? ` Claude Code's settings aren't changed: ${claude.why}.` : ''}`, json: { channel, state, changed: false } }
  }

  const what = state === 'on'
    ? [
        `When you tap Approve on a ${channel} card, an agent will approve a Shape, a Design or a slice, merge a slice, or replace a slice's frozen tests before its build, under your GitHub login.`,
        'Nothing checks the tap itself: the record says the agent relayed it, with the card and when you tapped.',
        claude.why ? `Claude Code's safety check may still stop a relayed tap until you also say so in the chat: ${claude.why}, so it isn't changed.` : claude.same ? null : `So Claude Code's safety check lets a relayed tap through, a rule is added to ${claude.file} (autoMode allow; nothing else changes).`,
        `Turn it off any time with: factory-foreman relay off ${channel}`,
      ].filter(Boolean).join('\n')
    : `Approvals relayed from ${channel} stop; you approve in a terminal again.${claude.settings ? ` Its rule comes out of ${claude.file}.` : ''}`
  let answer = ''
  try { answer = await ctx.prompt(`${what}\nTurn approvals from ${channel} ${state}? [y/N] `) } catch { /* closed input is a no */ }
  if (!/^y(es)?$/i.test(String(answer ?? '').trim())) return { out: 'Nothing changed.', json: { channel, state, changed: false } }

  const toggle = (l) => (state === 'on' ? [ ...l.filter((c) => c !== channel), channel ] : l.filter((c) => c !== channel))
  const next = { ...config, approvals: { ...config.approvals, relay: toggle(list), relayReplace: toggle(replaces) } }
  settingsFolder(dirname(file))
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
  // Read again: Claude Code may have written its settings while the question was open.
  // Only the change the question named: a file fixed or changed meanwhile waits for the next run.
  const now = claude.settings ? claudeRelayPlan(ctx.env, channel, state === 'on') : claude
  if (now.settings) writeClaudeSettings(now)
  return { out: `Approvals relayed from ${channel} are ${state}.${now.why ? ` Claude Code's settings weren't changed: ${now.why}.` : now.settings ? ` ${state === 'on' ? 'Added the rule to' : 'Took the rule out of'} ${now.file}.` : ''}`, json: { channel, state, changed: true, claudeSettings: now.settings ? now.file : null } }
}
