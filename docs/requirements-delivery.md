# Requirements: DPM — delivery process manager

Status: **implemented** (tasks T1–T14 of §14, each with its deviations; the
field fixes of §16 and §17). The
owner's decisions are final unless §15 lists them as open. Line numbers are
omitted on purpose: find code by its names.

**Not done** (each with the task that recorded it; §16.4 for the field fixes):
- **Scope-level notifications** (T12, review F5): a call with no session left
  in its scope is dropped by the notify port (`TODO(dpm)` in
  `src/main/dpmPorts/notify.ts`). Only the Delivery views and the scope row's
  badge show it.
- **Merge into main is not a boundary** (T11, T12): a local delivery you merge
  yourself is seen by its 60 s timer.
- **The remote API** (T12, T13): `delivery.approve` takes no `tree`, and gurt
  has no dispatcher for the remote API yet, so the paired app's delivery
  methods are not served.
- **Host git limits** (T5): the read side (`add -A` by path in a snapshot) has
  the symlink-swap race that RPM's snapshots share; `publish` throws on
  Windows, so DPM's host writes do not work there; reftable clones fail on ref
  writes.
- **A turn source's tree** is read just after the settle (T9): a writer that
  edits the clone in between can land in the source.
- **§15.4 after a drafted conflict fix** (T10): the draft's turn has no base
  override, so RPM reviews tip → tree (the merge commit's first-parent diff),
  not the full PR diff.
- **In-memory "once" notifications** (T9, T11): `needs-approval`, `ready` and
  a blocked method's `called` may be notified once more after a restart.
- **No hotkey** for the Delivery mode (T14).
- **Not run in the app** (T14):
  - **a delivery from a real executor turn.** The environment of T14's run
    had no docker, so no session could start. The run seeded the journal's
    `start` and `source` instead, and showed only approval → commit → merge →
    reset → end. The engine scenarios and `dpm-session-turns` cover a settled
    turn becoming a source and opening a delivery, but not in the running
    app;
  - **the `pr` method against a real forge.** Its paths are covered by the
    engine scenarios and the fake-`gh` forge tests only.

DPM takes the changes of executor sessions configured to deliver, and does the
rest without a human. It checks that the changes carry the required marks
(reviewed, approved), commits them, pushes, opens a pull request and saves its
record. It watches the PR and sends fixes for red CI and conflicts back to a
session. Ready PRs are merged one at a time, each repo's queue in its own
order. Everything runs on the host. It is the sibling of RPM (`src/rpm`, the
review process manager), and it is built the same way: a pure core over an
append-only journal, a node engine behind ports, and a React layer.

Read first: `architecture.md` (Model; Sessions, queue, serialization),
`requirements-git-access.md` §8 and §12, `src/rpm/core/model.ts`,
`src/rpm/main/{api,ports}.ts`. The removed review loop's delivery
(`git show debb2ce:src/main/delivery.ts`, `…:src/main/approvals.ts`) is
prior art for the idempotent steps and the tree-bound approval. Reuse its
ideas, not its code.

## 1. What changes

- **gurt merges on a forge.** This replaces the old rule that nothing is ever
  merged on a forge. Merging stays opt-in: `autoMerge`, per session (§3).
- **The unit of delivery is (workspace, scope, repo), not a session.** A scope
  has one effective branch, and its clone is shared by all of its sessions
  (`architecture.md` → Model). So there is one PR per (scope, repo) at a time.
  Sessions only contribute *sources* and configuration.
- **Unattended host git writes to an agent-writable clone** (commit, ref
  moves, index, fetch). They follow the same rules as RPM's reads
  (git-access §12; §8 here).
- **The container still gets no credential.** Every fetch, push and `gh` call
  runs on the host. The host brings CI logs and a fresh default branch to the
  agent.

## 2. Terms

- **unit**: (ws, task, repo). Its life is a sequence of **deliveries**
  `1, 2, …`. A delivery is one PR from its first commit to merged/closed. A
  local repo has no PR (§7). At most one delivery of a unit is open.
- **method**: per repo, from its access (`hostGitAccessForRepo(...).mode`):
  `pr` for a forge repo, `local` for a gurt-local repo (`requirements-new-projects.md`).
- **tree**: the git tree sha of one repo's working tree, as a commit would
  record it (RPM's `RepoTree.tree`).
- **source**: a point where a session left the repo in a known tree with a
  commit text (§4.1).
- **delivered**: the commit and tree a delivery starts from (§4.3). **tip**:
  the delivery's last commit, or `delivered` if it has none yet.
- **quiet**: no session that writes the clone is starting, mid-turn or has
  queued prompts (`sessions.quiet`), and no RPM run of such a session is live
  (`rpm.live` of every writer; the engine combines the two). An idle container
  may stay up.
- **called**: DPM stopped and needs you. It shows a reason and sends a notification, like RPM's `call`.

## 3. Configuration (per session)

```ts
interface DpmConfig {
  deliver: boolean                                  // default false
  requires: { review: boolean; approve: boolean }   // default both true
  draft: boolean                                    // PR as draft; default false
  autoMerge: boolean                                // §6; default false
  fixAttempts: number                               // 1..5, default 3: fix messages per delivery before you are called
}
```

- The Config tab has a **Delivery** block, beside Review, for executors only.
  It is editable in every state, like RPM's config. Every new session starts
  from the defaults; Duplicate and Recreate copy the config.
- Refused by `setConfig`, and shown by the UI: `autoMerge` with
  `requires = {review: false, approve: false}`. Nothing is merged without a
  mark.
- `requires.review` with RPM disabled is allowed. The unit then waits with
  `needs-review`, and the Delivery block says why.
- **Several sessions in one unit: the strictest config wins.** The effective
  config of a commit is folded over the sessions of the sources in its chain
  (§4.2):
  - `deliver`: AND. A chain with a source from a non-delivering session waits
    with `blocked-by-session`, naming the session.
  - `requires.*`: OR.
  - `draft`: OR.
  - `autoMerge`: AND.
  - `fixAttempts`: min.
- The commit step journals the effective config. Later steps of the delivery
  use that snapshot, refreshed by each new commit.
- A session's config file outlives the session while an open delivery has a
  source from it. Deleting the scope removes it.

## 4. Marks, sources, eligibility

### 4.1 Sources and marks

A **source** comes from an executor session that writes the repo:

- **mark source**: RPM's `ReviewMark` (`Rpm.marks`, `Rpm.onChange`). Takes
  `base`, `head` and `tree` of this repo from `mark.repos`. This is the
  *reviewed* mark.
- **turn source**: a settled turn with `outcome: 'changes'`
  (`session.settled`), when that session's RPM is disabled. Its base is the
  turn's checkpoint (`checkpointBefore`), or an earlier one of the same
  session when its turns since its last turn source edited the repo without
  reporting `changes` (§17 R1). Its tree is read when the turn settles. If RPM
  is enabled, turns are not sources: DPM waits for the mark, whose base RPM
  picks the same way (§17 R2).

Each source carries the session's latest proposal for this repo (commit text,
optional PR text; `proposalForRepo`) and `baseTree = tree(base)`.

**Catch-up (Run).** A switch turned on after the change came hears no event:
Deliver switched on after the session's last turn settled (or after its last
mark, with RPM on). Nothing starts on the switch itself. Instead the Delivery
tab (and the Review tab) shows a **Run** bar, so you can finish the settings
first (`src/main/catchUp.ts`, `CatchUpBar`). Run hands DPM the source the event
would have given (`Dpm.catchUp`), and from there the delivery is the ordinary
one:

- with RPM on: the last mark, taken as `rpmChanged` takes it (not while a
  review run is live — it brings its own mark);
- with RPM off: the session's last turn with `changes` (`lastChanged`, so a
  question answered after it does not hide it), as one turn source
  `turn:<its id>`. Its base is the checkpoint before the first turn after the
  session's last turn source in the unit, or before its first turn
  (`firstCheckpointAfter`), when it was taken on the same HEAD as the turn's
  own (§17 R1). That is every change of the session not delivered, as a chain
  of turn sources would have carried it.

A change that no delivery could record (the session did not deliver, and no
other writer's delivery was open) is remembered durably as **missed**:
`<scope>/dpm/catchup/<session>.json`, `{ id, repos }`, the source id and the
repos that have not taken it. Recovery (§12) never replays a missed change, so
a restart after switching Deliver on starts nothing before Run. Recovery also
notes a change that came while DPM was down and that nothing delivers.

The bar is offered only while the session is started and idle, Deliver is on,
and the missed change is the session's current one (its last mark with RPM on,
else its last turn with changes) with a repo still outstanding. With the
review waiting as well, Run starts the review only (`Rpm.catchUp`), and DPM
takes its mark as usual. Each outstanding repo is tried on its own and leaves
the record once it went through, whether it recorded a source or found nothing
to record. A repo that failed stays, and Run is offered again for it. A turn
that settles with Deliver on before Run carries the missed change in the repos
it was missed in: its source starts where Run's would, and those repos leave
the record.

**Approved** is a mark DPM owns: `approve {head, tree}`, by you, in the open
delivery's journal. It approves the **whole undelivered diff** (tip → working
tree), and the UI shows exactly that diff. Approval is allowed only while the
unit is quiet and has something undelivered. It holds only while the working
tree equals its tree. Once that stops being true, it never comes back, even if
the content does. You can withdraw it (`unapprove`). A fix turn changes the
tree, so every fix needs a new approval when `requires.approve` is set.

### 4.2 Eligibility (`coverage`, pure)

A unit is **eligible to commit** when all of the following hold:

1. It is quiet (`busy` otherwise).
2. The working tree ≠ tip's tree (`nothing` otherwise).
3. **Chain.** There are sources s₁…sₖ (journal order, each used once) with
   `s₁.baseTree ∈ {tip.tree, onto.tree}`, `sᵢ₊₁.baseTree = sᵢ.tree` and
   `sₖ.tree` = the working tree. Trees are compared, not commits.
   - `onto` is the default-branch commit of the last unanswered conflict fix
     (§5.4).
   - Prefer the chain with the latest sources.
   - `requires.review` (effective) → every sᵢ must be a mark source.
     Otherwise turn sources count too.
4. `requires.approve` → approval tree = working tree (`needs-approval`).
5. The effective `deliver` is true (`blocked-by-session`).
6. Every sᵢ has a commit subject.

If condition 3 fails but a chain made of turn sources would pass, the reason
is `needs-review`. If no chain exists at all, the reason is `uncovered`:
someone changed files outside a session (Files view, terminal), the user
committed by hand, or a session edited files in turns that reported no
changes and none of its later turns reported any on the same HEAD (§17). The
call offers only what works in the clone's state (§17 R3). A failed condition 6 gives `no-commit-text`. Both
`uncovered` and `no-commit-text` call you. A new source, or your command,
clears the call. For history the user wrote by hand, the command `adopt` takes
the current HEAD and tree as this delivery's `delivered`.

### 4.3 Deliveries open and close

- A delivery opens at the first source recorded for the unit while no delivery
  is open. Only a source from a delivering session opens one. Once a delivery
  is open, sources from every session that writes the repo are recorded.
- `delivered` of delivery 1 is the merge-base of the clone's
  `refs/remotes/origin/<default>` and `s₁.base`. A stale ref is fine, it only
  has to be an ancestor. With no such ref, it is `s₁.base`.
- `delivered` of delivery n+1 is the commit delivery n merged as (§6), which
  the clone was reset to.
- A delivery ends with `merged`, `closed` (PR closed on the forge without a
  merge), `stopped` (your command), `scope-deleted` or `archived`.

## 5. One delivery

```
eligible ─► commit ─► push ─► open-pr ─► watch
watch: pending ─► wait (timeout → call)
       red ─► rerun once ─► still red ─► fix(ci)
       conflict ─► fix(conflict)
       behind ─► update (head of queue only, §6)
       green + mergeable ─► ready ─► queue ─► merge ─► reset ─► end(merged)
fix(*) ─► session turn ─► RPM ─► marks ─► eligible ─► commit ─► push (same PR) ─► watch
anything ─► called (reason) · end(closed/stopped/…)
```

New undelivered content always comes first. While the working tree ≠ tip's
tree, no update and no merge runs: the delivery waits for eligibility or calls.

### 5.1 commit

- **DPM never ships the agent's commit objects.** For each sᵢ of the chain, the
  host runs `commit-tree sᵢ.tree -p <prev>` with sᵢ's commit text, starting
  from tip.
  - A chain that starts at `onto` (a conflict fix) ends with a merge commit:
    tree `sₖ.tree`, parents `[prev, onto.commit]`. In that case a single commit
    replaces the chain's middle.
- Then, under a clone hold (§9), DPM moves the branch ref to the last commit
  and rewrites the index to its tree. If the working tree no longer equals
  sₖ.tree, the step stops without moving the ref (`fail: tree-moved`) and the
  decision is taken again.
- Commits made by the agent stay orphaned objects. That is intended.
- HEAD must be `ref: refs/heads/<branch>`, otherwise the delivery calls you
  (`wrong-branch`).

### 5.2 push

- The host pushes `<sha>:refs/heads/<branch>` to the URL from `RepoConfig`. It
  never reads remotes from the clone.
- No force. Exception: after `adopt`, or after you choose `retry` on
  `external`, `--force-with-lease=<branch>:<last pushed sha>`.
- A non-fast-forward rejection calls you (`external`).
- `local` method: no push (§7).

### 5.3 open-pr and watch

- `gh pr create --repo <owner/name> --head <branch> --base <default>
  [--draft]`. The title and body come from s₁'s `pr` text, or else from its
  commit text. The body ends with one line of RPM facts when the chain has a
  mark ("Reviewed by gurt: R<n> reviews · <closed>/<rejected>/<deferred>").
- Recovery probe: an open PR with this head, which is reused.
- Later commits of the delivery are pushed into the same PR. Its text is not
  edited.
- **Watch**: `gh pr view --json
  state,headRefOid,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,mergeCommit`,
  saved as `PrFacts` (§10). A `poll` entry is journaled only when the facts
  change (`pollChanged`, core): measured against the fold's `facts`, which a
  push, a forge update and a rerun clear, so the first poll after them is
  always journaled.
  - Polls every 60 s while checks are pending or the delivery is in the merge
    queue, every 10 min otherwise.
  - Backs off on rate limits.
  - Polls only when the app runs and the unit is not paused.
- Checks: the required ones when the forge reports them, otherwise all.
  Pending longer than 2 h after the last push calls you (`ci-timeout`).
- `headRefOid` ≠ last pushed sha → `external`. Closed without merge →
  `end(closed)` with a notification. Merged outside DPM → `reset` then
  `end(merged)`.
- `reviewDecision = CHANGES_REQUESTED` calls you (`changes-requested`). Fixes
  from PR comments are out of scope (§13).

### 5.4 Fixes

- **rerun**: on the first red result of a pushed sha, DPM reruns the failed
  runs once (`gh run rerun <id> --failed`). The agent is not involved.
- **fix(ci)**: still red after that. The host takes the failed jobs' log tail
  (`gh run view <id> --log-failed`, ≤ 8 KB per run, ≤ 24 KB in all, PII-masked
  like any host text sent to an agent). It sends one message: what failed,
  the tail, "fix it; end with `complete` as usual".
- **fix(conflict)**: `mergeable = CONFLICTING`. The host fetches the default
  branch into the clone (`refs/remotes/origin/<default>`, §8) and journals it
  as `onto`. It sends: "merge `origin/<default>` (`<sha>`) into your branch,
  resolve the conflicts, keep the change's intent; `complete` as usual".
  - Before the send, DPM calls `rpm.setBaseOverride(executor, key, [{repo,
    commit: onto}])`. RPM's run on that turn then reviews the full PR diff
    (`onto` → tree), not the turn's delta.
- **Who gets it**: the last source's session of the delivery, when it still
  exists and is an executor that writes the repo. The message
  is queued like a typed one, with `origin: { dpm: key }`, and is idempotent
  by key.
  - Otherwise DPM drafts a new executor copied from another executor that
    still writes the repo (env, agent, options, repos, skills, MCP, network, RPM
    and DPM config). The start prompt is a brief: the PR, the task's prompts,
    the fix message. DPM calls you (`session-gone`) and does not run the draft.
    With no executor left to copy, it calls `session-gone` without a draft.
- **The answer**: when the turn started by the fix message settles, DPM
  journals `answer {key, outcome}`. Until then the fix is open: the delivery
  waits (`busy`) and nothing else is sent.
- **Attempts**: each fix counts towards `fixAttempts` of the delivery. At the
  limit DPM calls you (`fix-limit`). A fix answered with an outcome other than
  `changes` calls you (`fix-no-change`). With `changes`, the source follows: a
  turn source at once, or a mark when RPM's run passes.
- **update** (`behind`, PR is at the head of its queue, §6): forge
  update-branch (`PUT /repos/{o}/{r}/pulls/{n}/update-branch` with
  `expected_head_sha`). Then the host fetches the branch (`git.fetchBranch`) and fast-forwards the
  clone to it under a hold (ref, index and working tree, §8). No marks are
  needed: only default-branch content came in. A conflict answer means
  `fix(conflict)`.

## 6. Merge queue

- **Only for deliveries whose effective `autoMerge` is true.** Without it,
  `ready` notifies once ("PR #n ready"), and the delivery keeps watching until
  merged or closed.
- **One queue per (ws, repo)**, across scopes, in `<ws>/dpm-queue.json`. A
  delivery enters when it is ready: no undelivered content, checks green, and
  mergeable `clean` or `behind`. It leaves when it is no longer ready.
  - Order: FIFO by time of entry. In the UI you can move an item or pause the
    queue.
- **Only the head works.**
  - `behind` → update (§5.4) and wait for checks.
  - Green and clean → `gh pr merge <n> --squash --match-head-commit <pushed
    sha> --delete-branch`.
  - A `BLOCKED` merge state (a human review is required on the forge) keeps the
    item out of the queue. It does not stall the queue.
- **reset** after merge: the host fetches the default branch. Under a hold it
  moves the clone's branch ref to the merge commit and refreshes the index
  (`reset --soft`). The content does not change, because the head was up to
  date when it merged. If the trees differ, DPM calls you (`external`).
  `delivered` of the next delivery = that commit.
- A merge refused for missing rights calls you (`no-merge-rights`). Any other
  refusal (`head moved`, not mergeable) triggers a new poll and a new decision.
- Not in v1 (§13): the forge's native merge queue, and grouping a scope's PRs
  across repos.

## 7. Local repos (`local` method)

There is no PR, no push and no CI. When the commit is done, the delivery is
`ready`. After the merge, `reset` only updates `refs/remotes/origin/<default>`:
the clone's HEAD already is the merged tip.

- `autoMerge` → the same queue. The head is merged by fast-forwarding the local
  origin's default branch (the hardened sibling of `changes.mergeToMain`).
- Behind → the host tries `git merge-tree --write-tree` (git ≥ 2.38). If it is
  clean, the result is committed as a merge (parents `[tip, origin default]`)
  and the clone is fast-forwarded to it (an update, no marks). On a conflict,
  or with an older git → `fix(conflict)`.
- Without `autoMerge`: notify `ready`. You merge with the existing **Merge into
  main**. DPM sees the default branch contain its tip and ends `merged`.

## 8. Host git on the clone (security)

Same threat model as git-access §12: the clone's `.git` is the agent's, so its
config, hooks, filters, `core.fsmonitor`, remotes and alternates are hostile.

- Every git process runs with a throwaway `GIT_DIR` (`init --bare
  --template=`), `core.hooksPath` pinned empty and no inherited `GIT_*`. It
  runs over the clone as `GIT_WORK_TREE` only when the working tree is needed.
- New objects (commits, fetched packs) are written into the clone's object
  store (`GIT_OBJECT_DIRECTORY=<clone>/.git/objects`), so the agent and RPM
  see them. Reads use it the same way.
- The host writes refs and the index itself, atomically: a loose ref file
  (temp + rename) for `refs/heads/<branch>` and `refs/remotes/origin/<default>`;
  the index is built in the throwaway dir (`GIT_INDEX_FILE`) and renamed into
  `.git/index`. HEAD is read by hand as in `rpmPorts/git.ts` (`readHead`).
- The working tree is changed only by a fast-forward. It runs under a hold and
  only when the clone's tree equals the old commit's tree: `read-tree -u -m
  <old> <new>` with the throwaway dir. Filters come from the host's config
  only.
- The remote URL, the credential and the default branch come from `RepoConfig`
  and `hostGitAccessForRepo` (`ls-remote --symref <url> HEAD` for the
  default), never from the clone.
- Push and merge go by sha. The commit is built from the marked tree, never
  from whatever is on disk at that moment.
- CI logs are untrusted text for the agent: PII-masked and size-capped.
- `gh` runs on the host under `forgeCliEnv`, with `--repo <owner/name>` parsed
  from `RepoConfig.url`, never from the clone's cwd.

## 9. Holds and quiet

- **quiet** (§2) is asked of the session manager per clone. DPM never commits,
  updates or resets a clone that is not quiet.
- **hold**: a host write takes a clone hold. It is a queue-level claim keyed
  by `dpm:<ws>/<task>/<repo>` and not tied to any session. No session can
  start on the clone, or take a queued prompt into a turn, until DPM releases
  it. The hold covers only the step itself, seconds long. It is released in a
  `finally`, and also on restart.

## 10. Model (as code in task 2)

```ts
// src/dpm/core/model.ts — TurnOutcome is imported (type) from src/rpm/core; ReviewMark and SettledTurn by main/ports.ts
type Method = 'pr' | 'local'
interface Source {
  id: string               // `mark:<session>:<run>` | `turn:<turnId>`
  session: string
  kind: 'mark' | 'turn'
  base: string; baseTree: string; head: string; tree: string
  commit?: { subject: string; body?: string }
  pr?: { title: string; body?: string }
  review?: { reviews: number; closed: number; rejected: number; deferred: number } // mark only
  at: string
}
interface PrFacts {
  state: 'open' | 'closed' | 'merged'
  head: string
  mergeable: 'clean' | 'behind' | 'conflict' | 'blocked' | 'unknown'
  checks: 'none' | 'pending' | 'green' | 'red'
  failed: { name: string; run?: number }[]
  review: 'approved' | 'changes' | 'required' | 'none'
  mergeCommit?: string
}
type StepWhat = 'commit' | 'push' | 'open-pr' | 'rerun' | 'fix' | 'update' | 'merge' | 'reset'
type CallReason =
  | 'uncovered' | 'no-commit-text' | 'wrong-branch' | 'fix-limit' | 'fix-no-change'
  | 'external' | 'ci-timeout' | 'changes-requested' | 'no-merge-rights'
  | 'session-gone' | 'git-failed' | 'forge-failed'
type FailReason = 'tree-moved' | 'not-quiet' | 'interrupted' | 'git' | 'forge' | 'conflict'   // conflict: an update met one (T3)
type DpmCommand = 'pause' | 'resume' | 'retry' | 'stop' | 'adopt'
type EndReason = 'merged' | 'closed' | 'stopped' | 'scope-deleted' | 'archived'
type Actor = 'dpm' | 'you' | 'forge'

type EntryBody =
  | { kind: 'start'; ws: string; task: string; repo: string; n: number; method: Method; delivered: { commit: string; tree: string } }
  | { kind: 'source'; source: Source }
  | { kind: 'approve'; head: string; tree: string }                     // you
  | { kind: 'unapprove' }                                               // you
  | { kind: 'step'; step: number; what: StepWhat; key: string; chain?: string[]; why?: 'ci' | 'conflict' } // dpm, BEFORE the effect
  | { kind: 'committed'; step: number; commits: { sha: string; tree: string; source: string }[]; config: DpmConfig }
  | { kind: 'pushed'; step: number; sha: string }
  | { kind: 'pr'; step: number; number: number; url: string }
  | { kind: 'poll'; facts: PrFacts }                                    // forge
  | { kind: 'rerun'; step: number; head: string; runs: number[] }
  | { kind: 'fix'; step: number; why: 'ci' | 'conflict'; to: string; drafted?: true; key: string; attempt: number; onto?: { commit: string; tree: string } }
  | { kind: 'answer'; key: string; outcome: TurnOutcome }               // dpm: the fix turn settled
  | { kind: 'updated'; step: number; sha: string; tree: string }      // the new tip and its tree
  | { kind: 'merged'; step: number; sha: string }
  | { kind: 'reset'; step: number; commit: string }
  | { kind: 'fail'; step: number; reason: FailReason; detail: string }
  | { kind: 'call'; why: CallReason; detail?: string }
  | { kind: 'command'; cmd: DpmCommand; adopt?: { commit: string; tree: string } } // you
  | { kind: 'end'; why: EndReason }
type Entry = { seq: number; at: string; by: Actor; comment?: string } & EntryBody

/** What `next` needs beyond the fold. */
interface Facts {
  quiet: boolean
  head: string; tree: string        // the clone now
  configs: Record<string, DpmConfig & { exists: boolean }>   // per source session
  rpmEnabled: Record<string, boolean>
  queueHead: boolean                // this delivery heads its repo's queue
  now: number
  local?: { behind: boolean; merged: boolean }  // local method: the local default has commits tip lacks / contains tip (T3)
}
type Next =
  | { do: 'wait'; why: 'ended' | 'paused' | 'called' | 'step-running' | 'busy' | 'nothing'
      | 'needs-review' | 'needs-approval' | 'blocked-by-session' | 'checks' | 'queue' | 'ready' | 'blocked' }
  | { do: 'commit'; chain: string[]; config: DpmConfig; onto?: CommitTree }   // onto: ends with a merge commit (§5.1)
  | { do: 'push' } | { do: 'open-pr' } | { do: 'rerun' }
  | { do: 'fix'; why: 'ci' | 'conflict' }
  | { do: 'update' } | { do: 'merge' } | { do: 'reset' }
  | { do: 'call'; why: CallReason }
  | { do: 'end'; why: 'merged' | 'closed' }
```

`fold(entries) → DeliveryState`: delivered (start, or the last `adopt`),
sources, approval, commits, tip, pushed, pr, last facts, reruns per head,
fixes, the open fix and its answer, `onto`, step,
paused, called, ended, effective config. Task 3 may add fields, but never
renames them. As code (T2): `delivered`, `sources`, `approval?`, `commits`,
`tip`, `pushed? {sha, at}` (ci-timeout counts from `at`), `pr? {number, url}`,
`facts?` (the last `poll`), `reruns` (head → runs), `fixes: Fix[]` (each with
its `answer?`), `openFix?`, `onto?`, `step?` (the running one), `lastStep`,
`paused`, `called?`, `ended?`, `config?`, plus the unit (`ws`, `task`, `repo`,
`n`, `method`). Added by T3: `used` (committed source ids), `adopted`, `force`
(the next push may force), `attempts` (fixes since the start or the last
`retry`), `retried?`, `noChange?` (a fix answered without changes, until a
source, a new fix or your command), `updateConflict`, `merged?`, `reset?`,
`unmarked` (an adopt brought in a tree no mark covers).

Also in `core/model.ts` since T2 (names for shapes used above, and the types
§11/§12 need to compile): `CommitTree {commit, tree}`, `FixWhy`,
`WaitReason`, `EntryHead`, `NewEntry`, `Fix`, `RunningStep`; `Coverage`, the
result of `coverage` (`{ok: true, chain, config, onto?}` or `{ok: false, why}`, where
`blocked-by-session` carries the `sessions`); `DpmNotifyKind` (§12);
`DpmChatLine`; `DeliveryStatus`, `DeliveryView`, `UnitView`, `QueueView`
(§12). Task 4 builds the views and chat lines and may add fields to them.

`next(state, facts)`, rules in this order:
1. ended / paused / called / step-running → wait.
2. `facts.state` is merged → reset, then end merged. Closed → end closed. Head moved → call external.
3. An open fix (no `answer` yet) → wait busy. Answered with no changes and no
   source since → call fix-no-change.
4. `pr` method, tip ≠ pushed → push.
5. `pr` method, pushed, no PR → open-pr.
6. working tree ≠ tip tree → `coverage` (§4.2), which gives commit / wait / call.
7. `pr` method: checks pending → wait checks, or after 2 h call ci-timeout.
   conflict → fix(conflict), or at the limit call fix-limit. red → rerun if not
   done for this head, else fix(ci) or fix-limit. changes requested → call.
   behind or clean + green → effective autoMerge ? (queueHead ? (behind ? update :
   merge) : wait queue) : wait ready. blocked → wait blocked.
8. `local` method: committed → autoMerge ? (queueHead ? merge (or update when
   behind) : wait queue) : wait ready.

`coverage(state, facts)` is exported on its own for the UI ("why not yet"),
with `effectiveConfig(configs)` (§3) and `chainConfig(sources, configs)`.

## 11. Ports (task 2; adapters in `src/main/dpmPorts/`)

```ts
interface DpmPorts {
  rpm: {
    marks(executor: string): ReviewMark[]
    onChange(fn: (e: { executor: string; run: number }) => void): () => void
    enabled(executor: string): boolean
    live(executor: string): boolean          // Rpm.owns
    setBaseOverride(executor: string, key: string, base: { repo: string; commit: string }[]): void
  }
  sessions: {
    info(id: string): { id; ws; task; title; role; writeRepos: string[]; state } | undefined
    list(): string[]
    writers(ws: string, task: string, repo: string): string[]      // executors that write the clone
    onSettled(fn: (t: SettledTurn) => void): () => void
    lastSettled(id: string): SettledTurn | undefined
    onDeleted(fn: (id: string) => void): () => void
    onCopied(fn: (from: string, to: string) => void): () => void
    proposal(id: string, repo: string): { commit?: {...}; pr?: {...} } | undefined
    checkpointBefore(id: string, turnId: string): { repo: string; commit: string }[] | undefined
    userPrompts(id: string): string[]
    quiet(ws: string, task: string, repo: string): boolean
    onQuiet(fn: (ws: string, task: string, repo: string) => void): () => void
    hold(ws: string, task: string, repo: string): boolean           // claims now if quiet; false = not quiet (fail not-quiet, decide again on onQuiet)
    release(ws: string, task: string, repo: string): void
    send(id: string, m: { key: string; text: string; line: DpmChatLine }): Promise<void>
    sent(id: string, key: string): 'queued' | 'taken' | 'unknown'
    draftExecutor(from: string, d: { key: string; title: string; prompt: string }): Promise<string>
    chatLine(id: string, line: DpmChatLine): void
  }
  git: {
    method(ws, repo): Promise<{ method: Method } | { blocked: string }>  // §2, from hostGitAccessForRepo; asked before `start`
    tree(ws, task, repo): Promise<{ head: string; tree: string; branchRef: string | undefined }>
    treeOf(ws, task, repo, commit): Promise<string>
    mergeBase(ws, task, repo, a, b): Promise<string | undefined>
    firstParents(ws, task, repo, sha, count): Promise<{ sha; tree; parents: string[] }[]>  // read-only: the commit probe (T9)
    commitTrees(ws, task, repo, c: { parent: string; commits: { tree: string; message: string; extraParent?: string }[]; expectTree: string }): Promise<string[] | 'tree-moved'>
    push(ws, task, repo, sha: string, lease?: string): Promise<'ok' | 'rejected'>
    remoteHead(ws, task, repo): Promise<string | undefined>          // ls-remote refs/heads/<branch> on the RepoConfig URL: the push probe
    fetchDefault(ws, task, repo): Promise<{ commit: string; tree: string }>
    fetchBranch(ws, task, repo): Promise<{ commit: string; tree: string } | undefined>  // refs/heads/<branch> objects into the clone, no ref moves
    fastForward(ws, task, repo, to: string): Promise<'ok' | 'tree-moved'>
    resetSoft(ws, task, repo, to: string): Promise<'ok' | 'tree-differs'>
    localMerge(ws, task, repo, sha: string): Promise<'ok' | 'behind'>
    mergeTree(ws, task, repo, onto: string): Promise<{ tree: string } | 'conflict' | 'unsupported'>
    defaultContains(ws, task, repo, sha: string): Promise<boolean>   // local method: merged by you
  }
  forge: {
    defaultBranch(ws, repo): Promise<string>
    findPr(ws, repo, head: string): Promise<{ number; url; state } | undefined>
    openPr(ws, repo, p: { head; base; title; body; draft }): Promise<{ number; url }>
    view(ws, repo, n: number): Promise<PrFacts>
    failedLogs(ws, repo, runs: number[], maxChars: number): Promise<string>
    rerunFailed(ws, repo, run: number): Promise<void>
    updateBranch(ws, repo, n: number, expectedHead: string): Promise<'ok' | 'conflict'>
    merge(ws, repo, n: number, sha: string): Promise<{ sha: string } | 'no-rights' | 'refused'>
  }
  notify: { notify(n: { ws; task; repo; sessionId?: string; kind: DpmNotifyKind; text: string }): void }
  store: { dir(ws: string, task: string): string; wsDir(ws: string): string }
}
```

There is no `mask` port (T2). The session manager already PII-masks every
outbound prompt per session (`PiiMask.encode` in `turns.ts`), which covers the
`send` messages and a draft's start prompt; `forge.failedLogs` only caps the
size. As code, each port group is its own interface (`RpmPort`,
`SessionsPort`, `GitPort`, `ForgePort`, `NotifyPort`, `StorePort`), with
`SessionFacts` for `info` (`role: SessionRole`, `state` as RPM's) and
`RepoProposalTexts` for `proposal`.

`ws`, `task` and `repo` are the same strings everywhere. Forge errors throw
`ForgeError`: an `Error` carrying a short `tail` of the output, and `retry:
'auth' | 'rate-limit'` for the failures below that do not call you. The engine journals them as
`fail { reason: 'forge' }` and then calls you with `forge-failed`. An auth or
rate-limit failure is retried with backoff and does not call you.

## 12. API, disk, recovery, UI

**Disk.**
```
<scope>/dpm/sessions/<sessionId>.json   DpmConfig (durable write, like rpm/main/disk.ts)
<scope>/dpm/units/<repo>/<n>.jsonl      delivery n's journal (append + fsync per entry; torn tail cut)
<ws>/dpm-queue.json                     { [repo]: { order: string[] /* `<task>#<n>` */, paused: boolean } }
```
`dpm` is added to `RESERVED_NAMES.repo`, and `dpm-queue.json` to `RESERVED_NAMES.task`.
Rename, archive and restore of a scope carry `dpm/` along with the rest of the
scope directory. Archiving is refused while a step runs.

**API** (`src/dpm/main/api.ts`):
```ts
interface Dpm {
  load(): Promise<void>; recover(): Promise<void>; start(): void; stop(): void
  config(session: string): DpmConfig
  setConfig(session: string, patch: Partial<DpmConfig>): Promise<void>
  units(ws: string, task: string): UnitView[]                 // one per repo with any delivery
  state(ws: string, task: string, repo: string, n?: number): DeliveryView | undefined
  approve(ws: string, task: string, repo: string, on: boolean, comment?: string): Promise<void>
  command(ws: string, task: string, repo: string, cmd: DpmCommand, comment?: string): Promise<void>
  queue(ws: string): QueueView
  queueMove(ws: string, repo: string, item: string, to: number): Promise<void>
  queuePause(ws: string, repo: string, paused: boolean): Promise<void>
  stepRunning(ws: string, task: string): boolean
  onChange(fn: (e: { ws: string; task: string; repo: string }) => void): () => void
}
function createDpm(ports: DpmPorts, opts?: { clock?: Clock }): Dpm
interface Clock { now(): number; after(ms: number, fn: () => void): () => void }  // one-shot: the poller, backoff
```
`DeliveryView` = the fold, the status (the `next` decision and its reason),
`coverage` of now, the journal, the PR link, and the diff target for
Approve (`tip` commit).

**Recovery.** `step` is journaled before its effect, with key
`<repo>:<n>:<step>`. On `recover`, a step without a result first probes for
its effect, and repeats it only when the effect is not there:

| step | probe |
|---|---|
| commit | branch ref is a commit whose tree is the chain's last tree and whose first-parent chain reaches tip |
| push | remote branch sha = tip (`git.remoteHead`) |
| open-pr | `findPr` |
| rerun | none: repeat |
| fix | `sent(key)`, or a draft with that key |
| update | `view` head |
| merge | `view` state merged |
| reset | clone HEAD = merge commit |

Holds are not persisted. A restart releases them all.

**Notifications.** Kinds: `needs-approval` (once per tree), `pr-opened`,
`ready` (without autoMerge), `called`, `merged`, `closed`.

**UI** (`src/dpm/ui`, hosted by the app):
- **Delivery tab** of an executor (beside Review; superseded the Config tab's
  Delivery block, 2026-12-08, see "Delivery tab and scope slot" below): the §3
  fields, the effective-config hint, the problems, and the plan.
- **Approve**:
  - In the Review tab after `passed`, and in the scope's Diff view: a button
    with the diff tip → working tree and the coverage reason.
  - Withdraw is offered while the approval holds.
- **Task pane → Delivery**:
  - per repo, the status line (with the reason);
  - the PR link, the checks summary and the journal timeline;
  - Pause / Resume / Retry / Stop / Adopt.
- **Work mode `delivery`** (activity bar): per repo, the merge queue (move,
  pause) and every open delivery of the workspace.
- **Chat lines** in the session that a source or fix came from: "committed
  2 changes · PR #12", "CI red → fix sent", "conflict → fix sent", "merged
  #12". The pattern is RPM's chat lines (`ChatSystem.rpm` → `dpm`).

**Delivery tab and scope slot** (2026-12-08). The owner's complaint was that
it was not visible what a delivery is doing and what it will do next:

- **Its own tab.** `DeliveryTab` (`src/dpm/ui/DeliveryTab.tsx`), enabled for an
  executor with a repo mounted for write (`deliveryOf` in `SessionTabs.tsx`),
  drafts too; the Config tab no longer has a Delivery block. The shape of the
  Review tab: off with nothing open → the settings first, then "What delivery
  does" — the plan of each repo, no stage standing. Otherwise per repo it
  writes: the open delivery's card, or the plan of the next one ("the first
  delivery opens with the next change", or "delivery n+1 …" with a line about
  the last one), and the settings folded at the bottom with `configSummary`.
  The tab's label carries a count of the session's deliveries that wait for
  you (yellow, red when one broke).
- **The plan.** `deliveryPlan(config, method, view?)` (`deliveryLabels.ts`)
  lists the stages the settings call for — Change, Review (if required),
  Approval (if required), Commit, then Push, PR (Draft PR), CI for `pr`, and
  Merge (auto-merge) or You merge — each `done`, `now` (in the status mark's
  colour) or `next`. Where it stands comes from `next`: a running or failed
  step by its kind, a call by its reason (a git or forge failure at the step
  of the last `fail`), a wait by its reason. A new change after the PR opened
  goes back to Change; the PR stays done. A merged delivery is all done; one
  that ended otherwise shows what it got through. Before the first commit the
  plan uses the strictest settings of the executors that write the repo and
  deliver (`usePlanConfig`), afterwards the delivery's own. `StageTrack`
  draws it on every `DeliveryCard`: the tab, the task pane, the Delivery mode.
- **The status mark** of `busy` (an agent's turn, a fix) is now blue "agent
  working", not green: the delivery goes on by itself after it.
- **The scope row** shows deliveries in its status strip's delivery slot
  (docs/requirements-scope-row-status.md §3), read for all workspaces at once
  through `Dpm.overview()` / `dpmOverview` (exposure `none`, like
  `rpmOverview`). The `DeliveryBadge` beside the strip is gone.

## 13. Out of scope (later)

- The forge's native merge queue (`gh pr merge --auto`).
- Grouping one scope's PRs across repos.
- Starting a fix draft automatically.
- PR review comments → fixes.
- Forges other than GitHub.
- Editing PR text after it is opened.

## 14. Tasks

Each task is one session and starts from the previous ones' uncommitted work
in the same clone. Each one ends with `npm run typecheck`, `npm run lint` and
its own tests green (`npm test` for the touched areas), plus a short
"deviations" note appended to the task's entry in this section. Tests are
`scripts/dpm-*.test.mjs`, bundled with `scripts/lib/bundle.mjs` as the RPM
tests are.

**T1 — this document.** It goes into `docs/` with an index line in
`docs/README.md`, and a "Delivery (DPM)" paragraph in `architecture.md` that
points here (next to "Review loop" / RPM).

**T2 — scaffold and contracts as code.**
- `src/dpm/{core,main,ui}/index.ts`;
- `core/model.ts` with every type of §10 and the defaults;
- `main/ports.ts` (§11) and `main/api.ts` (§12) as interfaces, with
  `createDpm` throwing "not implemented";
- the import boundaries: generalize `scripts/lib/rpm-boundaries.mjs` to RPM and
  DPM. DPM may import `src/rpm/core` (types) and nothing of `rpm/main` or
  `rpm/ui`. Add the eslint rule `dpm/boundaries` and the graph test.

Done when: it typechecks, and the boundary tests fail on a planted bad import
and pass without it.

Deviations (T2): the rule module is now `scripts/lib/pm-boundaries.mjs`
(`rpm/boundaries` and `dpm/boundaries`, one rule per manager; RPM imports
nothing of DPM), the graph walk is shared in `scripts/lib/import-graph.mjs`,
and the test is `scripts/dpm-boundaries.test.mjs`. Contracts: the `mask` port
is dropped (§11; T6, T7, T12 provide none). `ForgeError {tail, retry?}` (§11;
T6 throws it, T9/T10 retry on it). `git.method` gives the repo's method or the `blocked`
reason (§11; T5 maps `hostGitAccessForRepo`, T9 asks it before `start`: while
blocked no delivery opens, DPM notifies `called` with the reason once per
reason and asks again on the next source). `git.fetchBranch` brings the
updated task branch into the clone before `fastForward`, which fetches nothing
(§11; T5, T10). `updated` carries the new tip's `tree`, so the fold
knows tip's tree after an update without git (§10; T3 folds it into `tip`, T10
journals it from the fast-forward or `mergeTree`). `git.remoteHead` added as the read-only push probe
(§11, §12; T5 implements it with `ls-remote` on the RepoConfig URL, T9 probes
with it). `Clock` is `now` + one-shot `after` (§12;
T9/T10). `DeliveryState` field names are fixed and `next` rule 2 reads
`facts.state` (§10; T3). `Coverage`, `DpmChatLine`, `DpmNotifyKind` and the
view types already exist in `core/model.ts` (§10; T3 returns `Coverage`, T4
implements and may extend the rest). Open for T3/T11: `Facts` has no input
for "the local default branch contains tip" (§7, merged by you). T11 has to
add one, or journal an entry for it.

**T3 — core: fold, coverage, next.**
- `core/fold.ts`, `core/coverage.ts`, `core/next.ts` exactly per §4.2, §5 and §10;
- the effective-config fold of §3.

Tests (`dpm-core.test.mjs`): coverage chains (turn/mark mix, `onto` start,
needs-review vs uncovered, no-commit-text, blocked-by-session, prefer latest);
`next` over journals written as scenarios (happy PR path; red → rerun → fix
→ new source → commit; conflict → fix → merge commit chain; behind not head;
head behind → update; merged outside; closed; head moved; fix-limit;
fix-no-change; ci-timeout; paused/called/resume; local path).

Deviations (T3): the effective config is `core/config.ts`; a session with no
known config counts as the defaults (so it blocks, `blocked-by-session`).
Chain choice (§4.2): the review rule is judged per candidate chain (invalid
when one of its sessions requires review and one of its sources is a turn);
the first valid chain in "latest" order wins, where "latest" walks back from
the latest source ending at the working tree, taking the latest fitting source
at each link. No valid chain, but one if turns counted → `needs-review`. Sources already
committed are not used again (`used`). `onto` lasts from a conflict fix until
a commit, update or reset lands (not "until answered": the mark arrives after
the answer); a chain whose s₁ starts at `onto.tree` and not at tip's returns
`onto` in `Coverage`/`Next.commit` (§10). Approval: the fold drops it at a
source of another tree and whenever tip moves to another tree; T9 journals
`unapprove` (by dpm) when it sees the clone's tree leave the approval's tree
outside a session. `facts` is the last poll since the last push or rerun:
`pushed`, a forge `updated` and `rerun` drop it (a rerun is judged only by a
poll after it), and a forge `updated` also sets `pushed` to the update's sha
(no false `external`, no judging the old head's checks). "Facts change"
(§5.3) is `pollChanged(state, facts)`, measured against that `facts`, so the
first poll after a push, update or rerun is always journaled, even when it
reads the same as the poll before (T10 polls through it). Calls:
any command clears `called`; a source clears `uncovered`, `no-commit-text`
and `fix-no-change`. `retry` restarts the fix budget (`attempts`) and the
ci-timeout clock (from the later of the push and the retry), and on
`external` sets `force`; `adopt` sets `delivered` and tip and `force`; an adopt of another tree than tip's sets `unmarked`, and
an `unmarked` delivery is never merged by the queue (`wait ready`, you merge;
§3 "nothing is merged without a mark", §15.6) for the rest of the delivery,
since later commits cover only their own diffs. `force`
(pr method only) makes rule 4 push once even when tip equals the last pushed
sha; `pushed` clears it. `next`: rule 2 counts a head move only against a poll after
the last push, and with `force` answers `push`; rules 4/8 need content
(`commits` or an adopt), else `wait nothing`; rule 7 with no poll yet, or
`mergeable: unknown`, waits `checks`; checks `none` count as green. For the
local method `Facts.local {behind, merged}` is new (answers T2's open point:
T9/T11 fill it from `localMerge`/`defaultContains`; `merged` counts only with
content). An update that meets a conflict journals `fail {reason:
'conflict'}` (new `FailReason`; T10, both methods), and `next` answers
fix(conflict) or fix-limit. `git`/`forge` fails are not `next`'s call: it
decides the step again, and the engine journals `git-failed`/`forge-failed`.

**T4 — core: view, texts, chat lines.**
- `core/view.ts`: `DeliveryView`, `UnitView`, `QueueView`, status texts;
- `core/texts.ts`: the fix(ci) and fix(conflict) messages, the draft brief,
  the PR title/body (§5.3), the commit message (subject, blank line, body);
- `core/chatLines.ts` (`DpmChatLine`).

Tests: `dpm-texts.test.mjs`.

Deviations (T4): the views take the `Facts` of now (`deliveryView(journal,
facts, names?)`); the core reads nothing, so T8 has to keep the last facts it
read per unit for the synchronous `units`/`state`. `names` maps a session id to
its title for the status lines. `DeliveryView` gains `coverageText` (the
coverage reason in words, for Approve and the Delivery block; it names the
sessions with review required while their RPM is off, §3), `undelivered`,
`canApprove`, `approvalHolds` and `checks` (a few words on the last poll, also
on `UnitView`); `coverage` is also left out once the delivery ended. New in
`core/model.ts`: `DpmQueueFile` (§12 disk shape), and the chat line kind
`closed` («PR #12 closed without a merge»); the ends you chose yourself
(stopped, scope deleted, archived) give no line. Chat lines carry no repo in
the label; `dpmChatLineSummary` prefixes it. The PR's RPM facts line reads
«Reviewed by gurt: 3 reviews · 2 closed / 1 rejected / 0 deferred», summed over
the marks of the first chain (the PR is opened after the first commit step and
not edited later, §5.3). A PR opened from adopted history before any commit of
DPM's has the task name as its title and an empty body. A commit subject is
made one line. A merge-commit chain (`onto`, §5.1) gets one message: s₁'s
text (the conflict's resolution), then the later sources' subjects as a list.
The texts for agents name the PR (number and its web URL), the repo, the
commit, what failed and the masked log tail, and close with who commits and
pushes (gurt, from the working tree: the agent does not push or fetch) and
"End with `complete` as usual"; they carry no attempt counts or limits, as
RPM's do not. The log tail is capped again to its last 24 KB
(`CI_LOG_MAX_CHARS`, cut at a line start) and fenced longer than any backtick
run inside it. `draftTitle` names the drafted executor (`draftExecutor`'s
`title`).

**T5 — host git for DPM (§8).**
- `src/main/dpmPorts/git.ts` implementing `DpmPorts.git`;
- extract the throwaway-dir helper from `rpmPorts/git.ts` into a shared
  `src/main/git/isolated.ts` used by both.

Tests (`dpm-git.test.mjs`) on real temp repos:
- each operation;
- tree-moved races;
- a hostile clone (hooks, `core.fsmonitor`, clean filters, a rewritten
  `remote.origin.url`, `core.hooksPath`): nothing it names runs, and nothing
  goes to its remote;
- objects visible to plain git in the clone afterwards;
- an unborn repo;
- `mergeTree` unsupported on old git.

Deviations (T5): `git/isolated.ts` has `isolated(clone, fn, {workTree,
access})`, the shared `snapshotTree`, and `readHead` now gives `{sha, ref}`.
The clone's store is always attached read-only (alternates). **git never
writes into the clone's `.git`**, and `GIT_OBJECT_DIRECTORY` is not used: a
background agent process can swap a directory for a symlink between any check
of a path and a write by path (review F1). New objects, the index and refs go
in through `publish` instead. It is a child Node (`ELECTRON_RUN_AS_NODE`) that
`chdir`s into each directory, checks with `realpath('.')` that it is still
inside the clone, and then works only with relative names, which stay
anchored to that directory however the path changes. Objects are written to a
temp file, then `link`ed (an existing object is kept). The index and refs use
git's lock protocol: `<name>.lock` created exclusively, then `rename`. A lock
that already exists is refused, never broken. This rests on the clone dir
being its own bind-mount root (the agent cannot replace it) and on POSIX
relative path resolution. On Windows, `publish` throws.
Every call pins:
- `gc.auto=0`, `maintenance.auto=false` and `fetch.writeCommitGraph=false`;
- `core.alternateRefsCommand=true`: fetch's connectivity check would otherwise
  run `git --git-dir=<clone>/.git for-each-ref`, which reads the clone's
  config;
- `core.splitIndex`, `core.untrackedCache` and `index.skipHash` off, so the
  index it installs is one plain file.

An access's env keeps only its transport `GIT_*` (`GIT_SSH_COMMAND`,
`GIT_SSH`, `GIT_SSH_VARIANT`, `GIT_ASKPASS`). `.git` must be a real directory
(RPM now refuses a symlinked one). `provision.run` gained an `exitCode`
callback.

**The working tree is not written by the host** (§8's fast-forward, stopped
short). git's checkout (`read-tree -u`) writes work-tree files by path, so it
has the same race, with names and content from the branch. `fastForward`
returns `tree-moved` when the work tree is neither the old tree nor the target
tree. When it is the old tree, it throws `WORK_TREE_UNSAFE` and changes
nothing. When the work tree already is the target's tree, it publishes the
index and the ref and answers `ok`. T7/T10 have to bring the update into the
work tree safely before T10 can use the step. Either the clone hold freezes
(`docker pause`) every container that mounts the clone, or the checkout runs
inside the session container. The same freeze would also close the read-side
race: host `add -A` reads the work tree by path, so a swap during a snapshot
could pull a host file into a tree, and through the published objects or a
push, out to the agent or the forge. RPM's snapshots have the same race. It is
not handled here.

**Trees in the store**: `git.tree` publishes its snapshot's objects, so a turn
source's tree exists. RPM's `trees` does not, so a mark source's tree exists
only if something wrote it. `commitTrees` checks every chain tree first and
throws "not in the clone's object store". The last tree is written by its own
tree check. T9 should call `git.tree` when it records a source while the clone
is at that tree, or T7 has RPM publish.

`commitTrees`:
- throws when HEAD is not on `refs/heads/<branch>` (the engine reads `branchRef`
  first, for `wrong-branch`);
- does not compare the branch ref with `parent`, because agent commits are
  orphaned by design;
- checks the tree before and after the commit-trees;
- takes the identity from the access (managed: the token owner), else the host
  config, else `gurt <gurt@localhost>`, never from the clone. The host's
  `commit.gpgSign` applies.

`fastForward` throws when `to` does not descend from HEAD. `resetSoft`
compares HEAD's tree, not the work tree, with `to`'s, so undelivered edits stay
unstaged.

`push --porcelain`: `[rejected]` (non-fast-forward, stale lease) → `rejected`,
while `[remote rejected]` (hook, protection) throws. The remote calls refuse a
`blocked` access with its reason, and `method` answers `blocked` for an
unregistered repo.

`fetchDefault`/`fetchBranch` fetch into a throwaway ref, with the clone's HEAD
and old `origin/<default>` as negotiation tips. An empty remote has no
default, so `fetchDefault` throws.

`localMerge` needs `local` access. It pushes `<sha>:refs/heads/<default>`
without force. On a refusal it fetches the default: if that contains the sha
the answer is `ok`, else `behind`. The bare origin is gurt's, and its receive
hooks run.

`mergeTree` merges HEAD with `onto`, publishes the result's objects, and
answers `unsupported` below `git version` 2.38. **Open for T10**: the port has
no way to make a commit object without moving refs. The local update needs one
(a merge commit `[tip, onto]`), and `commitTrees` cannot serve, because it
requires work tree = tree. T10 adds e.g. `commitTree`.

Reftable clones fail on ref writes. `createDpmGitPort({remote?})` takes the
RepoConfig/access lookup for tests (default: `workspace.json` +
`hostGitAccess`).

**T6 — forge port.**
- `src/main/dpmPorts/forge.ts` on top of `git/pullRequest.ts` (`runHost`,
  `forgeCliEnv`, `requireForgeAccess`);
- `owner/name` from `RepoConfig.url`;
- `PrFacts` mapping, including `statusCheckRollup` → checks/failed and
  `mergeStateStatus` → mergeable;
- typed `no-rights` / `refused` / `conflict` answers;
- backoff on rate limit.

Tests (`dpm-forge.test.mjs`) with a fake `gh` on PATH (recorded JSON
fixtures): argv (always `--repo`, never cwd-based), mappings and error
classes.

Deviations (T6): `createDpmForgePort({remote?, backoffMs?, sleep?})`. `remote`
is the `DpmRemote` lookup of T5, and tests inject it. By default it reads the
`RepoConfig` from `workspace.json` and the access from `requireForgeAccess`. A
`blocked` or `local` access, or a URL that is not exactly `<owner>/<name>` on
a host, throws before `gh` runs. The fixtures are in `scripts/fixtures/dpm-forge/`.

**Naming the repo.** Some calls have no `--repo`:
- `defaultBranch` is `gh repo view <owner/name>`;
- `updateBranch` and `merge` are `gh api --hostname <host> … repos/<owner>/<name>/…`;
- the required-check rollup is `gh api graphql` with `owner` and `name` as
  variables.

`GH_HOST` and `GH_REPO` are pinned to the URL's identity on every call, so an
inherited value cannot redirect one. `GH_DEBUG`, the repo-locating `GIT_*`
variables and the browser variables are dropped. `gh` runs in a new empty temp
dir, with `GIT_CEILING_DIRECTORIES` at that dir's parent so git finds no
repository, and the dir is removed afterwards. Values go as `--flag=value`, so a
title that starts with `-` stays a value. The PR body goes in a 0600 temp file
(`--body-file`), which avoids argv limits and keeps it off the process list.

**Credentials.** A managed access gets nothing of the host's `gh`: the
inherited `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN` and
`GITHUB_ENTERPRISE_TOKEN` are dropped, and `GH_CONFIG_DIR` is an empty
per-call dir, so no stored login can stand in for the token or outrank it.
The github provider (`providers.ts`) now also sets `GH_ENTERPRISE_TOKEN` for
an Enterprise Server host: `gh` reads `GH_TOKEN` only for github.com and
`*.ghe.com`. This also fixes the MCP tools' `gh`. An ambient access keeps the
host's `gh` as it is.

**No `runHost`.** All calls go through the port's own spawn runner, which keeps
only the end of stdout (10 MB for JSON, 256 KB for a log) and of stderr.
`runHost`'s failure text starts with `Command failed: gh <argv>`, so a PR title
or the GraphQL query would be classified as if `gh` had said it ("rate limit"
in a title is not a rate limit).

**Calls:**
- `findPr`: `gh pr list --head=<branch> --state all`. A fork's PR from a branch of
  the same name is dropped (`isCrossRepository`). An open PR is preferred, else
  the newest one.
- `openPr`: on "already exists", the open PR of that head is returned.
- `merge` is **not `gh pr merge`** (§6 named it). It is the REST call `PUT
  repos/<o>/<n>/pulls/<n>/merge` with `merge_method=squash` and `sha=<pushed>`,
  the same check as `--match-head-commit`. `gh pr merge` puts the PR in the
  forge's own merge queue when the branch requires one, a side effect §13
  leaves out that merges without DPM. The REST call only merges now. Its
  answer carries the merge commit.
  - On no merge: if a `pr view --json state,mergeCommit` shows the PR merged
    (an earlier try), the answer is `{sha}`.
  - Otherwise, no-rights messages (permissions, "resource not accessible",
    "not authorized", 403) give `no-rights`.
  - A refusal (409 head modified, 405 not mergeable or "through the merge
    queue", rules, 422) gives `refused`, and so does a 200 with `merged:
    false`. Anything else throws.
  - `--delete-branch` is a separate best-effort step after the merge, and it
    never changes the answer. A deletion refused by a ruleset still answers
    `{sha}`. It deletes only this repo's head branch (not a fork's), only
    while `git/ref/heads/<branch>` is still the merged sha, without retries.
- `updateBranch`:
  - GitHub answers 202 and writes the update later. So after a 202 the port
    reads `pr view --json headRefOid,mergeable` (waits 1, 2, 4, 8, 15, 30 s,
    `updateWaitMs`). It answers `ok` once the head has moved, and `conflict`
    when `mergeable` turns CONFLICTING. If the head has not moved after the
    waits, it throws, because the engine's `fetchBranch` would read the old
    head;
  - "merge conflict" gives `conflict`;
  - "no new commits" gives `ok`;
  - an `expected_head_sha` mismatch **throws** instead of answering `ok`.
    Otherwise the engine's `fetchBranch` would adopt someone else's push as
    its update and hide the `external`.

**PrFacts.**
- The rollup is deduplicated per (kind, app, workflow, name), because a rerun
  adds a check of the same name. A pending one wins, else the latest.
- CheckRun:
  - not `COMPLETED`, or no conclusion → pending;
  - SUCCESS, NEUTRAL or SKIPPED → pass;
  - every other conclusion (CANCELLED, TIMED_OUT, ACTION_REQUIRED, STALE, …)
    → fail.
- StatusContext: SUCCESS → pass, FAILURE/ERROR → fail, PENDING/EXPECTED →
  pending.
- **Pending wins over red**, so a failed run is rerun and its log read only
  once all counted checks have finished.
- `failed[].run` is the workflow run's id, or else parsed from the check's
  `…/actions/runs/<id>` URL.
- "Required when the forge reports them": `gh pr view --json` has no
  `isRequired`, and matching `gh pr checks --required` back by name would mix
  two apps' checks of the same name. So for an open PR with checks, the port
  reads the head commit's rollup with GraphQL: `isRequired(pullRequestNumber)`
  per context, the check run's app, and its workflow run. It reads 100 per
  page, up to 10 pages.
  - Those contexts replace the view's rollup. When any is required, only the
    required ones count; when none is, every check counts.
  - The rollup's commit must be the view's `headRefOid`. On a push in
    between, both are read once more, and then the port throws.
  - Only a schema without `isRequired` (an older Enterprise Server) falls back
    to the view's rollup with every check counting. Any other failure of the
    lookup throws, after the read retries.
  - A required check that has not reported yet is not visible. The forge's
    BLOCKED merge state (`blocked`) covers it.
- `mergeable`:
  - CONFLICTING or DIRTY → `conflict`; BEHIND → `behind`;
  - CLEAN, HAS_HOOKS or UNSTABLE → `clean` (`unknown` while `mergeable` is
    UNKNOWN);
  - BLOCKED or DRAFT → `blocked`; anything else → `unknown`.
- `reviewDecision` maps APPROVED/CHANGES_REQUESTED/REVIEW_REQUIRED, and
  empty → `none`.

**Errors and retry.** The output is classified as `rate-limit`, `auth` or
`transient`:
- `rate-limit`: rate limit, secondary limit, 429, "submitted too quickly";
- `auth`: 401, bad credentials, `gh auth login`;
- `transient`: 5xx, network, timeouts.

Rate-limit and auth failures are retried inside the port after 2 s, 10 s and
30 s. Writes are retried too, because a refused request had no effect. Then the
port throws `ForgeError {retry}`, and T9/T10 keep backing off. A transient
failure is retried only for reads. A write may have happened, so it throws
without `retry`, and the step's probe decides on recovery (§12). `ForgeError`
lets no transient failure past its retries: after them, a forge outage still
calls you (`forge-failed`). Every other failure throws `ForgeError` with the
output's last 800 chars as `tail`. A missing `gh` says so.

**Logs.** `failedLogs` dedupes the runs. Each part is `--- run <id> ---` plus
the log's end, cut at a line start, and is ≤ `CI_LOG_RUN_MAX_CHARS` (8 KB)
headers included. All parts together are ≤ `maxChars`, and a run with no room
left is not fetched.
- The log is streamed, and only its last 256 KB is kept.
- ANSI/OSC escapes, control characters, bidi and zero-width characters are
  stripped.
- A run whose log is not there (gh says "log not found", expired, still in
  progress, HTTP 404/410) gives a `(no log: …)` line, not an error. Any other
  failure throws `ForgeError`: an outage after the read retries, or a missing
  `gh`. A fix without its log would waste an attempt, while `forge-failed`
  reports the outage.
- Lengths are in JS chars, like T4's caps.

**T7 — sessions and RPM for DPM.**
- `origin: { dpm: string; line? }` on queued prompts. `TurnOrigin` and
  `SettledTurn.origin` gain `'dpm'`. `keptWhenTyping` keeps DPM messages. A
  dpm turn gets a checkpoint (`checkpointBefore` answers for it). A persisted
  prompt with that origin survives restart.
- Session manager:
  - `writers`, `quiet`, `onQuiet`;
  - the queue-level clone hold of §9 (claims beside `holdClones`; released on
    restart);
  - `draftExecutor` (a copy like Duplicate, plus RPM `onCopied` and DPM
    copy, a start prompt and an idempotency key);
  - `ChatSystem.dpm`.
- RPM:
  - a `'dpm'` turn with changes opens a run like a user turn;
  - the reviewer's task includes the DPM message (`userPrompts`);
  - `Rpm.setBaseOverride(executor, key, base)` is used by `startRun` when
    `t.key` matches, and is persisted in the RPM journal dir so a restart keeps
    it.
- `src/main/dpmPorts/sessions.ts`, `rpm.ts`.

Tests: `dpm-session-turns.test.mjs`, plus RPM tests for the override. The
existing RPM tests stay green.

Deviations (T7):

**The DPM message in the chat.** A `dpm` message is a `system` entry, not a
user message, and it is no rewind point. It carries `dpm` (the line), `turn`
and `checkpoint`: `ChatSystem` gained `dpm`, `turn` and `checkpoint`. Its
`text` is the message as the agent got it (tokenized), and the stored line
drops its own `text`, so no cleartext copy lands in the log (RPM keeps one,
see its TODO). Until T13 the chat shows such an entry as a plain service line
with the whole message. `ChatSystem.dpm` lines sent with `chatLine` keep their
`text`, like RPM's. When masking fails, the message is not sent and the entry
gets the line's summary instead of the message, so the clear text never
reaches the log. The checkpoint is taken like a user message's, under the
entry's id. A DPM turn cut by a plan limit is carried on under a new turn id.
The carry records the chat entry of its message (`carry.entry`), and the turn
that carries it on re-points that entry's `turn` to its own id (a `patch`
record, which gained `turn`). Its checkpoint and message are therefore found
under the id the turn settles with. User turns keep the old behaviour: their
continue has no checkpoint. When the user drops such a continue (Stop, or the
row's cancel), nothing else can carry the fix on. The fix then settles at once
as `cancelled` with its key (`abandonCarry`, which leaves `promptRunning`
alone), and DPM gets its answer. RPM carries are left as they were.

**A restart during a fix.** The turn in flight is persisted as `dpmInFlight
{key, entry?, delivered?}`. It is recorded when the queue takes the message,
in the same synchronous step as `dpmTaken` and before the masking awaits. Any
write of the task's record from then on (another session's included) can
therefore be told apart at restore. `entry` follows once the message has its
chat entry. Before the request goes out, the message entry and
its checkpoint patch are flushed to the chat log (`flushLogNow`, which rejects
when they did not land), and `delivered` is written to `sessions.json`. At
restore:
- an undelivered fix is forgotten: its key leaves `dpmTaken`, so `sent` answers
  `unknown` and DPM sends it again (§12). Its entry, if the log has it, opens
  no turn (`turn: ''`), and the session is not interrupted;
- a delivered one makes the session recovering, even when the restart fell
  between its round-trips: `sendTurn` clears `interrupted` before the nudge.

Resume (`resumeInterrupted`) makes it the carry and queues its restart prompt
as `continues`. That prompt repeats the fix's message, because the agent's
side may never have received it. The resumed turn settles as `dpm` with the
fix's key, re-points the message, and meets RPM's override. The tool calls
accepted before the restart are not carried, since DPM reads none. User and
RPM turns cut by a restart resume as before (`other`). `checkpointBefore` and `userPrompts` read user messages and DPM
messages that opened a turn. RPM's reviewer task therefore includes the fix
message, and DPM's `userPrompts` (the draft brief) includes earlier fix
messages too.

**Origins.** `TurnOrigin` carries a DPM line as `dpmLine`, beside RPM's
`line`. A carried (`limited`) turn keeps `origin: 'dpm'` and its key. Taken
keys are `Session.dpmTaken`, persisted beside `rpmTaken`. DPM's `sent` matches
the key only on `dpm` turns, while RPM's `sent` is unchanged. A DPM message is
`auto` like RPM's: Esc/Stop (`clearPending`) drops it, so `sent` answers
`unknown` and recovery resends it.

**quiet** (`SessionManager.quiet`) looks at every session with an exclusive
(`write`) claim on the clone, not only executors. A clone is not quiet while
one of them:
- is `starting`, busy, in a logical turn (nudge and settle included), draining
  or rewinding;
- has prompts queued;
- is `recovering` (interrupted by a restart and not resumed).

`Session.startInFlight` covers a start from `starting` until its start
prompt's turn is entered: `startSession` sets `started` before
`applyStartConfig`, and a hold taken in that gap would let the start prompt
past it. A `queued` draft does not count: it cannot start while DPM holds the
clone.
RPM's holds do not count either, since the engine adds `rpm.live`.

**onQuiet** fires once per transition. A clone is remembered when
`quiet`/`hold` find it not quiet, or when a session event shows one of its
writers stirring. The bus events that trigger the check are `session.changed`,
`state`, `turn`, `settled` and `deleted`. The callback runs in a microtask,
after the quiet state is checked again.

**writers** lists executors with a `write` mount, in any state, drafts
included.

**The hold** is `holdClone`/`releaseClone` on the manager (`dpmHolds`, by
clone key, memory only). `hold` also answers false when the clone is already
held. While held, the clone is blocked for every claim on it, including a
`read-locked` reader:
- `repoConflict` returns a pseudo-holder (`dpm:<ws>/<task>/<repo>`, title
  `delivery`), so no start, resume (attach), rewind or drain happens;
- it blocks every session that mounts the clone, in any mode: a `read`
  mount claims nothing, but still neither starts nor takes a prompt while
  the clone is held;
- the waits read «delivery holds <repo> for a moment»;
- "Run now" queues the session instead of failing;
- the queue handoff does not reap containers for a prompt that waits only on
  the hold.

**draftExecutor** is `draftFrom` (Duplicate's copy) plus the title, the start
prompt and `SessionInfo.dpmDraft {from, key}`, which copies do not carry. It
emits `session.copied` (RPM copies its config on that event, and T9's DPM
engine copies its own the same way) and persists before it returns. Only an
executor is copied. Idempotence is per scope, because step keys are unique
only within a unit: the key is looked up among the source's scope, or, with
the source gone, among drafts copied from it. The listeners write after the
record, so a retry that finds a draft still in `draft` emits `session.copied`
again while the source exists. This repairs a copy that a restart cut short.

**The RPM base override.** The port's `setBaseOverride` now returns a
`Promise`. It resolves once the override is durable in
`<rpm dir>/<executor>/base-overrides.json` (`{ [key]: base[] }`, at most 50,
oldest dropped), so T10 awaits it before `send`. `Rpm.setBaseOverride` refuses
an empty base or key. `startRun` takes the override per repo before the
checkpoint. The override is dropped when a turn with its key settles with any
outcome but `limited`: after a run opens, or when nothing opens (no changes,
RPM off, a run already live).

**A `dpm` turn inside a live RPM run** is not journaled (like `other`). It is
not your entry and must not reset §4's counters. The next boundary sees its
tree.

**RPM recovery of a DPM turn.** The engine writes `<rpm dir>/<executor>/dpm-turn.json`
(`{turnId}`, durable) once it has handled a settled `dpm` turn, after the run's
`start` and the override drop. On `recover`, if the session's `lastSettled` is
a `dpm` turn that this file does not name and no run starts from, it is
handled as if it had just settled. With no live run, that opens one from its
override; with a live run it is only marked. This closes the restart between
the settle and the run's `start` for DPM's fixes. User turns keep RPM's TODO
for the same gap.

**Adapters.** `createDpmSessionsPort(sessions, {bus})` maps the
`SessionFacts`, and `proposal` resolves through `proposalForRepo`.
`createDpmRpmPort(rpm)`: `enabled` = `config.enabled`, `live` = `owns`.

**T8 — journal on disk, config store, createDpm without an engine.**
- `src/dpm/main/disk.ts`, `journals.ts` (§12 Disk; torn line rules of
  `rpm/main/disk.ts`);
- the queue file;
- `config/setConfig` with the §3 refusals;
- `approve` (quiet + undelivered + tree from the git port) and `command`
  writing entries;
- `units` / `state` / `queue` from the fold;
- `RESERVED_NAMES`, and the store port (`dpmPorts/store.ts`).

Tests: `dpm-main.test.mjs` (disk, torn tails, API refusals).

Deviations (T8): `createDpm` lives in `main/dpm.ts`; `main/journals.ts` keeps
per scope the session configs and per repo the deliveries, read lazily from
disk on first use (`load` reads every scope with a session, plus the scopes
the workspace queue names), and per workspace the queue file. Every write goes
through `serial(key)` with `unitKey`, `configKey` or `queueKey`. T9's `decide`
uses the same `unitKey` chain, so your entries and the engine's never
interleave. `startDelivery` (the `start` entry of n+1) and `see` (what was
last read of the clone) are for the engine. A broken middle line ends the
delivery in memory only (`end stopped`, not written), as in RPM. `ws`, `task`
and `repo` from IPC are checked before they reach a path: one segment each,
`/` allowed in a scope name. `createDpm` also takes `warn`.

**The views' facts** (T4's open point): the clone's head and tree are the ones
DPM last read (`approve`, `adopt`, and in T9 the engine through `see`), else
tip's. Before the first read the views therefore show "nothing undelivered".
Everything else is asked now: `quiet` (the session manager's, plus `rpm.live`
of every writer), the configs and `rpmEnabled` of the source sessions and the
writers, `exists`, and `queueHead`, which is false while the repo's queue is
paused.

**Config** (§3). `setConfig` accepts known fields only (`requires` may be
partial and is merged), and only for an existing executor (a draft too). It
refuses `autoMerge` whenever the merged result requires no mark, which covers
turning a `requires` off under `autoMerge` as well. A stored file is read
field by field, and a bad field falls back to its default. A gone session's
config is found in the scope it was last read from. Lifetime: `start()`
subscribes `onCopied`, which copies a stored config, and `onDeleted`, which
drops the file unless an open delivery of the scope has a source from that
session. When a delivery ends, the gone sessions' configs it held are dropped
(`goneConfigs`; T8's `stop` does this, T9–T11 do it on their ends). There is
no sweep at `load`, so a restore that knows no sessions cannot delete configs.
T9's engine adds its own subscriptions beside these.

**approve.** Withdrawing needs an approval in the fold and nothing else. To
approve, the unit has to be quiet before and after the git read, the working
tree ≠ tip's tree, and the tree must not be approved already. The approval is
of the tree read at that moment. **Open for T13**: the API has no "the tree I
was shown" argument, so a change between the diff on screen and the click
(Files view, terminal) would be approved unseen. T13 should add one (e.g. the
tree in `DeliveryView`, passed back to `approve`), or the Approve control must
re-read before it calls.

**Commands** need the open delivery:
- `pause`: refused when already paused.
- `resume`: refused unless paused or called. Like any command, it lifts a call.
- `retry`: refused unless called.
- `adopt`: needs quiet, HEAD on `refs/heads/<branch>`, a commit, and HEAD ≠
  tip. It journals HEAD and `treeOf(HEAD)`, not the working tree.
- `stop`: writes `end stopped` at once (by dpm) when no step runs. With a step
  running, the engine interrupts it and ends the delivery (T9). Removing a
  stopped delivery from the queue is T11's exit rule.

**Queue.** The file is sanitized on read: broken repos are dropped, and bad or
repeated items are left out. `queueMove` refuses an item that is not queued
and a position outside `0..len-1`. `queuePause` is idempotent and creates the
repo's entry when needed. Both emit `onChange` for the queued units and for
every loaded unit of the workspace on that repo. `queue(ws).open` covers the
scopes DPM knows of: loaded ones, those with a session, and those the queue
names. A scope whose sessions are all gone and which is not queued is not
listed until it is read. **Open for T12**: rename, delete and archive of a
scope need a `Dpm` hook onto `Journals.forgetScope`. A renamed scope's
journals also still name the old `task` in `start`. A single-session archive does not take the session's DPM config
along.

**T9 — engine: sources → commit → push → PR, recovery.**
- `src/dpm/main/engine.ts`:
  - subscriptions (settled turns, `rpm.onChange`, `onQuiet`, deletes, copies);
  - sources (§4.1, §4.3);
  - a serial `decide` per unit (`keyedChain`);
  - the steps commit / push / open-pr with holds;
  - `fail` / `call`;
  - notifications `needs-approval` / `pr-opened` / `called`;
  - chat lines;
  - recovery probes for these steps.

Tests (`dpm-engine.test.mjs`) with fake ports, a fake clock and scenario
scripts, including crash between `step` and its result for each step.

Deviations (T9): the engine is `Engine` in `main/engine.ts`. `next`'s facts
are built by `main/facts.ts`, shared with the views. Per unit, every decision
and write goes through `Journals.serial(unitKey)`, the keyed chain T8 built,
which your entries take too. DPM may not import `src/main/keyedChain.ts`
(pm-boundaries), and the semantics are the same. The copy and delete
subscriptions moved from `dpm.ts` into the engine. A delete is also a boundary
for the scope's open units. Your entries are boundaries, and `dpm.ts` awaits
them: approve, every command, and `setConfig` for the units it touches.

**A new port call.** `GitPort.firstParents(ws, task, repo, sha, count)`
(read-only, `rev-list --first-parent`, each message read raw with `cat-file`).
The commit probe needs the commits of a step whose result was lost.

**New entry fields** (§10). `step.head` and `step.config` on a commit step:
the clone's HEAD when it is journaled, and the effective config decided with
the chain. `committed` carries that config, and so does a commit the probe
finds after a restart, whatever the sessions' configs are by then.
`call.remote`: for `external`, the remote branch's sha DPM saw.

**The commit probe** takes the branch for DPM's commits only when all of these
hold:
- HEAD has moved since the step (`step.head`). A commit that was there before
  the step, such as an executor's own commit of the same tree on tip, is never
  taken for DPM's, whatever its message (§5.1);
- each commit's tree and message are the chain's, in order;
- tip is the oldest commit's first parent, and `onto` a merge commit's second
  parent.

The `step` entry has no `onto`. So whether the step was a merge commit is
worked out again from the fold (`onto`, and s₁.baseTree ≠ tip's tree), as
coverage decided it. The probe journals `committed` with the chain's config
recomputed now.

**Probes.** Recover probes only steps of an earlier process. The engine listens
before the sweep, so a live event can start a step during recovery. Steps this
engine journaled are remembered and never probed: their effects are still
running. When the effect is there, the probe journals the result entry
(comment «found … after a restart»). When it is not, or the probe throws, it
journals `fail interrupted`. The next decision then repeats the step only if
it still holds (quiet, approval, …). A running T10/T11 step is left as it is,
with a log line. A `command stop` anywhere in the open delivery's journal
means the delivery is over, even without its `end`. This covers a crash after
the stop's `fail interrupted`, and a source replayed behind the stop. Recover,
every decision and every new source first carry it out (`end stopped`), and
nothing more is done for that delivery.

**Sources.**
- A turn's tree is read as soon as its settle arrives (`git.tree`), outside
  the unit's queue, so it never waits behind a step's git or network work. A
  writer that edits the clone in the moment between the settle and that read
  can still land in the source. `SettledTurn` carries no tree, so only the
  session manager could close that gap. A turn replayed by recover is read
  then.
- These are not sources:
  - a turn that left the repo at its checkpoint's tree;
  - a turn with no checkpoint of the repo (warned);
  - a mark whose base tree is its tree.
- A turn or mark is read only when it could be recorded: a delivery is open or
  waiting to open, or some writer of the clone delivers (that writer's
  delivery may be opening in the queue at this moment, and once it is open,
  every writer's sources are recorded). Whether it is recorded is decided in
  the queue. A clone with no delivering writer costs no reads.
- A source is recorded once per unit, by id, across all its deliveries.
- A mark source reads the clone when it is recorded (T5's open point: that
  writes the working tree's objects). If the clone is at another tree then, a
  warning says the mark's tree may be missing from the store.
- `rpm.onChange` is a boundary only when it brings a mark, or the run is no
  longer live (quiet).
- `recover` replays, per executor, `lastSettled` (by the turn-source rules)
  and the last mark. Both go through the same path, so either may open a
  delivery.

**Opening a delivery.**
- `delivered` is computed from `git.fetchDefault`. It is the only port that
  gives the origin default's sha, and `mergeBase` takes shas. A fresh ref is
  an ancestor too. The fetch publishes `refs/remotes/origin/<default>` into the
  clone, a host write, so it runs under the clone hold (§9). Reading the
  clone's own stale ref instead would take an agent-writable ref as the base
  (§8). While the clone is not quiet, the delivery waits to open with its
  sources, and the next boundary (`onQuiet`, a delete, …) opens it.
- An empty remote («no HEAD symref») counts as "no such ref", so `delivered`
  is s₁.base.
- Any other fetch failure opens nothing, because s₁.base may be an agent's
  commit (§5.1). The delivery waits to open: every source that comes meanwhile
  (from any writer) is kept, in order. They are all journaled when it opens,
  from the first of them, either by the next source or by a retry after
  1 min, doubling up to 30 min. They are kept on disk too, in
  `<scope>/dpm/units/<repo>/waiting.json` (durable, each source checked
  field by field on read), because there is no `start` entry to journal them
  into yet. The file is removed only once every source is journaled. Recover
  restores them before it replays the last turn and mark per executor, and
  the sweep tries to open the delivery. A crash between the `start` entry and
  its sources is repaired: the sources missing from the journal are appended
  from the file.
- Unrelated history (no merge-base) gives s₁.base, with a warning.
- After a `merged` delivery, n+1 starts from its `reset` commit (T11 writes
  it). After any other end, it starts from the merge-base, like delivery 1. A
  source that begins at the stopped delivery's tree is then `uncovered`
  (Adopt).
- While the method is `blocked`, sources are not recorded either, so the
  first source after it may be `uncovered` too.

**commit.** `wrong-branch` is decided from the clone read at the decision,
before any `step` entry. A refused hold gives `fail not-quiet`. A throw from
`commitTrees` gives `fail git` + `call git-failed`. A merge commit names the
chain's last source.

**push.** It takes no hold: it writes nothing into the clone. A rejection
gives `fail git` + `call external`, since `FailReason` has nothing closer. The
call records the remote's sha, read right after the rejection, as `remote`
(also in the detail). The lease is always a sha already in the journal, never
one read just before the push:
- after `retry` (the last command): the `remote` of the `external` call before
  it, or the forge head that raised it (T10's polls). That is what you were
  shown and chose to push over. A push that landed after it is refused, and
  you are called again with the new sha. The last pushed sha would always be
  refused here, because the remote has moved;
- otherwise (`adopt`): the last pushed sha;
- with nothing pushed yet: no lease. It is a plain push, which a remote branch
  that is not an ancestor refuses (`external`, with its sha recorded for a
  retry).

**open-pr.** It calls `openPr` directly; the port reuses an open PR of the
head. `findPr` is only the probe, and a closed PR of the head is not reused.
A `ForgeError` with `retry` gives `fail forge`, with the wait in its detail.
It calls nobody and makes no decision until the timer fires (60 s, doubled,
capped at 30 min, reset by a forge step that worked). The backoff is set, and
reset, only together with the step's own result entry, while that step is
still the running one. A stale answer, such as a stopped delivery's, never
holds up the unit's next delivery. Any other failure gives
`fail forge` + `call forge-failed`.

**Approval.** The engine journals `unapprove` (by dpm, with a comment) at any
boundary whose clone read finds another tree than the approval's (T3). It reads
the clone at every boundary, including while the delivery is paused, called or
running a step, so an approval never survives a tree DPM saw. A change made
and undone between two boundaries (the Files view raises no event) is not seen.

**Notifications and chat lines.**
- `needs-approval` fires once per (delivery, tree), every tree notified being
  remembered, so an earlier tree coming back is not notified again. This is
  kept in memory, so a restart may notify once more.
- `pr-opened`.
- `called` carries the chat line's summary. A `blocked` method notifies
  `called` once per reason (in memory, T2).
- Notifications point at the last source's session while it exists.
- Lines: `committed` goes to every session of the chain, `pr-opened` to the
  first chain's sessions, `called` to the last source's session.

**Adopt is refused while a step runs** (T8's refusals gain this one). A push
of the old tip, its `pushed` result (which clears `force`) and its probe after
a restart are all about the tip the step started from. Adopt waits until the
step is done.

**Stop with a step running** journals `fail interrupted` («stopped by you»),
then `end stopped`, in the same write as the command. Cancelled steps are
remembered per unit: a step key is unique only within its unit. The running
effect is not killed. It finishes and its result is dropped. A ref move or a push it
made stays; the delivery is over.

**Not yet.** These decisions are logged as one `warn` line per unit and
decision, and nothing is journaled:
- `rerun`, `fix`, `update`, `end closed` (T10);
- `merge`, `reset`, `end merged` (T11).

`dpm-main.test.mjs` follows: approve and adopt are now followed by the
engine's step, and stop with a step running ends the delivery.

**T10 — engine: watch and fixes.**
- the poller (§5.3 cadence, backoff, app-running only);
- rerun / fix(ci) / fix(conflict) with `setBaseOverride` and `onto`;
- `answer` entries for settled `'dpm'` turns;
- update (forge, and local `mergeTree`);
- the draft fallback and `session-gone`;
- attempts, fix-no-change, ci-timeout, external, changes-requested,
  closed/merged outside;
- probes for these steps.

Tests: engine scenarios.

Deviations (T10):

**The poller.**
- Each unit has one timer, armed after every decision and at `start`. It runs
  only while the engine runs, for an open `pr` delivery with a PR, and not
  while it is paused.
- It polls after 60 s while there are no facts since the last push, update or
  rerun, while checks are pending, while `mergeable` is `unknown`, while a step
  runs, or while the delivery is in its repo's queue order. Otherwise it polls
  after 10 min.
- Every poll is a boundary, even when nothing changed, because ci-timeout
  needs time to pass. Polls go on while you are called.
- At most one poll per unit is in flight. No timer is armed until it is back,
  and its end arms the next one. A `poll` entry journaled after it started
  also makes its answer stale, so an older answer never replaces newer facts
  (review F12).
- A poll in flight records nothing when, by the time it answers, its delivery
  was paused, ended or stopped, or the engine was stopped (`stop` counts a
  generation). That holds for a result and for a failure's call alike
  (review F4).
- `view` runs outside the unit's queue. If a push, update, rerun or step lands
  while it is in flight, the result is dropped, because it may be the old
  head's.
- Failures in a row stretch the interval: 60 s, doubled, capped at 30 min. An
  auth or rate-limit failure calls nobody. Any other failure calls you
  `forge-failed` once. There is no `fail` entry, because a poll is not a step.

**rerun.** The runs come from `failed[].run`, each rerun once. With no run id
known, `rerun` is journaled with `runs: []` and the head counts as rerun. It
has no probe: `fail interrupted`, then it is repeated.

A rerun that fails part-way journals its progress in the `fail` entry. This is
the new field `fail.rerun {head, runs}` (§10). A later try of that head skips
those runs, and its `rerun` entry lists them all (review F5). A crash mid-step
leaves no such record, and the repeat reruns every run.

**fix.**
- Who gets it is decided before the step. With nobody, you are called
  (`session-gone`) and no step is journaled.
- The last source's session gets the message only while it is `started`, the
  only state T7's `send` accepts (review F9):
  - while it is `queued` or `starting`, the fix waits without a step, and the
    quiet boundary after its start decides again;
  - in `draft` (a failed start), it is treated like a gone session: a draft.
- A draft is copied from:
  - the latest source's session that still writes the repo;
  - else a started writer;
  - else any writer.

  The brief's prompts are `userPrompts` of the delivery's source sessions and
  of the copied one, without repeats.
- A conflict fix first runs `fetchDefault`, under the hold and only while
  quiet (otherwise the quiet boundary decides again). The step entry then
  carries `onto` and `branch` (new fields, §10), so the message, the `fix`
  entry and RPM's override name the same commit after a restart.
  `git.fetchDefault` also answers `branch`, the default branch's name: the
  message names it, and so does the local update's merge commit.
- A failed fetch calls `git-failed`, with no step.
- The `fix` entry is written after the send, so a fix is open only once its
  message is queued. The message's chat line (`fixSent`) carries the step's
  seq.
- A send or draft that throws is journaled as `fail interrupted`. For example,
  T7's `send` refuses a session that is not `started`. Nobody is called: the
  unit backs off (60 s, doubled, capped at 30 min) and decides again, which may
  then go to a draft.
- A drafted fix:
  - gets no base override (the draft's turn carries no key) and no send;
  - calls `session-gone`, whose notification points at the draft;
  - is answered by the draft's first settled turn, whatever its origin. Until
    you start the draft, the delivery stays `busy`.

**The answer.**
- A settled `dpm` turn with the open fix's key, on the fix's session, answers
  it. The answer is journaled before that turn's source.
- A turn that settled before the `fix` entry was written (a fast turn, or the
  probe) answers it as soon as the entry is written.
- At any boundary, an open fix that no turn can answer any more is answered
  `cancelled` (with a comment), which calls you `fix-no-change`. That is the
  case when:
  - its session is gone (for a draft: the draft was deleted);
  - `sent` answers `unknown` (Esc dropped the queued message, T7).
- On recover:
  - a `lastSettled` turn that answers the fix is journaled;
  - a message the restart made the session manager forget (`sent` unknown) is
    built again (a CI fix's log is read again) and sent under its key.

**The conflict fix's mark source** (review F11). A drafted fix's start turn
matches no base override, so its mark is based on the checkpoint. A mark of
the session a conflict fix went to gets `base = onto` while all of these hold:
no source of that session followed the fix, and the mark's head descends from
`onto`. So the commit is the merge `[tip, onto]`. RPM reviewed tip → tree,
which is the merge commit's first-parent diff, and not the full PR diff that
§15.4 names.

**The conflict fix's turn source.** A turn that answers a conflict fix, and
whose HEAD descends from `onto` (the agent merged it), gets `base = onto`.
A restart between the `answer` and that turn's `source` replays the turn after
its answer. So the fix is found answered or not: by its key for a `dpm` turn;
for a draft, while no source of the draft followed the fix (review F6).
This is what RPM's override does for a mark. So coverage starts the chain at
`onto`, and §5.1 makes the merge commit `[tip, onto]`. A turn that did not
merge `onto` keeps its checkpoint base. It becomes a plain commit, and the next
poll decides again.
Recovery replays settled turns before it probes the steps. So a `dpm` turn
that took a conflict fix's message before the `fix` entry was written finds no
fix yet. It then takes `onto` from the running fix step whose key it carries
(review F13). A draft needs no such case: it runs no turn before its `fix`
entry, because only you start it, and only while the app runs.

**update** (pr).
- It runs `view` first. A head off the pushed sha is taken for an earlier
  try's update only after a half-done update (below): then `updateBranch` is
  not called again. Otherwise it is `external`, with that head as `remote`
  (review F3: a push that lands between the poll and the step).
- Then, under the hold:
  - `fetchBranch`;
  - **the update check** (`notAnUpdate`, review F3), which takes the new head
    for DPM's update only when all of these hold. Otherwise it is `external`,
    with the head as `remote`:
    - it has two parents, the first the pushed sha;
    - the second parent is on the default branch (`fetchDefault`, then
      `mergeBase`);
    - its tree is `mergeTree(second parent, ours = pushed sha)`.

    `git.mergeTree` gained the optional `ours` for this. A git older than 2.38
    skips the tree comparison, with a warning.
  - `fastForward`.
- A missing remote branch calls `external`. A head that did not move calls
  `forge-failed`. A throw calls `git-failed`.
- **The half-done update** (`halfUpdate`): the last update step since the last
  push, commit or update failed for another reason than a conflict. Its forge
  part may be done. The `external` that the moved head brings resumes the
  update instead (the clone part only), while either holds:
  - the clone is still at tip;
  - the clone's HEAD already is the PR's head, because you brought the update
    in from inside the session (review F2).

**The working tree is written by the host now** (review F1; this closes T5's
WORK_TREE_UNSAFE, and the constant is gone). When the work tree is still the
old commit's tree, `fastForward` writes it:
- `diff-tree -r --no-renames` old → new gives the changed paths;
- `checkout-index --prefix=<scratch>/` writes the new files into the scratch
  dir, with filters from the host's config only;
- `publish` installs them, anchored like the refs. Its child `chdir`s into
  each directory and checks `realpath('.')`. Deletes are an `unlink` of a
  relative name, and dirs left empty go by `rmdir`. Each write is a temp file
  (`O_EXCL|O_NOFOLLOW`, or a symlink), then a `rename` onto its relative name.
  The executable bit is kept;
- the snapshot is taken again. Only if it is the new tree do the index and the
  ref follow. Otherwise the answer is `tree-moved`, and the ref stays.

Refused: any path component that git would take for its own dir (`.git` in
any case, trailing dots or spaces, ignorable code points; `safeWorkPath`), and
submodules. Ignored and untracked files stay.

**A path the update starts tracking is never written over** (review F8). The
session may have an untracked or ignored file there, such as a private `.env`
when the default branch force-adds a template. So:
- every such path is checked to be absent before anything is written;
- it is installed with `link` (a symlink with `symlink`), which fails on
  anything there instead of replacing it;
- a dir that becomes a file passes only when it holds nothing but the tracked
  files the deletes remove, and dirs of only such files (symlinks not
  followed). An ignored or untracked file anywhere in it is refused before the
  deletes run (review F14). So is an empty dir of the session's: the removal
  takes only the parents of the deleted files, so it would keep that dir
  (review F15). Otherwise the tracked files would be gone while
  HEAD and the index stay, and Retry would find a dirty clone;
- a tracked file to replace or delete that has become a directory is refused
  in the same check, not halfway through.

The step then throws «… exists but is not tracked: the update would overwrite
it» (`git-failed`), and the clone is left as it was. The checks before and
after the write take the working tree from the target commit's index too, so
a tracked path that matches `.gitignore` counts. A directory swapped for a symlink
out of the clone while the step runs fails the step: nothing is written there.
The read side (`add -A` by path, T5) is unchanged.

**update** (local, §7).
- Under one hold: `fetchDefault`, `mergeTree`, then the new port call
  **`git.commitTree(ws, task, repo, {tree, parents, message})`**, then
  `fastForward`. `commitTree` publishes the commit object only and moves no
  ref, which closes T5's open point.
- The merge commit is `[tip, origin default]`, «Merge branch '<default>' into
  <branch>».
- `conflict` and `unsupported` journal `fail conflict`, and `next` answers
  fix(conflict).
- `updated` clears `seen.local.behind`. Filling `behind` stays T11's work
  (`localMerge`'s answer). The test sets it through `Journals.see`.
- `behind` lives in memory only, so the local update probe that finds no
  update sets it again after its `fail interrupted`. The next decision then
  repeats the update instead of merging (review F7).

**Host writes only while quiet.** update, reset and fix(conflict) start no step
while the clone is not quiet. The quiet boundary decides again, so a refused
hold cannot loop.

**reset and end** are here, because "merged outside DPM" needs them.
- The commit is `merged` (T11), else the forge's `mergeCommit`, else tip
  (local).
- Under the hold: `fetchDefault`, then `resetSoft` (pr). A different tree is
  `fail git` + `call external`. No merge commit calls `git-failed`.
- `end merged` and `end closed` send their chat line to the sources'
  sessions, notify `merged`/`closed`, sweep the configs, and stop the polls.
- A merged branch that is still on the remote makes delivery n+1's first push
  a non-fast-forward (`external`). T11 deletes its own branches; a PR merged on
  the forge without deleting the branch keeps it.

**Calls from `next` carry a detail**:
- `fix-limit`: the count;
- `fix-no-change`: the outcome;
- `ci-timeout`: the minutes;
- `changes-requested`;
- `external`: the PR's head as `remote`, which `retry` leases on (§5.2).

**Probes.**
- rerun: `fail interrupted`, repeated.
- fix: when `sent(key)` on the recipient of now is not `unknown`, the `fix`
  entry is journaled («found queued after a restart»). Otherwise the effect is
  repeated under the same key (`send` and `draftExecutor` are idempotent by
  it), with no `fail` entry.
- update: found only when the clone's HEAD left the base (pushed sha; local:
  tip), has the clone's tree, is the PR's head (pr), and passes the update
  check (`notAnUpdate`, with the base as first parent). The check runs under
  the hold, since it fetches the default branch. Otherwise `fail interrupted`
  (review F10: a collaborator's push the clone was moved to while gurt was
  down is not taken). The next try resumes, with the same check.
- reset: found when the clone's HEAD is the merge commit.

"Not yet" is now only `merge` (T11).

**Tests.** `dpm-engine.test.mjs` gained the T10 scenarios. The local update
builds `Engine` and `Journals` directly (exported to the test bundle only),
since only T11's merge fills `Facts.local`. `dpm-git.test.mjs` covers
`commitTree` and `fetchDefault`'s `branch`.

**T11 — engine: merge queue.**
- the queue (§6: entry/exit, order, pause, head-only);
- merge (forge + local);
- reset;
- `end(merged)` and opening the next delivery's `delivered`;
- `ready` notification without autoMerge;
- local merged-by-you detection;
- probes.

Tests: two scopes on one repo, merged in order with an update of the second;
head blocked → skipped; pause; reorder; restart mid-merge.

Deviations (T11):

**In or out of the queue.** Every decision settles the delivery's place
(`keepQueue`) before rule 1, so a pause or a call takes it out too.
- It enters when `next`, asked as if it headed the queue, answers `merge` or
  `update`. That is §6's "ready": nothing undelivered, checks green, `clean` or
  `behind`, effective `autoMerge`, and not `unmarked`. It goes to the tail.
- Once in, it stays while its own step runs, while it waits for checks or
  mergeability after its update (pending, `unknown`, nothing read yet), and
  until its reset after the merge.
- It leaves when it is paused, called (any reason, `no-merge-rights` and
  `forge-failed` included), has an open fix, is red, conflicts, is `blocked`,
  has changes requested, or has new content. Every end removes it, your
  `stop` included (T8's open point). Coming back puts it at the tail; you can
  move it.
- Items with no open delivery behind them (`<task>#<n>` not the unit's open
  delivery, a stop being carried out, a bad scope name) are dropped whenever a
  queued delivery of that repo is decided. This covers a crash between an
  `end` and its queue write.
- A new head is a boundary for its unit (not awaited, since it runs in that
  unit's own queue). `queueMove`, and `queuePause` when resuming, are a
  boundary for the head (`Engine.queueChanged`). So a queue entry that is not
  ready leaves as soon as it heads the queue.
- **One at a time per repo** (review F1). The head works only while no other
  item of the repo is doing queue work: an `update`, `merge` or `reset` step
  running, or merged and not reset yet. A move or a resume can make a new
  head while the old one's merge is in flight. That head waits (`wait queue`,
  in the views too: `headsQueue` in `facts.ts`). It is woken by a boundary
  once that work is done (ended, stopped, or the step finished).
  The journal alone does not cover work in flight, so a head's update or
  merge also holds an in-memory reservation of the repo's queue work
  (`repoWork`). It is taken synchronously when the update or merge starts,
  together with the head check, so it covers the merge's asynchronous
  preflight (the fetch of the default branch and the merge-base check). It is
  held until the step's effect settles, not until its result is recorded. A
  delivery paused or stopped during its merge leaves the queue, but its forge
  request still runs and may still merge: the next head waits for the request,
  not for the item. A reset's effect, and an update resumed outside the queue,
  hold it too while they run. After the preflight the head is checked again:
  if a move or a pause handed the turn on meanwhile, nothing starts. Holds are
  not persisted (§12), and neither is this reservation: a restart has no
  effect in flight (a journaled step is probed).

**merge (pr).** Before the step, DPM fetches the default branch under the hold
(so only while quiet) and checks that the pushed head contains it. If not, the
head is updated first, whatever `mergeable` says. A forge that does not
require up-to-date branches reports such a head `clean`, not `behind`. A
squash of it would bring in content the reset cannot match (`tree-differs` →
`external`). Also, the next head's last poll still reads `clean` after the
previous head merged. The merge itself takes no hold, since it writes nothing
into the clone. `merge` answers:
- `{sha}` → `merged`;
- `no-rights` → `fail forge` + `call no-merge-rights`;
- `refused` → `fail refused` (new `FailReason`), then a poll at once and a new
  decision. For the `pr` method the fold drops `facts` on `fail refused` (§10),
  so the next decision waits for that poll. Refusals in a row back off (60 s
  doubled, capped at 30 min, on the counter forge failures use; a merge that
  works resets it), so a forge that keeps refusing what it calls mergeable
  cannot spin. Nobody is called.

**merge (local, §7).** `localMerge(tip)`, with no hold (it writes only the
bare origin). `behind` sets `seen.local.behind` (T10's open point) and
journals `fail refused`, so the next decision updates, then merges again.
`merged.sha` is tip.

**Merged by you (local).** At every decision past rule 1, a `local` delivery
with content reads `defaultContains(tip)` into `seen.local.merged` (T2's open
point; a failed read keeps the last value). A `local` delivery with content
that is not paused or called gets a 60 s timer, which is a boundary. That is
how Merge into main is seen. **Open for T12**: Merge into main could be a
boundary instead.

**ready** (without `autoMerge`, and for an `unmarked` delivery) is notified
once per (delivery, tip commit), in memory: «app · PR #12 ready», local «app ·
ready: merge it with Merge into main». A new commit is a new head to merge, so
it is notified again.

**Probe.** merge: pr — `view` shows `merged` with a merge commit → `merged`
(«found merged on the forge after a restart»). local — the default contains
tip → `merged`. Otherwise `fail interrupted`, and the next decision merges
again, on the pushed sha only. reset and the next delivery's `delivered` are
T9/T10's code, unchanged.

**Tests.** The fake world in `dpm-engine.test.mjs` has a clone, remote branch
and PR per scope (`addScope`; a task without its own shares t's), plus
`forge.merge` (a squash, then the branch deleted), `localMerge` and
`defaultContains`. Changed T10 tests:
- the "not yet" test is gone;
- the local update tests are driven by the merge's `behind`;
- the update test lost its not-head part: its `other#1` named no delivery and
  is now dropped as stale. The two-scope tests cover "not the head".

`dpm-main.test.mjs` pauses the queue before its moves, and checks that
resuming drops the deliveries that are not ready. **Open for T12**: a renamed
scope's items name the old task, so they are dropped as stale and lose their
place.

**T12 — wiring.**
- `kernel.ts`: `createDpm` with the `dpmPorts` adapters, `load` → `recover`
  → `start` after RPM's, `onChange` → bus `dpm`;
- IPC + preload + `packages/remote-protocol` methods mirroring `Dpm`
  (comments opaque like RPM's);
- notifications kinds;
- archive refusal via `stepRunning`;
- the scope delete/archive → `end` hooks;
- `ipc-opaque-args` test update.

Tests: the existing IPC/notification tests, extended.

Deviations (T12):

**No mask port** (T2). The kernel passes none. What DPM sends an agent (a fix,
a draft's brief) goes out as a prompt, and `turns.ts` PII-masks every prompt
per session. PR texts go to the forge, not to an agent.

**Boot.** `dpm.load` runs right after `rpm.load`. `dpm.recover` and
`dpm.start` run right after `rpm.start`, at «recovering deliveries», before
the queue resumes. Recovery is awaited, so a probe of a forge step a restart
cut can delay `ready` by the port's retries.

**Notification kinds** map onto the app's types, as RPM's do. There is no new
type: the push relay checks the type (`NOTIFICATION_TYPES` in
`remote-protocol/frames.ts`), and the settings matrix lists the types.
- `needs-approval`, `called` and `ready` wait for you: `awaiting`;
- `pr-opened`, `merged` and `closed` are news: `proposal`.

`Notifications.dpm` builds the record. Its `open` is `{tab: 'delivery', ws,
task, repo}`; `NotificationOpen` became a union. Like RPM's records, a live
review never quiets it, and a closed permission request does not mark it read.
Until T14 the renderer opens the session.

**Who a notification goes to.** DPM names the last source's session. When
that session is gone (for example `session-gone`, when nobody is left to draft
from), `createDpmNotifyPort` sends it to another session of the scope: a
writer of the repo first, else any session but a reviewer. A scope with no
session left gets no notification, only a `dpm.notify.dropped` log line. A
record, the inbox item and the push relay's `s` all name a session, so a
notification without one is a protocol change.

**Open (review F5 of T12, deferred).** A delivery call with no session left
in its scope never reaches you. For example: the sole executor is deleted
after it opened a PR, then CI stays red after the rerun. DPM journals `call
session-gone`, because there is nobody to draft from, and the adapter drops
the notification. Only the Delivery views show the call.

The fix needs scope-level notifications:
- `NotificationRecord` with an optional `sessionId` and a `{ws, task, repo}`
  target;
- the panel and the renderer opening the scope's Delivery view;
- `RemoteInboxItem` without a session;
- the push frame's `s` made optional, or a scope form of it, in Gurt and in
  the relay (`gurt-relay`), with a protocol version check.

Until then, T14's sidebar badge is the only signal. The drop site is
`TODO(dpm)` in `src/main/dpmPorts/notify.ts`.

**IPC.** `dpmConfig`, `dpmSetConfig`, `dpmUnits`, `dpmState`, `dpmApprove`,
`dpmCommand`, `dpmQueue`, `dpmQueueMove`, `dpmQueuePause`. Each waits on
`ready`. The lifecycle and `stepRunning` are the kernel's. `dpmApprove` and
`dpmCommand` are opaque, because of the comment. `Dpm.onChange` → bus `dpm` →
broadcast `dpm` → preload `onDpm`.

**Remote access.**
- The operator's admin surface (like RPM): `dpmConfig`, `dpmUnits`, `dpmState`
  and `dpmQueue` are `read`. They are bound to the operator's workspace, and
  `dpmConfig` answers only for a session in it. Everything else is `none`.
  `adminTools.generated.ts` is regenerated.
- `packages/remote-protocol` (the paired app) gains the deliveries:
  `delivery.config`, `.setConfig`, `.units`, `.get`, `.approve`, `.command`,
  `.queue`, `.queueMove`, `.queuePause`, and the event `delivery-changed`
  (`requirements-remote-protocol.md` §7.2, §7.4).
  - The shapes are the app's own: `workspace` and `scope`, no journal, no
    host path.
  - Approving needs `confirm`, because it is the mark that lets changes be
    merged.
  - `src/shared/remoteApi.ts` checks the shared vocabularies against DPM's at
    compile time: method, command, end reason and config.
  - `src/shared/remoteDelivery.ts` maps DPM's views onto the shapes.
  - Gurt has no dispatcher for the remote API yet (phase 1 included), so
    nothing serves these methods until one exists.

**The scope's lifecycle.** `Dpm` gained four methods:
- `endScope(ws, task, why)`.
  - It first holds the scope still (`quiesce`): no decision of the scope
    starts anything from then on, and the work already queued in every unit's
    chain is waited for. That includes a merge's preflight, and a first
    delivery opening, which has no journal yet. Such units are found by their
    chain keys (`Journals.queuedUnits`).
  - `archived` then refuses while a step runs or a queue step's effect is in
    flight (review F2), and ends nothing; the scope goes on.
  - Otherwise every open delivery ends with `why`, one unit at a time, inside
    the unit's chain:
    - a running step is cut as by stop: `fail interrupted` («the scope was
      deleted/archived»); its effect finishes and its result is dropped;
    - a delivery that a journaled stop already ended gets `end stopped`;
    - a delivery waiting to open is dropped, along with its `waiting.json`;
    - the units leave their queues, and their timers stop.
  - Until `forget`, nothing of the scope starts, and a delivery that would
    open is dropped: nothing is written into a scope directory that is going
    away. There is no config sweep: the configs go with the directory.
- `forget(ws, task?)` drops what the engine and `Journals` keep of the scope
  (the whole workspace, with its queue, when `task` is omitted). It then reads
  the scope from disk again and re-arms the polls and waiting deliveries found
  there. It must not run while a step of the scope runs.
- `renameRefusal(ws, task)`: the quick check, before anything stops.
- `freezeScope(ws, task)`: rename's real check, after the scope is held still
  (review F7). A delivery that would open while the scope is frozen waits with
  its sources, as if not quiet, so the check sees it and refuses the rename.
  Once the scope is let go, the next boundary opens it.

**Cuts are per delivery record** (review F3). Cancelled and launched steps, and
the check that a result still belongs to the running step (`record`), use the
`DeliveryRec` object, not `<unit>:<step key>`. A scope deleted and made again
under the same name, or read again after `forget`, starts with new records:
an old cut no longer strands the new `app:1:1`, and an old effect's late result
no longer lands in the new delivery. The same goes for a poll in flight
(review F8). Its answer, or its failure, counts only for the delivery record it
was asked for, and the poll counters reset only for that record. The
in-flight flag goes with the scope's timers, so a recreated delivery 1 polls
without waiting for the old request.

**Delete.** `endScope(scope-deleted)` runs first, inside the scope's block. A
failure is logged, and the delete goes on. `forget` runs after the directory
is removed. Deleting a workspace ends each of its scopes, then forgets the
workspace.

**Archive.**
- It refuses while `dpm.stepRunning`, for both the scope and a single session
  (§12).
- A scope archive calls `endScope(archived)` just before the pack. That call
  decides the refusal again with the scope held still, so a step that started
  after the first check refuses the archive instead of being cut. Otherwise
  the archive holds ended deliveries.
- If the archive fails after that, the scope stays with its deliveries ended.
- `forget` runs only once the deliveries have ended (review F6). A failure
  before that leaves DPM's timers and memory of the live scope alone.
- **`archiveFormat` did not pack `dpm/`**: its allowlist has only gurt's own
  files. `dpm/` is added (§12). RPM's `rpm/` is not packed either. That is
  RPM's to fix and is unchanged here.
- A restore forgets the scope once its directory is in place.
- **Single-session archive** (T8's open point, review F4). An executor's
  effective config goes into the archive as `dpm/sessions/<id>.json`. The
  live file is dropped once the session is gone. Restoring into the existing
  scope sets the config again through `Dpm.setConfig`, with its checks.
  Restoring into a scope that is gone brings the file back with the scope
  directory.

**Rename** (T8's and T11's open points) is refused while a delivery of the
scope is open or waiting to open: `renameRefusal` first, then `freezeScope`
after the containers stop. Such a delivery names the scope in its journal
(`start`) and in its queue item. Its PR branch stays fixed. After the move, both names are forgotten, which also lets the
old one go. Ended deliveries keep the old task in `start`, and the views show
it. **Open for T14.**

**Still open.** T11's «Merge into main could be a boundary»: the local
delivery's 60 s timer stays.

**Tests.**
- `dpm-wiring.test.mjs` (new; the kernel; RPM's `rpm-wiring` is the sibling)
  covers:
  - the methods and their exposure; config on disk; `onChange` on the bus;
  - the archive refusal, including the late one with DPM held still;
  - an archive failing before the end, which leaves DPM alone;
  - archive → restore with `end archived`;
  - a single-session archive keeping the executor's config;
  - delete → `end scope-deleted` and out of the queue;
  - the rename refusal, then the rename;
  - the remote shapes and methods.
- `dpm-engine.test.mjs` (T12 scenarios) covers:
  - archive refused while a step runs, and while a decision is starting one;
  - a scope deleted during a step, or during a poll, and made again;
  - a first delivery opening during a rename's freeze.
- `dpm-main.test.mjs` covers `endScope`, `forget` and `renameRefusal`.
- `notifications.test.mjs` covers the kinds, `open`, the quiets and the
  fallback recipient.
- `ipc-opaque-args` and `ipc-contract` know the new methods and `onDpm`.
- The remote protocol's `rpc.test.mjs` pins the new methods and event.
- `dpm-session-turns`' `onQuiet` test counts only its own listener, since the
  kernel now starts DPM's.

**T13 — UI: config, approve, chat.**
- `src/dpm/ui`: the Delivery block in ConfigTab, the Approve control (Review
  tab and Diff view), chat lines in `Chat.tsx`;
- rpm/ui cannot import dpm/ui: the Review tab gets a slot prop rendered under
  `passed`, and the app's `ReviewHost` fills it with dpm/ui's Approve;
- a host component like `ReviewHost.tsx`;
- design tokens only (`docs/design-*.md`).

Tests: `dpm-ui.test.mjs` (render/logic, like `rpm-ui.test.mjs`).

Deviations (T13):

**What you approve is what you were shown** (T8's open point). `Dpm.approve`
(and IPC `dpmApprove`) takes an optional last argument `tree`, and
`DeliveryView` gains `tree`. That is the working tree's git tree as DPM last
read it, else tip's. The Approve control shows the diff tip → that tree and
passes the same tree back. `approve` reads the clone as before. If the clone's
tree is no longer the one shown, it refuses («… changed since the diff you were
shown: look at it again») and approves nothing. The read is kept (`see`), so
the view and its diff move on to the new tree. Withdrawing names no tree. The
remote `delivery.approve` (T12) has no `tree` yet. **Open**: it needs one when
a dispatcher for the remote API is added.

**The undelivered diff is a new `DiffTarget`**: `{kind: 'tree', from, tree}`
(`src/shared/types.ts`). `getDiffFiles` and `getDiffPair` (`src/main/changes.ts`)
read it with the shared isolated git (`git/isolated.ts`, §8; review F1): a
throwaway git dir with the clone's objects attached read-only, no work tree.
Nothing of the clone's `.git` is read: no config, diff driver, textconv,
filter, hook or fsmonitor. The other diff targets keep the old Changes panel
code.
- The list is `diff --name-status -z --no-renames`, so a path git would quote
  (`café.txt`) comes back as it is (review F3).
- The contents are `cat-file blob <rev>:<path>`.
- It shows the tree object DPM read and published (T5), not the files on disk,
  so a change made after the read is not in the diff it approves.
- `from: ''` (no tip yet) is the empty tree of the object format.
- Both ends must be full SHA-1 or SHA-256 ids.
- `diffFileSchema` (persisted selection) knows the kind.

**Where Approve is.**
- **Diff view**: the scope's Diff pane opens with one Approve row per repo
  that has an open delivery with undelivered content (`ScopeApprovals`).
- **Each row** has:
  - the repo and the coverage reason (`coverageText`, else the status line);
  - Approve or Withdraw;
  - the tip's short sha → working tree, and the files of the diff.
- **A file of the row** opens in the pane with the `tree` target, and the
  pane's title and side labels name it.
- **The sidebar is unchanged.** It has no «Undelivered» group: the row is that
  list.
- **A pane on an earlier tree** (review F2). The pane may show a file of this
  repo's undelivered diff of another tree than the row's, for example after a
  fix turn changed the working tree. The row then moves the pane onto the
  current tree, on the same path. Until the pane matches, Approve is disabled.
- **Approve is disabled**:
  - while the files are being read, or when there are none;
  - while the unit is not quiet (the title says why);
  - while the pane shows an earlier tree.
- **No confirm dialog**: the diff is on screen. The remote API keeps its
  `confirm`.

**The Review tab's slot** is `RpmHost.Passed`, a component on the host rather
than a prop of `ReviewTab`, so `SessionPane` and `Chat` stay unchanged.
`ReviewTab` renders it under the status line only on the last run while that
run has passed, because the approval is about the clone now.
`ReviewHost` fills it with dpm/ui's `ExecutorApprove`: the rows of the repos the
executor writes. rpm/ui imports nothing of DPM.

**The host** (`components/DeliveryHost.tsx`, `DpmHost` in `dpm/ui/host.tsx`):
- **One host per window, in `App`, not per pane.** What it answers comes from
  the tree only: a session's scope, role and write repos, and the sessions of
  a scope.
- **`openDiff`** puts the scope's Diff view on one file of a target.
- **`openUrl`** opens a PR through the window-open handler.
- **IPC used**: `dpm*`, `rpmConfig`/`onRpm` (for the review switch) and
  `getDiffFiles`.

**The Delivery block.**
- **Placement.** RPM's settings live in the Review tab, not in Config, so §3's
  «beside Review» cannot be meant literally. The block is a section of the
  Config tab, for executors only: in a draft before «advanced», in a started or
  queued session at the end. It is editable in every state.
- **Fields**:
  - Deliver on/off;
  - Requires review and approval, as two toggles;
  - Pull request ready/draft;
  - Auto-merge on/off;
  - Fix attempts 1–5.

  As in RPM's block, everything under the switch is disabled while Deliver is
  off.
- **§3's refusal is said at the chips.** Auto-merge «on» is disabled without a
  mark. The last required mark cannot be turned off under auto-merge. The title
  says why in both cases.
- **The problems**:
  - Deliver on with no repo mounted for write;
  - review required while the session's review is off (§3, `needs-review`);
  - Deliver off while an open delivery of a repo it writes waits on it
    (`blocked-by-session` naming it).
- **The effective-config hint** is per repo, because a delivery is one repo's
  (review F5). For each repo this session writes, it names the other executors
  of the scope that write that repo. It lists where the strictest settings of
  those sessions differ from this session's, and who causes each difference.
  Repos with the same other writers share one line. It folds over current
  configs. A delivery's real effective config is per chain (§3), so the hint
  says what can apply, not what was journaled.
- **A requirement toggle sends only its own mark** (review F4). `setConfig`
  takes a `DpmConfigPatch`, whose `requires` may be partial. The merge with
  the stored other mark happens in `setConfig`'s write queue, so two quick
  toggles never restore each other's old value. The IPC and the API types say
  so now; the checks were already partial.
- **Re-reads.** The block reads the config again after its own writes, on
  the scope's `dpm` events and on the session's `rpm` events.
- **`setConfig` also emits** `onChange` for each repo the session writes that
  has no delivery yet (review F7). This is an event only, with no boundary, so
  the other writers' hints fold the new config in before any delivery exists.

**Chat lines** (`DpmChatLine`, in `Chat.tsx` beside RPM's):
- they read «delivery · repo · label», with the neutral dot of service lines,
  and the copy button copies the full text;
- with a host, a label that names a PR number opens the PR. Its URL is read
  from `dpmState` of the line's delivery;
- ▾ shows the line's own `text` (a call's reason). Otherwise it shows the
  entry's text when that is more than the summary: a fix message as the agent
  got it, with its tokens revealed by the chat's PII view like any entry (T7).
- `called` colours «delivery» yellow and `merged` green, with tokens only.
- the archived chat has no host, so its labels are plain text.

**Tests.**
- `dpm-ui.test.mjs` covers the block, the refusals, the problems, the hint,
  what Approve offers, and the row (files, active file, disabled states,
  Withdraw, a pane on an earlier tree). It also covers the arguments
  `approve` gets, the patch a toggle sends, the per-repo hint, the `Passed`
  slot, and the chat lines.
- The `tree` target is tested on a real git clone: quoted paths, a hostile
  clone whose diff driver, textconv and fsmonitor never run, and an unborn
  branch.
- `dpm-main.test.mjs` covers `approve` with the tree shown, and `setConfig`'s
  event for a repo with no delivery.

**T14 — UI: Delivery views, and finishing.**
- the task-pane Delivery section;
- the `delivery` work mode with queues;
- the status badge in the sidebar row (`design-sidebar-rows.md`).

To finish:
- update this document's status and the task deviations;
- mark `requirements-review-loop.md`'s delivery parts as superseded by this
  document;
- run the app (the `run` skill) to see one delivery against a local repo.

Deviations (T14):

**The task pane's Delivery section** (`DeliverySection`, in `TaskPane` above
Containers) has one card per repo with any delivery. The card shows the repo's
last delivery, ended ones included:
- the status mark, the repo, `#n`, `local` for a gurt-local repo, and the
  status line with its reason;
- the PR link (it opens through the host), the checks summary, the number of
  commits, and `auto-merge` when the journaled config has it;
- the Approve row of T13, while there is something undelivered;
- the journal behind a toggle: time, actor, and the entry in words
  (`entryText`). Calls and failed steps are yellow or red, the merge green.

**The commands** (`commandsFor`) mirror `Dpm.command`'s refusals, so a button
is offered only where it can work:
- Pause, or Resume while paused. Resume is also offered on a call, which it
  lifts (T8), beside Retry. Retry's title says what it does for the call
  (`external`: push over with a lease; `fix-limit`: new attempts).
- Adopt is always offered on an open delivery, and disabled while a step
  runs. The UI cannot see HEAD ≠ tip, so a refusal comes back as the error
  line.
- Stop and Adopt ask first, through a new host `confirm` (the app's dialog).

**The `delivery` work mode** (`WORK_MODES`, the activity bar's pull-request
icon; no hotkey):
- `DeliverySidebar` lists per repo of the workspace its queue (position and
  mark) and then its other open deliveries.
- `DeliveryPane` has one section per repo: Pause queue / Resume queue, the
  queue in order with ↑/↓ (`queueMove` by one place), an item whose delivery
  is gone ("dropped at its next decision", T11), and the open deliveries that
  are not queued. The delivery picked in either place shows below as the same
  card, with its scope as a link to the scope's pane (new host `openScope`).
- Everything comes from one `dpmQueue(ws)` read, re-read on the workspace's
  `dpm` events. The selection is a preference (`deliverySelection`).

**The scope row's badge** (`DeliveryBadge`, `useScopeBadges`) is the dot of
the most urgent open delivery of the scope, a word or two («approve», «needs
you», «PR #12 ready», «queued», «+1» for more repos), and every repo's status
line as its title. It uses the app's dot grammar (`status.ts`):
- yellow: waiting for you (a call, approval, ready without auto-merge,
  blocked);
- red: a call for a failed git or forge step;
- blinking green: a step runs, or a session works on the repo;
- blue: checks, the queue, a review;
- a faint ring: paused or nothing to do.

The badge sits beside the git badge in the Agents and Files panels, from one
`dpmQueue` read per panel. `UnitView` gains `ended` and `called` (§10, view
types) for it.

**Commands name their delivery** (review F1). `Dpm.command` (and IPC
`dpmCommand`) takes an optional last argument `n`, the delivery the command
was chosen for. It is refused inside the unit's write queue when another
delivery is open now («Delivery 1 of app is over; delivery 2 is open now»).
So a Stop confirmed after #1 merged and #2 opened stops nothing. The card
always passes its `n`. The remote `delivery.command` has no `n` yet.

**The Delivery mode lists only repos with something in them** (replacing
review F5's every-repo list): a queued item or an open delivery. Repos with
neither are left out of both the sidebar and the pane (`busyRepoQueues`),
an empty paused queue included; an empty queue is not announced. **↑/↓ move one place from where the item is now**
(review F6). `Dpm.queueMove` (and IPC `dpmQueueMove`) takes an optional last
argument `by`, a relative move that main resolves against the queue it
writes, inside the queue's serialized write. `to` is then ignored, and a move
past an end stops there. An item that merged meanwhile therefore never makes
an arrow skip a place. The remote `delivery.queueMove` stays absolute.
**Queue views re-read after this window's own queue writes** (review F8). A
pause of a repo with no delivery yet moves no unit, so main emits no `dpm`
event. Each `useDpmQueue` of the window (the sidebar, the badges, the pane)
also listens to `queueWritten(ws)`, which the pane calls after a move or a
pause. **A failed read of a new key shows nothing** (review F9,
`failedRead`): never the value of the key before it, such as another
workspace's queue. **A stale queue item
cannot be selected** (review F7). The selection names scope and repo, so
selecting it would open the open delivery's card instead.

**Cards are keyed by their delivery** (`[ws, task, repo, n]`, review F10).
Another selection, or the next delivery of the same repo, gets a new card. It
never shows the old one's error, and a pending command does not disable it.
**The selected card says why it is missing** (review F11): a failed read
shows its error, and a delivery that is gone says so. **Adopt's confirmation
follows the method** (review F12): a push with a lease for a PR. A gurt-local
repo gets no push, and you merge with Merge into main.

**The Delivery mode's selection names its workspace** (review F2):
`{ws, task, repo}`. The sidebar and the pane take it only in that workspace.
A stored selection from before this change reads as none.

**Smaller changes:**
- **`units` names the scope of now** (T12's open point): `dpm.ts` overrides
  `task` with the scope asked for, so the ended deliveries of a renamed scope
  are listed under its new name. The journal's `start` keeps the old one.
- **A DPM notification** (`open.tab: 'delivery'`) opens its scope's pane,
  where the Delivery section is, and marks itself read (T12: "until T14").
- **The scope's git state follows DPM.** The app re-reads a scope's changes
  0.5 s after a burst of its `dpm` events. Before this, the git badge kept
  «uncommitted or unpushed changes» after DPM had committed and merged.
- **File names.** The components are `dpm/ui/DeliveryViews.tsx`, and their
  logic is `dpm/ui/deliveryLabels.ts`. `Delivery.tsx` beside `delivery.ts`
  breaks on a case-insensitive file system.

**Tests.** `scripts/dpm-views.test.mjs` (new) covers:
- the status marks and the scope badge;
- the commands per state;
- every journal entry in words, the entry tones and times;
- the queue rows (order, stale items, other deliveries, `#` in a scope name);
- the card (PR link, checks, commands, busy, error, Approve, local);
- the queue section (↑/↓ at the ends, pause/resume, the selected one).

`dpm-wiring.test.mjs`'s rename test checks the new scope name in `units`.

**The run** (the `run` skill; Electron under Xvfb, driven with Playwright's
`_electron`; screenshots `t14-*.png` in the scope's artifacts):
- **Setup through `window.gurt`**: a workspace, a gurt-local repo `app`, a
  scope `add-greeting`, and an executor draft writing `app` with Deliver on,
  approval only and auto-merge.
- **The agent's turn was stood in for.** The environment has no docker, so
  no session can start. The clone was made as `provisionClone` makes it
  (clone of the local origin, branch `add-greeting`). A change was written
  into it, and the delivery's journal was seeded with that turn as its source
  (`start` + `source`, as `dpm-wiring.test.mjs` does).
- **Delivery 1.** At launch the engine recovered the delivery: «waiting for
  your approval of the undelivered diff», with the badge «approve». Approve in
  the task pane led within about 1.5 s to: step commit → `committed` → merge
  (the local origin fast-forwarded) → reset → `end merged`. `main` of the
  local origin then had «Add a greeting module» with its body, by `gurt
  <gurt@localhost>`. The clone was clean at that commit, and a «merged»
  notification came up.
- **Delivery 2** (a second seeded change) went through the Delivery mode.
  First the queue was paused and the change approved. The delivery entered
  the queue and waited («1. queued», «merge queue paused»). After Resume
  queue it was merged, and the queue emptied. The scope row's git badge was
  cleared then, which needed the re-read above.

### Dependencies

T2 → T3 → T4 → T5 → T6 → T7 → T8 → T9 → T10 → T11 → T12 → T13 → T14.

- T5, T6 and T7 depend only on T2's contracts and could run in any order.
- T9 needs T3, T4 and T8.
- T12 needs T9–T11 and the adapters of T5–T7.

### Notes from T1

Where the spec's names and the code disagree. The design is unchanged; later
tasks adapt to these facts.

1. **`rpm.enabled`**: `Rpm` has no `enabled`. The adapter reads
   `rpm.config(executor).enabled`. `live` = `Rpm.owns`, which is also true for
   reviewer sessions, but writers are executors only.
2. **Method**: `hostGitAccessForRepo(...).mode` is `HostGitMode = 'managed' |
   'ambient' | 'blocked' | 'local'`, not `pr | local`. Map `local` → `local`
   and `managed`/`ambient` → `pr`. `blocked` has no method, so the adapter
   must surface its `reason` (e.g. as `git-failed`). `RepoConfig.local` is the
   same fact on the config side.
3. **Mark base**: `mark.repos[].base` is the RPM run's start base. That is
   `checkpointBefore` of the opening turn (since §17: the session's first
   checkpoint after its last mark, on the same HEAD, else that one), else the previous mark's **HEAD**
   (not its tree: a `TODO(rpm)` in `engine.ts` `startRun`, by owner decision),
   else the clone's HEAD, or `''` when unborn. Without a checkpoint,
   `tree(base)` can therefore differ from the previous source's `tree`, and
   the chain breaks (`uncovered`). `ReviewMark.tree` is a `TreeId` (sha256 over
   `RepoTree[]`), not a git tree. Only `mark.repos[].tree` is a git tree. Mark
   counts are `reviews` and `findings.{closed,rejected,deferred}`.
4. **Checkpoints**: `checkpointBefore` answers only for turns opened by a
   `user` chat entry that carries `checkpoint` (commits under
   `refs/gurt/checkpoints/<session>/<entry>`, `src/main/checkpoints.ts`).
   RPM-origin turns have none, so T7's dpm checkpoint is new work.
5. **`mask`**: host masking is `PiiMask.encode(sessionId, text):
   Promise<string>`. It works per session, is async and rejects when masking
   is not ready. `turns.ts` `runPrompt` already encodes every outbound prompt,
   including `send` messages. The port's `mask: (text) => string` must follow
   that shape (T2), or be dropped.
6. **Isolated git**: `isolated()` in `rpmPorts/git.ts` is read-only. It
   reaches the clone's objects through `objects/info/alternates`, so whatever
   it writes lands in the scratch dir and is deleted. It also always sets
   `GIT_WORK_TREE`. §8's write path (`GIT_OBJECT_DIRECTORY`) is new in T5.
   `readHead` returns only the sha, so `branchRef` needs the symbolic ref it
   parses. Reftable and `.git`-file clones are TODOs there.
7. **Forge**: `openPullRequest` (`git/pullRequest.ts`) pushes `origin HEAD`
   from the clone and runs `gh pr create` in the clone's cwd without `--repo`,
   which is what §8 forbids. T6 reuses only `runHost` / `forgeCliEnv` /
   `requireForgeAccess`. `runHost` requires a `cwd`: pass a neutral dir, not
   the clone. A push needs `access.gitArgs` and `access.env`. `owner/name` comes
   from `canonicalRepoId(url)` (`src/shared/repoId.ts`, `{ host, path }`).
8. **Holds**: `holdClones(sessionId)` is per session (`cloneHolds`), and the
   held session's own queued work still passes (`earlierQueueItem`). §9's hold
   blocks every writer, so it is a new kind of claim.
9. **Names**: the branch defaults to the scope name. Both may
   contain `/` (so loose-ref writes need parent dirs) and `#`, so a queue item
   `<task>#<n>` is split at the last `#`.
10. **RPM runs**: `engine.ts` already opens a run for any settled `changes`
    turn whose `origin !== 'rpm'`, so a `'dpm'` origin opens one as is. What
    T7 adds is the base override.
11. **Stale docs**: `architecture.md` → "Review loop" and the
    `requirements-review-loop.md` row in `docs/README.md` still describe the
    removed `reviewLoop.ts` / `delivery.ts` ("nothing is ever merged on a
    forge"). `architecture.md` has no RPM section. T1 left them as they are;
    T14 marks them superseded.

## 15. Decisions taken (from the design discussion, 2026-11-25/26)

1. The unit is (scope, repo). Configuration is per session. With several
   sessions, the strictest config wins (§3).
2. Approval is bound to the tree and resets on any change, including fix turns
   (§4.1).
3. Merge by squash, and delete the branch (§6).
4. After a conflict, RPM reviews the full PR diff (`baseOverride`, §5.4).
5. A fix for a gone session becomes a draft and never runs by itself (§5.4).
6. `autoMerge` needs at least one mark (§3).

## 16. Field failures and their fixes (2026-12-19)

Status: **implemented**, with what is left listed at the end (16.4).

### 16.1 What happened

From 2026-12-09 to 12-19 DPM opened 41 PRs in `gurt`. It merged 30 itself
(squash); 11 were merged by hand on the forge ("Merge pull request #N"). The
two journals still on disk (`scripts/fixtures/dpm/pr282.jsonl`, `pr288.jsonl`),
replayed through `fold`/`next`, and the forge history show one chain every
time:

1. DPM stops where it could go on by itself (F1, F2, F6).
2. You rescue it by hand: CI logs pasted into the executor, Update from main
   and Push in the Changes panel, Adopt, a merge on the forge.
3. The rescue leaves DPM in a state the UI has no way out of (F4, F5), and the
   messages never said what happened or what was expected of you (F7).

- **F1 rerun.** `gh run rerun --failed` needs Actions: write, which the token
  does not have. PR #282: 3 of 3 reruns failed (`Resource not accessible by
  personal access token`), each a `forge-failed` call. The fail entry set no
  `reruns[head]`, so after Retry `next` chose `rerun` again. Of 309 Actions
  runs since 12-01, DPM reran none. A red CI never reached the executor; you
  pasted the logs by hand.
- **F2 a call ignores new sources.** #282: mark 2 came at 13:18:02 and nothing
  happened until your Resume at 13:21:39; mark 3 at 17:56:25, Resume at
  17:57:35.
- **F3 two writers.** #282 17:45: the Changes panel's Update from main made
  `git merge origin/main` in the clone (reflog) and its Push pushed it outside
  DPM. Retry then gave three `uncovered` calls in 6 s. The calls were right (no
  session made that change): the fault is the second writer.
- **F4 Adopt ends auto-merge for good.** `unmarked` is sticky. #282 after
  adopting that merge: PR clean and green at 18:00:41, `next` = `wait ready`;
  the same journal without the adopt gives `merge`. In `ready` the UI offered
  Pause, Adopt and Stop, and no Merge. Adopt with HEAD = tip throws "Nothing
  to adopt". `gurt.log` has that error 9 times, 7 of them 0–5 min before a hand
  merge of a DPM PR (#231, #232, #246, #264, #274, #281, #282).
- **F5 reset after a merge with other content loops.** `resetSoft` refused
  when HEAD's tree was not the merge commit's. #288 was merged on the forge
  with a push from outside DPM, and the agent rebased after it: four identical
  `fail git` → `call external` in 70 s, one of them after Adopt. Resume, Retry
  and Adopt all led to `reset` again; only Stop got out.
- **F6 silent waits.** #288: RPM's check timed out twice (1592 s, not a code
  failure), the agent answered "code unchanged", and RPM handed it to you. The
  live RPM run kept the clone not quiet, so DPM said only "waiting for the
  sessions on this repo to finish" for ~11 h.
- **F8 what 0.23.3's R4 left.** #288's merge commit had another tree than the
  clone (the agent had rebased after it). R4 ended delivery 1 and left the
  difference (`useBusy` moved within `hooks.ts`) in the working tree. A picker
  session then worked on top, and RPM's mark of it was based on that tree, not
  on the merge: delivery 2 called `uncovered`, with no way out (Adopt had
  nothing to adopt, a session's new mark had the same base).
- **F7 messages.** "delivery needs you · forge failed" named no operation, no
  cause and no action (the cause was in the `fail` entry, not the call); the
  Changes panel showed git's raw `hint: … use 'git pull' before pushing again`.

### 16.2 Rules

- **R1 No blind rerun (F1).** Red checks are `fix(ci)` at once, with the failed
  jobs' logs (Actions: read is enough). A rerun happens only on your Retry of a
  `fix-no-change` call after a ci fix (the session judged the failure not its
  code): `retry` sets `rerunFor` to that head, `next` reruns it once, and a
  call (its failure) or a push clears it. A backoff retry of a rate-limited
  rerun goes on. The `rerun` step and entry stay, and old journals fold as
  before.
- **R2 A new source re-decides (F2).** A `source` clears `forge-failed`,
  `git-failed`, `ci-timeout` and `session-gone` too, besides `uncovered`,
  `no-commit-text` and `fix-no-change`. It does not clear `external`,
  `wrong-branch`, `fix-limit`, `changes-requested` or `no-merge-rights`.
- **R4 Merged ends the delivery (F5).** A merged delivery is reset and ended
  even while called (`next`: `called` waits only when not merged). `resetSoft`
  moves the ref and the index to the merge commit whatever HEAD's tree is; what
  the clone has beyond the merge is R8's.
- **R8 What a merge leaves in the clone (F8).** When HEAD's tree is not the
  merge commit's, `resetSoft` carries the clone's own changes (the working tree
  against the merged PR head) onto the merge with a three-way `merge-tree`
  (`--merge-base`, git ≥ 2.40), so a newer default branch in the merge is kept,
  never undone by the clone's older files. With no PR head in the clone, a
  conflict or an older git, the working tree stays as it was. The `reset` entry
  carries `kept: { tree, covered }` — `covered` when the clone's tree before was
  tip's or a source this delivery accepted (a mark, or one it committed). The
  next delivery journals it as a `carry` entry (the engine, once, before any
  commit of its own): a chain may start at its tree, an `uncovered` call is
  decided again, and when not covered the delivery is unmarked (delivered,
  never merged by itself; `ready` says why). A reset of 0.23.3 has no `kept`,
  only its comment: the previous delivery's last mark stands for it.
  Keep/Discard commands were considered and dropped: a delivery opens only on a
  session's new source, so there is always work on top and nothing to discard
  alone.
- **R5 Adopt and Merge (F4).** `command adopt` carries `clean` when the adopted
  tree is `mergeTree(tip, origin/<default>)` (the default fetched under the
  hold): an Update from main brings in no content a mark must cover, so it does
  not set `unmarked`. A new command **`merge`** (also in the remote protocol)
  sets `mergeAsked`: a ready delivery the queue would not merge (autoMerge
  off, or `unmarked`) enters the queue as you vouch for it; a new commit or
  adopt clears it.
- **R6 One writer per open delivery (F3).** While a delivery of (task, repo) is
  open and not paused, the Changes panel's Commit, Push, Update from main and
  Merge into main are refused (in `ipc.ts`) with: "Delivery N of repo is open:
  gurt commits and pushes this branch itself. Pause the delivery in the
  Delivery view to work on the branch by hand, then Resume it."
- **R7 Texts (F6, F7).** Each call says what happened, the cause, and what to
  do (`callParts`): `failCall` puts the failure's cause (one line) on the call;
  a permission error says the token lacks a permission and that a Retry will
  not help. `busy` with a live review names the session and what its review
  does (`Facts.reviews`, from `RpmPort.status`), "the review waits for you
  (…): open its Review tab" included. `ready` says why gurt does not merge it
  and offers Merge. Adopt is offered only when the clone's HEAD is not tip
  (`DeliveryView.head`). A rejected push in the Changes panel says the remote
  branch has commits the clone lacks and what to do.

R3 of the first draft (no `uncovered` while a review runs) is dropped: `quiet`
already includes RPM's live runs (`quietOf`), so coverage answers `busy` then.

### 16.3 Tests

`dpm-field-journals` also replays #288's delivery 2 (`pr288-next.jsonl`): the
picker mark commits once the carry read from delivery 1 is journaled. The git
port test carries a clone's own file onto a merge that has a newer default, and
checks the default's file is kept.


`scripts/dpm-field-journals.test.mjs` replays the two journals: R1 (red is a
fix), R2 (mark 2 commits without Resume), R5 (the clean adopt merges; Merge
lets the unmarked one through), R4 (merged ends #288 without Resume). The core
and engine scenarios that assumed a blind rerun now go through the asked
rerun; new ones cover R1's refused rerun, R2, R5 and R4's `kept`.

### 16.4 Not done

- The Changes panel's buttons are not greyed out while a delivery is open
  (R6): the action is refused with the message above.
- A fix waiting for its session's agent limit (`session.queued
  agent-limited`, 4 h in #288) is not said in the Delivery view.
- `queue` does not say which delivery is ahead.

## 17. Changes no turn reported (2026-12-22)

Status: **implemented** (R1–R3); R4 is an open question for the owner.

### 17.1 What happened

One executor session made most of its changes in turns 1–2, then a review run
opened on turn 3. Its base was the checkpoint before turn 3, which already held
turns 1–2, so the mark covered only turn 3. DPM opened delivery 1 from that
mark: `delivered` was the merge-base with main, and the mark's `baseTree` was
not its tree, so the call was `uncovered`. You approved the whole undelivered
diff and Resumed: still `uncovered`, as approval is no coverage (§4.2). Both
ways out the call named failed inside the app: another turn opened another run
from the checkpoint before *that* turn, and Adopt needs a commit beyond tip,
which the app does not make. A `git commit` in a terminal and Adopt got it out,
as an unmarked delivery.

**Cause.** A run (RPM on), and a turn source (RPM off), opens only on a settled
turn with `outcome: 'changes'`. A turn that edits files and ends otherwise —
`blocked` (a question), `no_changes`, `incomplete` (no `complete` call),
`cancelled` (Esc), `failed` — is nobody's: no run, no source, and no catch-up
record either (`missed` keeps only `changes` turns and marks, and only while
nothing delivers). The next turn that reports changes started from its own
checkpoint, which holds those edits, so they fell between the delivered tree
and the first source. The same gap came from a turn with review and Deliver
off, followed by a turn sent with both on instead of Run: DPM's live turn
carries the missed change (§4.1), RPM's live run did not. The session's chat
log was not available, so which of the two it was in the field is not known;
both are covered below.

### 17.2 Rules

- **R1 A turn source carries the session's unreported turns.** Its base is
  `firstCheckpointAfter(session, its last turn source in the unit)` instead of
  its own checkpoint, when (a) both checkpoints were taken on the same HEAD
  (their first parents; not past a delivery's commit, an adopted or hand
  commit, an update from main), (b) the session is the repo's one writer in
  its scope (`writers`, drafts left out: another writer's change between the
  two checkpoints would be delivered under this session's settings, not its
  own) and (c) the own checkpoint does not already join a chain: its tree is
  not the open delivery's tip, `onto`, carried tree or the end of a source not
  used yet, nor, with no delivery open, HEAD's tree. Catch-up (Run, or a live
  turn carrying a missed change) uses (a) only, as before §17. A failed read
  keeps the own checkpoint.
- **R2 A turn-entry run reviews every change since the last mark.** RPM's
  `startRun` takes, after DPM's override, `firstCheckpointAfter(executor, the
  last turn of its last run with a mark)` when it was taken on the same HEAD as
  the turn's own checkpoint (HEAD now when the turn has none;
  `GitPort.parentOf`) and, for a live turn, the executor is the repo's one
  writer in its scope (no other executor that is not a draft writes it), else
  the own checkpoint; then the previous mark's HEAD, then HEAD. Run (catch-up)
  uses the same HEAD rule, so it also no longer skips the changes of a run that
  ended without a mark. The reviewer's task is still what was typed since the
  previous run.
- **R3 The `uncovered` call offers only what works now** (`callParts` with
  `uncoveredHelp`: the clone's HEAD and `Facts.writers`). Adopt first only
  when HEAD is not tip. A session's next turn with changes is offered only
  when it can take the gap in: the gap is after every open source (the chain
  from tip reaches the last of them, `gapAtEnd`) and one session writes the
  repo. A gap before a source (the field case: before the mark) is not, as a
  later run starts after that mark. Otherwise the call says no turn takes them
  in now, and that a commit (in a terminal) and Adopt are the way, with what
  that costs (no mark: you merge). "Ask a session to take them over" is gone.

What R1/R2 do not cover, on purpose: edits made outside a session (they land
in the next checkpoint and stay `uncovered`), and a session whose first
checkpoint already held edits of no session.

With several writers in a scope (not drafts), a live turn does not reach
back at all (R1 b, R2): the fix covers a session that writes its repo alone,
as in the field case. Edits of a session that is not alone stay `uncovered` as
before §17.

### 17.3 Tests

`dpm-engine`: the field case with RPM on (a mark from turn 3's checkpoint is
`uncovered`; approve and Resume keep it so; the text offers neither a turn nor
Adopt first, only a commit + Adopt) and the same with the mark from where RPM
starts now (commits); RPM off, turns `blocked`/`cancelled`/`incomplete` before
a change (one source from before them, and again after a delivery); no
reach-back past another writer's source, another writer's change nothing
recorded, or a hand commit; the call offers a turn only for a gap after every
source with one writer (a draft does not count). `rpm-engine`: the run of turn
3 reviews from before turn 1, the next from after the mark; not past another
writer or a commit. `rpm-ports`: `parentOf` on a real clone.

### 17.4 Open (R4): a way out of `uncovered` inside the app

Still none when the gap is not a session's own edits and HEAD = tip. For the
owner to choose:

- **(a) Your approval counts as coverage.** Smallest change (`coverage` step
  3 accepts `approval.tree = working tree` as a one-link chain from tip). But
  it turns the §4.2 guard against a second writer (§16 F3) into one click, and
  with `requires.review` it stands in for a review; the delivery would have to
  be unmarked (§15.6), so no auto-merge.
- **(b) "Review it": a review run from tip.** A command that sends the unit's
  delivering executor a dpm message with a base override = tip (the §5.4
  conflict path, §15.4): its run reviews tip → working tree and its mark covers
  everything. Keeps marks and auto-merge; needs an executor that writes the
  repo, an agent that answers with `changes`, and a turn source with the same
  override for RPM off. New command, journal entry and UI.
- **(c) "Adopt as is": DPM commits the uncovered part itself** (a commit of the
  first source's `baseTree` on tip, then adopt), the in-app form of the
  terminal workaround. Unmarked, like any adopt.

Recommended: (b), with (c) as the fallback when no executor can take it.
