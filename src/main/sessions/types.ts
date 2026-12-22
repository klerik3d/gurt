import type {
  AcpHttpMcpServer,
  AgentConfig,
  AgentSessionRequest,
  ChatEntry,
  DpmInFlight,
  EnvRef,
  McpSelection,
  PersistedSession,
  PromptContext,
  PromptImage,
  SessionConfigOption,
  SessionInfo,
  SessionLogRecord,
  SessionNetwork,
  SessionModes,
  SessionSnapshot,
  SkillSelection,
  StoredProposal
} from '../../shared/types'
import type { CreateAction } from '../../shared/api'
import type { PlanHold } from '../../shared/planUsage'
import type { AgentEvent, EventTopic, TurnEvents } from '../../shared/agentEvents'
import type { LivePlanState } from '../../shared/agentPlugin'
import type {
  WakeLate,
  WakeOrigin,
  WatcherConfig,
  WatcherLevel
} from '../../shared/watchers'
import type { ContainerStatusReason } from '../../shared/events'
import type { ProxyConfig } from '../../shared/proxy'
import type { LaunchContext } from '../containers'
import type { AdminHooks, GurtHooks, ProactiveHooks, WatcherToolHooks } from '../mcp/gurtServer'
import type { AcpProtocol, BackgroundWork, PermissionAnswer } from '../acpProtocol'
import type { AcpClient } from '../acpClient'
import type { SettledTurn } from '../../rpm/main'
import type { AimEvent } from '../../shared/aim/events'
import type { InvocationTag, InvocationTurn, OpenInvocation } from '../../shared/aim/types'
import type { RpmChatLine } from '../../rpm/core'
import type { DpmChatLine } from '../../dpm/core'

/**
 * One ACP adapter process, owned by one session and running inside that
 * session's container. Held under the session id; `containerId` records which
 * container it was spawned into, so a connection can be recognised as belonging
 * to a container that no longer exists.
 */
export interface Connection {
  /** The adapter's protocol — every call to the agent goes through it, and
   *  what the connection supports is its `capabilities` (prompt content, fork,
   *  modes, client methods), meaningful once `initialize` answered. */
  protocol: AcpProtocol
  /** The ACP version this connection asked for (`acpVersionToAsk`); the one
   *  it speaks is `protocol.version`. A cached connection is reused only for
   *  the same ask. */
  asked: 1 | 2
  sessionId: string
  containerId: string
  mcpContext?: Pick<LaunchContext, 'remoteWorkspaceFolder' | 'proxy'>
  agent: string
  kill: () => void
  /** The `fs/*` + `terminal/*` handlers, for a session that masks. Their
   *  processes die with the connection. */
  client?: AcpClient | undefined
  /** Set by `detach()` right before it kills *this* adapter process — the
   *  resulting 'close' is expected, not a crash. Lives on the connection
   *  (not the session) so a session that has since reconnected to a
   *  *replacement* adapter can't have its own crash misclassified by a
   *  flag meant for the old, still-closing one — see the connection identity
   *  check the close handler already does below. */
  expectedExit?: boolean
  /** Another connection replaced this one before it ever served the session
   *  (a v2 probe respawned as v1, an adapter of the other ACP version): its
   *  exit touches nothing of the session's state. */
  superseded?: boolean
}

/** One queued prompt, with the payload the UI never sees (the images). */
export interface PendingPrompt {
  queuedAt?: string | undefined
  id: string
  text: string
  context?: PromptContext[] | undefined
  images?: PromptImage[] | undefined
  /** Put here by the app, not typed: the "continue" a limit-interrupted turn
   *  sends once its account's hold lifts (see `onLimited`). */
  auto?: boolean | undefined
  /** `{ rpm: key }`: an RPM host message (`SessionsPort.send`, t3v2 §4.1) —
   *  the turn it starts settles with `origin: 'rpm'` and this key. `{ dpm:
   *  key }`: the same for DPM (docs/requirements-delivery.md §5.4), `'dpm'`. */
  origin?: { limit: true; of: 'wake' | 'user' } | WakeOrigin | { rpm: string; line?: RpmChatLine | undefined } | { dpm: string; line?: DpmChatLine | undefined } | undefined
  /** The "continue" of an executor's or reviewer's turn a limit cut: it alone
   *  carries that turn on (`Session.carry`); first in the queue, kept when the
   *  user types. */
  continues?: true | undefined
  /** The invocation this prompt starts or continues (AIM, docs/requirements-
   *  invocations.md): who asked, in the name of what. Absent = queued before step 1. */
  inv?: InvocationTag | undefined
}

/** Where a logical turn came from, for its `SettledTurn`. */
export interface TurnOrigin {
  origin: 'user' | 'rpm' | 'dpm' | 'other'
  key?: string | undefined
  /** Accepted RPM calls of a turn a limit cut, carried into its continuation. */
  tools?: { name: string; payload: unknown }[] | undefined
  /** Started by a cut turn's "continue" (`PendingPrompt.continues`). */
  continues?: boolean | undefined
  /** RPM's chat line for the prompt: it shows as this instead of a user message. */
  line?: RpmChatLine | undefined
  /** DPM's chat line for the prompt: the same, for a `dpm` turn. */
  dpmLine?: DpmChatLine | undefined
  /** A cut `dpm` turn's carry: the chat entry of its message, whose `turn`
   *  is re-pointed to the turn that carries it on. */
  entry?: number | undefined
}

/** The logical turn in flight of an executor or reviewer — a prompt plus its
 *  nudge — from `runPrompt`'s first line to its classification (t3v2 §4.1).
 *  The contract tools and RPM's tools file into it. */
export interface TurnTrack extends TurnOrigin {
  id: string
  /** Accepted RPM tool calls, in order. */
  tools: { name: string; payload: unknown }[]
  /** The turn's last `complete`, any outcome. */
  complete?: StoredProposal | undefined
  /** It carried on a cut turn (`Session.carry`), which it spends. */
  carried?: boolean | undefined
}


/**
 * What the watcher manager tells the session manager (docs/requirements-
 * watchers.md §5.1): the settings of a managed watcher, and who hears of the
 * host's own decisions. With no hooks registered, the manager behaves exactly
 * as it did before watchers existed.
 */
export interface WatcherHooks {
  /** The settings of this session's watcher; undefined = not a managed one. */
  config(sessionId: string): WatcherConfig | undefined
  /** The host ended the watcher (`expired`) or it went blind: tell the user. */
  notify(sessionId: string, level: WatcherLevel, text: string, reason: 'expired' | 'blind'): void
  /** Its pending events, oldest first: past `position` on its subscribed topics
   *  (docs/requirements-agent-events.md §8.2). Absent hook or none: []. */
  pendingEvents?(sessionId: string, position: string | undefined): AgentEvent[]
}

/** The events the drain took with a turn (docs/requirements-agent-events.md
 *  §8.4), handed from the take to the turn's first round-trip. */
export interface TakenEvents {
  /** The event block the agent gets after the prompt's own text. */
  block: string
  /** The prompt is the block itself (an event wake): its timeline entry shows
   *  the block's first line, and nothing is appended. */
  standalone: boolean
  /** What the prompt's timeline entry carries. */
  entry: TurnEvents
}

/** One clone a session claims (see `SessionManager.claims`). */
export interface Claim {
  /** `<ws>/<task>/<repo>` — the clone, shared by the task's sessions. */
  key: string
  repo: string
  /** A `write` mount; a `read-locked` one claims shared. */
  exclusive: boolean
}

/**
 * Live, mutable state of one session in this process.
 *
 * The optional members spell out `| undefined` on purpose: under
 * `exactOptionalPropertyTypes` an optional property may be *absent*, but this
 * record is long-lived and its fields are cleared by assignment — `s.modes =
 * undefined` when the adapter goes away, `s.startError = undefined` at the next
 * start. "Present and unset" is the state being modelled here, not "missing".
 */
export interface Session {
  info: SessionInfo
  ref: EnvRef
  acpSessionId?: string | undefined
  /** The ACP version `acpSessionId` was created under — the *negotiated* one,
   *  not the pick (`info.acpVersion`): a v2 pick an adapter refused is v1
   *  here. A resume asks for it (`session/load` for v1, `session/resume` for
   *  v2). Absent = 1. Persisted. */
  acpSessionVersion?: 2 | undefined
  /** Conversation to hand the agent ahead of the next prompt — set by a rewind
   *  the adapter could not fork natively. Persisted until that prompt is sent. */
  preface?: string | undefined
  /** The append-only log; the timeline below is its fold. */
  records: SessionLogRecord[]
  /** seq of the last appended record (monotonic from 1 per session). */
  lastSeq: number
  /** seq of the last record confirmed on disk; a flush appends the rest. */
  flushedSeq: number
  /** A log flush is awaiting its appendLog — don't start a second one. */
  flushInFlight: boolean
  /** Images attached to the draft's first prompt (memory only; see `editPrompt`). */
  startImages?: PromptImage[] | undefined
  /** Folded timeline, updated incrementally via `applyLog` on every append. */
  entries: ChatEntry[]
  nextEntryId: number
  /** Container workspace folder (agent cwd), set when the env is resolved this run.
   *  Used to turn repo-relative context paths into absolute `file://` resource links. */
  remoteCwd?: string | undefined
  busy: boolean
  mcpApplying?: boolean | undefined
  /** While a reconnect applies a new MCP selection: the selection the
   *  reattach uses, kept out of `info` (the persisted record) until the
   *  adapter has resumed with it (docs/requirements-live-session-config.md §4). */
  pendingMcp?: McpSelection[] | undefined
  /** A change of the session's repos is being applied: its container is
   *  being stopped and the record written
   *  (docs/requirements-live-session-config.md §5.1). */
  reposApplying?: boolean | undefined
  attachedMcp?: string[] | undefined
  interrupted?: boolean | undefined
  recovering?: boolean | undefined
  recoveryStarting?: boolean | undefined
  promptRunning?: boolean | undefined
  /** `startSession` is in flight, from `starting` until its start prompt's
   *  turn is entered (`promptRunning`): DPM's `quiet` counts the gap between
   *  `started` and that turn (requirements-delivery.md §9). */
  startInFlight?: boolean | undefined
  /** The first turn ended without `complete` and its nudge turn is about to be
   *  sent: `busy` is false in that window, but the session is not idle — nothing
   *  may reap, stop or hand off its container. Set before the non-final
   *  `session.turn ended` emit, cleared at the next turn's end. */
  nudgePending?: boolean | undefined
  /** Prompts accepted while the session could not run them, oldest first — a
   *  turn was in flight, or its clone was somebody else's. Drained by
   *  {@link SessionManager.drainPending}. Persisted across restarts; see
   *  {@link PendingPromptInfo}. */
  pending: PendingPrompt[]
  /** The drain loop owns this session's turns right now — a second one would
   *  race it for the queue. */
  draining: boolean
  /** The current turn has seen its `complete` call; reset at each prompt start. */
  turnComplete: boolean
  /** Latest change proposal (outcome=changes) from a `complete` call; last wins. */
  proposal?: StoredProposal | undefined
  /** Where the turn in flight came from (docs/requirements-watchers.md §10):
   *  persisted beside `interrupted`. */
  ranOrigin?: 'wake' | 'user' | undefined
  /** The logical turn in flight (executor, reviewer only). A tool call that
   *  lands while it is unset belongs to no turn. */
  turn?: TurnTrack | undefined
  /** Logical turns started, for `SettledTurn.turnId` (`<sessionId>:<n>`);
   *  only grows, persisted. */
  turnSeq: number
  /** Invocations minted for this session (`inv:<id>:<n>`); only grows, persisted. */
  invSeq: number
  /** The invocation in flight, or cut by a limit and waiting for its continue; persisted
   *  beside `interrupted`. Opened and closed by `runPrompt` (invocations.ts). */
  openInv?: OpenInvocation | undefined
  /** The round-trip in flight inside `openInv` (memory only). */
  invTurn?: InvocationTurn | undefined
  /** The last classified turn; persisted. */
  lastSettled?: SettledTurn | undefined
  /** The last settled turn with `changes` not of RPM's (catch-up's change); persisted. */
  lastChanged?: SettledTurn | undefined
  /** A turn a limit cut (settled `limited`, which is no boundary, t3v2 §4.1,
   *  §12): its "continue" (`PendingPrompt.continues`) carries it on with its
   *  origin, key and accepted calls, and settles as that step. Persisted with
   *  `lastSettled`. */
  carry?: TurnOrigin | undefined
  /** Keys of the RPM messages the drain took into a turn, oldest first
   *  (`SessionsPort.sent` → `taken`); persisted beside `interrupted`. */
  rpmTaken?: string[] | undefined
  /** The same for DPM's messages (`dpm` origin); persisted beside `interrupted`. */
  dpmTaken?: string[] | undefined
  /** The `dpm` turn in flight, persisted: a restart mid-fix resumes it as that
   *  turn (`resumeInterrupted`), so it still settles with DPM's key; one whose
   *  message never went out is forgotten at restore (`sent` → unknown). */
  dpmInFlight?: DpmInFlight | undefined
  /** A reviewer's start line: its start prompt shows as it (`createReviewer`). */
  startLine?: RpmChatLine | undefined
  /** A watcher recovered at boot with approved work only: the manager resumes
   *  it by itself, so it stays out of the Resume-sessions checklist. */
  resumeOnBoot?: boolean | undefined
  /** When the turn in flight started (watchers: a cancelled turn's own
   *  schedule is dropped, §5.3) and when the user last pressed Esc. */
  turnStartedAt?: number | undefined
  cancelledAt?: number | undefined
  /** Failed wake turns in a row (§7), and the note of the wake in flight. */
  wakeFailures?: number | undefined
  wakeNote?: string | undefined
  /** The turn in flight is the watcher's own work (a wake or the start prompt):
   *  a Stop that lands before its `session/prompt` is out cancels it (§3). */
  turnGuard?: boolean | undefined
  guardStart?: boolean | undefined
  /** The wake prompt whose queueing write is still in flight. */
  wakeWriting?: PendingPrompt | undefined
  /** Why a due wake is held right now (the late-wake wording, §5.2). */
  wakeHeld?: WakeLate | undefined
  /** A watch's poll is in flight (§6.1): no turn starts until it ends. */
  polling?: boolean | undefined
  /** Events taken with the turn about to be sent (set by the drain's take,
   *  consumed by that turn's first round-trip). Memory only: the position
   *  already moved in the take write. */
  takenEvents?: TakenEvents | undefined
  modes?: SessionModes | undefined
  plan?: SessionSnapshot['plan'] | undefined
  commands?: SessionSnapshot['commands'] | undefined
  /** Latest context-window usage from ACP's `usage_update`, if the adapter sends it. */
  usage?: SessionSnapshot['usage'] | undefined
  /** The plan state the session's usage reports add up to, where they patch
   *  each other (ACP v2): what the kind's `usageMeta` merges the next one
   *  into. Runtime only; a v1 report stands alone and leaves it unset. */
  planState?: LivePlanState | undefined
  /** Live agent-reported config selectors (model/effort/…), from session/new & updates. */
  configOptions?: SessionConfigOption[] | undefined
  /** The live connection knows this ACP session (created or loaded this run). */
  attached: boolean
  /** A reattach (container wake + resume) in progress — the UI's "resuming". */
  loading: boolean
  /** The resume in flight replays history (v1 `session/load`): drop the
   *  replayed updates, we keep our own history. Not set for a v2 resume
   *  without replay, whose updates (the state snapshot, children) are live. */
  replaying?: boolean | undefined
  /** Last failure that put the session back to draft. */
  startError?: string | undefined
  /** Wall clock of the current run's start, and the turns it has served — the
   *  two numbers `session.end` reports when the adapter goes away. */
  startedAt?: number | undefined
  /** The `start-to-first-update` phase in flight: set when a start is
   *  requested, `promptSent` flips when the start prompt goes out, and the
   *  first `session/update` after that logs the elapsed time and clears it.
   *  Cleared when the start settles either way, so a later prompt never
   *  reports a start's duration. */
  startTiming?: { since: number; promptSent: boolean } | undefined
  turns: number
  /** `stopReason` of the last finished turn, for the same record. */
  lastStopReason?: string | undefined
  /** A live rate-limit event during the current turn said `rejected` — one of
   *  the limit detector's signals. Reset at each prompt start. */
  turnRejected: boolean
  /** Consecutive turns that ended on a limit — what `limitBackoffMs` doubles on. */
  limitStrikes: number
  /** entry id -> resolver of a pending permission request. */
  pendingPermissions: Map<number, (answer: PermissionAnswer) => void>
  /** entry id -> the tool call a pending permission request is about, where
   *  the agent named one (v2 `subject`): a request for background work
   *  outlives a cancel of the foreground. */
  permissionCalls?: Map<number, string> | undefined
  /** v2: the agent's last reported foreground state of this session
   *  (`state_update`), this run. Absent: none reported (v1 always) — the
   *  agent is idle as far as gurt knows. Runtime only. */
  agentState?: string | undefined
  /** v2: the background work the agent's latest `state_update` listed; absent
   *  when none runs or the agent reports none. Runtime only. */
  background?: BackgroundWork[] | undefined
  /** v2: the agent has reported its foreground blocked on the user
   *  (`requires_action`) for longer than `REQUIRES_ACTION_GRACE_MS` — one of
   *  the two things that make the session await the user (see
   *  `syncAwaiting`). `actionTimer` runs the grace. Runtime only. */
  agentAwaiting?: boolean | undefined
  actionTimer?: ReturnType<typeof setTimeout> | undefined
  /** What `session.awaiting` last said for this session — so a transition is
   *  emitted once, whichever of its causes flips it. */
  awaitingSaid?: boolean | undefined
  /** The ACP version the connection the session last attached over speaks,
   *  as negotiated (a resume can fall back to v1 under a v2 agent session).
   *  For the run's log records. Runtime only. */
  acpSpoken?: 1 | 2 | undefined
  /** v2: the agent session was last attached over a connection that cannot
   *  fork (no `session.fork`): it cannot be rewound (plan decision 10).
   *  Persisted, so the UI knows while the agent is asleep. */
  forkless?: true | undefined
}

/** Capabilities the session manager needs from the container/mcp/store layers.
 *  Notifications ride the domain bus instead. */
export interface SessionEvents {
  /** Ensure the session's container is up and return the agent's launch context.
   *  This also ensures the session's network and proxy, and switches the
   *  container onto them, before the agent exists. */
  resolveLaunch: (sessionId: string) => Promise<LaunchContext>
  /** Ensure the host MCP servers for this selection are up; return ACP descriptors. */
  resolveMcpServers: (
    ref: EnvRef,
    sessionId: string,
    repo: string | undefined,
    selection: McpSelection[] | undefined
  ) => Promise<AcpHttpMcpServer[]>
  /** Tear down the session's host MCP servers. */
  stopMcpServers: (sessionId: string) => void
  /** Hand the session's proxy the scope its token names (MCP routes, resolved
   *  credentials, egress policy). Called before the agent spawns, and again on
   *  every later change — the token never changes with it. */
  pushProxyScope: (sessionId: string, config: ProxyConfig) => Promise<void>
  revokeProxyScope: (sessionId: string) => Promise<void>
  /** Stop the session's container through the ordinary stop path (adapter
   *  detached, container stopped, clones released) — a repo change's first
   *  step (docs/requirements-live-session-config.md §5.1). */
  stopContainer?: (sessionId: string) => Promise<void>
  /** Remove the container a replacement kept as `retiring`, once the agent
   *  has attached to its successor (§5.2 step 4). */
  retireReplacedContainer?: (sessionId: string) => Promise<void>
  /** The names of the repos registered in a workspace, in its order. */
  workspaceRepos?: (ws: string) => Promise<string[]>
  /** Whether a session's host history dir holds what its agent wrote. */
  hasHostHistory?: (ref: EnvRef, sessionId: string) => Promise<boolean>
  /** Ensure the per-session `gurt` server is up; return its ACP descriptor.
   *  Attached to every session unconditionally — its tool set follows the
   *  session's role (`complete` for an executor, `create_session` for the
   *  roles that fan out; see docs/requirements-repo-mounts.md §4), and its
   *  instructions carry the session's mount table. */
  resolveGurtServer: (
    ref: EnvRef,
    sessionId: string,
    hooks: GurtHooks
  ) => Promise<AcpHttpMcpServer>
  /** A proactive run's tools, bound by the session manager to the run's own
   *  workspace, agent (= its scope) and session id — never to anything the
   *  agent says. */
  proactiveFor: (ws: string, agent: string, sessionId: string) => ProactiveHooks
  /** A watcher's tools, bound to its own workspace, scope and session id. */
  watcherFor: (ws: string, task: string, sessionId: string) => WatcherToolHooks
  /** The event topics a session's instructions describe
   *  (docs/requirements-agent-events.md §6, §9): an orchestrator's
   *  subscriptions, a proactive run's `emits`. Absent or none: no event text. */
  eventTopicsFor?: (ws: string, task: string, sessionId: string) => EventTopic[] | undefined
  /** The admin surface for one operator session — the workspace binding of
   *  docs/requirements-session-operator.md §3.2: the session manager passes
   *  its own workspace and id, never anything the agent said. The id is the
   *  journal's author and where an `apply_held` confirmation is raised. */
  adminFor: (ws: string, sessionId: string) => AdminHooks
  /** Tear down one session's `gurt` server (session deleted). */
  stopGurtServer: (sessionId: string) => void
  /** Reject repos/env that are not registered in the workspace, or an agent the
   *  workspace denies — the check `Kernel.editDraft` runs at the IPC boundary,
   *  reused for the drafts an agent asks for through `create_session` (which
   *  bypasses that boundary). */
  checkDraftTarget: (ws: string, repos: string[], env?: string, agent?: string) => Promise<void>
  /** Snapshot every writable clone of the session as it stands before this
   *  user entry is sent — the point a rewind to it restores. Rejects when a
   *  clone cannot be snapshotted (the turn fails before the agent is asked).
   *  Absent = no checkpoints: nothing is snapshotted. */
  snapshotCheckpoint?: (info: SessionInfo, entryId: number) => Promise<{ repo: string; commit: string }[] | void>
  /** Rewind the session's writable clones to their snapshot at `entryId`, after
   *  saving each one's current state as a safety checkpoint (all of them durable
   *  before any clone is touched), then drop the checkpoints the rewind made
   *  obsolete. Never rejects: `notice` is the text shown to the user — what was
   *  restored, or why the files were not; `restored` says whether any clone
   *  was. Absent = no checkpoints: nothing is restored. */
  restoreCheckpoint?: (info: SessionInfo, entryId: number) => Promise<{ restored: boolean; notice: string }>
  /** Drop every checkpoint of the session in all of its repos (session deleted
   *  or retired to the archive). Absent = nothing to drop. */
  clearCheckpoints?: (info: SessionInfo) => Promise<void>
  /** Env definition names claiming this repo as their default (`EnvConfig.repo`
   *  read backwards). The source of the env a `create_session` draft runs in
   *  when it names none — see `resolveDraftEnv`. */
  defaultEnvsForRepo: (ws: string, repo: string) => Promise<string[]>
  /** Workspace's default agent (an `AgentsFile` key), used to resolve a
   *  `create_session` request that names none — see `createAgentDraft`. */
  defaultAgentForWorkspace: (ws: string) => Promise<string | undefined>
  /** Workspace's default env (`defaultEnvName`) — where a drafted session with
   *  no repo to follow runs (`resolveDraftEnv`). */
  defaultEnvForWorkspace: (ws: string) => Promise<string>
  /** Is the plan these agent instances share at `thresholdPercent` (`planHold`
   *  over their cached usage)? The threshold is the asking client's own.
   *  Synchronous: the scheduler asks on every pass. */
  planHold: (agents: readonly string[], thresholdPercent: number) => PlanHold | undefined
  /** Make sure the task exists (create it if missing) — a draft may not land in
   *  a task directory without its `task.json` marker, so a cross-task
   *  `create_session` materializes its target first. */
  ensureTask: (ws: string, task: string, branch?: string) => Promise<void>
  /** Destroy the container this session owns, if any — on delete, or when a
   *  draft is re-pointed at another repo/env. The clone stays. Resolves once
   *  the container is actually gone: the delete path waits for that before
   *  removing the directories it was mounted on. Never rejects. */
  releaseContainer: (sessionId: string, reason: ContainerStatusReason) => Promise<void>
  /** The AIM journal (docs/requirements-invocations.md). Never rejects. Absent = nothing is journaled. */
  ledger?: { write: (e: AimEvent) => Promise<void> }
  persist: (ws: string, task: string, records: PersistedSession[]) => void | Promise<void>
  /** Persist the refreshed config surface for an agent instance (cache). */
  saveAgentConfig: (agentId: string, cfg: AgentConfig) => void
  /** Append records to the session's JSONL log (append-only, ordered).
   *  Resolves once the records are on disk — the flush cursor waits for it. */
  appendLog: (ws: string, task: string, sessionId: string, records: SessionLogRecord[]) => Promise<void>
  /** Remove the session's JSONL log (session deleted). */
  deleteLog: (ws: string, task: string, sessionId: string) => void
  /** Remove the host scratch directory a session's mounts were staged in
   *  (`.multirepo/<id>`), once its container is down. Only sessions with
   *  explicit repo mounts ever had one; removing a missing one is a no-op. */
  deleteScratch: (ws: string, task: string, sessionId: string) => void
  /** Copy this session's selected skills into its scratch dir, ready for the
   *  read-only bind provisioning adds. Answers with the selected names that
   *  resolved to nothing (docs/requirements-skills.md §5). */
  materializeSkills: (
    ws: string,
    task: string,
    sessionId: string,
    selection: readonly SkillSelection[] | undefined
  ) => Promise<{ missing: string[] }>
}

/** A persisted session plus its read (or just-migrated) JSONL log. */
export interface RestoredSession extends PersistedSession {
  log: SessionLogRecord[]
}

/** A log record before `append()` stamps its seq (distributive over the union). */
export type NewLogRecord = SessionLogRecord extends infer R
  ? R extends SessionLogRecord
    ? Omit<R, 'seq'>
    : never
  : never

export type { CreateAction }

/** What a draft takes from whoever asks for it when the request says nothing
 *  — the spawning session for `create_session`, the template for a proactive
 *  agent's `propose_scope`. */
export interface DraftInheritance {
  agent?: string | undefined
  mcp?: McpSelection[] | undefined
  autoAllow?: boolean | undefined
  configValues?: Record<string, string | boolean> | undefined
  skills?: SkillSelection[] | undefined
  network?: SessionNetwork | undefined
}

/** A draft request checked against the workspace, ready to create: the agent
 *  and env it resolved to. */
export interface PreparedDraft {
  req: AgentSessionRequest
  agent: string
  env: string
}

export type PostTurnAction = 'none' | 'nudge' | 'incomplete'

/** How one prompt round-trip ended, as `sendTurn` reports it. */
export interface TurnResult {
  stopReason?: string | undefined
  threw: boolean
  /** Set when the limit detector claimed the turn (`withLimit`), with the
   *  reset the refusal named, if it named one. */
  limit?: { resetAt?: string | undefined } | undefined
}

