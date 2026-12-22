// Agent events (docs/requirements-agent-events.md): the workspace's event log,
// the topic registry as the host reads it, and the three built-in topics.
//
// The log is `~/.gurt/<ws>/.events/<YYYY-MM-DD>.jsonl` (UTC days). An event is
// appended — text and refs redacted — before `emit` returns, through one write
// chain per workspace, so ids are dense and never go backwards. The whole of
// the retained log (7 days) is held in memory: what a watcher's pass reads
// synchronously. The app log records id, topic and source, never text or refs.
import {
  EVENT_LIMITS,
  EVENT_TOPIC_DEFS,
  eventSeq,
  isBuiltinTopic,
  sourceText,
  type AgentEvent,
  type EventSource,
  type EventTopic
} from '../shared/agentEvents'
import { normalizeRefs } from '../shared/proactive'
import type { SettledTurn } from '../rpm/core'
import type { SessionInfo } from '../shared/types'
import type { Bus } from './bus'
import { createLogger } from './log'
import { keyedChain } from './keyedChain'
import { redact } from './redact'
import * as store from './store'

const log = createLogger('events')

export interface EmitInput {
  topic: string
  from: EventSource
  text: string
  refs?: readonly string[] | undefined
}

export type EmitResult = { id: string } | { duplicate: true }

export interface EventQuery {
  /** Exclusive: events after this id. */
  since?: string | undefined
  /** Inclusive. */
  upTo?: string | undefined
  topics?: readonly string[] | undefined
  limit?: number | undefined
  /** Newest first (the log view); oldest first otherwise. */
  newestFirst?: boolean | undefined
}

export interface AgentEventLog {
  /** Read these workspaces' logs and registries (boot): a torn line dropped,
   *  the dedupe index and the next id rebuilt, then pruned. */
  load(workspaces: readonly string[]): Promise<void>
  /** Append one event; a set of refs all seen on its topic appends nothing. */
  emit(ws: string, input: EmitInput): Promise<EmitResult>
  /** The id of the newest event, '0' for an empty log. */
  head(ws: string): string
  list(ws: string, q?: EventQuery): AgentEvent[]
  /** Built-ins first, then the registry's, as last read. */
  topics(ws: string): EventTopic[]
  topic(ws: string, id: string): EventTopic | undefined
  /** Re-read the registry (after a write to it). */
  refreshTopics(ws: string): Promise<void>
  /** Delete day files older than the retention, never the newest one. */
  prune(now?: number): Promise<void>
  /** Prune once a day from now on (the boot prune is `load`'s). */
  start(): void
  stop(): void
  dropWorkspace(ws: string): void
}

interface WsLog {
  events: AgentEvent[]
  /** topic → refs already seen on it (§5: dedupe per (topic, ref)). */
  seen: Map<string, Set<string>>
  next: number
  days: Set<string>
}

const DAY_MS = 86_400_000
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

/** One event read back from a file, or undefined for a line that is not one. */
function liftEvent(raw: unknown): AgentEvent | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  if (typeof r['id'] !== 'string' || !Number.isFinite(Number(r['id']))) return undefined
  if (typeof r['topic'] !== 'string' || typeof r['at'] !== 'string' || typeof r['text'] !== 'string') return undefined
  const f = r['from'] as Record<string, unknown> | undefined
  const from: EventSource | undefined =
    f?.['kind'] === 'gurt'
      ? { kind: 'gurt' }
      : f?.['kind'] === 'proactive' && typeof f['agent'] === 'string' && typeof f['run'] === 'string'
        ? { kind: 'proactive', agent: f['agent'], run: f['run'] }
        : undefined
  if (!from) return undefined
  const refs = Array.isArray(r['refs']) ? r['refs'].filter((x): x is string => typeof x === 'string') : undefined
  return { id: r['id'], topic: r['topic'], at: r['at'], from, text: r['text'], ...(refs?.length ? { refs } : {}) }
}

export interface AgentEventLogDeps {
  bus: Bus
  now?: () => number
}

export function createAgentEventLog(deps: AgentEventLogDeps): AgentEventLog {
  const { bus } = deps
  const now = deps.now ?? (() => Date.now())
  const logs = new Map<string, WsLog>()
  const registry = new Map<string, EventTopic[]>()
  const chain = keyedChain()
  let timer: NodeJS.Timeout | undefined
  let prunedDay = ''

  const empty = (): WsLog => ({ events: [], seen: new Map(), next: 1, days: new Set() })

  function index(l: WsLog, e: AgentEvent): void {
    if (!e.refs?.length) return
    let set = l.seen.get(e.topic)
    if (!set) l.seen.set(e.topic, (set = new Set()))
    for (const r of e.refs) set.add(r)
  }

  async function read(ws: string): Promise<WsLog> {
    const l = empty()
    let max = 0
    for (const { day, lines } of await store.readEventFiles(ws)) {
      l.days.add(day)
      for (const line of lines) {
        const e = liftEvent(line)
        // A line written twice (a retried append) or out of order is skipped.
        if (!e || eventSeq(e.id) <= max) continue
        max = eventSeq(e.id)
        l.events.push(e)
        index(l, e)
      }
    }
    l.next = max + 1
    return l
  }

  /** The workspace's log, read once. */
  const loaded = async (ws: string): Promise<WsLog> => {
    const have = logs.get(ws)
    if (have) return have
    const l = await read(ws)
    // A concurrent caller may have read it meanwhile: keep the first.
    const again = logs.get(ws)
    if (again) return again
    logs.set(ws, l)
    return l
  }

  async function refreshTopics(ws: string): Promise<void> {
    registry.set(ws, await store.getEventTopics(ws))
  }

  async function pruneWs(ws: string, l: WsLog, at: number): Promise<void> {
    const cutoff = dayOf(at - EVENT_LIMITS.retentionDays * DAY_MS)
    const days = [...l.days].sort()
    const newest = days[days.length - 1]
    const gone = days.filter((d) => d < cutoff && d !== newest)
    if (!gone.length) return
    for (const d of gone) {
      await store.removeEventFile(ws, d)
      l.days.delete(d)
    }
    const kept = new Set(l.days)
    l.events = l.events.filter((e) => kept.has(dayOf(Date.parse(e.at))))
    // The refs of pruned events are forgotten with them.
    l.seen = new Map()
    for (const e of l.events) index(l, e)
    log.info('events.prune', { ws, days: gone.length })
  }

  const api: AgentEventLog = {
    async load(workspaces) {
      for (const ws of workspaces) {
        await chain(ws, async () => {
          logs.delete(ws)
          const l = await loaded(ws)
          await pruneWs(ws, l, now()).catch((err: unknown) => log.error('internal.fail', { site: 'events-prune', ws, err }))
        })
        await refreshTopics(ws).catch((err: unknown) => log.error('internal.fail', { site: 'events-topics', ws, err }))
      }
      prunedDay = dayOf(now())
    },

    emit(ws, input) {
      return chain(ws, async () => {
        const l = await loaded(ws)
        if (!registry.has(ws)) await refreshTopics(ws)
        if (!api.topic(ws, input.topic)) throw new Error(`no event topic "${input.topic}" in this workspace`)
        const text = redact(input.text.trim()).slice(0, EVENT_LIMITS.textMax)
        if (!text) throw new Error('an event needs text')
        let refs: string[] = []
        if (input.refs?.length) {
          if (input.refs.length > EVENT_LIMITS.refs) throw new Error(`at most ${EVENT_LIMITS.refs} refs per event`)
          refs = normalizeRefs(input.refs).map((r) => redact(r))
          const long = refs.find((r) => r.length > EVENT_LIMITS.refMax)
          if (long) throw new Error(`a ref is at most ${EVENT_LIMITS.refMax} characters`)
          // Seen refs are dropped silently; all seen = a duplicate (§5).
          const seen = l.seen.get(input.topic)
          const fresh = refs.filter((r) => !seen?.has(r))
          if (!fresh.length) {
            log.info('event.duplicate', { ws, topic: input.topic, from: sourceText(input.from) })
            return { duplicate: true as const }
          }
          refs = [...new Set(fresh)]
        }
        const at = now()
        const e: AgentEvent = {
          id: String(l.next),
          topic: input.topic,
          at: new Date(at).toISOString(),
          from: input.from,
          text,
          ...(refs.length ? { refs } : {})
        }
        const day = dayOf(at)
        await store.appendEvents(ws, day, [e])
        l.next++
        l.events.push(e)
        l.days.add(day)
        index(l, e)
        log.info('event.emit', { ws, id: e.id, topic: e.topic, from: sourceText(e.from) })
        bus.emit('agent.event', { ws, id: e.id, topic: e.topic })
        return { id: e.id }
      })
    },

    head(ws) {
      const l = logs.get(ws)
      const last = l?.events[l.events.length - 1]
      return last ? last.id : l && l.next > 1 ? String(l.next - 1) : '0'
    },

    list(ws, q = {}) {
      const l = logs.get(ws)
      if (!l) return []
      const since = q.since === undefined ? -Infinity : eventSeq(q.since)
      const upTo = q.upTo === undefined ? Infinity : eventSeq(q.upTo)
      let out = l.events.filter(
        (e) => eventSeq(e.id) > since && eventSeq(e.id) <= upTo && (!q.topics || q.topics.includes(e.topic))
      )
      if (q.newestFirst) out = out.slice().reverse()
      return q.limit !== undefined ? out.slice(0, Math.max(0, q.limit)) : out
    },

    topics: (ws) => [...EVENT_TOPIC_DEFS, ...(registry.get(ws) ?? [])],

    topic: (ws, id) => EVENT_TOPIC_DEFS.find((t) => t.id === id) ?? registry.get(ws)?.find((t) => t.id === id),

    refreshTopics: async (ws) => {
      await refreshTopics(ws)
      bus.emit('agent.topics', { ws })
    },

    async prune(at = now()) {
      prunedDay = dayOf(at)
      for (const [ws, l] of logs)
        await chain(ws, () => pruneWs(ws, l, at)).catch((err: unknown) => log.error('internal.fail', { site: 'events-prune', ws, err }))
    },

    start() {
      if (timer) return
      // Hourly look, daily prune: the day turning over is what matters.
      timer = setInterval(() => {
        if (dayOf(now()) !== prunedDay) void api.prune()
      }, 3_600_000)
      timer.unref()
    },

    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },

    dropWorkspace(ws) {
      logs.delete(ws)
      registry.delete(ws)
    }
  }
  return api
}

// --- the built-ins (§4), built at their notification sites ----------------------

/** The scope and session a built-in names: `storefront · "fix login"`. */
const whereText = (info: Pick<SessionInfo, 'task' | 'title'>): string => `${info.task} · "${info.title}"`

/** `session.finished`: an executor's logical turn settled with one of the
 *  five outcomes; nothing for `cancelled` or `limited` (it goes on). */
export function sessionFinishedEvent(
  info: Pick<SessionInfo, 'task' | 'title' | 'role'>,
  turn: Pick<SettledTurn, 'turnId' | 'outcome' | 'reason'>,
  subject?: string
): EmitInput | undefined {
  if (info.role !== 'executor') return undefined
  if (!['changes', 'no_changes', 'blocked', 'incomplete', 'failed'].includes(turn.outcome)) return undefined
  const detail = turn.outcome === 'blocked' && turn.reason ? ` — ${turn.reason}` : turn.outcome === 'changes' && subject ? ` — ${subject}` : ''
  return {
    topic: 'session.finished',
    from: { kind: 'gurt' },
    text: `${whereText(info)} finished: ${turn.outcome}${detail}`,
    refs: [`turn:${turn.turnId}`]
  }
}

/** `rpm.held`: RPM stopped and called the user, with its reason. No ref: the
 *  same run may hold again. */
export function rpmHeldEvent(info: Pick<SessionInfo, 'task' | 'title'>, reason: string, text: string): EmitInput {
  return { topic: 'rpm.held', from: { kind: 'gurt' }, text: `${whereText(info)} review held (${reason}): ${text}` }
}

/** `gh:<org>/<repo>#<n>` from a GitHub PR url, else undefined. */
export function prRef(url: string, n: number): string | undefined {
  const m = /^https?:\/\/[^/]+\/([^/\s]+)\/([^/\s]+)\/pull\/\d+/.exec(url)
  return m ? `gh:${m[1]}/${m[2]}#${n}` : undefined
}

/** `pr.merged`: a delivery of method `pr` ended merged — by DPM or by anyone on
 *  the forge. A `local` delivery reaching the default branch has no PR: none. */
export function prMergedEvent(u: {
  task: string
  repo: string
  method: string
  pr?: { number: number; url: string } | undefined
}): EmitInput | undefined {
  if (u.method !== 'pr') return undefined
  const ref = u.pr ? prRef(u.pr.url, u.pr.number) : undefined
  return {
    topic: 'pr.merged',
    from: { kind: 'gurt' },
    text: `${u.task} · ${u.repo}${u.pr ? ` · PR #${u.pr.number}` : ''} merged`,
    ...(ref ? { refs: [ref] } : {})
  }
}

/** Is this topic one the given proactive agent may emit to? Registry ids only:
 *  a built-in is gurt's own (§10: `from` is the host's). */
export const emittable = (topic: string): boolean => !isBuiltinTopic(topic)
