import { aimEvent, type AimEventData, type AimEventType } from '../../shared/aim/events'
import { UNKNOWN, userCause } from '../../shared/aim/cause'
import type {
  Actor,
  Cause,
  InvocationOutcome,
  InvocationTag,
  InvocationVia,
  StartBy,
  TurnKind
} from '../../shared/aim/types'
import type { TurnRecord } from '../../shared/usage'
import { sessionRole } from '../../shared/types'
import { createLogger } from '../log'
import type { PendingPrompt, Session, SessionEvents } from './types'

const log = createLogger('sessions')

// The invocation door (docs/requirements-invocations.md). Every piece of work
// gurt puts into a session enters here, says who asked for it, in the name of
// what, and which kind of turn it starts; this module is the ONLY one that
// changes `Session.pending` or mints an invocation id
// (scripts/invocation-door.test.mjs holds it to that). Each step is a line in
// the journal: ids, actors, causes and outcomes — never a prompt, a reply or a
// tool's text.

/** What the door needs of the session manager. */
export interface InvocationsCtx {
  readonly agentKinds: ReadonlyMap<string, string>
  readonly events: Pick<SessionEvents, 'ledger'>
}

/** What the doors that queue work need besides: the queue's own id counter. */
export interface QueueingCtx extends InvocationsCtx {
  pendingSeq: number
}

/** Why the door took work out of a queue — a closed list, so the journal can be counted. */
export type DropReason =
  | 'user-typed'
  | 'cleared'
  | 'cancelled'
  | 'wake-withdrawn'
  | 'paused'
  | 'watcher-ended'
  | 'write-failed'

/** What a caller says about the work it queues. */
export interface SubmitRequest {
  actor: Actor
  cause: Cause
  via: InvocationVia
  text: string
  context?: PendingPrompt['context']
  images?: PendingPrompt['images']
  auto?: boolean
  origin?: PendingPrompt['origin']
  continues?: true
  queuedAt?: string
}

export type ContinuationRequest = Pick<SubmitRequest, 'text' | 'auto' | 'origin' | 'continues' | 'queuedAt'>

type Who = { actor: Actor; cause: Cause; legacy?: true | undefined }

// --- the journal ---------------------------------------------------------------

/** Write one event; never rejects, never throws. */
function journal<T extends AimEventType>(ctx: Pick<InvocationsCtx, 'events'>, s: Session, type: T, who: Who, data: AimEventData[T],
  at: { invocation?: string; turn?: string } = {}): Promise<void> {
  const write = ctx.events.ledger?.write
  if (!write) return Promise.resolve()
  try {
    const e = aimEvent(type, {
      actor: who.actor,
      cause: who.cause,
      subject: {
        session: s.info.id,
        workspace: s.ref.workspace,
        task: s.ref.task,
        ...(at.invocation ? { invocation: at.invocation } : {}),
        ...(at.turn ? { turn: at.turn } : {})
      },
      data,
      legacy: who.legacy
    })
    return Promise.resolve(write(e)).catch(() => {})
  } catch {
    return Promise.resolve()
  }
}

const whoOf = (t: { actor: Actor; cause: Cause; legacy?: true | undefined }): Who => ({ actor: t.actor, cause: t.cause, legacy: t.legacy })
const agentOf = (ctx: Pick<InvocationsCtx, 'agentKinds'>, s: Session): { agent: string; kind: string } => {
  const agent = s.info.agent ?? ''
  return { agent, kind: ctx.agentKinds.get(agent) ?? '' }
}
/** For the cause factories: a step key that does not parse is filed as `?` and logged. */
export const onUnparsed = (key: string): void => log.warn('aim.cause.unparsed', { key })

const mint = (s: Session): string => `inv:${s.info.id}:${++s.invSeq}`

// --- coming in -----------------------------------------------------------------

/** A new invocation, queued. */
export function submit(ctx: QueueingCtx, s: Session, req: SubmitRequest, place: 'back' | 'front'): PendingPrompt {
  const tag: InvocationTag = { invocation: mint(s), actor: req.actor, cause: req.cause, kind: 'initial', via: req.via }
  const p: PendingPrompt = {
    id: `p${++ctx.pendingSeq}`,
    queuedAt: req.queuedAt ?? new Date().toISOString(),
    text: req.text,
    ...(req.context ? { context: req.context } : {}),
    ...(req.images ? { images: req.images } : {}),
    ...(req.auto ? { auto: true } : {}),
    ...(req.origin ? { origin: req.origin } : {}),
    ...(req.continues ? { continues: true as const } : {}),
    inv: tag
  }
  if (place === 'front') s.pending.unshift(p)
  else s.pending.push(p)
  void journal(ctx, s, 'invocation.submitted', whoOf(tag), { role: sessionRole(s.info), ...agentOf(ctx, s), via: tag.via }, { invocation: tag.invocation })
  return p
}

/** What a session that was never told who started it is filed under. */
export const startedFallback = (s: Session): StartBy => ({ actor: UNKNOWN, cause: userCause(s.info.id) })

/** The start prompt (not queued): mints the id and returns the tag `runPrompt` takes. */
export function submitStart(ctx: InvocationsCtx, s: Session, by: StartBy | undefined = s.info.started): InvocationTag {
  const who = by ?? startedFallback(s)
  const tag: InvocationTag = { invocation: mint(s), actor: who.actor, cause: who.cause, kind: 'initial', via: 'start' }
  void journal(ctx, s, 'invocation.submitted', whoOf(tag), { role: sessionRole(s.info), ...agentOf(ctx, s), via: 'start' }, { invocation: tag.invocation })
  return tag
}

/** The session came up (before its first prompt). */
export function sessionStarted(ctx: InvocationsCtx, s: Session): void {
  const who = s.info.started ?? startedFallback(s)
  void journal(ctx, s, 'session.started', who, { role: sessionRole(s.info), ...agentOf(ctx, s) })
}

/** A continuation (`continue` | `resume`) of the session's open invocation, queued.
 *  With none open (a record from before step 1): a new legacy invocation of an unknown actor. */
export function queueContinuation(ctx: QueueingCtx, s: Session, kind: 'continue' | 'resume', via: InvocationVia,
  req: ContinuationRequest, place: 'back' | 'front'): PendingPrompt {
  const open = s.openInv
  const tag: InvocationTag = open
    ? { invocation: open.invocation, actor: open.actor, cause: open.cause, kind, via, ...(open.legacy ? { legacy: true as const } : {}) }
    : { invocation: mint(s), actor: UNKNOWN, cause: userCause(s.info.id), kind, via, legacy: true }
  const p: PendingPrompt = {
    id: `p${++ctx.pendingSeq}`,
    queuedAt: req.queuedAt ?? new Date().toISOString(),
    text: req.text,
    ...(req.auto ? { auto: true } : {}),
    ...(req.origin ? { origin: req.origin } : {}),
    ...(req.continues ? { continues: true as const } : {}),
    inv: tag
  }
  if (place === 'front') s.pending.unshift(p)
  else s.pending.push(p)
  // A legacy invocation is submitted first, then continued — a query for `resume` finds it either way.
  if (!open) void journal(ctx, s, 'invocation.submitted', whoOf(tag), { role: sessionRole(s.info), ...agentOf(ctx, s), via }, { invocation: tag.invocation })
  void journal(ctx, s, 'invocation.continued', whoOf(tag), { kind, via }, { invocation: tag.invocation })
  return p
}

// --- going out -----------------------------------------------------------------

/** The drain's take. */
export function takeNext(_ctx: InvocationsCtx, s: Session): PendingPrompt | undefined {
  return s.pending.shift()
}

/** Every removal from the queue: what `pred` says goes, each item that carries a tag is journaled
 *  with the reason. Returns the removed items, in queue order. */
export function drop(ctx: InvocationsCtx, s: Session, pred: (p: PendingPrompt) => boolean, reason: DropReason): PendingPrompt[] {
  const removed: PendingPrompt[] = []
  const kept: PendingPrompt[] = []
  for (const p of s.pending) (pred(p) ? removed : kept).push(p)
  s.pending = kept
  for (const p of removed)
    if (p.inv) void journal(ctx, s, 'invocation.dropped', whoOf(p.inv), { reason, via: p.inv.via }, { invocation: p.inv.invocation })
  // A continuation nobody is going to send leaves its invocation open for nothing.
  const open = s.openInv
  if (open && !s.promptRunning && removed.some((p) => p.inv?.invocation === open.invocation) && !kept.some((p) => p.inv?.invocation === open.invocation))
    s.openInv = undefined
  return removed
}

/** Put a queue back as it was (a rollback path). No journal events: nothing was dropped for good. */
export function restoreQueue(_ctx: InvocationsCtx, s: Session, items: PendingPrompt[]): void {
  s.pending = items
}

// --- the turns of an invocation ----------------------------------------------------

/** `runPrompt`'s first step (before its first await): the prompt's invocation is the session's open one. */
export function openFor(ctx: InvocationsCtx, s: Session, tag: InvocationTag | undefined, logicalTurn: string | undefined): InvocationTag {
  let t = tag
  if (!t) {
    // Queued before step 1: its own, legacy, invocation.
    t = { invocation: mint(s), actor: UNKNOWN, cause: userCause(s.info.id), kind: 'initial', via: 'user', legacy: true }
    void journal(ctx, s, 'invocation.submitted', whoOf(t), { role: sessionRole(s.info), ...agentOf(ctx, s), via: t.via }, { invocation: t.invocation })
  }
  const open = s.openInv
  if (t.kind !== 'initial' && open && open.invocation === t.invocation) {
    if (logicalTurn) open.logicalTurn = logicalTurn
  } else {
    s.openInv = {
      invocation: t.invocation,
      actor: t.actor,
      cause: t.cause,
      role: sessionRole(s.info),
      turns: 0,
      ...(logicalTurn ? { logicalTurn } : {}),
      ...(t.legacy ? { legacy: true as const } : {})
    }
  }
  return t
}

/** A round-trip begins: counted in the open invocation (the first step of `sendTurn`). */
export function beginTurn(s: Session, kind: TurnKind): void {
  const open = s.openInv
  if (!open) {
    log.warn('aim.missing', { s: s.info.id })
    s.invTurn = undefined
    return
  }
  const n = ++open.turns
  s.invTurn = { id: `${open.invocation}/${n}`, kind, n }
}

/** Written once the session's record is on disk, before the agent is asked. Never rejects. */
export function turnStarted(ctx: InvocationsCtx, s: Session): Promise<void> {
  const open = s.openInv
  const turn = s.invTurn
  if (!open || !turn) return Promise.resolve()
  return journal(ctx, s, 'turn.started', whoOf(open), { kind: turn.kind, n: turn.n }, { invocation: open.invocation, turn: turn.id })
}

/** The round-trip ended: the same values the accounting record carries. */
export function turnEnded(ctx: InvocationsCtx, s: Session, rec: TurnRecord, stopReason: string | undefined): void {
  const open = s.openInv
  const turn = s.invTurn
  s.invTurn = undefined
  if (!open || !turn) return
  void journal(ctx, s, 'turn.ended', whoOf(open), {
    kind: turn.kind,
    n: turn.n,
    ms: rec.ms,
    outcome: rec.outcome,
    ...(stopReason ? { stopReason } : {}),
    ...(rec.ctx !== undefined ? { ctx: rec.ctx } : {}),
    ...(rec.cost !== undefined ? { cost: rec.cost } : {}),
    ...(rec.currency ? { currency: rec.currency } : {})
  }, { invocation: open.invocation, turn: turn.id })
}

/** The prompt `invocation` ran out: the open invocation stays only while a continuation of it waits
 *  in the queue (a limit cut it); otherwise it is closed. Returns the journal line to write once the
 *  session's record is on disk (`ended`). */
export function closeOpen(s: Session, invocation: string): { ended(ctx: InvocationsCtx, outcome: InvocationOutcome): boolean } | undefined {
  const open = s.openInv
  s.invTurn = undefined
  if (!open || open.invocation !== invocation) return undefined
  if (!s.pending.some((p) => p.inv?.invocation === open.invocation)) s.openInv = undefined
  return {
    // True when this call closed it after all: the continuation was cancelled while the session's record
    // was being written (`drop` leaves the invocation alone while a turn is still settling).
    ended: (ctx, outcome) => {
      void journal(ctx, s, 'invocation.ended', whoOf(open), {
        outcome,
        turns: open.turns,
        ...(open.logicalTurn ? { logicalTurn: open.logicalTurn } : {})
      }, { invocation: open.invocation })
      if (s.openInv !== open || s.pending.some((p) => p.inv?.invocation === open.invocation)) return false
      s.openInv = undefined
      return true
    }
  }
}
