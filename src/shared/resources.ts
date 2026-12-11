// Machine resources (docs/requirements-docker-resources.md): the settings of the
// resource broker and the snapshot Settings → Machine shows — shared between
// main (the broker, persistence) and the renderer.

export interface ResourceSettings {
  /** Leases and throttling at all. Off: every lease is granted at once and no
   *  container is throttled (the ones throttled are given their limit back). */
  enabled: boolean
  /** CPU cores of the Docker daemon kept for the host and the UI: the budget is
   *  the daemon's cores minus these. */
  reserveCpus: number
  /** Share of the daemon's memory kept for the host and the UI, percent. */
  reserveMemoryPercent: number
  /** Throttle hot agent containers (`docker update --cpus`) while the machine is
   *  over its budget or a check waits. Off: leases only. */
  throttle: boolean
  /** The CPU limit a throttled agent container gets, cores. */
  throttleCpus: number
  /** An agent container is hot above this many cores on several samples in a row. */
  hotCpus: number
}

export const RESOURCE_DEFAULTS: ResourceSettings = {
  enabled: true,
  reserveCpus: 1,
  reserveMemoryPercent: 20,
  throttle: true,
  throttleCpus: 1,
  hotCpus: 1.5
}

export const RESOURCE_BOUNDS = {
  reserveCpus: { min: 0, max: 64 },
  reserveMemoryPercent: { min: 0, max: 90 },
  throttleCpus: { min: 0.25, max: 64 },
  hotCpus: { min: 0.25, max: 64 }
} as const

const num = (v: unknown, b: { min: number; max: number }, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(b.max, Math.max(b.min, Math.round(v * 100) / 100)) : fallback

/** The IPC boundary and the file on disk are untrusted: coerce every field,
 *  falling back to `fallback` (the current settings) for a missing/garbled one. */
export function normalizeResourceSettings(raw: unknown, fallback: ResourceSettings = RESOURCE_DEFAULTS): ResourceSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof ResourceSettings, unknown>>
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : fallback.enabled,
    reserveCpus: num(r.reserveCpus, RESOURCE_BOUNDS.reserveCpus, fallback.reserveCpus),
    reserveMemoryPercent: num(r.reserveMemoryPercent, RESOURCE_BOUNDS.reserveMemoryPercent, fallback.reserveMemoryPercent),
    throttle: typeof r.throttle === 'boolean' ? r.throttle : fallback.throttle,
    throttleCpus: num(r.throttleCpus, RESOURCE_BOUNDS.throttleCpus, fallback.throttleCpus),
    hotCpus: num(r.hotCpus, RESOURCE_BOUNDS.hotCpus, fallback.hotCpus)
  }
}

/** CPU in cores, memory in bytes. */
export interface Usage {
  cpu: number
  mem: number
}

/** What holds the machine's resources, as a waiting lease names it. */
export interface Holder {
  /** The session whose container carries the load, when it is one. */
  session?: string
  /** The session's title ("Fix the login form"), or the lease's label. */
  label: string
  kind: 'check' | 'agent'
  /** Cores and bytes it counts for now (measured, or a granted lease's weight while it is not visible yet). */
  cpu: number
  mem: number
}

/** A lease waiting in the queue, as its holder (and the UI) sees it. */
export interface LeaseWait {
  /** 1 = next. */
  position: number
  /** Leases waiting in all. */
  queued: number
  /** ISO: when it began to wait. */
  since: string
  /** The resource that is short, and how much of it would be in use with this lease. */
  short: 'cpu' | 'memory'
  need: Usage
  /** Load now plus what granted leases still add, before this one. */
  used: Usage
  /** Undefined while the daemon's size is not known: then one lease runs at a time. */
  budget?: Usage
  /** What holds the resources, the largest first. */
  holders: Holder[]
}

/** The broker as Settings → Machine shows it. */
export interface ResourceSnapshot {
  settings: ResourceSettings
  /** Undefined until `docker info` answered. */
  budget?: Usage
  /** The daemon's whole machine. */
  total?: Usage
  /** The last sample's sum over gurt's containers; undefined when docker could not be asked. */
  used?: Usage
  /** ISO of the last sample that answered. */
  sampledAt?: string
  /** Why the last sample failed, when it did. */
  error?: string
  leases: { label: string; kind: string; session?: string; state: 'granted' | 'waiting'; since: string; weight: Usage; position?: number }[]
  throttled: { session: string; label: string; cpus: number; since: string }[]
}
