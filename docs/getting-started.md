# Getting started

One feature, from an issue to merged slices, as you see it. You talk to the agent; it runs the commands. Setup is
in the [README](../README.md#using-it), and every command is in [packages/core/README.md](../packages/core/README.md).

## The whole path

Hexagons are your taps: **Allow** in Claude Code, **Approve** in Codex.

```mermaid
flowchart TB
  issue([Issue n]) --> sd[Draft the Shape]
  sd --> sr["Review: you settle every finding"]
  sr --> sc["Checkpoint: Shape vN on the issue"]
  sc --> sa{{"Allow: approve shape vN"}}
  sa --> dd["Draft the Design, with wireframes"]
  dd --> dr["Review: you settle every finding"]
  dr --> dc["Checkpoint: Design vN on the issue"]
  dc --> da{{"Allow: approve design vN"}}
  da --> so["Slice k: open its draft PR"]
  so --> st[Write and freeze its tests]
  st --> sb["Build, code review, iterate"]
  sb --> sp{{"Allow: approve slice k"}}
  sp -- "CI green" --> sm["The App merges slice k"]
  sp -- "CI not green yet" --> ci[Wait for CI green]
  ci --> smm{{"Allow: slice merge k"}}
  smm --> sm
  sm -- "more slices" --> so
  sm -- "last slice" --> fp["The App opens the feature PR<br/>to the default branch"]
  fp --> done([Merged through your repo's review])
  sb -. change your mind .-> am["Amend Shape or Design, with a reason"]
  am --> ar[Reviewers]
  ar -- "minor: vN.1 keeps the approval" --> so
  ar -- "material: next version" --> aa{{"Allow: approve the new version"}}
  aa -- "Design: open slices go stale until rebuilt" --> so
  aa -- "Shape: amend the Design first" --> am
```

## 1. Start on the issue

Tell the agent which issue: "Work on issue 212 with factory-foreman." It runs `factory-foreman start 212`, which
prints one checklist:

- `gh` is signed in, the repo is on GitHub, the App is installed (it can confirm that only once the App has
  published to the repo), you can publish, and agent-browser is there. Each ✗ says what to do, with a link. If you
  can't publish yet, ask the factory-foreman owner to add you as a collaborator on `alexabreu/factory-foreman`
  (write access), then accept the invite.
- `factory-foreman.config.json`: written from `package.json` when the repo has none, never overwritten. It needs
  your acceptance tests (`tests.ac`); a ✗ says so when it couldn't tell them.
- The config on your default branch on GitHub. Slices and the App's merges read it there, so until it's there
  you see ✗ "commit factory-foreman.config.json to main and push it (or merge a PR), then run start again".
- The branch `factory-foreman/212`, cut from your default branch on GitHub (or the one there already, locally or
  on GitHub), and checked out. With uncommitted changes it stops and says what to commit or set aside, so nothing
  of yours goes along. Nothing is pushed. The commands read the issue number from that branch, and the slices stack on it.

It ends with the next step: draft the Shape. Running it again is safe.

## 2. Shape

The agent runs `factory-foreman draft shape` and writes the draft with you: the problem, who it's for, what's out
of scope, and a table of acceptance criteria (AC-1, AC-2…), each marked visual or not.

As you talk, decisions are noted. Some the agent notes itself. Others the capture hook pulls out of what you said.
Those are guesses, so the agent shows you each one and you keep, edit or drop it. The Shape can't be posted while
any are left. Each decision says why it was made and what else was considered, a sentence or two each. Fix either
when it's wrong or missing: the agent runs `factory-foreman note --edit <id> --why "…" --considered "…"`.

Then the reviewers. The agent runs `factory-foreman review shape` and hands one brief to each reviewer agent your
config names, plus the other vendor's model, if your config turns it on for this step. Each finding comes back
to you, and you settle it: accepted, changed in the draft, or overruled with your reason. If the draft changes
after a review, it goes back to every reviewer before it can be posted, up to `review.maxRounds` rounds. Past that,
what's left is yours to settle: accept it, overrule it with a reason, or make it an open question.

`factory-foreman checkpoint shape` posts it. This takes several minutes, since each batch is a workflow run. On the
issue you'll see:

- the Shape artifact at v1, a Changelog entry and the Decisions table, posted by the factory-foreman App;
- the issue body's status, changelog lines and decision count, updated.

Read it. When you're happy, tell the agent to approve it. It runs `factory-foreman approve shape v1`, and Claude
Code asks you in its own permission prompt, listing the criteria. Your **Allow** is the approval, posted under your
GitHub login. In Codex it's **Approve**, and the chat must be set to "Ask for approval"; in "Approve for me" or
Full access it refuses. A card tap relayed by another agent doesn't count.

## 3. Design

The same loop: `draft design`, `review design`, `checkpoint design`, `approve design v1`. A Design can't be posted
until a Shape is approved.

The Design holds the approach, the contracts (with the test ids the UI will expose), what a reviewer sees for each
visual criterion, and the numbered slices with the criteria and files each one owns. Each visual criterion needs a
wireframe: the agent writes small HTML pages and `factory-foreman wireframes design` renders them to images. In
Codex that command can't run in the sandbox; it gives you a command to run in your own terminal.

The Allow prompt for a Design lists its slices.

## 4. A slice

Slices go in order. For slice 1:

1. `factory-foreman slice open 1` cuts `factory-foreman/212-slice-1` and opens a draft PR on `factory-foreman/212`,
   pinned to the approved Shape and Design and assigned to you.
2. `factory-foreman slice tests 1` briefs the test engineer, which writes the slice's tests from the Shape and
   Design only, and a show script per visual criterion, which it keeps in `.factory-foreman/212/show/1/` (never
   on the branch). `slice tests 1 --save` freezes them, but only if each test fails at the slice's base for a
   reason the slice will fix. A test that already passes, or fails for some other reason, is refused.
3. The agent builds the slice inside its files. `factory-foreman slice review 1` briefs the code reviewer; you
   settle the findings as before.
4. `factory-foreman slice iterate` is the tests gate. It refuses unless the frozen tests are unchanged, the diff
   stays inside the slice's files and line budget, the review is saved, your configured checks pass, every test
   failed before the slice and passes after it, and every show script replays. Then it pushes, tags the
   iteration, and the App posts it on the PR with screenshots from before and after (and videos, if you've added
   the Playwright provider).

If a frozen test turns out wrong before any build is pushed, the agent fixes the tests commit and runs
`factory-foreman slice tests --replace 1 --save`. That's an Allow too, and the new tests go through the same check.

Read the diff and the evidence. Then tell the agent to approve. It runs `factory-foreman approve slice 1`; the
prompt shows the PR, its head commit, the iteration and CI. Your Allow posts an approval of that head under your
login. If CI is green, the App merges exactly that head into its base, and the slice above is moved onto the
right base. If CI isn't green yet, nothing merges. When it is, the agent runs `factory-foreman slice merge 1` and
you tap Allow again. A teammate's approval of the PR on GitHub counts the same.

Then slice 2, and so on. `factory-foreman status` and `factory-foreman slice list` show where things are. When
the last slice merges, the App opens the feature PR (section 6).

## 5. Changing your mind

You can change an approved Shape or Design at any point. Tell the agent what and why. It drafts the change, has it
reviewed, and runs `factory-foreman amend design --reason "…"`.

The new version opens with "Changed since vN, because …": your reason, the items added, changed and removed, and
the slices it touches.

- If the criteria, contracts, visual behaviour, wireframes and slices are unchanged, it's minor. It posts as v2.1
  and keeps v2's approval. Nothing to tap.
- Otherwise it's material. It posts as v3, and you approve it like any version. The Allow prompt repeats the
  reason.

If you ask for changes to an amendment before approving it, the next version is still measured against the last
approved one and keeps the reason.

Merged slices stay as they are. Once a material amendment is approved, every open slice pinned to the older
version is stale: `status` flags it, and its tests can't be written against the old version. After a material
Shape amendment, the Design is amended against it before new slices open.

## 6. The feature PR

When the last slice merges, `factory-foreman/212` holds the whole feature, and the App opens its pull request into
your default branch. Its description is written for your team's review, short:

- the problem, from the approved Shape, and links to the approved Shape and Design;
- each decision, with why it was made and what else was considered;
- **What it looks like:** for each visual criterion, the before and after screenshots from the final iteration of
  the slice that owns it;
- the slices, each linked to its merged PR, and "Closes #212".

If the PR didn't open (the merge says why), or you want it brought up to date, the agent runs
`factory-foreman feature open`. It refuses while any slice isn't merged, and won't rewrite a PR from the branch that
someone else opened.

Merge it through your repo's normal review, on GitHub. The agent can't merge it for you: the merge prompt refuses
factory-foreman branches. The planned whole-feature review and its Verification artifact are in
[thin-runner.md](thin-runner.md).
