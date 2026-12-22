// Proactive agents (docs/design-proactive-agents.md): shapes and pure rules
// shared by main (the manager, the `gurt` tools) and the renderer (the mode).
import type { SessionInfo } from './types'
import { EVENT_LIMITS, sanitizeTopicIds } from './agentEvents'
import { clockText } from './watchers'

/** A short coloured word a scope carries in the sidebar. Proactive agents put
 *  theirs on every scope they raise. */
export interface ScopeLabel {
  text: string
  /** `#rrggbb` — a {@link LABEL_PALETTE} entry or the user's own. */
  color: string
}

/** Offered colours, in the app's own tones (styles.css `:root`, plus three
 *  neighbours so eight labels stay apart). Any `#rrggbb` is also accepted. */
export const LABEL_PALETTE: readonly { name: string; color: string }[] = [
  { name: 'blue', color: '#4da3ff' },
  { name: 'teal', color: '#4ec9b0' },
  { name: 'green', color: '#6cc47f' },
  { name: 'yellow', color: '#e0a020' },
  { name: 'orange', color: '#e08a4a' },
  { name: 'red', color: '#e5544b' },
  { name: 'pink', color: '#e07aa8' },
  { name: 'purple', color: '#a78bfa' }
]

export const LABEL_MAX_LENGTH = 12
export const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i

/** A valid label from untrusted input, or undefined for none (empty text). */
export function sanitizeLabel(raw: unknown): ScopeLabel | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const text = typeof r['text'] === 'string' ? r['text'].replace(/\s+/g, ' ').trim().slice(0, LABEL_MAX_LENGTH).trim() : ''
  if (!text) return undefined
  const color = typeof r['color'] === 'string' && HEX_COLOR_RE.test(r['color']) ? r['color'].toLowerCase() : LABEL_PALETTE[0]!.color
  return { text, color }
}

/**
 * A proactive agent's settings — `task.json`'s `proactive` member of the scope
 * that holds its template and its runs. The rest of its configuration (agent,
 * env, repos, MCP, skills, network, instructions) is the template session's own
 * draft config, edited where every draft is edited.
 */
export interface ProactiveConfig {
  /** Runs start on schedule only while enabled; "Run now" works either way. */
  enabled: boolean
  /** One run every this many minutes, counted from the last run's start. */
  everyMinutes: number
  /** Five-field cron in the local timezone; absent for legacy intervals. */
  cron?: string
  /** Scopes of this agent still waiting for the user — every session still an
   *  untouched draft. At the limit a due run is skipped, and a run in progress
   *  may raise no more (§5). */
  maxPendingScopes: number
  /** A run still going after this long is cancelled. */
  maxRunMinutes: number
  /** Finished run sessions kept for inspection; older ones are deleted (their
   *  summary stays in the run history). */
  keepRuns: number
  /** Id of the template session — the draft each run is copied from. */
  templateId?: string
  /** Put on every scope this agent raises (`origin.label`). */
  label?: ScopeLabel
  /** EXPERIMENTAL exception to "drafts are approval": the sessions of a scope
   *  the agent raises are enqueued at once instead of waiting for the user. */
  autoRun: boolean
  /** Event topics this agent may publish to with `emit_event`
   *  (docs/requirements-agent-events.md §6): registry ids, ≤ 20, checked
   *  against the registry when saved. Such an agent is an event producer: it is
   *  not skipped at `maxPendingScopes`, and its quiet runs fold (§7). */
  emits?: string[]
  /** A slot runs only while an active, unpaused orchestrator subscribes to one
   *  of `emits`; else it is a folded `skipped` ("nobody listens", §7). */
  onlyWhenSubscribed?: boolean
}

export const PROACTIVE_DEFAULTS: Omit<ProactiveConfig, 'templateId'> = {
  enabled: false,
  everyMinutes: 60,
  maxPendingScopes: 10,
  maxRunMinutes: 30,
  keepRuns: 5,
  autoRun: false
}

/** Bounds every numeric setting is clamped to. */
export const PROACTIVE_BOUNDS: Record<
  Exclude<keyof ProactiveConfig, 'enabled' | 'templateId' | 'cron' | 'label' | 'autoRun' | 'emits' | 'onlyWhenSubscribed'>,
  [number, number]
> = {
  // 2: an event producer (the Slack case, docs/requirements-agent-events.md §7)
  // looks often; cron rules keep their own floor.
  everyMinutes: [2, 7 * 24 * 60],
  maxPendingScopes: [1, 200],
  maxRunMinutes: [5, 240],
  keepRuns: [1, 50]
}

/** Coerce untrusted input (the renderer, a hand-edited task.json) into a valid
 *  config; anything missing or malformed keeps `fallback`'s value, and unknown
 *  keys (an older build's `maxScopesPerRun`) are dropped. */
export function sanitizeProactiveConfig(
  raw: unknown,
  fallback: ProactiveConfig = PROACTIVE_DEFAULTS
): ProactiveConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const out: ProactiveConfig = {
    enabled: typeof r['enabled'] === 'boolean' ? r['enabled'] : fallback.enabled,
    everyMinutes: fallback.everyMinutes,
    maxPendingScopes: fallback.maxPendingScopes,
    maxRunMinutes: fallback.maxRunMinutes,
    keepRuns: fallback.keepRuns,
    autoRun: typeof r['autoRun'] === 'boolean' ? r['autoRun'] : fallback.autoRun
  }
  for (const [key, [lo, hi]] of Object.entries(PROACTIVE_BOUNDS) as [
    keyof typeof PROACTIVE_BOUNDS,
    [number, number]
  ][]) {
    const v = r[key]
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = Math.min(hi, Math.max(lo, Math.round(v)))
  }
  const cron = typeof r['cron'] === 'string' ? r['cron'].trim() : fallback.cron
  if (cron && !cronError(cron)) out.cron = cron
  else if (fallback.cron) out.cron = fallback.cron
  const templateId = typeof r['templateId'] === 'string' ? r['templateId'] : fallback.templateId
  if (templateId) out.templateId = templateId
  // A label given (even an empty one) replaces the old; absent keeps it.
  const label = 'label' in r ? sanitizeLabel(r['label']) : fallback.label
  if (label) out.label = label
  const emits = 'emits' in r ? sanitizeTopicIds(r['emits'], EVENT_LIMITS.emits) : fallback.emits
  if (emits?.length) out.emits = [...emits]
  const only = typeof r['onlyWhenSubscribed'] === 'boolean' ? r['onlyWhenSubscribed'] : fallback.onlyWhenSubscribed
  if (only) out.onlyWhenSubscribed = true
  return out
}

/** One note an agent appended to a scope it (or another agent) raised. */
export interface ProactiveNote {
  at: string
  agent: string
  run: string
  text: string
}

/**
 * Where a scope came from — `task.json`'s `origin` member, written in the same
 * write that creates the scope. The refs are the identity (§5): one ref is
 * bound to at most one scope in a workspace.
 */
export interface ProactiveOrigin {
  /** Name of the proactive agent (its scope's name). */
  agent: string
  /** Session id of the run that proposed it. */
  run: string
  refs: string[]
  title: string
  summary: string
  createdAt: string
  notes?: ProactiveNote[]
  /** The agent's label when it raised the scope; kept in step with the agent's. */
  label?: ScopeLabel
}

export type ProactiveRunOutcome =
  | 'running'
  | 'skipped'
  | 'finished'
  | 'incomplete'
  | 'failed'
  | 'timeout'
  | 'cancelled'
  | 'interrupted'

/** One run in the agent's history. `id` is the run session's id — the session
 *  itself may have been collected since (`keepRuns`). A `skipped` or `failed`
 *  slot never had a session. */
export interface ProactiveRun {
  id: string
  startedAt: string
  endedAt?: string
  outcome: ProactiveRunOutcome
  /** Scopes this run created. */
  proposed: string[]
  /** Scopes this run attached refs or notes to. */
  attached: string[]
  summary?: string
  error?: string
  /** Events this run published (`emit_event`, duplicates not counted). */
  emitted?: number
  /** A fold of quiet runs (docs/requirements-agent-events.md §7): runs of an
   *  event producer that finished and emitted, raised and attached nothing.
   *  Their sessions are deleted at once. "quiet · 37 runs since 09:02". */
  quiet?: { runs: number; since: string }
  /** Why a `skipped` slot was skipped: the inbox was full, or nobody subscribes
   *  to what it emits (`onlyWhenSubscribed`). */
  skip?: 'full' | 'unheard'
}

/** `<ws>/<agent>/proactive-state.json` — what the agent remembers between runs. */
export interface ProactiveState {
  cursor?: string
  /** Start of the last run (scheduled or manual); the next one is due
   *  `everyMinutes` after it. */
  lastRunAt?: string
  runs: ProactiveRun[]
}

export const emptyProactiveState = (): ProactiveState => ({ runs: [] })

/** History kept per agent. */
export const PROACTIVE_RUNS_KEPT = 50

/** What the renderer's mode reads for one agent. */
export interface ProactiveAgentView {
  branch?: string
  branchLocked?: boolean
  branchExplicit?: boolean
  name: string
  config: ProactiveConfig
  state: ProactiveState
  /** Next scheduled run (ISO), absent while disabled. */
  nextRunAt?: string
  /** Id of the run in progress, if any. */
  activeRun?: string
  /** The template draft and the run sessions still kept. */
  sessions: SessionInfo[]
}

/** `<source>:<id>` — lowercase source, then anything without whitespace. */
const REF_RE = /^[a-z][a-z0-9_-]{0,31}:\S{1,300}$/

/** Validate and normalize refs: trimmed, deduplicated, shape-checked. */
export function normalizeRefs(refs: readonly string[]): string[] {
  const out: string[] = []
  for (const raw of refs) {
    const ref = raw.trim()
    if (!REF_RE.test(ref))
      throw new Error(
        `"${raw}" is not a ref — use <source>:<id>, e.g. "sentry:4521337", "mail:<message-id>", ` +
          '"slack:C01ABC/1699999999.000100", "gh:org/repo#123"'
      )
    if (!out.includes(ref)) out.push(ref)
  }
  return out
}

/** Longest scope name {@link scopeSlug} derives — short enough to read at a
 *  glance in the tree and in a branch list. */
export const SCOPE_SLUG_MAX = 30

/**
 * A scope name from a title: lowercase ascii words joined by `-`, cut to
 * {@link SCOPE_SLUG_MAX}. Scope names are inherited as branch names by default, so only what git accepts everywhere is kept. The cut falls between
 * words when a word ends in the second half of the limit, and mid-word only
 * when none does (one very long word).
 */
export function scopeSlug(title: string): string {
  let slug = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (slug.length > SCOPE_SLUG_MAX) {
    // Up to one past the limit, so a word that ends exactly at it is kept.
    const boundary = slug.slice(0, SCOPE_SLUG_MAX + 1).lastIndexOf('-')
    slug = slug.slice(0, boundary >= SCOPE_SLUG_MAX / 2 ? boundary : SCOPE_SLUG_MAX).replace(/-+$/, '')
  }
  return slug || 'proactive'
}

/** Numeric cron fields: wildcards, lists, ranges and steps. Sunday is 0 or 7. */
type CronFields = [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>]

function cronFields(expression: string): CronFields {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) throw new Error('Use five fields: minute hour day month weekday')
  return fields.map((field, i) => {
    const lo = [0, 0, 1, 1, 0][i]!
    const hi = [59, 23, 31, 12, 7][i]!
    const values = new Set<number>()
    for (const part of field.split(',')) {
      const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part)
      if (!match) throw new Error(`Invalid cron field: ${field}`)
      const step = Number(match[2] ?? 1)
      const range = match[1]!.split('-').map(Number)
      const start = match[1] === '*' ? lo : range[0]!
      const end = match[1] === '*' || (match[2] && range.length === 1) ? hi : (range[1] ?? start)
      if (step < 1 || start < lo || end > hi || start > end)
        throw new Error(`Invalid cron field: ${field}`)
      for (let n = start; n <= end; n += step) values.add(i === 4 && n === 7 ? 0 : n)
    }
    return values
  }) as CronFields
}

export function cronError(expression: string): string | undefined {
  try {
    cronFields(expression)
    if (!Number.isFinite(nextCronDue(expression, Date.now()))) return 'This schedule has no matching date'
    return undefined
  } catch (e) {
    return String((e as Error).message)
  }
}

/** First matching local minute strictly after the reference time. */
export function nextCronDue(expression: string, after: number): number {
  const [minutes, hours, days, months, weekdays] = cronFields(expression)
  const fields = expression.trim().split(/\s+/)
  const day = new Date(after)
  day.setHours(0, 0, 0, 0)
  // A full leap-year cycle, including a skipped century, fits in eight years.
  for (let d = 0; d < 366 * 8; d++, day.setDate(day.getDate() + 1)) {
    if (!months.has(day.getMonth() + 1)) continue
    const dom = days.has(day.getDate())
    const dow = weekdays.has(day.getDay())
    const matches = fields[2]!.startsWith('*') || fields[4]!.startsWith('*') ? dom && dow : dom || dow
    if (!matches) continue
    for (const hour of [...hours].sort((a, b) => a - b)) {
      for (const minute of [...minutes].sort((a, b) => a - b)) {
        const candidate = new Date(day)
        candidate.setHours(hour, minute, 0, 0)
        if (candidate.getHours() !== hour || candidate.getMinutes() !== minute) continue
        if (candidate.getTime() > after) return candidate.getTime()
      }
    }
  }
  return Infinity
}

/** When the next scheduled run is due: `everyMinutes` after the last run's
 *  start, or right away for an agent that has never run. Missed slots are not
 *  replayed — a run due in the past is one run, now (§3.1). */
export function nextRunDue(config: ProactiveConfig, state: Pick<ProactiveState, 'lastRunAt'>): number {
  if (config.cron) {
    const last = state.lastRunAt ? Date.parse(state.lastRunAt) : NaN
    return nextCronDue(config.cron, Number.isFinite(last) ? last : Math.floor(Date.now() / 60_000) * 60_000 - 1)
  }
  if (!state.lastRunAt) return 0
  const last = Date.parse(state.lastRunAt)
  return Number.isFinite(last) ? last + config.everyMinutes * 60_000 : 0
}

/** A scope is pending ("waiting for you") while the user has not acted on it:
 *  it has sessions and every one of them is still a draft. What
 *  `maxPendingScopes` counts; any other raised scope is "in progress". */
export const isPendingScope = (sessions: readonly Pick<SessionInfo, 'state'>[]): boolean =>
  sessions.length > 0 && sessions.every((s) => s.state === 'draft')

/** The summary of a fold of quiet runs: "quiet · 37 runs since 09:02". */
export const quietRunsText = (quiet: { runs: number; since: string }, now: number): string =>
  `quiet · ${quiet.runs} run${quiet.runs === 1 ? '' : 's'} since ${clockText(quiet.since, now)}`
