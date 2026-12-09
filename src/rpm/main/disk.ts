// RPM on disk (t3v2 §8.1):
//
//   <store.dir(ws, task)>/<executorId>/
//     config.json      RpmConfig — durable write (temp file, fsync, rename, fsync dir)
//     entry.json       EntryChoice — a draft's entry choice (requirements-rpm-review-entry §6.4); same write
//     runs/<n>.jsonl   run n's journal: one Entry per line; append + fsync per entry
//     base-overrides.json  { [messageKey]: { repo, commit }[] } — DPM's base for the run its
//                      message opens (requirements-delivery.md §5.4); durable write like config.json
//     dpm-turn.json    { turnId } — the last settled DPM turn the engine handled: recovery replays a
//                      later one it missed (a restart before its run's `start`)
//
// A torn last line (a crash mid-append) is dropped and cut off the file, so the
// next append starts on a clean line. A broken line in the middle stops the
// read there: the caller shows the run up to it and treats it as ended.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Entry, EntryChoice, RpmConfig } from '../core'

export const configFile = (dir: string): string => path.join(dir, 'config.json')
export const overridesFile = (dir: string): string => path.join(dir, 'base-overrides.json')
export const dpmSeenFile = (dir: string): string => path.join(dir, 'dpm-turn.json')
export const entryFile = (dir: string): string => path.join(dir, 'entry.json')

/** One base override per message key, oldest first. */
export type BaseOverrides = Record<string, { repo: string; commit: string }[]>
export const runsDir = (dir: string): string => path.join(dir, 'runs')
export const runFile = (dir: string, n: number): string => path.join(runsDir(dir), `${n}.jsonl`)

/** Run numbers present in `<dir>/runs`, ascending. */
export function listRuns(dir: string): number[] {
  let names: string[]
  try {
    names = fs.readdirSync(runsDir(dir))
  } catch {
    return []
  }
  return names
    .map((n) => /^(\d+)\.jsonl$/.exec(n)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number)
    .sort((a, b) => a - b)
}

export interface ReadJournal {
  entries: Entry[]
  /** 1-based line number of a broken line in the middle; the entries stop before it. */
  brokenAt?: number
}

/** Read a journal. Drops (and truncates away) a torn last line. */
export function readJournal(file: string, warn: (msg: string) => void): ReadJournal {
  const buf = fs.readFileSync(file)
  const text = buf.toString('utf8')
  const lines = text.split('\n')
  // The text after the last '\n' is either '' (a clean file) or a torn write.
  const tail = lines.pop() ?? ''
  const entries: Entry[] = []
  let goodBytes = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const parsed = parseLine(line)
    if (!parsed) {
      if (i === lines.length - 1 && tail === '') {
        // A broken last full line is torn too.
        warn(`rpm: ${file}: dropped a torn last line`)
        truncate(file, goodBytes)
        return { entries }
      }
      warn(`rpm: ${file}: broken line ${i + 1}; the run is shown up to it and treated as ended`)
      return { entries, brokenAt: i + 1 }
    }
    entries.push(parsed)
    goodBytes += Buffer.byteLength(line, 'utf8') + 1
  }
  if (tail !== '') {
    const parsed = parseLine(tail)
    if (parsed) {
      // A complete entry whose newline did not make it: keep it, finish the line.
      entries.push(parsed)
      fs.appendFileSync(file, '\n')
    } else {
      warn(`rpm: ${file}: dropped a torn last line`)
      truncate(file, goodBytes)
    }
  }
  return { entries }
}

function parseLine(line: string): Entry | undefined {
  if (line.trim() === '') return undefined
  try {
    const v = JSON.parse(line) as Entry
    return v && typeof v === 'object' && typeof v.kind === 'string' && typeof v.seq === 'number' ? v : undefined
  } catch {
    return undefined
  }
}

function truncate(file: string, bytes: number): void {
  fs.truncateSync(file, bytes)
}

/** Append one entry as a line and fsync it. Creates the file (and its directory) on first use. */
export async function appendEntry(file: string, entry: Entry): Promise<void> {
  const dir = path.dirname(file)
  const fresh = !fs.existsSync(file)
  await fs.promises.mkdir(dir, { recursive: true })
  const fh = await fs.promises.open(file, 'a')
  try {
    await fh.appendFile(JSON.stringify(entry) + '\n')
    await fh.sync()
  } finally {
    await fh.close()
  }
  if (fresh) await syncDir(dir)
}

export function readConfig(dir: string, warn: (msg: string) => void): Partial<RpmConfig> | undefined {
  const file = configFile(dir)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  try {
    const v = JSON.parse(text) as unknown
    return v && typeof v === 'object' ? (v) : undefined
  } catch {
    warn(`rpm: ${file}: unreadable config, using the defaults`)
    return undefined
  }
}

/** The base overrides; a missing or unreadable file is none. */
export function readOverrides(dir: string, warn: (msg: string) => void): BaseOverrides {
  const file = overridesFile(dir)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return {}
  }
  try {
    const v = JSON.parse(text) as unknown
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object')
    const out: BaseOverrides = {}
    for (const [k, base] of Object.entries(v as Record<string, unknown>)) {
      if (Array.isArray(base) && base.every((b) => b && typeof (b as { repo?: unknown }).repo === 'string' && typeof (b as { commit?: unknown }).commit === 'string')) {
        out[k] = (base as { repo: string; commit: string }[]).map((b) => ({ repo: b.repo, commit: b.commit }))
      }
    }
    return out
  } catch {
    warn(`rpm: ${file}: unreadable base overrides, ignored`)
    return {}
  }
}

/** The last DPM turn the engine handled (`{ turnId }`), if any. */
export function readDpmSeen(dir: string): string | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(dpmSeenFile(dir), 'utf8')) as { turnId?: unknown }
    return typeof v?.turnId === 'string' ? v.turnId : undefined
  } catch {
    return undefined
  }
}

/** The draft's entry choice; undefined when absent or unreadable (= 'fix', today's entry). */
export function readEntry(dir: string, warn: (msg: string) => void): EntryChoice | undefined {
  const file = entryFile(dir)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  try {
    const v = JSON.parse(text) as Partial<EntryChoice> | null
    if (!v || typeof v !== 'object' || typeof v.id !== 'string' || (v.start !== 'fix' && v.start !== 'review')) throw new Error('not an entry choice')
    return {
      id: v.id,
      start: v.start,
      ...(typeof v.pr === 'string' && v.pr && { pr: v.pr }),
      ...(typeof v.consumed === 'string' && { consumed: v.consumed })
    }
  } catch {
    warn(`rpm: ${file}: unreadable entry choice, read as "fix"`)
    return undefined
  }
}

export async function writeDpmSeen(dir: string, turnId: string): Promise<void> {
  await writeJsonDurable(dir, dpmSeenFile(dir), { turnId })
}

/** Durable write of the base overrides (as `writeConfig`). */
export async function writeOverrides(dir: string, overrides: BaseOverrides): Promise<void> {
  await writeJsonDurable(dir, overridesFile(dir), overrides)
}

/** Durable write: a complete temp file, fsync'd, renamed over the target, then the directory fsync'd. */
export async function writeConfig(dir: string, config: RpmConfig): Promise<void> {
  await writeJsonDurable(dir, configFile(dir), config)
}

export function writeEntry(dir: string, entry: EntryChoice): Promise<void> {
  return writeJsonDurable(dir, entryFile(dir), entry)
}

/** `writeConfig` / `writeEntry` done before they return: a copied draft's settings (`session.copied`) must be on
 *  disk before the copy can start, and the event gives no later point to wait at. Small files. */
export function writeConfigSync(dir: string, config: RpmConfig): void {
  writeJsonDurableSync(dir, configFile(dir), config)
}

export function writeEntrySync(dir: string, entry: EntryChoice): void {
  writeJsonDurableSync(dir, entryFile(dir), entry)
}

function writeJsonDurableSync(dir: string, file: string, value: unknown): void {
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`)
  try {
    const fd = fs.openSync(tmp, 'wx', 0o644)
    try {
      fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, file)
    if (process.platform !== 'win32') {
      const d = fs.openSync(dir, 'r')
      try {
        fs.fsyncSync(d)
      } finally {
        fs.closeSync(d)
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

async function writeJsonDurable(dir: string, file: string, value: unknown): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`)
  const fh = await fs.promises.open(tmp, 'wx', 0o644)
  try {
    try {
      await fh.writeFile(JSON.stringify(value, null, 2) + '\n')
      await fh.sync()
    } finally {
      await fh.close()
    }
    await fs.promises.rename(tmp, file)
    await syncDir(dir)
  } finally {
    await fs.promises.rm(tmp, { force: true })
  }
}

async function syncDir(dir: string): Promise<void> {
  if (process.platform === 'win32') return
  const fh = await fs.promises.open(dir, 'r')
  try {
    await fh.sync()
  } finally {
    await fh.close()
  }
}
