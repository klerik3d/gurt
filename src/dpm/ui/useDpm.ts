// The reads of dpm/ui over IPC, each re-read on the `dpm` event of its scope
// (and the review switch on the `rpm` event of its session). The pattern of
// rpm/ui's useRpm: a read for another key is never shown while the new one loads.
import { useCallback, useEffect, useState } from 'react'
import { defaultDpmConfig, effectiveConfig, type DeliveryView, type DpmConfig, type QueueView } from '../core'
import type { ChangedFile, DiffTarget } from '../../shared/types'
import { useDpmHost, useDpmHostOptional } from './host'

const message = (e: unknown): string =>
  e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e)

/** `errorText` for the components: an IPC error without Electron's prefix. */
export const errorText = message

export interface Keyed<T> {
  key: string
  loaded: boolean
  value: T
  error: string | undefined
}

/** The state after a failed read of `key`: the last value only when it is this key's. */
export function failedRead<T>(d: Keyed<T>, key: string, empty: T, error: string): Keyed<T> {
  return { key, loaded: true, value: d.key === key ? d.value : empty, error }
}

/** One read keyed by `key`, run again on `reload` ticks and when `listen` fires. */
export function useRead<T>(
  key: string,
  empty: T,
  read: () => Promise<T>,
  listen: (again: () => void) => () => void
): { loaded: boolean; value: T; error: string | undefined; reload: () => void } {
  const [data, setData] = useState<Keyed<T>>({ key: '', loaded: false, value: empty, error: undefined })
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick((t) => t + 1), [])
  useEffect(() => {
    let live = true
    let seq = 0
    const load = (): void => {
      const mine = ++seq
      read().then(
        (value) => {
          if (live && mine === seq) setData({ key, loaded: true, value, error: undefined })
        },
        (e: unknown) => {
          // A failed re-read keeps what this key showed; a failed first read of a new key shows nothing, never the
          // value of the key before it (review F9: workspace A's queue under B's name).
          if (live && mine === seq) setData((d) => failedRead(d, key, empty, message(e)))
        }
      )
    }
    load()
    const off = listen(load)
    return () => {
      live = false
      off()
    }
    // `read` and `listen` are fresh closures every render; `key` names what they read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick])
  const shown = data.key === key ? data : { loaded: false, value: empty, error: undefined }
  return { loaded: shown.loaded, value: shown.value, error: shown.error, reload }
}

/** A session's delivery settings, and its review switch (§3: `requires.review` with RPM off). */
export function useDpmConfig(session: string): {
  loaded: boolean
  config: DpmConfig | undefined
  rpmEnabled: boolean | undefined
  error: string | undefined
  /** Read again: after a write of ours (a session without a delivery raises no `dpm` event). */
  reload: () => void
} {
  const { api, session: sessionOf } = useDpmHost()
  const scope = sessionOf(session)
  const cfg = useRead<DpmConfig | undefined>(`cfg:${session}`, undefined, () => api.dpmConfig(session), (again) =>
    // A copy (Duplicate) or a write elsewhere touches the units of the session's scope; our own writes re-read
    // through `reload`.
    api.onDpm((e) => (!scope || (e.ws === scope.ws && e.task === scope.task)) && again())
  )
  const rpm = useRead<boolean | undefined>(
    `rpm:${session}`,
    undefined,
    () => api.rpmConfig(session).then((c) => c.enabled),
    (again) => api.onRpm((e) => e.executor === session && again())
  )
  return { loaded: cfg.loaded, config: cfg.value, rpmEnabled: rpm.value, error: cfg.error, reload: cfg.reload }
}

/** Other sessions' delivery settings (the effective-config hint), re-read on DPM events. */
export function useDpmConfigs(sessions: readonly string[]): Record<string, DpmConfig> {
  const { api } = useDpmHost()
  const key = sessions.join('\n')
  return useRead<Record<string, DpmConfig>>(
    `cfgs:${key}`,
    {},
    async () => Object.fromEntries(await Promise.all(sessions.map(async (id) => [id, await api.dpmConfig(id)] as const))),
    (again) => api.onDpm(() => again())
  ).value
}

/** The settings a repo's next delivery is planned with (§3): the strictest of the executors that write the repo and
 *  deliver (of all that write it when none delivers yet), the defaults when none writes it. A delivery that has
 *  committed carries its own (`state.config`), which the plan prefers. */
export function usePlanConfig(ws: string, task: string, repo: string): DpmConfig {
  const { scopeSessions } = useDpmHost()
  const writers = scopeSessions(ws, task).filter((s) => s.executor && s.writeRepos.includes(repo))
  const configs = useDpmConfigs(writers.map((w) => w.id))
  return planConfig(writers.flatMap((w) => (configs[w.id] ? [configs[w.id]!] : [])))
}

/** `usePlanConfig` over the writers' configs. */
export function planConfig(configs: readonly DpmConfig[]): DpmConfig {
  if (!configs.length) return defaultDpmConfig()
  const delivering = configs.filter((c) => c.deliver)
  return effectiveConfig(delivering.length ? delivering : configs)
}

/** The last delivery of each of these repos of a scope, re-read on the scope's `dpm` events. */
export function useDeliveries(
  ws: string,
  task: string,
  repos?: readonly string[]
): { loaded: boolean; views: DeliveryView[]; error: string | undefined } {
  const { api } = useDpmHost()
  const only = repos ? [...repos].sort().join('\n') : undefined
  const { loaded, value, error } = useRead<DeliveryView[]>(
    `units:${ws}/${task}:${only ?? '*'}`,
    [],
    async () => {
      const units = await api.dpmUnits(ws, task)
      const wanted = units.filter((u) => !repos || repos.includes(u.repo)).sort((a, b) => a.repo.localeCompare(b.repo))
      const views = await Promise.all(wanted.map((u) => api.dpmState(ws, task, u.repo)))
      return views.filter((v): v is DeliveryView => v !== undefined)
    },
    (again) => api.onDpm((e) => e.ws === ws && e.task === task && (!repos || repos.includes(e.repo)) && again())
  )
  return { loaded, views: value, error }
}

/** The target of a delivery's undelivered diff (§4.1): tip → the tree DPM read. */
export const undeliveredTarget = (v: Pick<DeliveryView, 'tip' | 'tree'>): Extract<DiffTarget, { kind: 'tree' }> => ({ kind: 'tree', from: v.tip, tree: v.tree })

/** The files of a delivery's undelivered diff. */
export function useUndeliveredFiles(
  ws: string,
  task: string,
  repo: string,
  v: Pick<DeliveryView, 'tip' | 'tree'>
): { loaded: boolean; files: ChangedFile[]; error: string | undefined } {
  const { api } = useDpmHost()
  const { loaded, value, error } = useRead<ChangedFile[]>(
    `files:${ws}/${task}/${repo}:${v.tip}..${v.tree}`,
    [],
    () => api.getDiffFiles(ws, task, repo, undeliveredTarget(v)),
    // Keyed by the two ends: a new tree is a new key, nothing to listen to.
    () => () => {}
  )
  return { loaded, files: value, error }
}

/** Every `useDpmQueue` of this window, by workspace: told after a queue write of this window. A pause of a repo
 *  with no delivery yet moves no unit, so main emits no `dpm` event for it (review F8). */
const queueReaders = new Set<(ws: string) => void>()

/** After this window wrote a workspace's queue (move, pause): every queue view of the window reads it again. */
export function queueWritten(ws: string): void {
  for (const again of [...queueReaders]) again(ws)
}

/** A workspace's merge queues and its open deliveries (§12 `queue`), re-read on the workspace's `dpm` events and
 *  after this window's own queue writes. Without a host (no provider above) it reads nothing. */
export function useDpmQueue(ws: string | null): { loaded: boolean; queue: QueueView | undefined; error: string | undefined; reload: () => void } {
  const host = useDpmHostOptional()
  const { loaded, value, error, reload } = useRead<QueueView | undefined>(
    `queue:${host && ws ? ws : ''}`,
    undefined,
    async () => (host && ws ? host.api.dpmQueue(ws) : undefined),
    (again) => {
      if (!host || !ws) return () => {}
      const off = host.api.onDpm((e) => e.ws === ws && again())
      const mine = (w: string): void => {
        if (w === ws) again()
      }
      queueReaders.add(mine)
      return () => {
        off()
        queueReaders.delete(mine)
      }
    }
  )
  return { loaded, queue: value, error, reload }
}
