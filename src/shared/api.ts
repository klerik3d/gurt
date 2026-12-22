// One source of truth for the renderer-facing API. main builds a `GurtApi`
// implementation over the kernel and registers one handler per method; preload
// derives `window.gurt` from `API_METHODS`. Adding a method here is the whole
// wiring — no per-method glue in main/preload.
import type {
  AgentConfig,
  InterruptedSession,
  AgentsFile,
  ChangedFile,
  DiffPair,
  DiffTarget,
  EnvConfig,
  EnvRef,
  LiveRepoOptions,
  McpSelection,
  PromptContext,
  PromptImage,
  RepoChanges,
  PublishResult,
  PublishSpec,
  RepoConfig,
  PendingPromptInfo,
  SessionInfo,
  SessionNetwork,
  RepoMode,
  SessionRole,
  SessionSnapshot,
  SkillSelection,
  StoredProposal,
  Tree,
  ChatEntry
} from './types'
import type { CredentialEntry, CredentialsFile } from './credentials'
import type { SessionTraffic } from './proxy'
import type { DomainEvents } from './events'
import type { McpDef, McpProbeResult, McpRegistryEntry } from './mcp'
import type { PiiAnalyzerStatus, PiiSettings, PiiStatus, PiiTable, PiiTestResult } from './pii'
import type { SkillEntry } from './skills'
import type { PresetKind, PresetValuesOf } from './presets'
import type { TurnRecord } from './usage'
import type { PlanUsage } from './planUsage'
import type { NotificationPrefs, NotificationRecord } from './notifications'
import type { HotkeyMap } from './hotkeys'
import type { Appearance, ColorScheme } from './appearance'
import type { GcResult, GcSettings } from './gc'
import type { ResourceSettings, ResourceSnapshot } from './resources'
import type { ArchiveSettings, ScopeArchive } from './archive'
import type { DoctorReport, DoctorRow, FirstRunResult, WelcomeMode } from './doctor'

import type { TerminalInfo, TerminalSnapshot } from './terminal'
import type { FileDocument, FileEntry, FileImage, FileNavigation, FileNavigationResult } from './files'
import type { ProactiveConfig } from './proactive'
import type { WatcherConfig } from './watchers'
import type { AgentEvent, EventTopic } from './agentEvents'

/** `getEvents`' filter (the Settings → Events log view). */
export interface EventLogQuery {
  topics?: string[]
  /** An event id: only older events (paging back). */
  before?: string
  limit?: number
}
import type { EntryChoice, RpmBrief, RpmCommand, RpmConfig, RpmConfigPatch, RpmState, RunSummary, Severity, VerdictTo } from '../rpm/core'
import type { DeliveryView, DpmCommand, DpmConfig, DpmConfigPatch, DpmOverview, QueueView, UnitView } from '../dpm/core'

export type CreateAction = 'run' | 'queue' | 'draft'

export type UpdateStrategy = 'merge' | 'rebase'

export interface GitCommitOptions {
  signoff?: boolean
  noVerify?: boolean
}

export interface GitPushOptions {
  forceWithLease?: boolean
  followTags?: boolean
  noVerify?: boolean
}

/** Where the boot restore currently is — what the footer's startup bar shows.
 *  `done` flips once the kernel is ready (or its restore failed; the app is
 *  usable either way). */
export type BootProgress = DomainEvents['boot.progress']

/** Image state of a saved env config, shown as a badge in Settings. */
export interface EnvImageStatus {
  state:
    | 'not-applicable' // config has no build section
    | 'no-repo' //         build section but no default repo to build from
    | 'invalid' //         validateEnvConfig failed
    | 'exists'
    | 'missing'
  /** For exists | missing. */
  tag?: string
  /** Remote HEAD used for the tag. */
  commit?: string
}

/** Editable settings of a draft session (all optional — only supplied keys change). */
export interface SessionDraftPatch {
  /** Another client drops the picks made for the one before (`configValues`):
   *  they name that client's models and efforts. */
  agent?: string
  /** Re-point the not-yet-started session onto another env definition. */
  env?: string
  /** What the session is for. Editable only while it is a draft — nothing has
   *  been mounted or locked yet (see `SessionRole`). */
  role?: SessionRole
  /** The session's repos (repo names, in order); absent to leave them
   *  unchanged. */
  repos?: string[]
  /** How repos are mounted (docs/requirements-repo-mounts.md §2), merged over
   *  the current modes; a repo without one takes the default. */
  repoModes?: Record<string, RepoMode>
  autoAllow?: boolean
  /** The ACP version to speak once started (`SessionInfo.acpVersion`); 1
   *  clears the pick. Editable only while a draft. */
  acpVersion?: 1 | 2
  mcp?: McpSelection[]
  /** Skills to mount when the session starts. Absent leaves them unchanged;
   *  `[]` clears the selection. A change releases the draft's container — the
   *  mount list is decided when the container is created
   *  (docs/requirements-skills.md §5.2). */
  skills?: SkillSelection[]
  /** Egress settings — the session network's `internal` flag and its domain
   *  policy. Absent leaves them unchanged. */
  network?: SessionNetwork
  startPrompt?: string
  /** Config-option picks (model, effort, …), keyed by option id: the whole
   *  set, replacing the stored one. */
  configValues?: Record<string, string | boolean>
  /** Config-option picks laid over the stored ones (after `configValues`). The
   *  Config tab sends only the option picked: the whole set as the pane last
   *  read it would undo a pick made just before whose refresh has not arrived. */
  configPicks?: Record<string, string | boolean>
}

export interface GurtApi {
  archiveTask(ws: string, task: string): Promise<ScopeArchive>
  archiveSession(sessionId: string): Promise<ScopeArchive>
  listArchives(): Promise<ScopeArchive[]>
  readArchiveSession(id: string, sessionId: string): Promise<ChatEntry[]>
  restoreArchive(id: string): Promise<void>
  pinArchive(id: string, pinned: boolean): Promise<void>
  deleteArchive(id: string): Promise<void>
  getArchiveSettings(): Promise<ArchiveSettings>
  setArchiveSettings(settings: ArchiveSettings): Promise<void>
  runArchivePolicy(): Promise<{ archived: number; deleted: number; errors: string[] }>
  syncArchiveRead(marks: Record<string, string>): Promise<void>
  taskFilePath(ws: string, task: string, path: string): Promise<string>
  renameTaskFile(ws: string, task: string, path: string, name: string): Promise<string>
  deleteTaskFile(ws: string, task: string, path: string): Promise<void>
  /** Copies absolute host paths into a scope folder; returns the new scope-relative paths. */
  pasteTaskFiles(ws: string, task: string, directory: string, sources: string[]): Promise<string[]>
  /** Files and folders currently on the system clipboard (copied in a file manager). */
  clipboardFilePaths(): Promise<string[]>
  listTaskFiles(ws: string, task: string, directory: string): Promise<FileEntry[]>
  readTaskFile(ws: string, task: string, path: string): Promise<FileDocument>
  /** An image file of the scope for the file view, as a `data:` URL. */
  readTaskImage(ws: string, task: string, path: string): Promise<FileImage>
  /** The first of `candidates` (scope-relative paths) that is a regular file
   *  in the scope, or null — how a path in an agent's message becomes a link. */
  findTaskFile(ws: string, task: string, candidates: string[]): Promise<string | null>
  writeTaskFile(ws: string, task: string, path: string, content: string, version: string): Promise<FileDocument>
  navigateTaskFile(ws: string, task: string, path: string, request: FileNavigation): Promise<FileNavigationResult>
  /** Host terminals: memory-only, owned by the scope. Never exposed to agents. */
  terminalList(): Promise<TerminalInfo[]>
  terminalEnsure(ws: string, task: string): Promise<TerminalInfo>
  terminalCreate(ws: string, task: string): Promise<TerminalInfo>
  terminalSnapshot(id: string): Promise<TerminalSnapshot>
  terminalWrite(id: string, data: string): Promise<void>
  terminalResize(id: string, cols: number, rows: number): Promise<void>
  terminalBusy(id: string): Promise<string | null>
  terminalClose(id: string): Promise<void>
  terminalRename(id: string, title: string): Promise<void>
  getTree(): Promise<Tree>
  getMcpDefs(): Promise<McpDef[]>
  getAgents(): Promise<AgentsFile>
  setAgents(agents: AgentsFile): Promise<void>
  /** Cached (or hardcoded-default) config surface of an agent instance — the
   *  New Session modal reads it to offer model/effort/command choices upfront. */
  getAgentConfig(agentId: string): Promise<AgentConfig>
  getCredentials(): Promise<CredentialsFile>
  /** Replace the whole credential set; rejects if a still-linked entry was dropped. */
  setCredentials(data: CredentialsFile): Promise<void>
  /** Store one new entry — a credential created where it is used (a repo, an
   *  agent, Masking) rather than in Credentials first. Not a whole-file
   *  replace: nothing another writer stored meanwhile is dropped. A git-token
   *  is verified and identity-stamped like any save; an existing id rejects. */
  addCredential(entry: CredentialEntry): Promise<void>
  /** Delete one entry by id, read and written inside main's save chain — so a
   *  form taking back a credential it created never rewrites the store from a
   *  stale copy. No-op when it is already gone; rejects while it is linked. */
  deleteCredential(id: string): Promise<void>
  /** Repos (as `ws/repo`) linking to a credential id — for delete-blocking. */
  credentialUsedBy(id: string): Promise<string[]>
  /** Run the OAuth sign-in for an `oauth` entry (system browser + loopback
   *  callback, docs/requirements-oauth-credentials.md §4) and persist the
   *  token set on success. The entry may be an unsaved draft — signing in is
   *  what stores it. A second call for the same entry cancels the pending
   *  attempt and restarts. */
  oauthSignIn(entry: CredentialEntry): Promise<void>
  /** Cancel the pending sign-in attempt of one entry, if any. */
  oauthCancel(credentialId: string): Promise<void>
  createWorkspace(name: string): Promise<void>
  /** Delete a whole workspace: every task, environment, clone and session goes with it. */
  removeWorkspace(name: string): Promise<void>
  addRepo(ws: string, repo: RepoConfig): Promise<void>
  /** Create a repo gurt owns — a bare repo with one empty commit under
   *  `~/.gurt/<ws>/repos/` — and register it (docs/requirements-new-projects.md §2). */
  createLocalRepo(ws: string, name: string): Promise<RepoConfig>
  /** Publish a local repo: create it on the forge, push its history, re-point
   *  every clone (§6). */
  publishRepo(ws: string, name: string, spec: PublishSpec): Promise<PublishResult>
  /** Resolves credentials the same way session clones do (by registered repo,
   *  honoring a repo-linked credential), so it works for private repos too.
   *  Dockerfile candidates (with content) from the repo root, loaded into the
   *  env editor's Dockerfile field — editable there after loading, not re-read
   *  from the repo. */
  discoverDockerfiles(ws: string, repo: string): Promise<{ path: string; content: string }[]>
  /** Image status of the SAVED env config (badge in Settings → Environments). */
  envImageStatus(ws: string, env: string): Promise<EnvImageStatus>
  /** Pre-build the SAVED env config's image from its default repo's HEAD; the
   *  build log streams over `provision-log` with key `env-build:<ws>/<env>`. */
  envBuildImage(ws: string, env: string): Promise<{ tag: string }>
  updateRepo(ws: string, repo: RepoConfig): Promise<void>
  removeRepo(ws: string, name: string): Promise<void>
  /** Register an env definition in the workspace. */
  addEnv(ws: string, env: EnvConfig): Promise<void>
  /** Update an env definition, matched by its (immutable) name. */
  updateEnv(ws: string, env: EnvConfig): Promise<void>
  /** Remove an env definition (blocked while any session still runs it). */
  removeEnv(ws: string, name: string): Promise<void>
  /** Set (or clear, passing `undefined`) the workspace's default agent — used
   *  to resolve a session created here without an explicit `agent`. Rejects an
   *  id the workspace's own deny-list already carries. */
  setDefaultAgent(ws: string, agentId: string | undefined): Promise<void>
  /** Replace the workspace's agent deny-list wholesale (empty = deny nothing).
   *  Rejects a list that would deny the workspace's current default agent. */
  setDeniedAgents(ws: string, agentIds: string[]): Promise<void>
  /** The workspace's user-configured MCP servers (§3.1). Built-ins are a
   *  separate, code-owned list — see `getMcpDefs`. */
  getMcpServers(ws: string): Promise<McpRegistryEntry[]>
  /** Register an MCP server in the workspace. Rejects a reserved or duplicate
   *  id, a non-http(s) url, or a credential link that is not an mcp-token. */
  addMcpServer(ws: string, entry: McpRegistryEntry): Promise<void>
  /** Update an MCP server, matched by its (immutable) id. */
  updateMcpServer(ws: string, entry: McpRegistryEntry): Promise<void>
  /** Remove an MCP server (blocked while a session's selection names it). */
  removeMcpServer(ws: string, id: string): Promise<void>
  /** The workspace's event topics (docs/requirements-agent-events.md §4):
   *  `builtIn` are gurt's own, read-only; `topics` the workspace registry. */
  getEventTopics(ws: string): Promise<{ builtIn: EventTopic[]; topics: EventTopic[] }>
  /** Register an event topic. Rejects a malformed or duplicate id, a built-in
   *  id or reserved namespace (session., rpm., pr., delivery., proactive.,
   *  watcher.), a missing label or description. */
  addEventTopic(ws: string, topic: EventTopic): Promise<void>
  /** Update an event topic's label and description, matched by its id — an
   *  id is never renamed. */
  updateEventTopic(ws: string, topic: EventTopic): Promise<void>
  /** Remove an event topic. Refused while a proactive agent emits to it or an
   *  orchestrator subscribes to it; the refusal names them. */
  removeEventTopic(ws: string, id: string): Promise<void>
  /** The workspace's event log (retained 7 days), newest first: `topics`
   *  filters, `before` (an id, exclusive) pages back, `limit` ≤ 500 (default 100). */
  getEvents(ws: string, query?: EventLogQuery): Promise<AgentEvent[]>
  /**
   * The workspace's skill registry, read off disk
   * (`~/.gurt/<ws>/skills/*`, docs/requirements-skills.md §4.1). An entry whose
   * `SKILL.md` is unreadable or malformed comes back carrying a `problem`
   * rather than being left out — it is still selectable, still deletable, and
   * still the thing the user has to be shown to fix.
   */
  getSkills(ws: string): Promise<SkillEntry[]>
  /** The one skill's `SKILL.md`, verbatim — what the editor opens. */
  getSkillDoc(ws: string, name: string): Promise<string>
  /** Create a skill directory with this `SKILL.md`. Rejects a bad or duplicate
   *  name, and a document whose frontmatter does not carry a matching `name`
   *  and a `description`. */
  addSkill(ws: string, name: string, doc: string): Promise<void>
  /** Rewrite a skill's `SKILL.md`, matched by its (immutable) name — renaming
   *  is not supported, the name is what a session's selection stores. Supporting
   *  files beside it are untouched. */
  updateSkill(ws: string, name: string, doc: string): Promise<void>
  /** Delete a skill directory and everything in it (blocked while a session's
   *  selection names it). */
  removeSkill(ws: string, name: string): Promise<void>
  /** Task names with a session selecting this skill — what blocks a delete, and
   *  what the confirm dialog names. */
  skillUsedBy(ws: string, name: string): Promise<string[]>
  /** Replace the workspace's default-on skill set wholesale (empty = none).
   *  Rejects a name the registry does not hold. */
  setDefaultSkills(ws: string, names: string[]): Promise<void>
  /** Make one of the workspace's envs the default for new sessions, or back
   *  to the base image (`undefined`). Rejects an env the registry does not
   *  hold. */
  setDefaultEnv(ws: string, env: string | undefined): Promise<void>
  /** Save a settings preset of this workspace (`shared/presets.ts`): a taken
   *  name (any case) is replaced in place. Values are cut to the fields the
   *  kind knows. */
  savePreset<K extends PresetKind>(ws: string, kind: K, name: string, values: PresetValuesOf[K]): Promise<void>
  /** Rename a saved preset; rejects a name another one already has. */
  renamePreset(ws: string, kind: PresetKind, from: string, to: string): Promise<void>
  /** Delete a saved preset (nothing when there is none by that name). */
  deletePreset(ws: string, kind: PresetKind, name: string): Promise<void>
  /** The effective base image: the app-level setting, else `DEFAULT_BASE_IMAGE`. */
  getBaseImage(): Promise<string>
  /** Replace the base image; `undefined` restores the default. */
  setBaseImage(image: string | undefined): Promise<void>
  /**
   * Reinstall an `npm` entry's package: drops the install stamp, so the next
   * start resolves the spec against the registry again instead of reusing what
   * is already under `~/.gurt/mcp/<id>/`.
   *
   * This is the button behind `version: 'latest'` — the pin is deliberate
   * (docs/requirements-mcp-stdio.md §4.2), so "get a newer latest" has to be
   * something the user asks for. Like every other registry change it takes
   * effect the next time the server starts; a running process is not restarted
   * under the sessions holding it (§10).
   */
  reinstallMcpServer(ws: string, id: string): Promise<void>
  /**
   * Start this entry the way a session would, speak MCP to it, and report what
   * it answered — a local entry is installed, spawned, handshaken and stopped
   * again; a remote one is handshaken with the headers the proxy would send
   * (docs/requirements-mcp-stdio.md §4.6).
   *
   * Takes the whole entry, not an id, because the case it exists for is the
   * one where there is no id to read yet: the snippet just pasted into the
   * editor, checked before it is saved. `ws` addresses the workspace the entry
   * belongs to, like every other method here; nothing about the probe is read
   * from it — that is what makes an unsaved entry probeable.
   *
   * Never rejects for the server's own failure: the reason rides in the result
   * as a sentence for the user. It rejects only for a broken call.
   *
   * Explicitly **not** run on save. A local entry executes third-party code on
   * the host with the user's privileges (§2), so running it is a decision the
   * user makes, next to the notice that says so.
   */
  probeMcpServer(ws: string, entry: McpRegistryEntry): Promise<McpProbeResult>
  createTask(ws: string, name: string): Promise<void>
  removeTask(ws: string, name: string): Promise<void>
  setTaskBranch(ws: string, name: string, branch: string): Promise<void>
  /** Rename a task, stopping its containers and preserving cloned branches. */
  renameTask(ws: string, name: string, newName: string): Promise<void>
  taskDirtyRepos(ws: string, name: string): Promise<string[]>
  /** Set/clear the task's cap on concurrently running sessions (undefined or
   *  0 clears it — unlimited). */
  setTaskMaxConcurrentSessions(ws: string, name: string, max: number | undefined): Promise<void>
  /** Stop a session's container; it keeps its filesystem and resumes on next use. */
  stopContainer(sessionId: string): Promise<void>
  /** Destroy a session's container. The clone (and its uncommitted work) stays. */
  releaseContainer(sessionId: string): Promise<void>
  /** Open a system terminal inside the session's running container. */
  sessionOpenTerminal(sessionId: string): Promise<void>
  /** Git state of every clone of the task, computed on the host; `fetch` reaches the network. */
  getTaskChanges(ws: string, task: string, opts?: { fetch?: boolean }): Promise<RepoChanges[]>
  /** Read-only unified diff of one file (untracked shown as whole-file added). */
  getFileDiff(ws: string, task: string, repo: string, file: string): Promise<string>
  /** Read-only `git show` of one commit of the thread. */
  getCommitDiff(ws: string, task: string, repo: string, sha: string): Promise<string>
  /** Files one diff target touches. */
  getDiffFiles(ws: string, task: string, repo: string, target: DiffTarget): Promise<ChangedFile[]>
  /** Whole before/after content of one file — the split view aligns it renderer-side. */
  getDiffPair(
    ws: string,
    task: string,
    repo: string,
    target: DiffTarget,
    file: string
  ): Promise<DiffPair>
  changesCommit(ws: string, task: string, repo: string, message: string, options?: GitCommitOptions): Promise<void>
  changesPush(ws: string, task: string, repo: string, options?: GitPushOptions): Promise<void>
  /** Merge or rebase the fetched default branch into the task branch; conflicts surface as `conflicted`. */
  changesUpdateFromMain(
    ws: string,
    task: string,
    repo: string,
    strategy: UpdateStrategy
  ): Promise<void>
  /** Local repos only: fast-forward the local origin's default branch to the
   *  task branch — their delivery, in place of a pull request. */
  changesMergeToMain(ws: string, task: string, repo: string): Promise<void>
  /** Newest change proposal for this env, if any — the commit form prefills from it. */
  latestProposal(ws: string, task: string, repo: string): Promise<StoredProposal | undefined>
  /** Open the browser at the forge's compare URL (impl: `prUrl` + `shell.openExternal`). */
  changesOpenPr(ws: string, task: string, repo: string): Promise<void>
  changesOpenTerminal(ws: string, task: string, repo: string): Promise<void>
  taskOpenTerminal(ws: string, task: string): Promise<void>
  /** Copy the absolute scope directory path to the host clipboard. */
  taskCopyPath(ws: string, task: string): Promise<void>
  createSession(
    ref: EnvRef,
    /** The session's repos (repo names); empty for a repo-less draft. */
    repos: string[],
    agent: string,
    prompt: string,
    action: CreateAction,
    mcp: McpSelection[],
    autoAllow: boolean,
    configValues: Record<string, string | boolean>,
    /** What the session is for — executor unless told otherwise. */
    role: SessionRole,
    /** Skills to mount at start (names of this workspace's registry). */
    skills: SkillSelection[],
    /** Egress settings (`internal` + the allow list). Omitted = the defaults:
     *  a normal bridge, everything allowed and logged. */
    network?: SessionNetwork,
    /** How each repo is mounted; omitted ones take the default
     *  (docs/requirements-repo-mounts.md §2). */
    repoModes?: Record<string, RepoMode>
  ): Promise<SessionInfo>
  sessionRun(id: string): Promise<void>
  sessionEnqueue(id: string): Promise<void>
  sessionCancelQueue(id: string): Promise<void>
  /** `images` ride with the draft until it starts (held in memory, not persisted). */
  sessionEditPrompt(id: string, text: string, images?: PromptImage[]): Promise<void>
  /** Rename a session's display title (sidebar/pane header) — cosmetic only. */
  renameSession(id: string, title: string): Promise<void>
  /** Change a draft's settings (agent, repo, mode, MCP, prompt) before it starts. */
  sessionEditDraft(id: string, patch: SessionDraftPatch): Promise<void>
  /** Copy a session into a fresh **draft** of the same task: its role, env,
   *  repos, agent, MCP/git/auto-allow picks, config values and first prompt come
   *  along; nothing runtime-derived does (no container, no chat, no queue slot).
   *  The answer to "this one was configured wrong" — correct the copy, drop the
   *  original. Works whatever state the source is in. */
  sessionDuplicate(id: string): Promise<SessionInfo>
  /** Turn a session that has left draft back into a draft with the same
   *  configuration and title, discarding the run (container, chat, queued
   *  prompts). Answers the new draft — it has a new id; the old one is
   *  deleted. Rejects for a session that is already a draft. */
  sessionRecreate(id: string): Promise<SessionInfo>
  /** Rewind a started, idle session to just before one of the user's messages
   *  (`entryId`): that message and everything after it leave the chat, and the
   *  agent is rewound with it (natively where its adapter can fork, otherwise by
   *  restating the kept conversation). Answers the message's text for the
   *  composer. Files are not reverted. */
  sessionRewind(id: string, entryId: number): Promise<{ text: string }>
  /** Branch a session at one of the user's messages: a new draft of the same
   *  task whose first prompt carries the conversation before it, plus the
   *  message itself. The original is untouched. */
  sessionBranch(id: string, entryId: number): Promise<SessionInfo>
  /** Delete a session: its container is destroyed with it, its chat log removed.
   *  The clone (and any uncommitted work in it) stays. */
  sessionDelete(id: string): Promise<void>
  sessionSnapshot(id: string): Promise<SessionSnapshot | undefined>
  /** What this session's proxy has been seen doing — the blocked attempts the
   *  session pane leads with, and the observed hosts under them
   *  (docs/requirements-mcp-proxy.md §8). Empty, never absent: a session with
   *  no proxy yet has observed nothing, which is an answer. Live updates ride
   *  `proxy-traffic`; this is the pull for a pane that mounted after them. */
  sessionTraffic(id: string): Promise<SessionTraffic>
  sessionPrompt(
    id: string,
    text: string,
    context?: PromptContext[],
    images?: PromptImage[]
  ): Promise<void>
  sessionCancel(id: string): Promise<void>
  sessionStopBackgroundTask(id: string, kind: string, taskId: string): Promise<void>
  sessionSetLiveMcp(id: string, selection: McpSelection[]): Promise<void>
  /** What a started session's repos may change to right now, per repo and
   *  mode, with the reasons for what may not
   *  (docs/requirements-live-session-config.md §6). */
  sessionLiveRepoOptions(id: string): Promise<LiveRepoOptions>
  /** Change a started session's repos and modes between turns: stops its
   *  container; the next wake recreates it with the new mounts (§5). */
  sessionSetLiveRepos(id: string, repos: string[], repoModes: Record<string, RepoMode>): Promise<void>
  /** Empty this session's prompt queue and return what was in it, so the caller
   *  can put the text back in the composer instead of losing it (see
   *  {@link PendingPromptInfo}). */
  sessionClearPending(id: string): Promise<PendingPromptInfo[]>
  /** The same for one queued prompt, by id; undefined if it already ran. */
  sessionCancelPending(id: string, promptId: string): Promise<PendingPromptInfo | undefined>
  sessionSetMode(id: string, modeId: string): Promise<void>
  /** Change a live agent-reported config option (model, effort, fast-mode, …). */
  sessionSetConfigOption(id: string, configId: string, value: string | boolean): Promise<void>
  sessionPermission(id: string, entryId: number, optionId: string): Promise<void>
  /** Ping that the user is active in this session (e.g. typing) — postpones env auto-stop. */
  sessionActivity(id: string): Promise<void>
  /** Reveal `~/.gurt/logs` in the OS file manager (⌘K → "Open logs folder"). */
  openLogsFolder(): Promise<void>
  /** Manual update check (⌘K → "Check for updates"); a no-op outside packaged
   *  builds. Feedback (up to date / error) is a native dialog from main, not
   *  a return value — see `main/update.ts`. A found update downloads and
   *  surfaces through `update-ready`, same as the background poll's. */
  checkForUpdates(): Promise<void>
  /** Downloaded-and-ready update, if any — the pull behind the titlebar's
   *  "update" button for a window that opened after `update-ready` fired. */
  getUpdateStatus(): Promise<{ version: string; deferred: boolean } | null>
  /** Restart into the downloaded update (the sidebar button's click). A no-op
   *  unless an `update-ready` was announced. */
  installUpdate(): Promise<void>
  deferUpdate(wait: boolean): Promise<void>
  getInterruptedSessions(): Promise<InterruptedSession[]>
  resumeInterruptedSession(id: string): Promise<void>
  /** In-memory notification history (oldest first) — empty after a relaunch,
   *  see docs/requirements-notifications.md §6. */
  getNotifications(): Promise<NotificationRecord[]>
  markNotificationRead(id: string): Promise<void>
  markAllRead(): Promise<void>
  /** Per-item dismiss (§4.2) — removes the record instead of just marking it read. */
  dismissNotification(id: string): Promise<void>
  getNotificationPrefs(): Promise<NotificationPrefs>
  setNotificationPrefs(prefs: NotificationPrefs): Promise<void>
  /** User overrides for the global keyboard shortcuts, keyed by action —
   *  an action missing from the stored file uses its built-in default. */
  getHotkeys(): Promise<HotkeyMap>
  setHotkeys(map: HotkeyMap): Promise<void>
  /** Settings → Appearance. Main applies a save at once — native theme,
   *  window background, page zoom — so the renderer only re-reads it. */
  getAppearance(): Promise<Appearance>
  setAppearance(appearance: Appearance): Promise<void>
  /** The retained usage ledger, oldest first — one record per agent turn.
   *  Survives relaunches (unlike the notification ring): it is what puts a
   *  finished session on the dashboard's DONE column and marks its failures. */
  getUsage(): Promise<TurnRecord[]>
  /** Provider-reported plan limits per agent instance, cached and rate-floored
   *  in main. Calling this may poll the network; it never rejects for a failed
   *  poll — the record carries `error` and the previous windows. */
  getPlanUsage(): Promise<Record<string, PlanUsage>>
  /** Current boot-restore progress — the pull for a window that opened after
   *  some `boot-progress` pushes already fired. */
  getBootProgress(): Promise<BootProgress>
  /** State of the machine gurt is running on: whether the `docker` CLI
   *  resolves, whether its daemon answers, and whether the images a first
   *  session needs are already local (docs/requirements-first-run.md §3).
   *  Probed on every call — this is the answer to "why will nothing start",
   *  and a cached one would be worse than none. Never rejects: a failure is a
   *  row, which is the whole point. */
  machineDoctor(): Promise<DoctorReport>
  /** Pull the digest-pinned images a first session needs — the base
   *  image, gurt's node runtime and the session proxy (§5.1). Progress streams over
   *  `provision-log` under the key `machine:prepare`; the call rejects with
   *  the pull's own failure. */
  machinePrepare(): Promise<void>
  /** Create everything a first operator session needs and start it: the
   *  workspace, an `agent-token` credential for the pasted token, an agent
   *  instance linked to it, a task, and an operator-role session on the
   *  bundled env (§6.2). The token is probed first (§7.3) — a provider that
   *  rejects it creates nothing. Returns once the draft exists; the start is
   *  the ordinary run path, so its failure lands on the session as a plain
   *  `startError` rather than a rejection here. */
  firstRunStart(kind: string, token: string): Promise<FirstRunResult>
  /** The same create, entered by signing in instead of pasting a key — the
   *  welcome screen's primary path (docs/requirements-first-run.md §6.1).
   *  Mints an `oauth` credential for the kind's provider
   *  (`AgentManifest.oauthProvider`), runs that provider's browser flow, and on
   *  success creates and starts exactly what {@link firstRunStart} does. A
   *  cancelled or failed sign-in creates nothing; a kind with no sign-in path
   *  is refused rather than sent through a flow its CLI cannot consume. */
  firstRunSignIn(kind: string): Promise<FirstRunResult>
  /** Abort the welcome screen's pending sign-in. The credential it mints is
   *  created host-side, so the renderer has no id to pass to `oauthCancel` —
   *  this is the same cancel, addressed by "the one the welcome screen
   *  started". A no-op when nothing is pending. */
  firstRunCancelSignIn(): Promise<void>
  /** Docker cleanup (Settings → Docker). */
  getGcSettings(): Promise<GcSettings>
  setGcSettings(settings: GcSettings): Promise<void>
  /** Run one collection pass now, whatever `enabled` says. */
  gcRunNow(): Promise<GcResult>
  /** Machine resources (Settings → Machine resources, docs/requirements-docker-resources.md): the broker's
   *  settings, and what it measures, grants and throttles now. */
  getResourceSettings(): Promise<ResourceSettings>
  setResourceSettings(settings: ResourceSettings): Promise<void>
  resourceSnapshot(): Promise<ResourceSnapshot>
  /** When the welcome screen shows itself (docs/requirements-first-run.md
   *  §2.1): `auto` while the store has never produced a session, `always` on
   *  every launch, `never` only through the command palette. `GURT_WELCOME`
   *  overrides the stored value, the way `GURT_LOG` overrides the log level. */
  getWelcomeMode(): Promise<WelcomeMode>
  setWelcomeMode(mode: WelcomeMode): Promise<void>
  /** Bring the host's Docker GUI up — the `start-docker` action of the
   *  daemon row (§3.4). macOS only (`open -a Docker`); a no-op elsewhere,
   *  where the daemon is a system service and gurt does not run `sudo`.
   *  Fire-and-forget: the row's own re-check reports the result. */
  machineStartDocker(): Promise<void>
  /** Masking settings + whether masking can actually run (Settings → Masking,
   *  and the New Session chip's enabled/disabled state). Never polls. */
  getPiiStatus(): Promise<PiiStatus>
  /** Save the masking settings; fetches a newly-picked pattern source and, for
   *  a local presidio backend, brings its sidecar up. Returns the new status. */
  setPiiSettings(settings: PiiSettings): Promise<PiiStatus>
  /** Re-fetch one pattern source at its pinned ref and re-adapt it (§4.1) —
   *  the "check for updates" action. Rejects when the fetch fails. */
  refreshPiiSource(sourceId: string): Promise<PiiStatus>
  /** One session's masking table — the real value behind each `[type:N]` token.
   *  The chat view substitutes from it when its toggle is open; later rows
   *  arrive on `pii-table`. Empty for a session that never masked anything. */
  getPiiTable(sessionId: string): Promise<PiiTable>
  /** The presidio analyzer's live state (docker + /health); null unless presidio
   *  is the engine. The section polls it while an image pulls, builds or starts. */
  getPiiAnalyzer(): Promise<PiiAnalyzerStatus | null>
  /** Recreate the local analyzer sidecar; resolves once it is up or has failed. */
  restartPiiAnalyzer(): Promise<void>
  /** Mask a sample with the active detector, numbered as a fresh session would
   *  be; no session's table is touched. Rejects while masking is off. */
  testPii(text: string): Promise<PiiTestResult>
  /** Create a proactive agent (docs/design-proactive-agents.md): a scope named
   *  `name` holding a template draft, disabled until switched on. Deleted like
   *  any scope (`removeTask`). */
  proactiveCreate(ws: string, name: string): Promise<void>
  /** Clone a proactive agent — schedule, limits and template — switched off, with no runs. Resolves to its name. */
  proactiveDuplicate(ws: string, name: string): Promise<string>
  /** Change a proactive agent's schedule and limits; omitted keys stay. */
  proactiveUpdate(ws: string, name: string, patch: Partial<ProactiveConfig>): Promise<void>
  /** Start a run now, whatever the schedule says; answers its session id.
   *  Refused while a run is going. */
  proactiveRunNow(ws: string, name: string): Promise<string>
  /** Create a watcher (docs/requirements-watchers.md §2): a scope named `name`
   *  holding one draft session of role `watcher`. */
  watcherCreate(ws: string, name: string, opts?: { subscriptions?: string[] }): Promise<void>
  /** Relaunch: a new unstarted watcher with the same settings and start prompt
   *  (docs/requirements-watchers.md §14). Resolves to its name. */
  watcherDuplicate(ws: string, name: string): Promise<string>
  /** Change a watcher's settings; omitted keys stay. Pause is `wakeups: false`. */
  watcherUpdate(ws: string, name: string, patch: Partial<WatcherConfig>): Promise<void>
  /** Start the watcher (the user's approval for its unattended wake turns). */
  watcherStart(ws: string, name: string): Promise<void>
  /** Stop it for good: cancels the turn, drops the wakeup, ends it `stopped`. */
  watcherStop(ws: string, name: string): Promise<void>
  /** Re-arm a finished watcher, optionally with new limits. */
  watcherRearm(ws: string, name: string, patch?: Partial<WatcherConfig>): Promise<void>
  /** Wake it now instead of at the wakeup's time. */
  watcherWakeNow(ws: string, name: string): Promise<void>
  /** Poll the watch at once, without waking the agent. */
  watcherCheckNow(ws: string, name: string): Promise<void>
  /** Withdraw the pending wakeup or the watch. */
  watcherCancelWake(ws: string, name: string): Promise<void>
  /** The composer row's Dismiss (docs/requirements-agent-events.md §8.2): the
   *  pending events are set aside — a queued event wake withdrawn, the
   *  position moved past them. */
  watcherDismissEvents(ws: string, name: string): Promise<void>
  // RPM — review process manager (t3v2 §3.2). Every method takes the executor's id.
  /** The executor's review runs, oldest first. */
  rpmRuns(executor: string): Promise<RunSummary[]>
  /** A run's state; `run` omitted = the last one. */
  rpmState(executor: string, run?: number): Promise<RpmState | undefined>
  /** The executor's review settings (a draft's too). */
  rpmConfig(executor: string): Promise<RpmConfig>
  /** Every executor's RPM switch and last-run status in one read — the scope
   *  rows' review slot. Re-read on the `rpm` event. */
  rpmOverview(): Promise<RpmBrief[]>
  rpmSetConfig(executor: string, patch: RpmConfigPatch): Promise<void>
  /** A draft executor's entry choice — fix or review (requirements-rpm-review-entry §6.4); undefined = fix. */
  rpmEntry(executor: string): Promise<EntryChoice | undefined>
  /** Choose how the draft's review starts; refused for anything but a draft executor. */
  /** `pr`: the PR field's text (a URL or `#123`), stored as typed; main reads the PR once, at the start. */
  rpmSetEntry(executor: string, patch: { start?: 'fix' | 'review'; pr?: string }): Promise<void>
  /** Your verdict on a finding of the live run. */
  rpmVerdict(executor: string, id: string, to: VerdictTo, comment?: string): Promise<void>
  rpmSeverity(executor: string, id: string, to: Severity, comment?: string): Promise<void>
  /** A note for the executor's next message. */
  rpmNote(executor: string, text: string): Promise<void>
  rpmCommand(executor: string, cmd: RpmCommand): Promise<void>
  /** Publish findings of the live run to its pull request as a GitHub review (requirements-rpm-review-entry
   *  §8.2): `must` ones by default, every one not final with `findings: 'open'`. The result is journaled. */
  rpmPublish(executor: string, run: number, opts?: { findings?: 'must' | 'open' }): Promise<void>
  // DPM — delivery process manager (docs/requirements-delivery.md §12). A unit is
  // (workspace, scope, repo); configuration is per executor session.
  /** An executor's delivery settings (a draft's too). */
  dpmConfig(session: string): Promise<DpmConfig>
  /** Refuses auto-merge without a required mark (§3). */
  dpmSetConfig(session: string, patch: DpmConfigPatch): Promise<void>
  /** The scope's deliveries: one per repo that has any. */
  dpmUnits(ws: string, task: string): Promise<UnitView[]>
  /** One delivery of a repo in the scope; `n` omitted = the last one. */
  dpmState(ws: string, task: string, repo: string, n?: number): Promise<DeliveryView | undefined>
  /** Approve the repo's working tree for delivery, or withdraw the approval (§4.1). */
  dpmApprove(ws: string, task: string, repo: string, on: boolean, comment?: string, tree?: string): Promise<void>
  dpmCommand(ws: string, task: string, repo: string, cmd: DpmCommand, comment?: string, n?: number): Promise<void>
  /** The workspace's merge queues and its open deliveries. */
  dpmQueue(ws: string): Promise<QueueView>
  /** Every workspace: the executors with Deliver on and every open delivery in one read — the scope rows'
   *  delivery slot. Re-read on the `dpm` event. */
  dpmOverview(): Promise<DpmOverview>
  /** `item` = `<task>#<n>`. */
  /** `by`: move by that many places from where the item is when main writes the queue (`to` is then ignored). */
  dpmQueueMove(ws: string, repo: string, item: string, to: number, by?: number): Promise<void>
  dpmQueuePause(ws: string, repo: string, paused: boolean): Promise<void>

  /** Catch-up (src/main/catchUp.ts): what Run would start for an executor whose review or delivery was switched
   *  on after its change settled; undefined when nothing waits. Re-read on `rpm`, `dpm` and `session-changed`. */
  catchUpState(sessionId: string): Promise<CatchUpState | undefined>
  /** Run: start that review (or delivery) as if it had been on when the change settled. */
  catchUpRun(sessionId: string): Promise<void>
}

/** What the Run bar of a session offers (`catchUpState`). */
export interface CatchUpState {
  /** A review run opens on the change. */
  review: boolean
  /** A delivery takes the change — after the review's mark when `review` is set. */
  delivery: boolean
}

/**
 * What the operator's admin surface may do with a method
 * (docs/requirements-session-operator.md §3.1):
 *
 *   read  — exposed as an MCP tool on the operator's `gurt` server;
 *   write — exposed the same way once writes land (phase 2 of that document —
 *           until then a `write` annotation is treated as `none`);
 *   none  — never reachable by any tool name, for the reasons its §3.4 groups.
 *
 * The annotation says nothing about the renderer: every method stays on IPC
 * regardless.
 */
export type Exposure = 'read' | 'write' | 'none'

/**
 * Compile-checked to cover `GurtApi` exactly: a missing method fails the
 * `Record` requirement, an extra one fails the `satisfies` excess check — and
 * an *unannotated* method fails it too, which is the point: there is no
 * default exposure. A new API method does not compile until someone decides
 * what the agent may do with it; when that decision is unclear the answer is
 * `none` (the surface fails closed), and widening it later is a one-word diff
 * with a reviewer on it. The full rationale, method by method, is
 * docs/requirements-session-operator.md §13 question 1.
 */
const METHODS = {
  taskFilePath: 'none',
  renameTaskFile: 'none',
  deleteTaskFile: 'none',
  pasteTaskFiles: 'none',
  clipboardFilePaths: 'none',
  listTaskFiles: 'none',
  readTaskFile: 'none',
  readTaskImage: 'none',
  findTaskFile: 'none',
  writeTaskFile: 'none',
  navigateTaskFile: 'none',
  terminalList: 'none',
  terminalEnsure: 'none',
  terminalCreate: 'none',
  terminalSnapshot: 'none',
  terminalWrite: 'none',
  terminalResize: 'none',
  terminalBusy: 'none',
  terminalClose: 'none',
  terminalRename: 'none',
  getTree: 'read', //           scoped host-side to the operator's workspace
  getMcpDefs: 'read',
  getAgents: 'read', //         credential links only; values scrubbed (§8)
  setAgents: 'write', //        wholesale replace
  getAgentConfig: 'read',
  getCredentials: 'read', //    ids, labels, kinds — no values (§5.1)
  setCredentials: 'none', //    §5.1: no write path into the credential store
  addCredential: 'none', //     the same write path, one entry at a time
  deleteCredential: 'none', //  the same write path, one entry at a time
  credentialUsedBy: 'read',
  oauthSignIn: 'none', //       host browser + a credential-store write
  oauthCancel: 'none', //       controls the same host-side flow
  createWorkspace: 'none', //   bootstrap (§10); binds the operator's authority
  removeWorkspace: 'none', //   destroys clones and their uncommitted work
  addRepo: 'write',
  createLocalRepo: 'write', //  addRepo plus the empty bare repo it points at
  publishRepo: 'none', //       creates a repo on an external forge with a credential
  discoverDockerfiles: 'read', //  repo file contents, by the §2.4 exception
  envImageStatus: 'read',
  envBuildImage: 'write',
  updateRepo: 'write',
  removeRepo: 'write',
  addEnv: 'write',
  updateEnv: 'write',
  removeEnv: 'write', //        already blocked while a session runs it
  setDefaultAgent: 'write',
  setDeniedAgents: 'write',
  getMcpServers: 'read',
  addMcpServer: 'write',
  updateMcpServer: 'write',
  removeMcpServer: 'write',
  getEventTopics: 'read',
  addEventTopic: 'write',
  updateEventTopic: 'write',
  removeEventTopic: 'write',
  // Event text may carry what a DM said; until PII masking of event text is
  // settled (docs/requirements-agent-events.md §13) the log is the user's alone.
  getEvents: 'none',
  getSkills: 'read',
  getSkillDoc: 'read',
  addSkill: 'write',
  updateSkill: 'write',
  removeSkill: 'write',
  skillUsedBy: 'read',
  setDefaultSkills: 'write',
  setDefaultEnv: 'write', //    configuring gurt is the point
  savePreset: 'none', //        the user's shortcuts for their own forms
  renamePreset: 'none',
  deletePreset: 'none',
  getBaseImage: 'read',
  setBaseImage: 'none', //      host-wide policy: a user gesture
  reinstallMcpServer: 'write',
  probeMcpServer: 'read', //    narrowed by kind at the host (§6): local kinds by saved id only
  createTask: 'write',
  removeTask: 'none', //        destroys clones holding uncommitted work
  setTaskBranch: 'none',
  renameTask: 'none',
  taskDirtyRepos: 'read',
  setTaskMaxConcurrentSessions: 'write',
  stopContainer: 'none', //     §2.4: does not drive other sessions
  releaseContainer: 'none', //  §2.4
  sessionOpenTerminal: 'none', // host GUI
  getTaskChanges: 'read', //    counts and states, not content
  getFileDiff: 'none', //       repo content (§2.4)
  getCommitDiff: 'none', //     repo content (§2.4)
  getDiffFiles: 'none', //      repo content (§2.4)
  getDiffPair: 'none', //       repo content (§2.4)
  changesCommit: 'none', //     writes to repos and remotes
  changesPush: 'none', //       writes to repos and remotes
  changesUpdateFromMain: 'none',
  changesMergeToMain: 'none', // writes to repos and remotes
  latestProposal: 'none', //    repo content
  changesOpenPr: 'none', //     host browser
  changesOpenTerminal: 'none', // host GUI
  taskOpenTerminal: 'none', // host GUI
  taskCopyPath: 'none', // host clipboard
  createSession: 'none', //     phase 1; §13 question 2
  sessionRun: 'none', //        §2.4: does not start sessions
  sessionEnqueue: 'none', //    §2.4
  sessionCancelQueue: 'none', // §2.4
  sessionEditPrompt: 'none', // §2.4
  renameSession: 'none', //     §2.4
  sessionEditDraft: 'none', //  §2.4
  sessionDuplicate: 'none', //  §2.4
  sessionRecreate: 'none', //   §2.4
  sessionRewind: 'none', //     drives another agent's history
  sessionBranch: 'none', //     §2.4
  sessionDelete: 'none', //     §2.4
  sessionSnapshot: 'read', //   narrowed: state and diagnostics, no chat (§3.2)
  sessionTraffic: 'read', //    blocked hosts — the diagnostic the operator exists for
  sessionPrompt: 'none', //     driving another agent
  sessionStopBackgroundTask: 'none',
  sessionSetLiveMcp: 'none',
  sessionLiveRepoOptions: 'none',
  sessionSetLiveRepos: 'none',
  sessionCancel: 'none', //     driving another agent
  sessionClearPending: 'none',
  sessionCancelPending: 'none',
  sessionSetMode: 'none',
  sessionSetConfigOption: 'none',
  sessionPermission: 'none',
  sessionActivity: 'none',
  openLogsFolder: 'none', //    host GUI
  checkForUpdates: 'none', //   native dialog / update path
  getUpdateStatus: 'none', //   the update path is the user's, not an operator's
  deferUpdate: 'none',
  getInterruptedSessions: 'none',
  resumeInterruptedSession: 'none',
  installUpdate: 'none', //     restarts the app
  getNotifications: 'read', //  scrubbed, scoped to the operator's workspace
  markNotificationRead: 'none', // the user's own read state
  markAllRead: 'none', //       the user's own read state
  dismissNotification: 'none', // the user's own read state
  getNotificationPrefs: 'read',
  setNotificationPrefs: 'write',
  getHotkeys: 'read',
  setHotkeys: 'write',
  getAppearance: 'none', //     how this host's window looks: the user's, not an operator's
  setAppearance: 'none',
  getUsage: 'read',
  getPlanUsage: 'read',
  getBootProgress: 'read',
  machineDoctor: 'read', //     "why will nothing start" — the diagnostic the operator exists for
  machinePrepare: 'none', //    pulls images on the host: a user gesture, not an agent's
  // Creates a credential and a workspace, both of which are `none` on their
  // own (§5.1, §10 of the operator doc) — a method that creates both must not
  // be reachable when neither of its parts is. The annotation says nothing
  // about who *calls* it: the welcome screen does, before any operator exists.
  firstRunStart: 'none',
  firstRunSignIn: 'none', //    the same, plus a host browser window
  firstRunCancelSignIn: 'none', // controls that flow
  getGcSettings: 'none', //   host resource policy, not an operator's
  archiveTask: 'none',
  archiveSession: 'none',
  listArchives: 'none',
  readArchiveSession: 'none',
  restoreArchive: 'none',
  pinArchive: 'none',
  deleteArchive: 'none',
  getArchiveSettings: 'none',
  setArchiveSettings: 'none',
  runArchivePolicy: 'none',
  syncArchiveRead: 'none',
  setGcSettings: 'none', //     host resource policy: a user gesture
  gcRunNow: 'none', //          removes containers and images on the host
  getResourceSettings: 'none', // host resource policy, not an operator's
  setResourceSettings: 'none', // host resource policy: a user gesture
  resourceSnapshot: 'none', //   the host's load and what holds it
  getWelcomeMode: 'read', //    a UI preference, like the hotkeys below
  setWelcomeMode: 'write', //   same
  machineStartDocker: 'none', // host GUI, like `openLogsFolder`
  // Masking is host policy: an operator that could read or lower it could
  // unmask its own seam, and a refresh reaches the network.
  getPiiStatus: 'none',
  setPiiSettings: 'none',
  refreshPiiSource: 'none',
  getPiiTable: 'none', //       reals; the user's own view, never an operator's
  getPiiAnalyzer: 'none',
  restartPiiAnalyzer: 'none', // runs docker on the host
  testPii: 'none', //            echoes reals back, and is how the policy is tuned
  // Proactive agents: not offered to the operator yet — its half of their
  // configuration is a template draft, which it cannot edit (§2.4 of the
  // operator doc); docs/design-proactive-agents.md §9 phase 2.
  proactiveCreate: 'none',
  proactiveDuplicate: 'none',
  proactiveUpdate: 'none',
  proactiveRunNow: 'none',
  // Watchers: the same — reading their state can become `read` later (§14).
  watcherCreate: 'none',
  watcherDuplicate: 'none',
  watcherUpdate: 'none',
  watcherStart: 'none',
  watcherStop: 'none',
  watcherRearm: 'none',
  watcherWakeNow: 'none',
  watcherCheckNow: 'none',
  watcherCancelWake: 'none',
  watcherDismissEvents: 'none',
  // RPM (t3v2 §3.2): reading a run is a diagnostic, everything else is the user's.
  rpmRuns: 'read',
  rpmState: 'read',
  rpmConfig: 'read',
  // Spans every workspace; an operator is scoped to one and reads rpmState.
  rpmOverview: 'none',
  rpmSetConfig: 'none',
  rpmEntry: 'none',
  rpmSetEntry: 'none',
  rpmVerdict: 'none',
  rpmSeverity: 'none',
  rpmNote: 'none',
  rpmCommand: 'none',
  // Posts to GitHub as the user: an outward act, the user's alone.
  rpmPublish: 'none',
  // DPM (docs/requirements-delivery.md §12): the same split as RPM's.
  catchUpState: 'none', // the session pane's Run bar; an operator has no use for it
  catchUpRun: 'none', //  starts a review or a delivery: the user's gesture, like rpmSetConfig
  dpmConfig: 'read',
  dpmSetConfig: 'none',
  dpmUnits: 'read',
  dpmState: 'read',
  dpmApprove: 'none',
  dpmCommand: 'none',
  dpmQueue: 'read',
  // Spans every workspace, like rpmOverview; an operator reads dpmUnits / dpmQueue.
  dpmOverview: 'none',
  dpmQueueMove: 'none',
  dpmQueuePause: 'none'
} as const satisfies Record<keyof GurtApi, Exposure>

/** Runtime method list; `api:<method>` is the IPC channel per entry. */
export const API_METHODS = Object.keys(METHODS) as readonly (keyof GurtApi)[]

/** The annotation at runtime — what the generator, the admin surface and the
 *  acceptance tests read. */
export const METHOD_EXPOSURE: Record<keyof GurtApi, Exposure> = METHODS

/** Methods annotated `read` — the admin surface must bind exactly these
 *  (`Pick<GurtApi, ReadMethod>` in main/adminSurface.ts), so annotating a
 *  method `read` without binding it is a compile error, not a silent gap. */
export type ReadMethod = {
  [K in keyof GurtApi]: (typeof METHODS)[K] extends 'read' ? K : never
}[keyof GurtApi]

/** Methods annotated `write` — phase 2's surface; generated already so the
 *  schema machinery is complete, unreachable until then. */
export type WriteMethod = {
  [K in keyof GurtApi]: (typeof METHODS)[K] extends 'write' ? K : never
}[keyof GurtApi]

/** Push channels main broadcasts to the renderer, with their payloads. */
export interface GurtEvents {
  'archive-progress': DomainEvents['archive.progress']
  'terminal-changed': DomainEvents['terminal.changed']
  'terminal-output': DomainEvents['terminal.output']
  'tree-changed': void
  /** Snapshot without `entries` — timeline deltas ride `session-log`. */
  'session-changed': SessionSnapshot
  'session-log': DomainEvents['session.log']
  'session-turn': DomainEvents['session.turn']
  'provision-log': { key: string; line: string }
  /** One machine-checklist row settled — see `DomainEvents['doctor.row']`. */
  'doctor-row': DoctorRow
  notification: NotificationRecord
  /** A session's pending notifications were marked read by something other
   *  than a panel click (opened from the sidebar, or its `awaiting` cleared)
   *  — mirrors `DomainEvents['notification.read']`. */
  'notification-read': DomainEvents['notification.read']
  /** A turn was filed (or the ledger pruned) — the dashboard refetches. */
  'usage-changed': DomainEvents['usage.changed']
  /** Boot restore progress — the footer's startup bar (see `BootProgress`). */
  'boot-progress': DomainEvents['boot.progress']
  /** An update finished downloading — the titlebar's "update" button appears. */
  'update-ready': { version: string; deferred?: boolean }
  /** One session's observed traffic changed — coalesced in main, so this is a
   *  few per second at worst even under an `npm install`. */
  'proxy-traffic': DomainEvents['proxy.traffic']
  /** A session's masking table gained rows — the whole table. */
  'pii-table': DomainEvents['session.pii']
  /** The local MCP servers a session selected and did not get, with the reason
   *  — the whole set per session, an empty one clearing it. */
  'mcp-fail': DomainEvents['mcp.fail']
  /** macOS reserves ⌘`/⌘⇧` system-wide for window cycling and never delivers
   *  them to a DOM keydown handler — main reclaims them as a hidden menu
   *  accelerator (see `main/menu.ts`) and forwards here instead. 1 = next
   *  workspace, -1 = previous. Renderer-only on other platforms, where the
   *  ordinary keydown listener already catches the combination. */
  'hotkey-cycle-workspace': 1 | -1
  /** The scheme in effect changed — a Settings → Appearance save, or the OS
   *  flipping under `system`. Main resolves it rather than the renderer's
   *  `prefers-color-scheme`, which `nativeTheme.themeSource` does not reach
   *  on Linux. */
  'color-scheme': ColorScheme
  /** An executor's review run changed — `useRpm` re-reads `rpmState`. */
  rpm: DomainEvents['rpm']
  /** A delivery unit changed — re-read `dpmState`, `dpmUnits` or `dpmQueue`. */
  dpm: DomainEvents['dpm']
  /** An event was appended to a workspace's log — re-read `getEvents`; the
   *  orchestrators' pending counts ride `tree-changed` (their `WatcherView.events`). */
  'agent-event': DomainEvents['agent.event']
  /** A workspace's event-topic registry changed — re-read `getEventTopics`. */
  'event-topics': DomainEvents['agent.topics']
}
