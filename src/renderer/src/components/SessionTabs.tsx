import { usePreference, z } from '../persisted'
import { ReviewBadge, runOfStepKey } from '../../../rpm/ui'
import { DeliveryTabBadge } from '../../../dpm/ui'
import { sessionRole, writeRepos, type SessionInfo } from '../../../shared/types'

type ReviewTarget = Pick<SessionInfo, 'id' | 'role' | 'repos' | 'repoModes' | 'reviewerOf'>

/** The executor whose Review tab a session shows (t3v2 §3.3). An executor's own
 *  (drafts too) once it has a repository mounted for write — there is nothing
 *  to review without one; and an RPM reviewer's, which shows the loop it is a
 *  review of — one loop, seen from either side, with the same controls.
 *  Undefined = the tab shows, disabled. */
export const reviewOf = (info: ReviewTarget): string | undefined => {
  const role = sessionRole(info)
  if (role === 'reviewer') return info.reviewerOf?.executor
  return role === 'executor' && writeRepos(info).length > 0 ? info.id : undefined
}

/** The session whose Delivery tab this is (docs/requirements-delivery.md §12 UI): an executor's own, drafts too,
 *  once it has a repository mounted for write — delivery is configured per executor and delivers the repos it
 *  writes. Undefined = the tab shows, disabled. */
export const deliveryOf = (info: ReviewTarget): string | undefined =>
  sessionRole(info) === 'executor' && writeRepos(info).length > 0 ? info.id : undefined

/** The run a reviewer's Review tab opens on — the one it reviews, not the
 *  loop's last (a later run may have started since). `ReviewTab`'s
 *  `initialRun`: a starting point, not a focus, so a jump or a pick moves the
 *  tab away from it for good. */
export const reviewerRun = (info: ReviewTarget | undefined): number | undefined => {
  const key = info?.reviewerOf?.key
  return key === undefined ? undefined : runOfStepKey(key)
}

/** Which pane of a session is showing — chat/prompt, its config, its review
 *  (an executor's or an RPM reviewer's, t3v2 §3.3), its delivery (an
 *  executor's), or its provisioning/container logs. Persisted per-session UI state. */
export type SessionTab = 'chat' | 'review' | 'delivery' | 'config' | 'logs'

const TAB_IDS = ['chat', 'review', 'delivery', 'config', 'logs'] as const satisfies readonly SessionTab[]

const TABS: { id: SessionTab; label: string }[] = [
  { id: 'chat', label: 'Chat' },
  { id: 'config', label: 'Config' },
  { id: 'review', label: 'Review' },
  { id: 'delivery', label: 'Delivery' },
  { id: 'logs', label: 'Logs' }
]

const REVIEW_OFF = 'Review needs an executor with a repository mounted for write (Config tab), or an RPM reviewer'
const DELIVERY_OFF = 'Delivery needs an executor with a repository mounted for write (Config tab)'

export function TabBar({
  active,
  onChange,
  review,
  delivery
}: {
  active: SessionTab
  onChange: (t: SessionTab) => void
  /** The executor whose Review tab this is; none = the tab is there, disabled. */
  review?: string | undefined
  /** The executor whose Delivery tab this is; none = the tab is there, disabled. */
  delivery?: string | undefined
}) {
  return (
    <div className="tab-bar">
      {TABS.map((t) => {
        const off = (t.id === 'review' && !review) || (t.id === 'delivery' && !delivery)
        return (
          <button
            key={t.id}
            type="button"
            className={`tab-btn ${active === t.id ? 'active' : ''}`}
            disabled={off}
            title={off ? (t.id === 'review' ? REVIEW_OFF : DELIVERY_OFF) : undefined}
            onClick={() => onChange(t.id)}
          >
            {t.label}
            {t.id === 'review' && review && <ReviewBadge executor={review} />}
            {t.id === 'delivery' && delivery && <DeliveryTabBadge session={delivery} />}
          </button>
        )
      })}
    </div>
  )
}

/** `enabled`: whether this session's Review and Delivery tabs are; a
 *  remembered tab that is disabled now reads as `chat`. */
export function useSessionTab(
  sessionId: string,
  enabled: { review?: boolean; delivery?: boolean } = {}
): [SessionTab, (tab: SessionTab) => void] {
  const [tabs, setTabs] = usePreference<Record<string, SessionTab>>('sessionTabs', {}, z.record(z.string(), z.enum(TAB_IDS)))
  const tab = tabs[sessionId] ?? 'chat'
  const off = (tab === 'review' && !enabled.review) || (tab === 'delivery' && !enabled.delivery)
  return [off ? 'chat' : tab, (next) => setTabs((previous) => ({ ...previous, [sessionId]: next }))]
}
