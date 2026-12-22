import { randomUUID } from 'node:crypto'
import type { InvocationOutcome, InvocationTag, TurnKind } from '../../shared/aim/types'
import type { Vocabulary } from '../../shared/agentVocabulary'
import type { PlanHold } from '../../shared/planUsage'
import {
  roleHasTurnContract,
  sessionRole,
  type ChatEntry,
  type ChatEntryBase,
  type EnvRef,
  type PromptContext,
  type PromptImage,
  type SessionInfo
} from '../../shared/types'
import { isLimitReply, limitResetAt, turnOutcome, usageFields, type TurnRecord } from '../../shared/usage'
import {
  isWakeOrigin,
  wakeTaken,
  watcherActive,
  watcherTurnSatisfied,
  withoutWatch
} from '../../shared/watchers'
import type { Bus } from '../bus'
import { createLogger } from '../log'
import type { PiiMask } from '../pii'
import type { SettledTurn } from '../../rpm/main'
import { chatLineSummary, type RpmChatLine } from '../../rpm/core'
import { dpmChatLineSummary, type DpmChatLine } from '../../dpm/core'
import { beginTurn, closeOpen, openFor, takeNext, turnEnded, turnStarted, type InvocationsCtx } from './invocations'
import { DPM_TAKEN_MAX, RPM_TAKEN_MAX, acpVersionOf, isChange, roleSettlesTurns, turnOriginOf } from './pure'
import { contractToolFor, nudgePromptFor, postTurnDecision } from './turnContract'
import type {
  Connection,
  NewLogRecord,
  PendingPrompt,
  PostTurnAction,
  Session,
  SessionEvents,
  TurnOrigin,
  TurnResult,
  TurnTrack
} from './types'

const log = createLogger('sessions')

// Turns: one prompt round-trip (`sendTurn`), the logical turn around it with its
// nudge (`runPrompt`), and the drain loop
// that feeds a session's queue into them (docs/requirements-turn-contract.md,
// docs/requirements-session-queue.md).

/** What turns.ts needs of the session manager: its state and the manager's own
 *  operations it calls back into. */
export interface TurnsCtx extends InvocationsCtx {
  readonly agentKinds: Map<string, string>
  append(s: Session, record: NewLogRecord): void
  assertNotStopped(s: Session): void
  attach(s: Session): Promise<Connection>
  readonly bus: Bus
  clearLimited(s: Session): void
  decideTurn(s: Session, outcome: TurnResult, isNudge: boolean): PostTurnAction
  drainPending(s: Session): Promise<void>
  earlierQueueItem(s: Session): Session | undefined
  readonly events: SessionEvents
  isWakeWork(p: PendingPrompt): boolean
  limitHold(s: Session): PlanHold | undefined
  readonly mask: PiiMask
  maskEnabled(): boolean
  onLimited(s: Session, limit: { resetAt?: string | undefined }): string
  onWakeFailed(s: Session, reason: string): void
  onWatcherIncomplete(s: Session): void
  persistNow(s: Session): Promise<void>
  promptBlocks(s: Session, text: string, context?: PromptContext[], images?: PromptImage[]): unknown[]
  push(s: Session, entry: ChatEntryBase): ChatEntry
  repoHolder(s: Session): { info: Pick<SessionInfo, 'id' | 'title'> } | undefined
  reportTurn(s: Session, startedAt: number, outcome: TurnResult, detail?: string): TurnRecord
  runPrompt(s: Session, text: string, context?: PromptContext[], images?: PromptImage[], origin?: TurnOrigin, tag?: InvocationTag): Promise<void>
  settleTurn(s: Session, turn: TurnTrack, outcome: SettledTurn['outcome'], opts?: { keepRunning?: boolean }): Promise<void>
  /** Write the log tail now and wait for it (`flushLogNow`). */
  flushLogNow(s: Session): Promise<void>
  schedule(): void
  schedulePersist(ref: EnvRef): void
  /** The take's events (agent events §8.4): moves the position, returns the text to send. */
  takeEvents(s: Session, next: PendingPrompt): string
  sendTurn(s: Session, text: string, entryKind: 'user' | 'system', isNudge: boolean, context?: PromptContext[], images?: PromptImage[], line?: RpmChatLine, dpmLine?: DpmChatLine, turnKind?: TurnKind): Promise<TurnResult>
  readonly sessions: Map<string, Session>
  vocabulary(s: Session): Vocabulary
  watcherPaused(s: Session): boolean
  withLimit(s: Session, outcome: TurnResult, detail: string | undefined, firstEntry: number): TurnResult
}

/** Build the ACP prompt content blocks: the message text, a `resource_link` for
 *  every attached context item, and an `image` block per attached image (only sent
 *  when the agent advertised `promptCapabilities.image`). Context paths are resolved
 *  against the container workspace folder so the agent gets an absolute `file://` uri. */
export function promptBlocks(s: Session,
  text: string,
  context?: PromptContext[],
  images?: PromptImage[]): unknown[] {
  const blocks: unknown[] = [{ type: 'text', text }]
  for (const c of context ?? []) {
    const uri = c.path.startsWith('git:')
      ? c.path
      : `file://${c.path.startsWith('/') ? c.path : `${s.remoteCwd ?? '.'}/${c.path}`}`
    blocks.push({ type: 'resource_link', uri, name: c.name })
  }
  for (const img of images ?? [])
    blocks.push({ type: 'image', mimeType: img.mimeType, data: img.data })
  return blocks
}

/**
 * Run one prompt turn end-to-end: push its timeline entry (a `user` message or,
 * for the nudge, a `system` line), reset the turn-complete flag, send the
 * prompt and wait for the protocol's "turn ended" signal (`AcpProtocol.prompt`),
 * and surface a non-`end_turn` stop or a failed turn. Returns the raw turn
 * outcome the enforcement decision consumes — every turn-end reaction (the
 * contract and its nudge, watcher wakes, limits, `session.turn`, auto-stop)
 * hangs off this return.
 */
export async function sendTurn(mgr: TurnsCtx, s: Session,
  text: string,
  entryKind: 'user' | 'system',
  isNudge: boolean,
  context?: PromptContext[],
  images?: PromptImage[],
  /** An RPM message (t3v2 §10.2): the chat shows this line, not a user message. */
  line?: RpmChatLine,
  /** A DPM message (requirements-delivery.md §5.4): the same, as a DPM line. */
  dpmLine?: DpmChatLine,
  /** What kind of round-trip this is inside its invocation (AIM). */
  turnKind: TurnKind = 'initial'): Promise<TurnResult> {
  mgr.bus.emit('session.activity', { sessionId: s.info.id })
  // The events the drain took with this turn ride its first round-trip, never
  // its nudge (docs/requirements-agent-events.md §8.4).
  const taken = isNudge ? undefined : s.takenEvents
  s.takenEvents = undefined
  // Counted before anything is pushed or awaited: the invocation's n-th round-trip.
  beginTurn(s, turnKind)
  // The one outbound seam (§2.1): from here on the agent only ever sees
  // tokens, and the timeline records the same tokenized text — the chat view
  // reveals it from the table. A detector that is down must end the turn with
  // a visible error, never silently send the cleartext; the error is held
  // until the `try` below so it is reported like any other turn failure.
  let outbound = text
  // The event block goes after the prompt's own text, through the same seam.
  let eventBlock = taken && !taken.standalone ? taken.block : undefined
  let maskError: Error | undefined
  if (mgr.maskEnabled()) {
    try {
      outbound = await mgr.mask.encode(s.info.id, text)
      if (eventBlock !== undefined) eventBlock = await mgr.mask.encode(s.info.id, eventBlock)
    } catch (e) {
      maskError = e instanceof Error ? e : new Error(String(e))
    }
  }
  // The timeline shows the events under the prompt (§8.4): an event wake's
  // entry is the block's first line, the events ride on the entry.
  const entryText = taken?.standalone ? (outbound.split('\n')[0] ?? outbound) : outbound
  const entryEvents = taken ? { events: taken.entry } : {}
  // A message the user typed (or the start prompt) that opens a logical turn —
  // not a cut turn's "continue", not the app's own prompt.
  const userTurn = !line && !dpmLine && entryKind === 'user' && s.turn?.origin === 'user' && !s.turn.carried ? s.turn.id : undefined
  // A DPM message that opens its logical turn (not a cut turn's "continue").
  const dpmTurn = dpmLine && entryKind === 'user' && s.turn?.origin === 'dpm' && !s.turn.carried ? s.turn.id : undefined
  // An RPM message is the host's, not the user's: a system line, no
  // checkpoint. A user message carries its logical turn for RPM's
  // `userPrompts` / `checkpointBefore`.
  // TODO(rpm): `line.text` rides unmasked inside the entry's `rpm`.
  // A DPM message is a system line too, but it carries its turn and gets a
  // checkpoint like a user message (requirements-delivery.md §4.1, §5.4): its
  // text is the message as sent (tokenized), so its line keeps none.
  const promptEntry = line
    ? mgr.push(s, { kind: 'system', text: line.text !== undefined ? outbound : chatLineSummary(line), rpm: line, ...entryEvents })
    : dpmLine
      ? // Masking failed: the message is not sent (below), and its clear text
        // stays out of the log — the line's summary stands in for it.
        mgr.push(s, { kind: 'system', text: maskError ? dpmChatLineSummary(dpmLine) : outbound, dpm: withoutText(dpmLine), ...(dpmTurn ? { turn: dpmTurn } : {}), ...entryEvents })
      : mgr.push(s, { kind: entryKind, text: entryText, ...(userTurn ? { turn: userTurn } : {}), ...entryEvents })
  // The fix in flight, written with `interrupted` below; `delivered` once its
  // message and checkpoint are on disk, right before the agent is asked.
  if (dpmTurn) s.dpmInFlight = { ...(s.turn?.key ? { key: s.turn.key } : {}), entry: promptEntry.id }
  // This message's submission: its key (ACP v2's `idempotencyKey`) names it on
  // every attempt to send it, so an agent that already inserted it answers a
  // resend with the original instead of a second copy. A new message — even
  // the same text again — is a new submission with a new key.
  const submission = { idempotencyKey: randomUUID() }
  // Prompt start: the turn is incomplete until `complete` fires; clear any
  // prior violation overlay.
  s.turnComplete = false
  s.turnRejected = false
  s.info.incomplete = undefined
  s.busy = true
  s.turns++
  // Where this turn's own entries start — the limit detector reads the
  // agent's reply from here on.
  const firstEntry = s.nextEntryId
  mgr.bus.emit('session.changed', { sessionId: s.info.id })
  mgr.bus.emit('session.turn', { sessionId: s.info.id, ref: s.ref, phase: 'started' })
  const startedAt = Date.now()
  // Defaults to "threw" (→ final=true) so an unexpected throw between here and
  // the assignments below never reports a user-visible turn end as non-final.
  let outcome: TurnResult = { threw: true }
  // What the accounting record reports as the turn's ending — a non-`end_turn`
  // stop or the thrown error's message, i.e. exactly the text the limit
  // detector needs to tell "the plan said no" from "the code broke".
  let detail: string | undefined
  s.interrupted = true
  try {
    await mgr.persistNow(s)
  } catch (e) {
    s.busy = false
    s.recovering = true
    throw e
  }
  // On the journal before the agent is asked; a journal that cannot be written never stops the turn.
  await turnStarted(mgr, s)
  try {
    if (maskError) throw maskError
    mgr.assertNotStopped(s)
    const conn = await mgr.attach(s)
    // A nudge lands as a `system` entry — not a rewind point. A DPM message
    // is no rewind point either, but its turn's base is this snapshot.
    if (promptEntry.kind === 'user' || dpmTurn) {
      const checkpoint = await mgr.events.snapshotCheckpoint?.(s.info, promptEntry.id)
      if (checkpoint && (userTurn || dpmTurn)) mgr.append(s, { type: 'patch', id: promptEntry.id, patch: { checkpoint } })
    }
    // A DPM message goes out only once it and its checkpoint are on disk, and
    // the record says so: a restart before this forgets the message (DPM
    // sends it again), one after it resumes the fix (requirements-delivery.md §12).
    if (dpmTurn && s.dpmInFlight?.entry === promptEntry.id) {
      await mgr.flushLogNow(s)
      s.dpmInFlight = { ...s.dpmInFlight, delivered: true }
      await mgr.persistNow(s)
    }
    const preface = s.preface
    // Everything above was asynchronous: a Stop may have landed meanwhile.
    mgr.assertNotStopped(s)
    // The start's own prompt: the end-to-end start phase ends at the first
    // update the agent sends back for it (`onSessionUpdate`).
    if (s.startTiming) s.startTiming.promptSent = true
    // `attach` saw to the agent session: it throws for one never started.
    const ended = await conn.protocol.prompt(
      s.acpSessionId!,
      [
        ...(preface ? [{ type: 'text', text: preface }] : []),
        ...mgr.promptBlocks(s, outbound, context, images),
        ...(eventBlock !== undefined ? [{ type: 'text', text: eventBlock }] : [])
      ],
      submission
    )
    if (ended.error) throw ended.error
    // Only once the agent has taken it: a failed send keeps it for the retry,
    // and so does a prompt cancelled before the agent took it in.
    if (preface && s.preface === preface && ended.inserted !== false) {
      s.preface = undefined
      mgr.schedulePersist(s.ref)
    }
    const reason = ended.stopReason
    s.lastStopReason = reason
    if (reason && reason !== 'end_turn') {
      mgr.push(s, { kind: 'system', text: `stopped: ${reason}` })
      detail = reason
    }
    outcome = mgr.withLimit(s, { stopReason: reason, threw: false }, detail, firstEntry)
    return outcome
  } catch (e) {
    s.lastStopReason = 'error'
    log.warn('turn failed', { s: s.info.id, err: e })
    detail = e instanceof Error ? e.message : String(e)
    mgr.push(s, { kind: 'system', text: `error: ${detail}` })
    outcome = mgr.withLimit(s, { threw: true }, detail, firstEntry)
    return outcome
  } finally {
    // Decided and published before `busy` drops: the persist below yields, and
    // a queue event in that gap must already see the session as awaiting its
    // nudge. False only for the nudge turn's own boundary — the healing
    // follow-up runPrompt is about to send, not the user-visible end of the
    // turn. See the `final` field on `session.turn` in shared/events.ts.
    const final = mgr.decideTurn(s, outcome, isNudge) !== 'nudge'
    s.nudgePending = !final
    s.busy = false
    s.interrupted = false
    await mgr.persistNow(s)
    mgr.bus.emit('session.changed', { sessionId: s.info.id })
    mgr.schedulePersist(s.ref)
    const record = mgr.reportTurn(s, startedAt, outcome, detail)
    turnEnded(mgr, s, record, outcome.stopReason)
    mgr.bus.emit('session.turn', { sessionId: s.info.id, ref: s.ref, phase: 'ended', final })
  }
}

/**
 * File one finished round-trip with the usage ledger. Accounting only: it
 * never touches session state, and a kind it cannot resolve (an agent deleted
 * from the registry mid-run) is recorded with an empty kind rather than
 * dropped — the turn happened either way, and a card that shows it under
 * "unknown agent" beats a window that silently under-counts.
 */
export function reportTurn(mgr: TurnsCtx, s: Session,
  startedAt: number,
  outcome: TurnResult,
  detail?: string): TurnRecord {
  const agent = s.info.agent ?? ''
  const resetAt = outcome.limit?.resetAt
  const open = s.openInv
  const record: TurnRecord = {
    ts: new Date().toISOString(),
    agent,
    kind: mgr.agentKinds.get(agent) ?? '',
    sessionId: s.info.id,
    workspace: s.ref.workspace,
    task: s.ref.task,
    ms: Date.now() - startedAt,
    outcome: outcome.limit ? 'limited' : turnOutcome({ ...outcome, detail }, mgr.vocabulary(s).limits),
    ...usageFields(s.usage),
    ...(detail ? { detail } : {}),
    ...(resetAt ? { resetAt } : {}),
    ...(open && s.invTurn
      ? {
          invocation: open.invocation,
          turn: s.invTurn.id,
          turnKind: s.invTurn.kind,
          actor: open.actor,
          correlation: open.cause.correlation,
          ...(open.cause.step !== undefined ? { step: open.cause.step } : {})
        }
      : {})
  }
  mgr.bus.emit('agent.turn', record)
  return record
}

/** Post-turn decision for this session: `postTurnDecision` with the role's
 *  contract folded in — a researcher or inspector is never offered `complete`, so
 *  it is never nudged for skipping it. */
export function decideTurn(s: Session, outcome: TurnResult, isNudge: boolean): PostTurnAction {
  return postTurnDecision({
    ...outcome,
    limited: !!outcome.limit,
    // A watcher's contract is its state, not a tool call of this turn (§7).
    turnComplete: s.info.role === 'watcher' ? watcherTurnSatisfied(s.info, Date.now()) : s.turnComplete,
    isNudge,
    hasContract:
      roleHasTurnContract(sessionRole(s.info)) &&
      (sessionRole(s.info) !== 'watcher' || watcherActive(s.info.watcher))
  })
}

/**
 * The limit detector: did the provider, not the code, end this turn? Three
 * signals, any one of which is enough —
 *
 *   - a live rate-limit event during the turn said `rejected`;
 *   - the thrown error / non-`end_turn` stop reads like a limit
 *     (`turnOutcome`'s patterns, unchanged);
 *   - the agent's whole reply is a short limit notice — some adapters answer
 *     a refused turn with one ("You've hit your limit · resets 3pm") as
 *     ordinary text and a clean `end_turn`, which neither of the above would
 *     see.
 *
 * The last two read the session's agent's own wording (its plugin's
 * `limits`) on top of the generic patterns.
 *
 * Logged with the signal that fired, so a miss or a false hit can be traced
 * back to what the adapter actually sent.
 */
export function withLimit(mgr: TurnsCtx, s: Session, outcome: TurnResult, detail: string | undefined, firstEntry: number): TurnResult {
  const reply = s.entries
    .flatMap((e) => (e.id >= firstEntry && e.kind === 'agent' ? [e.text] : []))
    .join('\n')
  const limits = mgr.vocabulary(s).limits
  const signal = s.turnRejected
    ? 'rate-limit-event'
    : turnOutcome({ ...outcome, detail }, limits) === 'limited'
      ? 'error-text'
      : isLimitReply(reply, limits)
        ? 'agent-reply'
        : undefined
  if (!signal) return outcome
  const resetAt = limitResetAt(detail, limits) ?? limitResetAt(reply, limits)
  log.info('turn.limited', { s: s.info.id, agent: s.info.agent, acp: acpVersionOf(s), signal, resetAt })
  return { ...outcome, limit: { ...(resetAt ? { resetAt } : {}) } }
}

/**
 * Send a user prompt, then enforce the turn contract. A turn that ends cleanly
 * without a `complete` call is a protocol violation: because the ACP session is
 * still alive, one automatic follow-up (`NUDGE_PROMPT`) costs seconds and usually
 * heals it. A nudge turn that still skips `complete` marks the session
 * `incomplete` and gives up — no second nudge. Roles without the contract
 * (researcher, inspector, operator) skip all of this: their turns just end.
 */
export async function runPrompt(mgr: TurnsCtx, s: Session,
  text: string,
  context?: PromptContext[],
  images?: PromptImage[],
  /** Where the prompt came from; the start prompt is the user's. */
  origin: TurnOrigin = { origin: 'user' },
  /** The invocation this prompt starts or continues; none = queued before AIM (a legacy one). */
  tag?: InvocationTag): Promise<void> {
  s.promptRunning = true
  const startedAt = Date.now()
  s.turnStartedAt = startedAt
  const fromWake = s.info.role === 'watcher' && s.ranOrigin === 'wake'
  s.turnGuard = fromWake || (s.info.role === 'watcher' && !!s.guardStart)
  s.guardStart = undefined
  // The logical turn of an executor or reviewer (t3v2 §4.1): this prompt and
  // its nudge. Opened before the first await so tool calls can file into it;
  // settled in the `finally`, whatever happened. Every other role's turn
  // ends as it always did.
  // A cut turn's "continue" carries that turn on (t3v2 §4.1, §12): its origin,
  // key and accepted calls. Every other prompt is a turn of its own.
  const carried = !!origin.continues && !!s.carry
  const from = carried ? s.carry! : origin
  const turn: TurnTrack | undefined = roleSettlesTurns(sessionRole(s.info))
    ? {
        id: `${s.info.id}:${++s.turnSeq}`,
        origin: from.origin,
        ...(from.key ? { key: from.key } : {}),
        tools: structuredClone(from.tools ?? []),
        ...(carried ? { carried: true } : {})
      }
    : undefined
  s.turn = turn
  // The prompt's invocation is now the session's open one (before the first await).
  const inv = openFor(mgr, s, tag, turn?.id)
  // A cut DPM turn carried on: its message now opens this turn (the same
  // logical turn under its new id), so `checkpointBefore`/`userPrompts` find
  // it by the id this turn settles with (requirements-delivery.md §4.1). Its
  // message went out before: the turn in flight is delivered.
  if (turn && carried && from.origin === 'dpm' && from.entry !== undefined) {
    const opening = s.entries.find((e) => e.id === from.entry)
    if (opening?.kind === 'system' && opening.dpm) mgr.append(s, { type: 'patch', id: opening.id, patch: { turn: turn.id } })
    s.dpmInFlight = { ...(turn.key ? { key: turn.key } : {}), entry: from.entry, delivered: true }
  }
  // Until the body says how it ended, it threw.
  let outcome: SettledTurn['outcome'] = 'failed'
  // The last round-trip and whether it ended without the contract tool: what a role with no logical turn
  // is judged by (`plainOutcome`).
  let last: TurnResult | undefined
  let lacksContract = false
  try {
    const first = await mgr.sendTurn(s, text, 'user', false, context, images, carried ? undefined : origin.line, carried ? undefined : origin.dpmLine, inv.kind)
    last = first
    if (first.limit) {
      mgr.onLimited(s, first.limit)
      outcome = 'limited'
      return
    }
    if (!first.threw) mgr.clearLimited(s)
    if (fromWake && watcherActive(s.info.watcher)) {
      const failed = first.threw || (!!first.stopReason && first.stopReason !== 'end_turn' && first.stopReason !== 'cancelled')
      if (failed) mgr.onWakeFailed(s, first.threw ? 'the turn failed' : `stopped: ${first.stopReason}`)
    }
    if (mgr.decideTurn(s, first, false) !== 'nudge') {
      // The whole logical turn went through: the failure streak ends (§7).
      if (fromWake && first.stopReason === 'end_turn') s.wakeFailures = 0
      if (turn) outcome = settledOutcome(s, turn, first, false)
      return
    }
    const second = await mgr.sendTurn(
      s,
      nudgePromptFor(sessionRole(s.info), !!s.info.watcher?.final),
      'system',
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      'nudge'
    )
    last = second
    if (second.limit) {
      mgr.onLimited(s, second.limit)
      outcome = 'limited'
      return
    }
    // The nudge turn failing leaves a watcher blind just as the first would (§7).
    if (fromWake && watcherActive(s.info.watcher)) {
      const failed = second.threw || (!!second.stopReason && second.stopReason !== 'end_turn' && second.stopReason !== 'cancelled')
      if (failed) mgr.onWakeFailed(s, second.threw ? 'the turn failed' : `stopped: ${second.stopReason}`)
      else if (second.stopReason === 'end_turn') s.wakeFailures = 0
    }
    const incomplete = mgr.decideTurn(s, second, true) === 'incomplete'
    lacksContract = incomplete
    if (turn) outcome = settledOutcome(s, turn, second, incomplete)
    if (incomplete) {
      mgr.push(s, { kind: 'system', text: `turn ended without ${contractToolFor(sessionRole(s.info))}` })
      s.info.incomplete = true
      if (sessionRole(s.info) === 'watcher') mgr.onWatcherIncomplete(s)
      mgr.bus.emit('session.changed', { sessionId: s.info.id })
      mgr.schedulePersist(s.ref)
    }
  } finally {
    s.nudgePending = false
    // A turn the user cancelled leaves nothing scheduled that it scheduled
    // itself: its last `wake_me` may land after the cancel (§5.3).
    if (s.info.watcher) {
      if (s.cancelledAt && s.cancelledAt >= startedAt && s.info.wake && Date.parse(s.info.wake.setAt) >= startedAt) {
        s.info.wake = undefined
        mgr.schedulePersist(s.ref)
      }
      const cur = s.info.watcher
      if (s.cancelledAt && s.cancelledAt >= startedAt && cur?.watch && Date.parse(cur.watch.setAt) >= startedAt) {
        s.info.watcher = withoutWatch(cur)
        mgr.schedulePersist(s.ref)
      }
      s.cancelledAt = undefined
    }
    // The invocation is over unless a limit cut it and its continue waits in the queue; decided before
    // the record is written, so the record says it.
    const closing = closeOpen(s, inv.invocation)
    // An ordinary session drops `promptRunning` right here; an executor or
    // reviewer after its settled turn is written (`settleTurn`).
    if (turn) await mgr.settleTurn(s, turn, outcome)
    else {
      s.promptRunning = false
      mgr.schedulePersist(s.ref)
    }
    if (closing?.ended(mgr, turn ? outcome : plainOutcome(last, lacksContract))) mgr.schedulePersist(s.ref)
    // Whatever was typed while this turn ran goes next. A no-op when the drain
    // loop is what called this (it owns `draining` and continues on its own) —
    // this is here for the one turn it does not drive, the start prompt.
    void mgr.drainPending(s).then(() => {
      // The end of a turn ends a hold a due wake waited on (§5.1).
      if (s.info.watcher) mgr.schedule()
    })
  }
}

/** How an invocation of a role with no logical turn ended, from its last round-trip: a limit first (what
 *  cut it will be continued), then what `settledOutcome` reads. */
function plainOutcome(last: TurnResult | undefined, incomplete: boolean): InvocationOutcome {
  if (!last) return 'failed'
  if (last.limit) return 'limited'
  if (last.threw) return 'failed'
  if (last.stopReason === 'cancelled') return 'cancelled'
  if (last.stopReason && last.stopReason !== 'end_turn') return 'failed'
  return incomplete ? 'incomplete' : 'ok'
}

/** How a logical turn ended, from its last round-trip (its nudge, when it had
 *  one): threw, the user's Esc, another non-`end_turn` stop, no contract tool,
 *  or what the contract tool said — an executor's `complete` outcome, a
 *  reviewer's accepted `submit_review` (`no_changes`: its result is in `tools`). */
function settledOutcome(s: Session, turn: TurnTrack, last: TurnResult, incomplete: boolean): SettledTurn['outcome'] {
  if (last.threw) return 'failed'
  if (last.stopReason === 'cancelled') return 'cancelled'
  if (last.stopReason && last.stopReason !== 'end_turn') return 'failed'
  if (incomplete) return 'incomplete'
  if (sessionRole(s.info) === 'reviewer') return s.turnComplete ? 'no_changes' : 'incomplete'
  return turn.complete?.outcome ?? 'incomplete'
}

/**
 * The end of an executor's or reviewer's logical turn (t3v2 §4.1): record it
 * as `lastSettled` and persist it, *then* emit `session.settled` — the bus
 * replays nothing, so RPM reads the record at boot if it missed the event.
 * `promptRunning` drops after the write and before the emit, so a subscriber
 * that queues a message from the handler finds the session free. A deleted
 * session settles to nobody.
 */
export async function settleTurn(mgr: TurnsCtx, s: Session, turn: TurnTrack, outcome: SettledTurn['outcome'],
  /** Settled outside a running turn (`abandonCarry`): `promptRunning` is not this one's. */
  opts?: { keepRunning?: boolean }): Promise<void> {
  if (s.turn === turn) s.turn = undefined
  // The fix's message entry, for a carry; the turn in flight is over.
  const dpmEntry = turn.origin === 'dpm' ? (s.dpmInFlight?.entry ?? s.carry?.entry) : undefined
  if (turn.origin === 'dpm' && !opts?.keepRunning) s.dpmInFlight = undefined
  const settled: SettledTurn = {
    sessionId: s.info.id,
    turnId: turn.id,
    origin: turn.origin,
    ...(turn.key ? { key: turn.key } : {}),
    outcome,
    ...(outcome === 'blocked' && turn.complete?.reason ? { reason: turn.complete.reason } : {}),
    tools: turn.tools
  }
  s.lastSettled = settled
  // In the same record: a change a review or delivery switched on later still has to take (catch-up).
  if (isChange(settled)) s.lastChanged = settled
  // `limited` is no boundary: its "continue" carries this turn on. Written in
  // the same record as `lastSettled`.
  // TODO(rpm): a second turn cut while an earlier cut turn's "continue" still
  // waits replaces that carry.
  if (outcome === 'limited')
    s.carry = {
      origin: turn.origin,
      ...(turn.key ? { key: turn.key } : {}),
      tools: structuredClone(turn.tools),
      ...(dpmEntry !== undefined ? { entry: dpmEntry } : {})
    }
  else if (turn.carried) s.carry = undefined
  // Never an event without the record on disk (t3v2 §4.1): retry until the
  // write lands. The session holds its next turn meanwhile (`promptRunning`),
  // so turns settle in order. A deleted session settles to nobody.
  // TODO(rpm): no storage-fault signal to the UI while a disk keeps failing.
  for (let attempt = 0; ; attempt++) {
    if (mgr.sessions.get(s.info.id) !== s) {
      if (!opts?.keepRunning) s.promptRunning = false
      return
    }
    try {
      await mgr.persistNow(s)
      break
    } catch (e) {
      log.error('session.persist.fail', { err: e, attempt })
      await new Promise((r) => setTimeout(r, SETTLE_RETRY_MS[Math.min(attempt, SETTLE_RETRY_MS.length - 1)]))
    }
  }
  if (!opts?.keepRunning) s.promptRunning = false
  if (mgr.sessions.get(s.info.id) === s)
    mgr.bus.emit('session.settled', { sessionId: s.info.id, ref: s.ref, turn: structuredClone(settled) })
}

/**
 * The user dropped the "continue" of a DPM fix a limit cut (Stop, or the row's
 * cancel): nothing will carry that turn on, so it settles now as `cancelled`
 * with the fix's key, and DPM hears its answer (requirements-delivery.md
 * §5.4). Other carries stay as they were.
 */
export async function abandonCarry(mgr: TurnsCtx, s: Session): Promise<void> {
  const c = s.carry
  if (c?.origin !== 'dpm') return
  const turn: TurnTrack = {
    id: `${s.info.id}:${++s.turnSeq}`,
    origin: 'dpm',
    ...(c.key ? { key: c.key } : {}),
    tools: structuredClone(c.tools ?? []),
    carried: true
  }
  await mgr.settleTurn(s, turn, 'cancelled', { keepRunning: true })
}

/** A DPM line as the chat keeps it on its message: the message is the entry's
 *  own (tokenized) text. */
function withoutText(l: DpmChatLine): DpmChatLine {
  const { text: _text, ...rest } = l
  return rest
}

/** Back-off between failed writes of a settled turn. */
const SETTLE_RETRY_MS = [50, 200, 1000, 5000, 30000]

/**
 * Run everything this session has waiting, one turn at a time, for as long as
 * it can: a queue that empties into a session whose clone was taken away
 * mid-drain stops where it is and waits to be called again (`schedule()`).
 *
 * Never rejects — it is called for its effect from event handlers and from
 * the tail of every turn, and a rejected floating promise here would be a
 * crash the user could not connect to anything they did.
 */
export async function drainPending(mgr: TurnsCtx, s: Session): Promise<void> {
  if (s.draining || s.recovering) return
  s.draining = true
  let consumed = false
  try {
    // `busy` covers the one turn this loop does not own: the start prompt,
    // which `startSession` runs directly. `repoHolder` is case two — the
    // clone is elsewhere, and attaching would only fail with it.
    // Case three: the account is at its limit — what is waiting would only be
    // refused, so it stays put until the hold lifts (`schedule()` again).
    while (
      s.pending.length &&
      !s.busy &&
      // The logical turn in flight (its nudge, its settle) ends first: the
      // start prompt runs outside this loop, and `busy` drops between its
      // round-trips.
      !s.promptRunning &&
      s.info.state === 'started' &&
      !mgr.repoHolder(s) &&
      !mgr.earlierQueueItem(s) &&
      !mgr.limitHold(s) &&
      // A wake whose write has not landed is not delivered yet (§5.1).
      s.pending[0] !== s.wakeWriting &&
      // A poll in flight ends first (§6.1); `setPolling(false)` drains again.
      !s.polling &&
      // A paused watcher runs no unattended turn of any kind (§3).
      !(mgr.isWakeWork(s.pending[0]!) && mgr.watcherPaused(s))
    ) {
      const next = takeNext(mgr, s)!
      consumed = true
      s.interrupted = true
      // Taken into a turn: `SessionsPort.sent` answers `taken` from here on,
      // written with `interrupted` by the turn's first persist.
      if (next.origin && 'rpm' in next.origin)
        s.rpmTaken = [...(s.rpmTaken ?? []), next.origin.rpm].slice(-RPM_TAKEN_MAX)
      if (next.origin && 'dpm' in next.origin) {
        s.dpmTaken = [...(s.dpmTaken ?? []), next.origin.dpm].slice(-DPM_TAKEN_MAX)
        // In the same step, before any await (the masking): whatever write of the
        // task's record lands from here on knows the fix is in flight, so a
        // restart forgets it until it is delivered (persistence.restore).
        s.dpmInFlight = { key: next.origin.dpm }
      }
      let text = next.text
      if (s.info.role === 'watcher') {
        s.ranOrigin = mgr.isWakeWork(next) ? 'wake' : 'user'
        // The wake counts when the drain takes it, in this same record (§5.1).
        if (isWakeOrigin(next.origin) && watcherActive(s.info.watcher)) {
          s.info.watcher = wakeTaken(s.info.watcher, next.origin)
          s.wakeNote = next.origin.note
        }
        // Every pending event rides this turn, whatever it is, and the position
        // moves in this same record (docs/requirements-agent-events.md §8.4).
        text = mgr.takeEvents(s, next)
      }
      await mgr.runPrompt(s, text, next.context, next.images, turnOriginOf(next), next.inv)
    }
  } catch (e) {
    log.error('internal.fail', { site: 'pending-drain', s: s.info.id, err: e })
  } finally {
    s.draining = false
    // One emit for both endings: the queue is empty, or it is stuck and the
    // pane has to say why.
    mgr.bus.emit('session.changed', { sessionId: s.info.id })
    if (consumed) mgr.schedule()
  }
}
