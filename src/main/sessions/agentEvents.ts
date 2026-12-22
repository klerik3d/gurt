import { mcpToolOf, type Vocabulary } from '../../shared/agentVocabulary'
import {
  repoMode,
  roleReadsAdmin,
  sessionRole,
  writeRepos,
  type AgentDraftSummary,
  type AgentSessionRequest,
  type AgentSessionUpdate,
  type ChangeProposal,
  type ChatEntry,
  type ChatEntryBase,
  type ChatLogDelta,
  type SessionRole,
  type StoredProposal
} from '../../shared/types'
import type { EventTopic } from '../../shared/agentEvents'
import type { LivePlanState } from '../../shared/agentPlugin'
import type { AcpToolContent } from '../acp'
import type { AgentEvent, BackgroundWork, PermissionAnswer, PermissionRequest } from '../acpProtocol'
import { agentMain } from '../agentPlugins'
import type { Bus } from '../bus'
import type { GurtHooks, ProactiveHooks, RpmToolHooks } from '../mcp/gurtServer'
import { logPhase } from '../provision'
import { modeOption, normalizeConfigOptions } from './modes'
import {
  agentWorking,
  isTerminalToolStatus,
  REQUIRES_ACTION_GRACE_MS,
  roleSettlesTurns,
  syncAwaiting
} from './pure'
import { assertProposalFits, contractToolFor } from './turnContract'
import type { RpmTools } from '../../rpm/main'
import type { NewLogRecord, Session, SessionEvents } from './types'

// What the agent says back: session events and permission requests (decoded by
// the connection's protocol, `../acpProtocol`), and the calls its `gurt`
// tools make into the host (`complete`, ...).

/** What agentEvents.ts needs of the session manager: its state and the manager's own
 *  operations it calls back into. */
export interface AgentEventsCtx {
  readonly agentKinds: Map<string, string>
  append(s: Session, record: NewLogRecord): void
  readonly bus: Bus
  bySessionId(acpSessionId: string): Session | undefined
  cacheAgentConfig(s: Session): void
  cacheHint(s: Session): { cacheSeconds?: number }
  createAgentDraft(spawnerId: string, req: AgentSessionRequest): Promise<{ sessionId: string; title: string }>
  updateAgentDraft(spawnerId: string, sessionId: string, upd: AgentSessionUpdate): Promise<AgentDraftSummary>
  listAgentDrafts(spawnerId: string): AgentDraftSummary[]
  readonly events: SessionEvents
  onComplete(sessionId: string, p: ChangeProposal): void
  readonly rpmTools: RpmTools | undefined
  proactiveHooks(s: Session): ProactiveHooks
  push(s: Session, entry: ChatEntryBase): ChatEntry
  readonly sessions: Map<string, Session>
  toolDetail(this: void, content: AcpToolContent | undefined): string | undefined
  vocabulary(s: Session): Vocabulary
}

export function bySessionId(mgr: AgentEventsCtx, acpSessionId: string): Session | undefined {
  return [...mgr.sessions.values()].find((s) => s.acpSessionId === acpSessionId)
}

/** Flatten ACP tool-call content blocks into a plain-text preview. Tokens stay
 *  tokens here, like every other inbound field — the chat view reveals them. */
export function toolDetail(content: AcpToolContent | undefined): string | undefined {
  if (!content?.length) return undefined
  const parts: string[] = []
  for (const c of content) {
    if (c.type === 'diff') {
      parts.push(`--- ${c.path ?? ''}\n${c.newText ?? ''}`.slice(0, 2000))
    } else if (c.type === 'content' && c.content?.type === 'text') {
      parts.push((c.content.text ?? '').slice(0, 2000))
    }
  }
  return parts.length ? parts.join('\n') : undefined
}

/**
 * What the agent says about a session (`AgentEvent`, decoded by the
 * connection's protocol). A variant the protocol could not read, or one gurt
 * does not handle, arrives as `other`: it still counts as the agent speaking.
 */
export function onAgentEvent(mgr: AgentEventsCtx, acpSessionId: string, ev: AgentEvent): void {
  const s = mgr.bySessionId(acpSessionId)
  if (!s) return
  // The end of a history replay a resume asked for (v2): what follows is live.
  // (gurt asks for none today — a v2 resume has no replay to drop.)
  if (ev.type === 'replay_complete') {
    s.replaying = undefined
    return
  }
  // A v1 `session/load` replays the history gurt already has.
  if (s.replaying) return
  if (s.startTiming?.promptSent) {
    logPhase(s.info.id, 'start-to-first-update', Date.now() - s.startTiming.since)
    s.startTiming = undefined
  }
  switch (ev.type) {
    case 'message_chunk': {
      const kind = ev.kind
      const received = ev.text
      if (!received) return
      // Inbound text goes onto the timeline exactly as the agent wrote it,
      // tokens included: a token split across two chunks is whole again in the
      // accumulated entry, and the chat view reveals it at render time.
      const text = received
      const last = s.entries[s.entries.length - 1]
      const messageId = kind === 'agent' && ev.messageId ? ev.messageId : undefined
      // A new message id starts a new entry, so each entry names exactly one
      // fork point; chunks without ids (or of one message) still merge.
      if (last && last.kind === kind && (!messageId || messageId === last.acpMessageId)) {
        mgr.append(s, { type: 'append', id: last.id, text, at: Date.now() })
      } else {
        mgr.push(s, { kind, text, ...(messageId ? { acpMessageId: messageId } : {}) })
      }
      break
    }
    case 'message':
    case 'tool_upsert':
    case 'tool_content':
      updateV2Timeline(s.entries, ev, (record) => mgr.append(s, record),
        (entry) => mgr.push(s, entry), mgr.toolDetail)
      break
    case 'subagent': {
      const current = findLast(s, (e) =>
        (e.kind === 'subagent' && e.childSessionId === ev.childSessionId) ||
        (e.kind === 'tool' && e.toolKind === 'subagent' && e.toolCallId === `subagent:${ev.childSessionId}`))
      const previous = current?.kind === 'subagent' ? current : undefined
      const title = ev.title ?? previous?.title ?? (current?.kind === 'tool' ? legacySubagentTitle(current.title) : undefined) ?? 'Untitled'
      const state = ev.state ?? previous?.state ?? 'unknown'
      const entries = previous?.entries ?? []
      const card = { kind: 'subagent' as const, childSessionId: ev.childSessionId, title, state, entries }
      const entryId = current?.id ?? mgr.push(s, card).id
      if (current && (!previous || previous.title !== title || previous.state !== state))
        mgr.append(s, { type: 'entry', entry: {
          ...card, id: entryId, ...(current.at !== undefined ? { at: current.at } : {})
        } })
      const event = ev.event
      if (event?.type === 'message' || event?.type === 'tool_upsert' || event?.type === 'tool_content') {
        const append = (delta: ChatLogDelta): void => mgr.append(s, { type: 'subagent_log', id: entryId, delta })
        updateV2Timeline(entries, event, append, (entry) => append({
          type: 'entry', entry: { ...entry, id: (entries.at(-1)?.id ?? 0) + 1, at: Date.now() }
        }), mgr.toolDetail)
      }
      if (s.background?.some((item) => item.kind === 'subagent' && item.id === ev.childSessionId))
        mgr.bus.emit('session.changed', { sessionId: s.info.id })
      break
    }
    case 'tool_call': {
      const u = ev
      const detail = mgr.toolDetail(u.content)
      mgr.push(s, {
        kind: 'tool',
        toolCallId: u.toolCallId,
        title: u.title ?? u.kind ?? 'tool call',
        status: u.status ?? 'pending',
        ...(u.kind ? { toolKind: u.kind } : {}),
        ...(detail ? { detail } : {}),
        ...(isTerminalToolStatus(u.status) ? { endAt: Date.now() } : {})
      })
      break
    }
    case 'tool_call_update': {
      const u = ev
      const entry = s.entries.find((e) => e.kind === 'tool' && e.toolCallId === u.toolCallId)
      if (entry && entry.kind === 'tool') {
        const detail = mgr.toolDetail(u.content)
        mgr.append(s, {
          type: 'patch',
          id: entry.id,
          patch: {
            ...(u.status ? { status: u.status } : {}),
            ...(u.title ? { title: u.title } : {}),
            ...(detail ? { detail } : {}),
            ...(isTerminalToolStatus(u.status) && entry.endAt == null ? { endAt: Date.now() } : {})
          }
        })
      }
      break
    }
    case 'plan': {
      s.plan = ev.entries
      mgr.bus.emit('session.changed', { sessionId: s.info.id })
      break
    }
    case 'commands': {
      s.commands = ev.commands
      mgr.cacheAgentConfig(s)
      mgr.bus.emit('session.changed', { sessionId: s.info.id })
      break
    }
    case 'mode': {
      if (s.modes) s.modes.currentModeId = ev.currentModeId
      else s.modes = { currentModeId: ev.currentModeId, availableModes: [] }
      mgr.cacheAgentConfig(s)
      mgr.bus.emit('session.changed', { sessionId: s.info.id })
      break
    }
    case 'config_options': {
      s.configOptions =
        normalizeConfigOptions(ev.configOptions, mgr.agentKinds.get(s.info.agent ?? '')) ??
        s.configOptions
      mgr.cacheAgentConfig(s)
      mgr.bus.emit('session.changed', { sessionId: s.info.id })
      break
    }
    case 'usage': {
      const u = ev
      const agent = s.info.agent
      const usageMeta = agent ? agentMain(mgr.agentKinds.get(agent))?.usageMeta : undefined
      if (agent && usageMeta) {
        // Plan state some adapters attach to their usage reports. Where the
        // reports patch each other (v2), the plugin merges this one into what
        // the session's earlier ones said; returning that state unchanged
        // means the patch said nothing about the plan — nothing to act on.
        const prev = u.metaPatch ? (s.planState ?? { windows: [] }) : undefined
        const state = usageMeta(u.metaPatch ? u.meta : (u.meta ?? undefined), prev)
        // What this report itself says, read on its own: only a refusal it
        // states is this turn's — the merged state keeps an earlier turn's.
        const own = u.metaPatch ? usageMeta(u.meta, undefined) : state
        if (u.metaPatch) s.planState = state
        // A report stating a refusal marks the turn even when the merged
        // state already held one (the same refusal, restated).
        if (own.rejected && s.busy) s.turnRejected = true
        if (state !== prev) {
          if (!planSays(state) && prev && planSays(prev))
            // Cleared (`null`): what the session's reports had told the plan
            // store is withdrawn there too.
            mgr.bus.emit('agent.planUsageCleared', { agent, ...prev })
          else if (planSays(state)) mgr.bus.emit('agent.planUsage', { agent, ...state })
        }
      }
      s.usage = { used: u.used, size: u.size, ...(u.cost ? { cost: u.cost } : {}) }
      mgr.bus.emit('session.changed', { sessionId: s.info.id })
      break
    }
    case 'background_controls':
      if (s.background?.length) mgr.bus.emit('session.changed', { sessionId: s.info.id })
      break
    case 'state': {
      onAgentState(mgr, s, ev.state, ev.background)
      break
    }
    case 'compaction': {
      // The agent compacted the conversation (v2): worth a line once it is
      // over, since everything after it reads a summary of what came before.
      const text =
        ev.status === 'completed' ? 'context compacted' : ev.status === 'failed' ? 'context compaction failed' : undefined
      if (text) mgr.push(s, { kind: 'system', text })
      break
    }
    default:
      break // `other` — nothing gurt shows
  }
}

/**
 * The agent's report of its own activity (v2 `state_update`): its foreground
 * state, and the background work it lists. gurt's turn ends on the protocol's
 * own signal; this is what the rest of gurt reads —
 *
 *  - whether the agent works on its own (background work, or a cycle outside
 *    gurt's turn): such a session is not idle, so its container stays up
 *    (`session.agentWork` on each change; `isSessionIdle`);
 *  - whether it waits on the user (`requires_action`), which joins the open
 *    permission prompts in `session.awaiting` after a grace.
 */
function onAgentState(mgr: AgentEventsCtx,
  s: Session,
  state: string,
  background: BackgroundWork[] | undefined): void {
  const wasWorking = agentWorking(s)
  const before = s.background
  s.agentState = state
  // Not reported reads as none known: gurt cannot hold a container for work
  // it is never told the end of.
  s.background = background?.length ? background : undefined
  if (state === 'requires_action') {
    // Repeated snapshots of the same state keep the running grace.
    if (!s.agentAwaiting && !s.actionTimer) {
      const timer = setTimeout(() => {
        // Cleared since, or the session was deleted meanwhile.
        if (s.actionTimer !== timer || mgr.sessions.get(s.info.id) !== s) return
        s.actionTimer = undefined
        s.agentAwaiting = true
        syncAwaiting(mgr.bus, s)
        mgr.bus.emit('session.changed', { sessionId: s.info.id })
      }, REQUIRES_ACTION_GRACE_MS)
      timer.unref?.()
      s.actionTimer = timer
    }
  }
  const awaitingEnded = state !== 'requires_action' && !!s.agentAwaiting
  if (state !== 'requires_action') {
    clearTimeout(s.actionTimer)
    s.actionTimer = undefined
    s.agentAwaiting = undefined
    if (awaitingEnded) syncAwaiting(mgr.bus, s)
  }
  const working = agentWorking(s)
  if (working !== wasWorking) mgr.bus.emit('session.agentWork', { sessionId: s.info.id, working })
  const backgroundChanged = before?.length !== s.background?.length ||
    before?.some((item, i) => item.kind !== s.background?.[i]?.kind || item.id !== s.background?.[i]?.id)
  if (awaitingEnded || working !== wasWorking || backgroundChanged)
    mgr.bus.emit('session.changed', { sessionId: s.info.id })
}

/** Whether a plan state says anything the plan store keeps. */
const planSays = (p: LivePlanState): boolean =>
  p.windows.length > 0 || p.overage !== undefined || p.rejected !== undefined

/** Cap on a tool call's preview built from streamed content chunks (v2). */
const TOOL_DETAIL_MAX = 4000

/** The last timeline entry matching `pred`, searching from the end — where an
 *  entry still receiving updates almost always is. */
function findLast(s: Pick<Session, 'entries'>, pred: (e: ChatEntry) => boolean): ChatEntry | undefined {
  for (let i = s.entries.length - 1; i >= 0; i--) {
    const e = s.entries[i]
    if (e && pred(e)) return e
  }
  return undefined
}

const legacySubagentTitle = (title: string): string =>
  title.replace(/^Subagent: /, '').replace(/ — subagent view not implemented yet$/, '')

function updateV2Timeline(
  entries: ChatEntry[],
  ev: Extract<AgentEvent, { type: 'message' | 'tool_upsert' | 'tool_content' }>,
  append: (record: ChatLogDelta) => void,
  push: (entry: ChatEntryBase) => void,
  detailOf: AgentEventsCtx['toolDetail']
): void {
  switch (ev.type) {
    case 'message': {
      // v2: one message of `kind` per id; a thought and a message may share one.
      const entry = findLast({ entries }, (e) => e.kind === ev.kind && e.acpMessageId === ev.messageId)
      if (entry && 'text' in entry) {
        if (!ev.replace) {
          if (ev.text) append({ type: 'append', id: entry.id, text: ev.text, at: Date.now() })
        } else if (ev.text !== entry.text) {
          // Re-delivering the entry replaces it in the fold (applyLog).
          append({ type: 'entry', entry: { ...entry, text: ev.text, endAt: Date.now() } })
        }
      } else if (ev.text) {
        push({ kind: ev.kind, text: ev.text, acpMessageId: ev.messageId })
      }
      break
    }
    case 'tool_upsert': {
      // v2 defaults: an unset title shows as the generic one, kind `other`,
      // status `pending` — what `null` resets a field to.
      const u = ev
      const entry = findLast({ entries }, (e) => e.kind === 'tool' && e.toolCallId === u.toolCallId)
      const detail = u.content !== undefined ? (detailOf(u.content) ?? '') : undefined
      const status = u.status === null ? 'pending' : u.status
      const kind = u.kind === null ? 'other' : u.kind
      if (entry && entry.kind === 'tool') {
        const title = u.title === null ? (kind ?? entry.toolKind ?? 'tool call') : u.title
        append({
          type: 'patch',
          id: entry.id,
          patch: {
            ...(status ? { status } : {}),
            ...(title ? { title } : {}),
            ...(kind ? { toolKind: kind } : {}),
            ...(detail !== undefined ? { detail } : {}),
            ...(isTerminalToolStatus(status) && entry.endAt == null ? { endAt: Date.now() } : {})
          }
        })
      } else {
        push({
          kind: 'tool',
          toolCallId: u.toolCallId,
          title: u.title ?? kind ?? 'tool call',
          status: status ?? 'pending',
          ...(kind ? { toolKind: kind } : {}),
          ...(detail ? { detail } : {}),
          ...(isTerminalToolStatus(status) ? { endAt: Date.now() } : {})
        })
      }
      break
    }
    case 'tool_content': {
      const u = ev
      const more = detailOf(u.content)
      const entry = findLast({ entries }, (e) => e.kind === 'tool' && e.toolCallId === u.toolCallId)
      if (entry && entry.kind === 'tool') {
        if (!more) break
        // Text continuing text joins it; anything else starts a new line.
        const sep = entry.detail && !u.joinsPrevious ? '\n' : ''
        const detail = `${entry.detail ?? ''}${sep}${more}`
        append({ type: 'patch', id: entry.id, patch: { detail: detail.slice(0, TOOL_DETAIL_MAX) } })
      } else {
        // A chunk may come before the call's first update: it creates it.
        push({ kind: 'tool', toolCallId: u.toolCallId, title: 'tool call', status: 'pending', ...(more ? { detail: more } : {}) })
      }
      break
    }
  }
}

/** What a permission prompt shows under its title: what the agent says the
 *  request is about (v2) — the command and where it would run, or the tool
 *  call's own title when the prompt has a title of its own — and why it asks.
 *  Agent text, shown as text. Undefined when there is nothing beyond the title. */
export function permissionDetail(req: PermissionRequest): string | undefined {
  const lines: string[] = []
  const sub = req.subject
  if (sub?.type === 'command') {
    lines.push(`$ ${sub.command}`)
    if (sub.cwd) lines.push(`in ${sub.cwd}`)
  } else if (sub?.title && sub.title !== req.title) {
    lines.push(sub.title)
  }
  if (req.description) lines.push(req.description)
  return lines.length ? lines.join('\n') : undefined
}

/** The option that says "yes, this once" — or any yes. */
const allowOption = (options: PermissionRequest['options']): string | undefined =>
  (options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind?.startsWith('allow')))?.optionId

/** Permission requests are interactive — use session modes (e.g. a
 *  bypass/accept-edits mode) to reduce how often the agent asks. Two kinds
 *  are answered without asking: gurt's own tools, and — in an auto-allowing
 *  session whose agent has neither modes nor a mode-like option to put it
 *  in — every request. */
export function onPermission(mgr: AgentEventsCtx, req: PermissionRequest): PermissionAnswer | Promise<PermissionAnswer> {
  const s = mgr.bySessionId(req.sessionId)
  const options = req.options
  const title = req.title ?? 'permission request'
  if (!s) return { outcome: 'cancelled' }

  // The gurt tools are our own plumbing: every turn must end with `complete`,
  // and `create_session` only ever produces an inert draft the user still has
  // to launch — that launch *is* the approval step, so a permission prompt
  // here is pure friction (and a walked-away session would hang on it).
  // Always allow, no timeline entry. Recognized by the session's agent's own
  // MCP tool-title format (its plugin's `toolTitles`), on the tool's name or
  // the call's title where the request names its tool call (v2), else on the
  // request's title.
  const vocabulary = mgr.vocabulary(s)
  const sub = req.subject?.type === 'tool_call' ? req.subject : undefined
  const named = [sub?.name, sub?.title, req.title].filter((t): t is string => !!t)
  if (named.some((t) => mcpToolOf(t, vocabulary.toolTitles)?.server === 'gurt')) {
    const allow = allowOption(options)
    if (allow) return { outcome: 'selected', optionId: allow }
  }

  // Auto-allow without a mode to carry it (plan decision 9): the agent asks
  // because it cannot be told not to, so gurt says yes for the user — as
  // quietly as an auto mode would have let the call through.
  if (req.modeless && (s.info.autoAllow ?? true) && !modeOption(s.configOptions, vocabulary.modes)) {
    const allow = allowOption(options)
    if (allow) return { outcome: 'selected', optionId: allow }
  }

  const detail = permissionDetail(req)
  const entry = mgr.push(s, { kind: 'permission', title, options, ...(detail ? { detail } : {}) })
  return new Promise((resolve) => {
    const settle = (answer: PermissionAnswer): void => {
      req.signal?.removeEventListener('abort', withdrawn)
      resolve(answer)
    }
    // The agent withdrew the request (v2 `$/cancel_request`), or the
    // connection is gone: the prompt closes as unanswered.
    const withdrawn = (): void => {
      if (s.pendingPermissions.get(entry.id) !== settle) return
      s.pendingPermissions.delete(entry.id)
      s.permissionCalls?.delete(entry.id)
      mgr.append(s, { type: 'patch', id: entry.id, patch: { chosen: 'cancelled' } })
      settle({ outcome: 'cancelled' })
      syncAwaiting(mgr.bus, s)
      mgr.bus.emit('session.changed', { sessionId: s.info.id })
    }
    s.pendingPermissions.set(entry.id, settle)
    // What the request is about, so a cancel of the foreground can tell a
    // request for background work (which stays) from the rest.
    if (sub) (s.permissionCalls ??= new Map()).set(entry.id, sub.toolCallId)
    syncAwaiting(mgr.bus, s)
    if (req.signal?.aborted) withdrawn()
    else req.signal?.addEventListener('abort', withdrawn, { once: true })
  })
}

/**
 * A `complete` call landed for this session (via the per-session `gurt` MCP
 * server). Records the turn as complete, stores a proposal when there is work to
 * ship, adds a system timeline line, and — for outcome=changes — emits
 * `session.proposal`, the seam the committer stage consumes. Fires even outside a
 * busy turn (a benign late POST): the proposal/events still update.
 */
export function onComplete(mgr: AgentEventsCtx, sessionId: string, p: ChangeProposal): void {
  const s = mgr.sessions.get(sessionId)
  if (!s) return
  // Before anything is recorded: a refused call is the agent's to correct
  // (an `isError` tool result), not a turn that completed.
  assertProposalFits(writeRepos(s.info), p)
  // An executor's call counts only inside a round-trip of its logical turn
  // (t3v2 §4.1): a straggler landing outside `busy` belongs to no turn.
  const inTurn = s.turn !== undefined && s.busy
  if (!s.turn || inTurn) s.turnComplete = true
  const stored: StoredProposal = { ...p, at: new Date().toISOString() }
  if (s.turn && inTurn) s.turn.complete = stored
  let text: string
  if (p.outcome === 'changes') {
    s.proposal = stored
    const subjects = [
      ...(p.commit ? [p.commit.subject] : []),
      ...(p.repos ?? []).map((r) => `${r.repo}: ${r.commit.subject}`)
    ]
    text = `complete: changes — ${subjects.join('; ')}`
  } else if (p.outcome === 'blocked') {
    text = `complete: blocked — ${p.reason ?? ''}`
  } else {
    text = 'complete: no_changes'
  }
  // push emits session.log + session.changed + schedulePersist.
  mgr.push(s, { kind: 'system', text })
  if (p.outcome === 'changes' && s.proposal)
    mgr.bus.emit('session.proposal', { sessionId, ref: s.ref, proposal: s.proposal })
}

/** What the session's `gurt` server may do on its behalf: the role (which
 *  decides its tool set and instructions) plus the callbacks that route into
 *  this manager. Rebuilt on every start/attach, so a re-ensured server always
 *  talks to the live session record. */
export function gurtHooks(mgr: AgentEventsCtx, s: Session): GurtHooks {
  const role = sessionRole(s.info)
  return {
    role,
    mounts: s.info.repos.map((repo) => ({ repo, mode: repoMode(s.info, repo) })),
    onComplete: (p) => mgr.onComplete(s.info.id, p),
    onCreateSession: (req) => mgr.createAgentDraft(s.info.id, req),
    // Bound to this session's id, never one the agent names: a session edits
    // only the drafts it made itself.
    onUpdateSession: (sessionId, upd) => mgr.updateAgentDraft(s.info.id, sessionId, upd),
    onListDrafts: () => mgr.listAgentDrafts(s.info.id),
    // The workspace is bound here, from the session's own record — the one
    // parameter the agent can never express (§3.2 of
    // docs/requirements-session-operator.md).
    // Which half of the surface it gets is the server's to apply, from the
    // role (`roleWritesAdmin`).
    ...(roleReadsAdmin(role) ? { admin: mgr.events.adminFor(s.ref.workspace, s.info.id) } : {}),
    // Same binding for a proactive run: the agent is the scope the run lives
    // in, never a name the run supplies.
    ...(role === 'proactive' ? { proactive: mgr.proactiveHooks(s) } : {}),
    // The watcher's tools, bound the same way (docs/requirements-watchers.md §4).
    ...(role === 'watcher' ? { watcher: mgr.events.watcherFor(s.ref.workspace, s.ref.task, s.info.id) } : {}),
    // §13: the agent kind's cache lifetime, for the watcher's instructions.
    ...(role === 'watcher' ? mgr.cacheHint(s) : {}),
    // Event topics (docs/requirements-agent-events.md): the orchestrator's
    // subscriptions, a proactive run's `emits`.
    ...topicsOf(mgr, s, role),
    // RPM's tools (t3v2 §4.3): only while RPM has registered them.
    ...rpmHooks(mgr, s, role)
  }
}

function topicsOf(mgr: AgentEventsCtx, s: Session, role: SessionRole): { topics?: EventTopic[] } {
  if (role !== 'watcher' && role !== 'proactive') return {}
  const topics = mgr.events.eventTopicsFor?.(s.ref.workspace, s.ref.task, s.info.id)
  return topics?.length ? { topics } : {}
}

function rpmHooks(mgr: AgentEventsCtx, s: Session, role: SessionRole): { rpm?: RpmToolHooks } {
  const t = mgr.rpmTools
  if (!t || !roleSettlesTurns(role)) return {}
  const defs = t.for(role)
  const instructions = t.instructions(role)
  if (!defs.length && !instructions) return {}
  return { rpm: { defs, instructions, call: (name, input) => onRpmTool(mgr, s.info.id, name, input) } }
}

/**
 * An RPM tool call (t3v2 §4.3, §5): only inside a round-trip of the session's
 * logical turn; RPM checks it (`call` throws to refuse — the agent gets
 * `isError`), and an accepted one is filed into the turn's `tools`, which
 * `SettledTurn` carries. The role's contract tool (`submit_review` for a
 * reviewer) completes the turn, as `complete` does an executor's.
 */
function onRpmTool(mgr: AgentEventsCtx, sessionId: string, name: string, input: unknown): string {
  const s = mgr.sessions.get(sessionId)
  const t = mgr.rpmTools
  if (!s || !t) throw new Error(`${name}: gurt's review is not available right now`)
  const turn = s.turn !== undefined && s.busy ? s.turn : undefined
  if (!turn) throw new Error(`${name}: no turn is running — call it during your turn, before you finish it`)
  const r = t.call(sessionId, name, input)
  turn.tools.push({ name, payload: r.payload })
  if (contractToolFor(sessionRole(s.info)) === name) s.turnComplete = true
  return r.text
}

/** A proactive run's tools, bound to its own workspace, agent and session.
 *  `finish_run` is its turn contract: it satisfies the nudge the way
 *  `complete` does an executor's. */
export function proactiveHooks(mgr: AgentEventsCtx, s: Session): ProactiveHooks {
  const id = s.info.id
  const inner = mgr.events.proactiveFor(s.ref.workspace, s.ref.task, id)
  return {
    ...inner,
    finishRun: async (input) => {
      const result = await inner.finishRun(input)
      const live = mgr.sessions.get(id)
      if (live) {
        live.turnComplete = true
        mgr.push(live, { kind: 'system', text: `finish_run — ${input.summary}` })
      }
      return result
    }
  }
}
