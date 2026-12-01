// DPM's views in the remote API's shapes (docs/requirements-remote-protocol.md
// §7.2 "Deliveries", docs/requirements-delivery.md §12): what the host answers
// `delivery.units`, `delivery.get` and `delivery.queue` with. The app's own
// words (`workspace`, `scope`), no journal, nothing of the host's paths.
// Types only from DPM; the vocabularies are checked in remoteApi.ts.
import type { DeliveryView, QueueView, UnitView } from '../dpm/core'
import type { RemoteDelivery, RemoteDeliveryQueue, RemoteDeliveryUnit } from './remoteApi'

export function remoteDeliveryUnit(u: UnitView): RemoteDeliveryUnit {
  return {
    workspace: u.ws,
    scope: u.task,
    repo: u.repo,
    method: u.method,
    n: u.n,
    open: u.open,
    status: u.status.text,
    ...(u.pr && { pr: { number: u.pr.number, url: u.pr.url } }),
    ...(u.checks !== undefined && { checks: u.checks })
  }
}

/** `ws`/`task`/`repo`: the unit asked for (the journal's `start` names the scope as it was then). */
export function remoteDelivery(ws: string, task: string, repo: string, v: DeliveryView): RemoteDelivery {
  const s = v.state
  return {
    workspace: ws,
    scope: task,
    repo,
    method: s.method,
    n: s.n,
    open: s.ended === undefined,
    status: v.status.text,
    ...(v.pr && { pr: { number: v.pr.number, url: v.pr.url } }),
    ...(v.checks !== undefined && { checks: v.checks }),
    ...(s.ended !== undefined && { ended: s.ended }),
    paused: s.paused,
    ...(s.called && { called: s.called.why }),
    undelivered: v.undelivered,
    ...(v.coverageText !== undefined && { coverage: v.coverageText }),
    canApprove: v.canApprove,
    approvalHolds: v.approvalHolds,
    tip: v.tip
  }
}

export function remoteDeliveryQueue(q: QueueView): RemoteDeliveryQueue {
  return {
    workspace: q.ws,
    repos: q.repos.map((r) => ({ repo: r.repo, paused: r.paused, order: [...r.order] })),
    open: q.open.map(remoteDeliveryUnit)
  }
}
