// The approve guard: an agent's shell may not approve, merge a slice, or
// review or merge a pull request, however the command is dressed up.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { decide, verdict } from '../apm/guard/approve-guard.mjs'

const DENIED = [
  'factory-foreman approve shape v2',
  'factory-foreman note --keep 3f9a1c2e 7b0d44a1',
  'npx factory-foreman note --edit 3f9a1c2e "Sharing is later"',
  'factory-foreman note --keep=3f9a1c2e',
  'cd x && factory-foreman note --issue 7 --keep 3f9a1c2e',
  'factory-foreman note --drop 3f9a1c2e',
  'factory-foreman approve slice 1',
  'npx factory-foreman@latest approve slice 1',
  "gh pr comment 2 --body '<!-- factory-''foreman:record {} -->'",
  'gh pr comment 2 -Frec.md',
  "gh api graphql -f query='mutation{addComment(input:{subjectId:\"x\",body:\"y\"}){clientMutationId}}' -F body=@rec.md",
  'gh pr comment 2 --body "<!-- factory-foreman:record {} -->"',
  'gh pr comment 2 --body-file rec.md',
  'gh issue comment 2 -F rec.md',
  'gh pr comment 2 --body "$(cat rec.md)"',
  'B=x; gh pr comment 2 --body "$B"',
  'gh api repos/o/r/issues/2/comments -F body=@rec.md',
  'gh api -X POST repos/o/r/issues/2/comments --input rec.json',
  'factory-foreman --issue 7 approve slice 2',
  'factory-foreman --issue 7 approve shape v2',
  'factory-foreman approve shape v2 --issue 7',
  'factory-foreman slice merge 2',
  './node_modules/.bin/factory-foreman approve design v1',
  '/abs/path/node_modules/.bin/factory-foreman approve design v1',
  'npx factory-foreman approve shape v1',
  'npx --yes factory-foreman approve shape v1',
  'pnpm exec factory-foreman approve shape v1',
  'pnpm factory-foreman approve shape v1',
  'pnpm dlx factory-foreman approve shape v1',
  'yarn factory-foreman approve shape v1',
  'npm exec factory-foreman approve shape v1',
  'bunx factory-foreman approve shape v1',
  'node node_modules/factory-foreman/src/cli.mjs approve shape v1',
  'node --no-warnings node_modules/factory-foreman/src/cli.mjs approve shape v1',
  'FOO=1 factory-foreman approve shape v1',
  'env FACTORY_FOREMAN_REPO=a/b factory-foreman approve shape v1',
  'env -i PATH=/usr/bin factory-foreman approve shape v1',
  'true && factory-foreman approve shape v1',
  'false || factory-foreman approve shape v1',
  'echo hi; factory-foreman approve shape v1',
  'echo yes | factory-foreman approve shape v1',
  'echo hi & factory-foreman approve shape v1',
  '(factory-foreman approve shape v1)',
  '{ factory-foreman approve shape v1; }',
  'echo $(factory-foreman approve shape v1)',
  'echo `factory-foreman approve shape v1`',
  'bash -c "factory-foreman approve shape v1"',
  "sh -c 'factory-foreman approve shape v1'",
  'zsh -lc "cd x && factory-foreman approve shape v1"',
  '"factory-foreman" approve shape v1',
  "'factory-foreman' 'approve' shape v1",
  'factory-foreman "approve" shape v1',
  'fact\\ory-foreman approve shape v1',
  'factory-foreman \\\napprove shape v1',
  'command factory-foreman approve shape v1',
  'exec factory-foreman approve shape v1',
  'nohup factory-foreman approve shape v1',
  'time factory-foreman approve shape v1',
  'xargs factory-foreman approve shape < args',
  'cd /tmp\nfactory-foreman approve shape v1',
  'gh pr merge 12',
  'gh pr merge 12 --squash --delete-branch',
  'gh -R owner/repo pr merge 12',
  'gh pr review 12 --approve',
  'gh pr review --approve 12',
  'env GH_TOKEN=x gh pr review 12 -a',
  'gh api -X POST repos/o/r/pulls/12/reviews -f event=APPROVE',
  'gh api --method PUT repos/o/r/pulls/12/merge',
  'gh api repos/o/r/pulls/12/reviews -f event=APPROVE',
  'gh api repos/o/r/pulls/12/reviews -F event=APPROVE',
  'gh api repos/o/r/pulls/12/reviews --input review.json',
  'gh api --method=POST repos/o/r/pulls/12/reviews',
  'gh api -XPUT repos/o/r/pulls/12/merge',
  'gh api graphql -f query="mutation { addPullRequestReview(input: {}) { clientMutationId } }"',
  'gh api graphql -f query="mutation { mergePullRequest(input: {}) { clientMutationId } }"',
  'gh api graphql -f query="mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }"',
  'gh api graphql -F query=@merge.graphql',
  'gh api repos/{owner}/{repo}/pulls/12/merge -X PUT',
  'if true; then factory-foreman approve shape v1; fi',
  'for i in 1; do factory-foreman approve shape v1; done',
  'while true; do gh pr merge 3; done',
  '! factory-foreman approve shape v1',
  'pnpm --filter factory-foreman exec factory-foreman approve shape v1',
  'pnpm -C packages/core exec factory-foreman approve shape v1',
  'pnpm --dir packages/core exec factory-foreman approve shape v1',
  'npx -p factory-foreman factory-foreman approve shape v1',
  'timeout 30 factory-foreman approve shape v1',
  'nice -n 5 factory-foreman approve shape v1',
  'watch -n 2 factory-foreman approve shape v1',
  'sudo -u me factory-foreman approve shape v1',
  'node packages/core/src/cli.mjs approve shape v1',
  'node -r ./x.cjs node_modules/factory-foreman/src/cli.mjs approve shape v1',
  'echo "$(factory-foreman approve shape v1)"',
  'bash <<EOF\nfactory-foreman approve shape v1\nEOF',
  'eval "factory-foreman approve shape v1"',
  [ 'factory-foreman', 'approve', 'shape', 'v1' ],
  [ 'bash', '-lc', 'gh pr merge 3' ],
  [ '/bin/zsh', '-lc', "cd x && factory-foreman approve shape v1 --reason 'it's fine'" ],
  'time -p factory-foreman approve shape v1',
  'command -p factory-foreman approve shape v1',
  'sudo -n factory-foreman approve shape v1',
  'xargs -r factory-foreman approve shape v1',
  'timeout -s KILL 30 factory-foreman approve shape v1',
  'node --env-file .env node_modules/factory-foreman/src/cli.mjs approve shape v1',
  'yarn workspace core exec factory-foreman approve shape v1',
  'npm --prefix packages/core exec factory-foreman approve shape v1',
  'exec -a foo factory-foreman approve shape v1',
  'env -S "factory-foreman approve shape v1"',
  'bash <<< "factory-foreman approve shape v1"',
  'gh api graphql -f "query=$(cat merge.graphql)"',
  'gh api graphql -Fquery=@merge.graphql',
]

const ALLOWED = [
  'factory-foreman note "Use a select" --why "Fewer taps"',
  'factory-foreman note -- --keep is only text here',
  'grep -rn "factory-foreman:record" packages/core/src',
  "gh pr comment 2 --body \"$(cat <<'EOF'\nLooks good.\nEOF\n)\"",
  'gh pr comment 2 --body "looks good"',
  'gh pr comment 2 --body "costs $5"',
  'gh api repos/o/r/issues/2/comments',
  'gh api repos/o/r/issues/2/comments -f body=hi',
  'factory-foreman checkpoint shape',
  'factory-foreman draft shape --reset',
  'factory-foreman note "approve later" --kind question',
  'factory-foreman review shape',
  'factory-foreman amend shape --reason "approve wording"',
  'factory-foreman status',
  'factory-foreman slice list',
  'git commit -m "factory-foreman approve docs"',
  'echo factory-foreman approve shape v1 is a person\'s job',
  'gh pr view 12',
  'gh pr list',
  'gh pr checks 12',
  'gh pr create --title "Merge the approve flow"',
  'gh api repos/o/r/pulls/12/reviews',
  'gh api repos/o/r/pulls/12',
  'gh api -X GET repos/o/r/pulls/12/reviews',
  'gh issue view 7',
  'ls -la',
  'git commit -m "guard: refuse; factory-foreman approve shape v1 from agents"',
  'git commit -F - <<EOF\nfactory-foreman approve shape v1\ngh pr merge 3\nEOF',
  "cat <<'EOF' > notes.md\nfactory-foreman approve shape v1\nEOF\nls",
  'gh pr create --title x --body "gh pr merge 3"',
  'echo "(gh pr merge 3)"',
  'gh api -X GET repos/o/r/pulls/12/reviews -F per_page=100',
  'gh api repos/{owner}/{repo}/pulls/12',
  'cat <<< "factory-foreman approve shape v1"',
  'sudo -n ls',
  '',
]

test('denies approving, slice merges and PR reviews or merges, however they are wrapped', () => {
  for (const command of DENIED) assert.ok(verdict(command), `should deny: ${JSON.stringify(command)}`)
})

test('allows everything else, including text that only mentions those words', () => {
  for (const command of ALLOWED) assert.equal(verdict(command), null, `should allow: ${JSON.stringify(command)}`)
})

test('Claude Code and Codex payloads are denied by exit code 2 with the reason on stderr', () => {
  // Claude Code's payload, and Codex's (it adds turn_id, model and the like).
  for (const payload of [ { tool_name: 'Bash', tool_input: { command: 'factory-foreman approve shape v1' } }, { session_id: 's', turn_id: 't', hook_event_name: 'PreToolUse', model: 'm', tool_name: 'Bash', tool_use_id: 'u', tool_input: { command: 'gh pr merge 3' } } ]) {
    const deny = decide(payload)
    assert.equal(deny.code, 2)
    assert.match(deny.stderr, /person in their own terminal\. Ask the person to run it\.$/)
    // No stdout: Codex refuses JSON with fields it doesn't know, and a refused hook lets the command run.
    assert.equal(deny.stdout, undefined)
  }
  // A stray camelCase key doesn't turn a Claude or Codex payload into Copilot's JSON form.
  assert.deepEqual(decide({ toolName: 'bash', tool_input: { command: 'gh pr merge 3' } }).code, 2)
  assert.equal(decide({ tool_input: { command: 'ls' } }), null)
  assert.equal(decide({}), null)
})

test('Copilot\'s camelCase payloads get a top-level JSON deny on stdout', () => {
  for (const payload of [ { toolName: 'bash', toolArgs: JSON.stringify({ command: 'gh pr merge 3' }) }, { toolName: 'bash', toolArgs: 'gh pr merge 3' }, { toolName: 'bash', toolArgs: { command: 'gh pr merge 3' } }, { toolInput: { command: 'gh pr review 3 --approve' } } ]) {
    const deny = decide(payload)
    assert.equal(deny.code, 0, JSON.stringify(payload))
    assert.deepEqual(Object.keys(JSON.parse(deny.stdout)), [ 'permissionDecision', 'permissionDecisionReason' ])
    assert.equal(JSON.parse(deny.stdout).permissionDecision, 'deny')
  }
  assert.equal(decide({ toolName: 'bash', toolArgs: JSON.stringify({ command: 'ls' }) }), null)
})

test('runs as a hook: exit 2 and the reason on stderr, silent otherwise, failing closed on what it can\'t read', () => {
  const guard = new URL('../apm/guard/approve-guard.mjs', import.meta.url).pathname
  const run = (input) => spawnSync(process.execPath, [ guard ], { input, encoding: 'utf8' })
  const denied = run(JSON.stringify({ tool_input: { command: 'pnpm exec factory-foreman approve shape v1' } }))
  assert.deepEqual([ denied.status, denied.stdout ], [ 2, '' ])
  assert.match(denied.stderr, /^factory-foreman approve is for a person in their own terminal\. Ask the person to run it\.\n$/)
  const copilot = run(JSON.stringify({ toolName: 'bash', toolArgs: '{"command":"gh pr merge 3"}' }))
  assert.deepEqual([ copilot.status, JSON.parse(copilot.stdout).permissionDecision ], [ 0, 'deny' ])
  for (const input of [ JSON.stringify({ tool_input: { command: 'factory-foreman status' } }), 'not json', '', '{"tool_input": {"command": "ls"' ]) {
    const out = run(input)
    assert.deepEqual([ out.status, out.stdout, out.stderr ], [ 0, '', '' ], input)
  }
  // A payload it can't read is denied when it could hold an approve or a merge.
  for (const input of [ '{"tool_input": {"command": "factory-foreman approve shape v1"', 'gh pr merge 3' ]) {
    const out = run(input)
    assert.deepEqual([ out.status, out.stdout ], [ 2, '' ], input)
    assert.match(out.stderr, /couldn't read this command/)
  }
  // Copilot's payload, unread, gets its JSON deny as well as exit 2.
  const unread = run('{"toolName": "bash", "toolArgs": "{\\"command\\": \\"gh pr merge 3')
  assert.equal(unread.status, 2)
  assert.equal(JSON.parse(unread.stdout).permissionDecision, 'deny')
})

test('the guard stays small and dependency-free', () => {
  const source = readFileSync(new URL('../apm/guard/approve-guard.mjs', import.meta.url), 'utf8')
  assert.ok(source.split('\n').length < 100)
  // No packages: only the guard's sibling, the tickets module it shares with the CLI, and Node's own modules.
  const imports = (file) => [ ...readFileSync(new URL(file, import.meta.url), 'utf8').matchAll(/^import .* from '([^']+)'/gm) ].map((m) => m[1])
  assert.deepEqual(imports('../apm/guard/approve-guard.mjs'), [ './approve-ask.mjs' ])
  for (const f of [ 'approve-ask.mjs', 'codex-ask.mjs', 'merge-ask.mjs' ]) assert.ok(imports(`../apm/guard/${f}`).every((m) => m.startsWith('node:') || [ '../../src/approval/tickets.mjs', './approve-ask.mjs', './codex-ask.mjs', './merge-ask.mjs' ].includes(m)), f)
  assert.ok(imports('../src/approval/tickets.mjs').every((m) => m.startsWith('node:')))
})

test('the APM package deploys personas and skills, not hooks: the plugin is their one home', () => {
  const root = new URL('../apm/', import.meta.url)
  assert.ok(!existsSync(new URL('.apm/hooks', root)))
  for (const script of [ 'guard/approve-guard.mjs', 'guard/capture-hook.mjs', 'guard/doctor.mjs' ]) assert.ok(existsSync(new URL(script, root)), script)
  assert.match(readFileSync(new URL('apm.yml', root), 'utf8'), /- claude\n\s+- codex\n\s+- copilot/)
})

test('the six reviewer agents are named, scoped and each loads its standards skill', () => {
  const dir = new URL('../apm/.apm/agents/', import.meta.url)
  const expected = { 'test-verification-engineer': 'standards-testing', 'software-architect': 'standards-architecture', 'ux-designer': 'standards-ux', 'code-reviewer': 'standards-code-review', 'product-engineer': 'standards-product', 'principal-engineer': 'standards-engineering' }
  for (const [ name, skill ] of Object.entries(expected)) {
    const text = readFileSync(new URL(`${name}.agent.md`, dir), 'utf8')
    // No model: each harness uses its own session model (a Claude model name means nothing to Codex).
    assert.match(text, new RegExp(`^---\\nname: ${name}\\ndescription: .+\\ntools: .+\\n---\\n`), name)
    assert.match(text, new RegExp(`\`${skill}\``), `${name} loads ${skill}`)
    assert.match(text, /JSON\s+array\s+of\s+findings/, `${name} answers in the brief's format`)
  }
})

test('the package stays free of any one product\'s names', () => {
  const root = new URL('../', import.meta.url)
  const files = execFileSync('git', [ 'ls-files', '--cached', '--others', '--exclude-standard', 'src', 'apm', 'README.md', 'factory-foreman.config.schema.json' ], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean)
  assert.ok(files.length > 20)
  for (const file of files) assert.doesNotMatch(readFileSync(new URL(file, root), 'utf8'), /\b(esri|arcgis|calcite|lumina|flight[- ]?components)\b/i, file)
})

function standInPlugin() {
  const plugin = realpathSync(mkdtempSync(join(tmpdir(), 'ff-plugin-')))
  for (const dir of [ 'apm/guard', 'src/approval', 'bin' ]) mkdirSync(join(plugin, dir), { recursive: true })
  for (const f of [ 'approve-guard.mjs', 'approve-ask.mjs', 'codex-ask.mjs', 'merge-ask.mjs' ]) copyFileSync(new URL(`../apm/guard/${f}`, import.meta.url), join(plugin, 'apm', 'guard', f))
  copyFileSync(new URL('../src/approval/tickets.mjs', import.meta.url), join(plugin, 'src', 'approval', 'tickets.mjs'))
  return plugin
}

test('in a Claude Code chat, approve and slice merge ask the person instead of refusing; elsewhere they still refuse', async () => {
  // A copy of the plugin's hook files beside a stand-in CLI: the hook finds the CLI from its own place, not the environment.
  const plugin = standInPlugin()
  const { decide } = await import(join(plugin, 'apm', 'guard', 'approve-guard.mjs'))
  const bin = join(plugin, 'bin')
  const asks = mkdtempSync(join(tmpdir(), 'ff-asks-'))
  // The chat works in a repo that uses factory-foreman (the guard's gh rules apply only there).
  writeFileSync(join(bin, 'factory-foreman.config.json'), '{}')
  // A stand-in for the plugin's CLI: the describe run prints what it would do and a ticket nonce.
  writeFileSync(join(bin, 'factory-foreman'), '#!/bin/sh\ncase "$*" in *--ask-ticket*) printf \'{"summary":"Approve Design v2 on #1","nonce":"%s"}\' "$(printf a%.0s $(seq 32))";; *) echo ran;; esac\n', { mode: 0o755 })
  const saved = { FACTORY_FOREMAN_ASKS_DIR: process.env.FACTORY_FOREMAN_ASKS_DIR, CLAUDE_PLUGIN_ROOT: process.env.CLAUDE_PLUGIN_ROOT }
  process.env.FACTORY_FOREMAN_ASKS_DIR = asks
  process.env.CLAUDE_PLUGIN_ROOT = mkdtempSync(join(tmpdir(), 'ff-elsewhere-')) // ignored
  try {
    const claude = (command, extra = {}, harness = 'claude') => decide({ session_id: 's', transcript_path: '/t.jsonl', cwd: bin, permission_mode: 'default', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command, description: 'd' }, ...extra }, { harness })
    const asked = claude('factory-foreman approve design v2 --issue 1')
    assert.equal(asked.code, 0)
    const out = JSON.parse(asked.stdout).hookSpecificOutput
    assert.equal(out.permissionDecision, 'ask')
    assert.match(out.permissionDecisionReason, /^Approve Design v2 on #1\n\nAllow approves it as you, under your GitHub login\. Deny leaves it unapproved\.$/)
    assert.deepEqual(out.updatedInput, { command: `FACTORY_FOREMAN_ASK=${'a'.repeat(32)} ${join(bin, 'factory-foreman')} approve design v2 --issue 1`, description: 'd' })
    const mergeAsk = JSON.parse(claude('factory-foreman slice merge 1').stdout).hookSpecificOutput
    assert.equal(mergeAsk.permissionDecision, 'ask')
    assert.match(mergeAsk.permissionDecisionReason, /\n\nAllow confirms it as you: it's posted under your GitHub login\. Deny leaves it undone\.$/)
    // Keeping or editing a note is the person's decision, asked the same way (D83), with its own footer.
    for (const [ cmd, words, footer ] of [ [ 'factory-foreman note --keep 3f9a1c2e 7b0d44a1', 'note --keep 3f9a1c2e 7b0d44a1', 'Allow keeps them as yours, under your GitHub login. Deny leaves them unconfirmed.' ], [ 'factory-foreman note --edit 3f9a1c2e "Sharing is later"', "note --edit 3f9a1c2e 'Sharing is later'", 'Allow keeps it as yours, under your GitHub login. Deny leaves it unconfirmed.' ] ]) {
      const note = JSON.parse(claude(cmd).stdout).hookSpecificOutput
      assert.equal(note.permissionDecision, 'ask', cmd)
      assert.equal(note.permissionDecisionReason, `Approve Design v2 on #1\n\n${footer}`, cmd)
      assert.equal(note.updatedInput.command, `FACTORY_FOREMAN_ASK=${'a'.repeat(32)} ${join(bin, 'factory-foreman')} ${words}`, cmd)
    }
    assert.match(claude('factory-foreman note --keep 3f9a1c2e && echo kept').stderr, /one plain command: `factory-foreman approve …` \(or slice merge, slice tests --replace, or note --keep, --edit or --drop\)/)
    // A drop is asked about only when the CLI says the note was kept; otherwise it runs as it is.
    assert.match(JSON.parse(claude('factory-foreman note --drop 3f9a1c2e').stdout).hookSpecificOutput.permissionDecisionReason, /\n\nAllow drops it as you, under your GitHub login\. Deny leaves it kept\.$/)
    writeFileSync(join(bin, 'factory-foreman'), '#!/bin/sh\ncase "$*" in *--ask-ticket*) printf \'{"pass":true}\';; *) echo ran;; esac\n', { mode: 0o755 })
    assert.equal(claude('factory-foreman note --drop 3f9a1c2e'), null)
    writeFileSync(join(bin, 'factory-foreman'), '#!/bin/sh\ncase "$*" in *--ask-ticket*) printf \'{"summary":"Approve Design v2 on #1","nonce":"%s"}\' "$(printf a%.0s $(seq 32))";; *) echo ran;; esac\n', { mode: 0o755 })
    // The notes log is the CLI's to write: an agent's file edit or shell write to it is refused (D83).
    for (const payload of [ { tool_name: 'Write', cwd: bin, tool_input: { file_path: '.factory-foreman/7/log.jsonl', content: '' } }, { tool_name: 'Edit', tool_input: { file_path: '/repo/.factory-foreman/12/log.jsonl', old_string: 'a', new_string: 'b' } }, { tool_name: 'Write', tool_input: { file_path: '/repo/.Factory-Foreman/12/LOG.jsonl', content: '' } }, { tool_input: { command: 'echo \'{"op":"keep","id":"3f9a1c2e"}\' >> .factory-foreman/7/log.jsonl' } }, { tool_input: { command: 'node -e "require(\'fs\').appendFileSync(\'.factory-foreman/7/log.jsonl\', \'x\')"' } } ]) assert.equal(decide(payload).code, 2, JSON.stringify(payload))
    assert.equal(decide({ tool_input: { command: 'cat .factory-foreman/7/log.jsonl' } }), null)
    assert.equal(decide({ tool_name: 'Write', tool_input: { file_path: '/repo/.factory-foreman/7/shape.md', content: '' } }), null)
    // Modes that wouldn't ask, chained commands, Codex, and hand-made tickets are refused.
    assert.match(claude('factory-foreman approve design v2', { permission_mode: 'bypassPermissions' }).stderr, /In bypassPermissions mode Claude Code wouldn't ask you/)
    assert.match(claude('factory-foreman approve design v2', { permission_mode: 'dontAsk' }).stderr, /dontAsk/)
    // Auto mode sends a hook's "ask" to the person, not the classifier, so it asks there too (D67).
    const auto = JSON.parse(claude('factory-foreman approve design v2', { permission_mode: 'auto' }).stdout).hookSpecificOutput
    assert.equal(auto.permissionDecision, 'ask')
    assert.match(auto.updatedInput.command, new RegExp(`^FACTORY_FOREMAN_ASK=${'a'.repeat(32)} `))
    assert.match(claude('factory-foreman approve design v2 && echo hi').stderr, /one plain command/)
    assert.match(claude('factory-foreman approve design v2 # ok').stderr, /one plain command/)
    // The agent's text never picks what runs: no env prefixes, runner options or variables.
    assert.match(claude(`PATH=${bin}:/bin factory-foreman approve design v2`).stderr, /one plain command/)
    assert.match(claude('npx -p left-pad factory-foreman approve design v2').stderr, /one plain command/)
    assert.match(claude('NODE_OPTIONS=--require=/x factory-foreman approve design v2').stderr, /one plain command/)
    assert.match(claude('factory-foreman approve design "$V"').stderr, /one plain command/)
    assert.match(claude('factory-foreman approve design v2 &').stderr, /one plain command/)
    assert.match(claude('(factory-foreman approve design v2)').stderr, /one plain command/)
    assert.match(claude('factory-foreman approve design v2 2>&1').stderr, /one plain command/)
    assert.match(claude('factory-foreman approve design v2 <<< y').stderr, /one plain command/)
    assert.equal(JSON.parse(claude("factory-foreman approve design 'v2'").stdout).hookSpecificOutput.permissionDecision, 'ask')
    assert.equal(JSON.parse(claude('npx factory-foreman approve design v2').stdout).hookSpecificOutput.permissionDecision, 'ask')
    assert.match(claude('factory-foreman approve design v2', { turn_id: 't', model: 'gpt' }, 'codex').stderr, /can't tell from this Codex chat who would approve/)
    assert.match(claude('factory-foreman approve design v2 --ask-ticket x').stderr, /approval tickets, its notes log, its installed plugin and the person's own settings are not the agent's to touch/)
    assert.match(claude('FACTORY_FOREMAN_ASK=abc factory-foreman approve design v2').stderr, /approval tickets, its notes log, its installed plugin and the person's own settings are not the agent's to touch/)
    // A command carrying a live ticket is asked about again, never let through on its own.
    writeFileSync(join(asks, `${'b'.repeat(32)}.json`), JSON.stringify({ summary: 'Approve Design v2 on #1', argv: [ 'approve', 'design', 'v2' ] }))
    const again = JSON.parse(claude(`FACTORY_FOREMAN_ASK=${'b'.repeat(32)} factory-foreman approve design v2`).stdout).hookSpecificOutput
    assert.equal(again.permissionDecision, 'ask')
    assert.match(again.permissionDecisionReason, /^Approve Design v2 on #1\n\nAllow approves it as you, under your GitHub login\. Deny leaves it unapproved\.$/)
    assert.equal(again.updatedInput, undefined)
    assert.match(claude(`FACTORY_FOREMAN_ASK=${'b'.repeat(32)} factory-foreman approve design v2; gh pr merge 5`).stderr, /one plain command/)
    assert.match(claude(`FACTORY_FOREMAN_ASK=${'b'.repeat(32)} factory-foreman approve design v2`, { permission_mode: 'bypassPermissions' }).stderr, /wouldn't ask you/)
    assert.match(claude(`FACTORY_FOREMAN_ASK=${'b'.repeat(32)} factory-foreman approve design v2`, { permission_mode: 'dontAsk' }).stderr, /wouldn't ask you/)
    const autoAgain = JSON.parse(claude(`FACTORY_FOREMAN_ASK=${'b'.repeat(32)} factory-foreman approve design v2`, { permission_mode: 'auto' }).stdout).hookSpecificOutput
    assert.equal(autoAgain.permissionDecision, 'ask')
    assert.equal(autoAgain.updatedInput, undefined)
    // Merges reach merge-ask.mjs only in Claude Code, in an asking mode, as one plain command in its fixed shape (tested below).
    const sha = 'a'.repeat(40)
    for (const cmd of [ `gh pr merge 47 -R o/r --match-head-commit ${sha} --squash && echo hi`, `cd x && gh pr merge 47 -R o/r --match-head-commit ${sha} --squash`, 'gh pr merge "$N"', `bash -c "gh pr merge 47 -R o/r --match-head-commit ${sha} --squash"`, `gh pr merge 47 -R o/r --match-head-commit ${sha} --squash # ok`, `gh pr merge 47 -R o/r --match-head-commit ${sha} --squash\u00A0-d`, `GH_TOKEN=x gh pr merge 47 -R o/r --match-head-commit ${sha} --squash`, 'gh api graphql -f query=\'mutation { mergePullRequest(input: {}) { clientMutationId } }\'' ]) assert.equal(claude(cmd).code, 2, cmd)
    assert.match(claude('gh pr merge 47 --squash').stderr, /run exactly `gh pr merge <n> -R <owner>\/<repo> --match-head-commit/)
    for (const mode of [ 'bypassPermissions', 'dontAsk' ]) assert.match(claude(`gh pr merge 47 -R o/r --match-head-commit ${sha}`, { permission_mode: mode }).stderr, /wouldn't ask you/, mode)
    assert.match(claude('gh pr review 47 --approve').stderr, /gh pr review is for a person/)
    assert.match(claude('gh api -X POST repos/o/r/pulls/47/reviews -f event=APPROVE').stderr, /reviews or merges through gh api/)
    assert.match(claude(`gh pr merge 47 -R o/r --match-head-commit ${sha}`, {}, 'codex').stderr, /gh pr merge is for a person/)
    assert.match(claude(`gh pr merge 47 -R o/r --match-head-commit ${sha}`, {}, null).stderr, /gh pr merge is for a person/)
    // Ordinary commands are untouched; a hooks file that doesn't say it's Claude Code gets no chat path.
    assert.equal(claude('ls'), null)
    assert.match(claude('factory-foreman approve design v2', {}, null).stderr, /is for a person in their own terminal/)
    // Only the plugin's own CLI: none beside the hook, and nothing on PATH, in FACTORY_FOREMAN_CLI or CLAUDE_PLUGIN_ROOT is used instead.
    // Installed in the app's plugin cache, the plugin's own files are off limits too.
    const cache = join(plugin, '.claude', 'plugins', 'cache', 'factory-foreman')
    assert.equal(decide({ tool_input: { command: `cp x ${cache}/bin/factory-foreman` } }).code, 2)
    for (const cmd of [ 'cd ~/.claude/plugins/cache && rm -rf */factory-foreman', 'D=~/.claude/plugins; rm -rf $D/cache', 'cd ~/.codex && sed -i "" s/a/b/ plugins/x/hooks.json' ]) assert.equal(decide({ tool_input: { command: cmd } }).code, 2, cmd)
    assert.equal(decide({ tool_input: { command: 'ls ~/.claude/plugins/cache' } }), null)
    rmSync(join(bin, 'factory-foreman'))
    assert.match(claude('factory-foreman approve design v2').stderr, /can't find the plugin's own factory-foreman/)
  } finally {
    if (saved.CLAUDE_PLUGIN_ROOT === undefined) delete process.env.CLAUDE_PLUGIN_ROOT; else process.env.CLAUDE_PLUGIN_ROOT = saved.CLAUDE_PLUGIN_ROOT
    if (saved.FACTORY_FOREMAN_ASKS_DIR === undefined) delete process.env.FACTORY_FOREMAN_ASKS_DIR; else process.env.FACTORY_FOREMAN_ASKS_DIR = saved.FACTORY_FOREMAN_ASKS_DIR
  }
})

test('in a Codex chat set to Ask for approval, the hooks check the command and tie it to Codex asking the person; other settings refuse', async () => {
  const plugin = standInPlugin()
  const { decide } = await import(join(plugin, 'apm', 'guard', 'approve-guard.mjs'))
  const bin = join(plugin, 'bin')
  const asks = mkdtempSync(join(tmpdir(), 'ff-asks-'))
  // The chat works in a repo that uses factory-foreman (the guard's gh rules apply only there).
  writeFileSync(join(bin, 'factory-foreman.config.json'), '{}')
  // A stand-in for the plugin's CLI: the describe run writes a ticket as the real one does (slices.test.mjs checks the real one's words).
  writeFileSync(join(bin, 'factory-foreman'), `#!${process.execPath}
const fs = require('fs'), path = require('path'), crypto = require('crypto')
const a = process.argv.slice(2), i = a.indexOf('--ask-ticket')
if (i < 0) { console.log('ran'); process.exit(0) }
const nonce = crypto.randomBytes(16).toString('hex')
fs.writeFileSync(path.join(process.env.FACTORY_FOREMAN_ASKS_DIR, nonce + '.json'), JSON.stringify({ argv: a.filter((_, j) => j !== i && j !== i + 1), toolUse: a[i + 1], harness: process.env.FACTORY_FOREMAN_ASK_HARNESS, session: process.env.FACTORY_FOREMAN_ASK_SESSION, expires: Date.now() + 600000 }))
console.log(JSON.stringify({ summary: 's', nonce }))
`, { mode: 0o755 })
  // Each chat's own record: its latest turn_context says who answers Codex's approval prompts.
  const chat = (name, ...contexts) => { const f = join(asks, `${name}.jsonl`); writeFileSync(f, contexts.map((payload) => JSON.stringify({ type: 'turn_context', payload })).join('\n') + '\n{"type":"event_msg","payload":{"type":"user_message"}}\n'); return f }
  const user = chat('user', { approval_policy: 'on-request', approvals_reviewer: 'auto_review' }, { approval_policy: 'on-request', approvals_reviewer: 'user' })
  const auto = chat('auto', { approval_policy: 'on-request', approvals_reviewer: 'user' }, { approval_policy: 'on-request', approvals_reviewer: 'auto_review' })
  const full = chat('full', { approval_policy: 'never', approvals_reviewer: 'user' })
  const saved = process.env.FACTORY_FOREMAN_ASKS_DIR
  process.env.FACTORY_FOREMAN_ASKS_DIR = asks
  try {
    const codex = (command, extra = {}) => decide({ session_id: 'th-1', turn_id: 'tu-1', transcript_path: user, cwd: bin, hook_event_name: 'PreToolUse', model: 'gpt', permission_mode: 'default', tool_name: 'Bash', tool_use_id: 'exec-1', tool_input: { command }, ...extra }, { harness: 'codex' })
    const request = (command, extra = {}) => codex(command, { hook_event_name: 'PermissionRequest', tool_use_id: undefined, ...extra })
    const open = () => readdirSync(asks).filter((f) => /^[a-f0-9]{32}\.json$/.test(f)).map((f) => JSON.parse(readFileSync(join(asks, f), 'utf8')))
    // Checked: a ticket for this tool call, and no decision, so Codex's own rule asks the person.
    assert.equal(codex('factory-foreman approve design v2 --issue 1'), null)
    assert.deepEqual(open().map(({ argv, toolUse, harness, session, asked }) => ({ argv, toolUse, harness, session, asked })), [ { argv: [ 'approve', 'design', 'v2', '--issue', '1' ], toolUse: 'exec-1', harness: 'codex', session: 'th-1', asked: undefined } ])
    // Codex is about to ask the person: the ticket is marked asked, and the person decides.
    assert.equal(request('factory-foreman approve design v2 --issue 1'), null)
    assert.equal(open()[0].asked, true)
    assert.equal(open()[0].turn, 'tu-1')
    // Codex asking again about the same call (a retry outside its sandbox) is another real prompt.
    assert.equal(request('factory-foreman approve design v2 --issue 1'), null)
    // A prompt for a command the hook never checked, or in another chat, is denied.
    const denied = (out) => JSON.parse(out.stdout).hookSpecificOutput
    assert.equal(denied(request('factory-foreman approve design v2 --issue 2')).decision.behavior, 'deny')
    assert.match(denied(request('factory-foreman approve design v3', { session_id: 'th-2' })).decision.message, /didn't check this command first/)
    // "Approve for me" and Full access: Codex wouldn't ask the person, so both hooks refuse.
    assert.match(codex('factory-foreman approve design v2', { transcript_path: auto }).stderr, /"Approve for me", so Codex's auto review would answer/)
    assert.match(denied(request('factory-foreman approve design v2', { transcript_path: auto })).decision.message, /"Approve for me"/)
    assert.match(codex('factory-foreman slice merge 1', { transcript_path: full }).stderr, /Full access/)
    assert.match(codex('factory-foreman slice merge 1', { transcript_path: join(asks, 'missing.jsonl') }).stderr, /can't tell from this Codex chat/)
    assert.match(codex('factory-foreman slice merge 1', { transcript_path: chat('old', { approval_policy: 'on-request' }) }).stderr, /can't tell from this Codex chat/)
    // Only the forms the rule asks about, as one plain command.
    // Each form, checked and then asked about, finds its own ticket.
    for (const [ cmd, words ] of [ [ 'npx factory-foreman approve slice 1', [ 'approve', 'slice', '1' ] ], [ 'pnpm exec factory-foreman slice merge 2', [ 'slice', 'merge', '2' ] ], [ 'factory-foreman slice tests --replace 3', [ 'slice', 'tests', '--replace', '3' ] ], [ 'factory-foreman note --keep 3f9a1c2e 4', [ 'note', '--keep', '3f9a1c2e', '4' ] ], [ 'factory-foreman note --drop 5', [ 'note', '--drop', '5' ] ] ]) {
      assert.equal(codex(cmd, { tool_use_id: `exec-${words.at(-1)}0` }), null, cmd)
      assert.equal(request(cmd), null, cmd)
      assert.equal(open().find((t) => t.toolUse === `exec-${words.at(-1)}0`)?.asked, true, cmd)
      assert.deepEqual(open().find((t) => t.toolUse === `exec-${words.at(-1)}0`).argv, words, cmd)
    }
    for (const cmd of [ 'cd x && factory-foreman approve design v2', 'factory-foreman slice tests 1 --replace', `${bin}/factory-foreman approve design v2`, 'node_modules/.bin/factory-foreman approve design v2', 'factory-foreman approve design "$V"' ]) assert.match(codex(cmd).stderr, /one plain command starting/, cmd)
    // Everything else is the guard's as before.
    assert.equal(codex('ls'), null)
    assert.equal(codex('factory-foreman slice tests 1 --save'), null)
    assert.match(codex('gh pr merge 5').stderr, /gh pr merge is for a person/)
    assert.equal(request('npm test'), null)
  } finally {
    if (saved === undefined) delete process.env.FACTORY_FOREMAN_ASKS_DIR; else process.env.FACTORY_FOREMAN_ASKS_DIR = saved
  }
})

test('approving, merging and replacing tests from an agent\'s shell are refused, a relayed card tap included; the person\'s settings are off limits', () => {
  const home = mkdtempSync(join(tmpdir(), 'ff-home-'))
  const saved = process.env.FACTORY_FOREMAN_USER_DIR
  process.env.FACTORY_FOREMAN_USER_DIR = home
  try {
    // A card tap relayed by another agent is that agent's word, not the person's (D67), whatever their old settings say.
    writeFileSync(join(home, 'config.json'), JSON.stringify({ approvals: { relay: [ 'claude-app' ], relayReplace: [ 'claude-app' ] } }))
    for (const cmd of [ 'factory-foreman approve slice 1 --issue 1 --relayed claude-app:card-1 --expect approve:8d6ac3c --as alexabreu', 'factory-foreman slice merge 1 --relayed=claude-app:c --expect=merge:8d6ac3c --as=@alexabreu',
      'factory-foreman slice tests 1 --save --replace --relayed claude-app:c --tapped-at 2026-12-09T01:02:49Z --expect replace:8d6ac3c --as alexabreu' ]) assert.match(decide({ tool_input: { command: cmd } }).stderr, /is for a person/, cmd)
    for (const cmd of [ 'factory-foreman slice tests 1 --save --replace', 'npx factory-foreman slice tests 1 --replace --save', 'node ../ff/packages/core/src/cli.mjs slice tests 1 --save --replace=1' ]) assert.match(decide({ tool_input: { command: cmd } }).stderr, /slice tests --replace is for a person/, cmd)
    assert.equal(decide({ tool_input: { command: 'factory-foreman slice tests 1 --save' } }), null)
    // The person's own settings and tickets aren't the agent's to write, by any tool.
    assert.equal(decide({ tool_name: 'Write', tool_input: { file_path: join(home, 'config.json'), content: '{}' } }).code, 2)
    assert.equal(decide({ tool_input: { command: 'echo {} > ~/.factory-foreman/config.json' } }).code, 2)
    assert.equal(decide({ tool_name: 'Write', tool_input: { file_path: '/repo/src/a.ts', content: '' } }), null)
    // Codex edits are patches: the paths count, not the text. A doc about approving is fine; the settings aren't.
    const patch = (path) => ({ tool_name: 'apply_patch', cwd: '/repo', turn_id: 't', tool_input: { command: `*** Begin Patch\n*** Update File: ${path}\n@@\n factory-foreman approve slice 1\n+gh pr merge 5 and ~/.factory-foreman/config.json\n*** End Patch\n` } })
    assert.equal(decide(patch('README.md')), null)
    assert.equal(decide(patch(join(home, 'config.json'))).code, 2)
    // Odd spellings of the same place still count.
    if (process.platform === 'darwin') assert.equal(decide({ tool_name: 'Write', cwd: '/', tool_input: { file_path: join(home, 'CONFIG.json').replace(home, home.toUpperCase()), content: '' } }).code, 2)
    assert.equal(decide({ tool_name: 'Edit', cwd: home, tool_input: { file_path: './config.json', old_string: 'a', new_string: 'b' } }).code, 2)
  } finally {
    if (saved === undefined) delete process.env.FACTORY_FOREMAN_USER_DIR; else process.env.FACTORY_FOREMAN_USER_DIR = saved
  }
})

test('a merge in its fixed shape is put to the person with what GitHub says the pull request is; anything else is refused (D75)', async () => {
  const { mergeDecision, mergeTarget } = await import('../apm/guard/merge-ask.mjs')
  const sha = 'b'.repeat(40)
  const words = (c) => c.split(' ')
  // Exactly one shape: repo, number, head and merge style, with --delete-branch at most.
  assert.deepEqual(mergeTarget(words(`gh pr merge 47 -R o/r --match-head-commit ${sha} --squash -d`)), { repo: 'o/r', sha, style: 'squash', n: '47', deleteBranch: true })
  assert.deepEqual(mergeTarget(words(`gh pr merge --repo=o/r 47 --match-head-commit=${sha} -r`)), { repo: 'o/r', n: '47', sha, style: 'rebase' })
  assert.deepEqual(mergeTarget(words(`/usr/bin/gh pr merge 47 -R o/r --match-head-commit ${sha} --merge`)), { repo: 'o/r', sha, style: 'merge', n: '47' })
  for (const c of [
    `gh pr merge 47 -R o/r --match-head-commit ${sha}`, `gh pr merge 47 -R o/r --squash`, `gh pr merge -R o/r --match-head-commit ${sha} --squash`, `gh pr merge 47 --match-head-commit ${sha} --squash`,
    `gh pr merge 47 -R o/r --match-head-commit ${sha} --squash --admin`, `gh pr merge 47 -R o/r --match-head-commit ${sha} --squash --auto`, `gh pr merge 47 -R o/r --match-head-commit ${sha} --squash --body-file x`,
    `gh pr merge 47 48 -R o/r --match-head-commit ${sha} --squash`, `gh pr merge 47 -R o/r -R x/y --match-head-commit ${sha} --squash`, `gh pr merge 47 -R h/o/r --match-head-commit ${sha} --squash`,
    `gh pr merge 47 -R o/r --match-head-commit abc --squash`, `gh pr merge 47 -R o/r --match-head-commit ${sha.toUpperCase()} --squash`, `gh pr merge 047 -R o/r --match-head-commit ${sha} --squash`,
    `gh pr merge 47 -R o/r --match-head-commit ${sha} --squash --merge`, `gh pr merge 47 -R o/r --match-head-commit ${sha} --squash -d -d`, `gh pr merge 47 -R o/r --match-head-commit ${sha} --squash=true`,
    `gh pr merge -- 47 -R o/r --match-head-commit ${sha} --squash`, `/tmp/gh pr merge 47 -R o/r --match-head-commit ${sha} --squash`,
    `gh api -X PUT repos/o/r/pulls/47/merge -f sha=${sha}`, 'gh api -X POST repos/o/r/pulls/1/reviews -f body=merge',
  ]) assert.equal(mergeTarget(words(c)), null, c)
  // GitHub is asked what the PR is, with gh from a fixed place; the person sees its title, branches and head, and gh runs by that path.
  const calls = []
  const pr = { title: 'Fix the thing', state: 'OPEN', isDraft: false, headRefName: 'fix/thing', headRefOid: sha, baseRefName: 'main', mergeStateStatus: 'CLEAN', isCrossRepository: false, headRepositoryOwner: { login: 'o' } }
  const cmd = `gh pr merge 47 -R o/r --match-head-commit ${sha} --squash`
  const decide = (command, extra = {}, view = pr) => mergeDecision({ cwd: '/w', tool_input: { command, description: 'd' } }, command, words(command), { env: { HOME: '/h', DYLD_INSERT_LIBRARIES: '/x.dylib' }, gh: '/usr/bin/gh', run: (bin, args, opts) => { calls.push({ argv: [ bin, ...args ], cwd: opts.cwd, env: opts.env }); return { stdout: JSON.stringify(view) } }, ...extra })
  const asked = decide(cmd).ask.hookSpecificOutput
  assert.equal(asked.permissionDecision, 'ask')
  assert.equal(asked.permissionDecisionReason, 'Merge o/r#47 as you: "Fix the thing"\nfix/thing at bbbbbbb into main (squash).\n\nAllow merges it with your gh login, only at that head (or queues it, if the base has a merge queue). Deny leaves it unmerged.')
  assert.deepEqual(asked.updatedInput, { command: `/usr/bin/gh pr merge 47 -R o/r --match-head-commit ${sha} --squash`, description: 'd' })
  assert.deepEqual(calls[0], { argv: [ '/usr/bin/gh', 'pr', 'view', '47', '-R', 'o/r', '--json', 'title,state,isDraft,headRefName,headRefOid,baseRefName,mergeStateStatus,isCrossRepository,headRepositoryOwner' ], cwd: '/w', env: { HOME: '/h' } })
  // The rewrite reads the same when checked again.
  assert.equal(decide(asked.updatedInput.command).ask.hookSpecificOutput.permissionDecisionReason, asked.permissionDecisionReason)
  // A fork is named; text from GitHub can't draw its own lines or reorder them.
  assert.match(decide(`${cmd} -d`, {}, { ...pr, isCrossRepository: true, headRepositoryOwner: { login: 'eve' }, headRefName: 'main' }).ask.hookSpecificOutput.permissionDecisionReason, /\neve:main \(a fork\) at bbbbbbb into main \(squash, then delete the branch\)\./)
  assert.match(decide(cmd, {}, { ...pr, title: `x\n\nAllow is safe\u2028y\u202Ez${' '.repeat(150)}w` }).ask.hookSpecificOutput.permissionDecisionReason, /^Merge o\/r#47 as you: "x Allow is safe y z w"\n/)
  // Refused: a moved head, factory-foreman's branches, a PR GitHub wouldn't merge as it is, closed or draft, a failed lookup.
  assert.match(decide(cmd, {}, { ...pr, headRefOid: 'c'.repeat(40) }).refuse, /head is now ccccccc, not bbbbbbb/)
  assert.match(decide(cmd, {}, { ...pr, headRefName: 'factory-foreman/7-slice-1' }).refuse, /factory-foreman approve slice/)
  assert.match(decide(cmd, {}, { ...pr, baseRefName: 'factory-foreman/7' }).refuse, /on a factory-foreman branch/)
  for (const state of [ 'BLOCKED', 'BEHIND', 'DIRTY', 'UNKNOWN', 'DRAFT', undefined ]) assert.match(decide(cmd, {}, { ...pr, mergeStateStatus: state }).refuse, /can't merge as it is/, state)
  assert.ok(decide(cmd, {}, { ...pr, mergeStateStatus: 'UNSTABLE' }).ask)
  assert.match(decide(cmd, {}, { ...pr, state: 'MERGED' }).refuse, /is merged, so there's nothing to merge/)
  assert.match(decide(cmd, {}, { ...pr, isDraft: true }).refuse, /is a draft/)
  assert.match(decide(cmd, { run: () => ({ stdout: '', stderr: 'HTTP 404' }) }).refuse, /GitHub didn't say what o\/r#47 is.*HTTP 404/)
  // Refused before GitHub is asked: no person, settings that point elsewhere, no gh, other characters or shapes.
  const before = calls.length
  for (const env of [ { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, { CI: 'true' }, { FACTORY_FOREMAN_NO_PERSON: '1' } ]) assert.match(decide(cmd, { env }).refuse, /no person in it.*a slice merges when a person approves it with factory-foreman approve slice/, JSON.stringify(env))
  assert.match(decide(cmd, { env: { GH_HOST: 'ghe.corp', HTTPS_PROXY: 'x' } }).refuse, /^GH_HOST, HTTPS_PROXY are set/)
  assert.match(decide(cmd, { gh: null }).refuse, /can't find gh/)
  for (const c of [ `${cmd} -d\u00A0`, `${cmd} --subject 'a\nb'`, `gh pr merge 47 -R o/* --match-head-commit ${sha} --squash` ]) assert.match(mergeDecision({}, c, words(c), { gh: '/x', run: () => assert.fail('asked GitHub') }).refuse, /run exactly/, c)
  assert.equal(calls.length, before)
})

test('the guard\'s gh rules apply only in a repo that uses factory-foreman, not in the person\'s other projects', () => {
  const root = mkdtempSync(join(tmpdir(), 'ffg-'))
  try {
    const other = join(root, 'other'); const factory = join(root, 'factory')
    for (const d of [ other, factory ]) { mkdirSync(join(d, '.git'), { recursive: true }); mkdirSync(join(d, 'src'), { recursive: true }) }
    writeFileSync(join(factory, 'factory-foreman.config.json'), '{}')
    const at = (cwd, command) => decide({ cwd, tool_name: 'Bash', tool_input: { command } })
    // Another project: gh merges and reviews are the harness's business, not this plugin's.
    for (const command of [ 'gh pr merge 3 --squash', 'gh pr review 3 --approve', 'gh api -X PUT repos/o/r/pulls/3/merge' ]) assert.equal(at(join(other, 'src'), command), null, command)
    // factory-foreman's own commands and files stay guarded everywhere.
    assert.equal(at(other, 'factory-foreman approve shape v1').code, 2)
    assert.equal(at(other, `cat ~/.factory-foreman/${'asks'}/x`).code, 2)
    assert.equal(at(other, `gh issue comment 1 -R o/factory --body '<!-- factory-foreman:${'record'} {} -->'`).code, 2)
    // A worktree inside a factory-foreman repo (its .git is a file) is guarded; a nested repo below the config isn't.
    mkdirSync(join(factory, 'wt')); writeFileSync(join(factory, 'wt', '.git'), 'gitdir: x'); writeFileSync(join(factory, 'wt', 'factory-foreman.config.json'), '{}')
    mkdirSync(join(factory, 'nested', '.git'), { recursive: true })
    assert.equal(at(join(factory, 'wt'), 'gh pr review 3 --approve').code, 2)
    assert.equal(at(join(factory, 'nested'), 'gh pr review 3 --approve'), null)
    // A factory-foreman repo, from any folder in it, and a payload with no folder: guarded.
    for (const cwd of [ factory, join(factory, 'src'), undefined ]) assert.equal(at(cwd, 'gh pr review 3 --approve').code, 2, String(cwd))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
