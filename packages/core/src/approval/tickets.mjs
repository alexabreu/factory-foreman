// What the approve hook and the CLI share about chat approvals: where tickets
// are kept, what a nonce looks like, how a word is quoted for a shell, whether a
// person is there to ask, and the environment for what runs outside the sandbox.
// Node's own modules only: the hook imports this from the plugin.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const asksDir = (env = process.env) => env.FACTORY_FOREMAN_ASKS_DIR || join(homedir(), '.factory-foreman', 'asks')
export const NONCE = /^[a-f0-9]{32}$/

// A person's confirmation of a note (D83), one file per confirmation, named by
// the ticket it used up (or a fresh nonce at a terminal). It's kept beside the
// tickets, where the guard keeps the agent from writing, so a keep or edit in
// an issue's log counts only if one of these backs it.
export const receiptsDir = (env = process.env) => join(asksDir(env), 'receipts')
export function readReceipt(env, nonce) {
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) return null
  try { return JSON.parse(readFileSync(join(receiptsDir(env), `${nonce}.json`), 'utf8')) } catch { return null }
}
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

// A session with no person in it: a headless Claude agent (claude -p and the
// SDK set an "sdk-…" entrypoint), CI, or a run an orchestrator marks with
// FACTORY_FOREMAN_NO_PERSON=1 (codex exec sets nothing that interactive Codex
// doesn't). FACTORY_FOREMAN_PERSON=1 says a person is there after all (a
// person running a CI-like shell), except under a headless Claude agent, which
// could set it itself. Notes there are left for a person to confirm.
export function noPersonInLoop(env = process.env) {
  const headless = /^sdk/.test(env.CLAUDE_CODE_ENTRYPOINT ?? '')
  if (headless) return true
  if (env.FACTORY_FOREMAN_PERSON === '1') return false
  return env.FACTORY_FOREMAN_NO_PERSON === '1' || /^(1|true)$/i.test(env.CI ?? '')
}

// An environment without what makes a program load other code: for what the guard runs outside the agent's sandbox.
export const withoutLoaders = (env) => Object.fromEntries(Object.entries(env).filter(([ k ]) => !/^(NODE_OPTIONS|NODE_PATH|NODE_REPL_EXTERNAL_MODULE|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*)$/.test(k)))
