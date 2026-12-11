// The resource broker's decisions (docs/requirements-docker-resources.md), pure:
// which waiting leases get the machine, what a waiting one is told, which agent
// containers are throttled or given their limit back, what a check weighs, and
// how `docker stats` reads. No docker, no clock, no files — broker.ts feeds these
// from its samples, and scripts/resources.test.mjs runs them on plain data.
import type { Holder, LeaseWait, ResourceSettings, Usage } from '../../shared/resources'

export const GiB = 1024 ** 3

/** One container's load in a sample: cores and bytes. */
export interface ContainerSample {
  /** The container id (full or short, as docker gave it). */
  id: string
  /** Its `gurt.session` label. */
  session: string
  cpu: number
  mem: number
}

export interface Sample {
  /** ms since epoch */
  at: number
  containers: ContainerSample[]
}

export interface GrantedLease {
  id: string
  /** The session whose container the work runs in. */
  session?: string | undefined
  weight: Usage
  label: string
  kind: string
}

export interface WaitingLease extends GrantedLease {
  /** Arrival order: FIFO within a priority. */
  seq: number
  /** Higher first. */
  priority: number
  /** ms since epoch */
  since: number
}

/** A check of a repo nobody has measured yet. */
export const DEFAULT_CHECK_WEIGHT: Usage = { cpu: 2, mem: 2 * GiB }
/** The smallest budget the broker works with, whatever the reserve: below a core nothing useful runs. */
const MIN_BUDGET: Usage = { cpu: 0.5, mem: 0.5 * GiB }

/** The daemon's machine minus what is kept for the host and the UI. */
export function budgetOf(total: Usage, s: Pick<ResourceSettings, 'reserveCpus' | 'reserveMemoryPercent'>): Usage {
  return {
    cpu: Math.max(MIN_BUDGET.cpu, total.cpu - s.reserveCpus),
    mem: Math.max(MIN_BUDGET.mem, total.mem * (1 - s.reserveMemoryPercent / 100))
  }
}

const add = (a: Usage, b: Usage): Usage => ({ cpu: a.cpu + b.cpu, mem: a.mem + b.mem })
const ZERO: Usage = { cpu: 0, mem: 0 }

/**
 * The machine as admission sees it: every container's measured load, plus what
 * granted leases still add on top — a lease's weight minus what its container
 * already shows (a check that has just started, or is between two heavy
 * phases, is not visible in the samples yet, or not fully). `holders`: one per
 * session with any load or lease, the largest first.
 */
export function committed(
  sample: Sample | undefined,
  granted: readonly GrantedLease[],
  labelOf: (session: string) => string
): { used: Usage; holders: Holder[] } {
  const measured = new Map<string, Usage>()
  for (const c of sample?.containers ?? []) measured.set(c.session, add(measured.get(c.session) ?? ZERO, { cpu: c.cpu, mem: c.mem }))
  const leased = new Map<string, { weight: Usage; label: string }>()
  let unattached = ZERO
  const loose: Holder[] = []
  for (const l of granted) {
    if (!l.session) {
      unattached = add(unattached, l.weight)
      loose.push({ label: l.label, kind: 'check', ...l.weight })
      continue
    }
    const cur = leased.get(l.session)
    leased.set(l.session, { weight: add(cur?.weight ?? ZERO, l.weight), label: cur?.label ?? l.label })
  }
  const holders: Holder[] = [...loose]
  let used = unattached
  for (const session of new Set([...measured.keys(), ...leased.keys()])) {
    const m = measured.get(session) ?? ZERO
    const l = leased.get(session)
    const u = l ? { cpu: Math.max(m.cpu, l.weight.cpu), mem: Math.max(m.mem, l.weight.mem) } : m
    used = add(used, u)
    if (u.cpu >= 0.05 || u.mem >= 64 * 1024 ** 2 || l)
      holders.push({ session, label: l?.label ?? labelOf(session), kind: l ? 'check' : 'agent', ...u })
  }
  holders.sort((a, b) => b.cpu - a.cpu || b.mem - a.mem)
  return { used, holders }
}

const fits = (used: Usage, need: Usage, budget: Usage): boolean =>
  used.cpu + need.cpu <= budget.cpu + 1e-9 && used.mem + need.mem <= budget.mem + 1e-9

/** Highest priority first, then arrival. */
export const queueOrder = (a: WaitingLease, b: WaitingLease): number => b.priority - a.priority || a.seq - b.seq

/**
 * Who of the queue gets the machine now. Strict FIFO within a priority: only
 * the head may be granted, so a small lease never overtakes a large one that
 * waits (no starvation). The head is granted when the load now, plus what
 * granted leases have not shown yet, plus its weight fits the budget — and
 * always when no lease is granted at all: otherwise a lease heavier than the
 * budget, or a machine kept busy by agents, would wait forever. An unknown
 * budget (docker has not answered `info` yet, or cannot) admits one lease at a
 * time: there is nothing to measure against, and one is always safe.
 * `waits`: for each lease still waiting, its place and why.
 */
export function admit(input: {
  budget: Usage | undefined
  sample: Sample | undefined
  granted: readonly GrantedLease[]
  queue: readonly WaitingLease[]
  labelOf: (session: string) => string
}): { grant: string[]; waits: Map<string, LeaseWait> } {
  const queue = [...input.queue].sort(queueOrder)
  const granted = [...input.granted]
  const grant: string[] = []
  let i = 0
  for (; i < queue.length; i++) {
    const head = queue[i]!
    const ok = granted.length === 0 || (!!input.budget && fits(committed(input.sample, granted, input.labelOf).used, head.weight, input.budget))
    if (!ok) break
    grant.push(head.id)
    granted.push(head)
  }
  const waits = new Map<string, LeaseWait>()
  const rest = queue.slice(i)
  if (rest.length) {
    const { used, holders } = committed(input.sample, granted, input.labelOf)
    const budget = input.budget
    rest.forEach((l, k) => {
      const cpuShort = !budget || used.cpu + l.weight.cpu > budget.cpu + 1e-9
      waits.set(l.id, {
        position: k + 1,
        queued: rest.length,
        since: new Date(l.since).toISOString(),
        short: cpuShort ? 'cpu' : 'memory',
        need: l.weight,
        used,
        ...(budget && { budget }),
        // The lease's own container is not what it waits for.
        holders: holders.filter((h) => !h.session || h.session !== l.session || h.kind === 'check')
      })
    })
  }
  return { grant, waits }
}

// --- throttling ---------------------------------------------------------------------------

/** Samples in a row above `hotCpus` before an agent container counts as hot. */
export const HOT_SAMPLES = 3
/** Samples in a row of calm (load under {@link CALM_SHARE} of the budget, nothing waiting) before a limit is given back. */
export const CALM_SAMPLES = 3
export const CALM_SHARE = 0.7

export interface Throttled {
  container: string
  session: string
  /** The limit set, cores. */
  cpus: number
  /** `HostConfig.NanoCpus` before gurt touched it (0 = no limit). */
  original: number
  /** ISO */
  since: string
}

export interface ThrottleState {
  /** container → samples in a row above `hotCpus`. */
  hot: Record<string, number>
  /** Samples in a row of calm. */
  calm: number
}

export const EMPTY_THROTTLE: ThrottleState = { hot: {}, calm: 0 }

/**
 * One sample's throttling decision.
 *
 * - Pressure: the measured load is over the CPU budget, or a lease waits.
 * - Under pressure, every hot agent container (above `hotCpus` for
 *   {@link HOT_SAMPLES} samples in a row) not yet throttled is throttled.
 * - A container running granted work (a check) is never throttled, and one
 *   that is gets its limit back at once: the check must not run squeezed.
 * - Hysteresis: limits are given back only after {@link CALM_SAMPLES} calm
 *   samples in a row (under {@link CALM_SHARE} of the budget, nothing waiting),
 *   one container per sample, the oldest first — so a released agent that heats
 *   up again ends the calm before the next one is let go.
 * - Throttling off (or the broker off): every limit goes back now.
 */
export function throttleStep(input: {
  settings: Pick<ResourceSettings, 'enabled' | 'throttle' | 'hotCpus'>
  budget: Usage | undefined
  sample: Sample
  /** Sessions holding a granted lease. */
  leased: ReadonlySet<string>
  waiting: number
  throttled: readonly Throttled[]
  /** Containers that cannot be throttled (a CPU quota set by its env); never picked. */
  skip: ReadonlySet<string>
  state: ThrottleState
}): { state: ThrottleState; throttle: ContainerSample[]; restore: string[] } {
  const { settings, budget, sample } = input
  const hot: Record<string, number> = {}
  for (const c of sample.containers) hot[c.id] = c.cpu > settings.hotCpus ? (input.state.hot[c.id] ?? 0) + 1 : 0
  const isThrottled = new Set(input.throttled.map((t) => t.container))
  if (!settings.enabled || !settings.throttle) return { state: { hot, calm: 0 }, throttle: [], restore: input.throttled.map((t) => t.container) }
  const exempt = input.throttled.filter((t) => input.leased.has(t.session)).map((t) => t.container)
  const total = sample.containers.reduce((n, c) => n + c.cpu, 0)
  const pressure = !!budget && (total > budget.cpu || input.waiting > 0)
  if (pressure) {
    const throttle = sample.containers.filter(
      (c) => (hot[c.id] ?? 0) >= HOT_SAMPLES && !isThrottled.has(c.id) && !input.leased.has(c.session) && !input.skip.has(c.id)
    )
    return { state: { hot, calm: 0 }, throttle, restore: exempt }
  }
  const calm = budget && total < budget.cpu * CALM_SHARE && input.waiting === 0 ? input.state.calm + 1 : 0
  const rest = input.throttled.filter((t) => !exempt.includes(t.container)).sort((a, b) => a.since.localeCompare(b.since))
  const next = calm >= CALM_SAMPLES && rest[0] ? [rest[0].container] : []
  return { state: { hot, calm }, throttle: [], restore: [...exempt, ...next] }
}

/** The `--cpus` value that gives a container its limit back: its original one,
 *  or — Docker ignores `--cpus 0`, so "no limit" cannot be set again — all of the
 *  daemon's cores, which is no limit in effect. */
export function restoreCpus(original: number, totalCpus: number | undefined): number | undefined {
  if (original > 0) return original / 1e9
  return totalCpus && totalCpus > 0 ? totalCpus : undefined
}

// --- what a check weighs -------------------------------------------------------------------

/** Peaks kept per repo. */
export const PEAKS_KEPT = 5

/** Per history key (`<ws>/<repo>`): the peaks of its last checks, newest last. */
export type PeakHistory = Record<string, { peaks: Usage[]; at: string }>

/** The heaviest of the last checks' peaks, else the default; never more than the
 *  budget (a lease heavier than the machine could only ever run alone anyway). */
export function weightOf(history: PeakHistory, key: string | undefined, budget: Usage | undefined): Usage {
  const peaks = key ? history[key]?.peaks : undefined
  const w = peaks?.length
    ? { cpu: Math.max(...peaks.map((p) => p.cpu)), mem: Math.max(...peaks.map((p) => p.mem)) }
    : DEFAULT_CHECK_WEIGHT
  const floor = { cpu: Math.max(0.25, w.cpu), mem: Math.max(128 * 1024 ** 2, w.mem) }
  return budget ? { cpu: Math.min(floor.cpu, budget.cpu), mem: Math.min(floor.mem, budget.mem) } : floor
}

export function recordPeak(history: PeakHistory, key: string, peak: Usage, at: string): PeakHistory {
  const peaks = [...(history[key]?.peaks ?? []), { cpu: round(peak.cpu, 100), mem: Math.round(peak.mem) }].slice(-PEAKS_KEPT)
  return { ...history, [key]: { peaks, at } }
}

const round = (n: number, by: number): number => Math.round(n * by) / by

// --- reading docker -------------------------------------------------------------------------

/** "153.20%" → 1.532 cores. */
export function parseCpuPerc(s: string): number | undefined {
  const m = /^\s*([\d.]+)\s*%\s*$/.exec(s)
  const n = m ? Number(m[1]) : NaN
  return Number.isFinite(n) ? n / 100 : undefined
}

const UNITS: Record<string, number> = {
  b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12,
  kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4
}

/** "1.2GiB" / "512MiB" / "800kB" / "0B" → bytes. */
export function parseSize(s: string): number | undefined {
  const m = /^\s*([\d.]+)\s*([a-zA-Z]*)\s*$/.exec(s)
  if (!m) return undefined
  const n = Number(m[1])
  const unit = UNITS[(m[2] || 'b').toLowerCase()]
  return Number.isFinite(n) && unit ? n * unit : undefined
}

/** `docker stats --format '{{.ID}}\t{{.CPUPerc}}\t{{.MemUsage}}'` → id, cores, bytes; lines it cannot read are skipped. */
export function parseStats(out: string): { id: string; cpu: number; mem: number }[] {
  const rows: { id: string; cpu: number; mem: number }[] = []
  for (const line of out.split('\n')) {
    const [id, cpuText, memText] = line.split('\t')
    if (!id?.trim() || cpuText === undefined || memText === undefined) continue
    const cpu = parseCpuPerc(cpuText)
    const mem = parseSize(memText.split('/')[0] ?? '')
    if (cpu === undefined || mem === undefined) continue
    rows.push({ id: id.trim(), cpu, mem })
  }
  return rows
}

/** "1.5 cores", "512 MiB", "3.2 GiB". */
export function usageText(u: Usage): string {
  return `${round(u.cpu, 10)} cores, ${u.mem >= GiB ? `${round(u.mem / GiB, 10)} GiB` : `${Math.round(u.mem / 1024 ** 2)} MiB`}`
}
