# factory-foreman

The checkpoint CLI and the `factory-foreman` workflow skill. Stack-neutral:
anything specific to a repo comes from its `factory-foreman.config.json` and its
`standards-*` skills.

**Status: phase 2 (alpha).** Shape and Design checkpoints, reviews, amendments,
capture and the approve guard work; slices are in progress and the Verify step
arrives in a later phase.

Install it in Claude Code (2.1.275 or later) as a plugin, which brings the CLI,
the hooks, the skill and the reviewer agents:

    /plugin install factory-foreman --marketplace alexabreu/factory-foreman

## Commands

| Command | What it does |
| --- | --- |
| `start [<issue>]` | Checks gh, the GitHub remote, the App, publishing and agent-browser, each with what to do; writes a starter `factory-foreman.config.json` from `package.json` when there's none (never overwrites); with an issue, once the default branch on GitHub has a valid config and the tree is clean, cuts `factory-foreman/<issue>` from it, or switches to the one there is, and pushes nothing. Exits 2 while a check fails |
| `note "<text>" [--kind decision\|rejected\|question] [--why "<text>"] [--considered "<text>"] [--blocking] [--step s] [--slice n]` | Logs a decision in your private log for the issue, with why it was made and what else was considered; a decision or rejected option is a proposal until the person keeps it |
| `note --keep <id> [<id>…]` / `--edit <id> ["<text>"] [--why "<text>"] [--considered "<text>"]` / `--drop <id>` | Keeps or rewrites a proposed or extracted note as the person's decision (they confirm it, like an approval), or discards it |
| `note --extract --transcript <path> [--session <id>] [--event <name>]` | Extracts notes from a session transcript (run by the session hooks) |
| `draft <shape\|design> [--reset]` | Prints the drafting brief and writes the draft file |
| `wireframes design` | Renders each wireframe page to PNG with agent-browser, makes pages and images one local commit by the App, and links them in the draft at that commit; the App publishes it with the Design |
| `review <shape\|design> [--headless]` | Prints one brief per reviewer with the draft's hash; `--headless` runs them through a command |
| `review save <shape\|design> --findings <file>` | Saves the settled findings for the draft as it is now |
| `checkpoint <shape\|design> [--draft <file>]` | Checks the draft and its saved review, and posts it as the next version |
| `amend <shape\|design> --reason "<why>"` | Changes an approved version: minor (vN.M, keeps the approval) or material (vN+1, needs one) |
| `approve <shape\|design> v<N>` | A person approves that version: in a Claude Code chat the harness asks them (see Approving from the chat), or in their own terminal it shows the criteria (or slices) and asks y/N |
| `slice open <n>` | Cuts slice n's branch and draft PR, stacked on the slice below, pinned to the approved Shape and Design |
| `slice tests <n> [--save]` | Briefs the test-verification-engineer, then freezes the AC tests it committed and its show scripts, kept off the branch |
| `slice review <n>` / `slice review save <n> --findings <file>` | Code review of the slice's head commit, settled like Shape and Design reviews |
| `slice iterate [<n>]` | Light checks, the AC gate, the saved review and the show scripts; then pushes, tags and posts the iteration |
| `approve slice <n>` | A person approves the slice PR's head (they can't on GitHub if they opened it), and the App merges it once CI is green |
| `slice merge <n>` | When CI went green after the approval: a person confirms, and the App merges the slice at its approved head |
| `slice list` | Each slice: state, PR, owner, iterations and pinned versions |
| `feature open` | Once every slice is merged, the App opens the feature PR into the default branch, or updates it (the last slice's merge does this itself) |
| `status` | Each step's latest and approved version, open blocking questions, and slices (stale ones flagged) |

Every issue command takes `--issue <n>`, or reads it from a `factory-foreman/<n>`
branch, and `--json` for machine-readable output. A refusal exits with code 2
and says what is missing; any other error exits with code 1.

## Who posts what

Factory output (the Shape, Design, Changelog and Decisions artifacts, the
records, the issue body) posts as the factory's GitHub App. Decisions live only
in the Decisions artifact, a table (`| Date | Decision | Why | Considered | By | Step |`) with a version per checkpoint and approval;
the issue body just counts them and points there, and each Changelog entry says
how many decisions its version added. A Decisions table an older version left in
the body moves into the artifact the first time it's written. Rows written before the Why and
Considered columns are read with those cells empty, and rewritten that way the next time a row is added. Approvals post under the approver's own
`gh` login, so a person's login only carries their own words, and an approval
counts only when it comes from the person it names and they have write access.

The App's key never touches a developer's machine. It lives in one publisher
repo, `alexabreu/factory-foreman` (built into the package, so a branch can't
name another App), as the secret `FF_APP_PRIVATE_KEY` with the variable
`FF_APP_ID`, in an environment `factory-foreman-publish` that allows
deployments from `main` only, next to `.github/workflows/publish.yml`.

A command queues the App's writes and publishes them in a batch whenever it
next needs GitHub, and when it ends (even if it stopped part way; an
interrupted command drops what's queued). It uploads the batch to the target repo
as a raw blob, kept by `refs/factory-foreman/publish/<id>/batch` (no branch shows,
and a blob has no author or commit, so nothing is written under your name), and
dispatches the workflow, which posts as the App and stores the results in a
commit of its own under `.../result`. Each batch takes one
workflow run, about a minute, and the command waits for it. Commands check
what they post as they go, so a checkpoint takes about five runs: several
minutes.

The workflow writes only the issue body, comments, issue artifacts, media
commits (see Wireframes), slice merges and the feature PR, only for
someone who can write to the target repo, and each batch only once. Starting it
needs write access to the publisher repo, so today only its owner can publish.
Anyone who can push to the publisher's `main` can change the workflow that
holds the key, so protect `main` there with required reviews.
The App needs Contents, Issues and Pull requests read and write, and must be
installed on the target repo.

## Reviews

`reviewers` in the config names the reviewer agents per step; a name ending in
`?visual` is used only when there is a visual criterion. The package ships six:
`test-verification-engineer`, `software-architect`, `ux-designer`,
`code-reviewer`, `product-engineer` and `principal-engineer`. Each loads the
repo's `standards-*` skill for its role when there is one. Steps listed in
`secondOpinion.steps` also get a brief for `secondOpinion.command`, which by
default is the other vendor's model: `claude -p` under Codex, `codex exec -`
everywhere else (give one argv, or one per harness with a `default`; Claude
Code started from inside Codex counts as Codex, so set `command` there), and
`review.headless.command` (default `codex exec -`) runs briefs for `--headless`,
which is for harnesses without subagents and for CI; Claude Code and Codex run
reviewers as native subagents by agent name. Each command reads its brief on
stdin.

A draft gets at most `review.maxRounds` review rounds (default 2); `draft
--reset` starts them over. Round 1 briefs every reviewer. A draft changed since
the last round always goes back: round 2 re-briefs every reviewer with what
changed and how their findings were settled (a reviewer new since round 1 gets
the full draft). A third `review` is refused: what's left is the person's to settle, or
an open question. The saved review records its round.

## Hooks

APM deploys one hook file to Claude Code, Codex and VS Code / Copilot:

- **Approve guard** (`PreToolUse` on shell commands): denies `factory-foreman
  approve`, `factory-foreman slice merge`, `gh pr review`, `gh pr merge` and
  `gh api` writes of PR reviews or merges, however they are wrapped. In a
  Claude Code chat it asks the person instead: the factory-foreman commands
  with what they would do, and a `gh` merge in its fixed shape with the pull
  request it would merge. It stops honest mistakes; it isn't a sandbox.
- **Capture** (`PreCompact`, `SessionEnd`, `Stop`): on a `factory-foreman/<n>`
  branch, hands the transcript to `note --extract` in the background. It reads only what is new, asks a small
  model (`capture.claude`, or `capture.codex` under Codex) for decisions,
  rejected options and questions, each decision with a short why and what
  else was considered (about 300 characters at most, D80), and logs them unconfirmed. `Stop` waits until
  `capture.minChars` of new text. It never blocks or fails a session.
  Only what the person says is extracted (the agent's turns are context, and
  text a harness injects isn't the person); a stretch with nothing from the
  person makes no model call. A session has no person in it when it's a
  headless Claude agent (`claude -p` or the SDK), CI, or a run an orchestrator
  marks with `FACTORY_FOREMAN_NO_PERSON=1` (needed for `codex exec`, which looks
  like interactive Codex); `FACTORY_FOREMAN_PERSON=1` says a person is there
  (ignored under a headless Claude agent).
  There, capture doesn't run, notes written by hand stay unconfirmed, `note
  --keep/--edit/--drop` refuses, and checkpoint posts without the unconfirmed
  notes and names them in its comment. They're kept for the person: once kept,
  the next checkpoint posts them.

## Approving from the chat

In Claude Code, the person approves without leaving the chat. They tell the
agent to approve; it runs `factory-foreman approve …` (or `approve slice`,
`slice merge`) as one plain command. The approve hook has factory-foreman check
everything and say what would happen, then has Claude Code ask the person in
its own permission prompt: the version and its slices, or the PR's head
commit, iteration and CI. Their Allow is the approval: it's posted under their
GitHub login, marked `"via": "claude-code-ask"`, with digests of the chat session
and of the tool call you allowed. `factory-foreman verify <record.json> --transcript
<session.jsonl>` (the chat's own transcript, not a subagent's) matches a record to
that call in your chat history. A match shows the record is consistent with the
chat, not who tapped Allow: the transcript is a file on your machine. Approving a slice merges it
once CI is green.

The command must be plain: `factory-foreman approve …` (or `npx` /
`pnpm exec factory-foreman …`), with nothing before it and no chains, pipes,
redirects or variables. The hook never runs the agent's text: it runs the
factory-foreman plugin's own CLI (never a copy inside the repo or on PATH)
with the command's arguments, and the command that runs after Allow is that
same program, by path. Without the plugin installed, it refuses.

Behind the prompt is a one-shot ticket in `~/.factory-foreman/asks`, for
exactly that command and what it would act on (including who approves and,
for a merge, into which branch), good for ten minutes. The command uses it up,
and refuses if any of that changed since the person was asked. A settings
allow rule doesn't silence the prompt (tested with `claude -p`, which then
refuses). Headless and SDK runs (an `sdk-…` entrypoint), and the
`bypassPermissions` and `dontAsk` modes, which don't ask a person, refuse
approvals outright. An app that answers Claude Code's prompts with its own code
(a custom permission tool) answers these too, so don't give it this plugin. `auto` mode asks:
Claude Code sends a hook's "ask" to the person, not to its classifier, and in a
Claude project thread the prompt appears in that thread for the person to tap.
Asking again replaces the earlier ticket for the same thing.

The guard's rules on `gh` merges, reviews and comments, and the merge ask
below, apply only in a repo that uses factory-foreman (a
`factory-foreman.config.json` in the session's folder or a parent, up to the
repo's root); hand-written records are refused everywhere: the plugin runs in all of the person's projects,
and leaves the others alone (D76).

Merging a pull request through `gh` is asked about too (D75), in one fixed
shape, so what's shown is all that runs: `gh pr merge <n> -R <owner>/<repo>
--match-head-commit <sha> --squash|--merge|--rebase`, optionally with
`--delete-branch`. The hook looks the pull request up with gh from a fixed
place and shows its title, branches (and fork) and head; after Allow that gh
runs the merge, and GitHub refuses it if the head moved. The base isn't held: a
PR retargeted after the prompt merges into its new base. Refused instead: a PR
GitHub wouldn't merge as it is (missing checks or reviews, conflicts), a PR on
a factory-foreman branch (slices merge through `approve slice`, the feature
branch through the repo's review), other flags, `gh api` and GraphQL merges,
reviews, settings in the hook's environment that point gh elsewhere (`GH_HOST`,
proxies), and Codex. The merge runs with whatever login gh uses in the agent's
shell; on a base with a merge queue, Allow queues it.

A card tap relayed by another agent ("the person tapped Approve") doesn't
approve anything: it reaches the agent as that agent's words, which nothing can
check. Cards are for decisions; approving is the app's own Allow.

What this stops: an agent approving or merging without the person seeing and
allowing it, approving in a mode that doesn't ask, replaying an approval, or
approving something other than what was shown. What it doesn't: a determined
agent runs as the person, with their GitHub login, and could approve through a
route the hook doesn't see (a script, curl with their token). Isolating the
agent's identity would close that; it isn't done.

In Codex, a hook can't ask (its PreToolUse has no "ask"), so a prompt rule in
the person's Codex settings does: `codex/factory-foreman.rules`, copied into
`~/.codex/rules/` (a plugin can't ship rules; the [setup file](../../setup/Set%20up%20factory-foreman.command) copies it). The hooks check two
things Codex's rule can't. Before the command runs, that the chat is set to
"Ask for approval": in "Approve for me" Codex's automatic reviewer answers the
prompt, and Full access never asks. That setting is in the chat's own record
(`approvals_reviewer` in its latest `turn_context`), not in the hook payload.
And that Codex did ask: its PermissionRequest hook, which fires only when Codex
is about to ask the person, marks the ticket (the newest for the same words in
the same chat; the payload has no call id), and the command, which runs with
`CODEX_TOOL_CALL_ID`, uses up its own call's ticket only if it was marked. Of
two identical calls at once, one Approve approves one at most (and a "for this
session" answer to one lets the other through, for those same words). So a missing rule, or an earlier "for this session" answer that lets it
through unasked, refuses instead of approving. The record says
`via: codex-ask`; `factory-foreman verify` reads Claude Code transcripts only.
Another PermissionRequest hook of the person's own that allows shell prompts
would skip Codex's prompt; that's their setup to keep.

## Wireframes

A Design whose approved Shape has a visual criterion needs a wireframe for each
one. The drafting agent writes a small, self-contained, low-fidelity HTML page
per visual criterion at `.factory-foreman/<n>/wireframes/AC-<n>.html` (and
`AC-<n>-<state>.html` for an edge state), laid out like the real component it
extends. A page may refer only to itself (`#…`) or to `data:` URLs: no scripts,
event handlers, frames, links, fonts, images or CSS that loads anything, so it
renders offline and can't pull a local file into a pushed image.

`factory-foreman wireframes design` renders each page to PNG with
[agent-browser](https://github.com/vercel-labs/agent-browser) (`npm install -g
agent-browser`, then `agent-browser install`) and makes the pages and images one
commit with no parent and only `design/` in it, authored by the App, in a bare
repo of its own, `.factory-foreman/media.git`: nothing is written to your repo's
`.git`, your working tree, index and current branch are never touched, and
nothing is pushed. Then it writes the draft's `## Wireframes` section, linked to
that commit. Rendering again without a change keeps the same commit and links.

When you checkpoint, the posted version's images go up: your login uploads each
file as a raw blob (no commit, no author), and the App makes that same commit on
GitHub, in the same workflow run as the Design, checks it has the same id, and
keeps it by the hidden ref `refs/factory-foreman/media/<n>/<commit>`. No branch,
tag or release shows it, the ref keeps it reachable for good, and the issue
branch never carries the media into the product. Plain clones don't fetch these
refs; `git clone --mirror` does. Slice evidence goes the same way, under
`slices/<s>/iter-<k>/`, with the iteration's comment. A render made in another
checkout and never posted can't be posted from this one: render it again here. A
commit whose publish failed part way stays on GitHub unlinked, harmlessly; the
next publish of the same files reuses it.

Each image's alt text carries the image's full sha256, and its link is this
repo's `design/<AC>.png` at that commit with `?raw=true`. Checkpoint reads every
pinned image, from GitHub or from this checkout's media commit, and refuses one
that's missing or doesn't match its hash, so a posted version's images are the ones that were reviewed, and a
changed image makes an amendment material. It also refuses a Design missing a
visual criterion's wireframe, naming an unknown criterion, or holding any other
image (titled, by reference, in HTML, or outside Wireframes). Reviewers
configured with `?visual` (by default `ux-designer`) get the pinned images as
files in their brief and look at them.

## Slices

Once Shape and Design are approved, each slice of the Design is built on its
own branch, `factory-foreman/<issue>-slice-<n>`, with a draft pull request
stacked on the slice below (slice 1 on `factory-foreman/<issue>`). At most
`stackDepth` slices are open at once. A slice pins the approved Shape and
Design; the Design's checkpoint records the Shape it was written against, and
a slice won't open on a pair that doesn't match. A newer Shape awaiting
approval is a warning; once approved, slices pinned below it show as stale in
`status`, and a material amendment names the slices it affects.

1. `slice open <n>`.
2. `slice tests <n>` briefs the `test-verification-engineer`, which reads only
   the approved Shape and Design and writes the slice's AC tests (an `AC-n` in
   each test's title or file name) against its contracts' test ids, as the
   slice's first commit, plus a show script per visual AC in
   `.factory-foreman/<issue>/show/<n>/`, which is ignored: show scripts never
   go on a branch. `slice tests <n> --save` freezes them: only test files in
   the commit, every owned AC covered, a show script for every visual AC, and
   each test failing at base for a reason the slice fixes (the base half of
   the AC gate), so a hollow test is caught while it can still be fixed. The
   show scripts are frozen into a media commit under `slices/<n>/show/` (like
   evidence, below), pinned with their hashes in the slice record (D82).
   A tests commit that still holds show scripts (files matching
   `tests.show.files`) is refused with where to move them; a slice frozen
   before D82 keeps reading its show scripts from its tests commit. Replacing
   them shows the person each script's AC, what it says and its hash, and the
   approval holds only for those exact scripts.
3. Build the slice, `slice review <n>`, settle the findings, `slice review save`.
4. `slice iterate` refuses unless the frozen tests and show scripts are
   unchanged (the show scripts read from their media commit, here or on
   GitHub), the diff stays within the slice's files plus `sharedFiles` and
   `budgets.sliceLines` (and never touches `factory-foreman.config.json`), the
   review of that commit is saved, the light checks pass, the AC gate passes,
   and every show script replays. Then it pushes, tags
   `factory-foreman/<issue>/slice-<n>/iter-<k>` and the App posts the iteration
   on the PR.
5. A person runs `slice merge <n>`: the PR must be approved at its head commit
   by someone with write access, CI green there, and the slices below merged.
   GitHub won't let a PR's author approve it, so the person who opened the
   slice PR can run `approve slice <n>` in their terminal instead: it posts an
   approval of the head commit under their own login on the PR, and a new
   commit needs a new one. With `approvals.requireSecondApprover`, only a
   GitHub review by someone else counts.
   A terminal approval is only as strong as the approve guard: the guard
   refuses an agent posting a record by hand, or a PR comment whose text it
   can't see (from a file, a variable or a command's output).
   It stops an honest agent, not a determined one: a script, curl with the
   person's token, or a GitHub MCP tool isn't seen. Isolating the agent's
   credentials is the real fix, and it's deferred.
   It merges exactly that commit and retargets the slice above.

The rules a slice is held to (tests, checks, budgets, `sharedFiles`,
reviewers) are read from the config at the slice's base, so a slice can't
loosen them for itself.

**The feature PR** (D81). Once every slice of the Design is merged, the App opens
a pull request from `factory-foreman/<issue>` into the repo's default branch.
Its body: the problem (the approved Shape's first Problem paragraph), links to
the approved Shape and Design, each decision from the Decisions artifact with
its why and what else was considered (approval rows left out), the before and
after screenshot of each visual criterion from the final iteration of the slice
that owns it (the last of each side its comment shows), the slices with their
PRs, and `Closes #<issue>`; @mentions are shown as code, so nobody is pinged.
If that doesn't happen, `feature open` does it, and running it again updates the
title and body of the PR the App opened. It refuses while a slice isn't merged,
once the feature PR is merged, or when someone else opened a PR from the branch.
The publish workflow is sent only the issue number: it checks every slice was
merged and recorded by the App, and that the branch is at the last one's merge,
and builds the title and body from the issue's records itself. The App never
merges it: the repo's own review does, so require a code owner, or a review by
someone other than the last pusher (see docs/github-app.md).

**The AC gate** checks the slice's base and head out into a temporary folder
outside the repo (through a temporary index, only reading `.git`), links the
repo's `node_modules`, copies in the frozen tests and runs `tests.ac.run` on
them. It reads the JUnit reports `evidence.reports` finds, from `tests.ac.cwd`
or the repo root, and judges each failure by its message, not the code frame
quoting the test. At base every test must fail for a reason the slice fixes: an
assertion, an import of a file the slice owns and base doesn't have, or a
locator waiting for a test id the slice's contract adds (one base doesn't
quote outside its show scripts). A test that passes at base, or fails any other
way (a page that won't load, importing an existing file under a wrong name), is
refused; a package that can't be found while the repo has no `node_modules`
asks for an install first. At head the runner must exit 0 and every frozen file
and owned AC must have a passing test.
The gate proves the tests fail before and pass after; whether they assert
enough is for the reviewers.

The AC tests' files and runner have no defaults, since they're each repo's own;
`slice tests` and `slice iterate` refuse until they're set:

```json
{
  "tests": {
    "ac": { "files": ["e2e/**/*.e2e.ts"], "run": ["npx", "playwright", "test"], "cwd": ".", "timeout": 600000 }
  },
  "checks": { "tiers": { "slice": [ { "name": "types", "run": ["npx", "tsc", "--noEmit"], "when": "changed:src/**" } ] } },
  "preview": { "start": ["npm", "run", "dev", "--", "--port", "5174", "--strictPort"], "url": "http://localhost:5174" }
}
```

A contract belongs to the slice it names (`"slice": 2`), or else to every slice
owning one of its files. The truth about a slice is the App's latest record on
its pull request, found by the slice's branch; `.factory-foreman/<n>/slices.json`
is only a copy of it, never read back as truth.

## Evidence

Each iteration also publishes evidence for a reviewer, in a media commit of the
App's under `slices/<n>/iter-<k>/` (the same plumbing as wireframes: your
checkout and its `.git` untouched), linked from the iteration comment and
pinned to that commit. `evidence.providers` names who collects it; the default
is the built-in `agent-browser`, which replays each frozen show script against
the app (`preview`) at the slice's base and at its head, with a screenshot once
the page is open and another where the script ends. At head every script must
run to the end.

Other providers are packages installed in the repo and named in the config.
Core knows no test framework; `@factory-foreman/evidence-playwright` records a
video of each AC test while the gate runs them at head, through an overlay
config that imports the repo's own Playwright config:

```json
{ "evidence": { "providers": ["agent-browser", "@factory-foreman/evidence-playwright"] } }
```

A provider is a package whose default export is `{ name, collect, headRun? }`:
`collect({ ctx, slice, base, head, config, top, cwd, out })` writes files into
`out` and returns `{ ok, files: [{ path, name, kind, label }], links, summary }`;
`headRun({ run, env, cwd, config })`, if given, adjusts the gate's head run of
the AC tests, and that provider collects from the run's checkout. A provider
that isn't ok stops the iteration before anything is pushed.

## Known limitations

**The AC gate errs on the side of refusing at base.** It reads Playwright's
JUnit text, and some legitimate base failures look like ones the slice can't
fix, so they're refused (write the test another way):
- a wait on a new test id that only ends when an `afterEach` hook times out
  (Playwright says the action "ended with the test", which a click left running
  beside a hang also says);
- a new test id reached only through a regex (`getByTestId(/…/)`), a compound
  CSS selector, or a `filter({ has: … })`;
- a body timeout and an after-hook timeout in the same failure.

**Wireframes don't render inside Codex's sandbox.** agent-browser needs the
sandbox's network on to open its local socket, and even then Chrome can't start
inside Codex's sandbox without `--no-sandbox`. Under Codex, `wireframes design`
checks the pages, then refuses and gives the command for the person to run in
their own terminal; the agent then re-reads the draft, which that run updates,
and carries on. Possible solutions:

1. An opt-in setting that passes `--no-sandbox` to Chrome only under Codex:
   reasonably safe, since the pages are self-contained and can't load anything
   or run scripts, but it switches off one of Chrome's safety layers.
2. Render in CI with a GitHub Action once the pages are pushed through the
   media repo (which still needs network): no local browser, at the cost of a
   workflow and a wait for CI.
3. Generate wireframes as SVG, which GitHub renders directly, removing the
   browser step: loses the fidelity of laying them out with HTML and CSS.
4. Revisit if Codex's sandbox gains a way to allow Chrome.

**Slices need a writable `.git` to commit.** `slice open`, `slice tests --save`
and `slice iterate` commit and push. Codex's workspace-write sandbox makes
`.git` read-only, so there they refuse until the person adds `.git` as a
writable root; `slice iterate` also runs the AC tests in a browser and refuses
inside Codex with the command for the person to run.

**Frozen tests are final once the build is pushed.** `slice tests --save` checks each test fails at base
for the right reason before freezing, but a frozen test that turns out wrong
(it can't pass however the slice is built) is replaced with `slice tests
--replace <n> --save`, before any build commit is pushed, on the person's
Allow; the new tests go through the same base check. After that, the person
closes the slice's pull request and deletes its branch, and the slice is
opened again.

**Show scripts need the preview URL free.** `slice iterate` starts
`preview.start` and refuses if something already answers at `preview.url`.

**Workspace packages resolve to your checkout.** The gate links the repo's
installed `node_modules` into its base and head checkouts. In a pnpm or yarn
workspace those link back to the packages in your working tree, so a slice
that changes a shared workspace package is tested against your copy of it, not
the base's or head's.

**Merging needs CI.** `slice merge` refuses until at least one check or status
has reported on the head commit, and all are green.

## Local state

All local state (drafts, the decision log, saved reviews and capture markers)
lives in the working tree at `.factory-foreman/<issue>/`. The folder ignores
itself with its own `.gitignore`, so it never shows as a change and is never
committed, and nothing is written under `.git`: Claude Code refuses agent edits
there and Codex's sandbox makes it read-only. State is per checkout (each
worktree has its own). It isn't kept anywhere else, so `git clean -dx` and
`git worktree remove` delete it, including notes and reviews not yet posted.
State left at the old `.git/factory-foreman/` path is copied into each checkout
once.

