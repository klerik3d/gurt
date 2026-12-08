// DPM on disk (docs/requirements-delivery.md §12 Disk):
//
//   <store.dir(ws, task)>/                 the scope's `dpm/` (renamed and archived with the scope)
//     sessions/<sessionId>.json            DpmConfig — durable write (temp file, fsync, rename, fsync dir)
//     catchup/<sessionId>.json             Missed — a change that came while Deliver was off, until Run takes it
//     units/<repo>/<n>.jsonl               delivery n's journal: one Entry per line; append + fsync per entry
//   <store.wsDir(ws)>/dpm-queue.json       DpmQueueFile — durable write
//
// The journal's torn-line rules are RPM's (rpm/main/disk.ts): a torn last line
// (a crash mid-append) is dropped and cut off the file, so the next append
// starts on a clean line; a complete last entry whose newline did not make it
// is kept and its line finished. A broken line in the middle stops the read
// there: the caller shows the delivery up to it and treats it as ended.
//
// DPM imports nothing of rpm/main (scripts/lib/pm-boundaries.mjs), so the few
// helpers are its own.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DpmConfig, DpmQueueFile, Entry, Source } from '../core'

/** A name used as one path segment: a session id, a repo. Anything else is refused before it reaches a path. */
export function checkSegment(kind: string, name: string): string {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[/\\\0]/.test(name)) {
    throw new Error(`dpm: not a valid ${kind} name: ${JSON.stringify(name)}`)
  }
  return name
}

/** A scope name: one segment once its `/` is encoded (the store's `scopeDirName`), so `/` is allowed. */
export function checkTask(task: string): string {
  if (typeof task !== 'string' || !task.trim() || task === '.' || task === '..' || /[\\\0]/.test(task)) {
    throw new Error(`dpm: not a valid scope name: ${JSON.stringify(task)}`)
  }
  return task
}

export const sessionsDir = (dir: string): string => path.join(dir, 'sessions')
export const configFile = (dir: string, session: string): string => path.join(sessionsDir(dir), `${checkSegment('session', session)}.json`)
export const unitsDir = (dir: string): string => path.join(dir, 'units')
export const unitDir = (dir: string, repo: string): string => path.join(unitsDir(dir), checkSegment('repo', repo))
export const deliveryFile = (dir: string, repo: string, n: number): string => path.join(unitDir(dir, repo), `${n}.jsonl`)
/** The sources of a delivery waiting to open (T9): no `start` entry yet, so they cannot be journaled. */
export const waitingFile = (dir: string, repo: string): string => path.join(unitDir(dir, repo), 'waiting.json')
/** A change of a session that came while it did not deliver (catch-up): it waits for Run, never for recovery. */
export const catchupFile = (dir: string, session: string): string => path.join(dir, 'catchup', `${checkSegment('session', session)}.json`)
export const QUEUE_FILE = 'dpm-queue.json'
export const queueFile = (wsDir: string): string => path.join(wsDir, QUEUE_FILE)

const readdir = (dir: string): fs.Dirent[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

/** Repos with a unit directory, by name. */
export function listUnits(dir: string): string[] {
  return readdir(unitsDir(dir))
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
}

/** Delivery numbers present for a repo, ascending. */
export function listDeliveries(dir: string, repo: string): number[] {
  return readdir(unitDir(dir, repo))
    .map((d) => (d.isFile() ? /^([1-9]\d*)\.jsonl$/.exec(d.name)?.[1] : undefined))
    .filter((n): n is string => n !== undefined)
    .map(Number)
    .sort((a, b) => a - b)
}

/** Session ids with a config file. */
export function listConfigs(dir: string): string[] {
  return readdir(sessionsDir(dir))
    .map((d) => (d.isFile() ? /^(.+)\.json$/.exec(d.name)?.[1] : undefined))
    .filter((id): id is string => id !== undefined && !id.startsWith('.'))
    .sort()
}

// --- the journal ----------------------------------------------------------------------

export interface ReadJournal {
  entries: Entry[]
  /** 1-based line number of a broken line in the middle; the entries stop before it. */
  brokenAt?: number
}

/** Read a journal. Drops (and truncates away) a torn last line. */
export function readJournal(file: string, warn: (msg: string) => void): ReadJournal {
  const text = fs.readFileSync(file).toString('utf8')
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
        warn(`dpm: ${file}: dropped a torn last line`)
        fs.truncateSync(file, goodBytes)
        return { entries }
      }
      warn(`dpm: ${file}: broken line ${i + 1}; the delivery is shown up to it and treated as ended`)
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
      warn(`dpm: ${file}: dropped a torn last line`)
      fs.truncateSync(file, goodBytes)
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

/** Append one entry as a line and fsync it. Creates the file (and its directories) on first use. */
export async function appendEntry(file: string, entry: Entry): Promise<void> {
  const dir = path.dirname(file)
  const fresh = !fs.existsSync(file)
  if (fresh) await mkdirSynced(dir)
  const fh = await fs.promises.open(file, 'a')
  try {
    await fh.appendFile(JSON.stringify(entry) + '\n')
    await fh.sync()
  } finally {
    await fh.close()
  }
  if (fresh) await syncDir(dir)
}

// --- session configs -------------------------------------------------------------------

const BOOL_KEYS = ['deliver', 'draft', 'autoMerge'] as const

/** The known fields of a stored config, each only when its value is valid (the rest falls back to the defaults). */
export function sanitizeConfig(v: unknown): Partial<DpmConfig> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
  const o = v as { deliver?: unknown; draft?: unknown; autoMerge?: unknown; requires?: unknown; fixAttempts?: unknown }
  const out: Partial<DpmConfig> = {}
  for (const k of BOOL_KEYS) {
    const b = o[k]
    if (typeof b === 'boolean') out[k] = b
  }
  const r = o.requires as { review?: unknown; approve?: unknown } | null | undefined
  if (r && typeof r === 'object' && typeof r.review === 'boolean' && typeof r.approve === 'boolean') {
    out.requires = { review: r.review, approve: r.approve }
  }
  const n = o.fixAttempts
  if (typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 5) out.fixAttempts = n
  return out
}

/** A session's stored config; a missing file is undefined, an unreadable one warns and counts as missing. */
export function readConfig(dir: string, session: string, warn: (msg: string) => void): Partial<DpmConfig> | undefined {
  const file = configFile(dir, session)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  try {
    return sanitizeConfig(JSON.parse(text))
  } catch {
    warn(`dpm: ${file}: unreadable config, using the defaults`)
    return undefined
  }
}

export async function writeConfig(dir: string, session: string, config: DpmConfig): Promise<void> {
  await writeJsonDurable(configFile(dir, session), config)
}

export async function removeConfig(dir: string, session: string): Promise<void> {
  const file = configFile(dir, session)
  await fs.promises.rm(file, { force: true })
  await syncDir(path.dirname(file)).catch(() => undefined)
}

// --- changes missed while Deliver was off (catch-up) -----------------------------------------

/** The source id of the change, and the repos that have not taken it yet. */
export interface Missed {
  id: string
  repos: string[]
}

/** Sessions with a catch-up file, by id. */
export function listMissed(dir: string): string[] {
  return readdir(path.join(dir, 'catchup'))
    .map((d) => (d.isFile() ? /^(.+)\.json$/.exec(d.name)?.[1] : undefined))
    .filter((id): id is string => id !== undefined && !id.startsWith('.'))
    .sort()
}

export function readMissed(dir: string, session: string, warn: (msg: string) => void): Missed | undefined {
  const file = catchupFile(dir, session)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  try {
    const v = JSON.parse(text) as { id?: unknown; repos?: unknown }
    if (typeof v.id !== 'string' || !Array.isArray(v.repos)) throw new Error('not a catch-up record')
    const repos = v.repos.filter((r): r is string => typeof r === 'string')
    return repos.length ? { id: v.id, repos } : undefined
  } catch {
    warn(`dpm: ${file}: unreadable, the missed change is forgotten`)
    return undefined
  }
}

/** Durable; undefined (or no repos) removes the file. */
export async function writeMissed(dir: string, session: string, m: Missed | undefined): Promise<void> {
  const file = catchupFile(dir, session)
  if (m?.repos.length) return writeJsonDurable(file, m)
  if (!fs.existsSync(file)) return
  await fs.promises.rm(file, { force: true })
  await syncDir(path.dirname(file)).catch(() => undefined)
}

// --- sources waiting for a delivery to open (T9) ---------------------------------------------

const str = (v: unknown): v is string => typeof v === 'string'

/** A source as read from disk: every field still unknown. */
type RawSource = { [K in keyof Source]?: unknown }
type RawText = { subject?: unknown; title?: unknown; body?: unknown }
type RawReview = { reviews?: unknown; closed?: unknown; rejected?: unknown; deferred?: unknown }

/** One source from disk, or undefined when it is not a whole one (each field checked, like a config). */
function sanitizeSource(v: unknown): Source | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const o = v as RawSource
  const { id, session, kind, base, baseTree, head, tree, at } = o
  if (!str(id) || !str(session) || !str(base) || !str(baseTree) || !str(head) || !str(tree) || !str(at)) return undefined
  if (kind !== 'turn' && kind !== 'mark') return undefined
  const s: Source = { id, session, kind, base, baseTree, head, tree, at }
  const c = o.commit as RawText | null | undefined
  if (c && typeof c === 'object' && str(c.subject)) s.commit = { subject: c.subject, ...(str(c.body) && { body: c.body }) }
  const pr = o.pr as RawText | null | undefined
  if (pr && typeof pr === 'object' && str(pr.title)) s.pr = { title: pr.title, ...(str(pr.body) && { body: pr.body }) }
  const r = o.review as RawReview | null | undefined
  const int = (x: unknown): x is number => Number.isInteger(x)
  if (r && typeof r === 'object' && int(r.reviews) && int(r.closed) && int(r.rejected) && int(r.deferred)) {
    s.review = { reviews: r.reviews, closed: r.closed, rejected: r.rejected, deferred: r.deferred }
  }
  return s
}

/** The waiting sources of a unit, in order; [] when there are none (or the file is unreadable: reported). */
export function readWaiting(dir: string, repo: string, warn: (msg: string) => void): Source[] {
  const file = waitingFile(dir, repo)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  try {
    const v = JSON.parse(text) as unknown
    const all = Array.isArray(v) ? v : []
    const out = all.map(sanitizeSource).filter((x): x is Source => x !== undefined)
    if (out.length !== all.length || !Array.isArray(v)) warn(`dpm: ${file}: dropped sources that are not whole`)
    return out
  } catch {
    warn(`dpm: ${file}: unreadable, no sources kept`)
    return []
  }
}

/** Durable; an empty list removes the file. */
export async function writeWaiting(dir: string, repo: string, sources: readonly Source[]): Promise<void> {
  const file = waitingFile(dir, repo)
  if (sources.length) return writeJsonDurable(file, sources)
  if (!fs.existsSync(file)) return
  await fs.promises.rm(file, { force: true })
  await syncDir(path.dirname(file)).catch(() => undefined)
}

// --- the workspace queue -------------------------------------------------------------------

/** `<task>#<n>`, split at the last `#` (a task name may contain `#`). */
export function parseQueueItem(item: string): { task: string; n: number } | undefined {
  if (typeof item !== 'string') return undefined
  const i = item.lastIndexOf('#')
  if (i <= 0) return undefined
  const n = item.slice(i + 1)
  return /^[1-9]\d*$/.test(n) ? { task: item.slice(0, i), n: Number(n) } : undefined
}

export const queueItem = (task: string, n: number): string => `${task}#${n}`

/** An empty queue map with no prototype: a repo may be named `__proto__` or `constructor`, and must stay an own key. */
export const emptyQueue = (): DpmQueueFile => Object.create(null) as DpmQueueFile

/** A repo's queue, own keys only (never something inherited, like `constructor`). */
export function repoQueue(q: DpmQueueFile, repo: string): DpmQueueFile[string] | undefined {
  return Object.prototype.hasOwnProperty.call(q, repo) ? q[repo] : undefined
}

/** A copy of `q` with `repo`'s queue set, as own keys of a map with no prototype. */
export function withRepoQueue(q: DpmQueueFile, repo: string, value: DpmQueueFile[string]): DpmQueueFile {
  const out = emptyQueue()
  for (const [k, v] of Object.entries(q)) out[k] = v
  out[repo] = value
  return out
}

/** The known shape only: a repo with a broken value is dropped, bad or repeated items are left out. */
export function sanitizeQueue(v: unknown): DpmQueueFile {
  const out = emptyQueue()
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out
  for (const [repo, q] of Object.entries(v as Record<string, unknown>)) {
    if (!q || typeof q !== 'object' || Array.isArray(q)) continue
    const { order, paused } = q as { order?: unknown; paused?: unknown }
    if (!Array.isArray(order)) continue
    const items = order.filter((x): x is string => typeof x === 'string' && parseQueueItem(x) !== undefined)
    out[repo] = { order: [...new Set(items)], paused: paused === true }
  }
  return out
}

/** The workspace's queues; a missing file is empty, an unreadable one warns and counts as empty. */
export function readQueue(wsDir: string, warn: (msg: string) => void): DpmQueueFile {
  const file = queueFile(wsDir)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return emptyQueue()
  }
  try {
    return sanitizeQueue(JSON.parse(text))
  } catch {
    warn(`dpm: ${file}: unreadable queue, read as empty`)
    return emptyQueue()
  }
}

export async function writeQueue(wsDir: string, queue: DpmQueueFile): Promise<void> {
  await writeJsonDurable(queueFile(wsDir), queue)
}

// --- durable writes -------------------------------------------------------------------------

/** A complete temp file, fsync'd, renamed over the target, then the directory fsync'd. */
async function writeJsonDurable(file: string, value: unknown): Promise<void> {
  const dir = path.dirname(file)
  await mkdirSynced(dir)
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

/** `mkdir -p`, and each directory it created fsync'd into its parent, so a new file's path survives a power loss. */
async function mkdirSynced(dir: string): Promise<void> {
  const first = await fs.promises.mkdir(dir, { recursive: true })
  if (first === undefined) return
  for (let d = dir; ; d = path.dirname(d)) {
    await syncDir(path.dirname(d))
    if (d === first || path.dirname(d) === d) break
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
