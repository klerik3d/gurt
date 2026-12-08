// Every scope's deliveries, for the scope rows' delivery slot
// (docs/requirements-scope-row-status.md §3): who delivers and what is open,
// in one `dpmOverview` read for the whole sidebar, re-read on the `dpm` event —
// not a read per scope. The pattern of useRpmOverview.
import { useEffect, useRef, useState } from 'react'
import type { DpmOverview } from '../../dpm/core'
import type { DeliveryInput } from './scopeStatus'
import { taskKey } from '../../shared/keys'
import { logErr } from './log'

/**
 * By scope (`taskKey(ws, task)`); empty until the first read answers.
 *
 * `sessions`: a key of the tree's executors (id and scope). A change of it is read again too: deleting an executor
 * with Deliver on and nothing open, or copying one into another scope, moves no delivery, so main emits no `dpm`
 * event — yet who delivers has changed (review F1).
 */
export function useDpmOverview(sessions: string): Map<string, DeliveryInput> {
  const [byScope, setByScope] = useState<Map<string, DeliveryInput>>(() => new Map())
  const reload = useRef<() => void>(() => {})
  useEffect(() => {
    let live = true
    // One read in flight at a time: a burst of events (a step writes several
    // entries) ends in one more read after the current one.
    let inFlight = false
    let again = false
    const load = (): void => {
      if (inFlight) {
        again = true
        return
      }
      inFlight = true
      window.gurt
        .dpmOverview()
        .then((o) => {
          if (live) setByScope(overviewByScope(o))
        })
        .catch(logErr('dpmOverview'))
        .finally(() => {
          inFlight = false
          if (live && again) {
            again = false
            load()
          }
        })
    }
    reload.current = load
    load()
    const off = window.gurt.onDpm(load)
    return () => {
      live = false
      reload.current = () => {}
      off()
    }
  }, [])
  // The mount's own read is above; later changes of the tree's executors read again.
  const first = useRef(true)
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    reload.current()
  }, [sessions])
  return byScope
}

/** The overview, by scope. */
export function overviewByScope(o: DpmOverview): Map<string, DeliveryInput> {
  const out = new Map<string, DeliveryInput>()
  const at = (ws: string, task: string): DeliveryInput => {
    const key = taskKey(ws, task)
    let v = out.get(key)
    if (!v) out.set(key, (v = { delivering: false, open: [] }))
    return v
  }
  for (const d of o.delivering) at(d.ws, d.task).delivering = true
  for (const u of o.open) at(u.ws, u.task).open.push(u)
  return out
}
