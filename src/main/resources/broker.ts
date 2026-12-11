// The resource broker (docs/requirements-docker-resources.md): what the host
// starts waits for room on the machine (leases), and what agents run inside
// their own containers is slowed down when the machine is short (throttling).
//
// - A sample every few seconds: one `docker stats --no-stream` over gurt's
//   containers (single-flight, bounded). Docker unreachable: the sample fails,
//   the broker keeps going on the last one it has.
// - Leases (`acquire`): granted by `admit` (policy.ts) on every sample, acquire,
//   release and cancel. A granted lease's peak CPU and memory — its container's,
//   while it holds the lease — goes into the weight history of its key.
// - Throttling (`throttleStep`): `docker update --cpus` on hot agent
//   containers. The limit a container had before is written to disk BEFORE the
//   update (Docker keeps an update across container restarts), and given back
//   when the pressure is gone, when the session stops or is deleted, and at the
//   next start of the app for whatever a crash left.
//
// Everything that touches docker or the disk is injected (`BrokerDeps`); the
// tests run it over fakes.
import { RESOURCE_DEFAULTS, type LeaseWait, type ResourceSettings, type ResourceSnapshot, type Usage } from '../../shared/resources'
import {
  admit,
  budgetOf,
  EMPTY_THROTTLE,
  queueOrder,
  recordPeak,
  restoreCpus,
  throttleStep,
  weightOf,
  type ContainerSample,
  type GrantedLease,
  type PeakHistory,
  type Sample,
  type ThrottleState,
  type Throttled,
  type WaitingLease
} from './policy'

/** What the broker asks of the Docker daemon. Each may reject (docker down, a timeout). */
export interface DockerPort {
  /** NCPU and MemTotal of the daemon. */
  info(): Promise<Usage>
  /** gurt's running session containers with their load now (`docker stats --no-stream`). */
  sample(): Promise<ContainerSample[]>
  /** The container's CPU settings; null when there is no such container. */
  cpuLimit(container: string): Promise<{ nanoCpus: number; quota: number; period: number } | null>
  /** `docker update --cpus <cpus>`. */
  setCpus(container: string, cpus: number): Promise<void>
}

/** The broker's two files: throttled containers (`throttle`) and check peaks (`history`). */
export interface BrokerStore {
  readThrottled(): Promise<Throttled[]>
  writeThrottled(list: Throttled[]): Promise<void>
  readHistory(): Promise<PeakHistory>
  writeHistory(h: PeakHistory): Promise<void>
}

export interface BrokerDeps {
  docker: DockerPort
  store: BrokerStore
  settings(): Promise<ResourceSettings>
  /** A session's title, for "what holds the machine". */
  labelOf(session: string): string
  /** ms between samples (default 5 s). */
  tickMs?: number
  now?: () => number
  warn?: (msg: string, ctx?: Record<string, unknown>) => void
  info?: (msg: string, ctx?: Record<string, unknown>) => void
}

export interface LeaseRequest {
  kind: 'check'
  /** The session whose container runs the work: its load is the lease's, and it is never throttled while the lease is granted. */
  session?: string
  /** Where the peak goes and the weight comes from (`<ws>/<repo>`). */
  key?: string
  /** Default: from the history of `key`, else {@link DEFAULT_CHECK_WEIGHT}. */
  weight?: Usage
  /** Higher first; default 0. */
  priority?: number
  label: string
  /** Called with the lease's place in the queue whenever the broker decides, and with undefined once it is granted. */
  onWait?: (w: LeaseWait | undefined) => void
}

export interface Lease {
  id: string
  /** True once granted; false when cancelled before that. Never rejects. */
  granted: Promise<boolean>
  /** Leave the queue (no-op once granted: then `release`). */
  cancel(): void
  /** Give the lease back; records its peak. Idempotent; a waiting lease is cancelled. */
  release(): void
  /** Its place in the queue now; undefined when granted or gone. */
  wait(): LeaseWait | undefined
}

interface Held {
  req: LeaseRequest
  id: string
  seq: number
  since: number
  weight: Usage
  state: 'waiting' | 'granted' | 'gone'
  resolve: (ok: boolean) => void
  wait?: LeaseWait | undefined
  grantedAt?: number
  peak: Usage
  samples: number
}

const DEFAULT_TICK_MS = 5_000
/** `docker info` is asked again this often: Docker Desktop's CPUs/memory can be changed without a restart. */
const INFO_EVERY_MS = 60_000

export class ResourceBroker {
  private readonly now: () => number
  private readonly tickMs: number
  private leases = new Map<string, Held>()
  private seq = 0
  private total: Usage | undefined
  private totalAt = 0
  private settings: ResourceSettings | undefined
  private sample: Sample | undefined
  private sampleError: string | undefined
  private history: PeakHistory = {}
  private throttled: Throttled[] = []
  private tstate: ThrottleState = EMPTY_THROTTLE
  /** Containers with a CPU quota of their own (`--cpu-quota`): `--cpus` would conflict. */
  private skip = new Set<string>()
  /** Limits that must go back whatever the load says — left by a crash, on a stopped or deleted session, on a
   *  container that got a lease, with throttling switched off — and could not yet (Docker down): every sample
   *  tries again, outside the calm rule. */
  private due = new Set<string>()
  /** session → when its container stopped or went away (`restoreSession`): a throttle decided on an older sample
   *  is dropped. Pruned once a newer sample has been taken. */
  private stoppedAt = new Map<string, number>()
  private timer: NodeJS.Timeout | undefined
  private ticking: Promise<void> | undefined
  /** docker updates and the throttle file, one at a time. */
  private ops: Promise<void> = Promise.resolve()
  private listeners = new Set<() => void>()
  private started = false

  constructor(private readonly deps: BrokerDeps) {
    this.now = deps.now ?? Date.now
    this.tickMs = deps.tickMs ?? DEFAULT_TICK_MS
  }

  /** Read the files, give back what a crash left throttled, then sample on a timer. */
  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.history = await this.deps.store.readHistory().catch(() => ({}))
    this.throttled = await this.deps.store.readThrottled().catch(() => [])
    this.settings = await this.deps.settings().catch(() => undefined)
    // Leftovers: nothing is throttled at start; the first samples decide afresh.
    if (this.throttled.length) {
      this.deps.info?.('resources.leftovers', { containers: this.throttled.map((t) => t.container) })
      await this.restore(this.throttled.map((t) => t.container), 'leftover')
    }
    // The budget as soon as possible: until then leases are admitted one at a time.
    await this.tick()
    this.schedule()
  }

  stop(): void {
    this.started = false
    clearTimeout(this.timer)
    this.timer = undefined
  }

  /** One sample and its decisions now (the tests; the timer otherwise). Single-flight. */
  tick(): Promise<void> {
    return (this.ticking ??= this.doTick().finally(() => (this.ticking = undefined)))
  }

  /** Wait until the docker updates queued so far are done (the tests). */
  settled(): Promise<void> {
    return this.ops
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /** The weight a lease for `key` would ask for now. */
  weightFor(key: string | undefined): Usage {
    return weightOf(this.history, key, this.budget())
  }

  acquire(req: LeaseRequest): Lease {
    const id = `l${++this.seq}`
    let resolve!: (ok: boolean) => void
    const granted = new Promise<boolean>((r) => (resolve = r))
    const h: Held = {
      req,
      id,
      seq: this.seq,
      since: this.now(),
      weight: req.weight ?? this.weightFor(req.key),
      state: 'waiting',
      resolve,
      peak: { cpu: 0, mem: 0 },
      samples: 0
    }
    this.leases.set(id, h)
    this.pump()
    return {
      id,
      granted,
      cancel: () => {
        if (h.state !== 'waiting') return
        this.drop(h)
        h.resolve(false)
      },
      release: () => {
        if (h.state === 'gone') return
        const was = h.state
        this.drop(h)
        if (was === 'waiting') return h.resolve(false)
        if (h.req.key && h.samples > 0) {
          this.history = recordPeak(this.history, h.req.key, h.peak, new Date(this.now()).toISOString())
          const snap = this.history
          void this.deps.store.writeHistory(snap).catch((e: unknown) => this.deps.warn?.('resources.history.fail', { err: String(e) }))
        }
      },
      wait: () => (h.state === 'waiting' ? h.wait : undefined)
    }
  }

  /**
   * A session's container stopped or went away: whatever limit gurt set on it goes back. Behind the throttles
   * already on their way (the same queue): one that was waiting for its inspect has written its record by then,
   * and is given back with the rest. A throttle decided on a sample taken before this stop is not applied at
   * all (`stoppedAt`), even one queued after it.
   */
  restoreSession(session: string): Promise<void> {
    this.stoppedAt.set(session, this.now())
    return this.enqueue(async () => {
      const mine = this.throttled.filter((t) => t.session === session).map((t) => t.container)
      // Not awaited: `restore` queues behind this very step.
      if (mine.length) void this.restore(mine, 'session')
    }).then(() => this.ops)
  }

  snapshot(): ResourceSnapshot {
    const budget = this.budget()
    const used = this.sample?.containers.reduce((u, c) => ({ cpu: u.cpu + c.cpu, mem: u.mem + c.mem }), { cpu: 0, mem: 0 })
    const label = (s: string): string => this.deps.labelOf(s)
    return {
      settings: this.settings ?? RESOURCE_DEFAULTS,
      ...(budget && { budget }),
      ...(this.total && { total: this.total }),
      ...(used && !this.sampleError && { used }),
      ...(this.sample && { sampledAt: new Date(this.sample.at).toISOString() }),
      ...(this.sampleError && { error: this.sampleError }),
      leases: [...this.leases.values()]
        .filter((h) => h.state !== 'gone')
        .map((h) => ({
          label: h.req.label,
          kind: h.req.kind,
          ...(h.req.session && { session: h.req.session }),
          state: h.state === 'granted' ? ('granted' as const) : ('waiting' as const),
          since: new Date(h.grantedAt ?? h.since).toISOString(),
          weight: h.weight,
          ...(h.wait && { position: h.wait.position })
        })),
      throttled: this.throttled.map((t) => ({ session: t.session, label: label(t.session), cpus: t.cpus, since: t.since }))
    }
  }

  // --- internals ------------------------------------------------------------------------------

  private budget(): Usage | undefined {
    return this.total && this.settings ? budgetOf(this.total, this.settings) : undefined
  }

  private schedule(): void {
    if (!this.started) return
    this.timer = setTimeout(() => {
      void this.tick().finally(() => this.schedule())
    }, this.tickMs)
    this.timer.unref?.()
  }

  private emit(): void {
    for (const fn of this.listeners) {
      try {
        fn()
      } catch {
        // a listener's fault is its own
      }
    }
  }

  private drop(h: Held): void {
    h.state = 'gone'
    h.wait = undefined
    this.leases.delete(h.id)
    this.pump()
  }

  private async doTick(): Promise<void> {
    try {
      this.settings = await this.deps.settings()
    } catch {
      // keep the last settings
    }
    if (!this.total || this.now() - this.totalAt > INFO_EVERY_MS) {
      try {
        this.total = await this.deps.docker.info()
        this.totalAt = this.now()
      } catch (e) {
        this.sampleError = `docker info: ${errText(e)}`
      }
    }
    let sample: Sample | undefined
    try {
      sample = { at: this.now(), containers: await this.deps.docker.sample() }
      this.sample = sample
      this.sampleError = undefined
    } catch (e) {
      this.sampleError = errText(e)
    }
    if (sample) {
      for (const [session, at] of this.stoppedAt) if (at < sample.at) this.stoppedAt.delete(session)
      for (const h of this.leases.values()) {
        if (h.state !== 'granted' || !h.req.session) continue
        const mine = sample.containers.filter((c) => c.session === h.req.session)
        if (!mine.length) continue
        h.samples++
        h.peak = {
          cpu: Math.max(h.peak.cpu, mine.reduce((n, c) => n + c.cpu, 0)),
          mem: Math.max(h.peak.mem, mine.reduce((n, c) => n + c.mem, 0))
        }
      }
    }
    this.pump()
    // What must go back and could not yet (a down daemon): tried on every sample, not only when calm.
    if (this.due.size) void this.restore([...this.due], 'retry')
    if (sample && this.settings) this.throttle(sample, this.settings)
    else if (this.throttled.length && this.settings && (!this.settings.enabled || !this.settings.throttle)) {
      void this.restore(this.throttled.map((t) => t.container), 'off')
    }
    this.emit()
  }

  /** Grant what fits; tell the rest where they stand. Synchronous: an idle machine grants on `acquire`. */
  private pump(): void {
    const all = [...this.leases.values()]
    const granted: GrantedLease[] = all.filter((h) => h.state === 'granted').map(toGranted)
    const queue: WaitingLease[] = all
      .filter((h) => h.state === 'waiting')
      .map((h) => ({ ...toGranted(h), seq: h.seq, priority: h.req.priority ?? 0, since: h.since }))
      .sort(queueOrder)
    if (!queue.length) return
    const off = this.settings && !this.settings.enabled
    const { grant, waits } = off
      ? { grant: queue.map((l) => l.id), waits: new Map<string, LeaseWait>() }
      : admit({ budget: this.budget(), sample: this.sample, granted, queue, labelOf: (s) => this.deps.labelOf(s) })
    for (const id of grant) {
      const h = this.leases.get(id)
      if (!h || h.state !== 'waiting') continue
      h.state = 'granted'
      h.grantedAt = this.now()
      h.wait = undefined
      this.call(h, undefined)
      h.resolve(true)
    }
    for (const h of this.leases.values()) {
      if (h.state !== 'waiting') continue
      h.wait = waits.get(h.id)
      this.call(h, h.wait)
    }
    if (grant.length) {
      // A container whose session just got a lease must not run it throttled.
      const now = new Set(grant.map((id) => this.leases.get(id)?.req.session).filter((s): s is string => !!s))
      const back = this.throttled.filter((t) => now.has(t.session)).map((t) => t.container)
      if (back.length) void this.restore(back, 'leased')
      this.emit()
    }
  }

  private call(h: Held, w: LeaseWait | undefined): void {
    try {
      h.req.onWait?.(w)
    } catch {
      // the holder's view is its own business
    }
  }

  private throttle(sample: Sample, settings: ResourceSettings): void {
    const leased = this.leasedSessions()
    const waiting = [...this.leases.values()].filter((h) => h.state === 'waiting').length
    const step = throttleStep({
      settings,
      budget: this.budget(),
      sample,
      leased,
      waiting,
      throttled: this.throttled,
      skip: this.skip,
      state: this.tstate
    })
    this.tstate = step.state
    if (step.restore.length) void this.restore(step.restore, !settings.enabled || !settings.throttle ? 'off' : 'calm')
    for (const c of step.throttle) void this.squeeze(c, settings.throttleCpus, sample.at)
  }

  private leasedSessions(): Set<string> {
    return new Set([...this.leases.values()].filter((h) => h.state === 'granted' && h.req.session).map((h) => h.req.session as string))
  }

  /** The session stopped (or went away) after the sample a decision was made on. */
  private stoppedSince(session: string, sampleAt: number): boolean {
    const at = this.stoppedAt.get(session)
    return at !== undefined && at >= sampleAt
  }

  private squeeze(c: ContainerSample, cpus: number, sampleAt: number): Promise<void> {
    return this.enqueue(async () => {
      if (this.throttled.some((t) => t.container === c.id) || this.skip.has(c.id) || this.leasedSessions().has(c.session)) return
      if (this.stoppedSince(c.session, sampleAt)) return
      const limit = await this.deps.docker.cpuLimit(c.id)
      if (!limit) return
      if (limit.nanoCpus === 0 && (limit.quota > 0 || limit.period > 0)) {
        // `--cpus` conflicts with a quota the env set itself: leave it alone.
        this.skip.add(c.id)
        return
      }
      if (limit.nanoCpus > 0 && limit.nanoCpus <= cpus * 1e9) return
      // On disk first: Docker keeps the update across restarts, and so must the way back.
      const t: Throttled = { container: c.id, session: c.session, cpus, original: limit.nanoCpus, since: new Date(this.now()).toISOString() }
      this.throttled = [...this.throttled, t]
      await this.deps.store.writeThrottled(this.throttled)
      // The decision is a sample old and the awaits above let other work in: a session that got a lease since
      // runs its check in this container, which must not run squeezed. (A lease granted from here on finds the
      // record and queues its restore behind this update.)
      // The same for a session stopped since: a limit on a stopped container would come back with its next start.
      if (this.leasedSessions().has(c.session) || this.stoppedSince(c.session, sampleAt)) {
        this.throttled = this.throttled.filter((x) => x !== t)
        await this.deps.store.writeThrottled(this.throttled)
        return
      }
      try {
        await this.deps.docker.setCpus(c.id, cpus)
        this.deps.info?.('resources.throttle', { session: c.session, container: c.id, cpus, original: limit.nanoCpus })
      } catch (e) {
        // Not applied (or not known to be): the record stays, and the way back is tried like any other.
        this.deps.warn?.('resources.throttle.fail', { container: c.id, err: errText(e) })
      }
      this.emit()
    })
  }

  /** Give limits back. Every reason but `calm` is one the limit must go back for: until it has, it stays
   *  {@link due} and every sample tries again. */
  private restore(containers: string[], why: 'leftover' | 'session' | 'leased' | 'off' | 'retry' | 'calm'): Promise<void> {
    if (why !== 'calm') for (const c of containers) if (this.throttled.some((t) => t.container === c)) this.due.add(c)
    return this.enqueue(async () => {
      for (const container of containers) {
        const t = this.throttled.find((x) => x.container === container)
        if (!t) {
          this.due.delete(container)
          continue
        }
        try {
          const limit = await this.deps.docker.cpuLimit(container)
          if (limit) {
            if (!this.total) {
              this.total = await this.deps.docker.info()
              this.totalAt = this.now()
            }
            const cpus = restoreCpus(t.original, this.total.cpu)
            if (cpus === undefined) continue
            await this.deps.docker.setCpus(container, cpus)
          }
          // Gone (null): nothing to give back.
          this.throttled = this.throttled.filter((x) => x.container !== container)
          this.due.delete(container)
          await this.deps.store.writeThrottled(this.throttled)
          this.deps.info?.('resources.restore', { session: t.session, container, why, original: t.original })
        } catch (e) {
          // Docker down: the record stays, and a limit that must go back is tried again on the next sample
          // (and at the next start).
          this.deps.warn?.('resources.restore.fail', { container, why, err: errText(e) })
        }
      }
      this.emit()
    })
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const p = this.ops.then(fn, fn)
    this.ops = p.catch(() => undefined)
    return this.ops
  }
}

const toGranted = (h: Held): GrantedLease => ({ id: h.id, session: h.req.session, weight: h.weight, label: h.req.label, kind: h.req.kind })
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
