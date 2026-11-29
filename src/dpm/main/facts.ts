// The facts `next` takes beyond the fold (docs/requirements-delivery.md §10),
// for one unit: shared by the views (dpm.ts) and the engine's decisions
// (engine.ts), so both judge a delivery the same way.
//
// The clone's head and tree are the ones DPM last read (`Journals.see`: the
// engine reads the clone at every decision, `approve` and `adopt` read it too),
// else tip's. Everything else is asked now.
import type { DeliveryState, Facts } from '../core'
import type { Clock } from './api'
import { queueItem, repoQueue } from './disk'
import type { DeliveryRec, Journals, UnitKey, UnitRec } from './journals'
import type { DpmPorts } from './ports'

/** §2 quiet: the session manager's, and no RPM run of a writer is live. */
export function quietOf(ports: DpmPorts, u: UnitKey): boolean {
  return ports.sessions.quiet(u.ws, u.task, u.repo) && ports.sessions.writers(u.ws, u.task, u.repo).every((w) => !ports.rpm.live(w))
}

export function factsOf(ports: DpmPorts, journals: Journals, clock: Clock, rec: UnitRec, d: DeliveryRec, state: DeliveryState): Facts {
  const ids = [...new Set([...state.sources.map((s) => s.session), ...ports.sessions.writers(rec.ws, rec.task, rec.repo)])]
  const q = repoQueue(journals.queue(rec.ws), rec.repo)
  return {
    quiet: quietOf(ports, rec),
    head: rec.seen?.head ?? state.tip.commit,
    tree: rec.seen?.tree ?? state.tip.tree,
    configs: Object.fromEntries(ids.map((id) => [id, { ...journals.config(id), exists: ports.sessions.info(id) !== undefined }])),
    rpmEnabled: Object.fromEntries(ids.map((id) => [id, ports.rpm.enabled(id)])),
    queueHead: q !== undefined && !q.paused && q.order[0] === queueItem(rec.task, d.n),
    now: clock.now(),
    ...(rec.seen?.local && { local: { ...rec.seen.local } })
  }
}
