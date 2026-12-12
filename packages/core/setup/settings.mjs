// The setup file's settings step. It turns on Claude Code's auto-update for factory-foreman's
// marketplace, and takes back what the retired relayed card approvals (D67) added. Each file is
// read once, changed in memory, backed up beside itself once before it's written, and only
// written when something changed. Zero deps: it runs before anything is installed.
//
//   node settings.mjs --repo <owner/repo> [--claude <settings.json>] [--foreman <config.json>]
//   <plugin list --json> | node settings.mjs --lists-plugin
//
// Prints what it did, one line each. Exits 1 if a file couldn't be read, parsed or written.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const RELAY_RULE = 'factory-foreman approvals relayed from '
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// Claude Code's settings: auto-update for the marketplace from this repo, unless an entry of that
// name already points somewhere else, which is the person's to keep.
export function autoUpdate(settings, repo) {
  const source = { source: 'github', repo }
  const known = settings.extraKnownMarketplaces
  const entry = known?.['factory-foreman']
  if (entry && !same(entry.source, source)) return { note: `factory-foreman's marketplace there comes from ${JSON.stringify(entry.source)}, not ${repo}, so auto-update was left as it is` }
  if (entry?.autoUpdate === true) return null
  settings.extraKnownMarketplaces = { ...known, 'factory-foreman': { ...entry, source, autoUpdate: true } }
  return { did: 'turned on auto-update for factory-foreman' }
}

// Claude Code's settings: the auto-mode allow rule `relay on` added.
export function dropRelayRule(settings) {
  const allow = settings.autoMode?.allow
  if (!Array.isArray(allow)) return null
  const rest = allow.filter((r) => !(typeof r === 'string' && r.startsWith(RELAY_RULE)))
  if (rest.length === allow.length) return null
  if (rest.length === 0 || (rest.length === 1 && rest[0] === '$defaults')) delete settings.autoMode.allow
  else settings.autoMode.allow = rest
  if (!Object.keys(settings.autoMode).length) delete settings.autoMode
  return { did: 'took out the old relayed-approval rule' }
}

// factory-foreman's own config: the relay settings.
export function dropRelaySetting(config) {
  const approvals = config.approvals
  if (!approvals || (approvals.relay === undefined && approvals.relayReplace === undefined)) return null
  delete approvals.relay
  delete approvals.relayReplace
  if (!Object.keys(approvals).length) delete config.approvals
  return { did: 'took out the old relay setting' }
}

// Applies the changes to one JSON file. A missing file starts empty (its folder is made);
// a file that isn't plain JSON (comments included) is refused, not rewritten.
export function editFile(file, changes, log = console.log) {
  const exists = existsSync(file)
  const text = exists ? readFileSync(file, 'utf8') : '{}'
  let data
  try { data = JSON.parse(text) } catch { throw new Error(`${file} isn't plain JSON (comments aren't supported), so it was left alone. Make the change by hand, or fix the file and run setup again.`) }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file} isn't a JSON object, so it was left alone.`)
  const results = changes.map((change) => change(data)).filter(Boolean)
  for (const r of results) if (r.note) log(`  Note: ${r.note} (${file}).`)
  const did = results.filter((r) => r.did).map((r) => r.did)
  if (!did.length) return false
  mkdirSync(dirname(file), { recursive: true })
  if (exists) writeFileSync(`${file}.factory-foreman-backup`, text)
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`)
  log(`  In ${file}: ${did.join('; ')}${exists ? ' (backup beside it)' : ''}.`)
  return true
}

// Whether an app's plugin list (its JSON output, any shape) names factory-foreman: a string id or
// name, anywhere in it, that starts with "factory-foreman". Output that doesn't parse names nothing.
export function listsPlugin(text) {
  let data
  try { data = JSON.parse(text) } catch { return false }
  const names = (v) => v !== null && typeof v === 'object' && (Array.isArray(v)
    ? v.some(names)
    : [ v.id, v.name ].some((s) => typeof s === 'string' && s.startsWith('factory-foreman')) || Object.values(v).some(names))
  return names(data)
}

export function main(argv, log = console.log) {
  const flag = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined }
  const repo = flag('repo')
  if (!repo) throw new Error('settings.mjs needs --repo <owner/repo>.')
  let ok = true
  const run = (file, changes) => {
    if (!file) return
    try { editFile(file, changes, log) } catch (error) { ok = false; log(`  ${error.message}`) }
  }
  run(flag('claude'), [ (s) => autoUpdate(s, repo), dropRelayRule ])
  run(flag('foreman'), [ dropRelaySetting ])
  return ok
}

const direct = import.meta.main ?? (() => { try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) } catch { return false } })()
if (direct && process.argv[2] === '--lists-plugin') {
  // The plugin list's JSON on stdin; exits 0 when it names factory-foreman.
  let text = ''
  process.stdin.setEncoding('utf8').on('data', (c) => { text += c }).on('end', () => { process.exitCode = listsPlugin(text) ? 0 : 1 })
} else if (direct) {
  try { process.exitCode = main(process.argv.slice(2)) ? 0 : 1 } catch (error) { console.log(`  ${error.message}`); process.exitCode = 1 }
}
