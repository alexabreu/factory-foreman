# factory-foreman: the product

How it's built is in [architecture.md](architecture.md); one feature, step by step, is in
[getting-started.md](getting-started.md).

## The problem

I build features with an agent in Claude Code or Codex. The sessions go well, and then most of what happened in
them is gone. On Tuesday we ruled out a modal because the list has to stay visible. By Thursday the session has
been compacted, the next one starts fresh, and the only record is a large pull request.

It's worst for reviewers. They see the diff, but not what was asked for or what was ruled out. So they ask in
comments and I answer from memory, or they approve something they can't really judge.

Approvals are loose too. "Looks good, go ahead" typed into a chat approves something, but nobody can say later
which version it was, and the agent could have typed it.

## Who it's for

A developer who works with Claude Code or Codex on a GitHub repo, and the people who review their work.

The developer stays in their agent session and doesn't type commands. The reviewers stay on GitHub, where they
already look, and find the decisions, versions and evidence on the issue and the pull requests.

## What it does

factory-foreman moves a feature through checkpoints on its GitHub issue:

- The Shape says what the feature must do and for whom: the problem, what's out of scope, and numbered
  acceptance criteria.
- The Design says how: the approach, the contracts the tests will use, wireframes for anything visual, and the
  numbered slices that build it.
- Each slice is one small stacked pull request, with its own frozen acceptance tests.

Before a Shape or Design is posted, reviewer agents read it, and the other vendor's model can give a second
opinion. You settle every finding first. If the draft changes after a review, it goes back to every reviewer, up
to `review.maxRounds` rounds; past that, what's left is yours to settle.

Each checkpoint posts to the issue as a new version, with a changelog. Decisions you make in the chat are pulled
out as you go; you keep, edit or drop each one, and the kept ones go into a Decisions table on the issue. Each
row says what was decided, why, and what else was considered, in a sentence or two each, not how. Approval rows
leave Why and Considered empty.

You approve each version, and each slice, with the harness's own permission prompt: **Allow** in Claude Code,
**Approve** in Codex. The prompt shows what you're approving, and the approval is posted under your own GitHub
login, tied to exactly that version or commit.

You can change your mind at any point. An approved version is changed with an amendment, which opens with
"Changed since vN, because …" and lists what was added, changed and removed, and which slices it touches. Small
wording changes keep the approval. Anything that changes the criteria, contracts, visual behaviour, wireframes or
slices needs approving again.

A slice is held to its tests. They're written first, from the Shape and Design only, and frozen. The slice is
refused unless each test failed before it and passes after it, and unless it stays inside its files and line
budget. In each iteration, each visual criterion is shown in screenshots at the slice's base and head.

## The value

Decisions survive the session. The next session, or the next person, starts from the issue.
Changing course is cheap because the change is recorded with its reason.

Reviewers get small pull requests, each tied to its criteria and the tests for them.

An approval names a version or commit, is asked of a person in the app's own prompt, and posts under the
approver's login.

## A day with it

You ask your agent to pick up issue 212. It drafts a Shape with you, and notes what you decide about scope. The
reviewers come back with six findings; you accept four and overrule two, with a reason. The Shape posts to the
issue as v1. You tell the agent to approve it, Claude Code asks, and you tap Allow.

The Design goes the same way, with wireframes. Slice 1 opens as a draft pull request, and its tests are frozen
before any code. The agent builds it, the code reviewer reads it, and the iteration posts with screenshots. You read
the diff and tap Allow. Once CI is green the App merges it.

Halfway through slice 2 you realise a contract is wrong. You tell the agent. It amends the Design, the reviewers
read the change, and v3 posts with "Changed since v2, because …" at the top. You approve it, and slice 2 is
rebuilt against it.

## What it doesn't do

- It doesn't build or host your app. It runs your own preview command to take screenshots.
- It isn't a sandbox. The approve guard stops an honest agent's mistakes. An agent determined to get around it runs
  as you, with your GitHub login, and could. Isolating the agent's credentials is deferred.
- It doesn't replace your repo's review. The feature branch merges into your default branch through your normal
  pull request review.

## Status

Alpha. Shape, Design, slices, reviews, wireframes, evidence, amendments and the GitHub App publisher work, and are
being tried on a real Flight Components feature. There are alpha tags (`v0.1.0-alpha.*`) and no release.

One person builds and uses it. Publishing as the App needs write access to the factory-foreman repo, so today
only I can publish. Not built yet: the feature pull request at the end, a
whole-feature review, pull requests authored by the App, and the rest of the plan in
[thin-runner.md](thin-runner.md), which is paused while the prototype runs a real feature.
