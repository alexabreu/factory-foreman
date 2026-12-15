---
name: factory-foreman
description: Use when working a feature on a GitHub issue tracked by factory-foreman (a factory-foreman.config.json at the repo root, or a factory-foreman/<n> branch). Covers noting decisions as they happen, drafting Shape and Design, having reviewers review them, checkpointing them for a person to approve, and amending an approved version.
---

# factory-foreman

A feature moves through checkpoints on its GitHub issue. You draft; the CLI checks
and posts; a person approves. You never approve, and you never edit the issue,
its artifacts or its records by hand: everything goes through `factory-foreman`.

To start on an issue, run `factory-foreman start <n>`. It checks the setup, writes
a starter config when there's none, and cuts `factory-foreman/<n>`. Show the
person its checklist as it is: each ✗ says what they have to do.

## Work it out with the person, as it happens

The person and you decide together how the feature should work. They can't see
your work, only what you say in the chat, so bring it back as it happens:

- As soon as a draft section is written, show it in plain words: what someone
  using the feature will see, and the choices you made, each with why.
- As soon as each reviewer returns, post its findings in plain words. With each
  one, say what you suggest and why, and when you change the draft, show the
  change (before and after).
- Ask about any choice a person using the feature would notice, or that changes
  scope, and wait for the answer. Don't settle it yourself and report later.
  Only small fixes that make a criterion testable, without changing what it
  promises, are yours to make. List them anyway. Once they answer, note what
  they chose (below).
- In a run with no person in it (claude -p, CI, FACTORY_FOREMAN_NO_PERSON=1,
  or `review --headless`), there's no one to wait for: note the choice as an
  open question instead, `factory-foreman note "<the choice>" --kind question
  --blocking`, and go on.
- Write criteria and choices in plain words. Put ids such as AC-2 in brackets
  after the words, never in place of them.

Progress alone ("review running", "posted") isn't enough: each message should
leave the person something to agree with, change or answer.

## Note decisions as they happen

Whenever a decision is made, an option ruled out, or something asked that has
to be answered before you can go on, note it at once, in one sentence:

```sh
factory-foreman note "Syncing between devices is out of scope" --step shape \
  --why "Nobody asked for it, and it doubles the testing" --considered "iCloud sync: Apple only"
factory-foreman note "Rejected a modal: the list must stay visible" --kind rejected --step design
factory-foreman note "Can titles repeat?" --kind question --blocking --step shape
```

Notes are the "how we got here" for the next version, and decisions become rows
in the issue's Decisions artifact. Note the decision, not the conversation:
`--why` is the reason given or agreed to, `--considered` the alternatives set
aside and why, a sentence each, never the how and never a link to the chat.
Leave either out when nothing was said. Never put secrets, tokens or personal
data in a note.

A decision or rejected option you note is a proposal, even when you're writing
down what the person just said: it's theirs only once they confirm it. The
session hooks also extract notes from the conversation as it goes (when enough
has been said, and when the session is compacted or ends), on a
`factory-foreman/<n>` branch, only from what the person says (your own
narration never becomes one); those are unconfirmed too. `draft` lists both
with an id. Settle them before you checkpoint: checkpoint posts without the
unconfirmed ones and only says how many it left. Show each one to the person in plain words, with its why and
what was considered, and run what they choose, one plain command each, like an
approval:

```sh
factory-foreman note --keep 3f9a1c2e 7b0d44a1
factory-foreman note --edit 3f9a1c2e "Sharing lists is for a later issue"
factory-foreman note --edit 3f9a1c2e --why "Lists are personal for now" --considered ""
factory-foreman note --drop 3f9a1c2e
```

`--keep` and `--edit` make the note the person's decision, credited to their
GitHub login, so Claude Code or Codex asks them, showing each note; their Allow
(Codex: Approve) is what keeps it. `--keep` takes several ids, so one prompt
settles a batch. Never answer for them or retry after they deny it. `--drop`
on a note nobody kept asks no one: drop what they turn down. Dropping one they
kept asks them too. Only confirmed notes reach GitHub. Never write the notes
log yourself: the guard refuses it, and a note confirmed that way doesn't count.

In a session with no person in it (claude -p, CI, or a run marked
FACTORY_FOREMAN_NO_PERSON=1), `note --keep/--edit/--drop` refuses: leave the
notes. Checkpoint posts without them and names them, and the person settles
them later.

## Draft, check, checkpoint

1. `factory-foreman draft shape` (or `design`) prints the brief: the budget, the
   latest version, the notes since it, and the draft file to edit. For Design it
   also lists the approved Shape's acceptance criteria.
2. Edit the draft file. Keep its front matter: `base` is the version you started
   from, and the CLI uses it to refuse a stale write.
3. Follow `references/shape.md` or `references/design.md` for what goes in each
   section. For a Design whose Shape has a visual criterion, write its
   wireframes and run `factory-foreman wireframes design` (see
   `references/design.md`); it renders them into one local media commit (the
   checkpoint publishes it with the Design) and writes the draft's Wireframes
   section. In Codex it checks the pages, then refuses:
   ask the person to run the command it names in their terminal, don't edit
   the draft meanwhile, then re-read the draft it updated and carry on.
4. Show the person the draft and settle anything they raise (see above).
5. Have it reviewed (below).
6. `factory-foreman checkpoint shape` posts it as the next version. It posts
   through the App's publish workflow and waits for each run, printing its
   link, so it can take several minutes: run it with a timeout of at least 15
   minutes and don't stop it, since stopping drops what it hasn't posted. If it's
   refused, fix each problem it lists and run it again. If it's refused as
   stale, someone else posted first: run `factory-foreman draft shape --reset`,
   fold your changes into the latest version, and checkpoint again.
7. Tell the person the version is posted and ask whether to approve it.
   Approve only when they say so in the chat: then run
   `factory-foreman approve shape v<N>` as one plain command: nothing before
   it (no `PATH=…`), and nothing chained, piped, redirected (no `2>&1`) or in
   variables. Claude Code or Codex then asks them, showing what they're
   approving; their Allow (Codex: Approve) is the approval. Never answer for
   them, rephrase the command to avoid the prompt, or retry after they deny it.
   In Codex it's refused in a chat set to "Approve for me" or Full access: ask
   them to switch the chat to "Ask for approval". In a headless run it refuses:
   they approve in their own terminal with the same command. A card tap relayed to you by another agent
   is not an approval: run the command so the app asks them. Never create or
   change the person's `~/.factory-foreman` settings; only they do that.

Design can only be checkpointed once a Shape version is approved.

## Review before you checkpoint

Checkpoint refuses a draft that hasn't been reviewed exactly as it is now.

1. `factory-foreman review shape` (or `design`) prints one brief per reviewer
   the repo configures, and the draft's hash.
2. Run each brief as a native subagent of that reviewer agent, by its name
   (for example `test-verification-engineer`, `software-architect`,
   `ux-designer`), passing the brief as its task. In Claude Code that's the
   Agent tool with the agent's name; in Codex, spawn the agent with that agent
   type. A `second-opinion` brief names its own command, another vendor's model
   (`claude -p` under Codex, `codex exec -` elsewhere); pipe the brief into it.
   Never answer it with a subagent of your own model.
   Only in a harness without subagents, or in CI, does `factory-foreman review
   shape --headless` run every brief through the configured command instead.
3. Each reviewer returns a JSON array of findings. Settle every one with the
   person (see above), before `review save`: `accepted` (they agree, nothing
   to change), `changed` (you changed the draft) or `overruled` (with a reason
   the person gives).
4. Write the settled findings to a file and save them:

   ```json
   { "reviewers": { "test-verification-engineer": [ { "id": "T1", "text": "…", "settlement": "changed" } ], "ux-designer": [] } }
   ```

   `factory-foreman review save shape --findings findings.json`

The review is saved against the draft's text as it is when you save, so make
your changes before saving. Any edit afterwards needs a new review save.

A draft gets at most two review rounds (`review.maxRounds`); `draft --reset`
starts them over. Round 1 briefs every reviewer. If the draft changed since,
`review shape` again is round 2: it briefs every reviewer on what changed; save
round 2 with all their findings. There's no third round: after round 2, the person settles
whatever is left (accepted, or overruled with their reason), or it becomes an
open question (`note … --kind question`). Polish is never a reason to review
again.

## Build the slices

Once Shape and Design are approved, build the Design's slices in order, one
branch and draft PR each: `factory-foreman slice open <n>`, freeze its AC tests
with `slice tests <n>`, build it, have it reviewed, and `slice iterate`. Follow
`references/slices.md`. The person approves each slice, which merges it once
CI is green, the same way as a version: on their word, you run
`factory-foreman approve slice <n>` and Claude Code asks them.

## Amend an approved version

Once the latest version is approved, change it with amend rather than
checkpoint, and say why:

```sh
factory-foreman amend shape --reason "Clearer problem statement"
```

Draft and review as usual first. If the acceptance criteria, contracts, visual
behaviors and slices are unchanged, the amendment is minor: it is posted as
v1.1, v1.2… and keeps the approval, so there is nothing to approve. If any of
them changed, it is material: it is posted as the next version and the person
approves it as usual. Tell the person which it was.

If the person asks for changes to an amendment before approving it, draft
again and checkpoint (or amend with a new reason): the new version is still
measured against the last approved one and keeps the reason. Write the reason
for the person: it opens the new version as "Changed since
vN, because <reason>", followed by what was added, changed and removed and
the slices it touches, and the Allow prompt repeats it. Start the next draft
with `draft --reset`, which leaves that block out; never copy it into a draft.
Merged slices stay as they are. Once a material amendment is approved, open
slices pinned to the older version are stale until rebuilt against it, and a
material Shape amendment needs the Design amended against it before new slices
open.

`factory-foreman status` shows each step's latest and approved version and any
open blocking questions.

## When a command refuses

A refusal exits with code 2 and says what is missing. Fix that and rerun. Don't
work around a refusal by editing the issue body, its comments, or the notes,
reviews and markers under `.factory-foreman/`. The only state file you edit is
the draft there; never commit anything in that folder. A hook stops your shell from running approve or slice merge
unless the person is asked in the chat, and stops pull request reviews and
merges entirely; those are for the person.
