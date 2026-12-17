// Turns select bus events into user-facing notifications — the "what happened
// while you weren't looking" layer over the domain bus. See
// docs/requirements-notifications.md. A plain subscriber, same shape as the
// idle auto-stop policy in kernel.ts.
import { randomUUID } from 'node:crypto'
import type { Bus } from './bus'
import type { EnvRef, SessionInfo } from '../shared/types'
import {
  NOTIFICATION_RING_CAP,
  type NotificationOpen,
  type NotificationPrefs,
  type NotificationRecord,
  type NotificationType
} from '../shared/notifications'
import type { DpmNotifyKind } from '../dpm/core'
import { sendExternal } from './notifyExternal'
import { createLogger } from './log'

const log = createLogger('notifications')

export interface Notifications {
  /** Oldest first. */
  list(): NotificationRecord[]
  markRead(id: string): void
  markAllRead(): void
  /** Reading a session's own state some other way (opened from the sidebar)
   *  also marks its pending notifications read — dedupe by sessionId, not
   *  just by explicit panel interaction (§4.2). */
  markSessionRead(sessionId: string): void
  /** Per-item dismiss (§4.2) — removes the record instead of just marking it read. */
  dismiss(id: string): void
  /** Live-swap the on/off matrix (Settings → Notifications save). */
  setPrefs(prefs: NotificationPrefs): void
  /** RPM's hook (t3v2 §11): while `fn(sessionId)` is true, the session's ordinary
   *  `proposal` and `turn-ended` stay silent (its review run is alive). */
  setQuiets(fn: (sessionId: string) => boolean): void
  /** RPM's own notification (`NotifyPort`): never quieted, carries `open`. */
  rpm(n: { sessionId: string; type: 'awaiting' | 'proposal'; detail: string; open: NotificationOpen }): void
  /** DPM's (docs/requirements-delivery.md §12), in the session it points at: what
   *  waits for you (`needs-approval`, `called`, `ready`) is `awaiting`, the news
   *  (`pr-opened`, `merged`, `closed`) is `proposal`. Like RPM's, never quieted,
   *  and its `open` leads to the repo's delivery. */
  dpm(n: { sessionId: string; kind: DpmNotifyKind; detail: string; ws: string; task: string; repo: string }): void
}

/** DPM's notification kinds onto the app's types (§12): the push relay and the
 *  settings know only these, so a kind is a type's, not a type of its own. */
const DPM_NOTIFICATION_TYPE: Record<DpmNotifyKind, 'awaiting' | 'proposal'> = {
  'needs-approval': 'awaiting',
  called: 'awaiting',
  ready: 'awaiting',
  'pr-opened': 'proposal',
  merged: 'proposal',
  closed: 'proposal'
}

export function createNotifications(
  bus: Bus,
  initialPrefs: NotificationPrefs,
  sessionInfo: (id: string) => SessionInfo | undefined
): Notifications {
  let prefs = initialPrefs
  let quiets: (sessionId: string) => boolean = () => false
  const ring: NotificationRecord[] = []

  // Per-session bookkeeping, all reset at the boundaries noted below — none of
  // it is persisted, matching the ring buffer's own restart-clears-history rule.

  /** Which type (if any) already accounted for the session's current turn —
   *  'error' outranks 'proposal'; either suppresses the turn-ended fallback. */
  const turnOutcome = new Map<string, NotificationType>()
  /** An `awaiting` notification is currently outstanding for this session —
   *  guards the false->true edge and lets a stop/open clear it. */
  const awaitingOpen = new Set<string>()
  /** An `error` notification already fired for the session's current failure —
   *  a start failure emits BOTH `container.status(error)` and
   *  `session.state(start-failed)` for the same fault; this collapses them to
   *  one record. Cleared by anything that means "trying again" or "recovered". */
  const errorNotified = new Set<string>()
  /** A turn is currently open (between `started` and its final `ended`) for
   *  this session — guards `session.proposal` bookkeeping against a `complete`
   *  that lands outside any turn (a benign late POST, see `onComplete`): without
   *  it, that stray 'proposal' outcome marker would sit in `turnOutcome` and
   *  wrongly suppress the *next* turn's `turn-ended`. */
  const turnOpen = new Set<string>()

  function push(
    type: NotificationType,
    sessionId: string,
    ref: EnvRef,
    detail: string,
    level?: NotificationRecord['level'],
    open?: NotificationOpen
  ): void {
    const info = sessionInfo(sessionId)
    if (!info) return // session gone (deleted) — nothing to show
    // A reviewer is RPM's own session: it never notifies (t3v2 §11).
    if (info.role === 'reviewer') return
    // A live review run speaks for its executor; RPM's own records carry `open`.
    if (!open && (type === 'proposal' || type === 'turn-ended') && quiets(sessionId)) return
    const record: NotificationRecord = {
      id: randomUUID(),
      type,
      sessionId,
      ref,
      title: `${ref.task} · ${info.title}`,
      detail,
      ts: new Date().toISOString(),
      read: false,
      ...(level ? { level } : {}),
      ...(open ? { open } : {})
    }
    const p = prefs[type]
    if (p.inApp) {
      ring.push(record)
      if (ring.length > NOTIFICATION_RING_CAP) ring.shift()
      bus.emit('notification.created', record)
    }
    if (p.external) {
      try {
        sendExternal(type, record)
      } catch (e) {
        log.error('internal.fail', { site: 'send-external', type, s: sessionId, err: e })
      }
    }
  }

  function notifyError(sessionId: string, ref: EnvRef, detail: string): void {
    turnOutcome.set(sessionId, 'error')
    if (errorNotified.has(sessionId)) return // same fault already surfaced
    errorNotified.add(sessionId)
    push('error', sessionId, ref, detail)
  }

  function markSessionReadInternal(sessionId: string, onlyType?: NotificationType, onlyPlain = false): void {
    let changed = false
    for (const r of ring)
      if (r.sessionId === sessionId && !r.read && (!onlyType || r.type === onlyType) && !(onlyPlain && r.open)) {
        r.read = true
        changed = true
      }
    if (changed) bus.emit('notification.read', { sessionId })
  }

  bus.on('session.awaiting', ({ sessionId, ref, awaiting }) => {
    if (awaiting) {
      if (awaitingOpen.has(sessionId)) return // already notified — not a fresh transition
      awaitingOpen.add(sessionId)
      push('awaiting', sessionId, ref, 'waiting on a permission request')
    } else {
      awaitingOpen.delete(sessionId)
      // Only the permission request's own records: RPM's "Review waits for you" stays.
      markSessionReadInternal(sessionId, 'awaiting', true)
    }
  })

  bus.on('session.turn', ({ sessionId, ref, phase, final }) => {
    if (phase === 'started') {
      turnOpen.add(sessionId)
      turnOutcome.delete(sessionId)
      return
    }
    turnOpen.delete(sessionId)
    if (final === false) return // the nudge turn's own boundary — wait for the real end
    const outcome = turnOutcome.get(sessionId)
    turnOutcome.delete(sessionId)
    if (outcome) return // error or proposal already covered this turn
    // A proactive run's turn is the run itself, announced as one by
    // `proactive.run` below — not a turn anybody is waiting to read.
    // Read off the raw field on purpose: a proactive run always carries its
    // role, and a pre-roles record (no role) is never one.
    if (sessionInfo(sessionId)?.role === 'proactive') return
    // A watcher's wake turn is not a turn anybody is waiting to read either.
    if (sessionInfo(sessionId)?.role === 'watcher') return
    push('turn-ended', sessionId, ref, 'turn finished, nothing to review')
  })

  bus.on('session.proposal', ({ sessionId, ref, proposal }) => {
    if (turnOutcome.get(sessionId) === 'error') return // error already claimed this turn
    if (turnOpen.has(sessionId)) turnOutcome.set(sessionId, 'proposal')
    // A session writing several repos may carry only per-repo commits.
    const subject = proposal.commit?.subject ?? proposal.repos?.[0]?.commit.subject
    push('proposal', sessionId, ref, subject ? `ready to review — ${subject}` : 'ready to review')
  })

  // A proactive run that raised scopes left drafts for the user — the same
  // "something to review" a proposal is. A run that timed out or skipped its
  // `finish_run` is a fault worth seeing; a failed start is already one above.
  bus.on('proactive.run', ({ sessionId, ref, agent, outcome, proposed }) => {
    if (proposed.length)
      push(
        'proposal',
        sessionId,
        ref,
        `${agent} raised ${proposed.length === 1 ? 'a scope' : `${proposed.length} scopes`}: ${proposed.join(', ')}`
      )
    if (outcome === 'timeout' || outcome === 'incomplete')
      notifyError(sessionId, ref, outcome === 'timeout' ? 'proactive run timed out' : 'proactive run ended without finish_run')
  })

  // A watcher asks for attention (docs/requirements-watchers.md §11).
  bus.on('watcher.notify', ({ sessionId, ref, level, text }) => {
    push('watcher', sessionId, ref, text, level)
  })

  bus.on('session.state', ({ sessionId, ref, reason, err }) => {
    // Any other transition (queued, starting, a fresh run) is "trying again" —
    // the next failure, if any, deserves its own notification.
    if (reason !== 'start-failed' && !err) {
      errorNotified.delete(sessionId)
      return
    }
    notifyError(sessionId, ref, err?.message ?? 'failed to start')
  })

  bus.on('container.status', ({ sessionId, ref, status }) => {
    if (status !== 'error') {
      errorNotified.delete(sessionId) // recovered — a later error is a new fault
      return
    }
    const detail = sessionInfo(sessionId)?.container?.error ?? 'container error'
    notifyError(sessionId, ref, detail)
  })

  bus.on('session.adapterExited', ({ sessionId, expected, wasLive }) => {
    if (expected) return // a host-initiated detach (stop/switch/delete), not a crash
    if (!wasLive) return // idle session, e.g. its container was killed out-of-band — not a crash mid-work
    const info = sessionInfo(sessionId)
    if (!info) return
    const ref: EnvRef = { workspace: info.workspace, task: info.task, env: info.env }
    notifyError(sessionId, ref, 'agent process exited unexpectedly')
  })

  bus.on('session.deleted', ({ sessionId }) => {
    for (let i = ring.length - 1; i >= 0; i--)
      if (ring[i]?.sessionId === sessionId) ring.splice(i, 1)
    turnOutcome.delete(sessionId)
    turnOpen.delete(sessionId)
    awaitingOpen.delete(sessionId)
    errorNotified.delete(sessionId)
  })

  return {
    list: () => ring.slice(),
    markRead: (id) => {
      const r = ring.find((r) => r.id === id)
      if (r) r.read = true
    },
    markAllRead: () => {
      for (const r of ring) r.read = true
    },
    markSessionRead: (sessionId) => markSessionReadInternal(sessionId),
    dismiss: (id) => {
      const i = ring.findIndex((r) => r.id === id)
      if (i >= 0) ring.splice(i, 1)
    },
    setPrefs: (next) => {
      prefs = next
    },
    setQuiets: (fn) => {
      quiets = fn
    },
    rpm: ({ sessionId, type, detail, open }) => {
      const info = sessionInfo(sessionId)
      if (!info) return
      push(type, sessionId, { workspace: info.workspace, task: info.task, env: info.env }, detail, undefined, open)
    },
    dpm: ({ sessionId, kind, detail, ws, task, repo }) => {
      const info = sessionInfo(sessionId)
      const type = DPM_NOTIFICATION_TYPE[kind]
      if (!info || !type) return
      push(type, sessionId, { workspace: info.workspace, task: info.task, env: info.env }, detail, undefined,
        { sessionId, tab: 'delivery', ws, task, repo })
    }
  }
}
