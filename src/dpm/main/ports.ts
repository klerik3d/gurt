// What DPM requires from the app (docs/requirements-delivery.md §11).
// Interfaces only: the adapters live in src/main/dpmPorts/ (tasks 5–8) and
// kernel.ts assembles them (task 12). DPM never imports app code — everything
// it knows about RPM, sessions, git, the forge and notifications comes through
// here. From RPM it takes only types of src/rpm/core.
//
// `ws`, `task` and `repo` are the same strings everywhere.
import type { ReviewMark, RunStatus, SettledTurn } from '../../rpm/core'
import type { SessionRole } from '../../shared/types'
import type { CommitTree, DpmChatLine, DpmNotifyKind, Method, PrFacts } from '../core'

export interface DpmPorts {
  rpm: RpmPort
  sessions: SessionsPort
  git: GitPort
  forge: ForgePort
  notify: NotifyPort
  store: StorePort
}

// --- RPM ---------------------------------------------------------------------------

export interface RpmPort {
  /** The executor's review marks (`Rpm.marks`). */
  marks(executor: string): ReviewMark[]
  onChange(fn: (e: { executor: string; run: number }) => void): () => void
  /** `rpm.config(executor).enabled`. */
  enabled(executor: string): boolean
  /** `Rpm.owns`: a live run (writers are executors only). */
  live(executor: string): boolean
  /** §16 R7: the executor's last run's status (`Rpm.overview`), for the texts; undefined with no run. */
  status?(executor: string): RunStatus | undefined
  /** RPM's next run on the turn started by the message `key` reviews from these commits (§5.4). Resolves once it is
   *  durable: call it before `send`, so a restart in between keeps it (T7). */
  setBaseOverride(executor: string, key: string, base: { repo: string; commit: string }[]): Promise<void>
}

// --- the session manager -----------------------------------------------------------------

export interface SessionFacts {
  id: string
  ws: string
  task: string
  title: string
  role: SessionRole
  writeRepos: string[]
  state: 'draft' | 'queued' | 'starting' | 'started'
}

/** A session's latest proposal for one repo (`proposalForRepo`). */
export interface RepoProposalTexts {
  commit?: { subject: string; body?: string }
  pr?: { title: string; body?: string }
}

export interface SessionsPort {
  info(id: string): SessionFacts | undefined
  list(): string[]
  /** Executors that write the clone. */
  writers(ws: string, task: string, repo: string): string[]
  onSettled(fn: (t: SettledTurn) => void): () => void
  lastSettled(id: string): SettledTurn | undefined
  /** The last settled turn with `changes` not of RPM's, whatever came after it: what a delivery switched on later
   *  takes (`Dpm.catchUp`). Optional: without it only `lastSettled` counts. */
  lastChanged?(id: string): SettledTurn | undefined
  onDeleted(fn: (id: string) => void): () => void
  /** A draft was copied (Duplicate/Recreate): DPM copies the config. */
  onCopied(fn: (from: string, to: string) => void): () => void
  proposal(id: string, repo: string): RepoProposalTexts | undefined
  checkpointBefore(id: string, turnId: string): { repo: string; commit: string }[] | undefined
  /** The snapshot before the first turn after `afterTurnId` (or the session's first turn). A turn source taken
   *  after the fact (`Dpm.catchUp`) starts there. Optional: without it the source starts at `checkpointBefore`. */
  firstCheckpointAfter?(id: string, afterTurnId?: string): { repo: string; commit: string }[] | undefined
  /** What the user typed to this session: the draft's brief. */
  userPrompts(id: string): string[]
  /** §2: no writer of the clone is starting, mid-turn or has queued prompts. RPM's `live` is combined by the engine. */
  quiet(ws: string, task: string, repo: string): boolean
  onQuiet(fn: (ws: string, task: string, repo: string) => void): () => void
  /** §9: claims the clone hold now if quiet; false = not quiet (fail not-quiet, decide again on onQuiet). */
  hold(ws: string, task: string, repo: string): boolean
  release(ws: string, task: string, repo: string): void
  /** A host message, queued like a typed one (`origin: { dpm: key }`). Idempotent by key. The session
   *  manager PII-masks it on the way out, like every prompt. */
  send(id: string, m: { key: string; text: string; line: DpmChatLine }): Promise<void>
  sent(id: string, key: string): 'queued' | 'taken' | 'unknown'
  /** A new executor copied from `from`, not started. Idempotent by key: a second call returns the same id. */
  draftExecutor(from: string, d: { key: string; title: string; prompt: string }): Promise<string>
  /** DPM's service line in the session's chat. */
  chatLine(id: string, line: DpmChatLine): void
}

// --- host git on the clone (§8) ------------------------------------------------------------

export interface GitPort {
  branchFor(ws: string, task: string): string
  /** §2: the repo's method, from `hostGitAccessForRepo(ws, repo).mode` (`local` → local, `managed`/`ambient`
   *  → pr), or the reason access is `blocked`. Asked before a delivery's `start`, which journals the method. */
  method(ws: string, repo: string): Promise<{ method: Method } | { blocked: string }>
  /** The clone now. `branchRef` is HEAD's symbolic ref, undefined when detached. */
  tree(ws: string, task: string, repo: string): Promise<{ head: string; tree: string; branchRef: string | undefined }>
  treeOf(ws: string, task: string, repo: string, commit: string): Promise<string>
  mergeBase(ws: string, task: string, repo: string, a: string, b: string): Promise<string | undefined>
  /** Read-only: up to `count` commits from `sha` back along first parents, newest first, each with its tree,
   *  parents and message (as stored). The commit probe (§12, T9): the commits a `commit` step made whose result
   *  was not journaled. */
  firstParents(
    ws: string,
    task: string,
    repo: string,
    sha: string,
    count: number
  ): Promise<{ sha: string; tree: string; parents: string[]; message: string }[]>
  /** §5.1: commit-tree each one on the previous, then move the branch ref and the index — unless the
   *  working tree no longer equals `expectTree`. Returns the new shas. */
  commitTrees(
    ws: string,
    task: string,
    repo: string,
    c: { parent: string; commits: { tree: string; message: string; extraParent?: string }[]; expectTree: string }
  ): Promise<string[] | 'tree-moved'>
  /** `<sha>:refs/heads/<branch>` to the RepoConfig URL; `lease` = the last pushed sha (force-with-lease). */
  push(ws: string, task: string, repo: string, sha: string, lease?: string): Promise<'ok' | 'rejected'>
  /** Read-only: `refs/heads/<branch>` on the RepoConfig URL (`ls-remote`), undefined when it does not exist.
   *  The push probe (§12): a push whose result was not journaled happened iff this is the step's sha. */
  remoteHead(ws: string, task: string, repo: string): Promise<string | undefined>
  /** Into `refs/remotes/origin/<default>` of the clone. `branch`: the default branch's name (`ls-remote --symref`),
   *  for the fix(conflict) message and the local update's merge commit (T10). */
  fetchDefault(ws: string, task: string, repo: string): Promise<CommitTree & { branch: string }>
  /** §5.4 update: fetch `refs/heads/<branch>` from the RepoConfig URL into the clone's object store, moving no ref.
   *  Its commit and tree; undefined when the remote branch is gone. */
  fetchBranch(ws: string, task: string, repo: string): Promise<CommitTree | undefined>
  /** Under a hold: branch ref, index and working tree from the clone's HEAD to `to` (§8). `to` must already be in
   *  the clone's objects (`fetchBranch`, or a local `mergeTree` commit); it fetches nothing. */
  fastForward(ws: string, task: string, repo: string, to: string): Promise<'ok' | 'tree-moved'>
  /** Under a hold: the branch ref and the index to `to` (the merge commit). `ok`: the clone's HEAD had `to`'s
   *  tree, and the working tree is left as it is. Otherwise (§16 R4, R8) the clone's own changes beyond `base`
   *  (the merged PR head) are carried onto `to` with a three-way merge, so the merge's other content (a newer
   *  default branch) is never undone; `from`, the working tree before; `tree`, after; `carried: false` when they
   *  could not be (no `base` in the clone, a conflict, an old git) and the working tree is left as it was. */
  resetSoft(ws: string, task: string, repo: string, to: string, base?: string): Promise<'ok' | { from: string; tree: string; carried: boolean }>
  /** §7 local update (T10): a commit object of `tree` with `parents`, published into the clone's object store.
   *  It moves no ref and reads no working tree (`commitTrees` needs working tree = tree; a merge commit of the
   *  default branch is not). The identity is the one `commitTrees` uses. */
  commitTree(ws: string, task: string, repo: string, c: { tree: string; parents: string[]; message: string }): Promise<string>
  /** `local` method: fast-forward the local origin's default branch to `sha`. */
  localMerge(ws: string, task: string, repo: string, sha: string): Promise<'ok' | 'behind'>
  /** `git merge-tree --write-tree` of `ours` (default: HEAD, on the task branch) and `onto`; the result's objects
   *  are published. `ours` (T10): the forge update's check, the pushed sha. */
  mergeTree(ws: string, task: string, repo: string, onto: string, ours?: string): Promise<{ tree: string } | 'conflict' | 'unsupported'>
  /** `local` method: the default branch contains `sha` (merged by you). */
  defaultContains(ws: string, task: string, repo: string, sha: string): Promise<boolean>
}

// --- the forge (§5.3, §5.4, §6) --------------------------------------------------------------

/** What a forge call throws (§11). `retry` set: auth or rate limit — the engine retries with
 *  backoff and does not call you. Otherwise it journals `fail { reason: 'forge' }` and calls `forge-failed`. */
export interface ForgeError extends Error {
  /** A short tail of the output. */
  tail: string
  retry?: 'auth' | 'rate-limit'
}

export interface ForgePort {
  defaultBranch(ws: string, repo: string): Promise<string>
  /** A PR with this head (the open-pr probe, §5.3: an open one is reused). */
  findPr(ws: string, repo: string, head: string): Promise<{ number: number; url: string; state: PrFacts['state'] } | undefined>
  openPr(
    ws: string,
    repo: string,
    p: { head: string; base: string; title: string; body: string; draft: boolean }
  ): Promise<{ number: number; url: string }>
  view(ws: string, repo: string, n: number): Promise<PrFacts>
  /** The failed jobs' log tail, ≤ maxChars in all. */
  failedLogs(ws: string, repo: string, runs: number[], maxChars: number): Promise<string>
  rerunFailed(ws: string, repo: string, run: number): Promise<void>
  updateBranch(ws: string, repo: string, n: number, expectedHead: string): Promise<'ok' | 'conflict'>
  merge(ws: string, repo: string, n: number, sha: string): Promise<{ sha: string } | 'no-rights' | 'refused'>
}

// --- notifications, store ------------------------------------------------------------------------

export interface NotifyPort {
  notify(n: { ws: string; task: string; repo: string; sessionId?: string; kind: DpmNotifyKind; text: string }): void
  /** A delivery ended (`end` in the journal), whether or not a line was shown:
   *  the site of the host's `pr.merged` event (docs/requirements-agent-events.md §4). */
  ended?(n: { ws: string; task: string; repo: string; why: 'merged' | 'closed'; method: Method; pr?: { number: number; url: string } }): void
}

export interface StorePort {
  /** The scope's DPM directory: `<gurtRoot>/<ws>/<task>/dpm`. Renaming and archiving the scope move it. */
  dir(ws: string, task: string): string
  /** The workspace directory (`dpm-queue.json`). */
  wsDir(ws: string): string
}
