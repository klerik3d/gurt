// Domain event map — the substrate the future inter-agent communication layer
// rides on. Shared so events forwarded to the renderer stay typed there too.
import type {
  ContainerStatus,
  EnvRef,
  SessionLogRecord,
  SessionState,
  StoredProposal
} from './types'
import type { TerminalInfo, TerminalOutput } from './terminal'
import type { ProactiveRunOutcome } from './proactive'
import type { WatcherLevel } from './watchers'
import type { DoctorRow } from './doctor'
import type { PiiTable } from './pii'
import type { SessionTraffic } from './proxy'
import type { SessionMcpFailures } from './mcp'
import type { TurnRecord } from './usage'
import type { PlanWindow } from './planUsage'
import type { NotificationRecord } from './notifications'
import type { HotkeyMap } from './hotkeys'
import type { SettledTurn } from '../rpm/core'

/** Why a container reached its new status — the "who asked for this" a status
 *  alone cannot answer. `user` covers both a user action and the scheduler
 *  acting on one (a start, a manual stop); `idle` is the auto-stop policy;
 *  `queue` is that policy cut short because a queued session needs this
 *  container's clone. */
export type ContainerStatusReason =
  | 'idle'
  | 'queue'
  | 'user'
  | 'task-deleted'
  | 'workspace-deleted'
  | 'session-deleted'
  | 'error'
  | 'reconcile'
  | 'gc'
  | 'archived'

/** Why a session reached its new state. `user` covers both a user action and
 *  the scheduler acting on one; `start-failed` rides with `err`. */
export type SessionStateReason = 'created' | 'user' | 'scheduler' | 'start-failed'

/** `{name, message, code}` of the failure behind a state change. */
export interface EventError {
  name: string
  message: string
  code?: string | number
}

export interface DomainEvents {
  'archive.progress': import('./archive').ArchiveProgress
  'terminal.changed': TerminalInfo[]
  'terminal.output': TerminalOutput
  /** Boot restore progress (settings, session restore, container reconcile).
   *  Mutating IPC waits on the kernel's `ready`, so the wait is surfaced: the
   *  renderer's footer mirrors these until `done`. `percent` is coarse. */
  'boot.progress': { percent: number; label: string; done: boolean }
  /** Tree-shape change: ws/task/repo CRUD, container status, session list/state. */
  'tree.changed': void
  /** The stored hotkeys changed outside the renderer's own call (an operator
   *  write) — main rebuilds the app menu's accelerators from it. */
  'hotkeys.changed': HotkeyMap
  /** The session's own container changed state. */
  'container.status': {
    sessionId: string
    ref: EnvRef
    status: ContainerStatus
    reason: ContainerStatusReason
  }
  /** User or agent activity on a session — postpones its container's auto-stop. */
  'session.activity': { sessionId: string }
  /** The session's ACP adapter process exited — the session is detached.
   *  `expected` is true when a host-side call (`detach`) killed it — a
   *  container teardown, an env switch, a delete; false/absent means the
   *  process went away on its own (crash). `wasLive` is true when the
   *  session was busy or awaiting a permission at the moment the adapter
   *  died — an idle session's container going down out-of-band (a manual
   *  `docker stop`, a Docker Desktop restart) is neither. The notifications
   *  subscriber fires `error` only when both hold: unexpected AND live. */
  'session.adapterExited': { sessionId: string; expected?: boolean; wasLive?: boolean }
  /** `reason` names the trigger (`'user'`, `'scheduler'`, `'start-failed'`, …);
   *  `err` rides along when that trigger was a failure. */
  'session.state': {
    sessionId: string
    ref: EnvRef
    state: SessionState
    reason?: SessionStateReason
    err?: EventError
  }
  /** `final` rides with `phase: 'ended'` only: false for the internal nudge
   *  turn's own boundary (the turn-contract healing prompt in
   *  `SessionManager.runPrompt`), true for the turn a user actually sees end.
   *  Consumers that want "the turn is over" per bus-event cadence (the idle
   *  auto-stop policy) can ignore it; consumers that want "the turn the user
   *  started is over" (the notifications subscriber's `turn-ended`) must not. */
  'session.turn': { sessionId: string; ref: EnvRef; phase: 'started' | 'ended'; final?: boolean }
  'session.awaiting': { sessionId: string; ref: EnvRef; awaiting: boolean }
  /** ACP v2: the agent started (`working`) or stopped doing work of its own
   *  outside gurt's turns — background work, or a foreground cycle it began
   *  itself. While it works, the session is not idle for auto-stop. */
  'session.agentWork': { sessionId: string; working: boolean }
  'session.mcpSettled': { sessionId: string }
  /** Coarse "snapshot changed" — the UI's re-render trigger. */
  'session.changed': { sessionId: string }
  /** A prompt landed in a started session's queue instead of running — the
   *  same "something is waiting" signal `state: 'queued'` is for a draft, and
   *  what lets the queue handoff reap the idle container holding its clone
   *  (docs/requirements-session-queue.md §3.1). */
  'session.promptQueued': { sessionId: string }
  /** Appended session-log records (timeline deltas), in seq order. */
  'session.log': { sessionId: string; records: SessionLogRecord[] }
  /** A `complete` call with outcome=changes stored a proposal — the seam the
   *  committer stage will consume. */
  'session.proposal': { sessionId: string; ref: EnvRef; proposal: StoredProposal }
  /** An executor's or reviewer's logical turn ended and was classified
   *  (t3v2 §4.1) — emitted after `lastSettled` is on disk. */
  'session.settled': { sessionId: string; ref: EnvRef; turn: SettledTurn }
  /** A proactive agent's run ended (docs/design-proactive-agents.md §3):
   *  how, and the scopes it raised. `ref` is the run session's. */
  'proactive.run': {
    sessionId: string
    ref: EnvRef
    agent: string
    outcome: ProactiveRunOutcome
    proposed: string[]
  }
  /** A watcher asks for attention (docs/requirements-watchers.md §11):
   *  `notify_user`, `finish_watch`, a host end (`expired`) or a watcher gone
   *  blind. `ref` is the watcher session's. */
  'watcher.notify': {
    sessionId: string
    ref: EnvRef
    level: WatcherLevel
    text: string
    reason: 'agent' | 'finish' | 'expired' | 'blind'
  }
  /** One `session/prompt` round-trip finished, as accounting: which agent
   *  instance served it, how long it took, what the adapter reported, and how
   *  it ended. Emitted for every turn including the turn-contract nudge — that
   *  one is a round-trip of its own and costs the same quota. The usage ledger
   *  is the only consumer; `session.turn` stays the lifecycle signal. */
  'agent.turn': TurnRecord
  /** Subscription limits received with a normal agent response (the
   *  kind's plugin reads them out of a `usage_update`: `usageMeta`). */
  'agent.planUsage': {
    agent: string
    windows: PlanWindow[]
    /** Overage (extra usage) can absorb an exhausted window — when the event said. */
    overage?: boolean | undefined
    /** The request was refused (`true`) or accepted (`false`) — when the event said. */
    rejected?: boolean | undefined
    /** The refusal's own reset instant (ISO), when it named one. */
    rejectedUntil?: string | undefined
  }
  /** A session's live plan reports were cleared (ACP v2 `_meta` `null`):
   *  what they had said — the last `agent.planUsage` they sent — is
   *  withdrawn. The store drops each part it still holds unchanged from
   *  them; a part a poll or the limit detector has replaced since stays. */
  'agent.planUsageCleared': {
    agent: string
    windows: PlanWindow[]
    overage?: boolean | undefined
    rejected?: boolean | undefined
    rejectedUntil?: string | undefined
  }
  /** A turn ended on a provider limit (the session manager's detector): the
   *  account is refusing work until `until` (ISO). */
  'agent.limited': { agent: string; until: string }
  /** The usage ledger grew or was pruned — the dashboard refetches. */
  'usage.changed': void
  /** Provisioning output of one session's container; `key` is the session id. */
  'provision.log': { key: string; line: string }
  /** One machine-checklist row has been decided
   *  (docs/requirements-first-run.md §3.5). Emitted as each probe answers, not
   *  batched at the end: the rows are known statically, so the screen draws
   *  them all at once and lights them up in order rather than sitting on a
   *  placeholder until the slowest probe returns. */
  'doctor.row': DoctorRow
  /** One session's proxy was seen allowing or refusing a host — the whole
   *  aggregate, not the delta, coalesced over a few hundred ms in the watcher
   *  (docs/requirements-mcp-proxy.md §8). Refusals are the point: they are the
   *  only explanation a user ever gets for a tool that could not connect. */
  'proxy.traffic': SessionTraffic
  /** A session's masking table gained rows (docs/requirements-pii-mask.md) — the
   *  whole table, not a delta. Sent before the timeline entry that uses the new
   *  tokens, so the chat view never renders a token it cannot yet reveal. */
  'session.pii': { sessionId: string; table: PiiTable }
  /** The local (stdio) MCP servers this session selected and did not get, with
   *  the reason each one failed — the whole set per session, not a delta, so an
   *  empty `failures` is how a session that has recovered clears the last one
   *  (docs/requirements-mcp-stdio.md §8.2). `err` is a reason and nothing else:
   *  a local server's environment is never carried off the host process (§7). */
  'mcp.fail': SessionMcpFailures
  /** A bus event resolved into a user-facing notification (see
   *  docs/requirements-notifications.md) — fired only when that type's
   *  in-app pref is on. */
  'notification.created': NotificationRecord
  /** A session's pending notifications were marked read server-side by
   *  something other than a panel click (opening the session another way, or
   *  its `awaiting` clearing) — the renderer mirrors this so the bell badge
   *  doesn't go stale for a session that was already open when it happened. */
  'notification.read': { sessionId: string }
  /** A session record is gone for good (deleted, or its task deleted) — the
   *  notifications subscriber drops its ring entries and per-session
   *  bookkeeping so both don't grow for the process lifetime. */
  'session.deleted': { sessionId: string }
  /** A session was copied into a new draft (Duplicate, Recreate): RPM copies
   *  its config (t3v2 §4.1 `onCopied`). */
  'session.copied': { from: string; to: string }
  /** A review-entry executor reached `started` without running its first message
   *  (requirements-rpm-review-entry §6.2): RPM opens the run. Emitted after the
   *  started session is on disk, so a crash before it leaves a session recovery finds. */
  'session.rpmEntry': { sessionId: string; ref: EnvRef; entry: string }
  /** RPM's state of an executor's run changed (`Rpm.onChange`, t3v2 §3.2):
   *  the renderer re-reads `rpmState`. */
  rpm: { executor: string; run: number }
  /** DPM's state of a unit changed (`Dpm.onChange`, docs/requirements-delivery.md
   *  §12): the renderer re-reads `dpmState`, `dpmUnits` or `dpmQueue`. */
  dpm: { ws: string; task: string; repo: string }
  /** An event was appended to a workspace's log (docs/requirements-agent-events.md
   *  §5): the scheduler re-runs (event wakes), the renderer re-reads the log
   *  view and the orchestrators' pending events. No text, no refs. */
  'agent.event': { ws: string; id: string; topic: string }
  /** A workspace's event-topic registry changed (Settings → Events, the operator). */
  'agent.topics': { ws: string }
}
