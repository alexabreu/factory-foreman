#!/usr/bin/env node
// factory-foreman command line. Each command prints a short summary, or JSON
// with --json. A refusal exits with code 2 and names what is missing; any
// other error exits with code 1.
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { createInterface } from 'node:readline/promises'
import { issueNumber, parseArgs } from './args.mjs'
import { verify } from './approval/verify.mjs'
import { approve } from './commands/approve.mjs'
import { amend, checkpoint } from './commands/checkpoint.mjs'
import { draft } from './commands/draft.mjs'
import { feature } from './commands/feature.mjs'
import { note } from './commands/note.mjs'
import { review } from './commands/review.mjs'
import { slice } from './commands/slice.mjs'
import { start } from './commands/start.mjs'
import { status } from './commands/status.mjs'
import { wireframes } from './commands/wireframes.mjs'
import { loadConfig } from './config/load.mjs'
import { Refusal } from './errors.mjs'
import { PUBLISHER, publishQueue } from './github/publish.mjs'
import { createGitHub, ghRunner, repoFromRemote } from './github/gh.mjs'
import { detectHarness, gitCommonDir, stateDir, worktreeDraftPath } from './state/local.mjs'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

export const COMMANDS = { start, note, draft, wireframes, review, checkpoint, amend, approve, slice, feature, status }

const HELP = `factory-foreman ${version}

  start [<issue>]                      checks gh, the repo, the App and publishing; writes a starter config;
                                       with an issue, cuts factory-foreman/<issue> from the default branch
  note "<text>" [--kind decision|rejected|question] [--why "<text>"] [--considered "<text>"] [--blocking] [--step s] [--slice n]
  note --keep <id> [<id>…] | --drop <id> | --edit <id> ["<text>"] [--why "<text>"] [--considered "<text>"]
  note --extract --transcript <path> [--session <id>] [--event <name>]   (from session hooks)
  draft <shape|design> [--reset]
  wireframes design [--draft <file>]   (renders the issue's wireframes/*.html with agent-browser)
  review <shape|design> [--draft <file>] [--headless]
  review save <shape|design> --findings <file> [--draft <file>]
  checkpoint <shape|design> [--draft <file>]
  amend <shape|design> --reason "<why>" [--draft <file>]
  approve <shape|design> v<N>          (a person: Allow in Claude Code, Approve in Codex, or a terminal)
  approve slice <n>                    approve a slice's head when you can't on GitHub (a person)
  slice open <n>                       cut the slice's branch and draft PR from the approved Design
  slice tests <n> [--save]             brief the AC tests, then freeze them
  slice review <n> | review save <n> --findings <file>
  slice iterate [<n>]                  checks, AC gate, review, show scripts, then push and tag
  slice merge <n>                      a person confirms; the App merges an approved slice whose CI went green later
  slice list
  feature open                         open the feature PR once every slice is merged (or update it)
  status
  verify <record.json> --transcript <session.jsonl>   match a chat approval record to its tool call

Every issue command takes --issue <n>, or reads it from a factory-foreman/<n> branch.
Add --json for machine-readable output.`

const git = (cwd, args) => {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: [ 'ignore', 'pipe', 'ignore' ] }).trim()
  } catch {
    return ''
  }
}

export { repoFromRemote }

// The real context: the target repo in cwd, gh for GitHub, the publish workflow for the App's writes.
export function context({ cwd = process.cwd(), env = process.env, flags = {} } = {}) {
  const once = (fn) => { let value; let done = false; return () => (done ? value : ((done = true), (value = fn()))) }
  const root = once(() => { gitCommonDir(cwd); return git(cwd, [ 'rev-parse', '--show-toplevel' ]) || cwd })
  const issue = once(() => {
    const n = issueNumber(flags, git(cwd, [ 'branch', '--show-current' ]))
    if (!n) throw new Refusal('Which issue? Pass --issue <n>, or work on a factory-foreman/<n> branch.')
    return n
  })
  const config = once(() => loadConfig(root()))
  const made = once(() => {
    const run = ghRunner({ env, cwd })
    const repo = env.FACTORY_FOREMAN_REPO || repoFromRemote(git(cwd, [ 'remote', 'get-url', 'origin' ]))
    if (!repo) throw new Refusal('Can\'t tell the GitHub repo: origin isn\'t a github.com remote. Set FACTORY_FOREMAN_REPO=<owner>/<repo>.')
    return createGitHub({ repo, run, publish: publishQueue({ repo, run }), botLogin: PUBLISHER.bot })
  })
  let connected = null
  const github = () => (connected = made())
  return {
    cwd,
    env,
    harness: detectHarness(env),
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    now: () => new Date(),
    config,
    issue,
    stateDir: once(() => stateDir(cwd, issue())),
    draftPath: (step) => worktreeDraftPath(cwd, issue(), step),
    author: () => git(cwd, [ 'config', 'user.name' ]) || env.USER || 'unknown',
    github,
    // gh itself, for the read-only checks of start.
    gh: once(() => ghRunner({ env, cwd })),
    // Publishes the App's queued writes, if the command used GitHub at all.
    flush: () => connected?.flush(),
    // Runs a command with no shell, collecting its output; stopped after `timeout` ms.
    exec: (argv, { cwd: dir = cwd, env: childEnv = env, input, timeout = 10 * 60_000 } = {}) => new Promise((resolve) => {
      const child = spawn(argv[0], argv.slice(1), { cwd: dir, env: childEnv, stdio: [ input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe' ] })
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => { stderr += `\nstopped after ${timeout / 1000} s`; child.kill('SIGKILL') }, timeout)
      child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d })
      child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d })
      child.on('error', (error) => { clearTimeout(timer); resolve({ code: 127, stdout, stderr: error.message }) })
      child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }) })
      // A child that exits before reading its input closes the pipe; its exit says why.
      if (input !== undefined) child.stdin.on('error', () => {}).end(input)
    }),
    async prompt(question) {
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try {
        return await rl.question(question)
      } finally {
        rl.close()
      }
    },
  }
}

export async function main(argv, makeContext = context) {
  const [ command, ...rest ] = argv
  if (command === '--version' || command === 'version') return { code: 0, out: version }
  if (!command || command === '--help' || command === 'help') return { code: 0, out: HELP }
  const run = COMMANDS[command]
  if (command === 'verify') {
    try { const r = verify(rest); return { code: 0, out: rest.includes('--json') ? JSON.stringify(r.json, null, 2) : r.out } } catch (error) { return { code: error instanceof Refusal ? 2 : 1, err: `${error instanceof Refusal ? 'Refused' : 'Error'}: ${error.message}` } }
  }
  if (command === 'relay') return { code: 1, err: 'Relayed card approvals were removed (D67): the agent runs the command and you tap Allow in Claude Code, or Approve in Codex. Nothing to turn on.' }
  if (!run) return { code: 1, err: `Unknown command "${command}". Run factory-foreman --help.` }
  const args = parseArgs(rest, { booleans: [ 'json', 'blocking', 'reset', 'extract', 'headless', 'save', 'replace' ] })
  try {
    const ctx = makeContext({ flags: args.flags })
    let result
    let failure = null
    try {
      // argv is the whole command, its name included: a chat approval's ticket keeps those words, and the hooks match them.
      result = await run(ctx, { ...args, argv })
    } catch (error) {
      failure = error
    }
    // The App's writes still queued go out with the command, even one that stopped
    // part way, as they would have one by one.
    try {
      await ctx.flush?.()
    } catch (error) {
      if (!failure) failure = error
      else failure.message += ` Publishing the App's writes queued before that failed too: ${error.message}`
    }
    if (failure) throw failure
    return { code: result.code ?? 0, out: args.flags.json ? JSON.stringify(result.json, null, 2) : result.out, ...(result.err ? { err: result.err } : {}) }
  } catch (error) {
    if (error instanceof Refusal) {
      return { code: 2, err: args.flags.json ? JSON.stringify({ refused: error.message, ...error.details }, null, 2) : `Refused: ${error.message}` }
    }
    return { code: 1, err: `Error: ${error.message}` }
  }
}

if (import.meta.main) {
  const { code, out, err } = await main(process.argv.slice(2))
  if (out) process.stdout.write(`${out}\n`)
  if (err) process.stderr.write(`${err}\n`)
  process.exitCode = code
}
