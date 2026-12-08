// The journals in memory, over disk.ts: per executor its config and its runs.
// Loaded lazily per executor (or all at once by `Rpm.load`); every write goes
// through `serial(executor, …)` so `seq` is assigned in order and a check
// against the state sees every earlier write.
//
// RPM keeps no paths: the directory is `store.dir(ws, task)/<executor>` with
// ws/task taken from `SessionsPort.info` at every use (a renamed scope moves it).
import path from 'node:path'
import { DEFAULT_CONFIG, fold, type Entry, type EntryChoice, type NewEntry, type PrRef, type RpmConfig, type RunBase, type RunState } from '../core'
import {
  appendEntry,
  listRuns,
  readConfig,
  readDpmSeen,
  readEntry,
  readJournal,
  readOverrides,
  runFile,
  writeConfig,
  writeConfigSync,
  writeDpmSeen,
  writeEntry,
  writeEntrySync,
  writeOverrides,
  type BaseOverrides
} from './disk'
import type { Clock } from './api'
import type { RpmPorts } from './ports'

export interface RunRec {
  n: number
  entries: Entry[]
}

export interface ExecRec {
  id: string
  config: Partial<RpmConfig> | undefined
  /** The draft's entry choice (`entry.json`); undefined = 'fix'. */
  entry: EntryChoice | undefined
  runs: RunRec[]
  /** DPM's bases for the runs its messages open, by message key (`setBaseOverride`). */
  overrides: BaseOverrides
  /** The last settled DPM turn the engine handled. */
  dpmSeen: string | undefined
}

/** How many base overrides an executor keeps: one per open fix of DPM's, and
 *  an override whose turn never settled must not pile up. */
const OVERRIDES_MAX = 50

/** What `startRun` writes into the `start` entry besides executor and run. */
export interface StartFields {
  /** The opening turn (turn entry); absent for a review entry. */
  turnId?: string
  origin: 'turn' | 'manual'
  goal?: string
  /** Review entry with a PR (phase 2): the PR's identity; its description is in `goal`. */
  pr?: PrRef
  entry?: string
  /** `from` is absent only for DPM's base override (requirements-delivery.md §5.4). */
  base: RunBase[]
  config: RpmConfig
}

export class Journals {
  private execs = new Map<string, ExecRec>()
  private chains = new Map<string, Promise<unknown>>()
  private listeners = new Set<(e: { executor: string; run: number }) => void>()
  /** The last directory seen per executor: a deleted session has no facts any more (task 9: its directory is removed). */
  private dirs = new Map<string, string>()

  constructor(
    private ports: RpmPorts,
    private clock: Clock,
    private warn: (msg: string) => void
  ) {}

  /** `<store>/<executor>` now; for a session that is gone, the last one seen; else undefined. */
  dirOf(executor: string): string | undefined {
    const f = this.ports.sessions.info(executor)
    if (!f) return this.dirs.get(executor)
    const dir = path.join(this.ports.store.dir(f.ws, f.task), executor)
    this.dirs.set(executor, dir)
    return dir
  }

  /** The executor's record, read from disk on first use. An unknown session gives an empty record (not cached). */
  get(executor: string): ExecRec {
    const cached = this.execs.get(executor)
    if (cached) return cached
    const dir = this.dirOf(executor)
    if (!dir) return { id: executor, config: undefined, entry: undefined, runs: [], overrides: {}, dpmSeen: undefined }
    const rec = this.read(executor, dir)
    this.execs.set(executor, rec)
    return rec
  }

  loaded(): ExecRec[] {
    return [...this.execs.values()]
  }

  forget(executor: string): void {
    this.execs.delete(executor)
    this.dirs.delete(executor)
  }

  private read(executor: string, dir: string): ExecRec {
    const runs: RunRec[] = []
    for (const n of listRuns(dir)) {
      try {
        const { entries, brokenAt } = readJournal(runFile(dir, n), this.warn)
        if (entries[0]?.kind !== 'start') {
          this.warn(`rpm: ${runFile(dir, n)}: no start entry, skipped`)
          continue
        }
        if (brokenAt !== undefined && !fold(entries).ended) {
          // §8.1: a broken line in the middle — the run is shown up to it and is over.
          // TODO(rpm): the end is in memory only; it is not written to the journal.
          const last = entries[entries.length - 1]
          entries.push({
            seq: (last?.seq ?? 0) + 1,
            at: new Date(this.clock.now()).toISOString(),
            by: 'rpm',
            comment: `the journal is broken at line ${brokenAt}`,
            kind: 'end',
            why: 'stopped'
          })
        }
        runs.push({ n, entries })
      } catch (e) {
        this.warn(`rpm: ${runFile(dir, n)}: ${String(e)}`)
      }
    }
    return {
      id: executor,
      config: readConfig(dir, this.warn),
      entry: readEntry(dir, this.warn),
      runs,
      overrides: readOverrides(dir, this.warn),
      dpmSeen: readDpmSeen(dir)
    }
  }

  config(executor: string): RpmConfig {
    const c = this.get(executor).config
    return { ...DEFAULT_CONFIG, ...c, reviewer: { ...DEFAULT_CONFIG.reviewer, ...c?.reviewer } }
  }

  async writeConfig(executor: string, config: RpmConfig): Promise<void> {
    const dir = this.dirOf(executor)
    if (!dir) throw new Error('no such session')
    await writeConfig(dir, config)
    this.get(executor).config = config
  }

  /** A copied draft's config and entry (`session.copied`), written and in memory before this returns: the copy
   *  can be started as soon as it exists, and its start asks `entryOf`. Only for a session with no run and no
   *  write of its own yet (a fresh copy), which is why it need not queue behind `serial`. */
  copyInto(executor: string, config: RpmConfig, entry: EntryChoice | undefined): void {
    const dir = this.dirOf(executor)
    if (!dir) throw new Error('no such session')
    writeConfigSync(dir, config)
    if (entry) writeEntrySync(dir, entry)
    const rec = this.get(executor)
    rec.config = config
    if (entry) rec.entry = entry
  }

  /** The base DPM set for the run its message `key` opens. */
  override(executor: string, key: string): { repo: string; commit: string }[] | undefined {
    return this.get(executor).overrides[key]
  }

  /** Set (or with `undefined` drop) the base override of message `key` (call inside `serial`): durable, then in memory. */
  async setOverride(executor: string, key: string, base: { repo: string; commit: string }[] | undefined): Promise<void> {
    const rec = this.get(executor)
    if (base === undefined && !(key in rec.overrides)) return
    const dir = this.dirOf(executor)
    if (!dir) throw new Error('no such session')
    const { [key]: _old, ...rest } = rec.overrides
    const keys = Object.keys(rest)
    const kept = base === undefined ? rest : Object.fromEntries(keys.slice(Math.max(0, keys.length - OVERRIDES_MAX + 1)).map((k) => [k, rest[k]!]))
    const next: BaseOverrides = base === undefined ? kept : { ...kept, [key]: base.map((b) => ({ ...b })) }
    await writeOverrides(dir, next)
    rec.overrides = next
  }

  dpmSeen(executor: string): string | undefined {
    return this.get(executor).dpmSeen
  }

  /** Mark a settled DPM turn handled (call inside `serial`): durable, then in memory. */
  async setDpmSeen(executor: string, turnId: string): Promise<void> {
    const rec = this.get(executor)
    if (rec.dpmSeen === turnId) return
    const dir = this.dirOf(executor)
    if (!dir) throw new Error('no such session')
    await writeDpmSeen(dir, turnId)
    rec.dpmSeen = turnId
  }

  /** The draft's entry choice; undefined = 'fix' (no file). */
  entry(executor: string): EntryChoice | undefined {
    return this.get(executor).entry
  }

  async writeEntry(executor: string, entry: EntryChoice): Promise<void> {
    const dir = this.dirOf(executor)
    if (!dir) throw new Error('no such session')
    await writeEntry(dir, entry)
    this.get(executor).entry = entry
  }

  /** The executor's runs that have their `start` written. */
  runs(executor: string): RunRec[] {
    return this.get(executor).runs.filter((r) => r.entries.length > 0)
  }

  last(executor: string): RunRec | undefined {
    const runs = this.runs(executor)
    return runs[runs.length - 1]
  }

  /** The live run (the last one, not ended) and its fold. */
  live(executor: string): { rec: RunRec; state: RunState } | undefined {
    const rec = this.last(executor)
    if (!rec) return undefined
    const state = fold(rec.entries)
    return state.ended ? undefined : { rec, state }
  }

  /** Run `fn` after every earlier write of this executor. */
  serial<T>(executor: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(executor) ?? Promise.resolve()
    const p = prev.then(fn, fn)
    this.chains.set(executor, p.catch(() => undefined))
    return p
  }

  /** Append an entry to run `rec` (call inside `serial`): stamps seq/at, writes, then updates memory. */
  async append(executor: string, rec: RunRec, e: NewEntry): Promise<Entry> {
    const dir = this.dirOf(executor)
    if (!dir) throw new Error('no such session')
    const last = rec.entries[rec.entries.length - 1]
    const entry = { ...e, seq: (last?.seq ?? 0) + 1, at: new Date(this.clock.now()).toISOString() }
    await appendEntry(runFile(dir, rec.n), entry)
    rec.entries.push(entry)
    this.emit(executor, rec.n)
    return entry
  }

  /** Open run n+1 with its `start` entry (call inside `serial`). For the engine (task 9). */
  async startRun(executor: string, start: StartFields): Promise<RunRec> {
    const exec = this.get(executor)
    const n = (exec.runs[exec.runs.length - 1]?.n ?? 0) + 1
    const rec: RunRec = { n, entries: [] }
    exec.runs.push(rec)
    try {
      await this.append(executor, rec, { by: 'rpm', kind: 'start', executor, run: n, ...start })
    } catch (e) {
      exec.runs.pop()
      throw e
    }
    return rec
  }

  onChange(fn: (e: { executor: string; run: number }) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  emit(executor: string, run: number): void {
    for (const fn of this.listeners) {
      try {
        fn({ executor, run })
      } catch (e) {
        this.warn(`rpm: onChange listener: ${String(e)}`)
      }
    }
  }
}
