// What RPM requires from the app (t3v2 §4). Interfaces only: the adapters live
// in src/main/rpmPorts/ and kernel.ts assembles them. RPM never imports app
// code — everything it knows about sessions, git, containers and
// notifications comes through here.
import type { SessionRole } from '../../shared/types'
import type { CallReason, CheckRun, CheckWait, FileChange, ImportedThread, PrRead, PrRef, PublishComment, RanOn, RepoTree, RpmChatLine, SettledTurn } from '../core'

export interface RpmPorts {
  sessions: SessionsPort
  git: GitPort
  check: CheckPort
  notify: NotifyPort
  store: StorePort
  /** The forge, through the github MCP server (requirements-rpm-review-entry §8). Optional: without it
   *  a review entry diffs against the local `origin/<branch>` as it is. */
  forge?: ForgePort
}

// --- §4.1 SessionsPort — the session manager -------------------------------------

export interface SessionFacts {
  id: string
  ws: string
  task: string
  title: string
  role: SessionRole
  agent: string
  writeRepos: string[]
  state: 'draft' | 'queued' | 'starting' | 'started'
  /** The session's account sits on a plan limit until then (ISO). */
  planHoldUntil?: string
  /** An RPM reviewer: its executor and the step key it was created for (task 8: `submit_review` finds its run by it). */
  reviewerOf?: { executor: string; key: string }
  /** The draft's first message (`SessionInfo.startPrompt`): a review entry's goal (requirements-rpm-review-entry §3). */
  startPrompt?: string
}

/** Lives in rpm/core (task 8) so src/shared can take it without pulling node-side rpm/main into the renderer's typecheck. */
export type { SettledTurn } from '../core'

export interface SessionsPort {
  info(id: string): SessionFacts | undefined
  /** Ids of every session (task 8: `Rpm.load` reads the journals of every executor). */
  list(): string[]
  /** What the user typed to this session after turn `afterTurnId` (or from the start): the reviewer's task. */
  userPrompts(id: string, afterTurnId?: string): string[]
  /** The write repos' snapshot before the user message that started this turn (checkpoint): a commit per repo.
   *  No snapshot — undefined. */
  checkpointBefore(id: string, turnId: string): { repo: string; commit: string }[] | undefined
  /** The snapshot before the first turn after `afterTurnId` (or the session's first turn); undefined when
   *  there is none. A run opened after the fact (`Rpm.catchUp`) reviews from there. Optional: a port may not
   *  know — then the run starts at `checkpointBefore` of its turn, as a live one does. */
  firstCheckpointAfter?(id: string, afterTurnId?: string): { repo: string; commit: string }[] | undefined

  /** The client, model and effort the session runs on now (what its Config tab shows); recorded with
   *  each review and executor turn. Undefined when the session reports none. Optional: a port may not know. */
  ranOn?(id: string): RanOn | undefined
  /** A logical turn (prompt + its nudge) ended and is classified. Written to disk first (`lastSettled`),
   *  then delivered. Only for executors and reviewers. */
  onSettled(fn: (t: SettledTurn) => void): () => void
  /** The last classified turn: on load RPM replays a turn it did not get to record. */
  lastSettled(id: string): SettledTurn | undefined
  /** The last settled turn with `changes` that was not RPM's own, whatever turns without changes came after it:
   *  what a review switched on later takes (`Rpm.catchUp`). Optional: without it only `lastSettled` counts. */
  lastChanged?(id: string): SettledTurn | undefined
  onDeleted(fn: (id: string) => void): () => void
  /** A draft was copied (Duplicate/Recreate): RPM copies the config. */
  onCopied(fn: (from: string, to: string) => void): () => void
  /** A review-entry executor started without running its first message (requirements-rpm-review-entry §6.2):
   *  RPM opens the run. Emitted after the started session is on disk. */
  onEntry(fn: (sessionId: string) => void): () => void

  /** A host message to the executor. Queued like a typed one, not a user action.
   *  Shows in chat as `line`. Idempotent by key. */
  send(id: string, m: { key: string; text: string; line: RpmChatLine }): Promise<void>
  /** Where the message with this key is: queued, taken into a turn (it may have reached the agent), or unknown. */
  sent(id: string, key: string): 'queued' | 'taken' | 'unknown'
  /** Cancel the running turn. The host does it, not the user. */
  cancelTurn(id: string): Promise<void>
  /** Create and start a reviewer at once. Idempotent by key: a second call returns the same id. */
  createReviewer(r: {
    key: string
    executor: string
    agent: string
    options: Record<string, string | boolean>
    title: string
    prompt: string
    line: RpmChatLine
  }): Promise<string>
  /** Stop the session's container; the session stays (a reviewer after its turn). */
  stopContainer(id: string): Promise<void>
  /** Keep the executor's write clones held by it, even while its container is stopped. */
  hold(executor: string): void
  release(executor: string): void
  /** Keep the container alive (a step is running) or let it go to the usual idle. */
  keepAlive(executor: string, on: boolean): void
  /** RPM's service line in the session's chat; written to its log. Returns the entry id. */
  chatLine(id: string, line: RpmChatLine): number | undefined
  /** Replace the RPM line `entryId` (one `chatLine` gave) with `line` of the same journal entry: the check
   *  line as its step goes on (waiting → running → done). Written to the log as a patch. Optional: without
   *  it the line keeps what it said first. */
  patchChatLine?(id: string, entryId: number, line: RpmChatLine): void
  /** Task 11: RPM's lines in the session's chat log (`ChatSystem.rpm`, from `send`, `createReviewer`,
   *  `chatLine`) with their entry ids — what `HistoryItem.chat` points at (t3v2 §3.2). `items` = the
   *  finding ids the line names: one journal entry can give several lines (a turn: to the reviewer, to you). */
  chatRefs(id: string): { executor: string; run: number; seq: number; items: string[]; entryId: number }[]
}

// --- §4.2 GitPort, CheckPort, NotifyPort, StorePort -------------------------------

export interface GitPort {
  branchFor(ws: string, task: string): string
  trees(ws: string, task: string, repos: string[]): Promise<RepoTree[]>
  /** The branch `origin/HEAD` points at in the clone, else `main` (requirements-rpm-review-entry §6.3). */
  defaultBranch(ws: string, task: string, repo: string): Promise<string>
  /**
   * The review entry's base (§6.3): `merge-base origin/<branch> HEAD`. An unborn HEAD gives the empty
   * tree (`empty: true`, its id in `commit`); a missing `origin/<branch>` or no common history, an error.
   */
  mergeBase(ws: string, task: string, repo: string, branch: string): Promise<{ commit: string; empty?: true } | { error: string }>
  /**
   * `merge-base --is-ancestor <commit> HEAD` (requirements-rpm-review-entry §11): is the commit still in the
   * branch's history? Undefined = not applicable: an unborn HEAD, or a commit the clone does not have as one
   * (the empty tree). Never throws for those.
   */
  isAncestor(ws: string, task: string, repo: string, commit: string): Promise<boolean | undefined>
  /** The first parent of `commit` (a checkpoint: the HEAD it was taken on); `''` for a root commit; undefined
   *  when the clone has no such commit. A turn-entry run reaches back to an earlier checkpoint only on the same
   *  HEAD (requirements-delivery.md §17). Optional: without it the run reaches back whatever HEAD was. Never throws. */
  parentOf?(ws: string, task: string, repo: string, commit: string): Promise<string | undefined>
  /** Diff of the working tree (untracked files included) against the base commit. Cut to maxChars per repo. */
  diff(
    ws: string,
    task: string,
    repo: string,
    base: string,
    maxChars: number
  ): Promise<{ text: string; truncated: boolean; files: FileChange[] }>
}

/** What a check reports while it goes (docs/requirements-docker-resources.md). Every callback is best-effort:
 *  a throw is swallowed. */
export interface CheckWatch {
  /** Waiting for the machine's resources (the resource broker's queue); called again as the place or the
   *  reason changes. Never called once `started` was. */
  waiting?(w: CheckWait): void
  /** The command started (its lease granted): its timeout counts from here. ms since epoch. */
  started?(at: number): void
  /** The output so far, throttled (CheckRunner's `onProgress`). */
  progress?(lines: string[]): void
}

export interface CheckPort {
  /** Login shell in the executor's container, cwd /workspaces/<repo>, tail ring 60 lines / 8 KB, timeout 20 min
   *  from the command's start. This is the existing CheckRunner, behind a lease of the resource broker: the
   *  command may wait for the machine first, and `stop()` while it waits only leaves the queue (`done` then
   *  resolves with code -1, no tail, nothing ran). Waiting is neither a run nor a failure. */
  run(executor: string, repo: string, command: string, watch?: CheckWatch): { done: Promise<CheckRun>; stop(): Promise<{ ok: boolean; detail?: string }> }
  // `done` rejects when the check could not run, or when its container (after a timeout or a stop) could not
  // be confirmed stopped; the latter rejects with an Error carrying `unconfirmed: true` (task 9: the clones stay held).
  /** The repos' check commands now (RepoConfig.check). */
  commands(ws: string, repos: string[]): { repo: string; command: string }[]
  /** Stop the executor's container and confirm through `docker inspect` that it is down (task 9: a check
   *  whose handle is gone — after a restart — or whose stop was not confirmed). */
  stopContainer(executor: string): Promise<{ ok: boolean; detail?: string }>
}

export interface NotifyPort {
  /** `reason`: why RPM called (`kind: 'called'` only) — what the host's `rpm.held`
   *  event carries (docs/requirements-agent-events.md §4). */
  notify(n: { sessionId: string; kind: 'called' | 'passed'; text: string; reason?: CallReason; open: { finding?: string; filter?: 'you' | 'executor' } }): void
}

/** The forge, as the host's own client of the github MCP server (requirements-rpm-review-entry §8). */
export interface ForgePort {
  /**
   * The PR field, read once at the start (requirements-rpm-review-entry §8.1): parse `input` — `#123` or `123`
   * (the PR of `repos[0]`), or a PR URL that must name one of `repos` — and read the PR through
   * `get_pull_request`. An error for: a local repo, a URL that names none of `repos`, a PR that is not open,
   * a PR from a fork, and any read error. Never throws.
   */
  readPr(ws: string, task: string, input: string, repos: string[]): Promise<PrRead | { error: string; refused?: true }>
  /** Fetch one branch of origin into `origin/<branch>`, with the repo's credentials (§6.3). `missing`: origin
   *  answered that it has no such branch (not a fetch that failed on the way). Never throws. */
  refreshBase(ws: string, task: string, repo: string, branch: string): Promise<{ ok: boolean; detail?: string; missing?: true }>
  /**
   * The PR's review comments to import (requirements-rpm-review-entry §8.3), through `list_review_threads`:
   * the threads that are not resolved, not outdated, and opened by a human (not a bot), and each human
   * reviewer's latest opinionated review, when it requested changes (no thread, no file). A thread on a deleted
   * line has no `line` (it is no line of the head) and gives `baseLine`. Never throws.
   */
  reviewThreads(ws: string, task: string, pr: PrRef): Promise<ImportedThread[] | { error: string }>
  /** The PR's state (`OPEN`, `CLOSED`, `MERGED`) and head commit now, re-read before publishing (§8.2).
   *  Never throws. */
  prHead(ws: string, task: string, pr: PrRef): Promise<{ state: string; headOid: string } | { error: string }>
  /** Post a GitHub review with event COMMENT (§8.2). `unprocessable`: GitHub refused it with HTTP 422 (a
   *  comment on a line outside the PR's diff). Never throws. */
  publishReview(ws: string, task: string, pr: PrRef, review: PublishBody): Promise<{ url?: string } | { error: string; unprocessable?: true }>
}

/** A GitHub review as `publishReview` posts it (§8.2). */
export interface PublishBody {
  /** The PR's head commit now: the commit the inline comments' lines belong to. */
  commitId: string
  body: string
  comments: PublishComment[]
}

export interface StorePort {
  /** The scope's RPM directory: `<gurtRoot>/<ws>/<task>/rpm`. Renaming and archiving the scope move it. */
  dir(ws: string, task: string): string
}
