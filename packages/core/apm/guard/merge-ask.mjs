// Merging a pull request on the person's Allow, in a Claude Code chat (D75).
// The guard refuses an agent's merges; when the agent runs one merge in one
// fixed shape, this asks the person instead:
//
//   gh pr merge <n> -R <owner>/<repo> --match-head-commit <sha> --squash|--merge|--rebase [--delete-branch]
//
// Any other flag, word, character or shell syntax is refused. The hook looks
// the pull request up on GitHub and shows what it is; the Allow runs gh from a
// fixed place with exactly those words, and GitHub refuses it if the head moved.
// The base isn't held: a PR retargeted after the prompt merges into its new base.
// factory-foreman's own branches aren't merged this way: slices go through
// `factory-foreman approve slice`, which checks the approved head and CI (D68),
// and the feature branch through the repo's normal review (D44).
import { spawnSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { noPersonInLoop, quote, withoutLoaders } from '../../src/approval/tickets.mjs'

const REPO = /^[\w.-]+\/[\w.-]+$/
const NUM = /^[1-9]\d{0,9}$/
const SHA = /^[0-9a-f]{40}$/
// gh from the usual install places, never PATH: this runs outside the agent's sandbox.
const GH = [ '/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh' ]
const STYLES = { '--squash': 'squash', '-s': 'squash', '--merge': 'merge', '-m': 'merge', '--rebase': 'rebase', '-r': 'rebase' }
export const MERGE_SHAPE = 'To be asked about a merge in the chat, run exactly `gh pr merge <n> -R <owner>/<repo> --match-head-commit <full sha> --squash|--merge|--rebase [--delete-branch]` as one plain command, with no other flags.'

// `--flag=value` as two words.
const split = (words) => words.flatMap((w) => (/^--[\w-]+=/.test(w) ? [ w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1) ] : [ w ]))

// The merge a command asks for, or null unless it has exactly the shape above.
// The Allow's own rewrite, gh by its fixed path, reads the same if Claude Code checks it again.
export function mergeTarget(words) {
  if (!(words?.[0] === 'gh' || GH.includes(words?.[0])) || words[1] !== 'pr' || words[2] !== 'merge') return null
  const w = split(words)
  const out = {}
  for (let i = 3; i < w.length; i++) {
    const [ a, v ] = [ w[i], w[i + 1] ]
    if ((a === '-R' || a === '--repo') && !out.repo && REPO.test(v ?? '')) { out.repo = v; i++ } else if (a === '--match-head-commit' && !out.sha && SHA.test(v ?? '')) { out.sha = v; i++ } else if (STYLES[a] && !out.style) out.style = STYLES[a]
    else if ((a === '-d' || a === '--delete-branch') && !out.deleteBranch) out.deleteBranch = true
    else if (NUM.test(a) && !out.n) out.n = a
    else return null
  }
  return out.repo && out.n && out.sha && out.style ? out : null
}

const findGh = () => GH.find((p) => { try { accessSync(p, constants.X_OK); return true } catch { return false } })
// Settings in the hook's environment that could send the lookup and the merge to different places. The merge runs
// in the Bash tool's shell, which may load more from the person's profile; GitHub's head check still holds it.
const ELSEWHERE = [ 'GH_HOST', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy' ]
// Text from GitHub on one short line: no control, format or separator characters, no runs of spaces.
const oneLine = (s, max = 100) => String(s ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
// GitHub's merge states a merge goes through in without overriding protection.
const MERGEABLE = [ 'CLEAN', 'HAS_HOOKS', 'UNSTABLE' ]

// The chat's answer for a merge the guard refused: { ask } or { refuse }.
export function mergeDecision(payload, command, words, { env = process.env, run = spawnSync, gh = findGh() } = {}) {
  // Printable ASCII only, and nothing a shell would expand: the words the guard read are the words that run.
  if (/[^\x20-\x7e]/.test(command) || /[*?[\]{}~]/.test(command)) return { refuse: MERGE_SHAPE }
  const target = mergeTarget(words)
  if (!target) return { refuse: MERGE_SHAPE }
  if (noPersonInLoop(env)) return { refuse: 'This session has no person in it to ask, so it can\'t merge. A person merges it on GitHub; a slice merges when a person approves it with factory-foreman approve slice.' }
  const set = ELSEWHERE.filter((k) => env[k])
  if (set.length) return { refuse: `${set.join(', ')} ${set.length > 1 ? 'are' : 'is'} set, so what the prompt shows might not be what merges. Merge it on GitHub.` }
  if (!gh) return { refuse: 'The guard can\'t find gh where it\'s usually installed, so it can\'t show you the pull request. Merge it on GitHub.' }
  const view = run(gh, [ 'pr', 'view', target.n, '-R', target.repo, '--json', 'title,state,isDraft,headRefName,headRefOid,baseRefName,mergeStateStatus,isCrossRepository,headRepositoryOwner' ], { cwd: payload.cwd, env: withoutLoaders(env), encoding: 'utf8', timeout: 20_000, shell: false })
  let pr
  try { pr = JSON.parse(view.stdout) } catch { return { refuse: `GitHub didn't say what ${target.repo}#${target.n} is, so you can't be asked about it: ${oneLine(view.stderr || view.error?.message, 200)}` } }
  const ref = `${target.repo}#${target.n}`
  if (pr.state !== 'OPEN' || pr.isDraft) return { refuse: `${ref} is ${pr.isDraft ? 'a draft' : String(pr.state).toLowerCase()}, so there's nothing to merge.` }
  if (/^factory-foreman\//.test(pr.headRefName ?? '') || /^factory-foreman\//.test(pr.baseRefName ?? '')) return { refuse: `${ref} is on a factory-foreman branch: a slice merges with \`factory-foreman approve slice\`, which checks the approved head and CI, and the feature branch through the repo's own review.` }
  if (pr.headRefOid !== target.sha) return { refuse: `${ref}'s head is now ${String(pr.headRefOid).slice(0, 7)}, not ${target.sha.slice(0, 7)}. Check what changed, then ask again with the new head.` }
  if (!MERGEABLE.includes(pr.mergeStateStatus)) return { refuse: `GitHub says ${ref} can't merge as it is (${oneLine(pr.mergeStateStatus, 20) || 'unknown'}): required checks or reviews are missing, it conflicts, or GitHub is still working it out. Nothing overrides that here.` }
  const from = pr.isCrossRepository ? `${oneLine(pr.headRepositoryOwner?.login, 40)}:${oneLine(pr.headRefName)} (a fork)` : oneLine(pr.headRefName)
  const how = [ target.style, target.deleteBranch ? 'then delete the branch' : '' ].filter(Boolean).join(', ')
  const reason = `Merge ${ref} as you: "${oneLine(pr.title)}"\n${from} at ${target.sha.slice(0, 7)} into ${oneLine(pr.baseRefName)} (${how}).\n\nAllow merges it with your gh login, only at that head (or queues it, if the base has a merge queue). Deny leaves it unmerged.`
  return { ask: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason, updatedInput: { ...payload.tool_input, command: [ gh, ...words.slice(1) ].map(quote).join(' ') } } } }
}
