import { dpmActor, dpmCause } from '../../shared/aim/cause'
import { taskKey } from '../../shared/keys'
import { repoMode, sessionRole, type ChatEntry, type ChatEntryBase } from '../../shared/types'
import { dpmChatLineSummary, type DpmChatLine } from '../../dpm/core'
import type { Bus } from '../bus'
import { createLogger } from '../log'
import { onUnparsed, submit, type QueueingCtx } from './invocations'
import type { DpmHold } from './queue'
import type { Claim, Session } from './types'

const log = createLogger('sessions')

// What DPM asks of the session manager (docs/requirements-delivery.md §9, §11
// `SessionsPort`): host messages to an executor, DPM's chat lines, the
// writers of a clone, whether it is quiet, and the clone hold. The adapter is
// src/main/dpmPorts/sessions.ts.

/** What dpm.ts needs of the session manager. */
export interface DpmCtx extends QueueingCtx {
  readonly bus: Bus
  claims(s: Session): Claim[]
  drainPending(s: Session): Promise<void>
  readonly dpmHolds: Map<string, DpmHold>
  pendingSeq: number
  persistNow(s: Session): Promise<void>
  push(s: Session, entry: ChatEntryBase): ChatEntry
  /** Clones seen not quiet, by clone key: `onQuiet` fires when one turns quiet. */
  readonly quietWaiting: Map<string, DpmHold>
  readonly quietListeners: Set<(ws: string, task: string, repo: string) => void>
  schedule(): void
  readonly sessions: Map<string, Session>
}

/** The clone's key, as its claims carry it (`Claim.key`). */
const cloneKey = (ws: string, task: string, repo: string): string => `${taskKey(ws, task)}/${repo}`

/** Where DPM's message with this key is (§11 `sent`). */
export function sent(mgr: Pick<DpmCtx, 'sessions'>, sessionId: string, key: string): 'queued' | 'taken' | 'unknown' {
  const s = mgr.sessions.get(sessionId)
  if (!s) return 'unknown'
  if (s.pending.some((p) => p.origin && 'dpm' in p.origin && p.origin.dpm === key)) return 'queued'
  if (s.dpmTaken?.includes(key)) return 'taken'
  if ([s.turn, s.carry, s.lastSettled].some((t) => t?.origin === 'dpm' && t.key === key)) return 'taken'
  return 'unknown'
}

/**
 * A host message to an executor (§5.4): queued like a typed one but not the
 * user's act — `auto`, kept when the user types, it does not resume an
 * interrupted session. The turn it starts settles with `origin: 'dpm'` and
 * this key; the chat shows it as a DPM line. Idempotent by key.
 */
export async function send(mgr: DpmCtx, sessionId: string, m: { key: string; text: string; line: DpmChatLine }): Promise<void> {
  const s = mgr.sessions.get(sessionId)
  if (!s) throw new Error('unknown session')
  if (sent(mgr, sessionId, m.key) !== 'unknown') return
  if (s.info.state !== 'started') throw new Error('session is not started')
  const { id } = submit(mgr, s, {
    actor: dpmActor(s.ref.workspace, s.ref.task, m.key, onUnparsed),
    cause: dpmCause(s.ref.workspace, s.ref.task, m.key, onUnparsed),
    via: 'dpm',
    text: m.text,
    auto: true,
    origin: { dpm: m.key, line: m.line }
  }, 'back')
  await mgr.persistNow(s)
  void mgr.drainPending(s)
  if (s.pending.some((p) => p.id === id)) {
    mgr.bus.emit('session.changed', { sessionId })
    mgr.bus.emit('session.promptQueued', { sessionId })
  }
}

/** DPM's service line in the session's chat (§12); its entry id. */
export function chatLine(mgr: DpmCtx, sessionId: string, line: DpmChatLine): number | undefined {
  const s = mgr.sessions.get(sessionId)
  if (!s) return undefined
  return mgr.push(s, { kind: 'system', text: dpmChatLineSummary(line), dpm: line }).id
}

/** The executors of `(ws, task)` that mount `repo` for writing, in any state. */
export function writers(mgr: Pick<DpmCtx, 'sessions'>, ws: string, task: string, repo: string): string[] {
  const out: string[] = []
  for (const s of mgr.sessions.values()) {
    if (s.ref.workspace !== ws || s.ref.task !== task || sessionRole(s.info) !== 'executor') continue
    if (s.info.repos.includes(repo) && repoMode(s.info, repo) === 'write') out.push(s.info.id)
  }
  return out
}

/** A session that may change its clones now or any moment: starting (until
 *  its start prompt's turn is entered, `startInFlight`), in a turn (its nudge,
 *  its settle, the drain around it, a rewind), with prompts queued, or
 *  interrupted by a restart and not resumed yet. A queued draft is not: it
 *  cannot start while DPM holds the clone. */
export const stirring = (s: Session): boolean =>
  s.info.state === 'starting' || !!s.startInFlight || s.busy || !!s.promptRunning || !!s.nudgePending || s.draining ||
  s.pending.length > 0 || !!s.recovering

/**
 * §2/§9 quiet, the session manager's half: no session that writes the clone
 * (an exclusive claim on it) is stirring. RPM's live runs are the engine's to
 * add. A clone found not quiet is remembered: `onQuiet` fires once it is.
 */
export function quiet(mgr: Pick<DpmCtx, 'claims' | 'quietWaiting' | 'sessions'>, ws: string, task: string, repo: string): boolean {
  const key = cloneKey(ws, task, repo)
  for (const s of mgr.sessions.values()) {
    if (s.ref.workspace !== ws || s.ref.task !== task) continue
    if (!mgr.claims(s).some((c) => c.key === key && c.exclusive)) continue
    if (stirring(s)) {
      mgr.quietWaiting.set(key, { ws, task, repo })
      return false
    }
  }
  return true
}

/** After a session's change: note its clones that are not quiet, and fire
 *  `onQuiet` for every remembered clone that is quiet now. */
function noteQuiet(mgr: DpmCtx, sessionId?: string): void {
  const s = sessionId === undefined ? undefined : mgr.sessions.get(sessionId)
  if (s) for (const c of mgr.claims(s)) if (c.exclusive) quiet(mgr, s.ref.workspace, s.ref.task, c.repo)
  for (const [key, c] of [...mgr.quietWaiting]) {
    if (!quiet(mgr, c.ws, c.task, c.repo)) continue
    mgr.quietWaiting.delete(key)
    // After the emit that brought it: a listener may hold the clone at once.
    queueMicrotask(() => {
      if (!quiet(mgr, c.ws, c.task, c.repo)) return
      for (const fn of [...mgr.quietListeners]) {
        try {
          fn(c.ws, c.task, c.repo)
        } catch (e) {
          log.error('internal.fail', { site: 'dpm-on-quiet', err: e })
        }
      }
    })
  }
}

/** Subscribe to "this clone is quiet now"; the first listener starts watching the bus. */
export function onQuiet(mgr: DpmCtx, fn: (ws: string, task: string, repo: string) => void, watch: { off?: (() => void) | undefined }): () => void {
  mgr.quietListeners.add(fn)
  if (!watch.off) {
    const on = ({ sessionId }: { sessionId: string }): void => noteQuiet(mgr, sessionId)
    const offs = [
      mgr.bus.on('session.changed', on),
      mgr.bus.on('session.state', on),
      mgr.bus.on('session.turn', on),
      mgr.bus.on('session.settled', on),
      mgr.bus.on('session.deleted', on)
    ]
    watch.off = () => {
      for (const off of offs) off()
    }
  }
  return () => {
    mgr.quietListeners.delete(fn)
    if (!mgr.quietListeners.size && watch.off) {
      watch.off()
      watch.off = undefined
    }
  }
}

/**
 * §9: claim the clone now, if it is quiet and not held already. While held no
 * session starts on it, resumes onto it or takes a queued prompt into a turn.
 * Not persisted: a restart releases it.
 */
export function hold(mgr: DpmCtx, ws: string, task: string, repo: string): boolean {
  const key = cloneKey(ws, task, repo)
  if (mgr.dpmHolds.has(key) || !quiet(mgr, ws, task, repo)) return false
  mgr.dpmHolds.set(key, { ws, task, repo })
  log.info('dpm.hold', { ws, task, repo })
  return true
}

/** Let the clone go, and the queue move. */
export function release(mgr: DpmCtx, ws: string, task: string, repo: string): void {
  if (!mgr.dpmHolds.delete(cloneKey(ws, task, repo))) return
  log.info('dpm.release', { ws, task, repo })
  mgr.schedule()
}
