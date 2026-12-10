// What the approve hook and the CLI share about chat-approval tickets: where
// they're kept, what a nonce looks like, and how a word is quoted for a shell.
// Node's own modules only: the hook imports this from the plugin.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const asksDir = (env = process.env) => env.FACTORY_FOREMAN_ASKS_DIR || join(homedir(), '.factory-foreman', 'asks')
export const NONCE = /^[a-f0-9]{32}$/
export const quote = (w) => (/^[\w./=:@%+,-]+$/.test(w) ? w : `'${String(w).replace(/'/g, "'\\''")}'`)

// A short digest: enough to match a record to the person's own chat history, not to read it.
export const digest = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 12)

// Whether this module is the script node was started with. import.meta.main is
// undefined before Node 22.18; then compare real paths, since node keeps the
// path it was given (a symlinked plugin folder, say) but resolves the module's.
export const ranDirectly = (meta) => meta.main ?? (() => { try { return realpathSync(process.argv[1]) === fileURLToPath(meta.url) } catch { return false } })()

// The unused tickets in the folder, each with its file; unreadable ones are skipped.
export function openTickets(env = process.env) {
  const dir = asksDir(env)
  let names
  try { names = readdirSync(dir).filter((f) => f.endsWith('.json') && NONCE.test(f.slice(0, -5))) } catch { return [] }
  return names.flatMap((name) => { try { return [ { file: join(dir, name), ...JSON.parse(readFileSync(join(dir, name), 'utf8')) } ] } catch { return [] } })
}
