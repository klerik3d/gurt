// Proactive agents (docs/design-proactive-agents.md): a scope that holds a
// template draft, a schedule that copies it into a run, and the `gurt` tools a
// run uses to turn what it finds into scopes with draft sessions.
//
// Everything that decides identity — which ref belongs to which scope — runs
// under one per-workspace lock. Gurt is a single instance (index.ts takes the
// single-instance lock), so an in-process chain is the whole of the locking.
import { USER, proactiveActor, proactiveCause } from '../shared/aim/cause'
import type { StartBy } from '../shared/aim/types'
import { defaultEnvName, type EnvRef, type SessionInfo, type Tree } from '../shared/types'
import { EVENT_LIMITS, sanitizeTopicIds } from '../shared/agentEvents'
import {
  PROACTIVE_BOUNDS,
  PROACTIVE_DEFAULTS,
  PROACTIVE_RUNS_KEPT,
  quietRunsText,
  isPendingScope,
  nextRunDue,
  normalizeRefs,
  sanitizeProactiveConfig,
  scopeSlug,
  type ProactiveAgentView,
  type ProactiveConfig,
  type ProactiveOrigin,
  type ProactiveRun,
  type ProactiveRunOutcome,
  type ProactiveState
} from '../shared/proactive'
import type { Bus } from './bus'
import { emittable, type AgentEventLog } from './agentEvents'
import type { ProactiveHooks, ProposeScopeInput } from './mcp/gurtServer'
import type { DraftInheritance, PreparedDraft, SessionManager } from './sessions'
import * as store from './store'
import { createLogger } from './log'
import { keyedChain } from './keyedChain'

const log = createLogger('proactive')

/** How often the schedule and the run timeouts are checked. */
const TICK_MS = 30_000

/** A new agent's instructions — a starting point the user rewrites. */
const DEFAULT_PROACTIVE_INSTRUCTIONS =
  'Describe what this agent watches and what it should raise. For example:\n\n' +
  'Look at the unresolved Sentry issues of project "storefront" seen since the cursor ' +
  '(start with the last 24 hours if there is none). Raise a scope for each issue that ' +
  'affects checkout or more than 50 users, with one executor session for the repo the ' +
  'stack trace points at. Leave out issues tagged "flaky".'

export interface ProactiveDeps {
  bus: Bus
  sessions: SessionManager
  /** Stop a finished run's container — nothing will prompt it again. */
  stopContainer: (sessionId: string) => Promise<void>
  /** The workspace's event log (docs/requirements-agent-events.md §6): where
   *  `emit_event` publishes, and the registry `emits` is checked against.
   *  Absent: no agent may declare `emits`. */
  events?: Pick<AgentEventLog, 'emit' | 'topic'>
  /** Does an active, unpaused orchestrator subscribe to one of `topics`
   *  (`onlyWhenSubscribed`, §7)? Absent: nobody does. */
  listening?: (ws: string, topics: readonly string[]) => boolean
}

interface ActiveRun {
  id: string
  finished: boolean
  /** `emit_event` calls (≤ 20 per run, duplicates included). */
  emitCalls: number
}

interface Agent {
  ws: string
  name: string
  config: ProactiveConfig
  state: ProactiveState
  active?: ActiveRun | undefined
}

export interface ProactiveManager {
  /** Read every workspace's agents and raised scopes (boot, after sessions are
   *  restored); runs left `running` by a previous app life become `interrupted`. */
  load(tree: Tree): Promise<void>
  /** Start the schedule clock. */
  start(): void
  /** Stop it (tests, shutdown). */
  stop(): void
  /** One pass of the clock: due runs start, overdue runs are cancelled. */
  tick(): void
  views(ws: string): ProactiveAgentView[]
  isAgent(ws: string, task: string): boolean
  /** An agent's settings, if `task` is one. */
  configOf(ws: string, task: string): ProactiveConfig | undefined
  create(ws: string, name: string): Promise<void>
  /** A new agent with the same schedule, limits and template (instructions,
   *  agent, env, repos…), switched off and with no runs. Returns its name. */
  duplicate(ws: string, name: string): Promise<string>
  update(ws: string, name: string, patch: Partial<ProactiveConfig>): Promise<void>
  runNow(ws: string, name: string): Promise<string>
  /** The tools of one run, bound to its workspace, agent and session. */
  hooksFor(ws: string, agent: string, sessionId: string): ProactiveHooks
  /** A scope is about to be deleted: an agent goes away with its scope, a
   *  raised scope frees its refs — a later run may raise them again. */
  onScopeDeleted(ws: string, task: string): Promise<void>
  onScopeRenamed(ws: string, task: string, newName: string): void
  /** Who listens changed in `ws` (an orchestrator started, resumed, paused,
   *  stopped, or changed its subscriptions): an `onlyWhenSubscribed` agent
   *  whose last slot was skipped for nobody listening runs it now. */
  onListenersChanged(ws: string): void
  /** Reserve an agent for a rename, synchronously: refused mid-run (its run's
   *  tools are bound to the old name), and until {@link releaseRename} no run
   *  of it starts, by schedule or by hand. */
  reserveRename(ws: string, name: string): void
  releaseRename(ws: string, name: string): void
  /** An agent's scope was renamed on disk: it keeps its settings and runs, and
   *  every scope it raised now records the new name as its `origin.agent`. */
  onAgentRenamed(ws: string, name: string, newName: string): Promise<void>
  dropWorkspace(ws: string): void
}

const key = (ws: string, name: string): string => `${ws}/${name}`
const now = (): string => new Date().toISOString()

export function createProactive(deps: ProactiveDeps): ProactiveManager {
  const { bus, sessions } = deps
  const agents = new Map<string, Agent>()
  /** Every raised scope's origin, by `ws/scope`. */
  const origins = new Map<string, ProactiveOrigin>()
  /** Per workspace: ref → the scope it is bound to (raised scopes only). */
  const refIndex = new Map<string, Map<string, string>>()
  /** Agents being renamed (by their old name): no run may start. */
  const renaming = new Set<string>()
  let timer: NodeJS.Timeout | undefined

  /** Run `fn` after everything queued for this workspace — the lock every
   *  identity decision (ref → scope) is taken under. */
  const locked = keyedChain()

  const refsOf = (ws: string): Map<string, string> => {
    let m = refIndex.get(ws)
    if (!m) refIndex.set(ws, (m = new Map<string, string>()))
    return m
  }

  function indexOrigin(ws: string, scope: string, origin: ProactiveOrigin): void {
    origins.set(key(ws, scope), origin)
    const refs = refsOf(ws)
    for (const r of origin.refs) refs.set(r, scope)
  }

  function agentOf(ws: string, name: string): Agent {
    const a = agents.get(key(ws, name))
    if (!a) throw new Error(`no proactive agent "${name}" in "${ws}"`)
    return a
  }

  const persistState = (a: Agent): Promise<void> => store.writeProactiveState(a.ws, a.name, a.state)

  function persistLater(a: Agent): void {
    persistState(a).catch((e: unknown) => log.error('internal.fail', { site: 'proactive-state', agent: a.name, err: e }))
  }

  function template(a: Agent): SessionInfo | undefined {
    const id = a.config.templateId
    const info = id ? sessions.sessionInfo(id) : undefined
    return info?.template ? info : undefined
  }

  /** Scopes this agent raised that still exist, newest first. */
  function ownScopes(a: Agent): { scope: string; origin: ProactiveOrigin; sessions: SessionInfo[] }[] {
    const out: { scope: string; origin: ProactiveOrigin; sessions: SessionInfo[] }[] = []
    for (const [k, origin] of origins) {
      if (origin.agent !== a.name || !k.startsWith(`${a.ws}/`)) continue
      const scope = k.slice(a.ws.length + 1)
      out.push({ scope, origin, sessions: sessions.listForTask(a.ws, scope) })
    }
    return out.sort((x, y) => y.origin.createdAt.localeCompare(x.origin.createdAt))
  }

  const pendingCount = (a: Agent): number => ownScopes(a).filter((s) => isPendingScope(s.sessions)).length

  function runRecord(a: Agent, id: string): ProactiveRun | undefined {
    return a.state.runs.find((r) => r.id === id)
  }

  /** The run calling a tool must be the agent's run in progress — a user
   *  prompting an ended run's session afterwards must not reopen it. */
  function activeFor(a: Agent, sessionId: string): ActiveRun {
    if (a.active?.id !== sessionId) throw new Error('this run has ended — its tools are closed')
    return a.active
  }

  // --- runs -----------------------------------------------------------------

  function startRun(a: Agent, by: StartBy): string {
    if (a.active) throw new Error(`"${a.name}" is already running`)
    if (renaming.has(key(a.ws, a.name))) throw new Error(`"${a.name}" is being renamed`)
    const t = template(a)
    if (!t) throw new Error(`"${a.name}" has no template session`)
    const startedAt = now()
    const title = `run ${startedAt.slice(0, 16).replace('T', ' ')}`
    const info = sessions.spawnRun(t.id, title, by)
    a.active = { id: info.id, finished: false, emitCalls: 0 }
    a.state.lastRunAt = startedAt
    a.state.runs.unshift({ id: info.id, startedAt, outcome: 'running', proposed: [], attached: [] })
    a.state.runs.length = Math.min(a.state.runs.length, PROACTIVE_RUNS_KEPT)
    persistLater(a)
    log.info('proactive.run.start', { ws: a.ws, agent: a.name, s: info.id })
    bus.emit('tree.changed', undefined)
    return info.id
  }

  function finishRun(a: Agent, outcome: ProactiveRunOutcome, error?: string): void {
    const active = a.active
    if (!active) return
    a.active = undefined
    const rec = runRecord(a, active.id)
    if (rec) {
      rec.outcome = outcome
      rec.endedAt = now()
      if (error) rec.error = error
    }
    // A producer's quiet run — finished, and emitted, raised and attached
    // nothing — folds into one entry; its session goes at once, outside
    // `keepRuns`, and it never notifies (agent events §7).
    if (rec && outcome === 'finished' && a.config.emits?.length && !rec.emitted && !rec.proposed.length && !rec.attached.length) {
      foldQuiet(a, rec)
      persistLater(a)
      log.info('proactive.run.end', { ws: a.ws, agent: a.name, s: active.id, outcome, quiet: true })
      deps.stopContainer(active.id).catch((e: unknown) => log.error('internal.fail', { site: 'proactive-stop', s: active.id, err: e }))
      // After the turn's own bookkeeping: this runs inside its end.
      setTimeout(() => {
        try {
          if (sessions.sessionInfo(active.id)) sessions.deleteSession(active.id)
        } catch (e) {
          log.error('internal.fail', { site: 'proactive-quiet-delete', s: active.id, err: e })
        }
      }, 0).unref?.()
      bus.emit('tree.changed', undefined)
      return
    }
    persistLater(a)
    log.info('proactive.run.end', { ws: a.ws, agent: a.name, s: active.id, outcome })
    const info = sessions.sessionInfo(active.id)
    if (info) {
      // Nothing will prompt a finished run again; its container is only cost.
      deps.stopContainer(active.id).catch((e: unknown) =>
        log.error('internal.fail', { site: 'proactive-stop', s: active.id, err: e })
      )
      const ref: EnvRef = { workspace: info.workspace, task: info.task, env: info.env }
      bus.emit('proactive.run', { sessionId: active.id, ref, agent: a.name, outcome, proposed: rec?.proposed ?? [] })
    }
    collectRuns(a)
    bus.emit('tree.changed', undefined)
  }

  /** Fold a quiet run into the quiet entry right below it, or make it one. */
  function foldQuiet(a: Agent, rec: ProactiveRun): void {
    const i = a.state.runs.indexOf(rec)
    const below = i >= 0 ? a.state.runs[i + 1] : undefined
    const at = rec.endedAt ?? now()
    if (below?.quiet && i === 0) {
      a.state.runs.splice(i, 1)
      below.quiet = { runs: below.quiet.runs + 1, since: below.quiet.since }
      below.endedAt = at
      below.summary = quietRunsText(below.quiet, Date.now())
      return
    }
    rec.quiet = { runs: 1, since: rec.startedAt }
    rec.summary = quietRunsText(rec.quiet, Date.now())
  }

  /** Keep the newest `keepRuns` finished run sessions; the history keeps the
   *  rest's summaries. */
  function collectRuns(a: Agent): void {
    const runs = sessions
      .listForTask(a.ws, a.name)
      .filter((s) => !s.template && s.id !== a.active?.id)
    const excess = runs.length - a.config.keepRuns
    for (const s of runs.slice(0, Math.max(0, excess))) sessions.deleteSession(s.id)
  }

  /** The run session for `sessionId`, if it is some agent's run in progress. */
  function runOf(sessionId: string): Agent | undefined {
    for (const a of agents.values()) if (a.active?.id === sessionId) return a
    return undefined
  }

  bus.on('session.turn', ({ sessionId, phase, final }) => {
    if (phase !== 'ended' || final === false) return
    const a = runOf(sessionId)
    if (a) finishRun(a, a.active?.finished ? 'finished' : 'incomplete')
  })
  bus.on('session.state', ({ sessionId, state, reason, err }) => {
    if (state !== 'draft' || reason !== 'start-failed') return
    const a = runOf(sessionId)
    if (a) finishRun(a, 'failed', err?.message ?? 'failed to start')
  })
  bus.on('session.deleted', ({ sessionId }) => {
    const a = runOf(sessionId)
    if (a) finishRun(a, 'cancelled')
  })

  /** Record a due slot that started no session — skipped at the limit, or a
   *  template that cannot start. It still counts as the slot's run, so the
   *  next attempt is a whole interval away rather than the next tick. Skips in
   *  a row fold into one entry, so a full inbox does not wash the history out. */
  function recordSlot(a: Agent, outcome: 'skipped' | 'failed', text: string, skip?: 'full' | 'unheard'): void {
    const at = now()
    a.state.lastRunAt = at
    const last = a.state.runs[0]
    if (outcome === 'skipped' && last?.outcome === 'skipped') {
      last.endedAt = at
      last.summary = text
      if (skip) last.skip = skip
      else delete last.skip
    } else {
      a.state.runs.unshift({
        id: `${outcome}-${Date.now()}`,
        startedAt: at,
        endedAt: at,
        outcome,
        proposed: [],
        attached: [],
        ...(outcome === 'skipped' ? { summary: text } : { error: text }),
        ...(skip ? { skip } : {})
      })
      a.state.runs.length = Math.min(a.state.runs.length, PROACTIVE_RUNS_KEPT)
    }
    persistLater(a)
    log.info('proactive.run.slot', { ws: a.ws, agent: a.name, outcome })
    bus.emit('tree.changed', undefined)
  }

  function tick(): void {
    const t = Date.now()
    for (const a of agents.values()) {
      if (a.active) {
        const rec = runRecord(a, a.active.id)
        const started = rec ? Date.parse(rec.startedAt) : t
        if (t - started < a.config.maxRunMinutes * 60_000) continue
        const id = a.active.id
        const info = sessions.sessionInfo(id)
        finishRun(a, 'timeout', `cancelled after ${a.config.maxRunMinutes} minutes`)
        // A turn in flight is cancelled; a run still starting has nothing to
        // cancel, and is deleted instead of left to come up unwatched.
        if (info?.state === 'started') sessions.cancel(id, 'host')
        else if (info) sessions.deleteSession(id)
        continue
      }
      if (renaming.has(key(a.ws, a.name))) continue
      if (!a.config.enabled || t < nextRunDue(a.config, a.state)) continue
      // A producer that only matters to a listener does not run for nobody (§7).
      if (a.config.onlyWhenSubscribed && !(a.config.emits?.length && deps.listening?.(a.ws, a.config.emits))) {
        recordSlot(a, 'skipped', 'nobody listens', 'unheard')
        continue
      }
      // A run could raise nothing while the user's inbox from this agent is
      // full: no session is started for it. An event producer still runs: its
      // events are not scopes (agent events §6); `propose_scope` still refuses.
      const waiting = pendingCount(a)
      if (waiting >= a.config.maxPendingScopes && !a.config.emits?.length) {
        recordSlot(a, 'skipped', `${waiting} scopes waiting for you`, 'full')
        continue
      }
      try {
        startRun(a, { actor: proactiveActor(a.ws, a.name), cause: proactiveCause(a.ws, a.name) })
      } catch (e) {
        recordSlot(a, 'failed', e instanceof Error ? e.message : String(e))
      }
    }
  }

  /** Rewrite the origin of every scope `a` raised (a renamed agent, a changed
   *  label) — on disk first, then in the index. Call under the workspace lock. */
  async function rewriteOrigins(
    a: Agent,
    change: (o: ProactiveOrigin) => ProactiveOrigin
  ): Promise<void> {
    for (const { scope, origin } of ownScopes(a)) {
      const next = change(origin)
      const file = await store.getTask(a.ws, scope)
      await store.saveTask(a.ws, scope, { ...file, origin: next })
      indexOrigin(a.ws, scope, next)
    }
  }

  /** Auto run (EXPERIMENTAL, §1): start the sessions of a scope the agent just
   *  raised. A session that cannot be enqueued stays a draft for the user. */
  function autoRun(a: Agent, scope: string, ids: string[]): void {
    const { ws } = a
    const by: StartBy = { actor: proactiveActor(ws, a.name), cause: proactiveCause(ws, a.name) }
    for (const id of ids) {
      try {
        sessions.enqueue(id, by)
      } catch (e) {
        log.error('internal.fail', { site: 'proactive-autorun', ws, scope, s: id, err: e })
      }
    }
    log.info('proactive.autorun', { ws, scope, sessions: ids.length })
  }

  // --- the run's tools --------------------------------------------------------

  function hooksFor(ws: string, name: string, sessionId: string): ProactiveHooks {
    return {
      listOpen: async (check) => {
        const a = agentOf(ws, name)
        activeFor(a, sessionId)
        const scopes = ownScopes(a)
        const waiting = scopes.filter((s) => isPendingScope(s.sessions)).length
        const result: Record<string, unknown> = {
          agent: a.name,
          cursor: a.state.cursor ?? null,
          limits: {
            waitingScopes: waiting,
            maxWaitingScopes: a.config.maxPendingScopes,
            // How many more propose_scope may create in this run.
            canRaise: Math.max(0, a.config.maxPendingScopes - waiting)
          },
          scopes: scopes.slice(0, 100).map((s) => ({
            scope: s.scope,
            title: s.origin.title,
            summary: s.origin.summary,
            refs: s.origin.refs,
            notes: s.origin.notes?.length ?? 0,
            // Untouched by the user: every session still a draft.
            pending: isPendingScope(s.sessions),
            sessions: s.sessions.map((x) => ({ title: x.title, role: x.role, state: x.state }))
          }))
        }
        if (check?.length) {
          const status: Record<string, unknown> = {}
          for (const ref of normalizeRefs(check)) {
            const scope = refsOf(ws).get(ref)
            status[ref] = scope
              ? { status: 'open', scope, agent: origins.get(key(ws, scope))?.agent }
              : { status: 'new' }
          }
          result['check'] = status
        }
        return result
      },

      proposeScope: (input) => locked(ws, () => proposeScope(ws, name, sessionId, input)),

      attach: (input) =>
        locked(ws, async () => {
          const a = agentOf(ws, name)
          const active = activeFor(a, sessionId)
          const origin = origins.get(key(ws, input.scope))
          if (!origin) throw new Error(`"${input.scope}" is not a scope raised by a proactive agent`)
          const refs = normalizeRefs(input.refs)
          const fresh: string[] = []
          for (const ref of refs) {
            const bound = refsOf(ws).get(ref)
            if (bound === input.scope) continue
            if (bound) throw new Error(`${ref} already belongs to scope "${bound}"`)
            fresh.push(ref)
          }
          if (!fresh.length && !input.note) return { scope: input.scope, attached: [] }
          const next: ProactiveOrigin = {
            ...origin,
            refs: [...origin.refs, ...fresh],
            ...(input.note
              ? { notes: [...(origin.notes ?? []), { at: now(), agent: a.name, run: active.id, text: input.note }].slice(-200) }
              : {})
          }
          const file = await store.getTask(ws, input.scope)
          await store.saveTask(ws, input.scope, { ...file, origin: next })
          indexOrigin(ws, input.scope, next)
          const rec = runRecord(a, active.id)
          if (rec && !rec.attached.includes(input.scope)) rec.attached.push(input.scope)
          await persistState(a)
          bus.emit('tree.changed', undefined)
          return { scope: input.scope, attached: fresh, noted: !!input.note }
        }),

      ...(agents.get(key(ws, name))?.config.emits?.length
        ? {
            emitEvent: async (input: { topic: string; text: string; refs?: string[] | undefined }) => {
              const a = agentOf(ws, name)
              const active = activeFor(a, sessionId)
              if (!a.config.emits?.includes(input.topic))
                throw new Error(`you do not emit to "${input.topic}" — yours: ${(a.config.emits ?? []).join(', ')}`)
              if (!deps.events) throw new Error('events are not available right now')
              if (active.emitCalls >= EVENT_LIMITS.perRun)
                throw new Error(`at most ${EVENT_LIMITS.perRun} events per run — finish the run; the next one continues from your cursor`)
              active.emitCalls++
              const r = await deps.events.emit(ws, {
                topic: input.topic,
                from: { kind: 'proactive', agent: a.name, run: active.id },
                text: input.text,
                refs: input.refs
              })
              if ('id' in r) {
                const rec = runRecord(a, active.id)
                if (rec) rec.emitted = (rec.emitted ?? 0) + 1
                persistLater(a)
              }
              return r
            }
          }
        : {}),

      finishRun: (input) =>
        locked(ws, async () => {
          const a = agentOf(ws, name)
          const active = activeFor(a, sessionId)
          active.finished = true
          if (input.cursor !== undefined) a.state.cursor = input.cursor
          const rec = runRecord(a, active.id)
          if (rec) rec.summary = input.summary
          await persistState(a)
          return { ok: true, note: 'run recorded — end your turn now' }
        })
    }
  }

  /** `propose_scope` (§5), under the workspace lock. */
  async function proposeScope(
    ws: string,
    name: string,
    sessionId: string,
    input: ProposeScopeInput
  ): Promise<unknown> {
    const a = agentOf(ws, name)
    const active = activeFor(a, sessionId)
    const refs = normalizeRefs(input.refs)
    const t = template(a)
    const inherit: DraftInheritance = t ? sessions.inheritanceOf(t) : {}
    // Check every request before anything lands: a scope is created whole or
    // not at all.
    const prepare = async (): Promise<PreparedDraft[]> => {
      const out: PreparedDraft[] = []
      for (const s of input.sessions)
        out.push(await sessions.prepareDraft(ws, s, inherit))
      return out
    }

    // Identity first: a ref already bound answers with its scope.
    for (const ref of refs) {
      const bound = refsOf(ws).get(ref)
      if (!bound) continue
      const existing = sessions.listForTask(ws, bound)
      const origin = origins.get(key(ws, bound))
      // A scope whose drafts never landed (the app died between the scope and
      // its sessions) is finished here instead of answered empty.
      const prepared = !existing.length && origin?.agent === a.name ? await prepare() : undefined
      if (input.branch !== undefined) {
        sessions.assertTaskWritable(ws, bound)
        await store.setTaskBranch(ws, bound, input.branch)
        if (!prepared) bus.emit('tree.changed', undefined)
      }
      if (prepared) {
        const drafted = prepared.map((p) => sessions.createPreparedDraft(ws, bound, p, inherit))
        if (a.config.autoRun) autoRun(a, bound, drafted.map((d) => d.id))
        bus.emit('tree.changed', undefined)
        return { scope: bound, created: false, drafted: drafted.map((d) => ({ id: d.id, title: d.title })) }
      }
      return {
        scope: bound,
        created: false,
        note: `${ref} already belongs to scope "${bound}" — nothing was created; attach new refs or a note to it instead`
      }
    }
    const pending = pendingCount(a)
    if (pending >= a.config.maxPendingScopes)
      throw new Error(
        `${pending} scopes are waiting for the user already (the limit is ${a.config.maxPendingScopes}) — ` +
          'raise nothing more this run: call finish_run now, with a cursor that does not pass the items ' +
          'you could not raise, so the next run sees them again'
      )
    const prepared = await prepare()

    const base = scopeSlug(input.title)
    const taken = (n: string): boolean => {
      if (store.taskExists(ws, n) || agents.has(key(ws, n))) return true
      try {
        if (input.branch !== undefined) store.validateScopeIdentity(ws, n)
        else store.validateNewTaskName(ws, n)
        return false
      } catch {
        return true // a reserved name ("skills", "repos", "main", …) or a branch clash
      }
    }
    let scope = base
    for (let i = 2; taken(scope); i++) {
      if (i > 1000) throw new Error('Cannot find a free scope name. Try another title.')
      scope = `${base}-${i}`
    }
    const origin: ProactiveOrigin = {
      agent: a.name,
      run: active.id,
      refs,
      title: input.title,
      summary: input.summary,
      createdAt: now(),
      ...(a.config.label ? { label: a.config.label } : {})
    }
    // One write: the scope exists exactly when its refs are bound.
    await store.createTask(ws, scope, { origin, ...(input.branch !== undefined && { branch: input.branch }) })
    indexOrigin(ws, scope, origin)
    const drafted = prepared.map((p) => sessions.createPreparedDraft(ws, scope, p, inherit))
    if (a.config.autoRun) autoRun(a, scope, drafted.map((d) => d.id))
    runRecord(a, active.id)?.proposed.push(scope)
    await persistState(a)
    log.info('proactive.scope', { ws, agent: a.name, scope, s: active.id, sessions: drafted.length })
    bus.emit('tree.changed', undefined)
    return { scope, created: true, sessions: drafted.map((d) => ({ id: d.id, title: d.title })) }
  }

  /** `emits` from outside: registry topics of this workspace, never a
   *  built-in (gurt's own; `from` is the host's). */
  function checkEmits(ws: string, raw: unknown): void {
    if (!Array.isArray(raw)) throw new Error('emits is a list of event topic ids')
    if (raw.length > EVENT_LIMITS.emits) throw new Error(`at most ${EVENT_LIMITS.emits} topics`)
    const ids = sanitizeTopicIds(raw, EVENT_LIMITS.emits)
    const bad = raw.filter((v) => typeof v !== 'string' || !ids.includes(v.trim()))
    if (bad.length) throw new Error(`not a topic id: ${bad.map((b) => JSON.stringify(b)).join(', ')}`)
    const builtin = ids.filter((id) => !emittable(id))
    if (builtin.length) throw new Error(`${builtin.join(', ')}: gurt's own topics — only gurt emits to them`)
    if (ids.length && !deps.events) throw new Error('events are not available')
    const unknown = ids.filter((id) => !deps.events?.topic(ws, id))
    if (unknown.length) throw new Error(`no event topic ${unknown.map((u) => `"${u}"`).join(', ')} in "${ws}" — add it in Settings → Events first`)
  }

  // --- the user's side ----------------------------------------------------

  const manager: ProactiveManager = {
    async load(tree) {
      for (const w of tree.workspaces) {
        for (const t of w.tasks) if (t.origin) indexOrigin(w.name, t.name, t.origin)
        for (const p of w.proactive) {
          const state = await store.readProactiveState(w.name, p.name)
          let changed = false
          for (const r of state.runs)
            if (r.outcome === 'running') {
              r.outcome = 'interrupted'
              r.endedAt = r.endedAt ?? now()
              changed = true
            }
          const a: Agent = { ws: w.name, name: p.name, config: p.config, state }
          agents.set(key(w.name, p.name), a)
          if (changed) persistLater(a)
          // Its tools would be closed (no run is in progress after a restart),
          // so a run still queued from the previous app life goes back to draft
          // instead of starting for nothing.
          for (const s of sessions.listForTask(w.name, p.name))
            if (!s.template && s.state === 'queued') sessions.cancelQueue(s.id)
        }
      }
    },

    start() {
      if (timer) return
      timer = setInterval(tick, TICK_MS)
      // The clock never keeps a process alive on its own (headless tests).
      timer.unref()
      tick()
    },

    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },

    tick,

    views(ws) {
      const out: ProactiveAgentView[] = []
      for (const a of agents.values()) {
        if (a.ws !== ws) continue
        const due = nextRunDue(a.config, a.state)
        out.push({
          name: a.name,
          config: a.config,
          state: a.state,
          ...(a.config.enabled && Number.isFinite(due) ? { nextRunAt: new Date(Math.max(due, Date.now())).toISOString() } : {}),
          ...(a.active ? { activeRun: a.active.id } : {}),
          sessions: sessions.listForTask(ws, a.name)
        })
      }
      return out.sort((x, y) => x.name.localeCompare(y.name))
    },

    isAgent: (ws, task) => agents.has(key(ws, task)),

    configOf: (ws, task) => agents.get(key(ws, task))?.config,

    create: (ws, name) =>
      locked(ws, async () => {
        const wsData = await store.getWorkspace(ws)
        const agentId = wsData.defaultAgent ?? Object.keys(await store.getAgents())[0] ?? ''
        const config: ProactiveConfig = { ...PROACTIVE_DEFAULTS }
        await store.createTask(ws, name, { proactive: config })
        const info = sessions.createSession(
          { workspace: ws, task: name, env: defaultEnvName(wsData) },
          [],
          agentId,
          DEFAULT_PROACTIVE_INSTRUCTIONS,
          'draft',
          [],
          // Runs are unattended: a permission prompt would hold one until its
          // timeout.
          true,
          {},
          'proactive',
          undefined,
          { internal: true }
        )
        sessions.renameSession(info.id, 'template')
        sessions.markTemplate(info.id)
        config.templateId = info.id
        await store.saveTask(ws, name, { ...(await store.getTask(ws, name)), proactive: config })
        const a: Agent = { ws, name, config, state: await store.readProactiveState(ws, name) }
        agents.set(key(ws, name), a)
        log.info('proactive.create', { ws, agent: name })
        bus.emit('tree.changed', undefined)
      }),

    duplicate: (ws, name) =>
      locked(ws, async () => {
        const src = agentOf(ws, name)
        const t = template(src)
        if (!t) throw new Error(`"${name}" has no template session`)
        const free = (n: string): boolean => {
          try {
            store.validateNewTaskName(ws, n)
            return !agents.has(key(ws, n))
          } catch {
            return false
          }
        }
        let copyName = `${name}-copy`
        for (let n = 2; !free(copyName); n++) {
          if (n > 1000) throw new Error(`no free name for a copy of "${name}"`)
          copyName = `${name}-copy-${n}`
        }
        // sanitizeProactiveConfig is also the deep copy; the copy starts off.
        const { templateId: _t, ...rest } = src.config
        const config: ProactiveConfig = sanitizeProactiveConfig({ ...rest, enabled: false }, PROACTIVE_DEFAULTS)
        delete config.templateId
        await store.createTask(ws, copyName, { proactive: config })
        const info = sessions.createSession(
          { workspace: ws, task: copyName, env: t.env },
          [...t.repos],
          t.agent ?? '',
          t.startPrompt,
          'draft',
          t.mcp ? [...t.mcp] : [],
          t.autoAllow ?? true,
          { ...(t.configValues ?? {}) },
          'proactive',
          t.skills?.map((k) => ({ ...k })),
          { ...(t.network ?? {}), internal: true }
        )
        sessions.renameSession(info.id, 'template')
        sessions.markTemplate(info.id)
        config.templateId = info.id
        await store.saveTask(ws, copyName, { ...(await store.getTask(ws, copyName)), proactive: config })
        agents.set(key(ws, copyName), { ws, name: copyName, config, state: await store.readProactiveState(ws, copyName) })
        log.info('proactive.duplicate', { ws, agent: copyName, from: name })
        bus.emit('tree.changed', undefined)
        return copyName
      }),

    update: (ws, name, patch) =>
      locked(ws, async () => {
        const a = agentOf(ws, name)
        if (patch.everyMinutes !== undefined && !(patch.everyMinutes >= PROACTIVE_BOUNDS.everyMinutes[0]))
          throw new Error(`runs are at least ${PROACTIVE_BOUNDS.everyMinutes[0]} minutes apart`)
        if (patch.emits !== undefined) checkEmits(ws, patch.emits)
        // The template id is the manager's, never the caller's.
        const { templateId: _ignored, ...rest } = patch
        const next = sanitizeProactiveConfig({ ...a.config, ...rest }, a.config)
        if (a.config.templateId) next.templateId = a.config.templateId
        else delete next.templateId
        await store.saveTask(ws, name, { ...(await store.getTask(ws, name)), proactive: next })
        const labelChanged = JSON.stringify(a.config.label) !== JSON.stringify(next.label)
        a.config = next
        // The scopes it raised carry its label: they follow it.
        if (labelChanged)
          await rewriteOrigins(a, ({ label: _old, ...o }) => ({ ...o, ...(next.label ? { label: next.label } : {}) }))
        if (patch.emits !== undefined && !patch.emits.length) delete a.config.emits
        bus.emit('tree.changed', undefined)
        // A shorter interval or a fresh enable may have made a run due now.
        tick()
      }),

    runNow: async (ws, name) => {
      const a = agentOf(ws, name)
      return startRun(a, { actor: USER, cause: proactiveCause(a.ws, a.name) })
    },

    hooksFor,

    onScopeDeleted: (ws, task) =>
      locked(ws, async () => {
        const a = agents.get(key(ws, task))
        if (a) {
          if (a.active) finishRun(a, 'cancelled')
          agents.delete(key(ws, task))
          return
        }
        const origin = origins.get(key(ws, task))
        if (!origin) return
        origins.delete(key(ws, task))
        // Its refs are free again: a later run may raise them anew. Noise the
        // user does not want back is excluded in the agent's instructions or
        // at the source, not remembered here (§6).
        const refs = refsOf(ws)
        for (const r of origin.refs) if (refs.get(r) === task) refs.delete(r)
      }),

    onScopeRenamed(ws, task, newName) {
      const origin = origins.get(key(ws, task))
      if (!origin) return
      origins.delete(key(ws, task))
      indexOrigin(ws, newName, origin)
    },

    onListenersChanged(ws) {
      for (const a of agents.values()) {
        if (a.ws !== ws || a.active || !a.config.enabled || !a.config.onlyWhenSubscribed) continue
        const last = a.state.runs[0]
        if (last?.outcome !== 'skipped' || last.skip !== 'unheard') continue
        if (!a.config.emits?.length || !deps.listening?.(ws, a.config.emits)) continue
        if (renaming.has(key(ws, a.name))) continue
        // The slot nobody listened to runs now.
        try {
          startRun(a, { actor: proactiveActor(a.ws, a.name), cause: proactiveCause(a.ws, a.name) })
        } catch (e) {
          recordSlot(a, 'failed', e instanceof Error ? e.message : String(e))
        }
      }
    },

    reserveRename(ws, name) {
      const k = key(ws, name)
      if (agents.get(k)?.active) throw new Error(`"${name}" is running — rename it when the run ends`)
      if (renaming.has(k)) throw new Error(`"${name}" is already being renamed`)
      renaming.add(k)
    },

    releaseRename: (ws, name) => void renaming.delete(key(ws, name)),

    onAgentRenamed: (ws, name, newName) =>
      locked(ws, async () => {
        const a = agents.get(key(ws, name))
        if (!a) return
        agents.delete(key(ws, name))
        a.name = newName
        agents.set(key(ws, newName), a)
        await rewriteOrigins(
          { ...a, name },
          (o) => ({
            ...o,
            agent: newName,
            ...(o.notes ? { notes: o.notes.map((n) => (n.agent === name ? { ...n, agent: newName } : n)) } : {})
          })
        )
        bus.emit('tree.changed', undefined)
      }),

    dropWorkspace(ws) {
      for (const [k, a] of agents) if (a.ws === ws) agents.delete(k)
      for (const k of [...origins.keys()]) if (k.startsWith(`${ws}/`)) origins.delete(k)
      refIndex.delete(ws)
    }
  }
  return manager
}
