// The whole Electron-facing surface: broadcast bridge, the `GurtApi`
// implementation over the kernel, and handler registration. Everything
// domain-shaped lives in kernel.ts and below.
import { app, clipboard, dialog, ipcMain, shell } from 'electron'
import { API_METHODS, type GurtApi } from '../shared/api'
import { defaultEnvName, isSessionRole, roleIsManagerOwned, roleManagerName, roleNoun } from '../shared/types'
import { MCP_DEFS, isLocalMcpEntry, mcpEntryKind } from '../shared/mcp'
import { EVENT_TOPIC_DEFS } from '../shared/agentEvents'
import { USER, userCause, userStartBy } from '../shared/aim/cause'
import type { StartBy } from '../shared/aim/types'
import { onUnparsed } from './sessions'
import { broadcast } from './broadcast'
import { assertRepoModes, createKernel, type Kernel } from './kernel'
import { saveBeforeQuit } from './shutdown'
import { POLL_INTERVAL_MS } from './planUsage'
import { createLogger, dropSessionLog, enabled, logDir, logLevel, logRenderer } from './log'
import {
  getCredentials,
  setCredentials,
  addCredential,
  deleteCredential,
  credentialUsedBy,
  checkMcpEntryCredential
} from './credentials'
import { cancelOAuthSignIn, oauthSignIn } from './oauth'
import { sanitizeSkillSelection } from '../shared/skills'
import { checkMcpCommand, clearNpmInstall } from './mcp/stdioBridge'
import { probeMcpServer } from './mcp/probe'
import {
  discoverDockerfiles,
  envBuildImage,
  envImageStatus
} from './provision'
import { traffic } from './proxy/traffic'
import * as store from './store'
import * as changes from './changes'
import * as files from './files'
import { normalizeGcSettings } from '../shared/gc'
import { normalizeResourceSettings } from '../shared/resources'
import { runGc } from './gc'
import { createLocalRepo, publishLocalRepo } from './localRepo'
import { normalizeNotificationPrefs } from '../shared/notifications'
import { sanitizeHotkeys } from '../shared/hotkeys'
import { initAppMenu } from './menu'
import { applyAppearance } from './appearance'
import { sanitizeAppearance } from '../shared/appearance'
import { machineDoctor, machinePrepare, startDockerApp } from './doctor'
import { cancelFirstRunSignIn, firstRunSignIn, firstRunStart } from './firstRun'
import { PREPARE_LOG_KEY, sanitizeWelcomeMode } from '../shared/doctor'
import { clipboardFilePaths } from './clipboardFiles'
import { checkForUpdates, deferUpdate, installUpdate, updateStatus } from './update'

const log = createLogger('ipc')

/** Who pressed Run / Queue on session `id`: the user — in the name of the DPM fix, when the draft is one. */
const startedByUser = (kernel: Kernel, id: string): StartBy => {
  const info = kernel.sessions.sessionInfo(id)
  return info ? userStartBy(info, onUnparsed) : { actor: USER, cause: userCause(id) }
}

/**
 * Methods whose arguments carry user or agent prose — prompts, commit messages,
 * credential payloads, whole env definitions. Their args are never logged,
 * not even at DBG: "no chat content in the log" has to hold at the boundary,
 * not at each call site's discretion.
 */
const OPAQUE_ARGS = new Set<keyof GurtApi>([
  'writeTaskFile',
  'navigateTaskFile',
  'terminalWrite',
  'terminalRename',
  'createSession',
  // A settings preset carries a config payload (network policy, option picks)
  // under a name the user typed.
  'savePreset',
  // A SKILL.md is a whole document the user wrote — prose, like a prompt.
  'addSkill',
  'updateSkill',
  'sessionPrompt',
  // A watcher's settings carry a free-text label.
  'watcherUpdate',
  'watcherRearm',
  // A topic's description is prose producers and subscribers read.
  'addEventTopic',
  'updateEventTopic',
  'sessionEditPrompt',
  'sessionEditDraft',
  'sessionSetLiveMcp',
  'renameSession',
  'changesCommit',
  'setCredentials',
  // One new entry, its secret in cleartext — the same payload as setCredentials'.
  'addCredential',
  // The whole entry rides in the call; its secret fields only ever hold masks,
  // but the payload is a credential's and stays opaque like setCredentials'.
  'oauthSignIn',
  // Carries a pasted agent token, exactly like `setCredentials`
  // (docs/requirements-first-run.md §7.2).
  'firstRunStart',
  'setAgents',
  'addEnv',
  'updateEnv',
  // An MCP registry entry is a config payload: its static headers are the
  // user's to fill, and "never a secret" is a rule the store states, not one
  // the wire can enforce.
  'addMcpServer',
  'updateMcpServer',
  // The same payload, and one more reason: a probe of a not-yet-saved entry
  // carries the pasted secret inline, because there is no credential to link
  // to yet (§4.6).
  'probeMcpServer',
  // Masking settings name a remote analyzer's url and the credential behind
  // it — a config payload, opaque for the same reason as an MCP entry.
  'setPiiSettings',
  // A sample typed to see what gets masked — PII by intent.
  'testPii',
  // RPM: your notes and verdict comments are prose for the executor.
  'rpmNote',
  'rpmVerdict',
  'rpmSeverity',
  // DPM: approval and command comments are prose, journaled for you.
  'dpmApprove',
  'dpmCommand'
])

/** Args for the DBG trace: a count for the opaque methods, the (redacted,
 *  truncated) values for everything else. */
function argCtx(method: keyof GurtApi, args: unknown[]): unknown {
  return OPAQUE_ARGS.has(method) ? `${args.length} arg(s) [not logged]` : args
}

export function registerIpc(): void {
  const kernel = createKernel()
  /** docs/requirements-delivery.md §16 R6: one writer per open delivery. While a delivery of (task, repo) is
   *  open and not paused, DPM commits and pushes the branch; the Changes panel's writes would read to it as
   *  changes no session made, or a branch changed outside gurt. */
  const deliveryOwnsNot = async (ws: string, task: string, repo: string): Promise<void> => {
    await kernel.ready
    const u = kernel.dpm.units(ws, task).find((x) => x.repo === repo && x.open)
    if (!u || (u.status.next.do === 'wait' && u.status.next.why === 'paused')) return
    throw new Error(
      `Delivery ${u.n} of ${repo} is open: gurt commits and pushes this branch itself. ` +
      'Pause the delivery in the Delivery view to work on the branch by hand, then Resume it.'
    )
  }
  app.on('before-quit', () => kernel.terminals.dispose())
  saveBeforeQuit(app, async () => {
    await kernel.ready
    await kernel.sessions.flushForRestart()
  }, (error) => {
    log.error('shutdown.persist.fail', { err: error })
    dialog.showErrorBox('Could not save sessions', 'Session history could not be saved. The app has not quit. Check available disk space and permissions, then try quitting again.')
  })
  kernel.bus.on('terminal.changed', (sessions) => broadcast('terminal-changed', sessions))
  kernel.bus.on('terminal.output', (event) => broadcast('terminal-output', event))

  kernel.bus.on('archive.progress', (event) => broadcast('archive-progress', event))
  kernel.bus.on('tree.changed', () => broadcast('tree-changed'))
  kernel.bus.on('hotkeys.changed', (map) => initAppMenu(map))
  kernel.bus.on('session.changed', ({ sessionId }) => {
    const snap = kernel.sessions.snapshot(sessionId)
    // The per-change broadcast never carries history — timeline deltas ride
    // the session-log channel; the full fold comes from session:snapshot.
    if (snap) broadcast('session-changed', { ...snap, entries: undefined })
  })
  // A state move (queued ↔ draft, started) also changes the open pane's
  // snapshot — which Config view it shows, the live model/effort a start
  // settled on — and several of them announce themselves only here and on
  // `tree.changed`, which refreshes the sidebar but not the snapshot.
  kernel.bus.on('session.state', ({ sessionId }) => {
    const snap = kernel.sessions.snapshot(sessionId)
    if (snap) broadcast('session-changed', { ...snap, entries: undefined })
  })
  kernel.bus.on('session.log', (e) => broadcast('session-log', e))
  kernel.bus.on('session.turn', (e) => broadcast('session-turn', e))
  kernel.bus.on('provision.log', (e) => broadcast('provision-log', e))
  kernel.bus.on('doctor.row', (e) => broadcast('doctor-row', e))
  kernel.bus.on('proxy.traffic', (t) => broadcast('proxy-traffic', t))
  kernel.bus.on('session.pii', (e) => broadcast('pii-table', e))
  kernel.bus.on('mcp.fail', (f) => broadcast('mcp-fail', f))
  kernel.bus.on('notification.created', (record) => broadcast('notification', record))
  kernel.bus.on('notification.read', (e) => broadcast('notification-read', e))
  kernel.bus.on('usage.changed', () => broadcast('usage-changed'))
  kernel.bus.on('boot.progress', (p) => broadcast('boot-progress', p))
  kernel.bus.on('rpm', (e) => broadcast('rpm', e))
  kernel.bus.on('dpm', (e) => broadcast('dpm', e))
  kernel.bus.on('agent.event', (e) => broadcast('agent-event', e))
  kernel.bus.on('agent.topics', (e) => broadcast('event-topics', e))

  // Plan limits move with usage from every surface of an account, not just gurt's own
  // turns — so keep them fresh in the background instead of waiting for the
  // dashboard to be open. Each completed sweep announces itself over
  // `usage.changed`, which the renderer answers with a cache read.
  void kernel.planUsage.get()
  setInterval(() => void kernel.planUsage.get(), POLL_INTERVAL_MS)

  const impl: GurtApi = {
    archiveTask: (ws, task) => kernel.archive.archive(ws, task),
    archiveSession: (id) => kernel.archive.archiveSession(id),
    listArchives: () => kernel.archive.list(),
    readArchiveSession: (id, sessionId) => kernel.archive.readSession(id, sessionId),
    restoreArchive: (id) => kernel.archive.restore(id),
    pinArchive: (id, pinned) => kernel.archive.pin(id, pinned),
    deleteArchive: (id) => kernel.archive.delete(id),
    getArchiveSettings: () => kernel.archive.settings(),
    setArchiveSettings: (settings) => kernel.archive.setSettings(settings),
    runArchivePolicy: () => kernel.archive.runPolicy(),
    syncArchiveRead: async (marks) => { await kernel.ready; kernel.sessions.setArchiveRead(marks) },
    terminalList: async () => kernel.terminals.list(),
    terminalEnsure: (ws, task) => kernel.terminals.ensure(ws, task),
    terminalCreate: (ws, task) => kernel.terminals.create(ws, task),
    terminalSnapshot: async (id) => kernel.terminals.snapshot(id),
    terminalWrite: async (id, data) => kernel.terminals.write(id, data),
    terminalResize: async (id, cols, rows) => kernel.terminals.resize(id, cols, rows),
    terminalBusy: async (id) => kernel.terminals.busy(id),
    terminalClose: async (id) => kernel.terminals.close(id),
    terminalRename: async (id, title) => kernel.terminals.rename(id, title),
    // Selection pruning treats a missing session as deletion. Never expose a
    // partial boot overlay to the renderer as an authoritative tree.
    getTree: async () => { await kernel.ready; return kernel.tree() },
    getMcpDefs: async () => MCP_DEFS,
    getAgents: () => store.getAgents(),
    setAgents: async (agents) => {
      await store.setAgents(agents)
      kernel.sessions.loadAgentKinds(agents)
    },
    getAgentConfig: async (agentId) => {
      // Prefer the live in-memory cache (freshest); fall back to the persisted
      // file / hardcoded default when no session has refreshed it this run.
      const agents = await store.getAgents()
      const kind = agents[agentId]?.kind
      const live = kernel.sessions.agentConfig(agentId, kind)
      if (live.updatedAt) return live
      return store.getAgentConfig(agentId)
    },
    getCredentials: () => getCredentials(),
    setCredentials: (data) => setCredentials(data),
    addCredential: (entry) => addCredential(entry),
    deleteCredential: (id) => deleteCredential(id),
    credentialUsedBy: (id) => credentialUsedBy(id),
    oauthSignIn: (entry) => oauthSignIn(entry),
    oauthCancel: async (id) => cancelOAuthSignIn(id),
    // Store CRUD announces over the bus, not straight to the windows, so
    // headless bus subscribers (orchestrator, extensions) see these too.
    createWorkspace: async (name) => {
      await store.createWorkspace(name)
      kernel.bus.emit('tree.changed', undefined)
    },
    removeWorkspace: (name) => kernel.deleteWorkspace(name),
    addRepo: async (ws, repo) => {
      await store.addRepo(ws, kernel.cleanRepo(repo))
      kernel.bus.emit('tree.changed', undefined)
    },
    createLocalRepo: async (ws, name) => {
      const repo = await createLocalRepo(ws, name)
      kernel.bus.emit('tree.changed', undefined)
      return repo
    },
    publishRepo: async (ws, name, spec) => {
      const result = await publishLocalRepo(ws, name, spec)
      kernel.bus.emit('tree.changed', undefined)
      return result
    },
    discoverDockerfiles: (ws, repo) => discoverDockerfiles(ws, repo),
    envImageStatus: (ws, env) => envImageStatus(ws, env),
    envBuildImage: async (ws, env) => {
      // The renderer subscribes to this key for the streamed build-log tail.
      const key = `env-build:${ws}/${env}`
      const log = (line: string) => kernel.bus.emit('provision.log', { key, line })
      try {
        return await envBuildImage(ws, env, log)
      } catch (e) {
        log(`error: ${e instanceof Error ? e.message : String(e)}`)
        throw e
      }
    },
    updateRepo: async (ws, repo) => {
      await store.updateRepo(ws, kernel.cleanRepo(repo))
      kernel.bus.emit('tree.changed', undefined)
    },
    removeRepo: async (ws, name) => {
      await store.removeRepo(ws, name)
      kernel.bus.emit('tree.changed', undefined)
    },
    addEnv: async (ws, env) => {
      await store.addEnv(ws, env)
      kernel.bus.emit('tree.changed', undefined)
    },
    updateEnv: async (ws, env) => {
      await store.updateEnv(ws, env)
      kernel.bus.emit('tree.changed', undefined)
    },
    removeEnv: async (ws, name) => {
      await store.removeEnv(ws, name)
      // The env's build log (`logs/session-env-build-….log`) goes with the env —
      // same lifecycle rule as a session's file going with the session.
      dropSessionLog(`env-build:${ws}/${name}`)
      kernel.bus.emit('tree.changed', undefined)
    },
    setDefaultAgent: async (ws, agentId) => {
      await store.setDefaultAgent(ws, agentId)
      kernel.bus.emit('tree.changed', undefined)
    },
    setDeniedAgents: async (ws, agentIds) => {
      await store.setDeniedAgents(ws, agentIds)
      kernel.bus.emit('tree.changed', undefined)
    },
    getMcpServers: (ws) => store.getMcpServers(ws),
    addMcpServer: async (ws, entry) => {
      // Two checks that need main, done here rather than in the store
      // validator, which is shared with the renderer and knows neither the
      // credential store nor this machine's PATH.
      await checkMcpEntryCredential(entry)
      if (isLocalMcpEntry(entry)) checkMcpCommand(entry)
      await store.addMcpServer(ws, entry)
      kernel.bus.emit('tree.changed', undefined)
    },
    updateMcpServer: async (ws, entry) => {
      await checkMcpEntryCredential(entry)
      if (isLocalMcpEntry(entry)) checkMcpCommand(entry)
      await store.updateMcpServer(ws, entry)
      kernel.bus.emit('tree.changed', undefined)
    },
    removeMcpServer: async (ws, id) => {
      await store.removeMcpServer(ws, id)
      kernel.bus.emit('tree.changed', undefined)
    },
    getEventTopics: async (ws) => ({ builtIn: [...EVENT_TOPIC_DEFS], topics: await store.getEventTopics(ws) }),
    addEventTopic: async (ws, topic) => {
      await store.addEventTopic(ws, topic)
      await kernel.events.refreshTopics(ws)
    },
    updateEventTopic: async (ws, topic) => {
      await store.updateEventTopic(ws, topic)
      await kernel.events.refreshTopics(ws)
    },
    removeEventTopic: async (ws, id) => {
      await store.removeEventTopic(ws, id)
      await kernel.events.refreshTopics(ws)
    },
    getEvents: async (ws, query = {}) => {
      const limit = Math.min(500, Math.max(1, query.limit ?? 100))
      const upTo = query.before !== undefined ? String(Number(query.before) - 1) : undefined
      return kernel.events.list(ws, { ...(upTo !== undefined ? { upTo } : {}), ...(query.topics?.length ? { topics: query.topics } : {}), newestFirst: true, limit })
    },
    // The registry lives in directories, not in workspace.json, so these ride
    // `tree.changed` the way the MCP writes do — it is the signal the picker
    // and the Settings list already re-read on (docs/requirements-skills.md §7).
    getSkills: (ws) => store.getSkills(ws),
    getSkillDoc: (ws, name) => store.getSkillDoc(ws, name),
    addSkill: async (ws, name, doc) => {
      await store.addSkill(ws, name, doc)
      kernel.bus.emit('tree.changed', undefined)
    },
    updateSkill: async (ws, name, doc) => {
      await store.updateSkill(ws, name, doc)
      kernel.bus.emit('tree.changed', undefined)
    },
    removeSkill: async (ws, name) => {
      await store.removeSkill(ws, name)
      kernel.bus.emit('tree.changed', undefined)
    },
    skillUsedBy: (ws, name) => store.tasksUsingSkill(ws, name),
    setDefaultSkills: async (ws, names) => {
      await store.setDefaultSkills(ws, sanitizeSkillSelection(names).map((k) => k.name))
      kernel.bus.emit('tree.changed', undefined)
    },
    setDefaultEnv: async (ws, env) => {
      await store.setDefaultEnv(ws, env)
      kernel.bus.emit('tree.changed', undefined)
    },
    savePreset: async (ws, kind, name, values) => {
      await store.savePreset(ws, kind, name, values)
      kernel.bus.emit('tree.changed', undefined)
    },
    renamePreset: async (ws, kind, from, to) => {
      await store.renamePreset(ws, kind, from, to)
      kernel.bus.emit('tree.changed', undefined)
    },
    deletePreset: async (ws, kind, name) => {
      await store.deletePreset(ws, kind, name)
      kernel.bus.emit('tree.changed', undefined)
    },
    getBaseImage: () => store.getBaseImage(),
    setBaseImage: (image) => store.setBaseImage(image),
    reinstallMcpServer: async (ws, id) => {
      // Read the entry rather than trusting the caller's word for its kind:
      // "reinstall" means nothing for a command or an http entry, and clearing
      // a stamp that belongs to neither would be a silent no-op.
      const entry = (await store.getMcpServers(ws)).find((e) => e.id === id)
      if (!entry) throw new Error(`MCP server "${id}" is not in this workspace's registry`)
      if (mcpEntryKind(entry) !== 'npm')
        throw new Error(`MCP server "${id}" is not an npm entry — there is nothing to reinstall`)
      await clearNpmInstall(id)
    },
    // No workspace read at all: the entry travels whole, which is what lets the
    // editor check a draft it has not saved (§4.6). Whatever arrives is
    // normalized and validated inside the probe before anything is spawned.
    probeMcpServer: (_ws, entry) => probeMcpServer(entry),
    createTask: async (ws, name) => {
      await store.createTask(ws, name)
      kernel.bus.emit('tree.changed', undefined)
    },
    removeTask: (ws, name) => kernel.deleteTask(ws, name),
    proactiveCreate: (ws, name) => kernel.proactive.create(ws, name),
    proactiveDuplicate: (ws, name) => kernel.proactive.duplicate(ws, name),
    proactiveUpdate: (ws, name, patch) => kernel.proactive.update(ws, name, patch),
    proactiveRunNow: (ws, name) => kernel.proactive.runNow(ws, name),
    watcherCreate: (ws, name, opts) => kernel.watchers.create(ws, name, opts),
    watcherDuplicate: (ws, name) => kernel.watchers.duplicate(ws, name),
    watcherUpdate: (ws, name, patch) => kernel.watchers.update(ws, name, patch),
    watcherStart: (ws, name) => kernel.watchers.start(ws, name),
    watcherStop: (ws, name) => kernel.watchers.stop(ws, name),
    watcherRearm: (ws, name, patch) => kernel.watchers.rearm(ws, name, patch),
    watcherWakeNow: async (ws, name) => kernel.watchers.wakeNow(ws, name),
    watcherCheckNow: async (ws, name) => kernel.watchers.checkNow(ws, name),
    watcherCancelWake: async (ws, name) => kernel.watchers.cancelWake(ws, name),
    watcherDismissEvents: async (ws, name) => kernel.watchers.dismissEvents(ws, name),
    setTaskBranch: async (ws, name, branch) => {
      kernel.sessions.assertTaskWritable(ws, name)
      await store.setTaskBranch(ws, name, branch)
      kernel.bus.emit('tree.changed', undefined)
    },
    renameTask: (ws, name, newName) => kernel.renameTask(ws, name, newName),
    taskDirtyRepos: (ws, name) => kernel.taskDirtyRepos(ws, name),
    setTaskMaxConcurrentSessions: (ws, name, max) =>
      kernel.setTaskMaxConcurrentSessions(ws, name, max),
    stopContainer: (sessionId) => kernel.containers.stop(sessionId),
    releaseContainer: (sessionId) => kernel.containers.release(sessionId),
    sessionOpenTerminal: (sessionId) => kernel.containers.openTerminal(sessionId),
    taskFilePath: files.taskFilePath,
    renameTaskFile: files.renameTaskFile,
    deleteTaskFile: files.deleteTaskFile,
    pasteTaskFiles: files.pasteTaskFiles,
    clipboardFilePaths: async () => clipboardFilePaths(),
    listTaskFiles: files.listTaskFiles,
    readTaskFile: files.readTaskFile,
    readTaskImage: files.readTaskImage,
    findTaskFile: files.findTaskFile,
    writeTaskFile: files.writeTaskFile,
    navigateTaskFile: files.navigateTaskFile,
    getTaskChanges: (ws, task, opts) => changes.getTaskChanges(ws, task, opts ?? {}),
    getFileDiff: (ws, task, repo, file) => changes.getFileDiff(ws, task, repo, file),
    getCommitDiff: (ws, task, repo, sha) => changes.getCommitDiff(ws, task, repo, sha),
    getDiffFiles: (ws, task, repo, target) => changes.getDiffFiles(ws, task, repo, target),
    getDiffPair: (ws, task, repo, target, file) =>
      changes.getDiffPair(ws, task, repo, target, file),
    changesCommit: async (ws, task, repo, message, options) => {
      await deliveryOwnsNot(ws, task, repo)
      return changes.commit(ws, task, repo, message, options)
    },
    changesPush: async (ws, task, repo, options) => {
      await deliveryOwnsNot(ws, task, repo)
      return changes.push(ws, task, repo, options)
    },
    changesUpdateFromMain: async (ws, task, repo, strategy) => {
      await deliveryOwnsNot(ws, task, repo)
      return changes.updateFromMain(ws, task, repo, strategy)
    },
    changesMergeToMain: async (ws, task, repo) => {
      await deliveryOwnsNot(ws, task, repo)
      return changes.mergeToMain(ws, task, repo)
    },
    latestProposal: async (ws, task, repo) => kernel.sessions.latestProposal(ws, task, repo),
    changesOpenPr: async (ws, task, repo) => {
      await shell.openExternal(await kernel.prUrl(ws, task, repo))
    },
    changesOpenTerminal: (ws, task, repo) => changes.openRepoInTerminal(ws, task, repo),
    taskOpenTerminal: (ws, task) => changes.openTaskInTerminal(ws, task),
    taskCopyPath: async (ws, task) => {
      clipboard.writeText(store.taskDir(ws, task))
    },
    createSession: async (
      ref,
      repos,
      agent,
      prompt,
      action,
      mcp,
      autoAllow,
      configValues,
      role,
      skills,
      network,
      repoModes
    ) => {
      // Anything that can bring a container up waits out the boot restore: the
      // reconcile rewrites container records from a pre-start snapshot, and a
      // container born mid-reconcile can have its record erased — which reads
      // as "clone free" and lets a second session onto one working tree. The
      // wait is surfaced by the footer's boot-progress bar.
      await kernel.ready
      // The session's first persist mkdir -p's its way into the task directory,
      // so a stale or in-flight task name from the renderer would silently
      // recreate a deleted task — a directory with sessions and no `task.json`,
      // invisible in the tree. The task has to exist *before* the session does.
      if (!store.taskExists(ref.workspace, ref.task))
        throw new Error(`task "${ref.task}" not found in "${ref.workspace}"`)
      if (role !== undefined && !isSessionRole(role))
        throw new Error(`unknown session role "${String(role)}"`)
      // Only the watcher manager creates a watcher (docs/requirements-watchers.md §4),
      // only RPM a reviewer (t3v2 §6.4).
      if (role !== undefined && roleIsManagerOwned(role))
        throw new Error(`${roleNoun(role)} is created only by ${roleManagerName(role)}`)
      // A watcher's scope holds exactly its one session; the tree never lists its tasks.
      if (kernel.watchers.isWatcher(ref.workspace, ref.task))
        throw new Error(`"${ref.task}" is an orchestrator — it holds exactly one session`)
      assertRepoModes(repoModes)
      // A fresh draft (App.tsx) names no agent up front — it falls back to the
      // workspace's default, same as an agent's own `create_session` request
      // that leaves `agent` out. An explicit pick (a re-post, a duplicate) is
      // checked against the deny-list either way: silently swapping it for the
      // default would hide the denial instead of rejecting it.
      const wsData = await store.getWorkspace(ref.workspace)
      const agentId = agent || wsData.defaultAgent || ''
      if (agentId && wsData.deniedAgents?.includes(agentId))
        throw new Error(`agent "${agentId}" is not allowed in workspace "${ref.workspace}"`)
      // A fresh draft (App.tsx) names no env either: it starts on the
      // workspace's default env, else the base image — there is no "no env".
      const envName = ref.env || defaultEnvName(wsData)
      const defaultRepo = wsData.envs.find((e) => e.name === envName)?.repo
      return kernel.sessions.createSession(
        { ...ref, env: envName },
        repos.length || !defaultRepo ? repos : [defaultRepo],
        agentId,
        prompt,
        action,
        mcp,
        autoAllow,
        configValues,
        role,
        // Names become directories under the session's scratch dir; a name that
        // could never be one is refused where it arrives. Whether it *resolves*
        // is not checked — that is the draft's to show
        // (docs/requirements-skills.md §4.4). An empty list over this boundary
        // is a bare draft that has picked nothing *yet*, so it stays absent and
        // the config tab seeds the workspace's defaults into it; only an edit
        // can record a deliberate "none".
        skills?.length ? sanitizeSkillSelection(skills) : undefined,
        // Not validated here: `SessionManager.createSession` sanitizes it, and
        // it has to — the agent-drafted and duplicate paths never pass this
        // boundary at all.
        network,
        repoModes
      )
    },
    // Same boot gate as createSession — see the comment there.
    sessionRun: async (id) => {
      await kernel.ready
      if (kernel.watchers.ofSession(id)) throw new Error('start an orchestrator with Start in the Orchestrators mode')
      kernel.sessions.run(id, startedByUser(kernel, id))
    },
    sessionEnqueue: async (id) => {
      await kernel.ready
      if (kernel.watchers.ofSession(id)) throw new Error('start an orchestrator with Start in the Orchestrators mode')
      kernel.sessions.enqueue(id, startedByUser(kernel, id))
    },
    sessionCancelQueue: async (id) => kernel.sessions.cancelQueue(id),
    sessionEditPrompt: async (id, text, images) => kernel.sessions.editPrompt(id, text, images),
    renameSession: async (id, title) => kernel.sessions.renameSession(id, title),
    sessionEditDraft: async (id, patch) => kernel.editDraft(id, patch),
    sessionDuplicate: async (id) => kernel.sessions.duplicateSession(id),
    sessionRecreate: async (id) => kernel.sessions.recreateSession(id),
    sessionRewind: async (id, entryId) => kernel.sessions.rewindSession(id, entryId),
    sessionBranch: async (id, entryId) => kernel.sessions.branchSession(id, entryId),
    sessionDelete: async (id) => {
      // A watcher is its one session: deleting it alone would leave a scope
      // that cannot run. Delete the watcher from its panel (removeTask).
      if (kernel.watchers.ofSession(id)) throw new Error('this is an orchestrator — delete it from the Orchestrators mode')
      kernel.sessions.deleteSession(id)
    },
    sessionSnapshot: async (id) => {
      // A restored selection asks once, before boot may have loaded its session.
      await kernel.ready
      // Opening a session (sidebar click, palette jump, a notification row)
      // reads its own awaiting/turn state directly — clears its pending
      // notifications the same way (§4.2), not just an explicit panel dismiss.
      kernel.notifications.markSessionRead(id)
      // Opening a watcher clears its "needs attention" (docs/requirements-watchers.md §11).
      kernel.watchers.seen(id)
      return kernel.sessions.snapshot(id)
    },
    // The session's own `internal` flag is the fallback, so a pane that opens
    // before the proxy has logged anything still says which mode it is reading.
    sessionTraffic: async (id) =>
      traffic.get(id, kernel.sessions.sessionInfo(id)?.network?.internal === true),
    // Prompt and config changes can wake a detached session's container — the
    // same boot gate as createSession applies.
    sessionPrompt: async (id, text, context, images) => {
      await kernel.ready
      return kernel.sessions.prompt(id, text, context, images)
    },
    sessionClearPending: async (id) => kernel.sessions.clearPending(id),
    sessionCancelPending: async (id, promptId) => kernel.sessions.cancelPending(id, promptId),
    sessionCancel: async (id) => kernel.sessions.cancel(id),
    sessionStopBackgroundTask: async (id, kind, taskId) => kernel.sessions.stopBackgroundTask(id, kind, taskId),
    sessionSetLiveMcp: async (id, selection) => kernel.sessions.setLiveMcp(id, selection),
    sessionLiveRepoOptions: async (id) => kernel.sessions.liveRepoOptions(id),
    sessionSetLiveRepos: async (id, repos, repoModes) => kernel.sessions.setLiveRepos(id, repos, repoModes),
    sessionSetMode: (id, modeId) => kernel.sessions.setMode(id, modeId),
    sessionSetConfigOption: async (id, configId, value) => {
      await kernel.ready
      return kernel.sessions.setConfigOption(id, configId, value)
    },
    sessionPermission: async (id, entryId, optionId) =>
      kernel.sessions.respondPermission(id, entryId, optionId),
    sessionActivity: async (id) => kernel.sessions.activity(id),
    openLogsFolder: async () => {
      const err = await shell.openPath(logDir())
      if (err) throw new Error(err)
    },
    checkForUpdates: () => checkForUpdates(),
    getUpdateStatus: async () => updateStatus(),
    installUpdate: async () => {
      await kernel.ready
      await kernel.sessions.flushForRestart()
      installUpdate()
    },
    deferUpdate: async (wait) => {
      await kernel.ready
      deferUpdate(wait, () => kernel.sessions.hasUnfinishedWork(), () => kernel.sessions.flushForRestart())
    },
    getInterruptedSessions: async () => {
      await kernel.ready
      return kernel.sessions.interruptedSessions()
    },
    resumeInterruptedSession: async (id) => {
      await kernel.ready
      await kernel.sessions.resumeInterrupted(id)
    },
    getNotifications: async () => kernel.notifications.list(),
    markNotificationRead: async (id) => kernel.notifications.markRead(id),
    markAllRead: async () => kernel.notifications.markAllRead(),
    dismissNotification: async (id) => kernel.notifications.dismiss(id),
    getNotificationPrefs: () => store.getNotificationPrefs(),
    setNotificationPrefs: async (prefs) => {
      // The renderer's payload is untrusted at this boundary — normalize
      // before it ever reaches disk or the live subscriber. Garbage/missing
      // fields fall back to what's already persisted, not hardcoded
      // defaults, so a bad write can't silently discard a prior toggle.
      const normalized = normalizeNotificationPrefs(prefs, await store.getNotificationPrefs())
      await store.setNotificationPrefs(normalized)
      kernel.notifications.setPrefs(normalized)
    },
    getHotkeys: () => store.getHotkeys(),
    setHotkeys: async (map) => {
      // Same untrusted-boundary treatment as notification prefs: a bad/partial
      // payload falls back per-action to what's already persisted, never wipes
      // every other action's remap.
      const normalized = sanitizeHotkeys(map, await store.getHotkeys())
      await store.setHotkeys(normalized)
      // Live-rebuild the hidden accelerators macOS's window-cycle reservation
      // needs (menu.ts) — otherwise a remap away from ⌘`/⌘⇧` would leave the
      // old combination silently hijacked until the next launch.
      initAppMenu(normalized)
    },
    getAppearance: () => store.getAppearance(),
    setAppearance: async (appearance) => {
      const normalized = sanitizeAppearance(appearance, await store.getAppearance())
      await store.setAppearance(normalized)
      applyAppearance(normalized)
    },
    getUsage: async () => {
      // The first read can beat the ledger's own load off disk; waiting on it
      // costs one tick and keeps the dashboard from rendering empty cards.
      await kernel.usage.ready
      return kernel.usage.list()
    },
    getPlanUsage: () => kernel.planUsage.get(),
    getBootProgress: async () => kernel.bootProgress(),
    // Each row is announced as it is decided, so the checklist fills in
    // order rather than appearing all at once when the slowest probe returns
    // (docs/requirements-first-run.md §3.5).
    machineDoctor: () => machineDoctor({ onRow: (row) => kernel.bus.emit('doctor.row', row) }),
    machinePrepare: async () => {
      // Same stream the provisioning log uses, under a reserved non-session
      // key — the third one, after a session id and `env-build:<ws>/<env>`
      // (docs/requirements-first-run.md §5.3). `sessionLogFilePath` runs it
      // through `fileId`, so the file lands beside every other one.
      const key = PREPARE_LOG_KEY
      dropSessionLog(key)
      await machinePrepare((line) => kernel.bus.emit('provision.log', { key, line }))
    },
    machineStartDocker: async () => startDockerApp(),
    getGcSettings: () => store.getGcSettings(),
    setGcSettings: async (settings) =>
      store.setGcSettings(normalizeGcSettings(settings, await store.getGcSettings())),
    gcRunNow: async () => runGc(kernel.containers, await store.getGcSettings()),
    getResourceSettings: () => store.getResourceSettings(),
    setResourceSettings: async (settings) => {
      await store.setResourceSettings(normalizeResourceSettings(settings, await store.getResourceSettings()))
      // Acted on at once: a broker switched off grants its queue and gives limits back now.
      await kernel.resources.tick()
    },
    resourceSnapshot: async () => kernel.resources.snapshot(),
    getWelcomeMode: () => store.getWelcomeMode(),
    setWelcomeMode: (mode) => store.setWelcomeMode(sanitizeWelcomeMode(mode)),
    firstRunStart: (kind, token) => firstRunStart(kernel, kind, token),
    firstRunSignIn: (kind) => firstRunSignIn(kernel, kind),
    firstRunCancelSignIn: async () => cancelFirstRunSignIn(),
    getPiiStatus: async () => kernel.pii.status(),
    setPiiSettings: (settings) => kernel.pii.setSettings(settings),
    refreshPiiSource: (sourceId) => kernel.pii.refreshSource(sourceId),
    getPiiTable: async (sessionId) => kernel.pii.table(sessionId),
    getPiiAnalyzer: () => kernel.pii.analyzer(),
    restartPiiAnalyzer: () => kernel.pii.restartAnalyzer(),
    testPii: (text) => kernel.pii.test(text),
    // RPM (t3v2 §3.2): reads answer from memory once the journals are loaded.
    rpmRuns: async (executor) => { await kernel.ready; return kernel.rpm.runs(executor) },
    rpmState: async (executor, run) => { await kernel.ready; return kernel.rpm.state(executor, run) },
    rpmConfig: async (executor) => { await kernel.ready; return kernel.rpm.config(executor) },
    rpmOverview: async () => { await kernel.ready; return kernel.rpm.overview() },
    rpmSetConfig: async (executor, patch) => { await kernel.ready; return kernel.rpm.setConfig(executor, patch) },
    rpmEntry: async (executor) => { await kernel.ready; return kernel.rpm.entry(executor) },
    rpmSetEntry: async (executor, patch) => { await kernel.ready; return kernel.rpm.setEntry(executor, patch) },
    rpmPublish: async (executor, run, opts) => { await kernel.ready; return kernel.rpm.publish(executor, run, opts) },
    rpmVerdict: async (executor, id, to, comment) => { await kernel.ready; return kernel.rpm.verdict(executor, id, to, comment) },
    rpmSeverity: async (executor, id, to, comment) => { await kernel.ready; return kernel.rpm.severity(executor, id, to, comment) },
    rpmNote: async (executor, text) => { await kernel.ready; return kernel.rpm.note(executor, text) },
    rpmCommand: async (executor, cmd) => { await kernel.ready; return kernel.rpm.command(executor, cmd) },
    // Catch-up (src/main/catchUp.ts): Run after a review or delivery was switched on late.
    catchUpState: async (sessionId) => { await kernel.ready; return kernel.catchUpState(sessionId) },
    catchUpRun: async (sessionId) => { await kernel.ready; return kernel.catchUpRun(sessionId) },
    // DPM (docs/requirements-delivery.md §12): the same, once its journals are loaded and recovered.
    dpmConfig: async (session) => { await kernel.ready; return kernel.dpm.config(session) },
    dpmSetConfig: async (session, patch) => { await kernel.ready; return kernel.dpm.setConfig(session, patch) },
    dpmUnits: async (ws, task) => { await kernel.ready; return kernel.dpm.units(ws, task) },
    dpmState: async (ws, task, repo, n) => { await kernel.ready; return kernel.dpm.state(ws, task, repo, n) },
    dpmApprove: async (ws, task, repo, on, comment, tree) => { await kernel.ready; return kernel.dpm.approve(ws, task, repo, on, comment, tree) },
    dpmCommand: async (ws, task, repo, cmd, comment, n) => { await kernel.ready; return kernel.dpm.command(ws, task, repo, cmd, comment, n) },
    dpmQueue: async (ws) => { await kernel.ready; return kernel.dpm.queue(ws) },
    dpmOverview: async () => { await kernel.ready; return kernel.dpm.overview() },
    dpmQueueMove: async (ws, repo, item, to, by) => { await kernel.ready; return kernel.dpm.queueMove(ws, repo, item, to, by) },
    dpmQueuePause: async (ws, repo, paused) => { await kernel.ready; return kernel.dpm.queuePause(ws, repo, paused) }
  }

  // Renderer records: validated, rate-limited and truncated inside `logRenderer`
  // — everything arriving here is untrusted input.
  ipcMain.on('log', (_e, level: unknown, scope: unknown, msg: unknown, ctx: unknown, ts: unknown) =>
    logRenderer(level, scope, msg, ctx, ts)
  )
  // The effective threshold, mirrored to the renderer once at preload time so a
  // filtered-out debug call costs a comparison there, not an IPC message main
  // throws away. Main keeps filtering regardless — this is an optimization,
  // never the authority.
  ipcMain.on('log:level', (e) => {
    e.returnValue = logLevel
  })

  // One wrapper for the whole API surface: every call is timed, every rejection
  // is recorded once — here, at the boundary — and then rethrown unchanged so
  // the renderer still sees the original error.
  for (const m of API_METHODS)
    ipcMain.handle(`api:${m}`, async (_e, ...args: unknown[]) => {
      const started = Date.now()
      try {
        if (kernel.archive.blocksCall(m, args))
          throw new Error('This scope is being archived or restored; wait for it to finish')
        const result = await (impl[m] as (...a: unknown[]) => unknown)(...args)
        if (['changesCommit', 'changesPush', 'changesUpdateFromMain', 'changesMergeToMain',
          'writeTaskFile', 'renameTaskFile', 'deleteTaskFile', 'pasteTaskFiles'].includes(m) &&
          typeof args[0] === 'string' && typeof args[1] === 'string')
          kernel.sessions.noteTaskActivity(args[0], args[1])
        log.debug('ipc.call', { method: m, ms: Date.now() - started, args: argCtx(m, args) })
        return result
      } catch (e) {
        log.error('ipc.fail', {
          method: m,
          ms: Date.now() - started,
          err: e,
          ...(enabled('debug') ? { args: argCtx(m, args) } : {})
        })
        throw e
      }
    })
}
