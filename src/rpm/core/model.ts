// RPM — the model and the journal (requirements: t3v2 §2, §3.2, §9, §10.2;
// t1v6 §1–6). Types only, plus the defaults: the logic over them (move, fold,
// next, view, the texts) lives next to this file and is exported through
// ./index.ts.
//
// Pure TypeScript: no Node, no DOM. rpm/main, rpm/ui, src/shared (type-only)
// and the tests import it — always through src/rpm/core/index.ts.

import type { ZodType } from 'zod'

// --- findings -------------------------------------------------------------------

export type Severity = 'blocker' | 'major' | 'minor' | 'nit'

export type FindingState =
  | 'open' | 'must' | 'defer'             // the executor's move
  | 'fixed' | 'contested' | 'documented'  // the reviewer's move
  | 'disputed' | 'cant'                   // your move
  | 'closed' | 'rejected' | 'deferred'    // final

export type Actor = 'you' | 'rpm' | 'executor' | 'reviewer' | 'check'

/** Whose move a finding waits for; `none` = final. */
export type Owner = 'you' | 'executor' | 'reviewer' | 'none'

export interface Finding {
  /** F1, F2… numbered through the run. */
  id: string
  /** Current severity; the original one is in the history. */
  severity: Severity
  /** `<repo>/<path>` */
  file?: string
  line?: number
  claim: string
  scenario: string
  state: FindingState
  /** Where a refusal sends the finding back to. */
  back: 'open' | 'must'
  attempts: number
  /** Review number R<n> the finding was raised in. */
  raisedIn: number
}

/** A finding as the reviewer submits it — RPM assigns the id. */
export interface NewFinding {
  severity: Severity
  file?: string
  line?: number
  claim: string
  scenario: string
}

/** The executor's answers (`reply_findings`). */
export type ReplyAct = 'fixed' | 'contested' | 'cant' | 'documented'

/** A move on a finding (t1v6 §1–2): the executor's act, the reviewer's yes/no, your verdict. */
export type Act =
  | ReplyAct                                // executor
  | { verify: boolean }                     // reviewer: yes / no
  | { verdict: 'must' | 'reject' | 'defer' } // you

// --- config ---------------------------------------------------------------------

export interface RpmConfig {
  enabled: boolean
  /** Client + its OptionBlock values. `agent: ''` = not chosen yet: the UI
   *  offers a client other than the executor's (t2v3 A). */
  reviewer: { agent: string; options: Record<string, string | boolean> }
  /** Default 'major'. */
  threshold: Severity
  /** 1..5, default 2. */
  attempts: number
  /** 1|2|3|5|10, default 3 — reviews before you are called. */
  reviews: number
  /** After every review: go on, or call you (`review-held`, requirements-rpm-review-entry §5.3).
   *  Default 'continue'. */
  afterReview: 'continue' | 'hold'
}

/** A change to the settings (`setConfig`). A reviewer of the same client lays
 *  its options over the stored ones — a pick sends only its own option — unless
 *  `replaceOptions`: then its options are the whole set (a preset's, where `{}`
 *  is the client's own defaults). The flag is not part of the settings. */
export type RpmConfigPatch = Partial<RpmConfig> & { replaceOptions?: boolean }

/** The defaults of every new session — nothing is inherited (t3v2 §6.1). */
export const DEFAULT_CONFIG: RpmConfig = {
  enabled: false,
  reviewer: { agent: '', options: {} },
  threshold: 'major',
  attempts: 2,
  reviews: 3,
  afterReview: 'continue'
}

/** Red checks in a row before you are called (rule 3б). Not a setting. */
export const CHECK_RED_LIMIT = 3

// --- trees, check, files ----------------------------------------------------------

/** One write repo's working tree: HEAD and `git write-tree` of a temporary index. */
export interface RepoTree {
  repo: string
  head: string
  tree: string
}

/** sha256 of RepoTree[] sorted by repo. */
export type TreeId = string

export interface FileChange {
  path: string
  status: 'A' | 'M' | 'D' | 'R'
}

export interface CheckRun {
  repo: string
  command: string
  code: number
  /** From the command's start (its 20-minute timeout counts from there), not from the step's. */
  ms: number
  tail: string[]
  timedOut?: boolean
  /** How long the command waited for the machine's resources before it started (the resource broker). */
  waitedMs?: number
}

/** A check waiting for the machine (docs/requirements-docker-resources.md): its place in the
 *  broker's queue and what holds the resources. CPU in cores, memory in bytes. */
export interface CheckWait {
  /** 1 = next. */
  position: number
  /** Checks waiting in all. */
  queued: number
  /** ISO: when it began to wait. */
  since: string
  /** The resource that is short. */
  short: 'cpu' | 'memory'
  /** What holds the resources, the largest first: a session's title, and whether its load is a check
   *  (a granted lease) or its agent's own work. */
  holders: { label: string; kind: 'check' | 'agent'; cpu: number; mem: number }[]
  /** In use now (with what granted checks still add), the budget, and what this check needs. */
  used: { cpu: number; mem: number }
  /** Undefined while the machine is not measured yet: then one check runs at a time. */
  budget?: { cpu: number; mem: number }
  need: { cpu: number; mem: number }
}

/**
 * A check step as you follow it — the Review tab's status and the check line in the executor's
 * chat: waiting for the machine, running (with the output so far), or done. Built by the engine
 * from what the check port reports and, once done, from the journal; never journaled itself.
 */
export interface CheckProgress {
  state: 'waiting' | 'running' | 'passed' | 'failed' | 'skipped' | 'stopped' | 'error'
  /** ISO: the step began. */
  since: string
  /** ISO: the step ended (done states). */
  ended?: string
  /** The commands of the step, in order. */
  commands: { repo: string; command: string }[]
  /** Waiting: the place in the queue. */
  wait?: CheckWait
  /** Running: the command now and when it started. */
  current?: { repo: string; command: string; since: string }
  /** Running: the last lines so far (an unfinished line included). Done: the failing run's tail,
   *  else the last run's. */
  tail?: string[]
  /** The commands that finished, in order. */
  runs: Omit<CheckRun, 'tail'>[]
  /** stopped / error: why. */
  detail?: string
}

// --- the journal -------------------------------------------------------------------

export type TurnOutcome = 'changes' | 'no_changes' | 'blocked' | 'incomplete' | 'failed' | 'cancelled'

/** A classified executor/reviewer turn (t3v2 §4.1). A port type: rpm/main re-exports it from ports.ts;
 *  it lives here so src/shared can import it without the node-side rpm/main (task 8). */
export interface SettledTurn {
  sessionId: string
  /** `<sessionId>:<n>`, numbers are never reused. */
  turnId: string
  /** `dpm`: started by a message of DPM's (docs/requirements-delivery.md §5.4); RPM treats it like a turn of yours. */
  origin: 'user' | 'rpm' | 'dpm' | 'other'
  /** When the turn was started by a `send` message (RPM's or DPM's). */
  key?: string
  /** limited: the turn was cut by a plan limit and will continue by itself — not a boundary. */
  outcome: TurnOutcome | 'limited'
  /** blocked: the reason from `complete`. */
  reason?: string
  /** Accepted RPM tool calls of the turn, in order (§5). */
  tools: { name: string; payload: unknown }[]
}

export type CallReason =
  | 'findings' | 'idle-executor' | 'budget' | 'check-unchanged' | 'check-red'
  | 'executor-failed' | 'executor-blocked' | 'reviewer-failed' | 'check-error'
  /** Hold after a review (requirements-rpm-review-entry §5.3): lifted only by resume, stop, or `afterReview: 'continue'`. */
  | 'review-held'
  /** A review entry's base is no longer in the branch's history (a rebase dropped it, §11): re-base or stop. */
  | 'base-moved'

/** Why a step produced no result. */
export type FailReason = 'reviewer-failed' | 'reviewer-gone' | 'check-error' | 'interrupted'

/** The "what next" rule (t1v6 §4) that started a step. */
export type RuleId = '2' | '3в' | '6' | '9' | 'rerun'

export type StepWhat = 'check' | 'review' | 'executor'

/** `rebase` (requirements-rpm-review-entry §11) is taken by `Rpm.command` but journaled as a `base` entry,
 *  never as a `command`: the new bases are what the run needs to fold. */
export type RpmCommand = 'pause' | 'resume' | 'stop' | 'rerun-check' | 'rerun-review' | 'skip-check' | 'rebase'

export type EndReason = 'stopped' | 'disabled' | 'deleted' | 'archived'

export type VerdictTo = 'must' | 'reject' | 'defer'

/** What a turn ran on, as its session reported it when the turn settled: the
 *  client (agent instance id) and the names of its model and effort. */
export interface RanOn {
  agent: string
  model?: string
  effort?: string
}

/** Where a run's base commit came from (requirements-rpm-review-entry §4.1, §6.3). */
export type BaseFrom =
  | 'checkpoint'      // a snapshot before a turn: the session's first after its last mark, on the same HEAD, else the opening turn's (turn entry; requirements-delivery §17)
  | 'mark'            // the previous run's mark (turn entry)
  | 'head'            // HEAD now (turn entry, nothing better)
  | 'default-branch'  // merge-base(origin/<default>, HEAD) (review entry)
  | 'pr-base'         // merge-base(origin/<PR base>, HEAD) (review entry, phase 2)
  | 'empty'           // an unborn repo: the empty tree

/** One write repo's base in `start`: the commit the run diffs against, and where it came from. */
export interface RunBase {
  repo: string
  /** A commit, or the empty tree's id for an unborn repo (`from: 'empty'`). */
  commit: string
  /** Absent in journals written before the review entry. */
  from?: BaseFrom
  /** The ref the merge-base was taken with, e.g. `origin/main`. */
  ref?: string
}

/** The pull request a review-entry run belongs to (requirements-rpm-review-entry §4.1). Read by the PR
 *  field (phase 2); `start.pr` carries it, and publishing (§8.2) posts to it. */
export interface PrRef {
  /** The write repo the PR belongs to. */
  repo: string
  /** e.g. github.com */
  host: string
  owner: string
  name: string
  number: number
  url: string
  title: string
  /** baseRefName when read. */
  base: string
  /** headRefName when read. */
  head: string
  /** The PR's head commit when read. */
  headOid?: string
}

/** One unresolved review thread of a PR, as `ForgePort.reviewThreads` keeps it (requirements-rpm-review-entry
 *  §8.3): not resolved, not outdated, opened by a human. A review's own body that requested changes has no
 *  `path`. `comments[0]` opened it; the rest are the replies, in order. */
export interface ImportedThread {
  /** The file in the PR's repository; absent for a review body. */
  path?: string
  /** A line of the PR's head. */
  line?: number
  /** A thread on a deleted line: its line in the base, which is no line of the head (no `line` then). */
  baseLine?: number
  comments: { author: string; body: string; url: string }[]
}

/** A finding the `import` entry brings in: where on GitHub it came from, and who opened it. `replies`: the
 *  thread's later comments, as `@author: text` lines. */
export type ImportedFinding = NewFinding & { id: string; origin: { url: string; author: string; replies?: string[] } }

/** The most threads one import takes (§8.3): past that, none — the start line says so. */
export const IMPORT_MAX = 50

/** One full read of a PR (requirements-rpm-review-entry §4.1): what `ForgePort.readPr` returns at the start.
 *  The description goes into `start.goal`; `start.pr` keeps only the `PrRef` part. */
export interface PrRead extends PrRef {
  /** The PR's description, as its author wrote it ('' when none). */
  body: string
  /** ISO. */
  readAt: string
}

/** The body of each journal entry, by kind. */
export type EntryBody =
  | {
      kind: 'start'
      /** Not in t3v2 §2.1: the journal names its own executor and run so that
       *  fold/view need nothing but the entries (rpm-contract-changes.md, task 2). */
      executor: string
      run: number
      /** The turn that opened the run. Absent for a review entry. */
      turnId?: string
      /** Absent in journals written before the review entry = 'turn'. */
      origin?: 'turn' | 'manual'
      /** Review entry only: the user's first message, then the PR's title and description (phase 2), as
       *  the prompts show it. */
      goal?: string
      /** Review entry only: the pull request (phase 2). */
      pr?: PrRef
      /** Review entry only: the draft's entry id (`entry.json`), so a restart never opens it twice. */
      entry?: string
      base: RunBase[]
      config: RpmConfig
    } // by rpm
  | {
      kind: 'step'
      step: number
      what: StepWhat
      rule: RuleId
      tree: TreeId
      full?: boolean
      items?: string[]
      /** `<executor>:<run>:<step>` — idempotent in every port. */
      key: string
      session?: string
    } // by rpm, BEFORE the effect
  | {
      kind: 'check'
      step: number
      tree: TreeId
      ok: boolean
      runs: CheckRun[]
      /** You skipped this check (`skip-check`): nothing ran, `ok` is true, `runs`
       *  name the commands (code 0, no tail). The tree counts as checked until it changes. */
      skipped?: true
    } // by check; tree = after the check. Skipped: by rpm, tree = when you skipped
  | {
      kind: 'review'
      step: number
      tree: TreeId
      full: boolean
      findings: (NewFinding & { id: string })[]
      verify: { id: string; accept: boolean; comment: string }[]
      /** The reviewer's client, model and effort. */
      ran?: RanOn
    } // by reviewer
  | {
      kind: 'turn'
      /** No step = a turn you started, not RPM (t3v2 §6.3). */
      step?: number
      turnId: string
      origin: 'rpm' | 'user'
      tree: TreeId
      outcome: TurnOutcome
      reason?: string
      replies: { id: string; act: ReplyAct; comment: string }[]
      /** The executor's client, model and effort. */
      ran?: RanOn
    } // by executor
  | { kind: 'fail'; step: number; reason: FailReason; detail: string } // by rpm: the step gave no result
  | { kind: 'verdict'; id: string; to: VerdictTo } // by you
  | { kind: 'severity'; id: string; to: Severity } // by you
  | { kind: 'note'; text: string } // by you, to the executor on its turn
  | { kind: 'config'; patch: Partial<RpmConfig> } // by you
  | { kind: 'command'; cmd: RpmCommand } // by you
  | { kind: 'call'; why: CallReason } // by rpm: you are called
  /** Re-base (requirements-rpm-review-entry §11): the run's bases recomputed on your `rebase`. Replaces
   *  `run.base`; the next review is full. */
  | { kind: 'base'; base: RunBase[] } // by you
  /** Publishing findings to the PR as a GitHub review (§8.2): the intent, BEFORE the effect. Not an
   *  answer: it lifts no call and changes no finding. `pr` = the PR's url. */
  | { kind: 'publish'; key: string; pr: string; findings: string[] } // by you
  /** The PR's open human review threads, imported as findings the user requires (requirements-rpm-review-entry
   *  §4.4, §8.3), right after `start`. Each enters as `must`, tracked whatever the threshold. Written once per run
   *  with a PR, findings or none: `comment` says why none (a failed read, over the cap, a restart). */
  | { kind: 'import'; source: { pr: string; fetchedAt: string }; findings: ImportedFinding[] } // by rpm
  /** The publish's result. `unknown`: gurt restarted while publishing, the post may or may not exist. */
  | { kind: 'published'; key: string; url?: string; inline: number; inBody: number; error?: string; unknown?: true } // by rpm
  | { kind: 'mark'; mark: ReviewMark } // by rpm: the end, passed
  | { kind: 'end'; why: EndReason } // by rpm: the end, not passed

export interface EntryHead {
  seq: number
  at: string
  by: Actor
  comment?: string
}

/** One line of `runs/<n>.jsonl`. */
export type Entry = EntryHead & EntryBody

export type EntryKind = Entry['kind']
export type EntryOf<K extends EntryKind> = Extract<Entry, { kind: K }>

/** An entry before the journal stamps `seq` and `at`. */
export type NewEntry = { by: Actor; comment?: string } & EntryBody

// --- the fold and "what next" ---------------------------------------------------------

/** What `next` needs beyond the fold: the tree now and the check commands now. */
export interface Facts {
  tree: TreeId
  /** From RepoConfig.check of the executor's write repos, now. */
  checks: { repo: string; command: string }[]
}

export type Next =
  | { do: 'wait'; why: 'paused' | 'called' | 'step-running' }
  | { do: 'check' }
  | { do: 'fix-check' }                                // 3в
  | { do: 'call'; why: CallReason }                    // 3а, 3б, 4, 5, 8
  | { do: 'review'; full: boolean; verify: string[] }  // 6
  | { do: 'mark' }                                     // 7
  | { do: 'executor'; items: string[] }                // 9

/** The step in progress (a `step` entry without a result yet). */
export interface RunningStep {
  step: number
  what: StepWhat
  key: string
  session?: string
  items?: string[]
  full?: boolean
  /** The tree when the step began (task 3: rule 5 compares the executor's turn with it). */
  tree: TreeId
  /** Task 9: true for a `rerun` step, so a restart that interrupts it asks for the rerun again. */
  rerun?: true
}

/** The fold of one run's journal — internal to RPM. Task 3 may add fields,
 *  never rename them. */
export interface RunState {
  executor: string
  run: number
  base: RunBase[]
  /** The current config: the start snapshot with every `config` patch applied. */
  config: RpmConfig
  findings: Finding[]
  step?: RunningStep
  lastStep: number
  paused: boolean
  called?: CallReason
  ended?: 'passed' | EndReason
  lastCheck?: { tree: TreeId; ok: boolean; skipped?: true; commands: { repo: string; command: string }[]; step: number; seq: number }
  /** n = review number R<n>. `stale`: your re-base (a `base` entry) came after it — the diff it judged is not the
   *  run's any more, so the next review is full, whatever the tree; `tree` stays what that review saw. */
  lastReview?: { tree: TreeId; n: number; stale?: true }
  /** Reviews in the whole run. */
  reviews: number
  /** Counters since your last entry (rules 3а, 3б, 5, 8). */
  sinceYou: { reviews: number; redChecks: number }
  /** replies = how many replies the turn carried. */
  lastTurn?: {
    tree: TreeId
    replies: number
    step?: number
    seq: number
    /** Tree when the RPM step of this turn began; none for your turns. */
    before?: TreeId
    /** The step carried only findings below the threshold: doing nothing on
     *  them is not idle (rule 5). */
    optional?: true
  }
  /** Notes waiting for the executor's next RPM message. */
  pendingNotes: string[]
  rerun?: 'check' | 'review'
  /** You asked to skip the check (`skip-check`) and no skipped `check` is written yet: at the next
   *  boundary whose check is confirmed stopped, the engine writes one on the tree as it is then. */
  skipCheck?: true
  /** seq of entries that were not allowed and changed nothing (or, for a
   *  review/turn, carried at least one move that was not allowed). */
  ignored: number[]
  // --- added by task 3 -----------------------------------------------------------
  /** Each move that was not allowed: the entry and the finding. */
  ignoredMoves: { seq: number; id: string }[]
  /** Ids of findings that have your verdict — tracked whatever the threshold. */
  decided: string[]
  /** seq of your last entry (`by: 'you'` but not `config`, or `turn { origin: 'user' }`); 0 = none yet. */
  lastYou: number
  /** The last step gave no usable result (a `fail`, a failed/blocked RPM turn):
   *  `next` calls you with this reason. Cleared by your entry or the next step. */
  failed?: CallReason
  /** Findings that were stuck with you (disputed/cant) and that your verdict
   *  sent back to the executor (must/defer), not yet carried by an executor
   *  step: rule 6 waits for them (t1v6 §1 "остальные ждут", §7 run в). */
  fresh: string[]
  /** Findings an executor step has carried at least once. A finding below the
   *  threshold that no step carried yet gets one step of its own before the
   *  mark (rule 7); after that it never holds the run (t1v6 §4). */
  sent: string[]
  // --- added by task 4 -----------------------------------------------------------
  /** Per finding id: every transition and severity change with its comment
   *  (t3v2 §10.1). `chat` is not filled by the fold. The texts for the models
   *  take only `RunState`, and they show this history. */
  history: Record<string, HistoryItem[]>
  // --- added by the review entry (requirements-rpm-review-entry §4.2) --------------
  /** The review entry's goal (`start.goal`). */
  goal?: string
  /** The run was opened by a review entry, not by a turn. */
  manual?: true
  /** An RPM executor step has been journaled in this run, so the goal has gone
   *  to the executor (§7.2). Your own turns do not set it. */
  briefed?: true
  /** Review entry only: the pull request (`start.pr`). */
  pr?: PrRef
  /** R<n> of the last review a `review-held` call was made for, or that was already
   *  made when the hold was switched on (§5.3): rule 4½ holds the reviews after it. */
  heldAt?: number
  /** Publish keys without a `published` result (§8.2, §10). */
  publishing?: string[]
}

// --- what the models see ----------------------------------------------------------------

/** Input of `reviewerPrompt(run, input)` beyond the fold (t4v1 task 4). Not
 *  spelled out in t3v2 — added by task 2. */
export interface ReviewerInput {
  /** What the user typed to the executor: the task. */
  task: string[]
  /** base → now, per write repo. */
  diffs: { repo: string; text: string; truncated: boolean; files: FileChange[] }[]
  /** The last check, or none configured. */
  check: { ok: boolean; runs: CheckRun[]; skipped?: true } | 'not-configured'
  /** Items to verify. */
  verify: string[]
  full: boolean
  /** A review entry (requirements-rpm-review-entry §7.1): what each repo's diff is against, so a whole
   *  branch is not taken for one edit. `ref` absent = an unborn repo (the empty tree). */
  against?: { repo: string; head: string; ref?: string; commit: string }[]
}

export type RpmToolName = 'submit_review' | 'reply_findings'

/** A model tool as gurtServer registers it; task 4 builds them (`rpmToolSchemas`). */
export interface RpmToolDef {
  name: RpmToolName
  description: string
  schema: ZodType
}

// --- the view (IPC) ------------------------------------------------------------------------

export interface ChatRef {
  sessionId: string
  entryId: number
}

export interface HistoryItem {
  seq: number
  at: string
  by: Actor
  review?: number
  from?: FindingState
  to?: FindingState
  severity?: { from: Severity; to: Severity }
  comment?: string
  ignored?: true
  chat?: ChatRef
}

export type RpmFinding = Finding & { tracked: boolean; owner: Owner; history: HistoryItem[] }

export type RunStatus = (
  | { phase: 'check'; repos: string[]; check?: CheckProgress }
  | { phase: 'fix-check'; try: number; of: typeof CHECK_RED_LIMIT }
  | { phase: 'review'; review: number; full: boolean; items: number; session: string; waitingPlan?: string }
  | { phase: 'executor'; items: number }
  | { phase: 'called'; why: CallReason; items: string[]; review?: number }
  | { phase: 'paused' }
  | { phase: 'passed'; files: number }
  | { phase: 'ended'; why: EndReason }
) & { reviewsSinceYou: number; lastCheck?: { ok: boolean; skipped?: true; redStreak: number } }

export interface RpmState {
  executor: string
  run: number
  live: boolean
  status: RunStatus
  config: RpmConfig
  findings: RpmFinding[]
  counts: { you: number; executor: number; reviewer: number; final: number; below: number; all: number }
  journal: Entry[]
  mark?: ReviewMark
  /** Review entry only: the pull request (`start.pr`). */
  pr?: PrRef
  /** The last publish to the PR (§8.2): pending until its `published`, then its result. */
  publish?: PublishState
}

/** One publish to the PR as the view shows it. */
export interface PublishState {
  /** No `published` yet. */
  pending: boolean
  findings: number
  url?: string
  error?: string
  /** gurt restarted while publishing: the post may exist or not. */
  unknown?: true
  inline?: number
  inBody?: number
}

/** One executor in `rpmOverview`: what the scope row's review slot needs,
 *  for every executor at once, without reading each run in full. */
export interface RpmBrief {
  executor: string
  /** The executor's settings say RPM is on (a draft's too). */
  enabled: boolean
  /** The last run is not over. Turning RPM off ends a run only at its next
   *  boundary, so a run can still be live while `enabled` is already false. */
  live: boolean
  /** The last run's status, as `rpmState` gives it; none = no run yet. */
  status?: RunStatus
}

export interface RunSummary {
  run: number
  startedAt: string
  result: 'live' | 'passed' | 'ended'
  findings: number
  reviews: number
}

// --- the review mark (t3v2 §9) --------------------------------------------------------------

export interface ReviewMark {
  executor: string
  run: number
  at: string
  tree: TreeId
  /** Changes base → the marked tree. */
  repos: { repo: string; base: string; head: string; tree: string; files: FileChange[] }[]
  reviews: number
  findings: { closed: number; rejected: number; deferred: number; below: number }
}

// --- the handoff line in chat (t3v2 §10.2) -----------------------------------------------------

export interface RpmChatLine {
  executor: string
  run: number
  /** The journal entry the line comes from. */
  seq: number
  from: 'reviewer' | 'executor' | 'you' | 'check' | 'rpm'
  /** R<n> for the reviewer. */
  review?: number
  to: 'executor' | 'reviewer' | 'you' | 'gurt'
  /** «F1 fixed», «F2 contested», «F7 can't» */
  items: { id: string; label: string }[]
  /** «+2 below threshold», «new F8» */
  more?: string
  /** The full text the agent received (▾). */
  text?: string
  kind: 'handoff' | 'check-red' | 'passed' | 'note-queued' | 'start' | 'check'
  /** `check`: the step's progress, patched into the line as it goes (waiting → running → done). */
  check?: CheckProgress
}

// --- the review entry (requirements-rpm-review-entry §6.4) ---------------------------------

/** A draft executor's entry choice, `<store>/<executor>/entry.json`: how its
 *  first message is used. Not part of `RpmConfig`: it concerns one start, once. */
export interface EntryChoice {
  /** Random; written into `start.entry`. */
  id: string
  /** 'fix' = today: the first message is the executor's task. 'review' = it is
   *  the review's goal, and the run opens when the session starts. */
  start: 'fix' | 'review'
  /** The PR field, as typed: a URL or `#123` (phase 2). Absent or empty = no PR. Read once, at the start. */
  pr?: string
  /** ISO: the run has opened, or no run will. */
  consumed?: string
}
