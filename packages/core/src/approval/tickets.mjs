// What the approve hook and the CLI share about chat-approval tickets: where
// they're kept, what a nonce looks like, and how a word is quoted for a shell.
// Node's own modules only: the hook imports this from the plugin.
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const asksDir = (env = process.env) => env.FACTORY_FOREMAN_ASKS_DIR || join(homedir(), '.factory-foreman', 'asks')
export const NONCE = /^[a-f0-9]{32}$/
export const quote = (w) => (/^[\w./=:@%+,-]+$/.test(w) ? w : `'${String(w).replace(/'/g, "'\\''")}'`)

// A short digest: enough to match a record to the person's own chat history, not to read it.
export const digest = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 12)
