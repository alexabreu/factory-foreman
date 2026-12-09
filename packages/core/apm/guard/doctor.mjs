// SessionStart check: in a factory-foreman repo, says what's missing before
// the first command needs it. Silent when all is well or the repo doesn't use
// factory-foreman. Never blocks a session. Zero deps.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const NODE = /^v(\d+)\.(\d+)/
// The CLI's engines: ^22.18.0 || >=24.2.0.
export const nodeOk = (v) => { const m = NODE.exec(v); if (!m) return false; const [ a, b ] = [ Number(m[1]), Number(m[2]) ]; return (a === 22 && b >= 18) || (a === 24 && b >= 2) || a > 24 }

export function problems({ cwd, version = process.version, run = spawnSync } = {}) {
  if (!existsSync(join(cwd, 'factory-foreman.config.json'))) return []
  const out = []
  if (!nodeOk(version)) out.push(`Node ${version} is too old for factory-foreman; it needs 22.18 or later.`)
  const gh = run('gh', [ 'auth', 'token' ], { encoding: 'utf8', timeout: 5000 })
  if (gh.error) out.push('The GitHub CLI (gh) isn\'t installed, and factory-foreman reads and posts through it.')
  else if (gh.status !== 0) out.push('The GitHub CLI isn\'t signed in. Run `gh auth login` in a terminal.')
  return out
}

if (import.meta.main) {
  let input = ''
  process.stdin.setEncoding('utf8').on('data', (c) => { input += c }).on('end', () => {
    try {
      const p = JSON.parse(input || '{}')
      const found = problems({ cwd: p.cwd ?? process.cwd() })
      if (found.length) process.stdout.write(`${JSON.stringify({ systemMessage: `factory-foreman setup: ${found.join(' ')}`, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `factory-foreman isn't ready here: ${found.join(' ')} Tell the person before running factory-foreman commands.` } })}\n`)
    } catch { /* never block a session */ }
  })
}
