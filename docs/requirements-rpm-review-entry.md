# Requirements: RPM review entry — reviewing a ready branch or PR

Status: **implemented** — phases 1–4 built; deviations in §16 · Target: gurt Electron app (this repo)

This document is a work order for an implementing agent. Read
`architecture.md` first, then the RPM sources under `src/rpm/` (the review
process manager). RPM superseded `requirements-review-loop.md`, which is kept
for history only: its controller, `review-loop.json` and `LoopState` are gone.
The decisions in §3 are the owner's; do not reopen them without asking. The
owner's answers to the former open questions are in §14 and folded into the
sections they touch. Anything else marked *proposal* is this document's own
reading, for the owner to confirm. Line numbers are as of d2b5394 and approximate.
Claims marked **(to verify)** could not be checked from this repository.

Key code, and what changes there:

- `src/rpm/core/model.ts`: the `start` entry (~164–173) gets an optional
  `turnId`, plus `origin`, `goal`, `pr` and a per-repo base source. `RpmConfig`
  (~64–75) gains `afterReview`. `CallReason` (~136–138) gains `review-held` and
  `base-moved`. `EntryBody` gains `import`, `publish`, `published` and `base`.
  `RunState` (~270–330) gains `goal`, `pr`, `heldAt` and `briefed`.
- `src/rpm/core/fold.ts`: folds the new entries (`apply` ~46–226). A
  `review-held` call is not lifted by every entry of yours (~50–55).
- `src/rpm/core/next.ts`: the hold rule, between rules 4 and 5 (~65–71).
- `src/rpm/core/texts.ts`: the goal in `reviewerPrompt` (~65–73), and in the
  first executor message (`executorMessage` ~158, `checkMessage` ~202).
  `historyLine` (~43–54) learns about imported findings.
- `src/rpm/core/chatLines.ts`: the new call reasons in `CALL_MORE` / `CALL_FROM`
  (~94–114), and a chat line for the start.
- `src/rpm/main/engine.ts`: a new entry point beside `startRun` (~604–625);
  `runReview`'s task (~484); `prevRunEnd` (~628–634); recovery (~107–161);
  publishing.
- `src/rpm/main/{journals,disk,rpm,api,ports}.ts`: `startRun`'s signature
  (journals ~272–287); the draft's entry choice on disk; new `Rpm` methods; new
  port methods.
- `src/main/mcp/githubServer.ts` (`makeMcpServer` ~72), `src/shared/mcp.ts`
  (`MCP_DEFS` ~46–56), `src/main/git/pullRequest.ts`: the github MCP gains
  `git_fetch`, `get_pull_request`, `list_review_threads` and
  `create_pull_request_review` (§8).
- `src/main/rpmPorts/`: `git.ts` (merge-base, inside `isolated` ~34–59), a new
  `forge.ts` (an in-process client of the github MCP server, which reads and
  publishes PRs), and `sessions.ts` (the entry event).
- `src/main/sessions/start.ts` (~342–355): a review-entry executor does not run
  its start prompt.
- `src/shared/{api,events}.ts`, `src/main/ipc.ts`: the IPC methods and the
  event.
- `src/renderer/src/components/SessionPane.tsx` (`NonStartedPane` ~154; Run
  ~344–371): the start switch and the PR field. `src/rpm/ui/`
  (`Settings.tsx`, `ReviewTab.tsx`, `labels.ts`): `afterReview` and the hold's
  actions.

> **Extends** RPM's entry rule. Today only an executor turn with changes, one
> the user started, opens a run (`engine.ts` ~213). This document adds a second
> way in. Nothing else about the loop changes: `next()`, the finding machine
> (`machine.ts`), the reviewer sessions and the journal format stay as they
> are, except for the additions above.

Terms:

- **run**: one RPM journal, `<store.dir(ws, task)>/<executor>/runs/<n>.jsonl`
  (`disk.ts` ~1–9). The store dir is the scope's `rpm/` directory
  (`ports.ts` ~121–124). Its first entry is `start`.
- **turn entry**: today's way into RPM. A run opens on a settled executor turn
  with `origin: 'user'` and `outcome: 'changes'` (`engine.ts` ~213, `startRun`
  ~604).
- **review entry**: the way in this document adds. The run opens when the
  executor session starts, before any turn.
- **goal**: what the reviewer judges the change against. Today it is
  `userPrompts(executor, prevRunEnd)`: the user messages typed since the turn
  that closed the previous run (`engine.ts` ~484, ~628–634;
  `sessions/rpm.ts` ~144–150).
- **base**: per write repo, the commit the run diffs against (`start.base`).
- **hold**: a `call` with `why: 'review-held'`. The run waits after a review
  until you choose to continue (§5.3).

## 1. Motivation

A common situation: someone hands over a ready branch or PR, and it must be
reviewed and finished. RPM cannot do that today, for two reasons.

- **It opens no run.** A run opens only after an executor turn with changes
  that the user started (`engine.ts` ~213). A ready branch has no such turn.
  To get one, the user has to trick the executor into editing something.
- **The diff and the goal are wrong when it does.** `startRun` takes each
  repo's base from the checkpoint before the opening turn, else the previous
  run's mark, else the HEAD now (`engine.ts` ~607–621). All three sit on top
  of the branch's own commits, so the reviewer sees an empty diff or only the
  last edit, never the branch. The goal is the text typed since `prevRunEnd`,
  and that chat is empty or says "make a trivial change".

The fix is a second way into the same loop. The run opens at once on a base
that covers the whole branch (the merge-base with its target), with a goal the
user writes. Optionally the run also takes a PR's base branch, description,
head branch and human review comments. An optional hold after each review lets
the user stop at "here are the findings": copy them, post them to the PR, or
let the executor fix them.

## 2. User flows

### 2.1 A ready branch, no PR

1. The user creates the scope with the branch's name, for example
   `feature/export`. The scope name is the branch name (`scopeBranch`,
   `src/shared/scopeName.ts` ~81). The clone continues an existing
   `origin/<scope>` instead of forking a new branch (`provision.ts` ~378–384;
   `architecture.md` "How a session starts", step 1).
2. They create an executor draft in it, with RPM on (Review tab). Under the
   prompt, the **Start** switch reads *fix* / *review*, and they pick *review*.
3. They type the goal ("Export to CSV; must handle 1M rows; see the ticket
   text below …") and press Run.
4. The session starts, but the executor gets no turn. RPM opens run 1 with the
   goal and the base `merge-base(origin/<default>, HEAD)` for each write repo.
   It goes straight to its first decision: rule 2 runs the check if one is
   configured, then rule 6 runs a full review (`next.ts` ~50, ~84).
5. From there it is the ordinary loop. Findings go to the executor, and its
   first message from RPM carries the goal. The loop ends at a mark or a call.
   The Review tab looks exactly as it does for a turn-entry run.

### 2.2 A PR, reviewed and fixed

As 2.1, plus:

- With *review* picked, a **PR** field appears, taking a URL or `#123`. The
  host resolves it at once and shows its title, `base ← head` and the
  repository it belongs to. Run stays disabled until it resolves (§8.1).
- If the draft's scope is not named after the PR's head branch, the form offers
  to fix that before Run (§9.1).
- The run's base is `merge-base(origin/<PR base>, HEAD)`, and the PR's title and
  description are appended to the goal.
- Phase 3: the PR's unresolved human review comments open the run as findings
  already in state `must`, as if the user had given the verdict (§4.4).
- Delivery: the PR exists, so the end is a push to the same branch, not a new
  PR. That is out of scope here; see §3, decision 5.

### 2.3 Review only, or discuss first

With **After review: hold** (§5.3), every review stops the run with a hold,
whatever it found. A clean review holds too. Nothing goes on to the executor or
to the mark until you continue. The Review tab then offers:

- **Copy as markdown**: the findings, to discuss elsewhere.
- **Publish to PR**: the findings as a GitHub review with comments (§8.2).
- **Continue**: lifts the hold, and the loop goes on: to the executor, or to
  the mark when nothing is left to fix.

Verdicts and severities can be edited during the hold as usual. "Review only"
is hold and never continue: the user publishes or copies, then presses Stop.
"Discuss first" is hold, edit verdicts, then continue.

## 3. Decisions (the owner's)

1. **Same loop, different entry point.** There is no new mode and no new
   manager. `next()` already picks the next step from the run's current state.
   With no `lastCheck` and no `lastReview`, rule 2 runs the check and rule 6
   the review (`next.ts` ~50, ~82–85).
   - The run stays owned by the **executor** session. It holds the write clones
     (`SessionsPort.hold`, `ports.ts` ~78), and the journal lives under the
     executor's id (`disk.ts` ~3).
   - The `reviewer` role stays manager-owned and per step, created by RPM.
     `roleIsManagerOwned` (`src/shared/types.ts` ~412) and
     `SessionInfo.reviewerOf` (`sessions/rpm.ts` ~132) are unchanged.
     `reviewer` does not join `USER_SESSION_ROLES` (~420).
2. **The entry is chosen in the create-session form**: a switch *Start: fix /
   review* for an executor with RPM on, not a new role. The name `reviewer` is
   already taken by the RPM-owned role.
   - With *review*, the user's first message is **not** executed by the
     executor. It becomes the run's **goal**, stored in the `start` entry, and
     the reviewer's and executor's prompts use it instead of `prevRunEnd`.
   - The run opens at once, with a `start` entry that has no `turnId`
     (`origin: 'manual'`), and goes straight to `decide()`.
   - The UI keeps the single Review tab. Its content does not depend on the
     entry point.
3. **An optional PR field**, shown only with *review* (a URL or `#123`). The
   host reads the PR through GitHub tooling (§8):
   - base branch → the diff base, `merge-base(origin/<base>, HEAD)`, per repo;
   - title and description → appended to the goal;
   - head branch → the scope name, so the clone continues that branch;
   - human review comments → findings already in state `must`, in a phase of
     their own (phase 3).

   With no PR, the base is the merge-base with the default branch.
4. **Hold after review**, instead of a separate "review only" mode. A
   `RpmConfig` flag `afterReview: 'continue' | 'hold'`. On `hold`, RPM calls
   you after a review, with three actions: **copy findings as markdown**,
   **publish to the PR** (as GitHub review comments), and **continue** (lift the
   hold, and the loop goes to the executor). Verdicts and severities stay
   editable during the hold.
5. **Delivery**: when the PR already exists, the end is a push to the same
   branch, not a new PR. This is only a note here. The delivery slot will be
   reworked later and is a non-goal (§15).

## 4. The journal

### 4.1 The `start` entry

Today (`model.ts` ~164–173):

```ts
{ kind: 'start'; executor: string; run: number; turnId: string;
  base: { repo: string; commit: string }[]; config: RpmConfig }
```

Becomes:

```ts
export type BaseFrom =
  | 'checkpoint'      // the snapshot before the opening turn (turn entry)
  | 'mark'            // the previous run's mark (turn entry)
  | 'head'            // HEAD now (turn entry, nothing better)
  | 'default-branch'  // merge-base(origin/<default>, HEAD) (review entry)
  | 'pr-base'         // merge-base(origin/<PR base>, HEAD) (review entry)
  | 'empty'           // an unborn repo: the empty tree (§11)

export interface PrRef {
  repo: string          // the write repo the PR belongs to (§11, multi-repo)
  host: string          // e.g. github.com
  owner: string
  name: string
  number: number
  url: string
  title: string
  base: string          // baseRefName when read
  head: string          // headRefName when read
  headOid?: string      // the PR's head commit when read (for publishing, §8.2)
}

/** One full read of a PR: what `readPr` returns and what the draft persists
 *  (`EntryChoice.resolved`). The description travels with it until the run
 *  opens, then lives on in `start.goal`. `PrRef` is what the journal keeps
 *  beside it. */
export interface PrRead extends PrRef {
  body: string          // the PR's description, as its author wrote it ('' when none)
  readAt: string        // ISO
}

| {
    kind: 'start'
    executor: string
    run: number
    /** The turn that opened the run. Absent for a review entry. */
    turnId?: string
    /** Absent in journals written before this change = 'turn'. */
    origin?: 'turn' | 'manual'
    /** Review entry only: the user's first message, then the PR's title and
     *  description (phase 2), as the prompts show it. Absent = today's rule. */
    goal?: string
    pr?: PrRef
    /** Review entry only: the draft's entry id (§10), so a restart never opens it twice. */
    entry?: string
    base: { repo: string; commit: string; from?: BaseFrom; ref?: string }[] // ref: e.g. 'origin/main'
    config: RpmConfig
  }
```

- `turnId` becomes optional, which touches every reader of it:
  - `prevRunEnd` (`engine.ts` ~632) takes the last `turn` or `start` turn id of
    the previous run. A manual run with no `turn` entry gives `undefined`, which
    `userPrompts` reads as "from the start" (`sessions/rpm.ts` ~147). That is
    right here: a review-entry executor's first prompt never became a `user`
    entry with a `turn` (§6.2), so nothing earlier is picked up twice.
  - `journals.startRun` (~272–287) takes the new fields.
  - Grep for `.turnId` on `start` entries in `src/rpm` and the tests.
- `from` and `ref` are new and are written by both entries. The turn entry
  already knows which of its three sources it used (`engine.ts` ~613–620).
  - *Proposal:* record them there too, so the Review tab can say what the diff
    is against.
- Everything the view needs is in the entry itself: the goal text, the PR's
  identity and title, and the resolved base commits. Nothing is read back from
  GitHub, the chat or `entry.json` to fold or show a run (§10).

### 4.2 `RunState`

The fold (`fold.ts` ~20–44) copies `goal`, `pr` and the `origin` from `start`.
New fields:

```ts
goal?: string
pr?: PrRef
manual?: true
/** R<n> of the last review a `review-held` call was made for (§5.3). */
heldAt?: number
/** An RPM executor step (rule 3в or 9) has been journaled in this run, so the
 *  goal has gone to the executor (§7.2). Set by folding a `step` entry with
 *  `what: 'executor'`. Turns do not set it: your own turns don't carry the goal. */
briefed?: true
/** Publish keys without a `published` result (§8.2, §10). */
publishing?: string[]
```

### 4.3 `RpmConfig`

```ts
export interface RpmConfig {
  // …existing
  /** After every review: go on, or call you. Default 'continue'. */
  afterReview: 'continue' | 'hold'
}
```

- `DEFAULT_CONFIG` (`model.ts` ~78) sets `'continue'`. `Journals.config` fills
  missing fields from the defaults (`journals.ts` ~221–224), so old
  `config.json` files read as `'continue'`.
- `checkPatch` (`rpm.ts` ~231–258) accepts the key. Without that, any patch
  carrying it throws "Unknown config field".
- `settingsSummary` (`Settings.tsx` ~107) shows `hold` when set.
- A patch is journaled as a `config` entry (`rpm.ts` ~169), so the fold sees
  the switch mid-run.

### 4.4 New entries

```ts
| { kind: 'import'; source: { pr: string; fetchedAt: string };
    findings: (NewFinding & { id: string; origin: { url: string; author: string } })[] } // by rpm, phase 3
| { kind: 'publish'; key: string; pr: string; findings: string[] }   // by you, BEFORE the effect, phase 4
| { kind: 'published'; key: string; url?: string; inline: number; inBody: number; error?: string; unknown?: true } // by rpm, phase 4
| { kind: 'base'; base: { repo: string; commit: string; from: BaseFrom; ref?: string }[] } // by you, phase 2 (§11)
```

- **`import`**: each finding enters with `state: 'must'`, `back: 'must'`,
  `attempts: 0` and `raisedIn: 0`, and its id goes into `decided`. That makes
  it tracked whatever the threshold (`machine.ts` ~37–39), exactly as after
  your `must` verdict (`machine.ts` ~52).
  - Ids continue the run's numbering (`nextFindingId`, `fold.ts` ~16). Imported
    findings are F1…Fk, because the `import` entry comes right after `start`.
  - History: `{ by: 'rpm', to: 'must', comment: 'from PR #<n> review by
    @<author>: <url>' }`. Today `historyLine` returns nothing for `rpm` moves
    (`texts.ts` ~52), so it gains a case, worded "imported from the PR review
    (by @x)".
  - Severity starts as `major` (decided, §14), and you can change it by hand
    as usual.
    `scenario` is required on `NewFinding` (`model.ts` ~45–51). It takes the
    comment's text, and `claim` takes its first line or sentence.
  - It is written by `rpm`, so it is not your entry and does not reset
    `sinceYou` (`fold.ts` ~50).
- **`publish` / `published`**: the action is an outward effect, so its intent
  is journaled first (§10). Neither changes a finding.
- **`base`**: replaces `run.base` (§11, "base moved"). A new review afterwards
  is full, because the tree id stays the same but the diff does not. *Proposal:*
  fold it as a your-entry and clear `lastReview` so that rule 6 fires.

## 5. "What next"

### 5.1 The entry needs no new rule

A manual `start` folds to a state with no `step`, `lastCheck`, `lastReview` or
findings. `next()` then gives:

| situation | rule | step |
| --- | --- | --- |
| a check is configured | 2 (`next.ts` ~50) | check |
| the check is green, or there is no check | 6 (~82–85): `codeChanged` because there is no `lastReview` | full review |
| the check is red, `afterReview: 'continue'` | 3в (~61) | the executor fixes the check; its message carries the goal (§7.2) |
| the check is red, `afterReview: 'hold'` (phase 4) | 6, then 4½ | a full review first; the hold carries the red check together with the findings (§5.3) |
| phase 3: imported `must` findings | 2, then 6 come first, because the review is still owed | the reviewer sees them under "Findings so far" as "the user requires a fix" (`texts.ts` ~24, ~90–101) and does not raise them again; rule 9 then gives them to the executor with the review's own findings |

The red-check rows are decided (§14):

- With `afterReview: 'continue'`, a branch handed over with a red check gets
  the executor's fix before the first review. That is what RPM does for a turn
  entry, and it keeps one loop.
- With `afterReview: 'hold'`, the first review comes first. The user who holds
  wants to see the state of the branch before anything is changed, and a red
  check is part of that state. The review runs on the red tree (the reviewer
  sees the check's output under "## Check", as today), and the hold that
  follows shows the red check together with the findings. Continue then goes
  on as today: rule 3в gives the executor the check to fix.
  - In `next()` (phase 4), rule 3 does not fire while `afterReview` is `hold`
    and the run has no review yet on the current tree (`!run.lastReview`, or
    a `lastReview.tree` other than `facts.tree` on a manual run's first
    review). Rule 6 then gives the full review, and rule 4½ the hold.
  - This applies only to the first review of a review-entry run. Later red
    checks inside the run follow rule 3 as usual.

### 5.2 Rule 1 and `failed` are unchanged

Pause, a call, and a step without a result behave as today (`next.ts` ~38–47).

### 5.3 The hold

The hold is a new rule **4½**, between rule 4 (findings with you, `next.ts`
~65) and rule 5 (an idle executor, ~68):

```ts
// 4½. Hold after every review: the last review is newer than the last hold,
//     whatever it found (a clean review holds too).
if (run.config.afterReview === 'hold' && run.lastReview && run.lastReview.n > (run.heldAt ?? 0)) {
  return { do: 'call', why: 'review-held' }
}
```

- **Where it sits.**
  - After rules 2 and 3: a review always follows a check on the same tree, so
    those two do not fire between a review and its hold.
  - After rule 4: a review that left something with you (`disputed`) calls you
    for that first. Once you answer, the hold comes next, because `heldAt` is
    still behind.
  - Before rules 6, 7 and 9: those are the steps that would send the findings
    on, or mark the run.
- **Once per review.** Folding a `call` whose `why` is `review-held` sets
  `heldAt = lastReview.n`. After Continue, the next review holds again. Each
  review is one hold.
- **Every review holds**, as decision 4 says, including one that leaves the
  executor nothing: no findings, or every finding closed, rejected or deferred.
  - The user still gets copy, publish and continue on a clean result. Publish
    then posts a review whose body says no findings are open.
  - Continue after a clean review reaches rule 7, which marks the run.
  - "Review only" on a clean branch is therefore: hold, publish or copy, then
    Continue to the mark, or Stop.
- **What lifts it.** `fold.ts` ~50–55 lifts any call on every entry of yours
  (`by: 'you'`, except `config`) and on `turn { origin: 'user' }`. A
  `review-held` call is an exception, because verdicts, severities, notes and
  typing to the executor must not release the findings. It is lifted only by:
  - `command resume` (Continue; `labels.ts` ~51 already maps Continue to
    `resume`, and `rpm.ts` ~201 accepts `resume` while called);
  - `command stop` (the run ends);
  - a `config` patch to `afterReview: 'continue'`, in the same way as a larger
    budget lifts a budget call (`fold.ts` ~205).

  The counters `sinceYou` are reset by your entries as today. Only `called`
  survives.
- **Notification.** `call` notifies `kind: 'called'` (`engine.ts` ~350–362). The
  text is "Review waits for you · R<n>: <k> findings" ("R<n>: clean" when there
  are none), and `calledText`
  (~713–726) gains the reason. The chat line uses `CALL_MORE` / `CALL_FROM`
  (`chatLines.ts` ~94–114), with `from: 'reviewer'`.
- **Status.** `view.ts` `phase` (~67–74) lists the items for `review-held` as
  the findings that wait for the executor; that list is empty after a clean
  review. `labels.ts` `statusLine` gives the buttons (§9.2).

`CallReason` gains `'review-held' | 'base-moved'` (§11). Every exhaustive
`Record<CallReason, …>` must get an entry: `calledText`, `CALL_MORE`,
`CALL_FROM` and `labels.ts` (~99). The compiler finds them.

## 6. The engine entry

### 6.1 Where the run opens

The new method is `Engine.openReview(executor)`, next to `startRun`
(`engine.ts` ~604). It runs inside `guarded(executor, 'entry', …)`, and
`SessionsPort` calls it through a new event (§6.2). Steps:

1. Return if a run is already live, or if any run's `start.entry` equals the
   pending entry's id (idempotent, §10).
2. Return if `config.enabled` is false. The user turned RPM off between Run and
   the start. Post a chat line saying the goal was not acted on (§11).
3. `repos = f.writeRepos`. If there are none, refuse: the form never allows it
   (§9.1), but `startRun` has the same guard (~606).
4. Per repo, resolve the base (§6.3). Phase 2 uses the PR read at the draft
   (`EntryChoice.resolved`, a `PrRead` with its description, §8.1).
   - It re-reads the **whole** PR once here: refs, `headOid`, title and
     description. A PR edited since the draft is then current.
   - If the re-read fails, the stored `resolved` snapshot is used, description
     included (§11).
   - The goal is assembled from the resulting `PrRead` (§7.1), and the `start`
     entry keeps it as `goal` plus `pr` (the `PrRef` part).
5. Empty diff over all repos → no run (§11).
6. `journals.startRun(executor, { origin: 'manual', goal, pr, entry, base, config })`.
7. Phase 3: append `import` (§8.3).
8. `hold(executor)`, then a chat line "Review started — against <ref> @ <short>
   …" (a new `RpmChatLine` kind `start`; the union is `model.ts` ~453), then
   `decide(executor)`.

`startRun` (the turn entry) is unchanged, except that it writes `from`/`ref`
and `origin: 'turn'`.

### 6.2 The executor starts without a turn

Today an executor's start ends with `runPrompt(s, s.info.startPrompt, …)`
(`sessions/start.ts` ~354). The watcher has its own branch just above it
(~342–347), and the reviewer's prompt is RPM's message (~349–355). For a
review entry:

- **The start prompt is not sent.** The session reaches `started` with its
  agent attached (`session/new` ~320–333) and stays idle.
- **The goal shows in the chat** as RPM's `start` line, not as a `user` entry.
  A `user` entry would carry a `turn` and would be picked up by `userPrompts` /
  `checkpointBefore` (`turns.ts` ~135; `sessions/rpm.ts` ~144–156).
- **The manager emits a new bus event**, `session.rpmEntry { sessionId, ref,
  entry }` (`src/shared/events.ts`, beside `session.settled` ~113 and
  `session.copied` ~194). It is emitted after `persistNow`, so a crash before
  the event leaves a started session that recovery finds (§10).
- **`SessionsPort.onEntry(fn)`** maps that event (`rpmPorts/sessions.ts`, like
  `onSettled` ~26), and `Engine.start` subscribes to it (~86–95).
- **The manager asks RPM, not its own record, whether a session is a review
  entry.** It does so through the existing RPM hooks object (`start.ts` ~66,
  `rpm?: RpmToolHooks`) with a new `entryOf(sessionId)`. That keeps the choice
  in RPM's own files (§6.4). Whether the hooks object reaches `start.ts`'s
  start path is **(to verify)**.

### 6.3 The base

| case | base | `from` |
| --- | --- | --- |
| no PR | `merge-base origin/<default> HEAD` | `default-branch` |
| a PR, the repo it belongs to | `merge-base origin/<pr.base> HEAD` | `pr-base` |
| a PR, the other write repos | as with no PR | `default-branch` |
| an unborn repo (no HEAD) | the empty tree | `empty` |

- The **default branch** is `changes.defaultBranch` (`changes.ts` ~93):
  `origin/HEAD`, falling back to `main`.
- **Fetch.** A fresh clone already has every remote ref (`provision.ts`
  ~376–377). An older clone is never fetched by the start (same lines), so its
  `origin/<base>` can be old. An old ref gives an older merge-base, which means
  a larger diff that also contains upstream changes.
  - *Proposal:* before the merge-base, the port fetches only the base ref
    (`git fetch origin <base>`) through the github MCP's new read tool
    `git_fetch` (§8). That tool resolves the repo's credentials like
    `git_pull` does (`requireGitAccess`, `githubServer.ts` ~36).
  - If the fetch fails, it goes on with the local ref and records it in the
    start line's text: "origin/main not refreshed: <reason>".
  - The fetch is host git with credentials, so it does **not** belong in
    `GitPort`. That port is deliberately networkless and credential-free
    (`rpmPorts/git.ts` ~34–59, `requirements-git-access.md` §12). It goes in the
    new `ForgePort` (§8), as `refreshBase`.
- **Merge-base** is a new `GitPort.mergeBase(ws, task, repo, ref): Promise<string
  | undefined>`, run inside `isolated` like `trees` and `diff`. There is no
  merge-base helper today: the only `merge-base` call in `src/main` is
  `--is-ancestor` in the proactive refresh (`provision.ts` ~337).
- **Diff against the empty tree.** `GitPort.diff` refuses a base that is not hex
  (`rpmPorts/git.ts` ~95). The empty tree id (`4b825dc6…` for sha1) is hex. That
  `diff -M <empty-tree> <tree>` works through that path is **(to verify)**, and
  a sha256 clone has another empty tree id.

### 6.4 The draft's entry choice

Decided (§14): the choice lives in RPM's per-executor directory as
`<store>/<executor>/entry.json`, beside `config.json` (`disk.ts` ~3–5):

```ts
export interface EntryChoice {
  id: string                // random; written into start.entry
  start: 'fix' | 'review'   // 'fix' = today; the file may then be absent
  pr?: string               // as typed: a URL or '#123'
  resolved?: PrRead         // phase 2: the host's full read at the draft, description included (§8.1)
  consumed?: string         // ISO: the run has opened, or no run will (§11)
}
```

- **Not part of `RpmConfig`.** Config patches are journaled into the live run
  (`rpm.ts` ~168–169) and apply to every later run. The entry concerns one
  start, once.
- **Not in `SessionInfo`.** The session manager would then own an RPM concept,
  and every guard that copies a draft would have to know it. Instead, RPM copies
  `entry.json` on `session.copied`, the way it copies the config
  (`engine.ts` ~252–261), with a new `id` and without `consumed`.
- **New `Rpm` methods** (`api.ts` ~285–323): `entry(executor): EntryChoice |
  undefined` and `setEntry(executor, patch)`. Both are refused for a session
  that is not a draft executor.
- **IPC** (`src/shared/api.ts` ~567–581): `rpmEntry` and `rpmSetEntry`, plus
  phase 2's `rpmResolvePr` (§8.1). Their operator exposure is `none`, like
  `rpmSetConfig` (~793).

## 7. Prompts

### 7.1 The reviewer

`runReview` (`engine.ts` ~484) builds `ReviewerInput.task` as
`userPrompts(executor, prevRunEnd)`. For a manual run it becomes:

```ts
task: run.goal !== undefined
  ? [run.goal, ...this.ports.sessions.userPrompts(executor)] // what the user typed to the executor since
  : [...(latestGoal ? [latestGoal] : []), ...this.ports.sessions.userPrompts(executor, this.prevRunEnd(executor, rec.n))]
```

- **Later runs on the same executor** (turn entries after a review-entry run)
  carry the goal too (decided, §14). `latestGoal` is the `goal` of the latest
  `start` entry that has one among the executor's runs before this one. It is
  prepended to the `prevRunEnd` task, so the reviewer of a later fix still
  judges it against what the branch is for. Nothing new is journaled: the goal
  is read from the earlier runs' `start` entries.

- `reviewerPrompt` (`texts.ts` ~72–73) prints `task` under "## Task" and
  needs no change for phase 1.
- Phase 2 appends the PR to the goal when the run opens, so the text is fixed
  in `start.goal` (§4.1).
  - Title and description come from the `PrRead` of §6.1 step 4: the start's
    re-read, else the draft's persisted snapshot.
  - The description never depends on a read that happens after the start.
  - With an empty goal, `start.goal` is only this block:

  ```
  ---
  Pull request #123: <title> (<owner>/<name>, <base> ← <head>)
  <description>
  ```

- Phase 2 also gives `ReviewerInput` an optional `against: { repo; ref;
  commit }[]`. It prints one line per repo under "## Changes": "Changes on
  `<head>` against `origin/<base>` (merge-base `abc1234`)". A whole branch is
  then not mistaken for one edit.
- The PR description is the PR author's text, not the user's. The prompt labels
  it as such ("the PR's description, as its author wrote it"), and the reviewer
  instructions already treat the repos and the diff as data
  (`tools.ts` ~87–92).
- Masking (decided, §14): the goal and the PR texts go through the same
  masker the reviewer prompts use today. The reviewer prompt is masked at the
  ACP seam of the reviewer session when it is sent (`runPrompt`), and RPM's
  executor messages are masked the same way on the executor's seam. The goal
  travels only inside those texts, so it needs no masking step of its own; the
  journal keeps it as typed, like `config.json` and the chat log keep what the
  user typed.

### 7.2 The executor

In a turn entry the executor already has the task: it did the work. In a review
entry it has seen nothing. **The first RPM message of a manual run carries the
goal**, whichever rule produced that message:

- `executorMessage` (`texts.ts` ~158) and `checkMessage` (~202) gain an optional
  `goal`. `sendExecutor` (~514–527) passes it when the fold *before* the step
  has no `briefed` (§4.2), that is, when no RPM executor step came earlier in
  the run.
  - This does not depend on turns. `run.lastTurn` also records your own turns
    (`fold.ts` ~144; `turn { origin: 'user' }`), so it cannot answer the
    question. Example: a manual run holds on R1, you ask the executor a
    question, then you Continue. A `lastTurn` test would drop the goal from the
    first findings message, though the executor never got the task.
  - It also survives a restart. `recover` re-sends an undelivered step through
    the same `sendExecutor` (`engine.ts` ~150–153), which reads the same fold
    before the same step, so the re-sent text carries the goal too.
- The text goes first, under "The task (from the user):", then a line naming
  the base: "The branch's changes against `origin/main` are under review; you
  continue on `<branch>`."
- Later messages do not repeat it: the executor's own context carries it from
  then on.

The `rpmInstructions('executor')` paragraph (`tools.ts` ~80–86) does not
change.

## 8. Host side: reading and publishing a PR

What exists today, as checked:

- **Nothing in the app reads a PR.** `src` has no `gh pr view`, no
  `/pulls/…/comments`, no `baseRefName` and no PR URL parser.
- The github MCP server has three tools: `git_pull`, `git_push` and
  `create_pull_request` (`src/main/mcp/githubServer.ts` ~84–122;
  `src/shared/mcp.ts` ~46–56). None of them reads or comments on a PR. They
  are the *agent's* tools, served through the proxy
  (`requirements-mcp-proxy.md` §10.3).
- The usable host helpers are in `src/main/git/pullRequest.ts`:
  - `requireForgeAccess(ws, repo)` (~84) resolves the repo's credential and
    refuses `blocked`.
  - `forgeCliEnv(access)` (~70) builds `gh`'s env (`GH_TOKEN`, and `GH_HOST`
    off github.com).
  - `runHost(cmd, args, cwd, env)` (~38) never rejects and has a 120 s timeout
    (`TOOL_TIMEOUT_MS` ~35).
  - `openPullRequest` (~120) refuses local repos (~129).
  - All of it is documented in `requirements-git-access.md` §7–§8.
- GitHub is the only forge (`providers.ts` ~154). A repo's owner and name come
  from the private `parseOrigin` in `changes.ts` (~126) or from
  `canonicalRepoId` (`src/shared/repoId.ts` ~18).

So the PR work goes **through the github MCP server**, as decisions 3 and 4
require. The server is extended with the tools it lacks, and RPM is the host
side's own client of that server. It is the user's act, done with the repo's
credential, and never handed to an agent.

**New tools in `src/main/mcp/githubServer.ts`** (`makeMcpServer` ~72). Each
tool's body is a host function in `src/main/git/pullRequest.ts`. That is the
precedent `create_pull_request` → `openPullRequest` set (~104–122), and it gives
one implementation with one credential path (`requireGitAccess` ~36 →
`requireForgeAccess`).

| tool | write | what | host function |
| --- | --- | --- | --- |
| `get_pull_request` | no | `{ number }` → number, url, state, title, body, base/head ref names, head oid, cross-repository (§8.1) | `readPullRequest` |
| `list_review_threads` | no | `{ number }` → the review threads (§8.3) | `readReviewThreads` |
| `git_fetch` | no | `{ ref }` → `git fetch origin <ref>`, next to `git_pull` (~84–92) (§6.3; phase 1 needs only this one) | `gitTool` (~78–82) |
| `create_pull_request_review` | yes (full mode only, like `git_push`, ~94) | `{ number, commitId, body, comments[] }`, event `COMMENT` (§8.2) | `postPullRequestReview` |

- `MCP_DEFS` (`src/shared/mcp.ts` ~46–56) lists the three with their `write`
  flags, so read-only mode drops the write one. Its description stops saying
  "pull, push and open pull requests" only.
- **Side effect, accepted:** agents that select the github MCP get the two read
  tools too. RPM reviewers get them in read-only mode, because their built-ins
  are capped there (`sessions/rpm.ts` ~123).

**How RPM calls them.** A new `ForgePort` (`src/rpm/main/ports.ts`) is
implemented in `src/main/rpmPorts/forge.ts` as an MCP **client** of the github
server for the repo:

- It builds the same server with `makeMcpServer(ref, repo, dir, 'full')`,
  exported for this purpose.
- It connects through the SDK's in-process transport (`InMemoryTransport`, in
  the pinned `@modelcontextprotocol/sdk` 1.32.1 at `dist/esm/inMemory.js`), with
  no HTTP, token or proxy in between.
- It calls the tools by name and parses their text results.
- The tools return their data as JSON text for this, as well as for agents.

The `full` mode here is the host's own act on the user's click, not an agent's
selection. A draft may have no clone yet for `dir`; the tools then use `-R
<owner>/<name>` (§8.1).

```ts
export interface ForgePort {
  /** Parse `#123` (against `repo`) or a URL; read the PR. Errors are texts for the form. */
  readPr(ws: string, task: string | undefined, input: string, repos: string[]): Promise<PrRead | { error: string }>
  /** Fetch one ref of origin, with credentials (§6.3). */
  refreshBase(ws: string, task: string, repo: string, branch: string): Promise<{ ok: boolean; detail?: string }>
  /** Phase 3. */
  reviewThreads(ws: string, pr: PrRef): Promise<ImportedThread[] | { error: string }>
  /** Phase 4. */
  publishReview(ws: string, task: string, pr: PrRef, review: PublishBody): Promise<{ url?: string; inline: number; inBody: number } | { error: string }>
}
```

### 8.1 Reading (phase 2)

- **Input.** A URL `https://<host>/<owner>/<name>/pull/<n>[/…]` names its repo,
  and must match one of the draft's write repos by `canonicalRepoId` host and
  path. `#123` or `123` means the anchor, the first write repo (*proposal*;
  §11, multi-repo).
- **Command** (the body of `get_pull_request`): `gh pr view <n> -R <owner>/<name> --json
  number,url,state,title,body,baseRefName,headRefName,headRefOid,isCrossRepository`,
  under `forgeCliEnv`, with `cwd` the clone or the workspace dir. The draft may
  have no clone yet. Whether `gh` runs with `-R` outside a git dir is **(to
  verify)**. The field names must also be checked against the pinned `gh`
  **(to verify)**.
- **Refusals**, shown at the field, with Run disabled:
  - a local repo (`localRepoNoPr`, `pullRequest.ts` ~97);
  - a URL matching no write repo;
  - `state` other than `OPEN` (*proposal*: a merged PR has nothing to finish);
  - `isCrossRepository` (a fork: its head is not on `origin`, so the clone
    cannot continue it). Refused for now (decided, §14): continuing a fork's
    branch needs a second remote and push rights to the fork;
  - `gh` missing, or its error text.
- **When.** On every change of the field, debounced, through IPC
  `rpmResolvePr(executor, input)`. The whole `PrRead`, description included,
  is stored as `entry.json`'s `resolved`. It survives an app restart between
  Run and the start, and the start re-reads it once (§6.1, step 4).
  - The form shows the title and the first lines of the description, so the
    user can see what the goal will carry.
  - `get_pull_request` already returns `body` (§8).

### 8.2 Publishing (phase 4)

A GitHub review with event `COMMENT`, never `REQUEST_CHANGES` or `APPROVE`, in
the first version (decided, §14): the user decides those on GitHub. It is
posted by the MCP tool `create_pull_request_review`, whose body runs `gh api -X
POST repos/<owner>/<name>/pulls/<n>/reviews` with a JSON body:

```ts
interface PublishBody {
  commitId: string       // the PR's headOid now (re-read before posting)
  body: string           // header + findings that cannot be inline
  comments: { path: string; line: number; side: 'RIGHT'; body: string }[]
}
```

- **Which findings.** By default, the findings in state `must` (decided,
  §14): what the user, or an imported PR comment, requires to be fixed. The
  publish dialog may widen the set (every finding that is not final), but the
  default is `must` only.
  - A finding is `<repo>/<path>` (`model.ts` ~31). Inline comments take the
    findings whose repo is `pr.repo`, with the `<repo>/` prefix stripped.
  - Findings of other repos go into the body.
- **Inline only when the lines are the PR's lines.** The reviewed tree must be
  exactly the PR's head: that review's HEAD equals the PR's `headOid`, and the
  working tree is clean against HEAD. Otherwise the line numbers belong to a
  local state GitHub does not have, and every finding goes into the body,
  marked "(local, not pushed)".
  - GitHub rejects a comment on a line outside the PR's diff (HTTP 422). On a
    422, retry once with everything in the body.
  - The exact error shape is **(to verify)**.
- **Comment text.** `F3 · major — <claim>\n\nScenario: <scenario>`, plus the
  latest comments of the reviewer and the user. Nothing from the executor's
  chat.
- **Confirm first.** This is an outward-facing act: confirm through
  `RpmHost.confirm` (`host.tsx` ~73), naming the PR and the count. It posts as
  the user whose credential the repo resolves to.
- **Journal.** `publish` (by you, with a key, *before* the call), then
  `published` (by rpm) with the URL or the error. A second publish of the same
  findings is allowed and says so ("already published at …").
- **Refused** while the PR is not open, or while an earlier publish has no
  result (§10).

### 8.3 Importing comments (phase 3)

- **Read the threads** with the MCP tool `list_review_threads`, whose body
  runs `gh api graphql`: the PR's `reviewThreads` with
  `isResolved`, `isOutdated`, `path`, `line` and their `comments` (`author {
  login __typename }`, `body`, `url`). The schema is **(to verify)**. The REST
  `pulls/<n>/comments` cannot tell resolved threads from open ones.
- **Keep** unresolved threads that are not outdated and whose first comment's
  author is not a bot (`__typename` `Bot`). Review bodies without a thread (a
  `CHANGES_REQUESTED` summary) become one finding each, with no file
  (*proposal*).
- **One finding per thread:**
  - `file` is `<pr.repo>/<path>` and `line` is the thread's line;
  - `claim` is the first comment's first line, and `scenario` is the first
    comment's text, capped at the `submit_review` limits;
  - the replies go into the import's history comment.
- **Bounds:** at most 50 threads (*proposal*). Past that, import none, and the
  start line says so.
- **Failure** to read: the run opens without them, and the start line names the
  error. No automatic retry. A manual "import again" is out of scope (§15).

## 9. UI

### 9.1 The create-session form (`NonStartedPane`)

The draft pane is `NonStartedPane` (`SessionPane.tsx` ~154): the prompt
textarea, Run (~344–371), and the Config and Review tabs. RPM's settings for a
draft are in its Review tab (`Settings.tsx`; "Before the first run it is the
whole tab", ~1–3).

- **Start: fix / review.** Chips above the prompt, shown only for an executor
  draft with a write repo and RPM on (`rpmConfig(executor).enabled`). The switch
  changes what the prompt *is*, so it sits beside it.
  - Its placeholder and label change with the choice: "Goal for the review —
    what the change must do".
  - It is stored with `rpmSetEntry` (§6.4).
- **PR** (phase 2), only with *review*. A one-line field. Below it: the resolved
  title and `owner/name base ← head`, or the refusal.
- **Scope = head branch** (phase 2). If the draft's scope name differs from
  `pr.head`, the field says so and offers one action:
  - if the scope has no clone yet and holds only this draft: **Rename scope to
    `<head>`**, via `renameTask` (`src/shared/api.ts` ~289), which also renames
    branches;
  - otherwise: **Create scope `<head>` with this draft**, via `createTask`
    (~286), then Duplicate into it and delete this draft.

  Moving a draft between scopes is not an existing operation **(to verify)**.
  The head branch must pass `scopeNameProblem` (`scopeName.ts` ~25–50: `main` /
  `master`, `refs/` and `origin/` are refused) and `scopeNameConflict` (~64). If
  it does not, Run stays disabled with that text.
- **After review: go on / hold** (phase 4), beside the PR field. It writes
  `afterReview` (a config patch). *Proposal:* it is seeded to `hold` the first
  time *review* is picked with a PR.
- **Run gate** (`canRun` ~289): with *review*, it also needs:
  - a reviewer with no problem (`RpmHost.reviewerProblem`, `host.tsx` ~76),
    because the run opens at once;
  - a goal or a resolved PR (an empty goal is allowed when a PR gives one);
  - phase 2: a resolved PR when the field is not empty, and the scope named
    after its head.
- **Duplicate / Recreate** carry the choice (§6.4).

### 9.2 The Review tab during a hold

`statusLine` (`labels.ts`) shows `called` / `review-held` as "Review R<n> ready
· <k> findings for the executor", or "Review R<n> clean" when there are none.
Its buttons are:

- **Copy as markdown**: a pure `findingsMarkdown(state: RpmState, opts)` in a
  new `src/rpm/core/markdown.ts`, so it is testable in plain node. The UI writes
  it to the clipboard. `RpmHost` gains `copy(text)` if `rpm/ui` may not touch
  `navigator.clipboard` directly (**to verify** against the `rpm/ui` boundary
  rules, `host.tsx` ~14–17).
- **Publish to PR…**: only when `run.pr`. Confirm, then IPC `rpmPublish(executor,
  run, opts)` → `Rpm.publish`. While a publish is pending it shows "publishing…";
  then the link or the error.
- **Continue**: the existing `continue` button (`labels.ts` ~51 → `resume`).
- **Stop**: as today.

The findings list, verdict and severity controls are the ordinary ones. The
quick filter opens on "executor" (the held items).

### 9.3 The Settings block

`Settings.tsx` gains an **After review** chip row (`continue` / `hold`) with an
`INFO` text: "Hold stops after every review, clean or not, so you
can copy, publish or discuss the findings; Continue sends them on." The run's
entry point is shown read-only in the status area ("Started as a review of
`feature/x` against `origin/main` · PR #123"), from `start` alone.

## 10. Persistence and recovery

RPM's rule stands: fold and view work from the journal entries alone
(`fold.ts` ~1; `view.ts`). The review entry adds four crash windows.

| window | found at boot by | then |
| --- | --- | --- |
| the session started, `session.rpmEntry` not yet handled | `recover` (`engine.ts` ~107): for each started executor where `entryOf(id)` is *review* with no `consumed`, and no run's `start.entry` equals its id | `openReview` (§6.1). Today's `recover` does not replay a missed turn-entry start either (TODO ~122); this closes the same gap for the review entry |
| `start` written, `entry.json` not yet marked `consumed` | a run whose `start.entry` equals the id | mark it consumed; open nothing |
| `start` written, `import` not yet (phase 3) | a manual run with `pr`, no `import`, no step | *proposal*: no import. Write a chat line "PR comments were not imported (restart)". Importing late would insert findings after the first step was decided |
| `publish` without `published` (phase 4) | the fold's `publishing` | write `published { unknown: true }` with the comment "gurt restarted while publishing — check the PR before publishing again". Never re-post on its own: a review post is not idempotent |

Other points:

- **Never re-run the start prompt.** A review-entry executor has no interrupted
  turn after a restart, so `resumeInterrupted` has nothing to resume. Its
  `startPrompt` stays in `SessionInfo` as a record of the draft.
- **Everything shown comes from the journal.** That covers the goal, the PR's
  identity and title, the bases and their source, the imported texts with their
  URLs, and the publish results. `entry.json` is only the draft's input and is
  never read to render a run.
- **The hold** is a `call` entry plus `config.afterReview`, with `heldAt` set by
  the fold. Nothing in memory.
- **The draft's PR read** (`entry.json.resolved`, a `PrRead` with the
  description) may be stale at start.
  - The `start` entry records the re-read values: `pr`, and the description
    inside `goal`.
  - If the re-read fails, it records the snapshot's values (§6.1, step 4).
  - Either way the description is in the journal from the start on, so no
    later read is needed.

## 11. Edge cases

- **Multi-repo scope.** A PR belongs to one repo.
  - *Decision of this document*: the PR binds to the write repo its URL names,
    or to the anchor for `#123`. That repo's base is `pr-base`, and its findings
    can be published inline.
  - The other write repos take `default-branch` and are reviewed too: the scope
    is one change. Their findings go into the PR review's body.
  - The head-branch scope name applies to every repo: each clone continues
    `origin/<head>` where it exists, and starts the branch elsewhere
    (`provision.ts` ~376–385).
  - Several PRs (one per repo) are out of scope (§15).
- **The PR base moved, or the branch was rebased, during the run.** The base is
  a commit fixed in `start`, so the diff stays comparable inside the run. Before
  each review step (in `decide`, case `review`), the engine checks
  `merge-base --is-ancestor <base> HEAD` per repo with a new
  `GitPort.isAncestor`.
  - **Not for a repo whose base is `from: 'empty'`** (an unborn repo, §6.3).
    The empty tree is not a commit, so `--is-ancestor` cannot take it. There is
    also nothing for it to move away from: every commit and working tree
    descends from "nothing".
  - Such a repo is skipped, even after it gets its first commit during the run.
    Its base stays the empty tree, and the diff stays "everything".
  - Without the skip, the check would fail, call `base-moved`, and Re-base
    would compute the same empty tree again: a loop. `isAncestor` may also
    return "not applicable" for a non-commit base. The engine treats that the
    same as the skip, never as a failure.
  - If that fails (a rebase dropped the old base), call `base-moved`: the diff
    would carry upstream changes.
  - Phase 2 adds the command **Re-base** (an `RpmCommand` `rebase`, written as a
    `base` entry by you), which recomputes §6.3 and refreshes the ref. *Stop* is
    the other way out.
  - A base branch that only *advanced* (a new merge-base) is not detected
    (decided, §14). The run keeps its base until the user asks: Re-base is
    on demand only, a button / command, never automatic.
  - A PR retargeted on GitHub is not watched (§15).
- **The PR or branch cannot be read.**
  - At the draft, the field shows the error and Run is disabled.
  - At the start re-read, the run opens with the draft's `resolved` snapshot,
    its title and description included, and the start line says "PR not
    refreshed: <error>".
  - A head branch that is not on `origin`, or a clone that did not continue it
    (HEAD not on `pr.head`): the start refuses the run with a chat line and
    marks `entry.json` consumed. The executor stays an ordinary idle session.
  - `refreshBase` fails: as in §6.3.
- **An empty diff.** If every repo has no change against its base (the base
  equals HEAD, and the tree is clean), no run opens.
  - A chat line says: "Nothing to review: `<branch>` has no changes against
    `origin/<base>`."
  - `entry.json` is marked consumed. The goal is still in the line, so the user
    can type it to the executor as a task.
  - The reasoning: a run with nothing to review would end in an empty mark,
    which states something false (`engine.ts` ~364–395).
- **An unborn repo** (no commit) has no HEAD and no merge-base. Its base is the
  empty tree (§6.3), so its whole content is reviewed. `GitPort.trees` already
  handles a missing HEAD (`rpmPorts/git.ts` `workTree`, `read-tree --empty`).
  Today's turn-entry TODO for this case (`engine.ts` ~619) is fixed the same way
  (*proposal*).
- **Typing to the executor during a hold.** The message runs as an ordinary user
  turn, and `recordTurn` writes `turn { origin: 'user' }` (`engine.ts` ~539–568).
  - It does **not** lift the hold (§5.3), because asking the executor about the
    code is part of discussing.
  - If it changed the code, the next Continue sees a new tree: rule 2 checks and
    rule 6 reviews in full before anything goes to the executor.
  - The clone stays held by the executor itself, so its own turn is not blocked.
- **Typing to the executor before the first step settles** (a review entry,
  while the first check runs). This is today's rule for a user turn during a
  run: it is recorded, and the next boundary sees its tree.
- **RPM turned off between Run and the start.** No run opens. The chat line
  says the goal was not sent, and `entry.json` is marked consumed.
- **A review-entry draft whose role is changed away from executor.**
  `entry.json` is ignored; `entryOf` answers only for executors.
- **Stop during a hold, or a hold that never ends.** "Review only" leaves the
  run live with a call, so the executor keeps its clones held (`hold`) until
  Stop. That is intended. Archive works as for any call: `stepRunning` is false
  (`rpm.ts` ~209–215), and archiving ends the run `archived`.

## 12. Phases

Each phase ships alone and leaves the app consistent.

### Phase 1: review entry, goal, default-branch base

- `src/rpm/core/model.ts`: the `start` fields, `BaseFrom`, `RunState.goal` and
  `manual`, the `RpmChatLine` kind `start`.
- `src/rpm/core/fold.ts`: fold the new `start` fields, and `briefed` from the
  first executor `step`.
- `src/rpm/core/texts.ts`: the goal in `executorMessage` / `checkMessage`.
- `src/rpm/core/chatLines.ts`: the start line.
- `src/rpm/main/engine.ts`: `openReview`, the `onEntry` subscription,
  `runReview`'s task, `startRun`'s `from`/`ref`, recovery's first two rows.
- `src/rpm/main/journals.ts`: `startRun`'s signature.
- `src/rpm/main/disk.ts`: `entry.json`.
- `src/rpm/main/rpm.ts`, `api.ts`: `entry`, `setEntry`, `entryOf`, the copy on
  `session.copied`.
- `src/rpm/main/ports.ts`: `SessionsPort.onEntry`, `GitPort.mergeBase`, and
  `ForgePort.refreshBase` only (a fetch of the default branch).
- `src/main/rpmPorts/{git,sessions,forge,index}.ts`: `forge.ts` as the
  in-process MCP client (§8).
- `src/main/mcp/githubServer.ts`: the `git_fetch` tool, and `makeMcpServer`
  exported. `src/shared/mcp.ts`: `MCP_DEFS` lists `git_fetch`.
- `src/main/sessions/start.ts`: skip the start prompt, emit the event.
- `src/main/sessions/` (the hook wiring), `src/main/kernel.ts` (assembly).
- `src/shared/{api,events}.ts`, `src/main/ipc.ts`: `rpmEntry`, `rpmSetEntry`,
  `session.rpmEntry`.
- `src/renderer/src/components/SessionPane.tsx`: the Start chips and the Run
  gate.
- Tests: `scripts/rpm-core.test.mjs` (fold of a manual start; `next` → check →
  review), `rpm-texts.test.mjs` (the goal in the first message only), `rpm-engine.test.mjs`
  also: a user turn before the first RPM executor step does not suppress the
  goal,
  `rpm-engine.test.mjs` (open, empty diff, unborn, RPM off, recovery windows),
  `rpm-ports.test.mjs` (merge-base, empty tree), `rpm-session-turns.test.mjs`
  (no start prompt, no `user` turn entry), `rpm-ui.test.mjs`.

### Phase 2: the PR field (base, description, head branch)

- The github MCP tool `get_pull_request` (`src/main/mcp/githubServer.ts`,
  `MCP_DEFS` in `src/shared/mcp.ts`), with its host function `readPullRequest`
  in `src/main/git/pullRequest.ts`.
- `ForgePort.readPr` over that tool, and the URL / `#n` parser
  (`src/main/rpmPorts/forge.ts`).
- IPC `rpmResolvePr`.
- `PrRef` in `start`, and `PrRead` (with the description) in `entry.json`;
  the goal assembled at the start from it.
- The goal suffix and `ReviewerInput.against` (`texts.ts`, `engine.ts`).
- The `base-moved` call, the `rebase` command and the `base` entry
  (`model.ts`, `fold.ts`, `next.ts` not needed: the check is in `engine.ts`
  `decide`).
- `GitPort.isAncestor`.
- The PR field and the scope-name action in `SessionPane.tsx`.
- The read-only "started as…" line (`ReviewTab.tsx` / `labels.ts`).
- Tests: the parser, refusals (local, fork, closed, unmatched URL), the
  multi-repo binding, `base-moved` (and none for an unborn repo's empty-tree
  base); an empty goal plus a PR whose re-read fails
  after a restart still gets the description into `start.goal`.

### Phase 3: importing PR comments as findings

- The github MCP tool `list_review_threads` (`githubServer.ts`, `MCP_DEFS`),
  with `readReviewThreads` in `pullRequest.ts`; `ForgePort.reviewThreads` over
  it.
- The `import` entry (`model.ts`, `fold.ts`), `historyLine` (`texts.ts`),
  `engine.ts` (after `start`), recovery's third row.
- Tests: the fold (`must`, `decided`, tracked below the threshold), the reviewer
  prompt lists them and they are not re-raised, filtering (bots, resolved,
  outdated), the cap.

### Phase 4: hold after review, copy, publish, continue

- `RpmConfig.afterReview` (`model.ts`, `rpm.ts` `checkPatch`).
- Rule 4½ (`next.ts`).
- `review-held` in `fold.ts` (`heldAt`, the lift exceptions), `view.ts`,
  `chatLines.ts`, `engine.ts` `calledText`.
- `src/rpm/core/markdown.ts`.
- The github MCP tool `create_pull_request_review` (full mode only;
  `githubServer.ts`, `MCP_DEFS`), with `postPullRequestReview` in
  `pullRequest.ts`.
- `ForgePort.publishReview` over that tool, the `publish` / `published` entries,
  `Rpm.publish`,
  IPC `rpmPublish`.
- UI: `Settings.tsx`, `labels.ts`, `ReviewTab.tsx`, and the form chip in
  `SessionPane.tsx`.
- Tests: the hold once per review; not lifted by a verdict, a note or a user
  turn; lifted by resume, stop and the config switch; a clean review holds too
  and Continue then marks; the github MCP tools appear per mode (read tools in
  read-only, the review tool only in full); markdown output; publish inline vs body, the 422 fallback, and the
  unknown result after a crash.

Phase 4 needs no PR. Copy and Continue work on a plain branch, and Publish is
hidden without `run.pr`. It can ship before 2 and 3 if the owner prefers.

## 13. Acceptance

Plain node on the existing RPM test harnesses (`scripts/rpm-*.test.mjs`), unless
stated otherwise.

1. `npm run typecheck`, `npx eslint .`, and `agent-agnostic-core.test.mjs`.
2. A journal written before this change (with `turnId`, no `origin`) folds and
   views unchanged.
3. Review entry, no check: run 1 opens with no turn, and its first step is a
   full review. The reviewer's task is the goal. Its diff is the whole branch
   against the merge-base with `origin/<default>`, not against HEAD.
4. The executor's first RPM message (findings, or a red check) contains the
   goal. Its second does not.
5. Kill windows (the harness's crash image): a run opens exactly once, the start
   prompt is never sent, and a publish is never repeated.
6. Phase 2: the PR's base gives the base, the head branch gives the scope name,
   the title and description are in `start.goal`, and a rebase that drops the
   base calls `base-moved`.
7. Phase 3: imported threads are `must` and tracked, and the reviewer does not
   re-raise them.
8. Phase 4: the §12 hold cases, and `findingsMarkdown` snapshots.
9. **Not verified here** (no network or `gh` login): real `gh pr view`, GraphQL
   threads and a posted review. The tests drive the github MCP tools through a
   stub, in-process github MCP server (the same `InMemoryTransport` path as
   `forge.ts`, §8), whose tool bodies are fakes. No `gh` shim on PATH.

## 14. Decided (the owner's answers)

These were the open questions of the first draft. The answers are folded into
the sections named.

- **A red check on a review entry.** With `afterReview: 'hold'`, review first:
  the check result goes into the hold together with the findings. Otherwise
  fix it first, as a turn entry does (§5.1).
- **Fork PRs** are refused for now, as written (§8.1).
- **Where the entry choice lives**: `entry.json` in RPM's per-executor
  directory, as written (§6.4). Not a `SessionInfo` field.
- **Publishing**: event `COMMENT` only in the first version. By default the
  findings in state `must` are published (§8.2).
- **Imported severity**: `major` by default, editable by hand (§4.4).
- **Masking of the goal and the PR texts**: the same masker the reviewer
  prompts use today (§7.1).
- **A base branch that advanced during the run**: re-base only on demand (a
  button / command), never detected automatically (§11).
- **Later runs on the same executor** carry the goal of the review-entry run:
  the latest `start.goal` among the executor's runs is prepended to the
  `prevRunEnd` task (§7.1).

## 15. Non-goals

- **Delivery**: the end of a PR run is a push to the same branch, not a new PR
  (§3, decision 5). This document does not touch the delivery slot.
- A user-creatable `reviewer` role, or a new mode or manager.
- Watching the PR after the start: new comments, a retarget, merge or close.
- Several PRs per run (one per repo), and forges other than GitHub.
- Resolving or replying to GitHub threads, and syncing verdicts back to GitHub.
- Re-importing comments mid-run.
- A review entry on an already-started session. The entry is chosen only in the
  form, at creation.

## 16. As built

Where the code differs from the sections above, it follows the code's reality
and keeps the intent. One subsection per phase.

### Phase 1: review entry, goal, default-branch base

- **How the manager asks RPM (§6.2).** Not through `RpmToolHooks`: that
  object is the per-session `gurt` MCP server's tool set, built on every
  start/attach, and only for roles with RPM tools. The manager gets a plain
  hook instead, `SessionManager.setRpmEntryOf(fn)`, which `kernel.ts` points at
  `Rpm.entryOf` next to `setRpmTools`. `startSession` calls it through
  `StartCtx.rpmEntryOf` for an executor. With an entry id, it calls
  `persistNow`, emits `session.rpmEntry { sessionId, ref, entry }` and returns
  without `runPrompt`. The start prompt's images are not sent either.
- **Review turned off.** `entryOf` answers for any unconsumed *review*
  entry, whether review is on or not. A session already queued or starting
  when review goes off still skips its first message, and `openReview` refuses
  with a line and marks the entry consumed (§6.1 step 2): the goal never
  becomes a task. The form hides the Start switch while review is off, so a
  draft must not keep a choice it no longer shows: `setConfig({ enabled:
  false })` on a draft sets its entry back to *fix*.
- **The goal reaches RPM** as `SessionFacts.startPrompt` (the draft's
  `SessionInfo.startPrompt`). No port carried it before.
- **`GitPort`** takes `defaultBranch(ws, task, repo)` and
  `mergeBase(ws, task, repo, branch): { commit; empty? } | { error }`, not
  `string | undefined`.
  - The default branch is read from the clone's `refs/remotes/origin/HEAD`
    file, else `main`. `changes.defaultBranch` runs git in the clone with host
    access, which the networkless, metadata-free `GitPort` must not do.
  - The isolated git dir has objects (alternates) but no refs, so
    `origin/<branch>` is read from the clone's files (loose ref, then
    `packed-refs`), like `HEAD`. `git merge-base` then runs isolated.
  - An unborn HEAD gives the empty tree inside `mergeBase` (`empty: true`).
    Its id is sha1's or sha256's, by `extensions.objectformat` in the clone's
    config. The isolated scratch repo takes its object format from the same
    config when there is no HEAD to tell it by, so `diff` resolves either empty
    tree (both tested).
  - A missing `origin/<branch>`, or no common history, is an `error`. The
    document did not cover it: the start refuses the run with a chat line and
    marks the entry consumed. Any other failure while opening (a git error) is
    refused the same way, with its text, instead of leaving an idle session
    with no word.
- **`ForgePort`** has only `refreshBase` in phase 1, and `RpmPorts.forge` is
  optional: without it the local `origin/<branch>` is used as it is.
  `createForgePort(server?)` takes the server factory, so tests pass a stub
  in-process github MCP server (§13 item 9).
- **`git_fetch`** takes `{ ref }`, a branch name (checked: no leading `-` or
  `/`, no `..`, `//`, `:` or `.lock`). It runs `git fetch --no-tags origin
  +refs/heads/<b>:refs/remotes/origin/<b>`. The explicit refspec updates
  `origin/<b>` whatever the clone's fetch config says. It is a read tool, in
  read-only mode too, and the server's instructions mention fetching.
- **Chat lines.** The start line is `chatLines.start`: `more` is "review
  started — against origin/main @ abc1234", and `text` holds the goal, then
  what was only degraded ("origin/main not refreshed: …"). A review entry that
  opens no run (review off, no write repo, no base, nothing to review, a run
  already live) says why with `chatLines.noRun`: kind `start`, run 0, seq 0,
  the goal in `text`. Both render as RPM's own line, with no actor arrow.
- **The executor's brief (§7.2)** is a `Brief { goal, base, branch }` passed
  to `executorMessage(run, items, notes, brief?)` and `checkMessage(runs,
  brief?)`. `branch` is the scope name (`SessionFacts.task`). Several repos
  name their bases one by one; an unborn one reads "nothing (a repository with
  no commit yet)".
- **Types.** `start.base` and `RunState.base` are `RunBase[]` (`commit`, plus
  optional `from` and `ref`). `Journals.startRun` takes `StartFields`, where
  `from` is required, so both entries now write it. The turn entry writes
  `origin: 'turn'` and `from` (`checkpoint` / `mark` / `head`). Its unborn-repo
  TODO is left as it was.
- **Later runs carry the goal (§14)** already in phase 1, because it is the
  same line of `runReview`. `latestGoal` takes the last `start.goal` among the
  earlier runs. Empty task texts are dropped before the prompt.
- **`entry.json`** holds `{ id, start, consumed? }` in phase 1; `pr` comes
  with phase 2 (`resolved` was dropped there, see Phase 2). `Rpm.setEntry(executor, { start })` keeps the
  id it has. `Rpm.entry` answers only for executors. On `session.copied`, RPM
  reads the source's config and entry at the event, before anything is
  queued, because Recreate deletes the source right after it. This also moved
  the config read earlier than before.
- **Recovery (§10 rows 1–2)** runs after the per-journal recovery loop, so a
  run opened there starts its first step only after the loop. Otherwise the
  loop would take that step for one a restart interrupted.
- **UI.** The switch lives in `rpm/ui/Entry.tsx`: `EntrySwitch`, the hook
  `useReviewEntry` and the pure gate `reviewEntry`, which the test renders.
  `NonStartedPane` places it above the prompt. With *review*, the prompt's
  placeholder is the goal's, and Run also needs a reviewer with no problem. An
  empty goal is not allowed yet: Run still needs text. The empty goal only
  makes sense with a PR (phase 2).
- **IPC.** `rpmEntry` and `rpmSetEntry` are `none` for the operator. They take
  only an id and a flag, so `ipc-opaque-args.test.mjs` lists them as
  safe-args.
- **Masking.** Nothing was added, as §14 decided. The goal reaches the agents
  only inside the reviewer prompt and the executor messages, which are masked
  at their sessions' ACP seam.

### Phase 4: hold after review, copy, publish, continue

- **Rule 4½** is as §5.3. The fold sets `heldAt` from a `review-held` call.
  It also sets it when `afterReview` is switched to `hold` mid-run: the hold
  then applies to the reviews still to come, not to the review the run has
  already moved on from.
- **The red check on a review entry (§5.1).** Rule 3 is skipped while the run
  is manual, holds, and has not held any review yet (`heldAt` < 1, at most R1
  made). Rule 6 then reviews the red tree and rule 4½ holds. After Continue,
  rule 3в goes on as usual. A turn entry that holds keeps rule 3 as it is.
- **What lifts the hold.** As §5.3, `resume`, `stop`, or a `config` patch back
  to `continue`. Your other entries still reset `sinceYou` and `lastYou`, and
  they keep `called`. A `publish` is not an answer: it neither lifts a call
  nor resets the counters.
- **Status and words.** For a hold, `RunStatus.called` carries `review`, the
  R<n> it holds, and `items` lists every finding that waits for the executor,
  including those below the threshold: Continue sends all of them. The
  notification reads "Review waits for you · R1: 2 findings" or "· R1: clean".
  It opens the Review tab on the `executor` filter. The chat line reads
  "reviewer R1 · held · 2 findings". The scope slot (`CALL_TONE`) shows a hold
  as yellow.
- **The publish set.** `publishable(run, 'must' | 'open')`: `must` by default,
  `open` for every finding that is not final. `Rpm.publish(executor, run,
  { findings })` and the IPC `rpmPublish` (operator exposure `none`) take only
  ids and the choice. Main builds the texts (`publishText`). The UI's
  Publish uses the default. The `open` choice is there for a dialog, which
  has not been built yet.
- **Inline or body.** Before posting, the PR is re-read through
  `ForgePort.prHead` (`get_pull_request`), which returns its state and
  `headRefOid`. Comments go inline only when all three hold:
  - the PR repo's HEAD equals `headRefOid`;
  - the tree now is the last review's tree;
  - the diff against HEAD is empty.

  Otherwise everything goes into the body, marked "(local, not pushed)". A
  422 (`unprocessable`, matched on "422" in the tool's error text) is retried
  once with everything in the body.
- **A PR that is not open.** This is a failed result, not a refusal: the
  `publish` intent is already journaled when the re-read finds the PR closed
  or merged, so its `published` carries the error. The refusals (a throw,
  nothing journaled) cover:
  - no PR;
  - no forge port;
  - an earlier publish with no result yet;
  - a run that is not the live one.
- **The post runs outside `serial`.** The `publish` entry is appended inside
  it, and so is the `published` entry, which goes to that run's journal even
  if the run ended in the meantime. Recovery writes `published { unknown }`
  for every key the last run's fold still lists in `publishing`. It never
  re-posts.
- **github MCP.** It has `get_pull_request` (read, in both modes) and
  `create_pull_request_review` (full mode only). Both take an optional `repo`
  (`owner/name` or `host/owner/name`). The review's JSON goes to `gh api
  --input` through a 0600 temp file, because the runner has no stdin. The
  tool checks the number, the repo and the commit id before it resolves any
  credential. `get_pull_request` came forward from phase 2, because
  publishing needs the head commit.
- **UI.**
  - In the Review tab, a hold shows a bar under the status line: **Copy as
    markdown** (`findingsMarkdown`, the open findings) and **Publish to PR…**
    (only with `run.pr`, behind a confirm that names the PR and the count).
    The bar also shows the last publish's result. Continue and Stop are the
    status line's buttons.
  - `rpm/ui` writes the clipboard with `navigator.clipboard`. The boundary
    rules cover imports only, so `RpmHost.copy` was not needed.
  - The draft form shows an **After review** chip row (go on / hold) under
    the Start switch while *review* is picked. It writes `afterReview` as a
    config patch.
  - The *proposal* to seed `hold` when a PR is entered waits for phase 2.
- **Not reachable yet.** Nothing writes `start.pr` before phase 2, so Publish
  stays hidden in the app. The engine tests give the journal a PR on disk.
  (Reachable since phase 2: see there.)

### Phase 2: the PR field (base, description, head branch)

- **github MCP.** Nothing new: `get_pull_request` and `readPullRequest` came
  with phase 4, which needed the head commit. `MCP_DEFS` already lists it.
- **`ForgePort.readPr(ws, task, input, repos)`.** `task` is required: a draft
  has a scope, if not a clone.
  - The parser is `parsePrInput` (`rpmPorts/forge.ts`): `#123`, `123`, or
    `http(s)://<host>/<owner>/<name>/pull/<n>[/…]`. Anything else is a text for
    the field.
  - `createForgePort(server?, reposOf?)` takes the workspace's repos (from
    `workspace.json`) as a second injectable, so the binding is tested without
    a store.
  - A URL binds to the write repo whose `canonicalRepoId` has the same host
    and `owner/name` (case-insensitive).
  - An ssh remote's host may be an alias (`git@github.com-work:o/app`): it is
    resolved with `ssh -G <alias>` (the user's ssh config; nothing connects),
    so a URL matches it and gh is sent to the real host. An https remote is
    taken as it is.
  - The tools' `repo` always names the host (`github.com/o/app` too): the
    repo's credential may set `GH_HOST` to the remote's host, which is the
    alias for an aliased remote.
  - A repo path that is not exactly `owner/name` is refused. A local repo is
    refused before any tool call.
  - The tool runs in the clone when there is one, else in the workspace dir;
    it always names the repository (`-R`).
  - Refusals, as §8.1: a URL of no write repo, a local repo, a PR that is not
    `OPEN` (the *proposal* is taken: "nothing to finish"), a fork
    (`isCrossRepository`), and the read's error text.
- **Deviation: the PR is read once, at the start, not on the draft.** §8.1
  and §9.1 describe a field that resolves while you type, with a preview of
  the PR and the scope-name check (and its rename/move action) on the draft.
  That was built first and dropped: it gave the form a state of its own that
  main had not stored yet, and every reader of the draft (Duplicate, Move,
  Recreate, Run, an operator) raced it. The intent is kept, with the
  check moved to where the data is:
  - The field is plain text, stored in `entry.json` as typed (`pr`) through
    `rpmSetEntry({ pr })`, one write per edit. Nothing is read and nothing is
    shown under it; its info dot says what the start will do with it.
  - Every check the draft would have made is made by the start and, when it
    fails, refuses with the reason as the entry's chat line (the entry is
    consumed, the goal never runs as a task). The user fixes it (renames or
    creates the scope, pulls the branch) and starts a new draft — Recreate
    gives one with the same prompt and entry.
  - No preview, no rename/move/create-scope actions in the form, and no
    cross-scope Duplicate.
  - `setEntry` and review-off keep `pr`. Duplicate/Recreate carry it, with a
    fresh id.
- **The start (§6.1 step 4).**
  - It reads the PR with the text as typed (`entry.pr`), so a `#123` binds to
    the first write repo at the start.
  - Refused with a line, entry consumed:
    - a read that fails, for any reason: the PR is merged, closed or a fork,
      the field names no PR of these repos, a local repo, or GitHub could not
      be read ("The pull request "#7" cannot be reviewed: <why>");
    - the PR's repo not mounted for write;
    - the scope not named after `pr.head` ("Start the review in a scope
      named `<head>`");
    - a head branch origin no longer has: `refreshBase` reports `missing`
      when git answers "couldn't find remote ref". A head commit that
      survived in the clone proves nothing about origin;
    - a HEAD that does not contain the PR's `headOid`, after fetching
      `origin/<head>` (§11, "a clone that did not continue it"): a branch of
      that name with other commits, or one behind the PR.
  - A fetch that got no answer (offline) refuses nothing by itself: the
    ancestry check decides, and the start line notes the failed refresh.
  - The PR's repo takes `pr-base` (`origin/<pr.base>`, refreshed first); the
    others `default-branch`. `start.pr` is the `PrRef` part; the description
    lives in `start.goal`.
- **The goal** is `prGoal(goal, pr)` (`texts.ts`): the user's text, a blank
  line, then the §7.1 block. The description is introduced by "The PR's
  description, as its author wrote it:", or replaced by "(the PR has no
  description)". With an empty goal, the block alone.
- **`ReviewerInput.against`** is `{ repo, head, ref?, commit }[]`. `head` (the
  scope's branch) is added, because the line names it. `ref` is absent for an
  unborn repo, which reads "Everything on `<head>`: the repository has no
  commit yet". It is given for every review-entry run, phase 1's too.
- **`base-moved` (§11).** `decide` checks before writing a review step.
  - Only bases with `from` `default-branch` or `pr-base` are checked. The
    empty tree is skipped, as specified.
  - A turn entry's bases are never checked: a checkpoint is a snapshot commit
    on top of HEAD, not an ancestor of it, so the check would always fail.
  - `GitPort.isAncestor` answers undefined (not applicable) for something
    that is not a commit (`cat-file -t`), a commit the clone lacks, or an
    unborn HEAD. A git failure counts as not moved.
  - The call is lifted like any other by your entries. Continue therefore
    calls again until you re-base or stop, which is why the status line offers
    **Re-base** and **Stop**, not Continue. The scope slot shows it red.
- **`rebase`.** It is an `RpmCommand`, so the status button and `rpmCommand`
  carry it, but it is journaled as your `base` entry, never as a `command`.
  - `Engine.rebase` recomputes §6.3: refs refreshed, `run.pr.base` for the
    PR's repo. The PR is not re-read, because a retarget is not watched.
  - Refused (a throw, nothing journaled): a run a turn opened, a step
    running, no base, or nothing to review against the new base.
  - Chat line `chatLines.rebased`: "re-based — against origin/main @ abc1234".
  - The on-demand path for a base that only advanced is the ⋯ menu's
    "Re-base on the latest base branch", shown for review-entry runs.
- **Fold of `base`.** It replaces `run.base`. It does not clear `lastReview`,
  as the *proposal* said: it marks it `stale`, and rule 6 takes a stale review
  as changed code, so the next review is full. Its `n` stays, so the hold
  (4½) and the labels keep counting reviews. Its `tree` stays too, because
  publishing asks whether the reviewed tree is the PR's head; a re-base
  changes nothing there. As your entry it lifts calls, except a hold.
- **Branch names in any script.** A PR's base may be `release/été`.
  `git_fetch` and `GitPort` (`defaultBranch`, `mergeBase`) take any name git
  takes under `refs/heads/` (`safeBranchName`, `git/isolated.ts`), not an
  ASCII allowlist. Names that read as an option (`-…`), a refspec (`:`), a
  range (`..`) or a path escape are still refused.
  - `safeRefName`, shared with DPM, follows git on dots: only the whole name
    may not end in one, so `release./v2` passes. On Windows a component's
    trailing dot is still refused, because the path would drop it and alias
    another ref.
- **UI.**
  - The PR field is in `rpm/ui/Entry.tsx`, under the Start switch while
    *review* is picked: a plain input, each edit stored in main. It shows
    what was typed in this pane, else main's entry (a copied draft's entry
    shows when it arrives).
  - The form's writes (Start, After review, the PR field) are tracked per
    draft, outside the pane, in the order sent (`trackStore`).
    `settleReviewEntry` waits for them, so Duplicate (from any menu) and Run
    read what was picked, not what main held before it.
  - A write main refuses (a text over 2000 characters, a disk error) is not
    taken as saved: it is remembered per draft until that choice is written
    again, the form shows it as Run's reason, and `settleReviewEntry` throws
    it, so a Run or Duplicate waiting for the write fails instead of acting
    on the choice main still holds. A refused Start or After-review pick is
    read back from main, and lasts only until the chips show main's choice;
    a refused PR text keeps what was typed and lasts until it is written
    again.
  - Run takes an empty goal when the PR field holds text (the PR gives one;
    if it cannot be read, the start says so). Run waits until the draft's
    review settings and entry are read (`ready`); a failed read shows as the
    reason. While Run is under way the chips and the field are disabled.
- **The copy is synchronous.** On `session.copied` RPM writes the copy's
  config and entry durably within the event (`Journals.copyInto`, sync
  fsync'd writes of two small files), before `duplicateSession` returns.
  Written asynchronously, a copy started at once (a fast local launch) could
  ask `entryOf` before its entry existed, and run a review entry's goal as a
  task. The draft form also keeps Run disabled until the draft's review
  settings and entry are read (`ready`); a failed read shows as the reason.
  - The bus only logs a failing handler, so an I/O error in RPM's copy
    cannot fail the copy by itself. The engine records the failure for the
    copy (`Rpm.copyProblem`) and removes what it had written of it. The
    session manager asks right after `session.copied`, in every copy path
    (`drafts.copied`: Duplicate, Move, Recreate, the operator's move, DPM's
    fix draft): a failed copy is deleted at once and the call fails, before
    anything deletes the source. Recreate and the moves keep the source as
    it was. The check is synchronous with the copy's creation, before its
    record is persisted, so no failed copy outlives a restart (the record is
    memory only). DPM's retry of a draft it finds by key is checked the same
    way: a found draft that still does not get the settings is taken back and
    DPM records the fix draft as not made (its next try drafts anew).
  DPM still copies its delivery config asynchronously on the same event.
  That is outside this document, and less urgent: DPM acts only after a turn
  settles.
- **Started as.** `startedAs(journal)` (`labels.ts`) gives "Started as a review
  of feature/x against origin/main · PR #123", from `start` alone. It is shown
  under the status line with the PR's title. "of <branch>" appears only with
  a PR: a plain review entry does not journal its branch.
- **Not done.** The *proposal* to seed `afterReview: hold` when a PR is entered
  (§9.1) was left out: the After review chips are right beside the field, and
  a silent switch would override a choice the user may already have made.
- **Masking.** Nothing was added, as §14 decided. The goal, with the PR's
  title and description, reaches the agents only inside the reviewer prompt
  and the executor messages. Those are masked at the ACP connection's barrier
  (`sessions/connection.ts`) when masking is on.
- **Publish is reachable now.** A PR read at the start writes `start.pr`, so
  the hold bar's **Publish to PR…** shows. The engine test runs it end to end:
  field → start → hold → the real Review tab rendered with Publish → a post to
  that PR's number.

### Phase 3: importing PR comments as findings

- **github MCP.** `list_review_threads` `{ number, repo? }` is a read tool, in read-only mode too (§8, side
  effect accepted). Its body, `readReviewThreads` (`git/pullRequest.ts`), runs `gh api graphql` for the
  PR's `reviewThreads` (`isResolved`, `isOutdated`, `path`, `line`, the comments' `author { login
  __typename }`, `body`, `url`) and `latestReviews` (`state`, `body`, author). The schema is still **(to
  verify)** against a live GitHub; the tests drive a stub server.
  - It returns every thread, resolved and outdated ones too, each comment with `bot` (`__typename` `Bot`),
    so an agent sees the whole picture. Filtering is the forge port's.
  - A named repo goes as raw `-f` fields (an all-digit owner stays a string). Without one, gh fills
    `{owner}`/`{repo}` from the clone (`-F`). The number and repo are checked before any credential, as
    the other PR tools do.
  - Every connection is read to its end, in pages of 100, at most 10 pages each: the threads, the
    comments of a thread longer than 100 (through `node(id)`), and the latest reviews (a PR with more
    than 100 reviewers). More than that is an error, not a partial read: a partial read would import
    less than the PR asks for without saying so. The paging is `pagedReviewThreads`, over an injected
    query function, so it is tested without gh.
- **`ForgePort.reviewThreads(ws, task, pr)`** takes `task` like the other port methods (the doc's
  signature had none): the tools run in the clone. `keptThreads` (`rpmPorts/forge.ts`) keeps:
  - threads that are not resolved, not outdated, and whose first comment is not a bot's. A bot's reply
    inside a human's thread stays, as a reply.
  - the latest opinionated review of each human reviewer whose state is `CHANGES_REQUESTED`, with a
    non-empty body, as a thread with no file (the *proposal* is taken). `latestOpinionatedReviews`, not
    every review: a reviewer who requested changes and later approved is not imported. It is not
    `latestReviews` either, where a later comment-only review would hide a change request that still
    stands.
  - A thread on a deleted line (`diffSide` `LEFT`) keeps its path but gets no `line`, because its number
    is a line of the base, not of the head. It gets `baseLine`, and the scenario starts with "(On line N
    of the base, a line this PR deletes.)". The executor is then not pointed at an unrelated head line,
    and a publish puts the finding in the review's body instead of on that line.
- **The findings** come from `importedFindings` (`rpm/core/imports.ts`, pure). `ImportedThread` and
  `ImportedFinding` live in `model.ts`.
  - The claim is the opening comment's first line, or its first sentence when that line is over 200
    characters. The scenario is the whole text. Both are capped at `submit_review`'s 4000.
  - The replies ride in the finding's `origin.replies` (`@author: text`, 2000 each). `origin` has
    `replies` beyond the doc's `{ url, author }`.
  - The replies are bounded: 4000 characters per finding (`REPLIES_PER_FINDING`) and 40,000 for the
    whole import (`REPLIES_TOTAL`), in thread order. What does not fit is replaced by "(k more replies on
    GitHub: <url>)". This stops a long discussion with pasted logs from crowding the diff out of the
    reviewer's prompt.
  - Over `IMPORT_MAX` (50) threads kept, the import takes none.
- **The `import` entry** is written once per run with a PR, right after `start`, **whether or not** it
  brings findings. With none, `comment` says why: a failed read, the cap, or a restart (row 3). A PR with no
  open comments gives an import with no findings and no comment. Writing it every time is what lets
  recovery tell "nothing to import" from "a crash before the import".
- **The fold** brings each finding in as §4.4: `must`, `back: 'must'`, `attempts: 0`, `raisedIn: 0`,
  its id in `decided`, numbered on with `nextFindingId`. It is not in `fresh`, so the first full review
  comes before rule 9 (§5.1). Written by `rpm`, it is not your entry. Its history item is `{ by: 'rpm',
  to: 'must', comment }`, the comment being "from PR #7 review by @alice: <url>", then "Replies:" and the
  replies.
- **What the models see.** `historyLine` gives "imported from the PR review: the user requires a fix —
  "<comment>"", so the reviewer sees the author, the URL and the discussion under "Findings so far". The
  executor's message gains a line "From the PR review: "<comment>"" for an imported finding. The doc had
  no executor-side text: without it the executor would get the opening comment but not the replies.
- **The engine.** `openReview` reads the threads after the PR checks and the bases, **before** `start`
  (the doc's step 7 reads after). The network read then happens outside the crash window between `start`
  and `import`, and `import` is appended at once after `start`.
  - A failed read or the cap opens the run without them, as §8.3. The reason is the `import`'s comment
    and the last paragraph of the start line's text.
  - Imported findings make the start line read "2 review comments of PR #7 imported as F1–F2: the user
    requires a fix (must, major)". No open comments add nothing.
- **Recovery (§10, row 3).** A manual run with a PR, with no `import` and no `step`, gets an `import`
  with no findings and the comment "PR comments were not imported: gurt restarted before they were". A chat
  line (`chatLines.imported`) says the same. Because this is journaled, a later boot says nothing more.
  The comments are never read late.
- **The expanded finding** shows the finding's scenario on its first history line even when that line
  has a comment, with line breaks kept (`.rpm-hist-text`). Before, a first line with a comment showed only
  the comment, which for an imported finding hid the PR comment's text behind its provenance.
- **History tab.** `entryLine` shows "imported from the PR review · F1 F2", or "nothing imported from the
  PR review · <why>".
- **Masking.** Nothing was added, as §14 decided. The comment texts reach the agents only inside the
  reviewer prompt and the executor messages. Those are masked at the ACP connection's barrier
  (`sessions/connection.ts`) when masking is on, like the goal and the PR texts. The journal keeps them as
  read.
- **Not done.** No UI was added for imports: imported findings show in the findings list like any other,
  with their origin in their history. The doc did not ask for more. The live GraphQL read is not verified
  here (§13 item 9).
