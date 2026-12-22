// DPM — the model and the journal (docs/requirements-delivery.md §3, §4, §10,
// §12). Types only, plus the defaults: the logic over them (fold.ts,
// coverage.ts, next.ts; the view and the texts in task 4) lives next to this
// file and is exported through ./index.ts.
//
// Pure TypeScript: no Node, no DOM. From RPM it takes types only, and only
// through src/rpm/core/index.ts (scripts/lib/pm-boundaries.mjs).

import type { RunStatus, TurnOutcome } from '../../rpm/core'

// --- configuration (§3) ------------------------------------------------------------

export interface DpmConfig {
  deliver: boolean
  requires: { review: boolean; approve: boolean }
  /** Open the PR as a draft. */
  draft: boolean
  /** §6: merge through the repo's queue. Refused without a mark (`requires` all false). */
  autoMerge: boolean
  /** 1..5: fix messages per delivery before you are called. */
  fixAttempts: number
}

/** A change to a session's config (`setConfig`): known fields only; `requires` may name one mark, merged with
 *  the stored other one — so two quick toggles never restore each other's old value (T13). */
export type DpmConfigPatch = Partial<Omit<DpmConfig, 'requires'>> & { requires?: Partial<DpmConfig['requires']> }

/** The defaults of every new session — nothing is inherited (§3). */
export const DEFAULT_DPM_CONFIG: DpmConfig = {
  deliver: false,
  requires: { review: true, approve: true },
  draft: false,
  autoMerge: false,
  fixAttempts: 3
}

// --- terms (§2, §4.1, §5.3) ----------------------------------------------------------

/** Per repo, from `hostGitAccessForRepo(...).mode`: `local` → local, managed/ambient → pr. */
export type Method = 'pr' | 'local'

/** A commit and its git tree. */
export interface CommitTree {
  commit: string
  tree: string
}

/** A point where a session left the repo in a known tree with a commit text (§4.1). */
export interface Source {
  /** `mark:<session>:<run>` | `turn:<turnId>` */
  id: string
  session: string
  kind: 'mark' | 'turn'
  base: string
  /** `tree(base)`: what the chain compares (§4.2). */
  baseTree: string
  head: string
  /** A git tree (`mark.repos[].tree`, not the mark's TreeId). */
  tree: string
  commit?: { subject: string; body?: string }
  pr?: { title: string; body?: string }
  /** Mark sources only: RPM's counts for the PR body (§5.3). */
  review?: { reviews: number; closed: number; rejected: number; deferred: number }
  at: string
}

/** `gh pr view`, mapped (§5.3). */
export interface PrFacts {
  state: 'open' | 'closed' | 'merged'
  /** headRefOid */
  head: string
  mergeable: 'clean' | 'behind' | 'conflict' | 'blocked' | 'unknown'
  checks: 'none' | 'pending' | 'green' | 'red'
  failed: { name: string; run?: number }[]
  review: 'approved' | 'changes' | 'required' | 'none'
  mergeCommit?: string
}

// --- the journal (§10) ----------------------------------------------------------------

export type StepWhat = 'commit' | 'push' | 'open-pr' | 'rerun' | 'fix' | 'update' | 'merge' | 'reset'

export type CallReason =
  | 'uncovered' | 'no-commit-text' | 'wrong-branch' | 'fix-limit' | 'fix-no-change'
  | 'external' | 'ci-timeout' | 'changes-requested' | 'no-merge-rights'
  | 'session-gone' | 'git-failed' | 'forge-failed'

/** Why a step produced no result. `conflict`: an update met a conflict (forge
 *  update-branch, or the local `mergeTree`) — `next` answers with fix(conflict).
 *  `refused` (T11): a merge the forge refused (the head moved, not mergeable), or a
 *  local merge behind the default branch — the facts are read again (pr: the fold
 *  drops them, a new poll follows) and `next` decides again; nobody is called. */
export type FailReason = 'tree-moved' | 'not-quiet' | 'interrupted' | 'git' | 'forge' | 'conflict' | 'refused'

/** `merge` (§16 R5): merge a ready delivery the queue would not merge by itself (autoMerge off, or adopted
 *  history with no mark) — you vouch for it; it then goes through the queue like any other. */
export type DpmCommand = 'pause' | 'resume' | 'retry' | 'stop' | 'adopt' | 'merge'

export type EndReason = 'merged' | 'closed' | 'stopped' | 'scope-deleted' | 'archived'

export type Actor = 'dpm' | 'you' | 'forge'

export type FixWhy = 'ci' | 'conflict'

export type EntryBody =
  | { kind: 'start'; ws: string; task: string; repo: string; n: number; method: Method; delivered: CommitTree }
  | { kind: 'source'; source: Source }
  | { kind: 'approve'; head: string; tree: string } // you
  | { kind: 'unapprove' } // you
  /** Commit steps (T9): `head`, the clone's HEAD when the step was journaled — the probe takes only a branch that
   *  moved since then for DPM's commit, never a commit that was there already (an agent's, §5.1); `config`, the
   *  effective config decided with the chain, which the `committed` entry carries (after a restart too).
   *  Conflict fix steps (T10): `onto` and `branch`, the default branch fetched before the step — what the message
   *  names, what the `fix` entry carries and what RPM's base override is, the same after a restart. */
  | { kind: 'step'; step: number; what: StepWhat; key: string; chain?: string[]; why?: FixWhy; head?: string; config?: DpmConfig; onto?: CommitTree; branch?: string } // dpm, BEFORE the effect
  | { kind: 'committed'; step: number; commits: { sha: string; tree: string; source: string }[]; config: DpmConfig }
  | { kind: 'pushed'; step: number; sha: string }
  | { kind: 'pr'; step: number; number: number; url: string }
  | { kind: 'poll'; facts: PrFacts } // forge
  | { kind: 'rerun'; step: number; head: string; runs: number[] }
  | { kind: 'fix'; step: number; why: FixWhy; to: string; drafted?: true; key: string; attempt: number; onto?: CommitTree }
  | { kind: 'answer'; key: string; outcome: TurnOutcome } // dpm: the fix turn settled
  | { kind: 'updated'; step: number; sha: string; tree: string } // the clone's new tip: default-branch content came in
  | { kind: 'merged'; step: number; sha: string }
  /** `kept` (§16 R8): the clone had other content than the merge commit — its own changes beyond the merged PR
   *  head were carried onto the merge (`tree`, the working tree now); `covered`: a source of this delivery that
   *  its rules accepted had the clone's tree, so what is left was reviewed (or approved) here. */
  | { kind: 'reset'; step: number; commit: string; kept?: { tree: string; covered: boolean } }
  /** §16 R8: journaled after a new delivery's start — what the previous delivery's reset left in the clone. A chain
   *  may start at `tree`; when no review covered it, the delivery is unmarked: delivered, never merged by itself. */
  | { kind: 'carry'; tree: string; covered: boolean }
  /** `rerun` (T10): the runs a rerun step did rerun before it failed — a later try of that head skips them. */
  | { kind: 'fail'; step: number; reason: FailReason; detail: string; rerun?: { head: string; runs: number[] } }
  /** `remote` (external, T9): the remote branch's sha DPM saw — the lease a `retry` pushes over, and nothing else (§5.2). */
  | { kind: 'call'; why: CallReason; detail?: string; remote?: string }
  /** `clean` (§16 R5): the adopted tree is tip's tree with the default branch merged in and nothing else — it
   *  brings in no content a mark would have to cover, so the delivery stays marked. */
  | { kind: 'command'; cmd: DpmCommand; adopt?: CommitTree; clean?: true } // you
  | { kind: 'end'; why: EndReason }

export interface EntryHead {
  seq: number
  /** ISO */
  at: string
  by: Actor
  comment?: string
}

export type Entry = EntryHead & EntryBody

/** An entry before the journal numbers and stamps it. */
export type NewEntry = { by: Actor; comment?: string } & EntryBody

// --- the fold (§10) --------------------------------------------------------------------

/** A fix message and, once its turn settled, the answer (§5.4). */
export interface Fix {
  step: number
  why: FixWhy
  /** The session it went to (or the draft). */
  to: string
  drafted?: true
  key: string
  attempt: number
  onto?: CommitTree
  answer?: TurnOutcome
}

/** A step journaled and not answered yet by its result or a `fail`. */
export interface RunningStep {
  step: number
  what: StepWhat
  key: string
  chain?: string[]
  why?: FixWhy
}

/** `fold(entries)`. Task 3 may add fields, but never renames these. */
export interface DeliveryState {
  ws: string
  task: string
  repo: string
  n: number
  method: Method
  /** From `start`, or the last `adopt`. */
  delivered: CommitTree
  /** In journal order. */
  sources: Source[]
  /** Holds only while the working tree equals its tree (§4.1). */
  approval?: { head: string; tree: string }
  /** Every commit DPM made, in order. */
  commits: { sha: string; tree: string; source: string; step: number }[]
  /** The last commit (DPM's or an `updated` one), or `delivered`. */
  tip: CommitTree
  /** The last pushed sha and when (ISO; ci-timeout counts from it). */
  pushed?: { sha: string; at: string }
  pr?: { number: number; url: string }
  /** The last `poll`. */
  facts?: PrFacts
  /** Head sha → the runs rerun for it (once per head, §5.4). */
  reruns: Record<string, number[]>
  fixes: Fix[]
  /** The last fix while it has no answer. */
  openFix?: Fix
  /** The default-branch commit of the last conflict fix, until a commit, an
   *  update or a reset lands (§4.2: a chain may start at its tree). */
  onto?: CommitTree
  /** The running step, if any. */
  step?: RunningStep
  /** The highest step number used so far (0: none). */
  lastStep: number
  paused: boolean
  called?: { why: CallReason; detail?: string }
  ended?: EndReason
  /** The effective config of the last `committed` (§3). */
  config?: DpmConfig

  // Added by task 3 ------------------------------------------------------------------
  /** Sources already committed (the chains of `committed` steps): each is used once (§4.2). */
  used: string[]
  /** An `adopt` is in the journal: tip has content to deliver even without commits of DPM's. */
  adopted: boolean
  /** The next push may force (`--force-with-lease`): after `adopt`, or `retry` on `external`; until `pushed` (§5.2). */
  force: boolean
  /** Fix messages since the start or your last `retry`; `fixAttempts` caps it (§5.4). */
  attempts: number
  /** When you last chose `retry` (ISO): ci-timeout counts from it when it is later than the push. */
  retried?: string
  /** The last fix answered with an outcome other than `changes`, until a source, a new fix or your command (§10 rule 3). */
  noChange?: Fix
  /** An update of the current tip met a conflict (`fail conflict`); cleared by a new tip or a conflict fix. */
  updateConflict: boolean
  /** An `adopt` brought in a tree no mark covers (another tree than tip's): the
   *  delivery is never merged by the queue — `ready`, you merge (§3, §15.6). Sticky. */
  unmarked: boolean
  /** The sha DPM merged as (`merged`). */
  merged?: string
  /** The commit the clone was reset to after the merge (`reset`). */
  reset?: string

  // Added by §16 ---------------------------------------------------------------------
  /** R1: the head whose failed jobs you asked to rerun (Retry on `fix-no-change` after a ci fix): the one case
   *  DPM reruns. Cleared by the rerun's result, a call (its failure), and a push. */
  rerunFor?: string
  /** R8: what the previous delivery's merge left in the clone (`carry`): a chain may start at it; `covered`: it was
   *  reviewed there (else the delivery is unmarked). */
  carried?: { tree: string; covered: boolean }
  /** R5: you asked to merge (`command merge`): the queue merges it though autoMerge is off or it is unmarked.
   *  Cleared when new content lands (a commit or an adopt). */
  mergeAsked: boolean
}

// --- next (§10) -------------------------------------------------------------------------

/** What `next` needs beyond the fold. */
export interface Facts {
  quiet: boolean
  /** The clone now. */
  head: string
  tree: string
  /** Per source session. */
  configs: Record<string, DpmConfig & { exists: boolean }>
  rpmEnabled: Record<string, boolean>
  /** This delivery heads its repo's queue. */
  queueHead: boolean
  /** The executors of the scope that write this repo and have run (drafts left out): for the texts only
   *  (§17 R3: a session's next turn takes in its unreported edits only while it is the one writer). */
  writers?: string[]
  /** ms since epoch */
  now: number
  /** §16 R7: the RPM runs of this repo's writers that are live (what makes the clone not quiet), with their
   *  status — for the texts only; `next` does not read it. */
  reviews?: { session: string; status: RunStatus }[]
  /** `local` method only (§7), from the local origin's default branch: it has
   *  commits tip lacks (`behind`), or it contains tip (`merged`, by you). */
  local?: { behind: boolean; merged: boolean }
}

export type WaitReason =
  | 'ended' | 'paused' | 'called' | 'step-running' | 'busy' | 'nothing'
  | 'needs-review' | 'needs-approval' | 'blocked-by-session' | 'checks' | 'queue' | 'ready' | 'blocked'

export type Next =
  | { do: 'wait'; why: WaitReason }
  /** `onto`: the chain starts at a conflict fix's default-branch commit and ends with a merge commit (§5.1). */
  | { do: 'commit'; chain: string[]; config: DpmConfig; onto?: CommitTree }
  | { do: 'push' }
  | { do: 'open-pr' }
  | { do: 'rerun' }
  | { do: 'fix'; why: FixWhy }
  | { do: 'update' }
  | { do: 'merge' }
  | { do: 'reset' }
  | { do: 'call'; why: CallReason }
  | { do: 'end'; why: 'merged' | 'closed' }

/** `coverage(state, facts)` (§4.2): commit, or why not yet. */
export type Coverage =
  | { ok: true; chain: string[]; config: DpmConfig; onto?: CommitTree }
  | { ok: false; why: 'busy' | 'nothing' | 'needs-review' | 'needs-approval' }
  /** The non-delivering sessions in the chain. */
  | { ok: false; why: 'blocked-by-session'; sessions: string[] }
  /** Both call you (§4.2). */
  | { ok: false; why: 'uncovered' | 'no-commit-text' }

// --- notifications, chat lines (§12) ------------------------------------------------------

export type DpmNotifyKind = 'needs-approval' | 'pr-opened' | 'ready' | 'called' | 'merged' | 'closed'

/** DPM's service line in a session's chat (`ChatSystem.dpm`, task 7), built by `core/chatLines.ts`. */
export interface DpmChatLine {
  ws: string
  task: string
  repo: string
  /** The delivery. */
  n: number
  /** The journal entry the line comes from. */
  seq: number
  /** `closed`: the PR was closed on the forge without a merge (T4). */
  kind: 'committed' | 'pr-opened' | 'fix-sent' | 'merged' | 'closed' | 'called'
  /** «committed 2 changes · PR #12», «CI red → fix sent», «merged #12» */
  label: string
  /** The full text the agent received (▾): fix messages. */
  text?: string
}

// --- views (§12), built by `core/view.ts` -----------------------------------------------------

/** `<ws>/dpm-queue.json`: per repo, the queue items (`<task>#<n>`, split at the last `#`) in order. */
export type DpmQueueFile = Record<string, { order: string[]; paused: boolean }>

export interface DeliveryStatus {
  next: Next
  /** One line for the user, with the reason. */
  text: string
}

export interface DeliveryView {
  state: DeliveryState
  status: DeliveryStatus
  /** `coverage` of now; undefined while the working tree equals tip's tree, and once ended. */
  coverage?: Coverage
  /** `coverage` in words: the reason beside Approve and in the Delivery block (T4). */
  coverageText?: string
  journal: Entry[]
  pr?: { number: number; url: string }
  /** The diff target for Approve: tip → working tree. */
  tip: string
  /** §16 R7: the clone's HEAD as DPM last read it (else tip's): Adopt is offered only when it is not tip. */
  head: string
  /** T13: the working tree's git tree as DPM last read it (else tip's): the other end of Approve's diff, passed
   *  back to `approve` so that what is approved is what was shown. */
  tree: string

  // Added by task 4 -----------------------------------------------------------------
  /** The working tree differs from tip's tree. */
  undelivered: boolean
  /** Approve is allowed now (§4.1): open, quiet, something undelivered, and no approval of this tree yet. */
  canApprove: boolean
  /** The approval is of the working tree as it is now: Withdraw is offered (§12). */
  approvalHolds: boolean
  /** The last poll's checks in a few words («checks red: build, test»); pr method with a PR only. */
  checks?: string
}

/** One repo of a scope that has any delivery. */
export interface UnitView {
  ws: string
  task: string
  repo: string
  method: Method
  /** The last delivery's number. */
  n: number
  /** That delivery is not ended. */
  open: boolean
  status: DeliveryStatus
  pr?: { number: number; url: string }
  /** As `DeliveryView.checks` (T4). */
  checks?: string
  /** T14: why it ended, and why it waits for you — the status mark's tone (a failed step is red). */
  ended?: EndReason
  called?: { why: CallReason }
}

/** Every workspace at once, for the scope rows' delivery slot (docs/requirements-scope-row-status.md §3): the
 *  executors with Deliver on, and every open delivery. One read, re-read on the `dpm` event. */
export interface DpmOverview {
  delivering: { session: string; ws: string; task: string }[]
  open: UnitView[]
}

/** `<ws>/dpm-queue.json`, with every open delivery of the workspace. */
export interface QueueView {
  ws: string
  repos: {
    repo: string
    paused: boolean
    /** `<task>#<n>`, in queue order. */
    order: string[]
  }[]
  open: UnitView[]
}
