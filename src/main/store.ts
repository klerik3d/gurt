import { clientConfigFile } from '../shared/clientConfig'
import { existsSync, readFileSync, promises as fs, readdirSync, type Dirent } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { z } from 'zod'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  BASE_ENV_NAME,
  DEFAULT_BASE_IMAGE,
  legacyRepoMode,
  type AgentConfig,
  type AgentConfigCache,
  type AgentInstance,
  type AgentsFile,
  type EnvConfig,
  type PersistedSession,
  type RepoConfig,
  type SessionInfo,
  type SessionLogRecord,
  type TaskFile,
  type Tree,
  type WorkspaceFile
} from '../shared/types'
import { sanitizeWelcomeMode, type WelcomeMode } from '../shared/doctor'
import { agentDef } from '../shared/agents'
import { defaultAgentConfig } from '../shared/agentConfig'
import { validateEnvConfig } from '../shared/envConfig'
import { branchAfterRename, branchChangeProblem, branchNameProblem, effectiveBranch, scopeDirName, scopeFromDirName, scopeNameConflict, scopeNameProblem } from '../shared/scopeName'
import { normalizeMcpEntry, validateMcpEntry, type McpRegistryEntry } from '../shared/mcp'
import { sanitizeEventTopic, type EventTopic } from '../shared/agentEvents'
import { ARTIFACTS } from '../shared/files'
import {
  SKILL_FILE,
  skillEntries,
  skillNameProblem,
  skillNames,
  validateSkillDoc,
  type SkillEntry
} from '../shared/skills'
import { normalizeGcSettings, type GcSettings } from '../shared/gc'
import { normalizeResourceSettings, type ResourceSettings } from '../shared/resources'
import { cleanHoldPercent, cleanSessionCap } from '../shared/planUsage'
import type { PiiPatternCache, PiiSettings } from '../shared/pii'
import { normalizeRemoteSettings, type RemoteSettings } from '../shared/remote'
import type { TurnRecord } from '../shared/usage'
import type { AimEvent } from '../shared/aim/events'
import { NOTIFICATION_DEFAULTS, type NotificationPrefs } from '../shared/notifications'
import { HOTKEY_DEFAULTS, sanitizeHotkeys, type HotkeyMap } from '../shared/hotkeys'
import { sanitizeAppearance, type Appearance } from '../shared/appearance'
import {
  emptyProactiveState,
  sanitizeProactiveConfig,
  type ProactiveState
} from '../shared/proactive'
import { sanitizeWatcherConfig } from '../shared/watchers'
import {
  PRESET_KINDS,
  presetNameProblem,
  sameName,
  sanitizePresetValues,
  sanitizeWorkspacePresets,
  type Preset,
  type PresetKind
} from '../shared/presets'
import { createLogger } from './log'
import { gurtRoot } from './paths'
import { writeFileDurable, writeJsonDurable } from './durableWrite'
import { keyedChain } from './keyedChain'

const pexecFile = promisify(execFile)

const log = createLogger('store')

/**
 * Recursively remove a directory tree. Node's `fs.rm` walks entries then
 * `rmdir`s each parent; on the deep trees a cloned repo's `node_modules`
 * produces — the container's `npm install` writes into the bind-mounted clone —
 * that races on macOS and throws `ENOTEMPTY` even with `maxRetries`. On POSIX we
 * hand off to `rm -rf`, which does not have this problem. `fs.rm` remains the
 * win32 path and the fallback if spawning `rm` fails.
 */
export async function rmTree(dir: string): Promise<void> {
  if (process.platform !== 'win32') {
    try {
      await pexecFile('/bin/rm', ['-rf', '--', dir])
      return
    } catch {
      // fall through to fs.rm
    }
  }
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

export { gurtRoot }

export const wsDir = (ws: string) => path.join(gurtRoot, ws)
/** A scope name may hold `/` (it is a branch name); its directory is one
 *  segment all the same — see `scopeDirName`. */
export const taskDir = (ws: string, task: string) => path.join(gurtRoot, ws, scopeDirName(task))
export const cloneDir = (ws: string, task: string, repo: string) =>
  path.join(taskDir(ws, task), repo)
/** The scope's shared scratch dir (shared/files.ts `ARTIFACTS`): bound into
 *  every session container of the scope, a root of the file view. Lives and
 *  dies with the scope directory. */
const artifactsDir = (ws: string, task: string) => path.join(taskDir(ws, task), ARTIFACTS)

/** {@link artifactsDir}, created if missing — a bind source has to exist. */
export async function ensureArtifactsDir(ws: string, task: string): Promise<string> {
  const dir = artifactsDir(ws, task)
  await fs.mkdir(dir, { recursive: true })
  return dir
}
/** The workspace's skill registry: one directory per skill, each holding a
 *  `SKILL.md` and whatever supporting files it references
 *  (docs/requirements-skills.md §4.1). A sibling of `workspace.json` — the
 *  registry is workspace data, like repos and envs. */
export const skillsDir = (ws: string) => path.join(gurtRoot, ws, 'skills')
const skillDir = (ws: string, name: string) => path.join(skillsDir(ws), name)

/** Bare storage of the workspace's local repos (`RepoConfig.local`,
 *  docs/requirements-new-projects.md §2): a sibling of `skills/`, and `repos`
 *  is a reserved task name for the same reason `skills` is. */
export const localReposDir = (ws: string) => path.join(gurtRoot, ws, 'repos')
export const localRepoDir = (ws: string, name: string) =>
  path.join(localReposDir(ws), `${name}.git`)

/** Per-session scratch: everything gurt stages for one session's container and
 *  nothing else, removed with the session (`deleteSessionScratch`). Holds the
 *  the materialized skills and the agent history. The `.multirepo` segment
 *  predates them and is kept so existing sessions keep their paths. */
export const sessionScratchDir = (ws: string, task: string, sessionId: string) =>
  path.join(taskDir(ws, task), '.multirepo', sessionId)

/** Where a session's selected skills are copied before its container comes up,
 *  and the source of the read-only bind that delivers them
 *  (docs/requirements-skills.md §5). */
export const sessionSkillsDir = (ws: string, task: string, sessionId: string) =>
  path.join(sessionScratchDir(ws, task, sessionId), 'skills')

/** A sibling of `skills/`: the source of the read-write bind that carries the
 *  agent's own conversation/resume state (`AgentManifest.historyPaths`), one
 *  directory per session, never wiped
 *  (docs/requirements-agent-history.md §5). */
export const sessionHistoryDir = (ws: string, task: string, sessionId: string) =>
  path.join(sessionScratchDir(ws, task, sessionId), 'history')

/** The subdirectory `sessionHistoryDir` holds for one `historyPaths` entry —
 *  the relative path with `/` → `-` and the leading dot dropped, so entries
 *  from different agent homes (`.claude/projects` vs. a future `.gemini/...`)
 *  cannot collide (docs/requirements-agent-history.md §3.1). Shared by the
 *  host-side pre-create below and `linkContainerHistory`'s symlink target —
 *  both must agree on the same slug. */
export const historySlug = (entry: string): string =>
  entry.replace(/^\.+/, '').replace(/\//g, '-')

/**
 * Ensure this session's history directory exists, with one subdirectory per
 * `historyPaths` entry — `mkdir -p`, and never anything else. Unlike
 * `materializeSessionSkills`, this must NOT `rmTree` first: history is the
 * accumulated state the whole feature exists to keep, so ensuring it is
 * idempotent and purely additive (docs/requirements-agent-history.md §4 step
 * 2). Every entry is treated as a directory — phase 1's `historyPaths` are
 * both directories; a future file entry (§3.1) needs its own branch here,
 * left unbuilt since no phase before §10 item 2 needs it.
 */
export async function ensureSessionHistory(
  ws: string,
  task: string,
  sessionId: string,
  historyPaths: readonly string[]
): Promise<void> {
  const dir = sessionHistoryDir(ws, task, sessionId)
  await fs.mkdir(dir, { recursive: true })
  for (const entry of historyPaths) await fs.mkdir(path.join(dir, historySlug(entry)), { recursive: true })
}

/** Whether the agent has written anything into this session's host history
 *  dir: its container carried the history bind, so the conversation
 *  survives a recreation (docs/requirements-live-session-config.md §6). An
 *  absent or empty dir — a container from before the bind existed — says no. */
export async function hasSessionHistory(ws: string, task: string, sessionId: string): Promise<boolean> {
  const dir = sessionHistoryDir(ws, task, sessionId)
  const entries = await fs.readdir(dir).catch(() => [] as string[])
  for (const entry of entries) {
    const inner = await fs.readdir(path.join(dir, entry)).catch(() => [] as string[])
    if (inner.length) return true
  }
  return false
}

/** Path segments gurt itself owns inside the parent dir of each kind — a repo
 *  named `sessions` would collide with the task's session-log dir, etc.
 *  Compared case-insensitively (macOS default FS is case-insensitive). */
const RESERVED_NAMES: Record<string, string[]> = {
  // `ledger` is the AIM journal's directory under the data root (docs/requirements-invocations.md §4).
  workspace: ['agents.json', 'credentials.json', 'agent-config-cache.json', '.archives', 'archive-settings.json', 'ledger'],
  // `dpm-queue.json` is DPM's merge queues of the workspace (docs/requirements-delivery.md §12).
  task: ['workspace.json', 'skills', 'repos', 'dpm-queue.json'],
  // `artifacts` is the scope's shared scratch dir (shared/files.ts ARTIFACTS).
  repo: ['task.json', 'sessions.json', 'review.json', 'sessions', '.multirepo', 'proactive-state.json', 'review-loop.json', 'approvals.json', 'rpm', 'dpm', ARTIFACTS],
  // The base image's virtual env shares the env name space, so a workspace env may not take its name.
  env: [BASE_ENV_NAME]
}

/** Names become path segments on disk, so reject anything that isn't a single,
 *  safe segment. A task name is checked as the segment it is written to — `/`
 *  in it is encoded there — and must also pass {@link validateNewTaskName}
 *  when it is created or renamed to. */
export function validateName(kind: string, name: string): void {
  const n = (kind === 'task' ? scopeDirName(name) : name).trim()
  if (!n) throw new Error(`${kind} name must not be empty`)
  if (n === '.' || n === '..' || /[/\\]/.test(n))
    throw new Error(`${kind} name must not contain "/", "\\", "." or ".."`)
  if (RESERVED_NAMES[kind]?.includes(n.toLowerCase()))
    throw new Error(`"${n}" is reserved — pick another ${kind} name`)
}

/** `JSON.parse`'s `SyntaxError` embeds a snippet of the offending content in
 *  `message` (Node 20+) — unsafe to log here, since a store file may hold
 *  session timeline content the log must never contain. Keep only the name,
 *  code, and — when the message happens to carry one — the numeric position. */
function jsonParseErrCtx(e: unknown): { name: string; code?: string | number; pos?: number } {
  const err = e as { name?: unknown; code?: unknown; message?: unknown }
  const message = typeof err.message === 'string' ? err.message : ''
  const pos = /position (\d+)/.exec(message)
  return {
    name: typeof err.name === 'string' ? err.name : 'Error',
    ...(typeof err.code === 'string' || typeof err.code === 'number' ? { code: err.code } : {}),
    ...(pos ? { pos: Number(pos[1]) } : {})
  }
}

let degraded = false

/** True when a store file failed to parse this run and was quarantined. Boot
 *  paths that delete things on "nothing is known" must not run on that. */
export const storeDegraded = (): boolean => degraded

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T
  } catch (e) {
    // A missing file is the normal "nothing stored yet" path. Anything else is
    // a file we are about to shadow with defaults: move it aside first, so the
    // next write cannot make the loss permanent and the bytes stay for recovery.
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return fallback
    degraded = true
    const quarantine = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`
    try {
      await fs.rename(file, quarantine)
    } catch {
      // Quarantine is best-effort; the degraded flag is what gates the damage.
    }
    log.error('unreadable json — quarantined, using defaults', {
      file,
      quarantine,
      err: jsonParseErrCtx(e)
    })
    return fallback
  }
}

/** Per-file write chain, so overlapping writes finish in order. */
const writeChains = new Map<string, Promise<void>>()

function writeJson(file: string, data: unknown): Promise<void> {
  const prev = writeChains.get(file) ?? Promise.resolve()
  const next = prev.then(() => writeJsonDurable(file, data))
  writeChains.set(
    file,
    next.catch(() => {})
  )
  return next
}

const agentsFile = () => path.join(gurtRoot, 'agents.json')

/**
 * One record of agents.json as it may actually be on disk. This file is written
 * by older gurt versions and hand-edited by users, so nothing here is trusted:
 * every field is optional, and one whose type is wrong degrades to "absent"
 * rather than costing the whole record. `secret`/`oauthToken`/`enabled` are the
 * pre-credentials layout, lifted by `migrateAgentSecrets` and dropped here.
 */
const STORED_AGENT = z.looseObject({
  kind: z.string().optional().catch(undefined),
  label: z.string().optional().catch(undefined),
  credentialId: z.string().optional().catch(undefined),
  secretEnv: z.string().optional().catch(undefined),
  env: z.record(z.string(), z.string()).optional().catch(undefined),
  config: z.record(z.string(), z.unknown()).optional().catch(undefined),
  maxConcurrentSessions: z.number().optional().catch(undefined),
  holdAtPercent: z.number().optional().catch(undefined),
  secret: z.string().optional().catch(undefined),
  oauthToken: z.string().optional().catch(undefined),
  enabled: z.boolean().optional().catch(undefined)
})
export type StoredAgent = z.infer<typeof STORED_AGENT>

/** agents.json itself: an id → record map. Records stay `unknown` so one bad
 *  entry is skipped instead of emptying the registry. */
export const STORED_AGENTS = z.record(z.string(), z.unknown()).catch({})

/**
 * One `workspace.json` MCP registry entry as it may actually be on disk —
 * hand-edited, like agents.json, so nothing is trusted. A malformed field
 * degrades to "absent" (`.catch`) and an entry missing what its kind requires
 * is dropped by `liftMcpServers` rather than emptying the registry.
 *
 * One schema per kind, dispatched on `kind` by hand rather than through a zod
 * discriminated union, because the discriminant is *optional*: a record with no
 * `kind` is an http entry written before the local kinds existed, and reading
 * those unchanged is the whole compatibility promise
 * (docs/requirements-mcp-stdio.md §3.1).
 */
const STORED_MCP_COMMON = {
  id: z.string(),
  label: z.string().optional().catch(undefined),
  credentialId: z.string().optional().catch(undefined)
}

/** A header or env value: text, or a credential link (`McpCredentialRef`). */
const STORED_MCP_VALUE = z.union([
  z.string(),
  z.object({ credentialId: z.string(), prefix: z.string().optional() })
])

const STORED_MCP_HTTP = z.looseObject({
  ...STORED_MCP_COMMON,
  kind: z.literal('http').optional().catch(undefined),
  url: z.string(),
  headers: z
    .array(z.object({ name: z.string(), value: STORED_MCP_VALUE }))
    .optional()
    .catch(undefined)
})

/** The fields the two local kinds share. `env` degrades as a whole: a single
 *  unreadable value makes the map unreadable, and half an environment is worse
 *  than none. `credentialId` + `credentialEnvVar` are the legacy single link,
 *  read so that `normalizeMcpEntry` can fold it into `env`. */
const STORED_MCP_LOCAL = {
  ...STORED_MCP_COMMON,
  args: z.array(z.string()).optional().catch(undefined),
  env: z.record(z.string(), STORED_MCP_VALUE).optional().catch(undefined),
  credentialEnvVar: z.string().optional().catch(undefined)
}

const STORED_MCP_NPM = z.looseObject({
  ...STORED_MCP_LOCAL,
  kind: z.literal('npm'),
  package: z.string(),
  version: z.string().optional().catch(undefined)
})

const STORED_MCP_COMMAND = z.looseObject({
  ...STORED_MCP_LOCAL,
  kind: z.literal('command'),
  command: z.string(),
  cwd: z.string().optional().catch(undefined)
})

/** The `mcpServers` array itself: entries stay `unknown` so one bad record is
 *  skipped, and a non-array (or absent) field reads as "no registry". */
const STORED_MCP_SERVERS = z.array(z.unknown()).catch([])

/** Lift one stored record, or nothing when it is not a readable entry of any
 *  kind. An unknown `kind` is dropped rather than read as http: a record whose
 *  transport this build does not understand must not be spawned or called. */
function liftMcpServer(record: unknown): McpRegistryEntry | undefined {
  const kind = (record as { kind?: unknown } | null)?.kind ?? 'http'
  if (kind === 'npm') {
    const parsed = STORED_MCP_NPM.safeParse(record)
    if (!parsed.success || !parsed.data.package) return undefined
    return normalizeMcpEntry(parsed.data)
  }
  if (kind === 'command') {
    const parsed = STORED_MCP_COMMAND.safeParse(record)
    if (!parsed.success || !parsed.data.command) return undefined
    return normalizeMcpEntry(parsed.data)
  }
  if (kind !== 'http') return undefined
  const parsed = STORED_MCP_HTTP.safeParse(record)
  if (!parsed.success || !parsed.data.url) return undefined
  return normalizeMcpEntry(parsed.data)
}

/** Lift the stored array into entries, dropping records that are not one. */
function liftMcpServers(raw: unknown): McpRegistryEntry[] {
  const out: McpRegistryEntry[] = []
  const seen = new Set<string>()
  for (const record of STORED_MCP_SERVERS.parse(raw)) {
    const entry = liftMcpServer(record)
    // A duplicate id would make `mcpServers` ambiguous for every consumer; the
    // first one wins, exactly as `mcpEntries` resolves it.
    if (!entry || !entry.id || seen.has(entry.id)) continue
    seen.add(entry.id)
    out.push(entry)
  }
  return out
}

/**
 * Lift one stored record into an agent instance, or nothing when it is not one.
 * Current format carries its own `kind`; the legacy per-kind format keyed each
 * entry by the kind id, which is the fallback. Shared with the credential
 * migration so both readers agree on what a record means.
 */
export function liftAgent(id: string, raw: unknown): { data: StoredAgent; instance: AgentInstance } | undefined {
  const parsed = STORED_AGENT.safeParse(raw)
  if (!parsed.success) return undefined
  const a = parsed.data
  const kind = a.kind ?? (agentDef(id) ? id : undefined)
  if (!kind) return undefined
  const cap = cleanSessionCap(a.maxConcurrentSessions)
  const holdAt = cleanHoldPercent(a.holdAtPercent)
  return {
    data: a,
    instance: {
      kind,
      label: a.label || agentDef(kind)?.label || kind,
      ...(a.credentialId ? { credentialId: a.credentialId } : {}),
      ...(a.secretEnv ? { secretEnv: a.secretEnv } : {}),
      ...(a.env ? { env: a.env } : {}),
      ...(a.config ? { config: a.config } : {}),
      ...(cap ? { maxConcurrentSessions: cap } : {}),
      ...(holdAt !== undefined ? { holdAtPercent: holdAt } : {})
    }
  }
}

export async function getAgents(): Promise<AgentsFile> {
  const raw = STORED_AGENTS.parse(await readJson<unknown>(agentsFile(), {}))
  const agents: AgentsFile = {}
  for (const [id, a] of Object.entries(raw)) {
    // Inline secrets and the `enabled` flag are dropped here — the on-disk
    // migration (migrateAgentSecrets) moves secrets into credentials before
    // this runs.
    const lifted = liftAgent(id, a)
    if (lifted) agents[id] = lifted.instance
  }
  return agents
}

export async function setAgents(agents: AgentsFile): Promise<void> {
  for (const agent of Object.values(agents)) clientConfigFile(agent.kind, agent.config)
  await writeJson(agentsFile(), cleanAgentLimits(agents))
  await journal('agents: registry replaced', 'setAgents', 'agents')
}

/** The registry as written: a client's limits coerced the way `liftAgent`
 *  reads them back, and dropped when they say "default" — so the file holds
 *  only what the user actually set. */
function cleanAgentLimits(agents: AgentsFile): AgentsFile {
  const out: AgentsFile = {}
  for (const [id, a] of Object.entries(agents)) {
    const { maxConcurrentSessions, holdAtPercent, ...rest } = a
    const cap = cleanSessionCap(maxConcurrentSessions)
    const holdAt = cleanHoldPercent(holdAtPercent)
    out[id] = {
      ...rest,
      ...(cap ? { maxConcurrentSessions: cap } : {}),
      ...(holdAt !== undefined ? { holdAtPercent: holdAt } : {})
    }
  }
  return out
}

/** Per-key promise chain (keyedChain.ts) for read-modify-write cycles on one
 *  JSON file — two overlapping mutations would otherwise both read, then
 *  last-write-wins away one of them. */
const chained = keyedChain()

// --- config journal: ~/.gurt is a git repository ----------------------------
// docs/requirements-session-operator.md §7. Every config mutation auto-commits
// from here, after its write succeeded; the journal is a record, not a gate —
// a failure (missing git binary, deleted .git, stale lock) is logged and the
// user's edit stands.

/**
 * Allow-list ignore: adding a file to the journal is a decision, not an
 * oversight. In: agents.json, every workspace.json, every workspace's skills/
 * tree (which can never be a task directory — `skills` is a reserved task
 * name above, and that reservation is a dependency of this file, not a
 * naming nicety). Out, each for a stated reason in §7: credentials.json
 * (secrets never enter a git history), runtime state and derived artifacts
 * (sessions, logs, caches), and the clones (git repositories
 * themselves, excluded by construction).
 */
const JOURNAL_GITIGNORE = `/*
!/.gitignore
!/agents.json
!/*/
/*/*
!/*/workspace.json
!/*/skills/
`

/** Who performed the mutation being journaled — lands in the commit author, so
 *  `git log --author=operator` answers "what has the agent done to my setup"
 *  whether or not gurt is running (§7). */
interface JournalActor {
  kind: 'ui' | 'operator'
  /** Operator session id — rides in the author's address. */
  id?: string
  /** Set only by an operator's `apply_held` after the user confirmed it: the
   *  timeline entry that recorded the answer, written as a `Confirmed:`
   *  trailer — the paired record §4.4(c)'s journal replay looks for. */
  confirmation?: string
}

/** Synchronous observers of config mutations, called with the same op and
 *  entity the journal records — before the commit, and whether or not the
 *  commit lands. The operator's held fragments listen here: §4.3 drops one
 *  the moment its entity changes again, whoever changed it. */
const mutationListeners = new Set<(op: string, entity: string) => void>()

export function onConfigMutation(fn: (op: string, entity: string) => void): () => void {
  mutationListeners.add(fn)
  return () => mutationListeners.delete(fn)
}

const journalActor = new AsyncLocalStorage<JournalActor>()

/** Run `fn` with its journal commits attributed to `actor` instead of the
 *  default `gurt-ui`. Context-based rather than a parameter on every mutator,
 *  so the write paths stay identical for both callers. */
export function withJournalActor<T>(actor: JournalActor, fn: () => Promise<T>): Promise<T> {
  return journalActor.run(actor, fn)
}

/** git against the journal repo. Never inherits identity or signing from the
 *  user's config — a machine-written journal must commit the same way on
 *  every machine, hooks and gpg included. */
function journalGit(args: string[]): Promise<{ stdout: string }> {
  return pexecFile(
    'git',
    ['-C', gurtRoot, '-c', 'user.name=gurt', '-c', 'user.email=journal@gurt.local', '-c', 'commit.gpgsign=false', ...args],
    { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }
  )
}

async function ensureJournalRepo(): Promise<void> {
  if (!existsSync(path.join(gurtRoot, '.git'))) {
    await fs.mkdir(gurtRoot, { recursive: true })
    await journalGit(['init', '-q'])
  }
  // The ignore file is part of the design (§7) — restore it when missing, but
  // never overwrite one the user edited.
  const ignore = path.join(gurtRoot, '.gitignore')
  if (!existsSync(ignore)) await fs.writeFile(ignore, JOURNAL_GITIGNORE)
}

/**
 * Record one config mutation as a journal commit: subject line for humans, the
 * op and entity as trailers for `git log --grep`, the actor in the author.
 * Serialized on its own chain (git shares one index) and never throws — see
 * the section comment. A mutation that changed no tracked bytes (a same-value
 * save) commits nothing.
 */
export function journal(subject: string, op: string, entity: string): Promise<void> {
  const actor: JournalActor = journalActor.getStore() ?? { kind: 'ui' }
  for (const fn of mutationListeners) {
    try {
      fn(op, entity)
    } catch (e) {
      log.warn('journal.fail', { op, entity, err: e })
    }
  }
  return chained('journal', async () => {
    try {
      await ensureJournalRepo()
      await journalGit(['add', '-A'])
      const dirty = await journalGit(['diff', '--cached', '--quiet']).then(
        () => false,
        () => true
      )
      if (!dirty) return
      const author =
        actor.kind === 'operator'
          ? `gurt-operator <${actor.id ?? 'operator'}@gurt.local>`
          : 'gurt-ui <user@gurt.local>'
      await journalGit([
        'commit', '-q', '--no-verify',
        '--author', author,
        '-m', subject,
        '-m',
        `Op: ${op}\nEntity: ${entity}` +
          (actor.confirmation ? `\nConfirmed: ${actor.confirmation}` : '')
      ])
    } catch (e) {
      // The journal is a record, not a gate: the write already stands.
      log.warn('journal.fail', { op, entity, err: e })
    }
  })
}

const agentConfigFile = () => path.join(gurtRoot, 'agent-config-cache.json')

/** The whole per-agent config cache (empty object when the file is absent). */
export async function getAgentConfigs(): Promise<AgentConfigCache> {
  return readJson<AgentConfigCache>(agentConfigFile(), {})
}

/**
 * Cached config for one agent instance, or its kind's hardcoded default when the
 * cache has no entry yet. Pure read: the default is NOT written back — it stays
 * deterministic in code, so improving `defaultAgentConfig` reaches every
 * not-yet-run agent immediately instead of being shadowed by a stale on-disk
 * seed. The cache file only ever holds configs a live session actually reported.
 */
export async function getAgentConfig(agentId: string): Promise<AgentConfig> {
  const cache = await getAgentConfigs()
  const hit = cache[agentId]
  if (hit) return hit
  const agents = await getAgents()
  return defaultAgentConfig(agents[agentId]?.kind ?? agentId)
}

export function setAgentConfig(agentId: string, cfg: AgentConfig): Promise<void> {
  // Serialized: two sessions starting at once each cache their own agent's
  // config, and unchained read-modify-writes would drop one of the entries.
  return chained('agent-config', async () => {
    const cache = await getAgentConfigs()
    cache[agentId] = cfg
    await writeJson(agentConfigFile(), cache)
  })
}

const notificationsFile = () => path.join(gurtRoot, 'notifications.json')

/** A missing key (fresh install, or a type added later) falls back to its
 *  default — tolerates a partial file the same way `getAgents` does. */
export async function getNotificationPrefs(): Promise<NotificationPrefs> {
  const raw = await readJson<Partial<NotificationPrefs>>(notificationsFile(), {})
  const prefs = {} as NotificationPrefs
  for (const type of Object.keys(NOTIFICATION_DEFAULTS) as (keyof NotificationPrefs)[])
    prefs[type] = { ...NOTIFICATION_DEFAULTS[type], ...raw[type] }
  return prefs
}

export async function setNotificationPrefs(prefs: NotificationPrefs): Promise<void> {
  await writeJson(notificationsFile(), prefs)
}

const welcomeFile = () => path.join(gurtRoot, 'welcome.json')

/**
 * When the welcome screen shows itself (docs/requirements-first-run.md §2.1).
 *
 * `GURT_WELCOME` overrides the stored value, the way `GURT_LOG` overrides the
 * log level: it is what a smoke sets to reach the screen without emptying the
 * store, and what a demo machine can export without editing a file. An
 * unrecognized value in either place degrades to the default rather than to a
 * screen that never appears.
 */
export async function getWelcomeMode(): Promise<WelcomeMode> {
  const override = process.env['GURT_WELCOME']
  if (override) return sanitizeWelcomeMode(override.trim().toLowerCase())
  const raw = await readJson<{ mode?: unknown }>(welcomeFile(), {})
  return sanitizeWelcomeMode(raw.mode)
}

export async function setWelcomeMode(mode: WelcomeMode): Promise<void> {
  await writeJson(welcomeFile(), { mode: sanitizeWelcomeMode(mode) })
}

const gcFile = () => path.join(gurtRoot, 'gc.json')

export async function getGcSettings(): Promise<GcSettings> {
  return normalizeGcSettings(await readJson<unknown>(gcFile(), {}))
}

export async function setGcSettings(settings: GcSettings): Promise<void> {
  await writeJson(gcFile(), settings)
}

const resourcesFile = () => path.join(gurtRoot, 'resources.json')

/** The resource broker's settings (docs/requirements-docker-resources.md). */
export async function getResourceSettings(): Promise<ResourceSettings> {
  return normalizeResourceSettings(await readJson<unknown>(resourcesFile(), {}))
}

export async function setResourceSettings(settings: ResourceSettings): Promise<void> {
  await writeJson(resourcesFile(), settings)
}

/** The broker's own state files beside its settings: `resource-throttle.json`
 *  (limits gurt set, with the ones they replaced) and `resource-history.json`
 *  (peaks of past checks per repo). Read untrusted; the caller validates. */
export function readResourceState<T>(name: 'throttle' | 'history', fallback: T): Promise<T> {
  return readJson<T>(path.join(gurtRoot, `resource-${name}.json`), fallback)
}

export function writeResourceState(name: 'throttle' | 'history', data: unknown): Promise<void> {
  return writeJson(path.join(gurtRoot, `resource-${name}.json`), data)
}

const imagesFile = () => path.join(gurtRoot, 'images.json')

/** The base image: the app-level setting, else the pinned default. */
export async function getBaseImage(): Promise<string> {
  const raw = await readJson<{ baseImage?: unknown }>(imagesFile(), {})
  return typeof raw.baseImage === 'string' && raw.baseImage.trim()
    ? raw.baseImage.trim()
    : DEFAULT_BASE_IMAGE
}

/** `undefined` (or blank) restores the default. */
export async function setBaseImage(image: string | undefined): Promise<void> {
  const v = image?.trim()
  await writeJson(imagesFile(), v && v !== DEFAULT_BASE_IMAGE ? { baseImage: v } : {})
}

const remoteFile = () => path.join(gurtRoot, 'remote.json')

/** Remote access (docs/requirements-remote-access.md §10); a missing file is
 *  the defaults — off. */
export async function getRemoteSettings(): Promise<RemoteSettings> {
  return normalizeRemoteSettings(await readJson<unknown>(remoteFile(), {}))
}

export async function setRemoteSettings(settings: RemoteSettings): Promise<void> {
  await writeJson(remoteFile(), normalizeRemoteSettings(settings))
}

const hotkeysFile = () => path.join(gurtRoot, 'hotkeys.json')

/** A missing/partial file (fresh install, or an action added later) falls
 *  back per-action to the built-in default, the same tolerance as
 *  `getNotificationPrefs`. */
export async function getHotkeys(): Promise<HotkeyMap> {
  const raw = await readJson<Partial<HotkeyMap>>(hotkeysFile(), {})
  return sanitizeHotkeys(raw, HOTKEY_DEFAULTS)
}

export async function setHotkeys(map: HotkeyMap): Promise<void> {
  await writeJson(hotkeysFile(), map)
}

const appearanceFile = () => path.join(gurtRoot, 'appearance.json')

/** Settings → Appearance; a missing or garbled field is its default. */
export async function getAppearance(): Promise<Appearance> {
  return sanitizeAppearance(await readJson<unknown>(appearanceFile(), {}))
}

export async function setAppearance(appearance: Appearance): Promise<void> {
  await writeJson(appearanceFile(), sanitizeAppearance(appearance))
}

// --- PII masking: settings + the fetched pattern cache (§4.1/§5.1) ----------

const piiFile = () => path.join(gurtRoot, 'pii.json')
const piiPatternsDir = () => path.join(gurtRoot, 'pii-patterns')
const piiPatternFile = (source: string) => path.join(piiPatternsDir(), `${source}.json`)

/** Masking settings; `{}` (nothing selected) is the honest "off" default. */
export async function getPiiSettings(): Promise<PiiSettings> {
  const raw = await readJson<PiiSettings>(piiFile(), {})
  return raw && typeof raw === 'object' ? raw : {}
}

export async function setPiiSettings(settings: PiiSettings): Promise<void> {
  await writeJson(piiFile(), settings)
}

/**
 * Every cached pattern set on disk, by source id. Read once at boot: the
 * network is only touched on first selection or an explicit refresh (§4.1), so
 * this is what the built-in detector actually runs on.
 */
export async function readPiiPatterns(): Promise<Record<string, PiiPatternCache>> {
  const out: Record<string, PiiPatternCache> = {}
  for (const entry of await fs.readdir(piiPatternsDir(), { withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const cache = await readJson<PiiPatternCache | null>(piiPatternFile(entry.name.slice(0, -5)), null)
    if (cache?.source && Array.isArray(cache.patterns)) out[cache.source] = cache
  }
  return out
}

export async function writePiiPatterns(cache: PiiPatternCache): Promise<void> {
  await writeJson(piiPatternFile(cache.source), cache)
}

export async function createWorkspace(name: string): Promise<void> {
  validateName('workspace', name)
  const file = path.join(wsDir(name), 'workspace.json')
  if (existsSync(file)) throw new Error(`workspace "${name}" already exists`)
  await writeJson(file, { repos: [], envs: [] } satisfies WorkspaceFile)
  await journal(`workspace "${name}": created`, 'createWorkspace', name)
}

/** Read workspace.json. Absent stays absent: an untouched file is not rewritten
 *  with an empty array just because it was read (§3.1 — `getWorkspace` stays
 *  tolerant). */
export async function getWorkspace(ws: string): Promise<WorkspaceFile> {
  const file = path.join(wsDir(ws), 'workspace.json')
  const raw = await readJson<Partial<WorkspaceFile> | null>(file, null)
  if (!raw) return { repos: [], envs: [] }
  const repos: RepoConfig[] = (raw.repos ?? []).map(({ name, url, credentialId, local, check }) => {
    return {
      name,
      url,
      ...(credentialId ? { credentialId } : {}),
      ...(local === true ? { local } : {}),
      // Read through the same whitelist as every other field, or the next edit
      // of the workspace would drop it. Anything else a repo record carries (a
      // removed field) is dropped here and leaves the disk at the next write.
      ...(typeof check === 'string' && check.trim() ? { check: check.trim() } : {})
    }
  })
  const envs: EnvConfig[] = Array.isArray(raw.envs) ? raw.envs : []
  const migrated = !Array.isArray(raw.envs)
  // Hand-edited like everything else here: a wrong-typed value degrades to
  // "absent" rather than throwing.
  const mcpServers = raw.mcpServers === undefined ? undefined : liftMcpServers(raw.mcpServers)
  const defaultAgent = typeof raw.defaultAgent === 'string' ? raw.defaultAgent : undefined
  const deniedAgents = Array.isArray(raw.deniedAgents)
    ? raw.deniedAgents.filter((a): a is string => typeof a === 'string')
    : undefined
  const defaultSkills = Array.isArray(raw.defaultSkills)
    ? raw.defaultSkills.filter((n): n is string => typeof n === 'string')
    : undefined
  const defaultEnv = typeof raw.defaultEnv === 'string' ? raw.defaultEnv : undefined
  const presets = sanitizeWorkspacePresets(raw.presets)
  const eventTopics = raw.eventTopics === undefined ? undefined : liftEventTopics(raw.eventTopics)
  const data: WorkspaceFile = {
    repos,
    envs,
    ...(mcpServers ? { mcpServers } : {}),
    ...(defaultAgent ? { defaultAgent } : {}),
    ...(deniedAgents?.length ? { deniedAgents } : {}),
    ...(defaultSkills?.length ? { defaultSkills } : {}),
    ...(defaultEnv ? { defaultEnv } : {}),
    ...(presets ? { presets } : {}),
    ...(eventTopics?.length ? { eventTopics } : {})
  }
  if (migrated) await saveWorkspace(ws, data)
  return data
}

/** Names of every workspace on disk (a dir under gurtRoot with a workspace.json). */
export async function listWorkspaces(): Promise<string[]> {
  const out: string[] = []
  for (const entry of await fs.readdir(gurtRoot, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory() && existsSync(path.join(wsDir(entry.name), 'workspace.json')))
      out.push(entry.name)
  }
  return out
}

async function saveWorkspace(ws: string, data: WorkspaceFile): Promise<void> {
  await writeJson(path.join(wsDir(ws), 'workspace.json'), data)
}

/** Serialize one workspace.json read-modify-write against its siblings — every
 *  mutator below goes through this, so concurrent IPC calls cannot lose each
 *  other's edits. Reads (`getWorkspace`) stay unchained. */
function editWorkspace<T>(ws: string, fn: () => Promise<T>): Promise<T> {
  return chained(`workspace:${ws}`, fn)
}

export function addRepo(ws: string, repo: RepoConfig): Promise<void> {
  return editWorkspace(ws, async () => {
    validateName('repo', repo.name)
    // `local` is gurt's own claim on the storage, never a caller's: it is only
    // accepted for the bare repo `createLocalRepo` has just made at its fixed
    // path — what `removeRepo` will later delete has to be gurt's to delete.
    if (repo.local && (repo.url !== localRepoDir(ws, repo.name) || !existsSync(repo.url)))
      throw new Error(`repo "${repo.name}": only gurt creates local repos — use createLocalRepo`)
    const data = await getWorkspace(ws)
    if (data.repos.some((r) => r.name === repo.name))
      throw new Error(`repo "${repo.name}" already exists in "${ws}"`)
    data.repos.push(repo)
    await saveWorkspace(ws, data)
    await journal(`repo "${repo.name}": added`, 'addRepo', `${ws}/repo/${repo.name}`)
  })
}

export function updateRepo(ws: string, repo: RepoConfig): Promise<void> {
  return editWorkspace(ws, async () => {
    const data = await getWorkspace(ws)
    const i = data.repos.findIndex((r) => r.name === repo.name)
    const prev = data.repos[i]
    if (!prev) throw new Error(`repo "${repo.name}" not found in "${ws}"`)
    // A local repo's url is its storage path and the flag is gurt's: an edit
    // keeps both whatever it sends (the form has no field for either), and no
    // edit can make an ordinary repo local. Publishing is the one way out of
    // local, and it does not come through here.
    const { local: _local, ...rest } = repo
    data.repos[i] = prev.local ? { ...rest, url: prev.url, local: true } : rest
    await saveWorkspace(ws, data)
    await journal(`repo "${repo.name}": updated`, 'updateRepo', `${ws}/repo/${repo.name}`)
  })
}

/**
 * The one way out of `local` (docs/requirements-new-projects.md §6): the entry
 * takes its forge url and credential and drops the flag. `updateRepo` refuses
 * to do this on purpose — only the publish flow, which has just pushed the
 * whole history there, may say the repo now lives on the forge.
 */
export function markRepoPublished(
  ws: string,
  name: string,
  url: string,
  credentialId: string
): Promise<void> {
  return editWorkspace(ws, async () => {
    const data = await getWorkspace(ws)
    const i = data.repos.findIndex((r) => r.name === name)
    if (!data.repos[i]?.local) throw new Error(`repo "${name}" is not a local repo in "${ws}"`)
    data.repos[i] = { name, url, credentialId }
    await saveWorkspace(ws, data)
    await journal(`repo "${name}": published`, 'publishRepo', `${ws}/repo/${name}`)
  })
}

/** Task names holding a clone of this repo — the work that would be destroyed. */
export async function tasksUsingRepo(ws: string, repo: string): Promise<string[]> {
  const used: string[] = []
  for (const task of await listTasks(ws))
    if ((await taskClones(ws, task)).includes(repo)) used.push(task)
  return used
}

/** Task names with a session that runs this env definition. */
async function tasksUsingEnv(ws: string, env: string): Promise<string[]> {
  const used: string[] = []
  for (const task of await listTasks(ws)) {
    const sessions = await readJson<PersistedSession[]>(sessionsFile(ws, task), [])
    if (sessions.some((s) => s.info.env === env)) used.push(task)
  }
  return used
}

/**
 * Env definitions that name this repo as their default (`EnvConfig.repo`) — the
 * reverse of the only link the registry stores, since an env points at a repo
 * and never the other way round. Two readers, one rule: deleting a repo an env
 * still claims is refused here, and `create_session` resolves a drafted
 * session's container through it (sessions.ts `resolveDraftEnv`).
 */
export const envsDefaultingToRepo = (data: WorkspaceFile, repo: string): string[] =>
  data.envs.filter((e) => e.repo === repo).map((e) => e.name)

export function removeRepo(ws: string, repo: string): Promise<void> {
  return editWorkspace(ws, async () => {
    const data = await getWorkspace(ws)
    const defaultOf = envsDefaultingToRepo(data, repo)
    if (defaultOf.length)
      throw new Error(
        `repo "${repo}" is the default of env(s): ${defaultOf.join(', ')} — change those first`
      )
    const used = await tasksUsingRepo(ws, repo)
    if (used.length)
      throw new Error(`repo "${repo}" has a clone in task(s): ${used.join(', ')} — delete those tasks first`)
    const local = data.repos.find((r) => r.name === repo)?.local
    data.repos = data.repos.filter((r) => r.name !== repo)
    await saveWorkspace(ws, data)
    // A local repo's bare storage goes with it — it is gurt's, and nothing else
    // would ever find it again. No clone of it survives (refused above).
    if (local) await rmTree(localRepoDir(ws, repo))
    await journal(`repo "${repo}": removed`, 'removeRepo', `${ws}/repo/${repo}`)
  })
}

// --- env definitions (workspace registry) -------------------------------

export function addEnv(ws: string, env: EnvConfig): Promise<void> {
  return editWorkspace(ws, async () => {
    validateName('env', env.name)
    const invalid = validateEnvConfig(env)
    if (invalid) throw new Error(`env "${env.name}": ${invalid}`)
    const data = await getWorkspace(ws)
    if (data.envs.some((e) => e.name === env.name))
      throw new Error(`env "${env.name}" already exists in "${ws}"`)
    data.envs.push(env)
    await saveWorkspace(ws, data)
    await journal(`env "${env.name}": added`, 'addEnv', `${ws}/env/${env.name}`)
  })
}

/** Update an env definition. The name is immutable — it only matches an
 *  existing env; renaming is not supported. */
export function updateEnv(ws: string, env: EnvConfig): Promise<void> {
  return editWorkspace(ws, async () => {
    const invalid = validateEnvConfig(env)
    if (invalid) throw new Error(`env "${env.name}": ${invalid}`)
    const data = await getWorkspace(ws)
    const i = data.envs.findIndex((e) => e.name === env.name)
    if (i < 0) throw new Error(`env "${env.name}" not found in "${ws}"`)
    data.envs[i] = env
    await saveWorkspace(ws, data)
    await journal(`env "${env.name}": updated`, 'updateEnv', `${ws}/env/${env.name}`)
  })
}

export function removeEnv(ws: string, name: string): Promise<void> {
  return editWorkspace(ws, async () => {
    const used = await tasksUsingEnv(ws, name)
    if (used.length)
      throw new Error(
        `env "${name}" is used by session(s) in task(s): ${used.join(', ')} — delete those first`
      )
    const data = await getWorkspace(ws)
    data.envs = data.envs.filter((e) => e.name !== name)
    await saveWorkspace(ws, data)
    await journal(`env "${name}": removed`, 'removeEnv', `${ws}/env/${name}`)
  })
}

// --- per-workspace agent policy: default agent + deny-list -----------------

/** Set (or clear, passing `undefined`) the workspace's default agent — used to
 *  resolve a session created here without an explicit `agent` (sessions.ts
 *  `createAgentDraft`, ipc.ts `createSession`). Rejected if the id is on the
 *  workspace's own deny-list — a default that is itself denied could never
 *  actually be used. */
export function setDefaultAgent(ws: string, agentId: string | undefined): Promise<void> {
  return editWorkspace(ws, async () => {
    const data = await getWorkspace(ws)
    if (agentId && data.deniedAgents?.includes(agentId))
      throw new Error(`agent "${agentId}" is denied in "${ws}" — allow it first`)
    if (agentId) data.defaultAgent = agentId
    else delete data.defaultAgent
    await saveWorkspace(ws, data)
    await journal(
      `workspace "${ws}": default agent ${agentId ? `set to "${agentId}"` : 'cleared'}`,
      'setDefaultAgent',
      ws
    )
  })
}

/** Replace the workspace's agent deny-list wholesale (empty = deny nothing).
 *  Rejected if it would deny the workspace's own default agent — clear the
 *  default first, so a workspace never ends up defaulting to an agent no
 *  session of it may use. */
export function setDeniedAgents(ws: string, agentIds: string[]): Promise<void> {
  return editWorkspace(ws, async () => {
    const data = await getWorkspace(ws)
    if (data.defaultAgent && agentIds.includes(data.defaultAgent))
      throw new Error(`"${data.defaultAgent}" is this workspace's default agent — change that first`)
    if (agentIds.length) data.deniedAgents = agentIds
    else delete data.deniedAgents
    await saveWorkspace(ws, data)
    await journal(`workspace "${ws}": agent deny-list updated`, 'setDeniedAgents', ws)
  })
}

/**
 * Make one of the workspace's envs the default for new sessions, or back to
 * the base image (`undefined`). Rejects a name the registry does not hold: a
 * default nothing resolves to would fail every new session.
 */
export function setDefaultEnv(ws: string, env: string | undefined): Promise<void> {
  return editWorkspace(ws, async () => {
    const data = await getWorkspace(ws)
    if (env !== undefined && !data.envs.some((e) => e.name === env))
      throw new Error(`env "${env}" is not registered in "${ws}"`)
    if (env) data.defaultEnv = env
    else delete data.defaultEnv
    await saveWorkspace(ws, data)
    await journal(
      `workspace "${ws}": default env ${env ? `set to "${env}"` : 'reset to the base image'}`,
      'setDefaultEnv',
      ws
    )
  })
}

// --- settings presets (shared/presets.ts) -----------------------------------------

function checkPresetKind(kind: PresetKind): void {
  if (!PRESET_KINDS.includes(kind)) throw new Error(`unknown preset kind "${String(kind)}"`)
}

function presetList(data: WorkspaceFile, kind: PresetKind): Preset<unknown>[] {
  return [...((data.presets?.[kind] ?? []) as Preset<unknown>[])]
}

function putPresetList(data: WorkspaceFile, kind: PresetKind, list: Preset<unknown>[]): void {
  const next: Record<string, unknown> = { ...data.presets }
  if (list.length) next[kind] = list
  else delete next[kind]
  if (Object.keys(next).length) data.presets = next
  else delete data.presets
}

/** Save a preset under a name: a new name goes last, a taken one (any case) is
 *  replaced in place and takes the spelling given. The values are sanitized to
 *  the fields that kind knows. */
export async function savePreset(ws: string, kind: PresetKind, name: string, values: unknown): Promise<void> {
  checkPresetKind(kind)
  const problem = presetNameProblem(name)
  if (problem) throw new Error(problem)
  const clean = name.trim()
  return editWorkspace(ws, async () => {
    const data = await getWorkspace(ws)
    const list = presetList(data, kind)
    const entry = { name: clean, values: sanitizePresetValues(kind, values) }
    const at = list.findIndex((p) => sameName(p.name, clean))
    if (at < 0) list.push(entry)
    else list[at] = entry
    putPresetList(data, kind, list)
    await saveWorkspace(ws, data)
    await journal(`workspace "${ws}": ${kind} preset "${clean}" saved`, 'savePreset', ws)
  })
}

export async function renamePreset(ws: string, kind: PresetKind, from: string, to: string): Promise<void> {
  checkPresetKind(kind)
  const problem = presetNameProblem(to)
  if (problem) throw new Error(problem)
  const clean = to.trim()
  return editWorkspace(ws, async () => {
    const data = await getWorkspace(ws)
    const list = presetList(data, kind)
    const at = list.findIndex((p) => sameName(p.name, from))
    if (at < 0) throw new Error(`no preset "${from}"`)
    if (list.some((p, i) => i !== at && sameName(p.name, clean))) throw new Error(`a preset "${clean}" already exists`)
    list[at] = { ...list[at]!, name: clean }
    putPresetList(data, kind, list)
    await saveWorkspace(ws, data)
    await journal(`workspace "${ws}": ${kind} preset "${from}" renamed to "${clean}"`, 'renamePreset', ws)
  })
}

export async function deletePreset(ws: string, kind: PresetKind, name: string): Promise<void> {
  checkPresetKind(kind)
  return editWorkspace(ws, async () => {
    const data = await getWorkspace(ws)
    const list = presetList(data, kind)
    const next = list.filter((p) => !sameName(p.name, name))
    if (next.length === list.length) return
    putPresetList(data, kind, next)
    await saveWorkspace(ws, data)
    await journal(`workspace "${ws}": ${kind} preset "${name}" deleted`, 'deletePreset', ws)
  })
}

// --- MCP registry (workspace registry, docs/requirements-mcp-proxy.md §3) ---

/** The workspace's user-configured MCP servers ([] when the field is absent). */
export async function getMcpServers(ws: string): Promise<McpRegistryEntry[]> {
  return (await getWorkspace(ws)).mcpServers ?? []
}

/** Task names with a session whose MCP selection names this entry — the same
 *  delete-blocking rule a linked credential gets (§3.1). */
export async function tasksUsingMcp(ws: string, id: string): Promise<string[]> {
  const used: string[] = []
  for (const task of await listTasks(ws)) {
    const sessions = await readJson<PersistedSession[]>(sessionsFile(ws, task), [])
    if (sessions.some((s) => s.info.mcp?.some((m) => m.id === id))) used.push(task)
  }
  return used
}

/** Reject an entry the registry cannot hold: bad id/url/headers, a reserved
 *  built-in id, or an id another entry already has (§3.3). The credential link
 *  is checked by the caller — see `checkMcpEntryCredential` in main/credentials.ts. */
function assertValidMcp(entry: McpRegistryEntry, others: McpRegistryEntry[]): void {
  const invalid = validateMcpEntry(entry, { takenIds: others.map((e) => e.id) })
  if (invalid) throw new Error(`mcp server "${entry.id}": ${invalid}`)
}

export function addMcpServer(ws: string, entry: McpRegistryEntry): Promise<void> {
  return editWorkspace(ws, async () => {
    const data = await getWorkspace(ws)
    const servers = data.mcpServers ?? []
    assertValidMcp(entry, servers)
    data.mcpServers = [...servers, normalizeMcpEntry(entry)]
    await saveWorkspace(ws, data)
    await journal(`mcp server "${entry.id}": added`, 'addMcpServer', `${ws}/mcp/${entry.id}`)
  })
}

/** Update an entry, matched by its (immutable) id — renaming is not supported,
 *  the id is what a session's selection and the proxy route are keyed by. */
export function updateMcpServer(ws: string, entry: McpRegistryEntry): Promise<void> {
  return editWorkspace(ws, async () => {
    const data = await getWorkspace(ws)
    const servers = data.mcpServers ?? []
    const i = servers.findIndex((e) => e.id === entry.id)
    if (i < 0) throw new Error(`mcp server "${entry.id}" not found in "${ws}"`)
    assertValidMcp(entry, servers.filter((_, j) => j !== i))
    servers[i] = normalizeMcpEntry(entry)
    data.mcpServers = servers
    await saveWorkspace(ws, data)
    await journal(`mcp server "${entry.id}": updated`, 'updateMcpServer', `${ws}/mcp/${entry.id}`)
  })
}

export function removeMcpServer(ws: string, id: string): Promise<void> {
  return editWorkspace(ws, async () => {
    const used = await tasksUsingMcp(ws, id)
    if (used.length)
      throw new Error(
        `mcp server "${id}" is selected by session(s) in task(s): ${used.join(', ')} — unselect it there first`
      )
    const data = await getWorkspace(ws)
    if (!data.mcpServers?.some((e) => e.id === id))
      throw new Error(`mcp server "${id}" not found in "${ws}"`)
    data.mcpServers = data.mcpServers.filter((e) => e.id !== id)
    await saveWorkspace(ws, data)
    await journal(`mcp server "${id}": removed`, 'removeMcpServer', `${ws}/mcp/${id}`)
  })
}

// --- event topics (workspace registry, docs/requirements-agent-events.md §4) ---

/** Hand-edited like the rest: an entry that is not a topic, or a second one
 *  with an id already read, is dropped rather than emptying the registry. A
 *  built-in id that crept in is dropped too — gurt's own topics are code. */
function liftEventTopics(raw: unknown): EventTopic[] {
  if (!Array.isArray(raw)) return []
  const out: EventTopic[] = []
  for (const record of raw) {
    const r = sanitizeEventTopic(record, { takenIds: out.map((t) => t.id) })
    if ('topic' in r) out.push(r.topic)
  }
  return out
}

/** The workspace's own event topics ([] when the field is absent). */
export async function getEventTopics(ws: string): Promise<EventTopic[]> {
  return (await getWorkspace(ws)).eventTopics ?? []
}

/** Who names this topic: proactive agents in `emits`, orchestrators in
 *  `subscriptions` — a topic named anywhere cannot be deleted (§4). */
export async function eventTopicReferencers(ws: string, id: string): Promise<string[]> {
  const out: string[] = []
  for (const task of await listTasks(ws)) {
    const file = await getTask(ws, task)
    const emits = file.proactive?.emits
    const subs = file.watcher?.subscriptions
    if (Array.isArray(emits) && emits.includes(id)) out.push(`proactive agent "${task}" (emits)`)
    if (Array.isArray(subs) && subs.includes(id)) out.push(`orchestrator "${task}" (subscriptions)`)
  }
  return out
}

function assertValidTopic(topic: EventTopic, others: EventTopic[]): EventTopic {
  const r = sanitizeEventTopic(topic, { takenIds: others.map((t) => t.id) })
  const id = typeof (topic as { id?: unknown } | undefined)?.id === 'string' ? topic.id : ''
  if ('problem' in r) throw new Error(`event topic "${id}": ${r.problem}`)
  return r.topic
}

export function addEventTopic(ws: string, topic: EventTopic): Promise<void> {
  return editWorkspace(ws, async () => {
    const data = await getWorkspace(ws)
    const topics = data.eventTopics ?? []
    const clean = assertValidTopic(topic, topics)
    data.eventTopics = [...topics, clean]
    await saveWorkspace(ws, data)
    await journal(`event topic "${clean.id}": added`, 'addEventTopic', `${ws}/topic/${clean.id}`)
  })
}

/** Update a topic, matched by its id — never renamed: producers and
 *  subscribers name it, and so do the events already in the log. */
export function updateEventTopic(ws: string, topic: EventTopic): Promise<void> {
  return editWorkspace(ws, async () => {
    const data = await getWorkspace(ws)
    const topics = data.eventTopics ?? []
    const i = topics.findIndex((t) => t.id === topic?.id)
    if (i < 0) throw new Error(`event topic "${String(topic?.id ?? '')}" not found in "${ws}"`)
    topics[i] = assertValidTopic(topic, topics.filter((_, j) => j !== i))
    data.eventTopics = topics
    await saveWorkspace(ws, data)
    await journal(`event topic "${topic.id}": updated`, 'updateEventTopic', `${ws}/topic/${topic.id}`)
  })
}

export function removeEventTopic(ws: string, id: string): Promise<void> {
  return editWorkspace(ws, async () => {
    const data = await getWorkspace(ws)
    if (!data.eventTopics?.some((t) => t.id === id)) throw new Error(`event topic "${id}" not found in "${ws}"`)
    const used = await eventTopicReferencers(ws, id)
    if (used.length) throw new Error(`event topic "${id}" is named by ${used.join(', ')} — remove it there first`)
    data.eventTopics = data.eventTopics.filter((t) => t.id !== id)
    if (!data.eventTopics.length) delete data.eventTopics
    await saveWorkspace(ws, data)
    await journal(`event topic "${id}": removed`, 'removeEventTopic', `${ws}/topic/${id}`)
  })
}

// --- the event log (docs/requirements-agent-events.md §5) ---------------------
//
// `<ws>/.events/<YYYY-MM-DD>.jsonl`, one file per UTC day. A scope name can never
// start with "." (`scopeNameProblem`), so no scope can take the directory, and
// `listTasks` skips it (no task.json).

export const EVENTS_DIR = '.events'
const eventsDir = (ws: string): string => path.join(wsDir(ws), EVENTS_DIR)
const EVENT_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

/** Append events to their day's file — healing a torn last line first, so the
 *  first new line is never glued to it. */
export function appendEvents(ws: string, day: string, events: unknown[]): Promise<void> {
  return appendJsonl(path.join(eventsDir(ws), `${day}.jsonl`), events, { healTail: true })
}

/** Every day file of the log, oldest first, as parsed lines. A line that does
 *  not parse (a torn last line from a crash mid-append) is dropped. */
export async function readEventFiles(ws: string): Promise<{ day: string; lines: unknown[] }[]> {
  const days = (await fs.readdir(eventsDir(ws)).catch(() => [] as string[]))
    .map((n) => EVENT_FILE.exec(n)?.[1])
    .filter((d): d is string => !!d)
    .sort()
  const out: { day: string; lines: unknown[] }[] = []
  for (const day of days) {
    const raw = await fs.readFile(path.join(eventsDir(ws), `${day}.jsonl`), 'utf8').catch(() => '')
    const lines: unknown[] = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try {
        lines.push(JSON.parse(line))
      } catch {
        // a torn line — drop it
      }
    }
    out.push({ day, lines })
  }
  return out
}

/** Delete one day file of the log (retention). */
export async function removeEventFile(ws: string, day: string): Promise<void> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`not a day: ${day}`)
  await fs.rm(path.join(eventsDir(ws), `${day}.jsonl`), { force: true })
}

// --- skill registry (workspace registry, docs/requirements-skills.md §4.1) ---
//
// The directory listing *is* the registry: a skill is a directory under
// `~/.gurt/<ws>/skills/` holding a `SKILL.md`. There is no index file to keep
// in sync with the tree, which is the whole reason a user may drop a skill in
// by hand — copy the directory, and it is offered.
//
// `workspace.json` holds only `defaultSkills`, which is names.

/** Read one skill directory. A directory that is there but does not parse comes
 *  back as an entry carrying `problem`, never as nothing: it is still selected
 *  by whatever selected it, still deletable, and the user cannot fix what the
 *  UI refuses to show (§4.1). */
async function readSkill(ws: string, name: string): Promise<SkillEntry> {
  const dir = skillDir(ws, name)
  let doc: string
  try {
    doc = await fs.readFile(path.join(dir, SKILL_FILE), 'utf8')
  } catch {
    return { name, description: '', files: [], problem: `no ${SKILL_FILE} in this directory` }
  }
  const files: string[] = []
  for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.name !== SKILL_FILE) files.push(entry.isDirectory() ? `${entry.name}/` : entry.name)
  }
  files.sort()
  const { frontmatter, error } = validateSkillDoc(name, doc)
  return {
    name,
    description: frontmatter?.description ?? '',
    files,
    ...(error ? { problem: error } : {})
  }
}

/** The workspace's skills ([] when the registry directory does not exist). */
export async function getSkills(ws: string): Promise<SkillEntry[]> {
  const names: string[] = []
  for (const entry of await fs.readdir(skillsDir(ws), { withFileTypes: true }).catch(() => []))
    if (entry.isDirectory() && !skillNameProblem(entry.name)) names.push(entry.name)
  return skillEntries(await Promise.all(names.map((n) => readSkill(ws, n))))
}

/** One skill's `SKILL.md`, verbatim — what the editor opens and rewrites. */
export async function getSkillDoc(ws: string, name: string): Promise<string> {
  assertSkillName(name)
  try {
    return await fs.readFile(path.join(skillDir(ws, name), SKILL_FILE), 'utf8')
  } catch {
    throw new Error(`skill "${name}" has no ${SKILL_FILE} in "${ws}"`)
  }
}

/** Task names with a session whose skill selection names this skill — the same
 *  delete-blocking rule an MCP entry gets (`tasksUsingMcp`). */
export async function tasksUsingSkill(ws: string, name: string): Promise<string[]> {
  const used: string[] = []
  for (const task of await listTasks(ws)) {
    const sessions = await readJson<PersistedSession[]>(sessionsFile(ws, task), [])
    if (sessions.some((s) => s.info.skills?.some((k) => k.name === name))) used.push(task)
  }
  return used
}

/** Reject a name the registry cannot hold. Split out from the document check
 *  because a delete and a read need it too, and they have no document. */
function assertSkillName(name: string, takenNames: readonly string[] = []): void {
  const bad = skillNameProblem(name, takenNames)
  if (bad) throw new Error(bad)
}

/** Write `SKILL.md` after checking that its frontmatter agrees with the name it
 *  is being filed under — the one rule that cannot be checked from the name
 *  alone (docs/requirements-skills.md §4.1). */
async function writeSkillDoc(ws: string, name: string, doc: string): Promise<void> {
  const { error } = validateSkillDoc(name, doc)
  if (error) throw new Error(`skill "${name}": ${error}`)
  const dir = skillDir(ws, name)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, SKILL_FILE), doc)
}

/** Serialized against the registry, not against `workspace.json`: two adds
 *  racing would otherwise both see "name is free". `defaultSkills` writes go
 *  through `editWorkspace` as usual. */
function editSkills<T>(ws: string, fn: () => Promise<T>): Promise<T> {
  return chained(`skills:${ws}`, fn)
}

export function addSkill(ws: string, name: string, doc: string): Promise<void> {
  return editSkills(ws, async () => {
    const clean = name.trim()
    assertSkillName(clean, (await getSkills(ws)).map((s) => s.name))
    await writeSkillDoc(ws, clean, doc)
    await journal(`skill "${clean}": added`, 'addSkill', `${ws}/skill/${clean}`)
  })
}

/** Update a skill, matched by its (immutable) name — renaming is not supported,
 *  the name is what a session's selection stores and what the mount copies.
 *  Only `SKILL.md` is written; supporting files beside it are left alone. */
export function updateSkill(ws: string, name: string, doc: string): Promise<void> {
  return editSkills(ws, async () => {
    const clean = name.trim()
    assertSkillName(clean)
    if (!existsSync(skillDir(ws, clean))) throw new Error(`skill "${clean}" not found in "${ws}"`)
    await writeSkillDoc(ws, clean, doc)
    await journal(`skill "${clean}": updated`, 'updateSkill', `${ws}/skill/${clean}`)
  })
}

/** Delete a skill and everything in its directory. Blocked while a session
 *  selects it: a materialization reads the registry at start, and a selection
 *  pointing at nothing is a start that quietly delivers less than it says. */
export function removeSkill(ws: string, name: string): Promise<void> {
  return editSkills(ws, async () => {
    const clean = name.trim()
    assertSkillName(clean)
    const used = await tasksUsingSkill(ws, clean)
    if (used.length)
      throw new Error(
        `skill "${clean}" is selected by session(s) in task(s): ${used.join(', ')} — unselect it there first`
      )
    if (!existsSync(skillDir(ws, clean))) throw new Error(`skill "${clean}" not found in "${ws}"`)
    await rmTree(skillDir(ws, clean))
    // A deleted skill cannot stay on the default-on list: every new draft would
    // seed a name that resolves to nothing.
    await editWorkspace(ws, async () => {
      const data = await getWorkspace(ws)
      if (!data.defaultSkills?.includes(clean)) return
      const next = data.defaultSkills.filter((n) => n !== clean)
      if (next.length) data.defaultSkills = next
      else delete data.defaultSkills
      await saveWorkspace(ws, data)
    })
    await journal(`skill "${clean}": removed`, 'removeSkill', `${ws}/skill/${clean}`)
  })
}

/**
 * Stage a session's selected skills for its container: wipe
 * `.multirepo/<id>/skills/` and copy each *resolvable* selected skill directory
 * into it. Returns the names that resolved to nothing, for the caller to report
 * on the session's provision log (docs/requirements-skills.md §5).
 *
 * Copied rather than symlinked, and staged rather than bound straight off the
 * registry, for one reason each: a bind follows the host directory, so a
 * registry edit would reach into a running session's read-only mount, and a
 * symlink farm would resolve to paths that do not exist inside the container.
 * A copy is the only shape where "what this session got" is a fact fixed at
 * start.
 *
 * The directory is (re)created even when nothing resolves — the mount's source
 * has to exist, and an empty one is the honest answer to a selection that
 * resolves to nothing.
 */
export async function materializeSessionSkills(
  ws: string,
  task: string,
  sessionId: string,
  selection: readonly { name: string }[] | undefined
): Promise<{ missing: string[] }> {
  const dir = sessionSkillsDir(ws, task, sessionId)
  await rmTree(dir)
  await fs.mkdir(dir, { recursive: true })
  const missing: string[] = []
  for (const name of skillNames(selection)) {
    const src = skillDir(ws, name)
    if (skillNameProblem(name) || !existsSync(path.join(src, SKILL_FILE))) {
      missing.push(name)
      continue
    }
    await fs.cp(src, path.join(dir, name), { recursive: true })
  }
  return { missing }
}

/** Replace the workspace's default-on skill set wholesale (empty = none).
 *  Rejected if it names a skill the registry does not hold — the mirror of
 *  `setDeniedAgents` refusing to deny the default agent: a default nothing
 *  resolves to would seed every new draft with an error row. */
export function setDefaultSkills(ws: string, names: string[]): Promise<void> {
  return editWorkspace(ws, async () => {
    const clean = [...new Set(names.map((n) => n.trim()).filter(Boolean))]
    const known = new Set((await getSkills(ws)).map((s) => s.name))
    for (const name of clean)
      if (!known.has(name)) throw new Error(`skill "${name}" is not in this workspace's registry`)
    const data = await getWorkspace(ws)
    if (clean.length) data.defaultSkills = clean
    else delete data.defaultSkills
    await saveWorkspace(ws, data)
    await journal(`workspace "${ws}": default skills updated`, 'setDefaultSkills', ws)
  })
}

/** Whether the task exists: `task.json` is the fact, a bare directory is not
 *  (that is what a stray log or session write leaves behind). */
export function taskExists(ws: string, task: string): boolean {
  return existsSync(path.join(taskDir(ws, task), 'task.json'))
}

function taskMarker(ws: string, task: string): TaskFile {
  const file = path.join(taskDir(ws, task), 'task.json')
  if (!existsSync(file)) return {}
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as TaskFile
  } catch {
    throw new Error(`Cannot read the branch of scope "${task}". Check its task.json.`)
  }
}

export function branchFor(ws: string, task: string): string {
  return effectiveBranch(task, taskMarker(ws, task).branch)
}

function hasClones(ws: string, task: string): boolean {
  const dir = taskDir(ws, task)
  return readdirSync(dir, { withFileTypes: true }).some(e =>
    e.isDirectory() && e.name !== ARTIFACTS && existsSync(path.join(dir, e.name, '.git')))
}

function renamedBranch(ws: string, task: string) {
  return branchAfterRename(task, taskMarker(ws, task).branch, hasClones(ws, task))
}

export function validateScopeIdentity(ws: string, task: string, renaming?: string): string[] {
  validateName('task', task)
  const problem = scopeNameProblem(task)
  if (problem) throw new Error(problem)
  const others = listTasksSync(ws).filter(t => t !== renaming)
  if (others.some(t => t.toLowerCase() === task.toLowerCase())) throw new Error(`Scope "${task}" already exists`)
  return others
}

export function validateNewTaskName(ws: string, task: string, renaming?: string, explicit?: string): void {
  const others = validateScopeIdentity(ws, task, renaming)
  const problem = explicit !== undefined ? branchNameProblem(explicit) : null
  if (problem) throw new Error(problem)
  const branch = renaming ? renamedBranch(ws, renaming) : explicit
  const conflict = scopeNameConflict(effectiveBranch(task, branch), others.map(t => branchFor(ws, t)))
  if (conflict) throw new Error(conflict)
}

// Serialize workspace-wide branch reservations through the durable marker write.
const scopeWrites = keyedChain()
export function withScopeWrite<T>(ws: string, write: () => Promise<T>): Promise<T> {
  return scopeWrites(wsDir(ws), write)
}

// A path hit alone can be an encoded alias (feat%2Flogin) or a case variant.
// Only the exact scope name on disk can supply an inherited branch.
function canonicalTargets(ws: string, task: string): string[] {
  const names = listTasksSync(ws)
  if (!names.includes(task)) throw new Error('Use the exact scope name shown in the workspace, with "/" instead of "%2F".')
  return names
}

/** Target of an MCP create_session or update_session, after draft validation. */
export async function ensureDraftTask(ws: string, task: string, branch?: string): Promise<void> {
  validateName('task', task)
  if (!taskExists(ws, task)) await createTask(ws, task, branch === undefined ? {} : { branch })
  else if (branch !== undefined) await setTaskBranch(ws, task, branch)
  else canonicalTargets(ws, task)
}

export function setTaskBranch(ws: string, task: string, branch: string): Promise<void> {
  return withScopeWrite(ws, async () => {
    validateName('task', task)
    const names = canonicalTargets(ws, task)
    const data = taskMarker(ws, task)
    const current = effectiveBranch(task, data.branch)
    const locked = hasClones(ws, task)
    if (current === branch && (data.branch !== undefined || locked)) return
    const problem = branchChangeProblem(current, branch, locked,
      names.filter(t => t !== task).map(t => branchFor(ws, t)))
    if (problem) throw new Error(problem)
    await writeJson(path.join(taskDir(ws, task), 'task.json'), { ...data, branch })
  })
}

/** `extra` rides the marker's first write: a proactive agent's config, or the
 *  origin of a scope one raised — so the scope never exists without it
 *  (docs/design-proactive-agents.md §5). */
export async function createTask(
  ws: string,
  task: string,
  extra?: Pick<TaskFile, 'proactive' | 'origin' | 'watcher' | 'branch'>
): Promise<void> {
  return withScopeWrite(ws, async () => {
    validateName('task', task)
    if (taskExists(ws, task)) throw new Error(`task "${task}" already exists in "${ws}"`)
    validateNewTaskName(ws, task, undefined, extra?.branch)
    await writeJson(path.join(taskDir(ws, task), 'task.json'), {
      createdAt: new Date().toISOString(),
      ...extra
    } satisfies TaskFile)
  })
}

/** Creation time of a task whose `task.json` predates {@link TaskFile.createdAt}:
 *  the marker file's own birth time. Filesystems that record none report 0 —
 *  mtime stands in there, and the epoch if even the stat fails, which only puts
 *  the task first in oldest-first order rather than dropping it from the tree. */
async function taskBirthTime(ws: string, task: string): Promise<string> {
  const st = await fs.stat(path.join(taskDir(ws, task), 'task.json')).catch(() => null)
  return new Date(st ? st.birthtimeMs || st.mtimeMs : 0).toISOString()
}

/** Renames the task's whole directory (config, clones, session logs move with
 *  it). Caller stops the task's envs first — a running container's bind mount
 *  is pinned to the old path and would be orphaned by the move — and re-persists
 *  `sessions.json` under the new name afterwards. */
export async function renameTask(ws: string, task: string, newName: string): Promise<void> {
  return withScopeWrite(ws, async () => {
    if (newName === task) return
    const from = taskDir(ws, task)
    if (!taskExists(ws, task)) throw new Error(`task "${task}" not found in "${ws}"`)
    validateNewTaskName(ws, newName, task)
    const to = taskDir(ws, newName)
    // Same directory on a case-insensitive filesystem when only the case
    // changed — the conflict check above already let that through as itself.
    if (existsSync(to) && newName.toLowerCase() !== task.toLowerCase())
      throw new Error(`task "${newName}" already exists in "${ws}"`)
    // An append landing mid-rename would recreate the old directory and take the
    // records with it, so let the in-flight ones finish first. Their chain keys
    // are the old paths — drop them; the next append rebuilds them under the new.
    await drainAppends(from)
    const data = taskMarker(ws, task)
    const branch = renamedBranch(ws, task)
    if (!data.branch && branch) await writeJson(path.join(from, 'task.json'), { ...data, branch })
    await fs.rename(from, to)
  })
}

export async function listTasks(ws: string): Promise<string[]> {
  const tasks: string[] = []
  for (const entry of await fs.readdir(wsDir(ws), { withFileTypes: true }).catch(() => [])) {
    const task = scopeFromDirName(entry.name)
    if (entry.isDirectory() && taskExists(ws, task)) tasks.push(task)
  }
  return tasks
}

function listTasksSync(ws: string): string[] {
  let entries: Dirent[]
  try {
    entries = readdirSync(wsDir(ws), { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => scopeFromDirName(e.name))
    .filter((task) => taskExists(ws, task))
}

/** Read task.json. Legacy `envs` entries are returned as-is; `readSessions`
 *  folds them onto their owning session and clears them from disk. */
export async function getTask(ws: string, task: string): Promise<TaskFile> {
  return readJson<TaskFile>(path.join(taskDir(ws, task), 'task.json'), {})
}

/**
 * Repos with a clone in this task, discovered on disk rather than recorded: the
 * clone directory *is* the fact. A clone outlives every session that used it
 * (it holds their uncommitted work), so nothing session-scoped may own this.
 */
export async function taskClones(ws: string, task: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await fs
    .readdir(taskDir(ws, task), { withFileTypes: true })
    .catch(() => []))
    // The artifacts dir is never a clone, even if an agent ran `git init` in it.
    if (entry.isDirectory() && entry.name !== ARTIFACTS && existsSync(path.join(taskDir(ws, task), entry.name, '.git')))
      out.push(entry.name)
  return out
}

export async function saveTask(ws: string, task: string, data: TaskFile): Promise<void> {
  await withScopeWrite(ws, async () => {
    const { branch: _branch, ...rest } = data
    const branch = taskMarker(ws, task).branch
    await writeJson(path.join(taskDir(ws, task), 'task.json'), branch === undefined ? rest : { ...rest, branch })
  })
}

// --- proactive agents: <ws>/<agent>/proactive-state.json --------------------

const proactiveStateFile = (ws: string, agent: string) =>
  path.join(taskDir(ws, agent), 'proactive-state.json')

/** What a proactive agent remembers between runs (docs/design-proactive-agents.md
 *  §6). Missing or partial reads fill in an empty history; what an older build
 *  also kept there (deferrals, tombstones) is dropped. */
export async function readProactiveState(ws: string, agent: string): Promise<ProactiveState> {
  const raw = await readJson<Partial<ProactiveState>>(proactiveStateFile(ws, agent), {})
  const state = emptyProactiveState()
  if (typeof raw.cursor === 'string') state.cursor = raw.cursor
  if (typeof raw.lastRunAt === 'string') state.lastRunAt = raw.lastRunAt
  if (Array.isArray(raw.runs)) state.runs = raw.runs
  return state
}

export function writeProactiveState(ws: string, agent: string, state: ProactiveState): Promise<void> {
  return writeJson(proactiveStateFile(ws, agent), state)
}

export async function removeTaskDir(ws: string, task: string): Promise<void> {
  // Same reason as the rename: an append that lands after the tree is gone
  // recreates the directory (`appendSessionLog` mkdir -p's its way back in),
  // leaving a task dir with logs and no `task.json` — invisible in the tree.
  const dir = taskDir(ws, task)
  await drainAppends(dir)
  await rmTree(dir)
}

/** Remove the whole workspace directory — every task, clone and session log
 *  with it. Same append-drain reasoning as `removeTaskDir`, scaled to the
 *  workspace root (which is every task's parent, so one drain covers them all). */
export async function removeWorkspaceDir(ws: string): Promise<void> {
  // A workspace made before `ledger` was reserved shares its directory with the journal: never take that down.
  if (ws.trim().toLowerCase() === 'ledger') throw new Error('"ledger" holds the invocation journal — it cannot be removed as a workspace')
  const dir = wsDir(ws)
  await drainAppends(dir)
  await rmTree(dir)
  await journal(`workspace "${ws}": removed`, 'removeWorkspace', ws)
}

const sessionsFile = (ws: string, task: string) => path.join(taskDir(ws, task), 'sessions.json')

export async function readSessions(ws: string, task: string): Promise<PersistedSession[]> {
  const records = await readJson<PersistedSession[]>(sessionsFile(ws, task), [])
  let migrated = false
  // Containers used to be tracked per env in task.json, one slot reused by
  // successive sessions. Hand each record to the session that owned it — that
  // binding already existed as `EnvState.session`, it was just stored on the
  // wrong entity. A record whose owner is gone describes a container no session
  // can claim; it is dropped here and reaped by the boot reconcile.
  const taskFile = await getTask(ws, task)
  const legacy = taskFile.envs
  if (legacy?.length) {
    for (const e of legacy) {
      const owner = e.session ? records.find((r) => r.info.id === e.session) : undefined
      if (!owner || owner.info.container) continue
      owner.info.container = {
        status: e.status,
        ...(e.containerId ? { id: e.containerId } : {}),
        ...(e.remoteWorkspaceFolder
          ? { remoteWorkspaceFolder: e.remoteWorkspaceFolder }
          : {}),
        repos: e.repo ? [e.repo] : [],
        // Carried through as-is, undefined included: env-split-migration.test.mjs
        // pins the exact record this migration produces.
        error: e.error
      }
    }
    // Drop the migrated `envs` but keep whatever else task.json carries.
    const { envs: _envs, ...rest } = taskFile
    await saveTask(ws, task, rest)
    migrated = true
  }
  // Migration: pre-queue records have no state — treat them as started.
  for (const r of records) {
    // Pre-split records fused the env and repo into one field; a migrated session
    // gets both. The legacy key is read/dropped by name so the live model carries
    // no reference to it (assembled to keep that identifier out of the source).
    const legacyKey = 'env' + 'Repo'
    const info = r.info as SessionInfo & Record<string, unknown>
    const fused = info[legacyKey]
    if (info.env === undefined && typeof fused === 'string') {
      info.env = fused
      info.repos = [fused]
    }
    if (legacyKey in info) {
      delete info[legacyKey]
      migrated = true
    }
    // Pre-MCP-proxy records carried `gitAccess` — the container's native git
    // broker toggle. The broker is gone (docs/requirements-mcp-proxy.md §10.2)
    // and authenticated git is the host-side github MCP only, so the flag is
    // dropped from disk rather than left as a setting nothing reads.
    if ('gitAccess' in info) {
      delete info['gitAccess']
      migrated = true
    }
    // Pre-multirepo records carried a single `repo?: string` field; fold it
    // into the now-plural `repos`.
    if (!Array.isArray(info.repos)) {
      const legacyRepo = info['repo'] as string | undefined
      info.repos = legacyRepo ? [legacyRepo] : []
      delete info['repo']
      migrated = true
    }
    // Pre-roles records inferred the role from the repo count: more than one
    // repo was a read-only discovery session, anything else a read-write
    // worker. Write the same fold `sessionRole` applies in memory to disk once,
    // so the role stops being derived from repo count anywhere.
    if (!r.info.role) {
      r.info.role = r.info.repos.length > 1 ? 'researcher' : 'executor'
      migrated = true
    }
    if (dropRemovedLoopData(r)) migrated = true
    // Pre-mount-modes records left the mounts to the role
    // (docs/requirements-repo-mounts.md §5): fold that table into a mode per
    // repo, once, so every mount and lock stays exactly what it was.
    if (!r.info.repoModes) {
      const mode = legacyRepoMode(r.info.role)
      r.info.repoModes = Object.fromEntries(r.info.repos.map((n) => [n, mode]))
      migrated = true
    }
    if (!r.info.state) r.info.state = 'started'
    if (r.info.startPrompt == null) r.info.startPrompt = ''
    // `starting` is runtime-only; a crash mid-start restores as draft.
    if (r.info.state === 'starting') {
      r.info.state = 'draft'
      r.info.queuedAt = undefined
    }
    // Same for the container's provisioning phases (and the legacy `starting`):
    // nothing is building any more, so the record restores as stopped and the
    // boot reconcile decides from Docker whether it is actually up.
    const c = r.info.container as (SessionInfo['container'] & Record<string, unknown>) | undefined
    if (c) {
      if (!Array.isArray(c.repos)) {
        const legacyContainerRepo = c['repo'] as string | undefined
        c.repos = legacyContainerRepo ? [legacyContainerRepo] : []
        delete c['repo']
        migrated = true
      }
      if (c.status !== 'running' && c.status !== 'error') c.status = 'stopped'
    }
  }
  // Write the env/repo split back once, so the legacy key leaves the disk too.
  if (migrated) await writeSessions(ws, task, records)
  return records
}

/**
 * What the removed review loop left in a session record (t3v2 §13.4), for every
 * path that reads old records — `readSessions` and archive restore. A record of
 * the removed `reviewer` role becomes a researcher whose repos are all `read`
 * (history; nothing runs it on its own: a queued one goes back to draft, an
 * interrupted one is not offered for resume, and its queue is emptied). The loop's fields are dropped: ignored on read,
 * gone at the next write. Its queued messages are dropped outright — they would
 * hand the executor stale findings. True when the record should be written
 * back (the role or the queue changed).
 */
export function dropRemovedLoopData(r: PersistedSession): boolean {
  let changed = false
  const info = r.info as SessionInfo & Record<string, unknown>
  // An RPM reviewer (`reviewerOf`) is a live role; only the old loop's become researchers.
  if ((info['role'] as string | undefined) === 'reviewer' && !info.reviewerOf) {
    r.info.role = 'researcher'
    r.info.repoModes = Object.fromEntries(r.info.repos.map((n) => [n, 'read' as const]))
    if (r.info.state === 'queued' || r.info.state === 'starting') {
      r.info.state = 'draft'
      r.info.queuedAt = undefined
    }
    r.interrupted = false
    r.pending = []
    changed = true
  }
  for (const k of ['review', 'reviewOff', 'reviewOf', 'hostBusy']) delete info[k]
  const rec = r as PersistedSession & Record<string, unknown>
  // The old loop's settled turn had no `tools`; RPM's (t3v2 §4.1) stays.
  const settled = rec['lastSettled'] as { tools?: unknown } | undefined
  if (settled && !Array.isArray(settled.tools)) delete rec['lastSettled']
  delete rec['loopRan']
  if (r.pending?.some((p) => p.origin && 'loop' in p.origin)) {
    r.pending = r.pending.filter((p) => !(p.origin && 'loop' in p.origin))
    changed = true
  }
  return changed
}

export async function writeSessions(
  ws: string,
  task: string,
  records: PersistedSession[]
): Promise<void> {
  await writeJson(sessionsFile(ws, task), records)
}

// --- per-session append-only log: <ws>/<task>/sessions/<sessionId>.jsonl ----

const sessionLogFile = (ws: string, task: string, sessionId: string) =>
  path.join(taskDir(ws, task), 'sessions', `${sessionId}.jsonl`)

/** Per-file append chain, so overlapping flushes never interleave lines. */
const appendChains = new Map<string, Promise<void>>()

/** Let every in-flight append under `dir` settle, then forget its chain — the
 *  caller is about to move or remove that directory out from under them. */
async function drainAppends(dir: string): Promise<void> {
  const prefix = dir + path.sep
  for (const [file, chain] of appendChains) {
    if (!file.startsWith(prefix)) continue
    await chain
    appendChains.delete(file)
  }
}

/** Is the file empty, missing, or ended by a newline? */
async function endsCleanly(file: string): Promise<boolean> {
  const fh = await fs.open(file, 'r').catch(() => undefined)
  if (!fh) return true
  try {
    const { size } = await fh.stat()
    if (!size) return true
    const buf = Buffer.alloc(1)
    await fh.read(buf, 0, 1, size - 1)
    return buf[0] === 0x0a
  } finally {
    await fh.close()
  }
}

/** Append records as JSONL lines, serialized per file so overlapping flushes
 *  never interleave. The file is only ever appended to — a rewrite (the usage
 *  ledger's prune) has to go through `rewriteJsonl`, which takes the same chain. */
function appendJsonl(file: string, records: unknown[], opts: { healTail?: boolean } = {}): Promise<void> {
  const prev = appendChains.get(file) ?? Promise.resolve()
  const next = prev.then(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    // A crash mid-append leaves a last line with no newline: start on a fresh line, or the first new
    // record is glued to the torn one and read as one broken line.
    const lead = opts.healTail && !(await endsCleanly(file)) ? '\n' : ''
    await fs.appendFile(file, lead + records.map((r) => JSON.stringify(r) + '\n').join(''))
  })
  // Keep the chain alive past a failed link; the caller sees the rejection.
  appendChains.set(
    file,
    next.catch(() => {})
  )
  return next
}

/** Replace a JSONL file's contents durably via `writeFileDurable`, waiting for
 *  pending appends first so a rewrite can never land between an append's mkdir
 *  and its write. */
function rewriteJsonl(file: string, records: unknown[]): Promise<void> {
  const prev = appendChains.get(file) ?? Promise.resolve()
  const next = prev.then(() =>
    writeFileDurable(file, records.map((r) => JSON.stringify(r) + '\n').join(''))
  )
  appendChains.set(
    file,
    next.catch(() => {})
  )
  return next
}

/** Append records as JSONL lines. The file is only ever appended to, never rewritten. */
export function appendSessionLog(
  ws: string,
  task: string,
  sessionId: string,
  records: SessionLogRecord[]
): Promise<void> {
  return appendJsonl(sessionLogFile(ws, task, sessionId), records)
}

/** Read a session's log; a missing file is an empty log, torn lines are skipped. */
export async function readSessionLog(
  ws: string,
  task: string,
  sessionId: string
): Promise<SessionLogRecord[]> {
  const raw = await fs.readFile(sessionLogFile(ws, task, sessionId), 'utf8').catch(() => '')
  const out: SessionLogRecord[] = []
  let lastSeq = 0
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const rec = JSON.parse(line) as SessionLogRecord
      // seq is strictly increasing; a batch retried after a partial write can
      // re-append records already on disk — skip anything non-advancing.
      if (typeof rec.seq !== 'number' || rec.seq <= lastSeq) continue
      lastSeq = rec.seq
      out.push(rec)
    } catch {
      // a torn trailing line from a crash mid-append — drop it
    }
  }
  return out
}

/** Remove the scratch directory gurt staged a session's own mounts in
 *  (`.multirepo/<id>`, see {@link sessionScratchDir}): its repo mount points,
 *  its materialized skills and its agent
 *  history directory (docs/requirements-agent-history.md §5). All gurt's own,
 *  with no owner once the session is deleted. A session that needed none of
 *  them hits a missing path, which `force` makes a no-op. */
export async function deleteSessionScratch(
  ws: string,
  task: string,
  sessionId: string
): Promise<void> {
  await fs.rm(sessionScratchDir(ws, task, sessionId), { recursive: true, force: true })
}

export async function deleteSessionLog(ws: string, task: string, sessionId: string): Promise<void> {
  const file = sessionLogFile(ws, task, sessionId)
  // Let an in-flight append settle first so it can't recreate the file after
  // the rm. The stored chain never rejects.
  await appendChains.get(file)
  appendChains.delete(file)
  await fs.rm(file, { force: true })
}

// --- usage ledger: ~/.gurt/usage.jsonl -------------------------------------
// One line per finished agent turn, host-wide rather than per workspace: the
// limits it accounts for belong to the agent's credential, which every
// workspace shares.

const usageFile = () => path.join(gurtRoot, 'usage.jsonl')

export function appendUsage(records: TurnRecord[]): Promise<void> {
  return appendJsonl(usageFile(), records)
}

/** The whole ledger, oldest first. A missing file is an empty ledger; a torn
 *  trailing line from a crash mid-append is skipped, as in `readSessionLog`. */
export async function readUsage(): Promise<TurnRecord[]> {
  const raw = await fs.readFile(usageFile(), 'utf8').catch(() => '')
  const out: TurnRecord[] = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const rec = JSON.parse(line) as TurnRecord
      if (typeof rec?.ts === 'string' && typeof rec?.ms === 'number') out.push(rec)
    } catch {
      // torn line — drop it
    }
  }
  return out
}

/** Rewrite the ledger with exactly `records` — the prune's only writer. */
export function writeUsage(records: TurnRecord[]): Promise<void> {
  return rewriteJsonl(usageFile(), records)
}

// --- AIM journal: ~/.gurt/ledger/<YYYY-MM>.jsonl -----------------------------
// One line per invocation / turn event (docs/requirements-invocations.md),
// one file per UTC month so retention drops whole files.

const ledgerDir = () => path.join(gurtRoot, 'ledger')
const ledgerMonth = (ts: string): string => ts.slice(0, 7)
const LEDGER_FILE = /^(\d{4})-(\d{2})\.jsonl$/
/** The first instant after the month `YYYY-MM` (UTC), ms. */
const monthEnd = (y: number, m: number): number => Date.UTC(y, m, 1)

/** Append events, grouped into their month's file. */
export async function appendLedger(events: AimEvent[]): Promise<void> {
  const byMonth = new Map<string, AimEvent[]>()
  for (const e of events) {
    const month = ledgerMonth(e.ts)
    byMonth.set(month, [...(byMonth.get(month) ?? []), e])
  }
  for (const [month, list] of byMonth) await appendJsonl(path.join(ledgerDir(), `${month}.jsonl`), list, { healTail: true })
}

/** Events at or after `sinceMs`, oldest first, optionally of one session. A
 *  missing directory is an empty journal; a torn line is skipped, as in `readUsage`. */
export async function readLedger(q: { sinceMs?: number; session?: string } = {}): Promise<AimEvent[]> {
  const names = (await fs.readdir(ledgerDir()).catch(() => [] as string[])).filter((n) => LEDGER_FILE.test(n)).sort()
  const out: AimEvent[] = []
  for (const name of names) {
    const m = LEDGER_FILE.exec(name)!
    if (q.sinceMs !== undefined && monthEnd(Number(m[1]), Number(m[2])) <= q.sinceMs) continue
    const raw = await fs.readFile(path.join(ledgerDir(), name), 'utf8').catch(() => '')
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try {
        const e = JSON.parse(line) as AimEvent
        if (typeof e?.ts !== 'string' || typeof e?.type !== 'string') continue
        if (q.sinceMs !== undefined && Date.parse(e.ts) < q.sinceMs) continue
        if (q.session !== undefined && e.subject?.session !== q.session) continue
        out.push(e)
      } catch {
        // torn line — drop it
      }
    }
  }
  // Oldest first by the stamp (a clock set back mid-month); equal stamps keep their file order.
  return out.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
}

/** The highest invocation number the journal holds for each session — a restart's floor for `invSeq`,
 *  so an id written to the journal is never handed out again even when the record that counted it
 *  did not reach the disk. */
export async function ledgerInvocationFloor(): Promise<Map<string, number>> {
  const floor = new Map<string, number>()
  for (const e of await readLedger({})) {
    const inv = e.subject?.invocation
    const n = inv ? Number(inv.slice(inv.lastIndexOf(':') + 1)) : NaN
    if (Number.isInteger(n) && n > (floor.get(e.subject.session) ?? 0)) floor.set(e.subject.session, n)
  }
  return floor
}

/** Delete the months that lie wholly before `now - retentionMs`. */
export async function pruneLedger(retentionMs: number, now: number): Promise<void> {
  const cutoff = now - retentionMs
  for (const name of await fs.readdir(ledgerDir()).catch(() => [] as string[])) {
    const m = LEDGER_FILE.exec(name)
    if (!m || monthEnd(Number(m[1]), Number(m[2])) > cutoff) continue
    const file = path.join(ledgerDir(), name)
    await appendChains.get(file)
    appendChains.delete(file)
    await fs.rm(file, { force: true })
  }
}

/** Tree without sessions; the session manager overlays those. */
export async function buildTree(): Promise<Tree> {
  await fs.mkdir(gurtRoot, { recursive: true })
  const tree: Tree = { workspaces: [] }
  for (const wsEntry of await fs.readdir(gurtRoot, { withFileTypes: true })) {
    if (!wsEntry.isDirectory()) continue
    const ws = wsEntry.name
    if (!existsSync(path.join(wsDir(ws), 'workspace.json'))) continue
    const wsData = await getWorkspace(ws)
    const tasks: Tree['workspaces'][number]['tasks'] = []
    const proactive: Tree['workspaces'][number]['proactive'] = []
    const watchers: Tree['workspaces'][number]['watchers'] = []
    for (const task of await listTasks(ws)) {
      const taskFile = await getTask(ws, task)
      // A proactive agent's scope holds its template and its runs, not work
      // the user reads as a scope — listed apart (the kernel fills in the
      // live view; docs/design-proactive-agents.md §7).
      if (taskFile.proactive) {
        proactive.push({
          name: task,
          config: sanitizeProactiveConfig(taskFile.proactive),
          state: emptyProactiveState(),
          sessions: []
        })
        continue
      }
      // A watcher's scope holds its one session and is listed apart too
      // (docs/requirements-watchers.md §2); the kernel fills in the session id.
      if (taskFile.watcher) {
        watchers.push({ name: task, config: sanitizeWatcherConfig(taskFile.watcher) })
        continue
      }
      const repos = await taskClones(ws, task)
      tasks.push({
        name: task,
        branch: effectiveBranch(task, taskFile.branch),
        branchExplicit: taskFile.branch !== undefined,
        branchLocked: repos.length > 0,
        createdAt: taskFile.createdAt ?? (await taskBirthTime(ws, task)),
        repos,
        sessions: [],
        ...(taskFile.maxConcurrentSessions ? { maxConcurrentSessions: taskFile.maxConcurrentSessions } : {}),
        ...(taskFile.origin ? { origin: taskFile.origin } : {})
      })
    }
    tree.workspaces.push({
      name: ws,
      repos: wsData.repos,
      envs: wsData.envs,
      ...(wsData.defaultAgent ? { defaultAgent: wsData.defaultAgent } : {}),
      ...(wsData.deniedAgents?.length ? { deniedAgents: wsData.deniedAgents } : {}),
      ...(wsData.defaultSkills?.length ? { defaultSkills: wsData.defaultSkills } : {}),
      ...(wsData.defaultEnv ? { defaultEnv: wsData.defaultEnv } : {}),
      ...(wsData.presets ? { presets: wsData.presets } : {}),
      tasks,
      proactive,
      watchers
    })
  }
  return tree
}
