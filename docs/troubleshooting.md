# Troubleshooting

Problems people have run into, with what you see, why it happens and how to fix it. Most quoted messages are the
ones factory-foreman prints; one, "Executable doesn't exist", is Playwright's.

## Setup

### The setup file takes a long time, or says "Not everything worked"

What you see: the setup window sits at "Claude Code…" or "Codex…" for a while, or ends with "Not everything worked:
Claude Code" (or Codex).

Why: each app fetches this repo's marketplace from GitHub, and the setup file refreshes it and updates the plugin
on every run. When GitHub is slow or unreachable, that waits or fails, and a failed refresh, update or install
puts the app in "Not everything worked" rather than "done". The messages above the summary come from the app and
say why.

Fix: wait for it, or close the window and double-click the file again. Running it again is safe: it refreshes a
marketplace that's already there instead of removing it, so a failed step leaves the plugin you had, and it leaves
alone settings and files that aren't factory-foreman's. If Codex fails again with a message saying the plugin is
already installed, Codex is set up; only its rule copy was skipped, so copy `packages/core/codex/factory-foreman.rules`
into `~/.codex/rules/` by hand.

### Codex refuses an approval: "factory-foreman's Codex hook didn't check this command"

What you see: after you tap Approve, the command refuses with "factory-foreman's Codex hook didn't check this
command, so it can't count as your approval."

Why: Codex runs a plugin's hooks only once you trust them, and it asks you to trust them again after every update
of the plugin. Until then the hook that marks your approval never runs.

Fix: trust factory-foreman's hooks in Codex, then ask again, one approval at a time.

### Codex hooks still don't run after you trust them

What you see: the same refusal as above, in a chat you had open while you installed, updated or trusted the plugin.

Why: a Codex chat keeps the hooks it started with. Chats opened before you trusted the hooks don't run them.

Fix: restart Codex and start a new chat for factory-foreman work.

### The setup check and the merge ask stay quiet in a repo

What you see: no "factory-foreman setup:" message when a session starts, and an agent's `gh pr merge` runs without
Claude Code asking you about it.

Why: the plugin is installed for you, in every project, so its checks and its rules on `gh` merges, reviews and
comments apply only in a repo that uses factory-foreman. That's a repo with `factory-foreman.config.json` in the
session's folder or a parent, up to the repo's root (D76). It still guards factory-foreman's own commands
everywhere.

Fix: commit `factory-foreman.config.json` at the repo's root, and open the session inside the repo.

## Approving

### "This approval's ticket expired. Ask again."

What you see: you tap Allow (or Approve in Codex) and the command refuses with that message, or with "This
approval's ticket is gone: it was used already, or it expired."

Why: when the agent runs an approval, the hook writes a one-shot ticket for exactly that command. It's good for ten
minutes and is used up by the first run. If the prompt waited longer than that, or the agent asked again for the
same thing, the old ticket is gone.

Fix: tell the agent to run the approval again, and answer the prompt within ten minutes.

### "run it as one plain command"

What you see: the approval is refused before you're asked, with "To be asked about it in the chat, run it as one
plain command" (in Codex, "To be asked about it in Codex, run it as one plain command").

Why: the hook only asks about a command it can show you in full. Anything before `factory-foreman`, chains, pipes,
redirects, variables or comments make it refuse. A `gh pr merge` has its own fixed shape: "To be asked about a
merge in the chat, run exactly `gh pr merge <n> -R <owner>/<repo> --match-head-commit <full sha>
--squash|--merge|--rebase [--delete-branch]`".

Fix: tell the agent to run `factory-foreman approve …` (or `slice merge`, `slice tests --replace`) on its own,
starting with `factory-foreman`, `npx factory-foreman` or `pnpm exec factory-foreman`.

### Codex refuses approvals in "Approve for me"

What you see: "This Codex chat is set to "Approve for me", so Codex's auto review would answer instead of you", or
"This Codex chat has Full access, so Codex wouldn't ask you".

Why: in "Approve for me" Codex's auto review answers the prompt, and Full access never asks. Either way the answer
wouldn't be yours, so factory-foreman refuses approvals, merges and test replacements there.

Fix: switch the chat to "Ask for approval" and ask again, or run the command in your own terminal.

### Codex runs the approval without asking you

What you see: "Codex didn't ask you about this command, so it can't count as your approval."

Why: factory-foreman's rule isn't in your Codex settings, or you answered an earlier prompt "for this session", so
Codex let this one through unasked.

Fix: copy the plugin's `codex/factory-foreman.rules` into `~/.codex/rules/` (the setup file does this), then ask
again.

## Slices

### "Something is already serving" the preview URL

What you see: `slice iterate` refuses with "Something is already serving http://localhost:… Stop it, so the show
scripts replay against this slice's app."

Why: the show scripts replay against the app that `preview.start` starts. If your own dev server already answers
at `preview.url`, the scripts would run against your copy, not the slice's.

Fix: stop that server, or give `preview` a port of its own in `factory-foreman.config.json`, for example
`"start": ["npm", "run", "dev", "--", "--port", "5174", "--strictPort"]` with `"url": "http://localhost:5174"`.

### "the repo's dependencies aren't installed (no node_modules)"

What you see: `slice tests --save` refuses with a test that "imports the package …, but the repo's dependencies
aren't installed (no node_modules): install them first".

Why: the gate tests base and head in checkouts of their own and links your repo's installed `node_modules` into
them. With nothing installed, a test can't import any package.

Fix: install the repo's dependencies (`pnpm install`, `npm install` or the repo's own), then save the tests again.

### Every AC test fails at launch: Playwright's "Executable doesn't exist"

What you see: the gate refuses with tests that fail "for a reason the slice doesn't fix", and the reason is
Playwright's "Executable doesn't exist at …".

Why: Playwright can't find the browser build its version needs. The AC tests run with your environment, so if
`PLAYWRIGHT_BROWSERS_PATH` points to a folder without that build (set by a sandbox, another tool, or left over from
an older Playwright), every test fails before it starts.

Fix: run `npx playwright install chromium` in the repo, with the same `PLAYWRIGHT_BROWSERS_PATH` the agent's shell
has, or unset `PLAYWRIGHT_BROWSERS_PATH` so Playwright uses its default folder. Then run the command again.
