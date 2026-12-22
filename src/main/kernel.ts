// Composition root of the electron-free core: wires ContainerManager and
// SessionManager over the domain bus and exposes the operations that span
// both. Importable without an Electron app (headless runs, orchestrator,
// tests).
import { startGc } from './gc'
import { createResourceBroker, type ResourceBroker } from './resources'
import { ArchiveManager } from './archive'
import {
  BASE_ENV_NAME,
  defaultEnvName,
  isRepoMode,
  isSessionRole,
  roleIsManagerOwned,
  roleManagerName,
  roleNoun,
  sessionRole,
  type RepoConfig,
  type Tree
} from '../shared/types'
import type { BootProgress, CatchUpState, SessionDraftPatch } from '../shared/api'
import { NOTIFICATION_DEFAULTS } from '../shared/notifications'
import { sanitizeSkillSelection } from '../shared/skills'
import { onMcpFailures, resolveMcpServers, stopMcpServers } from './mcp/manager'
import { ensureGurtServer, stopGurtServer } from './mcp/gurtServer'
import { isDirty } from './provision'
import * as store from './store'
import { cloneDir } from './store'
import * as changes from './changes'
import { createBus, type Bus } from './bus'
import { TerminalManager } from './terminals'
import { ContainerManager } from './containers'
import { traffic } from './proxy/traffic'
import { SessionManager, type RestoredSession } from './sessions'
import { pruneSessionCheckpoints, restoreSessionCheckpoint, snapshotSessionCheckpoint } from './checkpoints'
import { createAdminSurface, type AdminSurface } from './adminSurface'
import { createNotifications, type Notifications } from './notifications'
import { createUsageLedger, type UsageLedger } from './usage'
import { createLedger, type Ledger } from './aim/ledger'
import { createPlanUsage, type PlanUsageStore } from './planUsage'
import { planHold } from '../shared/planUsage'
import { listCredentials } from './credentials'
import { resolveOAuthAccess } from './oauth'
import { createPiiMask, type PiiManager } from './pii'
import { createLogger, dropSessionLog, sessionLogLine } from './log'
import { createProactive, type ProactiveManager } from './proactive'
import { createWatchers, type WatcherManager } from './watchers'
import { createAgentEventLog, prMergedEvent, rpmHeldEvent, sessionFinishedEvent, type AgentEventLog, type EmitInput } from './agentEvents'
import type { PollerClock } from './watchPoller'
import { createRpm, type Rpm } from '../rpm/main'
import { catchUpRun, catchUpState, type CatchUpDeps } from './catchUp'
import { createCheckPort, createForgePort, createGitPort, createNotifyPort, createSessionsPort, createStorePort } from './rpmPorts'
import { createDpm, type Dpm } from '../dpm/main'
import {
  createDpmForgePort,
  createDpmGitPort,
  createDpmNotifyPort,
  createDpmRpmPort,
  createDpmSessionsPort,
  createDpmStorePort
} from './dpmPorts'

const log = createLogger('kernel')
// Same scope as sessions.ts/containers.ts's own loggers (`sessions`,
// `containers`) — these bus-tap records are the other half of the same
// subsystems' lifecycle (session.queued/end, agent.spawn/exit; container.stop/
// remove, provision.*, reconcile.done), and docs/logging.md's one worked
// example ([sessions] agent.spawn) assumes a single canonical scope per
// subsystem, not one split across [session]/[sessions] or [container]/[containers].
const sessionLog = createLogger('sessions')
const containerLog = createLogger('containers')

export interface Kernel {
  archive: ArchiveManager
  bus: Bus
  terminals: TerminalManager
  containers: ContainerManager
  sessions: SessionManager
  /** Settles when the boot restore is done — sessions loaded, container records
   *  reconciled against Docker, queue resumed. The app never waits on it (the UI
   *  renders the sessions as they land), but anything that stages state *as if*
   *  it were already booted must: the reconcile rewrites container records, and
   *  one landing mid-setup looks exactly like a container going away. Never
   *  rejects — a failed restore is logged, not thrown. */
  ready: Promise<void>
  /** Where the boot restore currently is — the pull behind `getBootProgress`,
   *  for a window that opened after some `boot.progress` events already fired. */
  bootProgress(): BootProgress
  notifications: Notifications
  /** Per-turn agent accounting — what the dashboard's agent cards read. */
  usage: UsageLedger
  /** The AIM journal: invocation and turn events (docs/requirements-invocations.md). */
  ledger: Ledger
  /** Provider-reported plan limits, cached. The one source that knows what is
   *  *left*; `usage` only knows what gurt itself spent. */
  planUsage: PlanUsageStore
  /** PII/secret masking of the ACP seam, plus the settings that configure it
   *  (docs/requirements-pii-mask.md). */
  pii: PiiManager
  /** Proactive agents: their schedule, their runs and the tools those runs
   *  use (docs/design-proactive-agents.md). */
  proactive: ProactiveManager
  /** Watchers: one long-lived session each, woken by its own wakeups
   *  (docs/requirements-watchers.md). */
  watchers: WatcherManager
  /** The workspaces' event logs and topic registries
   *  (docs/requirements-agent-events.md). */
  events: AgentEventLog
  /** RPM — the review process manager (t3v2 §3): loaded with the sessions,
   *  before the scheduler's first pass. */
  rpm: Rpm
  /** The resource broker (docs/requirements-docker-resources.md): leases for the checks the host starts,
   *  throttling of hot agent containers. Started after the boot restore. */
  resources: ResourceBroker
  /** DPM — the delivery process manager (docs/requirements-delivery.md §12):
   *  loaded, recovered and started after RPM. */
  dpm: Dpm
  /** Catch-up (catchUp.ts): what Run would start for this session; undefined when nothing waits. */
  catchUpState(sessionId: string): CatchUpState | undefined
  /** Run: the review (or delivery) switched on after the session's change settled, started as if it had been on. */
  catchUpRun(sessionId: string): Promise<void>
  /** store.buildTree + session overlay. */
  tree(): Promise<Tree>
  deleteTask(ws: string, task: string): Promise<void>
  /** Delete a whole workspace: every task, clone and session goes with it. */
  deleteWorkspace(ws: string): Promise<void>
  /** Rename a task: stops its envs (a running container's bind mount is
   *  pinned to the old directory), moves the directory and preserves cloned branches. */
  renameTask(ws: string, task: string, newName: string): Promise<void>
  /** Repos in this task whose clone has uncommitted changes. */
  taskDirtyRepos(ws: string, task: string): Promise<string[]>
  /** Set or clear the task's cap on concurrently running sessions (0/undefined
   *  clears it — unlimited, today's behavior). Persists to `task.json`, updates
   *  the scheduler's in-memory cache and re-runs it (a raised/cleared cap may
   *  free something the queue was holding back). */
  setTaskMaxConcurrentSessions(ws: string, task: string, max: number | undefined): Promise<void>
  /** sessions.editDraft behind a repo check — the UI constrains the choice, IPC must too. */
  editDraft(sessionId: string, patch: SessionDraftPatch): Promise<void>
  /** Settings → Repos' shape for a repo: `check` trimmed (empty = none), and
   *  nothing a removed field left behind. */
  cleanRepo(repo: RepoConfig): RepoConfig
  /** Forge compare URL for the task branch; when the latest proposal carries a PR,
   *  its title/body ride along as url-encoded query params (the compare page picks
   *  them up). */
  prUrl(ws: string, task: string, repo: string): Promise<string>
}

/** Reject a draft target that does not exist in the workspace, or an agent the
 *  workspace denies. Shared by the IPC edit path and the agent-driven
 *  `create_session` one — both take repo/env/agent names from outside the
 *  kernel, and a draft naming a missing repo/env, or a denied agent, would
 *  only fail much later (at its start, or silently run with an agent the
 *  workspace does not allow). */
async function assertDraftTarget(
  ws: string,
  repos: string[],
  env?: string,
  agent?: string
): Promise<void> {
  const wsData = await store.getWorkspace(ws)
  for (const r of repos)
    if (!wsData.repos.some((c) => c.name === r))
      throw new Error(`repo "${r}" is not registered in "${ws}"`)
  // The base env resolves by name wherever a workspace env would — they share
  // one name space, and the store reserves its name.
  if (env !== undefined && env !== BASE_ENV_NAME && !wsData.envs.some((e) => e.name === env))
    throw new Error(`environment "${env}" is not registered in "${ws}"`)
  if (agent && wsData.deniedAgents?.includes(agent))
    throw new Error(`agent "${agent}" is not allowed in workspace "${ws}"`)
}

/** Reject a mode map arriving over IPC that is not one — an unknown mode
 *  must fail loudly, not quietly fall back to the default. */
export function assertRepoModes(modes: unknown): void {
  if (modes === undefined) return
  if (typeof modes !== 'object' || modes === null || Array.isArray(modes))
    throw new Error('repo modes must be an object of repo name → mode')
  for (const [repo, mode] of Object.entries(modes))
    if (!isRepoMode(mode)) throw new Error(`unknown mode "${String(mode)}" for repo "${repo}"`)
}

/** Env definitions that claim this repo as their default — the reverse of
 *  `EnvConfig.repo`, read straight off the registry. `create_session` resolves
 *  a drafted session's container through it (sessions.ts `resolveDraftEnv`), so
 *  a draft runs where its repo runs and not where its spawner happens to. */
async function defaultEnvsForRepo(ws: string, repo: string): Promise<string[]> {
  return store.envsDefaultingToRepo(await store.getWorkspace(ws), repo)
}

/** Seams a test drives time through; the app passes none. */
export interface KernelOptions {
  watchers?: { clock?: Partial<PollerClock> }
}

export function createKernel(options: KernelOptions = {}): Kernel {
  const bus = createBus()
  const terminals = new TerminalManager(
    (sessions) => bus.emit('terminal.changed', sessions),
    (event) => bus.emit('terminal.output', event)
  )

  // The proxy watcher is a module singleton (the proxy manager feeds it from
  // wherever a session's container is ensured); this is the one seam between it
  // and the bus, so a coalesced traffic change reaches the renderer the same
  // way every other session event does (§8).
  traffic.onChange((t) => bus.emit('proxy.traffic', t))

  // Same seam for the local MCP servers: `mcp/manager.ts` is a module singleton
  // too, and a server that would not start is a thing the session pane has to
  // say out loud rather than leave in ~/.gurt/logs (requirements-mcp-stdio.md
  // §8.2). The reason travels; the environment never does (§7).
  onMcpFailures((f) => bus.emit('mcp.fail', f))

  // Masking sits under the session manager and is otherwise standalone: it owns
  // its own settings file, its own pattern cache and the per-session tables, and
  // nothing else in the kernel reads them.
  const pii = createPiiMask({ credentials: () => listCredentials() })
  pii.onTable((sessionId, table) => bus.emit('session.pii', { sessionId, table }))

  // The container manager reads and writes container state that lives *on* the
  // session, and the session manager asks it to provision — a genuine mutual
  // dependency. The knot unties because every reference below is inside a
  // closure: `sessions` is read when the callback runs, long after both
  // managers exist, never while this constructor is still running. `sessions`
  // carries its type explicitly for the same reason: read from its own
  // initializer, inference would otherwise fall back to `any`.
  const containers = new ContainerManager({
    bus,
    session: (id) => sessions.sessionInfo(id),
    sessions: () => sessions.allSessions(),
    patchContainer: (id, patch) => sessions.patchContainer(id, patch),
    persist: (id) => sessions.persistSession(id),
    isSessionIdle: (id) => sessions.isSessionIdle(id),
    detach: (id) => sessions.detach(id)
  })

  // Agent events (docs/requirements-agent-events.md): every workspace's log and
  // topic registry. Before the managers that read it; loaded at boot.
  const agentEvents = createAgentEventLog({ bus })
  /** A built-in event, at its notification site; a failure is logged, never thrown. */
  const emitBuiltin = (ws: string, input: EmitInput | undefined): void => {
    if (!input) return
    agentEvents.emit(ws, input).catch((e: unknown) => log.error('internal.fail', { site: 'event-emit', ws, topic: input.topic, err: e }))
  }

  // The AIM journal: written by the session manager through `SessionEvents.ledger`,
  // read by scripts/ledger.mjs. Before the manager, which is handed it.
  const ledger = createLedger()

  /** The plan-limit policy, in memory for the same reason as the task caps:
   *  the scheduler asks synchronously. Loaded at boot, before its first pass. */

  const sessions: SessionManager = new SessionManager(
    {
      resolveLaunch: (sessionId) => containers.resolveLaunch(sessionId),
      pushProxyScope: (sessionId, config) => containers.pushProxyScope(sessionId, config),
      revokeProxyScope: (sessionId) => containers.revokeProxyScope(sessionId),
      stopContainer: (sessionId) => containers.stop(sessionId, 'user'),
      retireReplacedContainer: (sessionId) => containers.retireReplaced(sessionId),
      workspaceRepos: async (ws) => (await store.getWorkspace(ws)).repos.map((r) => r.name),
      hasHostHistory: (ref, sessionId) => store.hasSessionHistory(ref.workspace, ref.task, sessionId),
      // Never rejects: the session record is gone by the time this settles, so
      // a failure has nowhere to surface — it is logged, and the delete's own
      // follow-up (the scratch dir) still runs.
      releaseContainer: (sessionId, reason) =>
        containers
          .release(sessionId, reason)
          .catch((e: unknown) => log.error('internal.fail', { site: 'container-release', s: sessionId, reason, err: e })),
      resolveMcpServers,
      stopMcpServers,
      resolveGurtServer: ensureGurtServer,
      stopGurtServer,
      // The admin surface is built over the finished kernel (below) — these
      // closures read `admin` at call time, long after both exist, the same
      // knot-untying as the `sessions` references above.
      adminFor: (ws, sessionId) => admin.bind(ws, sessionId),
      // Same lazy read as `admin`: the proactive manager is built below, over
      // this session manager.
      proactiveFor: (ws, agent, sessionId) => proactive.hooksFor(ws, agent, sessionId),
      watcherFor: (ws, task, sessionId) => watchers.hooksFor(ws, task, sessionId),
      // The topics a session's instructions describe: an orchestrator's
      // subscriptions, a proactive run's `emits`.
      eventTopicsFor: (ws, task) => {
        const ids = watchers.configOf(ws, task)?.subscriptions ?? proactive.configOf(ws, task)?.emits ?? []
        return ids.map((id) => agentEvents.topic(ws, id) ?? { id, label: id, description: '' })
      },
      checkDraftTarget: assertDraftTarget,
      // Rewind checkpoints: host git snapshots of the session's clones
      // (checkpoints.ts) — the refs and clone paths stay out of the manager.
      snapshotCheckpoint: snapshotSessionCheckpoint,
      ledger,
      restoreCheckpoint: async (info, entryId) => {
        const result = await restoreSessionCheckpoint(info, entryId)
        // The rewound entries' snapshots are obsolete whatever the outcome; a
        // failure to drop them only leaves stale refs behind.
        try {
          await pruneSessionCheckpoints(info, entryId)
        } catch (e) {
          sessionLog.warn('checkpoint.prune.failed', { err: e })
        }
        return result
      },
      clearCheckpoints: (info) => pruneSessionCheckpoints(info),
      defaultEnvsForRepo,
      defaultAgentForWorkspace: async (ws) => (await store.getWorkspace(ws)).defaultAgent,
      defaultEnvForWorkspace: async (ws) => defaultEnvName(await store.getWorkspace(ws)),
      // `planUsage` is built further down; this closure reads it at call time,
      // and the first call is the boot restore's scheduler pass.
      planHold: (agents, thresholdPercent) => planHold(planUsage.peek(agents), thresholdPercent, Date.now()),
      // Cross-task `create_session`: the target task materializes (with its
      // `task.json` marker) before the draft's first persist can mkdir into it.
      // `createTask` validates the agent-supplied name; an existing task is
      // simply drafted into.
      ensureTask: async (ws, task, branch) => {
        sessions.assertTaskWritable(ws, task)
        // A watcher's or proactive agent's scope holds only its own sessions
        // (docs/requirements-watchers.md §4, docs/requirements-agent-events.md §9).
        if (watchers.isWatcher(ws, task)) throw new Error(`"${task}" is an orchestrator's scope — draft into another task`)
        if (proactive.isAgent(ws, task)) throw new Error(`"${task}" is a proactive agent's scope — draft into another task`)
        await store.ensureDraftTask(ws, task, branch)
        if (branch !== undefined) bus.emit('tree.changed', undefined)
      },
      persist: (ws, task, records) => store.writeSessions(ws, task, records),
      saveAgentConfig: (agentId, cfg) => {
        store
          .setAgentConfig(agentId, cfg)
          .catch((e: unknown) => log.error('internal.fail', { site: 'agent-config-persist', agent: agentId, err: e }))
      },
      appendLog: (ws, task, sessionId, records) =>
        store.appendSessionLog(ws, task, sessionId, records),
      deleteLog: (ws, task, sessionId) => {
        store
          .deleteSessionLog(ws, task, sessionId)
          .catch((e: unknown) => log.error('internal.fail', { site: 'session-log-delete', s: sessionId, err: e }))
        // The session's diagnostic file goes with its timeline.
        dropSessionLog(sessionId)
      },
      deleteScratch: (ws, task, sessionId) => {
        store
          .deleteSessionScratch(ws, task, sessionId)
          .catch((e: unknown) => log.error('internal.fail', { site: 'session-scratch-delete', s: sessionId, err: e }))
      },
      materializeSkills: (ws, task, sessionId, selection) =>
        store.materializeSessionSkills(ws, task, sessionId, selection)
    },
    bus,
    pii
  )

  const proactive = createProactive({
    bus,
    sessions,
    stopContainer: (id) => containers.stop(id, 'idle'),
    events: agentEvents,
    listening: (ws, topics) => watchers.listening(ws, topics)
  })

  const watchers = createWatchers({
    bus,
    sessions,
    events: agentEvents,
    listenersChanged: (ws) => proactive.onListenersChanged(ws),
    stopContainer: (id) => containers.stop(id, 'idle'),
    poll: {
      exec: (sessionId, argv, cwd) => containers.spawnExec(sessionId, argv, cwd),
      containerUp: (sessionId) => containers.status(sessionId) === 'running',
      // A poll is killed by stopping the container, confirmed by an inspect.
      stopContainer: (sessionId) => containers.stop(sessionId, 'idle', true),
      containerRunning: (sessionId) => containers.isRunning(sessionId),
      idle: (sessionId) => idle(sessionId),
      ...(options.watchers?.clock ? { clock: options.watchers.clock } : {})
    }
  })


  // --- log tap ------------------------------------------------------------
  // The lifecycle *is* the bus, so one subscription per event is the whole
  // "what happened" trail — no logging calls sprinkled through the emitters.
  // Deliberately not tapped: session.log, session.changed, tree.changed and
  // session.activity — high-frequency, and the first two carry chat content.
  bus.on('session.state', ({ sessionId, ref, state, reason, err }) => {
    sessionLog.info('session.state', { s: sessionId, task: ref.task, state, reason, err })
  })
  bus.on('session.turn', ({ sessionId, phase }) => sessionLog.info('session.turn', { s: sessionId, phase }))
  bus.on('session.awaiting', ({ sessionId, awaiting }) =>
    sessionLog.info('session.awaiting', { s: sessionId, awaiting })
  )
  bus.on('session.adapterExited', ({ sessionId }) =>
    sessionLog.info('session.adapterExited', { s: sessionId })
  )
  bus.on('container.status', ({ sessionId, status, reason }) =>
    containerLog.info('container.status', { s: sessionId, status, reason })
  )
  // The proposal carries the agent's commit/PR prose — only the fact is logged.
  bus.on('session.proposal', ({ sessionId }) =>
    sessionLog.info('session.proposal', { s: sessionId, repos: sessions.sessionInfo(sessionId)?.repos })
  )
  // Accounting, not content: `detail` carries the adapter's own stop/error
  // prose and is deliberately left out — the failure itself is already logged
  // by the turn that threw it.
  // `acp`: the ACP version the run speaks — a log field only, never part of
  // the usage ledger's record.
  bus.on('agent.turn', ({ sessionId, agent, kind, ms, outcome }) =>
    sessionLog.info('agent.turn', { s: sessionId, agent, kind, acp: sessions.acpVersion(sessionId), ms, outcome })
  )
  // Provisioning output is volume, and per session: it goes to that session's
  // own file and never to the app log.
  bus.on('provision.log', ({ key, line }) => sessionLogLine(key, line))

  // Queue handoff: while something waits in the queue, an idle container is not
  // resting, it is *blocking* — either the clone it holds or the task's
  // maxConcurrentSessions slot it occupies is exactly what the queued session
  // needs, and the scheduler only ever advances when a container comes down.
  // Stopping those the moment their session falls idle is what makes the queue
  // run at turn speed instead of at grace-period speed. Sessions nobody is
  // waiting on are not touched here: with an empty queue this is a no-op and
  // the plain idle policy below is the whole behaviour, unchanged.
  const reaping = new Set<string>()
  const reapForQueue = (): void => {
    for (const id of sessions.holdersBlockingQueue()) {
      // One stop per session at a time: the triggers below fire in bursts (turn
      // end, then the adapter's exit), and a second stop would race the first.
      if (reaping.has(id)) continue
      reaping.add(id)
      containers
        .stop(id, 'queue')
        .catch((e: unknown) => {
          log.error('internal.fail', { site: 'queue-handoff', s: id, err: e })
          // The stop cancelled this session's pending auto-stop before it went to
          // Docker, so a failure leaves the container up with nothing left to try
          // again — and the queue would wait on that clone until the holder
          // happens to move. Re-arm the grace period: the handoff falls back to
          // the policy it was cutting short, never to nothing.
          containers.noteIdle(id)
        })
        .finally(() => {
          reaping.delete(id)
          // Belt and braces: a stop that succeeded already re-ran the scheduler
          // through `container.status`, and a failed one leaves the holder
          // holding, so this pass usually starts nothing.
          sessions.schedule()
        })
    }
  }

  // Notifications: turns select bus events into user-facing records (see
  // docs/requirements-notifications.md). Wired synchronously with the
  // hardcoded defaults so no early event is missed; the persisted matrix
  // (if any) swaps in once restoreSessions() has read it.
  const notifications = createNotifications(
    bus,
    NOTIFICATION_DEFAULTS,
    (id) => sessions.sessionInfo(id)
  )

  // RPM over its ports (t3v2 §4). Built now, so its tools and its quiet rule
  // are in place before the first session attaches or the first event fires;
  // its journals are read in the boot restore below.
  // The resource broker: a check waits for room on the machine, a hot agent is
  // slowed down while one waits. Built now for the check port; started (and the
  // limits a crash left behind given back) after the boot restore.
  const resources = createResourceBroker({ labelOf: (id) => sessions.sessionInfo(id)?.title ?? id })
  bus.on('container.status', ({ sessionId, status }) => {
    if (status !== 'running') void resources.restoreSession(sessionId)
  })
  bus.on('session.deleted', ({ sessionId }) => void resources.restoreSession(sessionId))

  const rpm = createRpm({
    sessions: createSessionsPort(sessions, { bus, stopContainer: (id) => containers.stop(id, 'idle') }),
    git: createGitPort(),
    check: createCheckPort(containers, sessions, undefined, {
      acquire: (req) => resources.acquire(req),
      facts: (id) => {
        const info = sessions.sessionInfo(id)
        return info && { ws: info.workspace, title: info.title }
      }
    }),
    notify: createNotifyPort(notifications, ({ sessionId, reason, text }) => {
      const info = sessions.sessionInfo(sessionId)
      if (info) emitBuiltin(info.workspace, rpmHeldEvent(info, reason, text))
    }),
    store: createStorePort(),
    forge: createForgePort()
  })
  sessions.setRpmTools(rpm.tools)
  sessions.setRpmEntryOf((id) => rpm.entryOf(id))
  sessions.setRpmCopyProblem((id) => rpm.copyProblem(id))
  notifications.setQuiets((id) => rpm.quiets(id))
  // The executor's mark follows its run: check/review going on around an idle
  // session is work, not idleness (`SessionInfo.flow`).
  const syncFlow = (executor: string): void => {
    const st = rpm.state(executor)
    const p = st?.live ? st.status.phase : undefined
    sessions.setFlow(
      executor,
      // A check waiting for the machine is queued, not running.
      p === 'check' && st?.status.phase === 'check' && st.status.check?.state === 'waiting' ? 'queued'
      : p === 'check' || p === 'fix-check' ? 'check'
      : p === 'review' ? (st?.status.phase === 'review' && st.status.waitingPlan ? 'queued' : 'review')
      : undefined
    )
  }
  rpm.onChange((e) => {
    syncFlow(e.executor)
    bus.emit('rpm', e)
  })

  // DPM over its ports (docs/requirements-delivery.md §11, T12), beside RPM,
  // whose marks and live runs it reads. Built now, like RPM; its journals are
  // read, its steps recovered and its subscriptions started after RPM's in the
  // boot restore. There is no mask port: what DPM sends an agent (a fix, a
  // draft's brief) goes out as a prompt, which the session manager PII-masks
  // like every prompt (§11).
  const dpm = createDpm({
    rpm: createDpmRpmPort(rpm),
    sessions: createDpmSessionsPort(sessions, { bus }),
    git: createDpmGitPort(),
    forge: createDpmForgePort(),
    // DPM names the last source's session; with that one gone, a writer of the
    // repo, else any session of the scope (a reviewer never notifies).
    notify: createDpmNotifyPort(notifications, {
      fallback: (ws, task, repo) =>
        sessions.writers(ws, task, repo)[0] ??
        sessions.listForTask(ws, task).find((s) => sessionRole(s) !== 'reviewer')?.id,
      ended: ({ ws, task, repo, why, method, pr }) => {
        if (why === 'merged') emitBuiltin(ws, prMergedEvent({ task, repo, method, pr }))
      }
    }),
    store: createDpmStorePort()
  })
  dpm.onChange((e) => bus.emit('dpm', e))
  const catchUpDeps: CatchUpDeps = { rpm, dpm, idle: (id) => sessions.isIdle(id) }

  // Usage ledger: files every finished turn against the agent instance that
  // served it. Wired here, next to notifications, for the same reason — both
  // are pure bus subscribers that must exist before the first event fires.
  const usage = createUsageLedger(bus)

  // Plan limits, straight from the provider. The store itself is pull-only —
  // nothing is polled until something asks — and the background clock that
  // does the asking lives in ipc.ts, so a kernel built by a test never
  // touches the network on its own.
  const planUsage = createPlanUsage(bus, {
    agents: () => store.getAgents(),
    credentials: () => listCredentials(),
    freshCredential: async (id) => {
      const access = await resolveOAuthAccess(id)
      const entry = (await listCredentials()).find((c) => c.id === id)
      if (!entry) throw new Error('linked credential no longer exists')
      return { ...entry, data: { ...entry.data, access } }
    }
  })
  // Fresh plan numbers can lift a hold before its reset time (an early reset,
  // extra usage switched on) — or impose one; either way the queue re-decides.
  bus.on('usage.changed', () => sessions.schedule())
  // A new event may make an orchestrator's event wake pending: the pass arms
  // its 30 s (docs/requirements-agent-events.md §8.2).
  bus.on('agent.event', () => sessions.schedule())
  // `session.finished`, at its site: the executor's settled turn (§4).
  bus.on('session.settled', ({ sessionId, ref, turn }) => {
    const info = sessions.sessionInfo(sessionId)
    if (!info) return
    const subject = turn.outcome === 'changes' ? sessions.snapshot(sessionId)?.proposal?.commit?.subject : undefined
    emitBuiltin(ref.workspace, sessionFinishedEvent({ ...info, role: sessionRole(info) }, turn, subject))
  })

  // Idle auto-stop policy: a session's container is stopped after it has sat
  // idle for a grace period; any activity cancels the pending stop. `noteIdle`
  // re-verifies idleness *and* the running status before stopping.
  const idle = (sessionId: string): void => {
    if (sessions.isSessionIdle(sessionId)) containers.noteIdle(sessionId)
    // Global by design: this session going idle may free a *different* one's
    // blocker (a start it was waiting on finished), and the check is cheap.
    reapForQueue()
  }
  bus.on('session.turn', ({ sessionId, phase, final }) => {
    if (phase === 'started') containers.noteActive(sessionId)
    // A non-final end is followed at once by the nudge turn; its own end counts.
    else if (final !== false) idle(sessionId)
  })
  bus.on('session.awaiting', ({ sessionId, awaiting }) => {
    if (!awaiting) idle(sessionId)
  })
  // ACP v2: the agent's own work (background work, a cycle it started) holds
  // the container like a turn does; its end is a turn end for this policy.
  bus.on('session.agentWork', ({ sessionId, working }) => {
    if (working) containers.noteActive(sessionId)
    else idle(sessionId)
  })
  // A dead adapter leaves a non-busy session with no turn end to emit — its
  // container would otherwise keep running if a pending stop had been cancelled.
  bus.on('session.adapterExited', ({ sessionId }) => idle(sessionId))
  // A failed start drops the session back to `draft` while its container may
  // already be up — and no turn will ever end to trigger the check. Without
  // this the container would hold the session's repo indefinitely.
  bus.on('session.state', ({ sessionId, state }) => {
    if (state === 'draft') idle(sessionId)
    // A fresh queue item may be blocked by an environment that has been sitting
    // idle for minutes — free it now instead of when its timer happens to fire.
    else if (state === 'queued') reapForQueue()
  })
  // Same for a prompt queued on a started session: it waits on a clone whose
  // holder has already gone idle, so the turn-end triggers above are long past.
  bus.on('session.promptQueued', () => reapForQueue())
  bus.on('session.activity', ({ sessionId }) => containers.noteActive(sessionId))
  bus.on('session.mcpSettled', ({ sessionId }) => idle(sessionId))
  // A container that came down released its session's clone — the next queued
  // session of that repo can start now.
  bus.on('container.status', ({ status }) => {
    if (status === 'stopped' || status === 'error') sessions.schedule()
  })

  // Mutating IPC waits on `ready` (see ipc.ts), so the wait has to be visible:
  // each restore step reports a coarse percent + label, mirrored to the
  // renderer's footer. The latest value is kept so a window opening mid-boot
  // can pull it instead of waiting for the next event.
  let lastProgress: BootProgress = { percent: 0, label: 'starting', done: false }
  const progress = (percent: number, label: string, done = false): void => {
    lastProgress = { percent: Math.round(percent), label, done }
    bus.emit('boot.progress', lastProgress)
  }

  async function restoreSessions(): Promise<void> {
    progress(0, 'loading settings')
    notifications.setPrefs(await store.getNotificationPrefs())
    // Before any session can be started by the resumed queue: a session whose
    // first prompt goes out before the backend has loaded would send it in the
    // clear. `load` never rejects for a bad configuration — it records the
    // reason and stays not-ready.
    await pii.load().catch((e: unknown) => log.error('internal.fail', { site: 'pii-load', err: e }))
    sessions.loadAgentConfigs(await store.getAgentConfigs())
    // Before the scheduler's first pass: the resumed queue must not start what
    // a client's limits (plan threshold, session cap) hold.
    sessions.loadAgentKinds(await store.getAgents())
    progress(8, 'reading workspaces')
    const t = await store.buildTree()
    const allTasks: { ws: string; task: string }[] = []
    for (const ws of t.workspaces) {
      for (const task of ws.tasks) allTasks.push({ ws: ws.name, task: task.name })
      // A proactive agent's scope holds sessions too: its template and runs.
      for (const agent of ws.proactive) allTasks.push({ ws: ws.name, task: agent.name })
      // So does a watcher's: its one session.
      for (const w of ws.watchers) allTasks.push({ ws: ws.name, task: w.name })
    }
    // Before the scheduler's first pass, same reason as above.
    sessions.loadTaskCaps(
      t.workspaces.flatMap((ws) =>
        ws.tasks.map((task) => ({ ws: ws.name, task: task.name, max: task.maxConcurrentSessions }))
      )
    )
    // Invocation ids already in the journal are spent, whatever the saved counter says.
    const issued = await store.ledgerInvocationFloor().catch(() => new Map<string, number>())
    let done = 0
    for (const { ws, task } of allTasks) {
      done++
      progress(10 + (50 * done) / allTasks.length, `restoring sessions (${done}/${allTasks.length})`)
      const restored: RestoredSession[] = []
      for (const r of await store.readSessions(ws, task)) {
        let log = await store.readSessionLog(ws, task, r.info.id)
        if (!log.length && r.entries?.length) {
          // Legacy record carrying entries and no JSONL yet: synthesize the log
          // once. sessions.json drops the entries on its next regular persist.
          log = r.entries.map((entry, i) => ({ seq: i + 1, type: 'entry' as const, entry }))
          await store.appendSessionLog(ws, task, r.info.id, log)
        }
        const floor = issued.get(r.info.id) ?? 0
        restored.push({ ...r, log, ...(floor > (r.invSeq ?? 0) ? { invSeq: floor } : {}) })
      }
      sessions.restore(restored)
    }
    // RPM's journals, right after the sessions they belong to and before
    // anything can schedule: a live run holds its executor's clones (t3v2 §8.2).
    progress(58, 'loading review runs')
    await rpm.load().catch((e: unknown) => log.error('internal.fail', { site: 'rpm-load', err: e }))
    // DPM's journals and configs, after RPM's (its facts read RPM's marks).
    await dpm.load().catch((e: unknown) => log.error('internal.fail', { site: 'dpm-load', err: e }))
    // Docker is the registry: correct the restored container records against it
    // (and reap orphans) before anything tries to exec into one.
    progress(60, 'checking containers against Docker')
    await containers.reconcile().catch((e: unknown) => log.error('internal.fail', { site: 'container-reconcile', err: e }))
    // Resume the queue once, after everything is restored: start what can start,
    // then free what the rest is waiting on. Without the second call a queue
    // restored behind a still-running container would never move — nothing has
    // armed an idle timer for that container in this process yet.
    // Before the queue resumes: a run left queued by the previous app life is
    // no run of this one, and must not start with its tools closed.
    await proactive.load(t)
    // The event logs before the watchers: a position above a log's head is
    // clamped when they load (docs/requirements-agent-events.md §5).
    await agentEvents.load(t.workspaces.map((w) => w.name)).catch((e: unknown) => log.error('internal.fail', { site: 'events-load', err: e }))
    agentEvents.start()
    // Same reason: attended work waits for the user, the watcher's own wake
    // turns go on, and nothing drains before this has sorted them (§10).
    await watchers.load(t)
    // After Docker is reconciled: recovery stops and checks containers (§8.2).
    progress(92, 'recovering review runs')
    await rpm.recover().catch((e: unknown) => log.error('internal.fail', { site: 'rpm-recover', err: e }))
    rpm.start()
    // After RPM's: DPM's sources are RPM's marks, and a fix's base override is
    // RPM's. Its recovery listens first, then probes the steps a restart cut
    // (§12), before the queue resumes.
    progress(94, 'recovering deliveries')
    await dpm.recover().catch((e: unknown) => log.error('internal.fail', { site: 'dpm-recover', err: e }))
    dpm.start()
    for (const s of sessions.allSessions()) syncFlow(s.id)
    progress(96, 'resuming queue')
    sessions.schedule()
    reapForQueue()
    proactive.start()
  }
  const ready = restoreSessions()
    .catch((e: unknown) => log.error('internal.fail', { site: 'session-restore', err: e }))
    // Done fires whatever happened — a failed restore is logged and the app is
    // usable; a footer stuck at 60% would read as a hang.
    .finally(() => progress(100, 'ready', true))
  // Reclaim Docker disk on a schedule (the first pass a minute after boot).
  startGc(containers)
  // After the restore (Docker reconciled): what a crash left throttled goes back first.
  void ready.then(() => resources.start()).catch((e: unknown) => log.error('internal.fail', { site: 'resources-start', err: e }))

  const kernel: Kernel = {
    get archive() { return archive },
    bus,
    terminals,
    containers,
    sessions,
    ready,
    bootProgress: () => lastProgress,
    notifications,
    usage,
    ledger,
    planUsage,
    pii,
    proactive,
    watchers,
    events: agentEvents,
    rpm,
    resources,
    dpm,
    catchUpState: (sessionId) => catchUpState(catchUpDeps, sessionId),
    catchUpRun: (sessionId) => catchUpRun(catchUpDeps, sessionId),

    async tree(): Promise<Tree> {
      const t = await store.buildTree()
      for (const ws of t.workspaces) {
        for (const task of ws.tasks) task.sessions = sessions.listForTask(ws.name, task.name)
        ws.proactive = proactive.views(ws.name)
        ws.watchers = watchers.views(ws.name)
        for (const scope of [...ws.proactive, ...ws.watchers]) {
          const marker = await store.getTask(ws.name, scope.name)
          scope.branch = marker.branch ?? scope.name
          scope.branchExplicit = marker.branch !== undefined
          scope.branchLocked = (await store.taskClones(ws.name, scope.name)).length > 0
        }
      }
      return t
    },

    async deleteTask(ws: string, task: string): Promise<void> {
      sessions.assertTaskWritable(ws, task)
      // First, while its sessions still exist: an agent's run in progress ends
      // as cancelled, a raised scope frees its refs.
      await proactive.onScopeDeleted(ws, task)
      watchers.onScopeDeleted(ws, task)
      await terminals.withScopeBlocked(ws, task, async () => {
        // §4.3: its deliveries end `scope-deleted` and leave their queues (the
        // queue file is the workspace's); a failure does not keep the scope.
        await dpm.endScope(ws, task, 'scope-deleted')
          .catch((e: unknown) => log.error('internal.fail', { site: 'dpm-end-scope', ws, task, err: e }))
        try {
          await containers.teardownTask(ws, task)
          terminals.dropScope(ws, task)
          sessions.dropTaskSessions(ws, task)
          await store.removeTaskDir(ws, task)
        } finally {
          dpm.forget(ws, task)
        }
        bus.emit('tree.changed', undefined)
      })
    },

    async deleteWorkspace(ws: string): Promise<void> {
      const tasks = await store.listTasks(ws)
      for (const task of tasks) sessions.assertTaskWritable(ws, task)
      await terminals.withScopeBlocked(ws, undefined, async () => {
        for (const task of tasks)
          await dpm.endScope(ws, task, 'scope-deleted')
            .catch((e: unknown) => log.error('internal.fail', { site: 'dpm-end-scope', ws, task, err: e }))
        try {
          await containers.teardownWorkspace(ws)
          terminals.dropScope(ws)
          sessions.dropWorkspaceSessions(ws)
          proactive.dropWorkspace(ws)
          watchers.dropWorkspace(ws)
          agentEvents.dropWorkspace(ws)
          await store.removeWorkspaceDir(ws)
        } finally {
          dpm.forget(ws)
        }
        bus.emit('tree.changed', undefined)
      })
    },

    async renameTask(ws: string, task: string, newName: string): Promise<void> {
      sessions.assertTaskWritable(ws, task)
      if (newName === task) return
      // Its name is what every scope it raised records as `origin.agent`;
      // `onAgentRenamed` rewrites those.
      const isAgent = proactive.isAgent(ws, task)
      if (isAgent) proactive.reserveRename(ws, task)
      try {
        // Up front, before any container is stopped for a rename that cannot happen.
        store.validateNewTaskName(ws, newName, task)
        // An open delivery names the scope in its journal and queue item (T12).
        const delivering = dpm.renameRefusal(ws, task)
        if (delivering) throw new Error(delivering)
        await terminals.withScopeBlocked(ws, task, async () => {
          await containers.stopTask(ws, task)
          // Decided again with DPM held still: a turn the stop ended, or one
          // just before, may be opening a first delivery.
          const thaw = await dpm.freezeScope(ws, task)
          try {
            await store.renameTask(ws, task, newName)
          } catch (e) {
            thaw()
            throw e
          }
          // `dpm/` moved with the scope: both names are read from disk again
          // (which also lets the old name go on).
          dpm.forget(ws, task)
          dpm.forget(ws, newName)
          terminals.renameScope(ws, task, newName)
          sessions.renameTask(ws, task, newName)
          if (isAgent) await proactive.onAgentRenamed(ws, task, newName)
          else proactive.onScopeRenamed(ws, task, newName)
          watchers.onRenamed(ws, task, newName)
          bus.emit('tree.changed', undefined)
        })
      } finally {
        if (isAgent) proactive.releaseRename(ws, task)
      }
    },

    async taskDirtyRepos(ws: string, task: string): Promise<string[]> {
      const dirty: string[] = []
      for (const repo of await store.taskClones(ws, task))
        if (await isDirty(cloneDir(ws, task, repo))) dirty.push(repo)
      return dirty
    },

    async editDraft(sessionId: string, patch: SessionDraftPatch): Promise<void> {
      if (patch.role !== undefined && !isSessionRole(patch.role))
        throw new Error(`unknown session role "${String(patch.role)}"`)
      if (patch.acpVersion !== undefined && patch.acpVersion !== 1 && patch.acpVersion !== 2)
        throw new Error(`unknown ACP version "${String(patch.acpVersion)}"`)
      assertRepoModes(patch.repoModes)
      const info = sessions.snapshot(sessionId)?.info
      // A watcher or a reviewer is its manager's alone (docs/requirements-watchers.md
      // §4, t3v2 §6.4): no edit makes a session one, or turns one into something else.
      if (patch.role !== undefined) {
        const owned = roleIsManagerOwned(patch.role) ? patch.role : info && roleIsManagerOwned(sessionRole(info)) ? sessionRole(info) : undefined
        if (owned) throw new Error(`${roleNoun(owned)} is created only by ${roleManagerName(owned)}, and keeps its role`)
      }
      if (info) await assertDraftTarget(info.workspace, patch.repos ?? [], patch.env, patch.agent)
      // Names become directories under the session's scratch dir, so the shape
      // is checked here rather than at the copy. Resolvability is not: a name
      // that could exist and does not is the draft's to show
      // (docs/requirements-skills.md §4.4).
      sessions.editDraft(
        sessionId,
        patch.skills === undefined
          ? patch
          : { ...patch, skills: sanitizeSkillSelection(patch.skills) }
      )
    },

    cleanRepo(repo: RepoConfig): RepoConfig {
      // `review` is a removed field an old renderer state may still carry.
      const { check, review: _review, ...rest } = repo as RepoConfig & { review?: unknown }
      const cmd = typeof check === 'string' ? check.trim() : ''
      return { ...rest, ...(cmd ? { check: cmd } : {}) }
    },

    async setTaskMaxConcurrentSessions(ws: string, task: string, max: number | undefined): Promise<void> {
      sessions.assertTaskWritable(ws, task)
      const clean = max !== undefined && Number.isFinite(max) && max > 0 ? Math.floor(max) : undefined
      const { maxConcurrentSessions: _prev, ...rest } = await store.getTask(ws, task)
      await store.saveTask(ws, task, clean === undefined ? rest : { ...rest, maxConcurrentSessions: clean })
      sessions.setTaskCap(ws, task, clean)
      sessions.noteTaskActivity(ws, task)
      bus.emit('tree.changed', undefined)
    },

    async prUrl(ws: string, task: string, repo: string): Promise<string> {
      const url = await changes.prUrl(ws, task, repo)
      const pr = sessions.latestProposal(ws, task, repo)?.pr
      if (!pr) return url
      // encodeURIComponent (spaces → %20) rather than URLSearchParams (+), so the
      // params are unambiguous on GitHub's compare page.
      const parts = [`title=${encodeURIComponent(pr.title)}`]
      if (pr.body) parts.push(`body=${encodeURIComponent(pr.body)}`)
      return `${url}${url.includes('?') ? '&' : '?'}${parts.join('&')}`
    }
  }

  // The operator's ws-bound admin surface (docs/requirements-session-operator.md
  // §3), built over the finished kernel so its bindings read the same tree,
  // sessions and diagnostics everything else does. The session manager's
  // adminFor closure above resolves it lazily.
  const admin: AdminSurface = createAdminSurface(kernel)

  const archive = new ArchiveManager(kernel)
  archive.start()

  return kernel
}
