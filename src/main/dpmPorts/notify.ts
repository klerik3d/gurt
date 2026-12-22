// `NotifyPort` (docs/requirements-delivery.md §11, §12 Notifications) over the
// app's notifications: each DPM kind becomes a record of the session it points
// at (`Notifications.dpm` maps the kind onto a type). DPM names the last
// source's session while it exists. Without one (that session was deleted, a
// fix found nobody to draft from: `session-gone`), the record goes to another
// session of the scope (`fallback`: a writer of the repo first). A record, the
// inbox and a push all name a session, so a scope with no session left has
// nowhere to show one: that is logged, and the delivery's own status says it.
import type { NotifyPort } from '../../dpm/main'
import type { Notifications } from '../notifications'
import { createLogger } from '../log'

const log = createLogger('dpm')

export interface DpmNotifyPortDeps {
  /** A session of the scope to show a notification in when DPM names none. */
  fallback?: (ws: string, task: string, repo: string) => string | undefined
  /** A delivery ended: where the `pr.merged` event fires (agent events §4). */
  ended?: NonNullable<NotifyPort['ended']>
}

export function createDpmNotifyPort(notifications: Pick<Notifications, 'dpm'>, deps: DpmNotifyPortDeps = {}): NotifyPort {
  return {
    notify: ({ ws, task, repo, sessionId, kind, text }) => {
      const to = sessionId ?? deps.fallback?.(ws, task, repo)
      if (!to) {
        // TODO(dpm): review F5 of T12, deferred. A call with no session left in
        // the scope (`session-gone`, …) never reaches the user. It needs
        // scope-level notifications: the record, the inbox item and the
        // relay's push frame (docs/requirements-delivery.md, T12 deviations).
        log.warn('dpm.notify.dropped', { ws, task, repo, kind })
        return
      }
      notifications.dpm({ sessionId: to, kind, detail: text, ws, task, repo })
    },
    ...(deps.ended ? { ended: deps.ended } : {})
  }
}
