// The facts `next` takes beyond the fold (docs/requirements-delivery.md §10),
// for one unit: shared by the views (dpm.ts) and the engine's decisions
// (engine.ts), so both judge a delivery the same way.
//
// The clone's head and tree are the ones DPM last read (`Journals.see`: the
// engine reads the clone at every decision, `approve` and `adopt` read it too),
// else tip's. Everything else is asked now.
import { fold, type DeliveryState, type Facts, type StepWhat } from '../core'
import type { Clock } from './api'
import { checkTask, parseQueueItem, queueItem, repoQueue } from './disk'
import type { DeliveryRec, Journals, UnitKey, UnitRec } from './journals'
import type { DpmPorts } from './ports'

/** §2 quiet: the session manager's, and no RPM run of a writer is live. */
export function quietOf(ports: DpmPorts, u: UnitKey): boolean {
  return ports.sessions.quiet(u.ws, u.task, u.repo) && ports.sessions.writers(u.ws, u.task, u.repo).every((w) => !ports.rpm.live(w))
}

/** The steps of the queue's work (§6): one at a time per repo. */
const QUEUE_STEPS: ReadonlySet<StepWhat> = new Set<StepWhat>(['update', 'merge', 'reset'])

/**
 * The queue item's delivery is doing the repo's queue work (§6, T11 review F1): an update, merge or reset step
 * runs, or it merged and is not reset yet. While one item does, no other item works — not even a new head after
 * a move: two merges in flight would let the second squash content its clone lacks.
 */
export function queueWorkOf(journals: Journals, ws: string, repo: string, item: string): boolean {
  const p = parseQueueItem(item)
  if (!p) return false
  let rec: DeliveryRec | undefined
  try {
    rec = journals.delivery({ ws, task: checkTask(p.task), repo }, p.n)
  } catch {
    return false
  }
  if (!rec) return false
  const s = fold(rec.entries)
  return !s.ended && (s.merged !== undefined || (s.step !== undefined && QUEUE_STEPS.has(s.step.what)))
}

/** The item heads its repo's queue and may work: the queue is not paused, and no other item is doing queue work. */
export function headsQueue(journals: Journals, ws: string, repo: string, item: string): boolean {
  const q = repoQueue(journals.queue(ws), repo)
  return q !== undefined && !q.paused && q.order[0] === item && !q.order.some((x) => x !== item && queueWorkOf(journals, ws, repo, x))
}

/** §16 R7: the live RPM runs of the writers, with their status — what keeps the clone not quiet. */
function reviewsOf(ports: DpmPorts, u: UnitKey): Pick<Facts, 'reviews'> {
  const reviews = ports.sessions.writers(u.ws, u.task, u.repo).flatMap((w) => {
    const status = ports.rpm.live(w) ? ports.rpm.status?.(w) : undefined
    return status ? [{ session: w, status }] : []
  })
  return reviews.length ? { reviews } : {}
}

export function factsOf(ports: DpmPorts, journals: Journals, clock: Clock, rec: UnitRec, d: DeliveryRec, state: DeliveryState): Facts {
  const ids = [...new Set([...state.sources.map((s) => s.session), ...ports.sessions.writers(rec.ws, rec.task, rec.repo)])]
  return {
    quiet: quietOf(ports, rec),
    head: rec.seen?.head ?? state.tip.commit,
    tree: rec.seen?.tree ?? state.tip.tree,
    configs: Object.fromEntries(ids.map((id) => [id, { ...journals.config(id), exists: ports.sessions.info(id) !== undefined }])),
    rpmEnabled: Object.fromEntries(ids.map((id) => [id, ports.rpm.enabled(id)])),
    ...reviewsOf(ports, rec),
    queueHead: headsQueue(journals, rec.ws, rec.repo, queueItem(rec.task, d.n)),
    writers: ports.sessions.writers(rec.ws, rec.task, rec.repo).filter((id) => ports.sessions.info(id)?.state !== 'draft'),
    now: clock.now(),
    ...(rec.seen?.local && { local: { ...rec.seen.local } })
  }
}
