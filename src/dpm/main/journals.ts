// DPM's records in memory, over disk.ts (docs/requirements-delivery.md §12):
// per scope the session configs and, per repo (the unit), its deliveries; per
// workspace the merge queues. Scopes are read lazily on first use (or by
// `Dpm.load` for every scope with a session). Every write goes through
// `serial(key, …)` so a delivery's `seq` is assigned in order and a check
// against the fold sees every earlier write of the unit.
//
// The directories come from the store port at every use: `store.dir(ws, task)`
// for a scope, `store.wsDir(ws)` for the queue.
import { DEFAULT_DPM_CONFIG, fold, type CommitTree, type DeliveryState, type DpmConfig, type DpmQueueFile, type Entry, type Method, type NewEntry, type Source } from '../core'
import {
  appendEntry,
  deliveryFile,
  emptyQueue,
  listConfigs,
  listDeliveries,
  listMissed,
  listUnits,
  readConfig,
  readJournal,
  readMissed,
  readQueue,
  readWaiting,
  removeConfig,
  writeConfig,
  writeMissed,
  writeQueue,
  writeWaiting,
  type Missed
} from './disk'
import type { Clock } from './api'
import type { DpmPorts } from './ports'

export interface DeliveryRec {
  n: number
  entries: Entry[]
}

/** What DPM last read of the clone (T4: the views take the facts of now, the core reads nothing). */
export interface Seen {
  head: string
  tree: string
  local?: { behind: boolean; merged: boolean }
}

export interface UnitRec {
  ws: string
  task: string
  repo: string
  /** Ascending by n; each with its `start` written. */
  deliveries: DeliveryRec[]
  seen?: Seen
}

export interface ScopeRec {
  ws: string
  task: string
  /** Session id → its stored config (the fields it has). */
  configs: Map<string, Partial<DpmConfig>>
  units: Map<string, UnitRec>
  /** Repo → the sources of a delivery waiting to open (T9: the default branch could not be read yet). */
  waiting: Map<string, Source[]>
  /** Session id → its change that came while it did not deliver, until Run takes it (catch-up). */
  missed: Map<string, Missed>
}

export interface UnitKey {
  ws: string
  task: string
  repo: string
}

const scopeKey = (ws: string, task: string): string => `${ws}\0${task}`
export const unitKey = (u: UnitKey): string => `unit\0${u.ws}\0${u.task}\0${u.repo}`
export const queueKey = (ws: string): string => `queue\0${ws}`
export const configKey = (session: string): string => `config\0${session}`
/** The queue of a session's catch-up record (`Journals.setMissed`). */
export const missedKey = (session: string): string => `missed\0${session}`

/** A config with every field: the stored fields over the defaults. */
export function fullConfig(c: Partial<DpmConfig> | undefined): DpmConfig {
  return { ...DEFAULT_DPM_CONFIG, ...c, requires: { ...DEFAULT_DPM_CONFIG.requires, ...c?.requires } }
}

export class Journals {
  private scopesByKey = new Map<string, ScopeRec>()
  private queues = new Map<string, DpmQueueFile>()
  private chains = new Map<string, Promise<unknown>>()
  private listeners = new Set<(e: UnitKey) => void>()
  /** Session id → the scope its config was last found in: a deleted session has no facts any more. */
  private configScope = new Map<string, { ws: string; task: string }>()

  constructor(
    private ports: DpmPorts,
    private clock: Clock,
    private warn: (msg: string) => void
  ) {}

  // --- scopes --------------------------------------------------------------------------

  /** The scope's record, read from disk on first use. */
  scope(ws: string, task: string): ScopeRec {
    const key = scopeKey(ws, task)
    const cached = this.scopesByKey.get(key)
    if (cached) return cached
    const rec = this.read(ws, task)
    this.scopesByKey.set(key, rec)
    return rec
  }

  loaded(): ScopeRec[] {
    return [...this.scopesByKey.values()]
  }

  /** Drop a scope from memory (it was deleted, archived, renamed or restored on disk). `task` omitted: every
   *  scope of the workspace, and its queue (the workspace was deleted). */
  forgetScope(ws: string, task?: string): void {
    const mine = (s: { ws: string; task: string }): boolean => s.ws === ws && (task === undefined || s.task === task)
    for (const [k, s] of this.scopesByKey) if (mine(s)) this.scopesByKey.delete(k)
    for (const [id, s] of this.configScope) if (mine(s)) this.configScope.delete(id)
    if (task === undefined) this.queues.delete(ws)
  }

  private dir(ws: string, task: string): string {
    return this.ports.store.dir(ws, task)
  }

  private read(ws: string, task: string): ScopeRec {
    const dir = this.dir(ws, task)
    const configs = new Map<string, Partial<DpmConfig>>()
    for (const id of listConfigs(dir)) {
      try {
        const c = readConfig(dir, id, this.warn)
        if (c) {
          configs.set(id, c)
          this.configScope.set(id, { ws, task })
        }
      } catch (e) {
        this.warn(`dpm: config ${id}: ${String(e)}`)
      }
    }
    const units = new Map<string, UnitRec>()
    const waiting = new Map<string, Source[]>()
    for (const repo of listUnits(dir)) {
      try {
        const w = readWaiting(dir, repo, this.warn)
        if (w.length) waiting.set(repo, w)
      } catch (e) {
        this.warn(`dpm: waiting sources of ${repo}: ${String(e)}`)
      }
      let deliveries: DeliveryRec[]
      try {
        deliveries = this.readUnit(dir, repo)
      } catch (e) {
        this.warn(`dpm: unit ${repo}: ${String(e)}`)
        continue
      }
      if (deliveries.length) units.set(repo, { ws, task, repo, deliveries })
    }
    const missed = new Map<string, Missed>()
    for (const id of listMissed(dir)) {
      try {
        const m = readMissed(dir, id, this.warn)
        if (m) missed.set(id, m)
      } catch (e) {
        this.warn(`dpm: catch-up ${id}: ${String(e)}`)
      }
    }
    return { ws, task, configs, units, waiting, missed }
  }

  private readUnit(dir: string, repo: string): DeliveryRec[] {
    const out: DeliveryRec[] = []
    for (const n of listDeliveries(dir, repo)) {
      const file = deliveryFile(dir, repo, n)
      try {
        const { entries, brokenAt } = readJournal(file, this.warn)
        if (entries[0]?.kind !== 'start') {
          this.warn(`dpm: ${file}: no start entry, skipped`)
          continue
        }
        if (brokenAt !== undefined && !fold(entries).ended) {
          // A broken line in the middle: the delivery is shown up to it and is over.
          // TODO(dpm): the end is in memory only; it is not written to the journal.
          const last = entries[entries.length - 1]
          entries.push({
            seq: (last?.seq ?? 0) + 1,
            at: new Date(this.clock.now()).toISOString(),
            by: 'dpm',
            comment: `the journal is broken at line ${brokenAt}`,
            kind: 'end',
            why: 'stopped'
          })
        }
        out.push({ n, entries })
      } catch (e) {
        this.warn(`dpm: ${file}: ${String(e)}`)
      }
    }
    return out
  }

  // --- units and deliveries ----------------------------------------------------------------

  unit(u: UnitKey): UnitRec | undefined {
    return this.scope(u.ws, u.task).units.get(u.repo)
  }

  /** The scope's units, by repo. */
  units(ws: string, task: string): UnitRec[] {
    return [...this.scope(ws, task).units.values()].sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0))
  }

  last(u: UnitKey): DeliveryRec | undefined {
    const ds = this.unit(u)?.deliveries
    return ds?.[ds.length - 1]
  }

  delivery(u: UnitKey, n?: number): DeliveryRec | undefined {
    return n === undefined ? this.last(u) : this.unit(u)?.deliveries.find((d) => d.n === n)
  }

  /** The open delivery (the last one, not ended) and its fold. */
  open(u: UnitKey): { rec: DeliveryRec; state: DeliveryState } | undefined {
    const rec = this.last(u)
    if (!rec) return undefined
    const state = fold(rec.entries)
    return state.ended ? undefined : { rec, state }
  }

  /** The sources of a delivery waiting to open, in order ([] when none). */
  waiting(u: UnitKey): Source[] {
    return [...(this.scope(u.ws, u.task).waiting.get(u.repo) ?? [])]
  }

  /** Durable, then in memory (call inside `serial(unitKey(u))`); [] when the delivery opened or nothing waits. */
  async setWaiting(u: UnitKey, sources: readonly Source[]): Promise<void> {
    const scope = this.scope(u.ws, u.task)
    const had = scope.waiting.get(u.repo)
    if (!sources.length && !had) return
    await writeWaiting(this.dir(u.ws, u.task), u.repo, sources)
    if (sources.length) scope.waiting.set(u.repo, sources.map((s) => ({ ...s })))
    else scope.waiting.delete(u.repo)
  }

  /** The session's change that came while it did not deliver, until Run takes it (catch-up). */
  missed(session: string): Missed | undefined {
    const home = this.configHome(session)
    const m = home ? this.scope(home.ws, home.task).missed.get(session) : undefined
    return m && { id: m.id, repos: [...m.repos] }
  }

  /** Durable, then in memory (call inside `serial(missedKey(session))`); undefined or no repos drops it. */
  async setMissed(session: string, m: Missed | undefined): Promise<void> {
    const home = this.configHome(session)
    if (!home) return
    const scope = this.scope(home.ws, home.task)
    if (!m?.repos.length && !scope.missed.has(session)) return
    await writeMissed(this.dir(home.ws, home.task), session, m)
    if (m?.repos.length) scope.missed.set(session, { id: m.id, repos: [...m.repos] })
    else scope.missed.delete(session)
  }

  /** Remember what was last read of the clone (the views use it until the next read). */
  see(u: UnitKey, seen: Seen): void {
    const unit = this.unit(u)
    if (!unit) return
    const was = unit.seen
    unit.seen = { ...seen, ...(seen.local && { local: { ...seen.local } }) }
    const same = was !== undefined && was.head === seen.head && was.tree === seen.tree &&
      was.local?.behind === seen.local?.behind && was.local?.merged === seen.local?.merged
    if (!same) this.emit(u)
  }

  /** The scope's units with work queued under their `unitKey` now, read or not: a first delivery may be opening
   *  (its port calls run inside the queue before anything is journaled). */
  queuedUnits(ws: string, task: string): UnitKey[] {
    const prefix = unitKey({ ws, task, repo: '' })
    return [...this.chains.keys()].filter((k) => k.startsWith(prefix) && k.length > prefix.length).map((k) => ({ ws, task, repo: k.slice(prefix.length) }))
  }

  /** Run `fn` after every earlier write under the same key (`unitKey`, `queueKey`, `configKey`). Not re-entrant. */
  serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve()
    const p = prev.then(fn, fn)
    this.chains.set(key, p.catch(() => undefined))
    return p
  }

  /** Append an entry to delivery `rec` of unit `u` (call inside `serial(unitKey(u))`): stamps seq/at, writes, then updates memory. */
  async append(u: UnitKey, rec: DeliveryRec, e: NewEntry): Promise<Entry> {
    const last = rec.entries[rec.entries.length - 1]
    const entry = { ...e, seq: (last?.seq ?? 0) + 1, at: new Date(this.clock.now()).toISOString() }
    await appendEntry(deliveryFile(this.dir(u.ws, u.task), u.repo, rec.n), entry)
    rec.entries.push(entry)
    this.emit(u)
    return entry
  }

  /** Open delivery n+1 with its `start` entry (call inside `serial(unitKey(u))`). For the engine (T9). */
  async startDelivery(u: UnitKey, start: { method: Method; delivered: CommitTree }): Promise<DeliveryRec> {
    if (this.open(u)) throw new Error(`dpm: ${u.repo} already has an open delivery`)
    const scope = this.scope(u.ws, u.task)
    let unit = scope.units.get(u.repo)
    const created = !unit
    if (!unit) {
      unit = { ws: u.ws, task: u.task, repo: u.repo, deliveries: [] }
      scope.units.set(u.repo, unit)
    }
    const n = (unit.deliveries[unit.deliveries.length - 1]?.n ?? 0) + 1
    const rec: DeliveryRec = { n, entries: [] }
    unit.deliveries.push(rec)
    try {
      await this.append(u, rec, {
        by: 'dpm', kind: 'start', ws: u.ws, task: u.task, repo: u.repo, n,
        method: start.method, delivered: { commit: start.delivered.commit, tree: start.delivered.tree }
      })
    } catch (e) {
      unit.deliveries.pop()
      if (created) scope.units.delete(u.repo)
      throw e
    }
    return rec
  }

  // --- session configs (§3) ------------------------------------------------------------------

  /** The scope a session's config lives in: its scope now, else the one it was last found in. */
  configHome(session: string): { ws: string; task: string } | undefined {
    const f = this.ports.sessions.info(session)
    if (f) return { ws: f.ws, task: f.task }
    return this.configScope.get(session)
  }

  /** The stored fields of a session's config, if it has a file. */
  stored(session: string): Partial<DpmConfig> | undefined {
    const home = this.configHome(session)
    return home ? this.scope(home.ws, home.task).configs.get(session) : undefined
  }

  config(session: string): DpmConfig {
    return fullConfig(this.stored(session))
  }

  /** Durable, then in memory (call inside `serial(configKey(session))`). */
  async writeConfig(session: string, config: DpmConfig): Promise<void> {
    const f = this.ports.sessions.info(session)
    if (!f) throw new Error('No such session.')
    const copy: DpmConfig = { ...config, requires: { ...config.requires } }
    await writeConfig(this.dir(f.ws, f.task), session, copy)
    this.scope(f.ws, f.task).configs.set(session, copy)
    this.configScope.set(session, { ws: f.ws, task: f.task })
  }

  /**
   * §3 config lifetime: a session's config file outlives the session while an
   * open delivery has a source from it. Drops it when the session is gone and
   * no open delivery of its scope has a source from it; true when dropped
   * (call inside `serial(configKey(session))`).
   */
  async dropConfigIfUnused(session: string): Promise<boolean> {
    if (this.ports.sessions.info(session)) return false
    const home = this.configScope.get(session)
    if (!home) return false
    const scope = this.scope(home.ws, home.task)
    if (!scope.configs.has(session)) return false
    if (this.usedByOpen(home.ws, home.task, session)) return false
    await removeConfig(this.dir(home.ws, home.task), session)
    scope.configs.delete(session)
    this.configScope.delete(session)
    return true
  }

  /** The configs of gone sessions that no open delivery of the scope needs any more (after a delivery ends). */
  goneConfigs(ws: string, task: string): string[] {
    return [...this.scope(ws, task).configs.keys()].filter((id) => !this.ports.sessions.info(id) && !this.usedByOpen(ws, task, id))
  }

  private usedByOpen(ws: string, task: string, session: string): boolean {
    return this.units(ws, task).some((u) => this.open(u)?.state.sources.some((s) => s.session === session) === true)
  }

  // --- the workspace queue (§6) ------------------------------------------------------------------

  queue(ws: string): DpmQueueFile {
    let q = this.queues.get(ws)
    if (!q) {
      q = readQueue(this.ports.store.wsDir(ws), this.warn)
      this.queues.set(ws, q)
    }
    return q
  }

  /** Durable, then in memory (call inside `serial(queueKey(ws))`). */
  async writeQueue(ws: string, next: DpmQueueFile): Promise<void> {
    const copy = emptyQueue()
    for (const [repo, q] of Object.entries(next)) copy[repo] = { order: [...q.order], paused: q.paused }
    await writeQueue(this.ports.store.wsDir(ws), copy)
    this.queues.set(ws, copy)
  }

  // --- changes ---------------------------------------------------------------------------------

  onChange(fn: (e: UnitKey) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  emit(u: UnitKey): void {
    for (const fn of this.listeners) {
      try {
        fn({ ws: u.ws, task: u.task, repo: u.repo })
      } catch (e) {
        this.warn(`dpm: onChange listener: ${String(e)}`)
      }
    }
  }
}
