# factory-foreman

factory-foreman keeps the decisions from your agent sessions on the GitHub issue they're about. You work with
your agent in Claude Code or Codex as usual. The agent runs factory-foreman to move a feature through checkpoints:
a **Shape** (what and for whom), a **Design** (how, and in which slices), then one stacked pull request per
**slice**. Each checkpoint is reviewed by agent reviewers, posted to the issue as a new version with its diff, and
approved by a person.

Everything a reviewer needs is on GitHub: the versions and their changelog, the decisions and why they were made,
wireframes, and for each slice the tests that failed before it and pass after it, with screenshots.

**Status: alpha.** Shape, Design, slices, reviews, wireframes, evidence and the GitHub App publisher work, and are
being tried on a real Flight Components feature. Alpha tags exist (`v0.1.0-alpha.*`); there's no release yet.

## How it fits together

```mermaid
flowchart LR
  person([Person]) -- talks to --> agent[Agent in Claude Code or Codex]
  agent -- runs --> cli[factory-foreman CLI]
  hooks[Hooks: approve guard, capture] -. watch .-> agent
  cli -- "your gh login: branches, PRs, approvals,<br/>batch uploads" --> gh[(GitHub repo)]
  cli -- "dispatch (repo, ref, sha)" --> pub[Publish workflow<br/>in this repo]
  pub -- "as the App: issue body, artifacts,<br/>comments, media" --> gh
```

- **The CLI** (`packages/core`) holds the stage order and every rule. The agent runs it; you don't type commands.
- **The skill, reviewer agents and hooks** (`packages/core/apm`) teach the agent the workflow and guard approvals.
- **The GitHub App** posts the factory's records and artifacts under its own name. Branches, pull requests, tags,
  merges and approvals go out under your login. The App's key never leaves this repo's publish workflow. See [docs/github-app.md](docs/github-app.md).

[docs/architecture.md](docs/architecture.md) has the full picture with diagrams.

## Approving

Approving a Shape or Design, merging a slice, or replacing a slice's frozen tests is always a person's step. In
Claude Code, the agent runs the command and Claude Code asks you in its own permission prompt; your **Allow** is
the approval, and it's posted under your GitHub login. In Codex it's Codex's own **Approve**, in a chat set to
"Ask for approval": a rule in your Codex settings makes Codex ask, and the plugin refuses in chats where Codex
wouldn't ask you ("Approve for me", Full access).

In Claude Code, an agent's `gh pr merge` is put to you too: the prompt shows the PR's title, branches and head,
and your **Allow** merges it with your gh login, only at that head and only if GitHub would merge it without overrides.
factory-foreman's own branches still merge their own way; reviews stay yours on GitHub, and Codex still refuses
`gh` merges.

## Using it

1. Install the [factory-foreman App](docs/github-app.md#installing-it-on-a-repo) on the repo. Publishing also needs
   write access to this repo ([why](docs/github-app.md#running-the-publisher)): ask the factory-foreman owner to add
   you as a collaborator on `alexabreu/factory-foreman` (write access), then accept the invite.
2. Install the factory-foreman plugin. It brings the CLI, the approve and capture hooks, the skill and the
   reviewer agents, and checks your setup when a session starts. On a Mac, double-click
   [setup/Set up factory-foreman.command](setup/Set%20up%20factory-foreman.command). It says what it will change and
   waits for a key press. It installs the plugin from this repo's main branch in Claude Code (2.1.275 or later) and
   in Codex, whichever you have, turns on Claude Code's auto-update for this marketplace, and copies the Codex rule
   into `~/.codex/rules/`. Sign in to `gh`.

   After that, Claude Code picks up new versions by itself, a few minutes into a session. Codex doesn't. To update,
   double-click the setup file again (it also copies the newest rule), then trust the plugin's hooks again, since
   Codex asks after every update. Start a new Codex chat once you've trusted them; chats opened before don't run
   the hooks.

   To set it up by hand instead: in Claude Code,
   `/plugin install factory-foreman --marketplace alexabreu/factory-foreman`. In Codex, install the same plugin
   from the same marketplace, trust its hooks, and copy `packages/core/codex/factory-foreman.rules` into
   `~/.codex/rules/`.
3. Ask your agent to run `factory-foreman start` in the repo. It checks that `gh` is signed in, the repo is on
   GitHub, the App is installed and you can publish, and that agent-browser is there, and says what to do, with a
   link, for anything that isn't. When the repo has no `factory-foreman.config.json`, it writes one from
   `package.json` (package manager, Vitest, Jest or Playwright, and a Vite, Next or Astro preview); it never
   overwrites one. Read it, commit it to the default branch and push it (or merge a PR): slices and the App's
   merges read it from the default branch on GitHub, so `start` cuts no issue branch until it's there (the
   settings are in [packages/core/README.md](packages/core/README.md#slices)). Running it again is safe. To pin the skill and agents per repo, deploy them with
   [APM](https://github.com/microsoft/apm) from `packages/core/apm`; APM doesn't deploy the hooks, the plugin does.
4. For wireframes and show scripts, install [agent-browser](https://github.com/vercel-labs/agent-browser).

Then ask your agent to start on an issue: `factory-foreman start <issue>` runs the same checks and cuts
`factory-foreman/<issue>` from the default branch once the config is on it, as long as you have no uncommitted
changes. [packages/core/README.md](packages/core/README.md) is the full reference:
every command, the config, hooks, the AC gate, evidence and known limitations.

## Docs

| Doc | What it's for |
| --- | --- |
| [docs/product.md](docs/product.md) | What it's for, who it's for, and what it doesn't do |
| [docs/getting-started.md](docs/getting-started.md) | One feature from an issue to merged slices, as you see it |
| [docs/architecture.md](docs/architecture.md) | How it's built today, with diagrams |
| [docs/github-app.md](docs/github-app.md) | The App: what it writes, its permissions, the publisher, installing it |
| [packages/core/README.md](packages/core/README.md) | The CLI reference |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Common problems: what you see, why, and the fix |
| [CHANGELOG.md](CHANGELOG.md) | What changed in each version |
| [docs/decisions.md](docs/decisions.md) | Every decision, with its source |
| [docs/thin-runner.md](docs/thin-runner.md) | The plan for the next version (M1 to M4), paused while the prototype runs a real feature (D59) |
| [docs/spikes.md](docs/spikes.md) | Spike results, and how to re-run them from `tools/spikes` |

## Working on it

Node 22.18+ or 24.2+, and pnpm 10.

```sh
pnpm install
pnpm check        # lint and every package's tests
```

`packages/core` is the CLI, skill, agents and hooks. `packages/evidence-playwright` is an optional evidence provider
that records videos of the AC tests. `fixtures/sample-target` is a small Vite app for spikes and manual runs.
`tools/spikes` holds the spike scripts, which don't ship.
