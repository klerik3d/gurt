import {
  roleIsManagerOwned,
  roleManagerName,
  roleNoun,
  sessionRole,
  type BackgroundTask,
  type PendingPromptInfo,
  type SessionInfo,
  type SessionRole
} from '../../shared/types'
import type { AcpProtocol } from '../acpProtocol'
import type { Bus } from '../bus'
import type { Claim, PendingPrompt, Session, TurnOrigin } from './types'

/** A signal-killed child reports `code: null`; keep the exit code non-zero and
 *  shell-conventional (128 + signum) so "it died" is never read as "it exited
 *  cleanly" — `kill -9` on an adapter must show up as 137 in `agent.exit` and
 *  `session.end`, not as a missing field. Unlisted signals fall back to 128.
 *  Pure and unit-tested (scripts/turn-contract.test.mjs). */
const SIGNUM: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGABRT: 6,
  SIGKILL: 9,
  SIGSEGV: 11,
  SIGTERM: 15
}
export const adapterExitCode = (code: number | null, signal: NodeJS.Signals | null): number =>
  code ?? (signal ? 128 + (SIGNUM[signal] ?? 0) : -1)

/** The `<n>` of a settled turn's `<sessionId>:<n>` — where a restored session's
 *  turn counter resumes, so an id is never handed out twice. */
/** A settled turn that changed code and was not RPM's own step: what opens a run, or gives a turn source. */
export const isChange = (t: { origin: string; outcome: string }): boolean => t.outcome === 'changes' && t.origin !== 'rpm'

export const turnSeqOf = (turnId: string | undefined): number => {
  const n = Number(turnId?.slice(turnId.lastIndexOf(':') + 1))
  return Number.isInteger(n) && n > 0 ? n : 0
}

/** Executors and reviewers have classified turns (`SettledTurn`, t3v2 §4.1). */
export const roleSettlesTurns = (role: SessionRole): boolean => role === 'executor' || role === 'reviewer'

/** How the prompt that starts a turn classifies it: a cut turn's "continue"
 *  (it carries that turn on, `Session.carry`), an RPM or DPM host message, the
 *  app's own (`auto`: a wake, a plain "continue"), or the user's. */
export const turnOriginOf = (p: Pick<PendingPrompt, 'auto' | 'origin' | 'continues'>): TurnOrigin =>
  p.continues
    ? { origin: 'other', continues: true }
    : p.origin && 'rpm' in p.origin
    ? { origin: 'rpm', key: p.origin.rpm, ...(p.origin.line ? { line: p.origin.line } : {}) }
    : p.origin && 'dpm' in p.origin
    ? { origin: 'dpm', key: p.origin.dpm, ...(p.origin.line ? { dpmLine: p.origin.line } : {}) }
    : p.auto
      ? { origin: 'other' }
      : { origin: 'user' }

/** A typed message replaces the app's queued prompts (a plain "continue")
 *  except a cut turn's own "continue" and RPM's and DPM's messages (t3v2
 *  §4.1, requirements-delivery.md §5.4): those keep their place and run
 *  first, each a turn of its own. */
export const keptWhenTyping = (p: Pick<PendingPrompt, 'auto' | 'origin' | 'continues'>): boolean =>
  !p.auto || !!p.continues || !!(p.origin && ('rpm' in p.origin || 'dpm' in p.origin))

/** How many taken RPM keys a session remembers (`Session.rpmTaken`): far more
 *  than one run's steps, so a retried key of a live run is always found. */
export const RPM_TAKEN_MAX = 500

/** The same bound for DPM's taken keys (`Session.dpmTaken`). */
export const DPM_TAKEN_MAX = 500

/** What an interrupted session sends once its limit resets. */
export const LIMIT_CONTINUE_PROMPT = 'continue'

/**
 * How long to wait when a limit hit named no reset and no window explains it:
 * 15 minutes, doubling with each consecutive hit, capped at the 5-hour window
 * itself — so a hold that keeps being wrong never turns into a tight loop of
 * refused "continue"s.
 */
export function limitBackoffMs(strikes: number): number {
  return Math.min(5 * 60 * 60_000, 15 * 60_000 * 2 ** Math.max(0, strikes - 1))
}

/** Readers–writer per clone: two claim sets collide on a clone they share
 *  when at least one of the two claims is exclusive. */
export const claimsCollide = (a: readonly Claim[], b: readonly Claim[]): boolean =>
  a.some((x) => b.some((y) => x.key === y.key && (x.exclusive || y.exclusive)))

/** The wire form of a queued prompt: everything but the images, which stay
 *  here (see {@link PendingPromptInfo}). */
export const pendingInfo = (p: PendingPrompt): PendingPromptInfo => ({
  id: p.id,
  text: p.text,
  ...(p.queuedAt ? { queuedAt: p.queuedAt } : {}),
  ...(p.context?.length ? { context: p.context } : {}),
  ...(p.images?.length ? { images: p.images.length } : {}),
  ...(p.auto ? { auto: true } : {})
})

/** A tool call that will not change status again. */
export const isTerminalToolStatus = (status: string | null | undefined): boolean =>
  // `cancelled` is ACP v2's (a call the user denied, or work a cancel stopped).
  status === 'completed' || status === 'failed' || status === 'cancelled'

/** True when `title` is still the auto-generated default for `role` — the
 *  bare role name, or role name + index — rather than something the user
 *  typed themselves. Used to decide whether a role change should carry the
 *  title along with it. */
export function isDefaultSessionTitle(title: string, role: SessionRole): boolean {
  return title === role || new RegExp(`^${role} \\d+$`).test(title)
}

/** A proactive agent's template never runs itself — every run is a copy of it
 *  (docs/design-proactive-agents.md §2). Checked at every entrance a start
 *  can come through. */
export function assertNotTemplate(info: SessionInfo): void {
  if (info.template)
    throw new Error("this is a proactive agent's template — it never runs itself; use the agent's Run now")
}

/** Only its manager creates a watcher or a reviewer, so nothing copies it. */
export function assertNotManagerOwned(info: SessionInfo): void {
  const role = sessionRole(info)
  if (roleIsManagerOwned(role))
    throw new Error(`this is ${roleNoun(role)} — only ${roleManagerName(role)} creates one, so it cannot be duplicated or recreated`)
}

/**
 * ACP v2: the agent is doing work of its own — background work it lists, or
 * foreground work outside gurt's turn (a cycle it started itself after a
 * background task; `requires_action`, `unknown` and future states count as
 * busy, as v2 asks). Such a session is not idle for the auto-stop policy, and
 * the queue reaper leaves its container alone.
 */
export const agentWorking = (s: Pick<Session, 'agentState' | 'background'>): boolean =>
  (s.agentState !== undefined && s.agentState !== 'idle') || !!s.background?.length

/** Whether the session waits on the user: a permission prompt is open, or the
 *  agent reports its foreground blocked on the user (v2 `requires_action`,
 *  past its grace — see `REQUIRES_ACTION_GRACE_MS`). */
export const awaitingUser = (s: Pick<Session, 'pendingPermissions' | 'agentAwaiting'>): boolean =>
  s.pendingPermissions.size > 0 || !!s.agentAwaiting

/**
 * Emit `session.awaiting` when {@link awaitingUser} changed since it was last
 * emitted: one `true` when the session starts waiting, one `false` when it
 * stops, whichever of the two causes (prompts, `requires_action`) flips it.
 * Every place that changes either cause calls this instead of emitting.
 */
export function syncAwaiting(bus: Pick<Bus, 'emit'>, s: Session): void {
  const now = awaitingUser(s)
  if (now === !!s.awaitingSaid) return
  s.awaitingSaid = now
  bus.emit('session.awaiting', { sessionId: s.info.id, ref: s.ref, awaiting: now })
}

/** Why an ACP v2 session whose adapter cannot fork is not rewound — shown on
 *  the disabled Rewind action and returned by the API alike. */
export const REWIND_NEEDS_FORK =
  "this agent's ACP v2 adapter cannot fork its session, so it cannot be rewound (Branch still works)"

/** Record the connection the session's agent session now lives on: the ACP
 *  version it speaks (for the run's log records), and what outlasts it — a
 *  v2 one without `session.fork` makes the session impossible to rewind (plan
 *  decision 10), which the UI must know while the agent is asleep too. */
export function noteConnection(s: Session, protocol: Pick<AcpProtocol, 'version' | 'capabilities'>): void {
  s.acpSpoken = protocol.version
  s.forkless = protocol.version === 2 && !protocol.capabilities.fork ? true : undefined
}

/** The ACP version a session's run speaks, for its log records: the live
 *  connection's, else the version its agent session was created under. */
export const acpVersionOf = (s: Pick<Session, 'acpSpoken' | 'acpSessionVersion'>): 1 | 2 =>
  s.acpSpoken ?? s.acpSessionVersion ?? 1

/** Forget what the agent reported about its own activity (v2): its adapter is
 *  gone, or the session's agent session was replaced (a rewind). */
export function dropAgentState(s: Session): void {
  clearTimeout(s.actionTimer)
  s.actionTimer = undefined
  s.agentAwaiting = undefined
  s.agentState = undefined
  s.background = undefined
}

/**
 * How long a v2 `requires_action` must last before it counts as the session
 * waiting on the user. The agent reports it for every permission request,
 * including the ones gurt answers itself at once (its own `complete` tool, an
 * auto-allow session's): without the grace each of those would flash "waiting
 * on you" and fire a notification. A request the user has to answer opens a
 * prompt, which counts at once.
 */
export const REQUIRES_ACTION_GRACE_MS = 2000

/** Whether the session's MCP servers can be changed right now: it is started,
 *  attached and fully idle — no turn, drain, load, start, recovery, poll,
 *  queued prompt or open permission request. */
export function canEditMcp(s: Session): boolean {
  return s.info.state === 'started' && !!s.attached && !s.busy && !s.draining &&
    !s.promptRunning && !s.nudgePending && !s.loading && !s.startInFlight &&
    !s.recovering && !s.polling && !s.pending.length && !s.pendingPermissions.size &&
    (!s.agentState || s.agentState === 'idle')
}

/** Whether a sleeping session's configuration (MCP servers, repos) can be
 *  changed right now: it is started, no adapter is attached, and nothing is
 *  on its way to attaching one — no start, wake, recovery, load, poll or
 *  turn, and no queued prompt that would wake it. Only the record changes;
 *  the next wake applies it under the normal start gate
 *  (docs/requirements-live-session-config.md §6). `canEditMcp` cannot answer
 *  this: it requires an attached adapter. */
export function canEditAsleep(s: Session): boolean {
  return s.info.state === 'started' && !s.attached && !s.busy && !s.draining &&
    !s.promptRunning && !s.nudgePending && !s.loading && !s.startInFlight &&
    !s.recovering && !s.polling && !s.pending.length && !s.pendingPermissions.size &&
    !s.mcpApplying && !s.reposApplying
}

/** How a change of MCP servers reaches this session
 *  (docs/requirements-live-session-config.md §4):
 *  - `asleep` — no adapter attached: only the record changes;
 *  - `in-place` — ACP v2 whose adapter applies a new list on the open
 *    connection (`session/resume` on the same connection);
 *  - `reconnect` — anything else: a fresh adapter process, resumed with the
 *    new list. */
export type McpApplyPath = 'asleep' | 'in-place' | 'reconnect'

export function mcpApplyPath(
  s: Session,
  conn: { protocol: { version: number; capabilities: { liveMcpUnavailable?: string | undefined } } } | undefined
): McpApplyPath {
  if (!s.attached || !conn) return 'asleep'
  return conn.protocol.version === 2 && !conn.protocol.capabilities.liveMcpUnavailable ? 'in-place' : 'reconnect'
}

/** Why the session's MCP servers cannot be changed right now, or undefined
 *  when they can — one predicate per path (§6). The reconnect path kills the
 *  adapter, so it also needs no background work running. */
export function mcpEditBlock(s: Session, path: McpApplyPath): string | undefined {
  if (s.info.state !== 'started') return 'MCP servers can be changed on a started session'
  if (s.mcpApplying || s.reposApplying) return 'Applying the previous change.'
  if (path === 'asleep') return canEditAsleep(s) ? undefined : 'MCP servers can be changed between turns'
  if (!canEditMcp(s)) return 'MCP servers can be changed between turns'
  if (path === 'reconnect' && s.background?.length)
    return 'MCP servers can be changed when no background work is running'
  return undefined
}

/** The snapshot's `liveMcp` for a started session. */
export function liveMcpOf(
  s: Session,
  conn: { protocol: { version: number; capabilities: { liveMcpUnavailable?: string | undefined } } } | undefined
): { connected: string[]; applying: boolean; editable: boolean; unavailable?: string | undefined; path: McpApplyPath } {
  const path = mcpApplyPath(s, conn)
  const applying = !!s.mcpApplying
  const block = applying ? undefined : mcpEditBlock(s, path)
  return {
    connected: s.attached ? s.attachedMcp ?? [] : [],
    applying,
    editable: !applying && !block,
    ...(block ? { unavailable: block } : {}),
    path
  }
}

/** A background task's title: the newest timeline entry for the same tool call
 *  or subagent, if there is one. */
export function backgroundTaskTitle(s: Session, item: BackgroundTask): string | undefined {
  if (!item.id) return undefined
  for (let i = s.entries.length - 1; i >= 0; i--) {
    const entry = s.entries[i]
    if (item.kind === 'tool_call' && entry?.kind === 'tool' && entry.toolCallId === item.id) return entry.title
    if (item.kind === 'subagent' && entry?.kind === 'subagent' && entry.childSessionId === item.id) return entry.title
  }
  return undefined
}
