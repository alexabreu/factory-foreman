# Changelog

What changed for you in each version, newest first. Decision ids (D76) point to [docs/decisions.md](docs/decisions.md).

## Unreleased

## 0.1.0-alpha.15 (15 Dec 2026)

- The approval prompt leads with what you're approving, in plain words: "You're approving the Shape (v1) for
  #7 “…”:", each criterion or slice with its ids (and a slice's number) in brackets, then who posted it and the
  issue link. A slice
  approval names the slice and its issue first, then its PR, commit, iteration and CI. In Claude Code the prompt
  ends "Allow approves it as you, under your GitHub login. Deny leaves it unapproved."
- A decision the agent notes is a proposal until you keep it: `draft`, checkpoint and the prompt label it with the model and reasoning effort that proposed it. `note --keep` and `note --edit` now ask you, like an approval, showing each note in plain words; `--keep` takes several ids for one prompt. Each Decisions row credits whoever kept it. Dropping a note you kept asks you too. Checkpoint posts without unconfirmed notes and only counts them; they carry over. Notes confirmed before this still post (D83).
- The skill has the agent work the feature out with you as it goes: it posts each draft section and each reviewer's findings in plain words as they arrive, with its suggestion and the change it made, and asks you about anything you'd notice using the feature instead of settling it alone. In a run with no person in it, it notes such a choice as a blocking question and goes on.

## 0.1.0-alpha.14 (15 Dec 2026)

- Each decision says why it was made and what else was considered, a sentence or two each, not how (D80).
  Capture asks for both, `note` takes `--why` and `--considered`, and you see and can edit both when you keep,
  edit or drop a note (`note --edit <id> --why "…"`). The Decisions table gains Why and Considered columns;
  rows written before keep their place, with those cells empty.
- `factory-foreman start [<issue>]` sets a repo up in one command: it checks gh, the GitHub remote, the App,
  whether you can publish and agent-browser, each with what to do and a link; writes a starter
  `factory-foreman.config.json` from `package.json` when there's none; and with an issue, cuts
  `factory-foreman/<issue>` from the default branch, once the config is pushed there and your tree is clean.
  Read-only on GitHub, and safe to run again.
- `slice iterate` and `approve slice` no longer say the person merges the slice: the App merges it after
  `approve slice` (D68).
- When the last slice merges, the App opens the feature PR into your default branch (D81): the problem, the
  approved Shape and Design, each decision with its why and what was considered, before and after screenshots
  for each visual criterion, and the slices. `factory-foreman feature open` opens or updates it by hand.
- Show scripts no longer go on your branches (D82). The test engineer writes them in
  `.factory-foreman/<issue>/show/<slice>/`, and `slice tests --save` freezes them in the App's hidden media ref.
  A tests commit with show scripts in it is refused with where to move them; slices frozen before keep working.
- The AC gate counts a test id as already in the base only when a source or test file names it. Show scripts and
  factory-foreman's own files no longer count.
- A test that imports a package while the repo has no `node_modules` is refused with "install them first", not as
  a file the slice doesn't add. The gate also refuses when `git grep` fails, instead of treating the id as new.
- An amended Shape or Design version opens with "Changed since vN, because …": what was added, changed and
  removed since the approved version, the reason, and the slices it touches. The Allow prompt shows the reason.
- A Shape or Design draft that changes after its review goes back to every reviewer, on what changed, until the
  round cap (D78). A review can't be saved or checkpointed before `review` has briefed the draft.
- A double-click setup file installs the plugin in Claude Code and Codex, and turns on Claude Code's auto-update
  for it (D79). To update in Codex, run it again.

## 0.1.0-alpha.13 (11 Dec 2026)

- The guard's rules on `gh` merges, reviews and comments, and the merge ask, apply only in repos with a
  `factory-foreman.config.json` (D76). The plugin is installed for you, so before this it ran in all your
  projects. Elsewhere it still guards factory-foreman's own commands and refuses hand-written records.

## 0.1.0-alpha.12 (11 Dec 2026)

- Approving a slice (or `slice merge`) has the factory-foreman App merge it after your Allow (D68), instead of
  your own gh login. Before merging, the App checks again that the PR is the slice's own (not a fork), still at the
  approved head, and approved by someone with write access. It marks a draft PR ready only after those checks.
- `requireSecondApprover` is read from the config on the repo's default branch.

## 0.1.0-alpha.11 (10 Dec 2026)

- In Claude Code, an agent's `gh pr merge` is put to you (D75). The prompt shows the PR's title, branches and head,
  and your Allow merges it with your gh login, only at that head and only if GitHub would merge it without
  overrides. It has to be one fixed shape: `gh pr merge <n> -R <owner>/<repo> --match-head-commit <sha>` with
  `--squash`, `--merge` or `--rebase`.

## 0.1.0-alpha.10 (10 Dec 2026)

- Codex's Approve now finds the hook's check: the ticket keeps the whole command.
- The skill, checkpoint hints and help name Codex's Approve instead of a terminal.

## 0.1.0-alpha.9 (10 Dec 2026)

The first plugin release for Claude Code and Codex.

- factory-foreman installs as a plugin in Claude Code and Codex. It brings the CLI, hooks, skill and reviewer
  agents, and checks your setup when a session starts. Hooks run only the plugin's own CLI.
- Breaking: the APM package no longer deploys hooks, only the skill and agents. Install the plugin for the hooks.
  `FACTORY_FOREMAN_CLI` is gone.
- `factory-foreman verify <record> --transcript <session.jsonl>` matches a chat approval record to the tool call
  you allowed.
- You approve with the app's own Allow button in Claude Code, and with Codex's own Approve in a chat set to "Ask for
  approval". Relayed card approvals are retired (D67).
- The App publishes through a central workflow in this repo, not with a local key. It authors every media commit;
  your login uploads only raw blobs. Wireframes and evidence are stored in a hidden ref, not an assets branch.
- Publishing waits for the run when `gh run watch` gives up early.
- A person can replace a slice's frozen AC tests before the build is pushed (`slice tests --replace`).
- Show scripts can find a control by role and accessible name, wait for a number of milliseconds, and take a
  labelled screenshot after every step.
- `slice review save` takes a bare findings list when there's one reviewer.
- `exportPackages: "clone"` clones `node_modules` into exports, for dev servers that serve only their root.
- The AC gate refuses hollow import-only tests and CI where every test is skipped. In a test file the base already
  has, only the tests the slice adds must fail at base. It finds test reports that a glob places under
  `node_modules`, and refuses globs that leave the test copy.
- `slice open` checks the base's test settings before opening a slice.
- Config defaults that no code read are gone.

## 0.1.0-alpha.8 (11 Nov 2026)

- Relayed approvals: a person can turn on a channel, such as card taps in the Claude app, whose approvals an agent
  relays. Retired in 0.1.0-alpha.9.

## 0.1.0-alpha.7 (11 Nov 2026)

- Approve from the chat in Claude Code. The agent runs `factory-foreman approve …` as one plain command, Claude
  Code asks you, and your Allow is the approval, posted under your GitHub login.

## 0.1.0-alpha.6 (10 Nov 2026)

- `factory-foreman approve slice <n>` approves a slice PR's head from your terminal, for when GitHub won't let the
  PR's author approve it. `slice merge` accepts that approval in place of a GitHub review.

## 0.1.0-alpha.5 (10 Nov 2026)

- The AC gate reads real Playwright failures: chained locators, test timeouts, and each top-level error on its own.

## 0.1.0-alpha.4 (10 Nov 2026)

- Capture takes decisions only from what the person says. The agent's turns are context, and text a harness injects
  doesn't count as the person.
- Sessions with no person in them (headless agents, CI, `FACTORY_FOREMAN_NO_PERSON=1`) don't capture.
- Decisions get their own artifact on the issue.

## 0.1.0-alpha.3 (10 Nov 2026)

- Each slice iteration publishes evidence: screenshots of the show scripts at base and head, and optional videos of
  the AC tests from `@factory-foreman/evidence-playwright`.
- A draft gets at most `review.maxRounds` review rounds per version.

## 0.1.0-alpha.2 (10 Nov 2026)

- Slices: one stacked pull request per slice of the approved Design, with AC tests frozen only when they fail at
  base for a reason the slice fixes, and iterations checked by the AC gate.
- `wireframes design` renders the Design's wireframe pages to images.

## 0.1.0-alpha.1 (10 Nov 2026)

- Reviews: `review` briefs the configured reviewers and `review save` keeps their settled findings. A checkpoint
  needs a review of the draft as it is.
- `amend` changes an approved version, as a minor amendment when nothing structural changed.
- `status` shows each step's versions, open questions and slices.
- Session hooks capture decisions, rejected options and questions as unconfirmed notes.
- The approve guard keeps approvals and merges with people.
- Six reviewer agents.

## 0.1.0-alpha.0 (10 Nov 2026)

- Shape and Design checkpoints: `note`, `draft`, `checkpoint` and `approve`. Each version is posted to the issue by
  the factory-foreman App, and approved by a person with write access.
