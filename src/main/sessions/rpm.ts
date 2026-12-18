import { rpmActor, rpmCause } from '../../shared/aim/cause'
import type { StartBy } from '../../shared/aim/types'
import { MCP_DEFS } from '../../shared/mcp'
import {
  sanitizeSessionNetwork,
  sessionRole,
  writeRepos,
  type ChatEntry,
  type ChatEntryBase,
  type EnvRef,
  type McpSelection,
  type SessionInfo,
  type SessionNetwork,
  type SessionRole,
  type SkillSelection
} from '../../shared/types'
import type { PlanHold } from '../../shared/planUsage'
import { chatLineSummary, type RanOn, type RpmChatLine } from '../../rpm/core'
import { modelAndEffort } from '../../shared/agentConfig'
import type { SessionFacts } from '../../rpm/main'
import type { Bus } from '../bus'
import { createLogger } from '../log'
import { onUnparsed, submit, type QueueingCtx } from './invocations'
import { turnSeqOf } from './pure'
import type { CreateAction, DraftInheritance, Session } from './types'

const log = createLogger('sessions')

// What RPM asks of the session manager (t3v2 §4.1, `SessionsPort`): host
// messages to an executor, its reviewers, RPM's chat lines, and the facts it
// reads back. The adapter is src/main/rpmPorts/sessions.ts.

/** What rpm.ts needs of the session manager. */
export interface RpmCtx extends QueueingCtx {
  readonly bus: Bus
  /** The kind of an agent instance (agents.json), for its option view. */
  agentKind(agentId: string): string | undefined
  createSession(ref: EnvRef, repos: string[], agentId: string, startPrompt: string, action: CreateAction, mcp?: McpSelection[], autoAllow?: boolean, configValues?: Record<string, string | boolean>, role?: SessionRole, skills?: SkillSelection[], network?: SessionNetwork, repoModes?: Partial<Record<string, unknown>>): SessionInfo
  drainPending(s: Session): Promise<void>
  inheritanceOf(info: SessionInfo): DraftInheritance
  limitHold(s: Session): PlanHold | undefined
  pendingSeq: number
  persistNow(s: Session): Promise<void>
  push(s: Session, entry: ChatEntryBase): ChatEntry
  readonly sessions: Map<string, Session>
  startNowOrQueue(sessionId: string, by: StartBy): void
}

/** Where RPM's message with this key is (t3v2 §4.1 `sent`). */
export function sent(mgr: RpmCtx, sessionId: string, key: string): 'queued' | 'taken' | 'unknown' {
  const s = mgr.sessions.get(sessionId)
  if (!s) return 'unknown'
  if (s.pending.some((p) => p.origin && 'rpm' in p.origin && p.origin.rpm === key)) return 'queued'
  if (s.rpmTaken?.includes(key) || s.turn?.key === key || s.carry?.key === key || s.lastSettled?.key === key) return 'taken'
  return 'unknown'
}

/**
 * A host message to an executor (t3v2 §4.1 `send`): queued like a typed one
 * but not the user's act — `auto`, kept when the user types, it does not
 * resume an interrupted session. The chat shows it as `line`. Idempotent by
 * key: a message already queued or taken is not queued again.
 */
export async function send(mgr: RpmCtx, sessionId: string, m: { key: string; text: string; line: RpmChatLine }): Promise<void> {
  const s = mgr.sessions.get(sessionId)
  if (!s) throw new Error('unknown session')
  if (sent(mgr, sessionId, m.key) !== 'unknown') return
  if (s.info.state !== 'started') throw new Error('session is not started')
  const { id } = submit(mgr, s, {
    actor: rpmActor(m.key, onUnparsed),
    cause: rpmCause(m.key, onUnparsed),
    via: 'rpm',
    text: m.text,
    auto: true,
    origin: { rpm: m.key, line: m.line }
  }, 'back')
  await mgr.persistNow(s)
  void mgr.drainPending(s)
  // Same as a typed prompt: a message still waiting is announced now, and the
  // queue handoff hears that the clone is wanted.
  if (s.pending.some((p) => p.id === id)) {
    mgr.bus.emit('session.changed', { sessionId })
    mgr.bus.emit('session.promptQueued', { sessionId })
  }
}

/** RPM's lines in the session's chat log, with their entry ids (`SessionsPort.chatRefs`). */
export function chatRefs(mgr: RpmCtx, sessionId: string): { executor: string; run: number; seq: number; items: string[]; entryId: number }[] {
  const s = mgr.sessions.get(sessionId)
  if (!s) return []
  return s.entries.flatMap((e) =>
    e.kind === 'system' && e.rpm
      ? [{ executor: e.rpm.executor, run: e.rpm.run, seq: e.rpm.seq, items: e.rpm.items.map((i) => i.id), entryId: e.id }]
      : []
  )
}

/** RPM's service line in the session's chat (t3v2 §10.2); its entry id. */
export function chatLine(mgr: RpmCtx, sessionId: string, line: RpmChatLine): number | undefined {
  const s = mgr.sessions.get(sessionId)
  if (!s) return undefined
  return mgr.push(s, { kind: 'system', text: chatLineSummary(line), rpm: line }).id
}

/** Replace an RPM line in place (`SessionsPort.patchChatLine`): the check line as its step goes on.
 *  Only a line of the same journal entry is replaced; anything else is left alone. */
export function patchChatLine(
  mgr: Pick<RpmCtx, 'sessions'>,
  sessionId: string,
  entryId: number,
  line: RpmChatLine,
  write: (s: Session, id: number, patch: { text: string; rpm: RpmChatLine }) => void
): void {
  const s = mgr.sessions.get(sessionId)
  const e = s?.entries.find((x) => x.id === entryId)
  if (!s || e?.kind !== 'system' || !e.rpm || e.rpm.executor !== line.executor || e.rpm.run !== line.run || e.rpm.seq !== line.seq) return
  write(s, entryId, { text: chatLineSummary(line), rpm: line })
}

/**
 * Create a reviewer and start it at once (t3v2 §6.4): in the executor's scope
 * with its env and inheritance (auto-allow, skills, network, MCP with the
 * built-ins cut to read-only), every repo `read`, the requested agent, options,
 * title and prompt. Idempotent by key (`reviewerOf.key`). Persisted before it
 * starts, so a crash in between leaves the record the next call finds. Exempt
 * from the scope's cap; a plan hold on its account queues it.
 */
export async function createReviewer(mgr: RpmCtx, r: {
  key: string
  executor: string
  agent: string
  options: Record<string, string | boolean>
  title: string
  prompt: string
  line: RpmChatLine
}): Promise<string> {
  for (const s of mgr.sessions.values()) if (s.info.reviewerOf?.key === r.key) return s.info.id
  const ex = mgr.sessions.get(r.executor)
  if (!ex) throw new Error('unknown session')
  const inherit = mgr.inheritanceOf(ex.info)
  const info = mgr.createSession(
    ex.ref,
    [...ex.info.repos],
    r.agent,
    r.prompt,
    'draft',
    (inherit.mcp ?? []).map((m) => (MCP_DEFS.some((d) => d.id === m.id) ? { ...m, mode: 'read-only' as const } : { ...m })),
    inherit.autoAllow ?? true,
    { ...r.options },
    'reviewer',
    inherit.skills?.map((k) => ({ ...k })),
    sanitizeSessionNetwork(inherit.network),
    Object.fromEntries(ex.info.repos.map((repo) => [repo, 'read' as const]))
  )
  const s = mgr.sessions.get(info.id)!
  s.info.reviewerOf = { executor: r.executor, key: r.key }
  s.info.title = r.title
  s.startLine = r.line
  await mgr.persistNow(s)
  mgr.bus.emit('tree.changed', undefined)
  log.info('session.reviewer', { s: info.id, executor: r.executor, key: r.key })
  mgr.startNowOrQueue(info.id, { actor: rpmActor(r.key, onUnparsed), cause: rpmCause(r.key, onUnparsed) })
  return info.id
}

/** The message that opened a logical turn: the user's, or DPM's
 *  (requirements-delivery.md §5.4, which RPM treats like the user's). */
const opensTurn = (e: ChatEntry): e is ChatEntry & { turn: string } =>
  (e.kind === 'user' || (e.kind === 'system' && !!e.dpm)) && !!e.turn

/** What the user typed to this session after turn `afterTurnId` (or from the
 *  start): the user messages that opened its logical turns, and DPM's
 *  messages that did (a fix is part of the task the reviewer reviews). */
export function userPrompts(mgr: RpmCtx, sessionId: string, afterTurnId?: string): string[] {
  const s = mgr.sessions.get(sessionId)
  if (!s) return []
  const after = afterTurnId === undefined ? 0 : turnSeqOf(afterTurnId)
  // TODO(rpm): the texts are as the agent saw them — masked tokens stay tokens.
  return s.entries.flatMap((e) => (opensTurn(e) && turnSeqOf(e.turn) > after && 'text' in e ? [e.text] : []))
}

/** The write clones' snapshot before the message (the user's, or DPM's) that opened this turn. */
export function checkpointBefore(mgr: RpmCtx, sessionId: string, turnId: string): { repo: string; commit: string }[] | undefined {
  const e = mgr.sessions.get(sessionId)?.entries.find((x) => opensTurn(x) && x.turn === turnId)
  return e && (e.kind === 'user' || e.kind === 'system') && e.checkpoint?.length ? e.checkpoint.map((c) => ({ ...c })) : undefined
}

/** The write clones' snapshot before the first turn after `afterTurnId` (or the
 *  session's first turn): where work nobody has reviewed or delivered yet
 *  begins — a run or a source opened after the fact (catch-up) starts there. */
export function firstCheckpointAfter(mgr: RpmCtx, sessionId: string, afterTurnId?: string): { repo: string; commit: string }[] | undefined {
  const s = mgr.sessions.get(sessionId)
  if (!s) return undefined
  const after = afterTurnId === undefined ? 0 : turnSeqOf(afterTurnId)
  for (const e of s.entries) {
    if (!opensTurn(e) || turnSeqOf(e.turn) <= after) continue
    if ((e.kind === 'user' || e.kind === 'system') && e.checkpoint?.length) return e.checkpoint.map((c) => ({ ...c }))
  }
  return undefined
}

/** The client, model and effort the session runs on now (`SessionsPort.ranOn`): its
 *  live options with its own picks over them, as its Config tab shows them. */
export function ranOn(mgr: RpmCtx, sessionId: string): RanOn | undefined {
  const s = mgr.sessions.get(sessionId)
  const agent = s?.info.agent
  if (!s || !agent) return undefined
  const { model, effort } = modelAndEffort(s.configOptions, s.info.configValues, mgr.agentKind(agent))
  return { agent, ...(model !== undefined && { model }), ...(effort !== undefined && { effort }) }
}

/** `SessionFacts` (t3v2 §4.1 `info`). */
export function facts(mgr: RpmCtx, sessionId: string): SessionFacts | undefined {
  const s = mgr.sessions.get(sessionId)
  if (!s) return undefined
  const until = mgr.limitHold(s)?.until
  return {
    id: s.info.id,
    ws: s.ref.workspace,
    task: s.ref.task,
    title: s.info.title,
    role: sessionRole(s.info),
    agent: s.info.agent ?? '',
    writeRepos: writeRepos(s.info),
    state: s.info.state,
    ...(until ? { planHoldUntil: until } : {}),
    ...(s.info.reviewerOf ? { reviewerOf: { ...s.info.reviewerOf } } : {}),
    startPrompt: s.info.startPrompt
  }
}
