// `NotifyPort` (t3v2 §11) over notifications.ts: `called` is an `awaiting`,
// `passed` a `proposal`; both open the executor's Review tab. The quieting of
// the executor's ordinary notifications is `Notifications.setQuiets`, which the
// kernel points at `Rpm.quiets`. A `called` is also where the built-in
// `rpm.held` event fires, with its reason (docs/requirements-agent-events.md §4):
// at the notification site, not from the record, which obeys the bell's prefs.
import type { NotifyPort } from '../../rpm/main'
import type { Notifications } from '../notifications'

export function createNotifyPort(
  notifications: Pick<Notifications, 'rpm'>,
  onHeld?: (n: { sessionId: string; reason: string; text: string }) => void
): NotifyPort {
  return {
    notify: ({ sessionId, kind, text, reason, open }) => {
      notifications.rpm({
        sessionId,
        type: kind === 'called' ? 'awaiting' : 'proposal',
        detail: text,
        open: { sessionId, tab: 'review', ...open }
      })
      if (kind === 'called') onHeld?.({ sessionId, reason: reason ?? 'called', text })
    }
  }
}
