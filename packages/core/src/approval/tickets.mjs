// What the approve hook and the CLI share about chat-approval tickets: where
// they're kept, what a nonce looks like, and how a word is quoted for a shell.
// Node's own modules only: the hook imports this from the plugin.
import { homedir } from 'node:os'
import { join } from 'node:path'

export const asksDir = (env = process.env) => env.FACTORY_FOREMAN_ASKS_DIR || join(homedir(), '.factory-foreman', 'asks')
export const NONCE = /^[a-f0-9]{32}$/
export const quote = (w) => (/^[\w./=:@%+,-]+$/.test(w) ? w : `'${String(w).replace(/'/g, "'\\''")}'`)
