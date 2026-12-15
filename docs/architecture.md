# Architecture

How factory-foreman is built today. The plan for the next version is [thin-runner.md](thin-runner.md); decisions
and their sources are in [decisions.md](decisions.md), cited here as Dn.

## The parts

There's no server and no long-running process (D4). The harness is the loop; factory-foreman is a CLI the agent
runs, plus a skill, reviewer agents and hooks that shape what the agent does.

```mermaid
flowchart TB
  subgraph machine["Developer's machine"]
    person([Person])
    harness["Harness: Claude Code or Codex<br/>(agent, subagents, permission prompt)"]
    skill["Skill and reviewer agents<br/>packages/core/apm/.apm"]
    hooks["Hooks<br/>approve guard, capture"]
    cli["factory-foreman CLI<br/>packages/core/src"]
    state[(".factory-foreman/&lt;issue&gt;/<br/>drafts, notes, reviews")]
  end
  subgraph publisher["alexabreu/factory-foreman"]
    wf["publish.yml<br/>environment factory-foreman-publish<br/>holds the App key"]
  end
  subgraph target["Target repo on GitHub"]
    issue["Issue: body, artifacts, comments"]
    prs["Slice branches and PRs,<br/>the feature PR"]
    refs["Hidden refs:<br/>publish batches, media"]
  end
  person <--> harness
  skill --> harness
  hooks -. PreToolUse, Stop, PreCompact, SessionEnd .-> harness
  harness -- runs --> cli
  cli <--> state
  cli -- "person's gh login: branches, PRs,<br/>tags, merges, approvals" --> prs
  cli -- "person's gh login: approvals" --> issue
  cli -- "person's gh login: batch and media blobs" --> refs
  cli -- "dispatch (repo, ref, sha)" --> wf
  wf -- "App token, target repo only" --> issue
  wf -- "slice records, merges,<br/>the feature PR" --> prs
  wf --> refs
```

| Part | Job | Where |
| --- | --- | --- |
| CLI | Stage order, structure checks, reviews, the AC gate, every GitHub read and write | `packages/core/src` |
| Skill | Tells the agent the stages, when to run which command, and how to change course | `packages/core/apm/.apm/skills/factory-foreman` |
| Reviewer agents | Six personas the review briefs name: test-verification-engineer, software-architect, ux-designer, code-reviewer, product-engineer, principal-engineer | `packages/core/apm/.apm/agents` |
| Approve guard hook | Denies an agent approving, merging or writing records on its own; turns an approve command into the harness's permission prompt | `packages/core/apm/guard/approve-guard.mjs`, `approve-ask.mjs` |
| Capture hook | Pulls the person's decisions out of the session transcript as notes to confirm | `packages/core/apm/guard/capture-hook.mjs`, `src/capture/extract.mjs` |
| Publish workflow | The only place the App's key is used; makes the App's writes | `.github/workflows/publish.yml`, `src/github/publish-run.mjs` |
| Evidence providers | Screenshots of show scripts (built in), videos of the AC tests (optional package) | `src/evidence`, `packages/evidence-playwright` |

The plugin (`packages/core`, installed once per person) carries the CLI in `bin/`, the hooks in `hooks/`, the
skill and the agents. Its hooks run from the app's plugin folder, outside any repo, and only ever run the plugin's
own CLI. APM deploys the skill and agents into a repo when it wants them pinned, and no hooks (D69, D70).

## One feature, end to end

```mermaid
sequenceDiagram
  actor P as Person
  participant A as Agent
  participant X as Harness
  participant C as CLI
  participant R as Reviewer subagents
  participant G as GitHub
  P->>A: Work on issue #n
  A->>C: draft shape
  C-->>A: brief, notes since last version
  A->>C: review shape
  C-->>A: one brief per reviewer
  A->>R: briefs
  R-->>A: findings
  A->>C: review save (every finding settled)
  A->>C: checkpoint shape
  C->>G: as the App: Shape vN, Changelog, Decisions, issue body, record
  A->>X: approve shape vN
  X-->>P: Allow? (its own permission prompt)
  P->>X: Allow
  X->>C: approve shape vN
  C->>G: as the person: approval record
  Note over A,C: Design follows the same loop, plus wireframes
  A->>C: slice open 1, slice tests 1 --save
  A->>A: build the slice
  A->>C: slice review 1, slice review save 1, slice iterate
  C->>G: as the person: push and tag. As the App: iteration comment with evidence
  A->>X: approve slice 1
  X-->>P: Allow?
  P->>X: Allow
  X->>C: approve slice 1
  C->>G: as the person: slice approval, and the merge if CI is already green
  Note over C,G: after the last slice's merge
  C->>G: as the App: the feature PR into the default branch
```

1. **Shape** says what the feature must do: a lead, the problem, who it's for, what's out of scope, and a table of
   acceptance criteria (AC-1, AC-2…), each marked visual or not. **Design** says how: the approach, contracts
   (each with the test ids the UI will expose), what a reviewer sees for each visual AC, wireframes, and the
   numbered slices with the ACs and files each one owns. `src/steps/structure.mjs` checks both before posting.
2. **Review.** `review` writes one brief per configured reviewer, plus a second opinion from the other vendor's
   model for the steps that ask for it. The agent runs them as subagents and settles every finding (accepted,
   changed, or overruled with a reason). A draft gets at most two rounds by default (`review.maxRounds`), and `draft --reset` starts them over; a
   changed draft always gets the second, which re-briefs every reviewer on what changed. `checkpoint` refuses a draft whose saved review doesn't match it, and, before the last round, one that changed since its latest round was briefed.
3. **Checkpoint** posts the draft as the next version. **Amend** changes an approved version: minor (criteria, contracts, visual behaviors,
   slices and wireframes unchanged; keeps the approval) or material (a new version that needs approval, naming the slices it affects).
   An amended version opens with "Changed since vN, because …": the reason, the items added, changed and removed, and the
   slices it touches (`src/steps/changes.mjs`). The block is the factory's: a draft read back from that version drops it, a
   draft that contains it is refused (with a pointer to `draft --reset`), reviewer and test-writer briefs leave it out, and the
   Allow prompt for an amended version repeats the reason. While a material amendment awaits approval, the next version (checkpoint
   or amend) is still measured against the last approved one and carries the reason forward. One function in `structure.mjs`,
   `structuralItems`, says what counts as a structural item; minor-vs-material, the block and the affected slices all build on it. Merged slices stay as they
   are; once a material amendment is approved, every open slice pinned to the older version is stale (status says so, and its
   tests can't be written) until it is rebuilt against the new one (D77).
4. **Slices.** Each slice gets its own branch, `factory-foreman/<n>-slice-<k>`, with a draft PR stacked on the
   slice below. Its acceptance tests are written first, from the Shape and Design only, and frozen. `slice
   iterate` refuses unless the frozen tests are unchanged, the diff stays inside the slice's files (plus
   `sharedFiles`) and line budget, the review is saved, the configured checks pass, the AC gate passes, every show
   script replays and every evidence provider succeeds. Show scripts never go on a branch (D82): the test engineer
   writes them in `.factory-foreman/<n>/show/<k>/`, `slice tests --save` freezes them into a media commit under
   `slices/<k>/show/` and the slice record pins it and each script's hash; replays read them from there
   (`src/slices/frozen-show.mjs`) and refuse one that's missing or changed. If CI isn't green yet when the person approves a slice, they
   merge it later with `slice merge`, with another Allow.
5. **Feature PR.** Once every slice of the Design is merged, the App opens the feature PR from `factory-foreman/<n>` into
   the default branch (`src/commands/feature.mjs`, D81). Its body is for the team's review: the problem, the approved
   Shape and Design, each decision with its why and what else was considered, the before and after of each visual
   criterion from the final iteration of the slice that owns it, and the slices with their PRs. `feature open`
   opens it, or brings up to date the one the App opened, by hand; it refuses while a slice isn't merged. The
   feature-pr write names only the issue: the workflow checks, as the App, that every slice was merged and recorded
   by the App and that the branch is at the last one's merge, and builds the title and body from the issue's trusted
   records itself. The team's review merges it.

## The AC gate

`src/slices/gate.mjs` proves a slice's tests fail before it and pass after it. It checks out the slice's base and
head into temporary folders outside the repo (reading `.git` only), links `node_modules` (or clones it, with
`exportPackages: "clone"`), copies in the frozen
tests and runs the repo's own runner on them, reading JUnit reports.

```mermaid
flowchart LR
  base["Base checkout<br/>+ frozen tests"] --> run1[Run each test file alone]
  run1 --> why{"Why did it fail?"}
  why -- "assertion" --> ok1[OK]
  why -- "imports a file the slice adds" --> ok1
  why -- "waits for a test id the contract adds" --> ok1
  why -- "passed, skipped or anything else" --> no1[Refused]
  head["Head checkout<br/>+ frozen tests"] --> run2[Run all]
  run2 --> pass{"Runner exits 0, no test fails or is newly skipped,<br/>every file and owned AC has a passing test?"}
  pass -- yes --> ok2[OK]
  pass -- no --> no2[Refused]
```

The rules a slice is held to are read from the config at the slice's base, so a slice can't loosen them for
itself.

## Where things live

| What | Where | Written by |
| --- | --- | --- |
| Shape, Design, Changelog, Decisions | Issue artifacts, a new version per checkpoint | The App |
| Status, changelog lines, decision count | The issue body, between `<!-- factory-foreman:… -->` markers | The App |
| Checkpoint and slice records | Hidden JSON in comments on the issue and slice PRs | The App |
| Approvals | Hidden JSON in comments | The person's own `gh` login |
| Slice branches, PRs, iteration tags, merges | The target repo | The person's own `gh` login |
| The feature PR | `factory-foreman/<n>` into the default branch | The App |
| Wireframes, frozen show scripts and slice evidence | Commits with no parent under `refs/factory-foreman/media/<n>/<commit>` (D66, D82) | The App |
| Publish batches and results | Blobs and commits under `refs/factory-foreman/publish/<id>/` | Person uploads, App writes the result |
| Drafts, the notes log, saved reviews, `slices.json`, capture markers | `.factory-foreman/<n>/` in the working tree, ignored by itself | The CLI, locally |
| Approval tickets | `~/.factory-foreman/asks`, one-time, 10 minutes | The CLI, locally |

**GitHub is the shared truth; local state is per checkout.** A checkpoint record (`src/issue/records.mjs`) or slice
record (`src/slices/state.mjs`) counts only if the App posted it, and an approval only if the person it names posted it, has write access, and
never edited the comment. `slices.json` is a cache of the App's latest record on each slice PR, never read back as
truth. Everything else under `.factory-foreman/` is the person's working copy and is lost with the checkout.

## Publishing as the App

```mermaid
sequenceDiagram
  participant C as CLI (person's gh login)
  participant T as Target repo
  participant W as publish.yml (factory-foreman repo)
  C->>C: queue writes (body, comments, artifacts, media)
  C->>T: upload batch as a raw blob, kept by a publish ref
  C->>W: workflow_dispatch(repo, ref, sha)
  W->>W: mint App token for the target repo only
  W->>T: check the dispatcher can write, the ref is a blob at sha, and it wasn't published before
  W->>T: make the writes as the App
  W->>T: store results under the batch's result ref
  C->>T: read the result
```

A batch holds up to 50 writes of five kinds: issue body, comment, create artifact, edit artifact and store media
(`src/github/publish.mjs`). Each batch is one workflow run, about a minute, so a checkpoint takes several minutes.
Details, permissions and setup are in [github-app.md](github-app.md).

## Approvals

Approving a Shape or Design, merging a slice, replacing a slice's frozen tests and keeping or editing a note (D83) are a person's steps (D67).

```mermaid
sequenceDiagram
  actor P as Person
  participant A as Agent
  participant X as Claude Code
  participant H as Approve hook
  participant C as CLI
  A->>X: Bash: factory-foreman approve shape v2
  X->>H: PreToolUse
  H->>C: describe it (the plugin's own CLI, never the repo's copy)
  C->>C: write a one-time ticket, bound to this command, 10 minutes
  H-->>X: ask, with the command rewritten to carry the ticket
  X-->>P: "Approve Shape v2: AC-1…" Allow?
  P->>X: Allow
  X->>C: run the rewritten command
  C->>C: use up the ticket, refuse if anything changed
  C->>C: post the approval under P's login, via claude-code-ask
```

The guard denies the other routes it can see: `gh pr review`, `gh pr merge`, API writes of reviews and merges,
and hand-written records. Its `gh` rules, the merge ask included, apply only in a repo that uses factory-foreman (hand-written records are refused everywhere)
(a `factory-foreman.config.json` in the session's folder or a parent, up to the repo's root), since the plugin is
installed for the person and runs in all their projects (D76). One exception, in Claude Code only: `gh pr merge` in one fixed shape (repo, number,
head commit and merge style, nothing else) is asked about instead (D75, `apm/guard/merge-ask.mjs`). The hook
looks the pull request up and shows its title, branches and head; GitHub holds the merge to that head, but not
to the base. It refuses PRs on factory-foreman's own branches and PRs GitHub wouldn't merge as they are. It
stops an honest agent's mistakes; an agent determined to get around it runs as the
person and could. Modes that don't ask a person (headless, `bypassPermissions`, `dontAsk`) refuse approvals.

In Codex a hook can't ask, so a rule in the person's Codex settings (`codex/factory-foreman.rules`) makes Codex ask
before these commands, and the hooks tie the run to that ask (`apm/guard/codex-ask.mjs`). PreToolUse checks the
command and the chat's approval settings, read from the chat's own record (its latest `turn_context`; the hook
payload doesn't say), and writes the ticket for the tool call without changing the command. PermissionRequest, which
fires only when Codex is about to ask the person, marks the newest ticket for the same words in the same chat as
asked (its payload has no call id; of two identical calls at once, one Approve approves one at most). The command runs with the tool call's id
(`CODEX_TOOL_CALL_ID`) and uses up its ticket only if it was asked, so a missing rule, "Approve for me" (Codex's
automatic reviewer answers), Full access or an earlier "for this session" answer all refuse.

**Merges (D68):** after the person's Allow, the App merges the slice through the publish workflow, which
checks the slice's approval again (`slices/merge-gate.mjs`, shared with the CLI, which also checks CI) and merges only the
approved head. The CLI still restacks the slices above with the person's login (`commands/slice.mjs`).

## Capture

The capture hook runs on `Stop`, `PreCompact` and `SessionEnd`. It reads only what's new in the transcript, keeps
only the person's turns as sources (the agent's turns are context), and asks a small model for decisions, rejected
options and questions. Each decision and rejected option carries why it was made and what else was considered, a
sentence or two each and capped at about 300 characters, never the how (D80). They land in the issue's local log (`.factory-foreman/<n>/log.jsonl`) unconfirmed;
so does every decision or rejected option the agent writes with `note`, as a proposal labelled with the model and reasoning
effort the session reports (`Proposed (<model>, <effort> effort)`, or `Proposed`), never the agent (D83). The person keeps, edits or
drops each one, and can edit the why and what was considered as they edit the text. Keeping and editing go through the same ask as
an approval: the guard shows each note in plain words, and the CLI keeps a receipt of the person's confirmation beside the approval
tickets, bound to the note's exact words as shown; the log's op names it, and counts only with it (notes written and confirmed
before D83 still count as they were). Like approvals, this guards against honest mistakes: an agent that sets out to forge local files
under the person's own account isn't stopped locally. The Decisions row credits that login. The agent may drop a note no one kept;
dropping a kept one asks the person. The guard refuses the agent's own writes to `log.jsonl`. Checkpoint posts without unconfirmed notes
and counts them. The next checkpoint posts kept
decisions and rejected options to the Decisions artifact (`| Date | Decision | Why | Considered | By | Step |`; rows
written before D80 are read with those two cells empty, so the merge across versions keeps one of each; a note already
in the table is never written again, so a why or considered added to it later leaves its row as it was) and kept questions to its
Changelog entry. A session with no person in it (headless, CI)
captures nothing.

## Source map

| Folder | What's in it |
| --- | --- |
| `src/cli.mjs`, `src/args.mjs` | The command table, argument parsing, flushing queued App writes on exit |
| `src/commands/` | The commands: note, draft, wireframes, review, checkpoint and amend (`checkpoint.mjs`), approve, slice, feature, status |
| `src/steps/structure.mjs`, `src/steps/changes.mjs` | Parsing and checking Shape and Design drafts; an amendment's "Changed since" block |
| `src/review/` | Reviewer briefs, settlements, review rounds |
| `src/issue/` | Records and trust, issue body sections, the Decisions artifact |
| `src/slices/` | Slice plan, state, the AC gate, light checks, show-script replay |
| `src/evidence/` | Evidence provider loading and the built-in agent-browser provider |
| `src/media/` | Building and publishing media commits |
| `src/github/` | The `gh` client, the publish queue, and the workflow's side (`publish-run.mjs`) |
| `src/approval/` | Approval tickets |
| `src/capture/` | Transcript extraction |
| `src/state/`, `src/config/` | Local state, harness detection, config loading and validation (the schema is `factory-foreman.config.schema.json`) |
| `src/changelog.mjs`, `src/errors.mjs`, `src/util/` | Version diffs, refusals, git and glob helpers |
| `apm/` | The APM package: skill and agents; the hook scripts the plugin runs (`apm/guard`) |
| `.claude-plugin/`, `hooks/`, `bin/` | The plugin: its manifest, its hooks file, and its CLI on the agent's PATH |

## Not built yet

These are decided but not in the code; [thin-runner.md](thin-runner.md) plans them for M1 to M4: provenance per
step (D8, D9), sync of GitHub comments back into the session (D1), `doctor` (D32), an artifact per slice (D35), the
whole-feature review and Verification artifact (D2), slice PRs authored by the App (D31), `gh stack`, and a second
opinion on every slice (D49).
