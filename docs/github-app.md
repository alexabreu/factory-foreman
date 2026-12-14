# The factory-foreman GitHub App

The App is the factory's own identity on GitHub, `my-factory-foreman[bot]`. The factory's records and artifacts
(each Shape and Design version, the Changelog, the Decisions table, the issue body's status, slice records and
media) are posted as the App. The person's login carries their approvals and what git and pull requests need: the
slice branches and their first commit, the slice pull requests the CLI writes, iteration tags and merges.

## Where its key lives

The App's private key exists in one place: the secret `FF_APP_PRIVATE_KEY` (with the variable `FF_APP_ID`) in the
environment `factory-foreman-publish` of **this** repo, `alexabreu/factory-foreman`. That environment allows
deployments from `main` only, so a workflow edited on another branch can't read it. No developer's machine holds
the key, and there's no backend (D38, D62).

The publisher is built into the CLI (`PUBLISHER` in `packages/core/src/github/publish.mjs`), so a target repo's
config can't point factory-foreman at another workflow or App.

```mermaid
flowchart LR
  subgraph dev["Developer's machine"]
    cli[factory-foreman CLI<br/>person's gh login]
  end
  subgraph pub["alexabreu/factory-foreman"]
    env["environment factory-foreman-publish<br/>FF_APP_PRIVATE_KEY, FF_APP_ID<br/>main only"]
    wf[publish.yml]
    env --> wf
  end
  subgraph tgt["Target repo (App installed)"]
    batch["refs/factory-foreman/publish/&lt;id&gt;/batch"]
    out["Issue body, comments, artifacts,<br/>refs/factory-foreman/media/…"]
    result["refs/factory-foreman/publish/&lt;id&gt;/result"]
  end
  cli -- "1 upload the batch as a blob" --> batch
  cli -- "2 dispatch (repo, ref, sha)" --> wf
  wf -- "3 read and check the batch" --> batch
  wf -- "4 write as the App" --> out
  wf -- "5 record what it did" --> result
  cli -- "6 read the result" --> result
```

## What a publish run does

1. Checks the target is `owner/name`.
2. Mints an App token for that one repo, with issues, pull requests and contents write
   (`actions/create-github-app-token`).
3. Checks that whoever started the run (`github.triggering_actor`, so a re-run counts as whoever re-ran it) can
   write to the target repo. The App never writes for someone who couldn't write there themselves.
4. Checks the ref is a blob at the given sha, refuses a batch that was already published, then makes its writes. A batch holds 1 to 50 writes, each one of:

   | Write | What it is |
   | --- | --- |
   | `set-body` | The issue body; the CLI changes only the sections between factory-foreman's markers |
   | `comment` | A comment on the issue or a slice PR, usually carrying a hidden record |
   | `create-artifact`, `edit-artifact` | An issue artifact: Shape, Design, Changelog or Decisions |
   | `store-media` | A media commit (wireframes, slice screenshots and videos) kept by `refs/factory-foreman/media/<n>/<commit>` |

5. Stores the results in a commit under `refs/factory-foreman/publish/<id>/result`, which the CLI reads back.

The workflow uses a pinned `gh` (checked against a recorded hash), because issue artifacts need a recent one. Each
run takes about a minute, and the CLI waits for it.

## Media without anyone's commits

GitHub won't let an App upload attachments (D41, D60), so media is stored in the repo itself, out of sight
(D66). The CLI builds each set of images as a commit with no parent and the App as author, locally, so its links
are known before publishing. Your login uploads the files as raw blobs, which have no author. The App then makes
the same commit on GitHub, checks it has the same id, and keeps it by a hidden ref. No branch, tag or release shows
it, plain clones don't fetch it, and it's never merged. Issue artifacts and comments link each file at its pinned
commit, so a posted version's images never change.

## Why records can be trusted

The CLI reads its state back from GitHub, so it has to tell the App's records from anyone else's:

- A checkpoint or slice record counts only if the App posted it (slice records: `packages/core/src/slices/state.mjs`).
- An approval counts only if the person it names posted it under their own login, has write access to the repo,
  and never edited the comment.

See `packages/core/src/issue/records.mjs`.

## Installing it on a repo

Per target repo, the App is the only GitHub setup (D62):

1. Install the App on the repo from its GitHub settings page. Ask the owner of `alexabreu/factory-foreman` for
   access if it isn't offered to your organization.
2. Make sure everyone who will publish can write to the repo, and to the publisher (see
   [Running the publisher](#running-the-publisher)).
3. Commit a `factory-foreman.config.json`; slices read it from their base.

There's no environment, secret or workflow to set up per repo.

## Running the publisher

For whoever owns `alexabreu/factory-foreman`:

- Protect `main` with required reviews. Anyone who can push to `main` can change the workflow that holds the key.
- Starting a publish run needs write access to this repo. Colleagues publish as collaborators: the owner adds
  each one as a collaborator on `alexabreu/factory-foreman` with write access, and they accept the invite.
  `factory-foreman start` tells someone who can't publish yet to ask for that.
- The App needs Contents, Issues and Pull requests read and write, and Metadata read.

## Limits

- **Speed.** Each batch is one workflow run, so a checkpoint takes several minutes.
- **Who can publish.** Only this repo's collaborators with write access, as above.
- **What the App doesn't do yet.** Slice branches and pull requests still go out under the person's login. The
  App merges each slice after the person's Allow (D68), reading `requireSecondApprover` from the default branch,
  so protect that branch. It opens the feature PR once every slice is merged (D81); authoring slice PRs (D31) is
  decided, not built.
- **Reviewing the feature PR.** The App authors the feature PR, so a branch rule asking for one approving review
  lets the person who pushed the feature approve it themselves. Require a code owner's review, or a review from
  someone other than the last pusher, on the default branch.
