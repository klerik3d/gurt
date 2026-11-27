# Requirements: DPM — delivery process manager

Status: **work order, not implemented**. Tasks are in §14, to be done in order,
one session each. The owner's decisions are final unless §15 lists them as open.
Line numbers are omitted on purpose: find code by its names.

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
  is one branch `<task>`, and its clone is shared by all of its sessions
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
  turn's checkpoint (`checkpointBefore`), its tree is read when the turn
  settles. If RPM is enabled, turns are not sources: DPM waits for the mark.

Each source carries the session's latest proposal for this repo (commit text,
optional PR text; `proposalForRepo`) and `baseTree = tree(base)`.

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
someone changed files outside a session (Files view, terminal), or the user
committed by hand. A failed condition 6 gives `no-commit-text`. Both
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
- HEAD must be `ref: refs/heads/<task>`, otherwise the delivery calls you
  (`wrong-branch`).

### 5.2 push

- The host pushes `<sha>:refs/heads/<task>` to the URL from `RepoConfig`. It
  never reads remotes from the clone.
- No force. Exception: after `adopt`, or after you choose `retry` on
  `external`, `--force-with-lease=<task>:<last pushed sha>`.
- A non-fast-forward rejection calls you (`external`).
- `local` method: no push (§7).

### 5.3 open-pr and watch

- `gh pr create --repo <owner/name> --head <task> --base <default>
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
  (temp + rename) for `refs/heads/<task>` and `refs/remotes/origin/<default>`;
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
    commitTrees(ws, task, repo, c: { parent: string; commits: { tree: string; message: string; extraParent?: string }[]; expectTree: string }): Promise<string[] | 'tree-moved'>
    push(ws, task, repo, sha: string, lease?: string): Promise<'ok' | 'rejected'>
    remoteHead(ws, task, repo): Promise<string | undefined>          // ls-remote refs/heads/<task> on the RepoConfig URL: the push probe
    fetchDefault(ws, task, repo): Promise<{ commit: string; tree: string }>
    fetchBranch(ws, task, repo): Promise<{ commit: string; tree: string } | undefined>  // refs/heads/<task> objects into the clone, no ref moves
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
- **Config → Delivery** block: the §3 fields, the effective-config hint, and
  the problems.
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
- throws when HEAD is not on `refs/heads/<task>` (the engine reads `branchRef`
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
- `findPr`: `gh pr list --head=<task> --state all`. A fork's PR from a branch of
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

**T13 — UI: config, approve, chat.**
- `src/dpm/ui`: the Delivery block in ConfigTab, the Approve control (Review
  tab and Diff view), chat lines in `Chat.tsx`;
- rpm/ui cannot import dpm/ui: the Review tab gets a slot prop rendered under
  `passed`, and the app's `ReviewHost` fills it with dpm/ui's Approve;
- a host component like `ReviewHost.tsx`;
- design tokens only (`docs/design-*.md`).

Tests: `dpm-ui.test.mjs` (render/logic, like `rpm-ui.test.mjs`).

**T14 — UI: Delivery views, and finishing.**
- the task-pane Delivery section;
- the `delivery` work mode with queues;
- the status badge in the sidebar row (`design-sidebar-rows.md`).

To finish:
- update this document's status and the task deviations;
- mark `requirements-review-loop.md`'s delivery parts as superseded by this
  document;
- run the app (the `run` skill) to see one delivery against a local repo.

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
   `checkpointBefore` of the opening turn, else the previous mark's **HEAD**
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
9. **Names**: the branch is the scope name itself (`scopeBranch`). It may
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
