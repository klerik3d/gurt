import type { AgentManifest } from '../../shared/agentPlugin'
import {
  anchorRepo,
  missingRepoReason,
  normalizeRepoModes,
  REPO_MODES,
  repoMode,
  repoModeIsReadOnly,
  roleForcesRead,
  sessionRole,
  type ChatEntryBase,
  type LiveRepoOptions,
  type RepoMode,
  type SessionInfo
} from '../../shared/types'
import { CONTAINER_ROOT } from '../../shared/files'
import type { Bus } from '../bus'
import { createLogger } from '../log'
import { canEditAsleep, canEditMcp } from './pure'
import type { Claim, Session } from './types'

const log = createLogger('sessions')

// Changing a started session's repos and their modes, between turns
// (docs/requirements-live-session-config.md §5, §6). Apply stops the session's
// container through the ordinary stop path and changes the record; the next
// wake replaces the container (`ContainerManager.ensure`, `sameMounts`). No
// agent is ever attached while its container is replaced.

export interface LiveReposCtx {
  assertSessionWritable(sessionId: string): void
  readonly bus: Bus
  claims(s: Session): Claim[]
  drainPending(s: Session): Promise<void>
  holdsClone(s: Session): boolean
  /** RPM holds this session's clones (a review step runs or waits). */
  reviewHolds(sessionId: string): boolean
  persistNow(s: Session): Promise<void>
  push(s: Session, entry: ChatEntryBase): void
  queuedSessions(): Session[]
  schedule(): void
  readonly sessions: Map<string, Session>
  /** The session's agent kind, resolved as a start resolves it (its own
   *  instance, else the workspace default); undefined when it names none. */
  agentManifest(s: Session): Promise<AgentManifest | undefined>
  /** Every repo registered in the workspace, in its order. */
  workspaceRepos(ws: string): Promise<string[]>
  /** Whether the session's host history dir holds anything. */
  hasHostHistory(s: Session): Promise<boolean>
  /** Stop the session's container through the ordinary stop path — the one
   *  auto-stop takes: adapter detached, container stopped, clones released. */
  stopContainer(sessionId: string): Promise<void>
}

type Mounts = Pick<SessionInfo, 'role' | 'repos' | 'repoModes'>

/** The session's container is up or coming up. */
const containerUp = (s: Session): boolean => {
  const st = s.info.container?.status
  return st === 'running' || st === 'building' || st === 'post'
}

const mountsOf = (s: Session, repos: string[], repoModes: Record<string, RepoMode>): Mounts => ({
  ...(s.info.role !== undefined ? { role: s.info.role } : {}),
  repos,
  repoModes
})

/** Every repo of the session with the mode it is mounted in now. */
const currentModes = (s: Session): Record<string, RepoMode> =>
  Object.fromEntries(s.info.repos.map((r) => [r, repoMode(s.info, r)]))

const readonlySet = (m: Mounts): string[] => m.repos.filter((r) => repoModeIsReadOnly(repoMode(m, r)))

/** The mount list changes — repos, their order, or which are read-only — so
 *  the next wake replaces the container. `read` ↔ `read-locked` alone does
 *  not. The same comparison as `sameMounts`, on two records. */
export function mountsChange(a: Mounts, b: Mounts): boolean {
  if (a.repos.length !== b.repos.length || a.repos.some((r, i) => r !== b.repos[i])) return true
  const ra = readonlySet(a)
  const rb = readonlySet(b)
  return ra.length !== rb.length || ra.some((r) => !rb.includes(r))
}

/** Why `cur` → `next` would change the environment: the anchor builds the
 *  image, runs the setup script (only when writable) and names the git
 *  identity, so neither which repo it is nor whether it is writable may change
 *  on a started session (§6). */
export function anchorChange(cur: Mounts, next: Mounts): string | undefined {
  const a = anchorRepo(cur)
  const b = anchorRepo(next)
  if (a === b && (!a || repoModeIsReadOnly(repoMode(cur, a)) === repoModeIsReadOnly(repoMode(next, a)))) return undefined
  return a
    ? `The environment is built from ${a}; this would change it`
    : 'The environment is built without a repository; this would change it'
}

/** Why the session's repos cannot be changed at all right now, or undefined
 *  (§6, the whole-feature table). */
export async function liveRepoBlock(mgr: LiveReposCtx, s: Session): Promise<string | undefined> {
  if (s.info.state !== 'started') return 'Repositories can be changed on a started session.'
  if (roleForcesRead(sessionRole(s.info)) || mgr.reviewHolds(s.info.id)) return "This session's repositories are set by gurt."
  const agent = await mgr.agentManifest(s)
  const carries = !!agent?.historyCarryOver
  if (!agent || (!agent.historyPaths.length && !carries))
    return `${agent?.label ?? 'This agent'} keeps its conversation inside the container; changing repositories would lose it.`
  const kept = agent.historyPaths.length
    ? !!s.info.container?.history || (await mgr.hasHostHistory(s))
    : !!s.info.container?.id
  if (!kept)
    return 'This session started before its conversation was kept outside the container; changing repositories would lose it.'
  if (s.reposApplying || s.mcpApplying) return 'Applying the previous change.'
  const idle = s.attached
    ? canEditMcp(s) && !s.background?.length
    : canEditAsleep(s) && s.info.container?.status !== 'building' && s.info.container?.status !== 'post'
  return idle ? undefined : 'Repositories can be changed between turns.'
}

/** Why `next` cannot be applied, judged per option: the anchor, the role's
 *  needs, and every claim it takes that the session does not hold yet —
 *  against active holders and queued sessions waiting for the same clone. A
 *  repo the session does not have yet is judged as `read-locked` at least: a
 *  busy clone cannot be added in any mode (decision 6). */
export function optionBlock(mgr: LiveReposCtx, s: Session, next: Mounts): string | undefined {
  const anchor = anchorChange(s.info, next)
  if (anchor) return anchor
  const missing = missingRepoReason(next)
  if (missing) return missing
  const have = mgr.claims(s)
  const judged = {
    ...next,
    repoModes: Object.fromEntries(next.repos.map((r) => {
      const mode = repoMode(next, r)
      return [r, !s.info.repos.includes(r) && mode === 'read' ? 'read-locked' : mode]
    }))
  }
  const want = mgr.claims({ ...s, info: { ...s.info, ...judged } })
  const fresh = want.filter((c) => {
    const held = have.find((h) => h.key === c.key)
    return !held || (c.exclusive && !held.exclusive)
  })
  if (!fresh.length) return undefined
  for (const o of mgr.sessions.values()) {
    if (o.info.id === s.info.id || !mgr.holdsClone(o)) continue
    for (const theirs of mgr.claims(o)) {
      const c = fresh.find((m) => m.key === theirs.key)
      if (c && (c.exclusive || theirs.exclusive)) return `Used by ${o.info.title}`
    }
  }
  for (const o of mgr.queuedSessions()) {
    if (o.info.id === s.info.id) continue
    for (const theirs of mgr.claims(o)) {
      const c = fresh.find((m) => m.key === theirs.key)
      if (c && (c.exclusive || theirs.exclusive)) return `${o.info.title} is waiting for it`
    }
  }
  return undefined
}

function withoutKey<T>(o: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _drop, ...rest } = o
  return rest
}

/** Every repo of the workspace with what is disabled and why, for the Config
 *  tab of a started session. */
export async function liveRepoOptions(mgr: LiveReposCtx, sessionId: string): Promise<LiveRepoOptions> {
  const s = mgr.sessions.get(sessionId)
  if (!s) throw new Error('unknown session')
  const unavailable = await liveRepoBlock(mgr, s)
  const all = await mgr.workspaceRepos(s.ref.workspace)
  const names = [...s.info.repos, ...all.filter((r) => !s.info.repos.includes(r))]
  const modes = currentModes(s)
  const repos = names.map((repo) => {
    const picked = s.info.repos.includes(repo)
    const next = picked
      ? mountsOf(s, s.info.repos.filter((r) => r !== repo), withoutKey(modes, repo))
      : mountsOf(s, [...s.info.repos, repo], { ...modes, [repo]: 'read-locked' })
    const blocked = optionBlock(mgr, s, next)
    const perMode: Partial<Record<RepoMode, string>> = {}
    for (const mode of REPO_MODES) {
      if (picked && modes[repo] === mode) continue
      const reason = optionBlock(mgr, s, mountsOf(s, picked ? s.info.repos : [...s.info.repos, repo], { ...modes, [repo]: mode }))
      if (reason) perMode[mode] = reason
    }
    return { repo, picked, ...(blocked ? { blocked } : {}), modes: perMode }
  })
  return { ...(unavailable ? { unavailable } : {}), applying: !!s.reposApplying, repos }
}

/** The chat line and the agent's note for a change. */
export function describeRepoChange(cur: Mounts, next: Mounts): { line: string; preface: string } {
  const parts: string[] = []
  const paths: string[] = []
  for (const r of next.repos) {
    const m = repoMode(next, r)
    if (!cur.repos.includes(r)) {
      parts.push(`+ ${r} (${m})`)
      paths.push(`- ${CONTAINER_ROOT}/${r} — added, ${m}`)
    } else if (repoMode(cur, r) !== m) {
      parts.push(`${r}: ${repoMode(cur, r)} → ${m}`)
      paths.push(`- ${CONTAINER_ROOT}/${r} — now ${m}`)
    }
  }
  for (const r of cur.repos)
    if (!next.repos.includes(r)) {
      parts.push(`− ${r}`)
      paths.push(`- ${CONTAINER_ROOT}/${r} — removed`)
    }
  return {
    line: `Repositories changed: ${parts.join(', ')}. Applies with the next message.`,
    preface:
      'Note from gurt: the repositories of this session changed since your last turn. ' +
      'The container was recreated, so packages installed outside the repositories and running processes are gone:\n' +
      paths.join('\n')
  }
}

/**
 * Change a started session's repos and modes, between turns
 * (docs/requirements-live-session-config.md §5.1): check §6; stop the
 * container if it is up (the ordinary stop path); write the new repos and
 * modes; tell the user and, ahead of its next turn, the agent. The container
 * is replaced at the next wake, which goes through the normal start gate.
 */
export async function setLiveRepos(
  mgr: LiveReposCtx,
  sessionId: string,
  patch: { repos: string[]; repoModes?: Record<string, RepoMode> | undefined }
): Promise<void> {
  mgr.assertSessionWritable(sessionId)
  const s = mgr.sessions.get(sessionId)
  if (!s) throw new Error('unknown session')
  if (!Array.isArray(patch.repos) || patch.repos.some((r) => typeof r !== 'string') ||
    new Set(patch.repos).size !== patch.repos.length)
    throw new Error('Invalid repository list')
  const known = await mgr.workspaceRepos(s.ref.workspace)
  const unknown = patch.repos.filter((r) => !known.includes(r))
  if (unknown.length) throw new Error(`Unknown repositories: ${unknown.join(', ')}`)
  const blocked = await liveRepoBlock(mgr, s)
  if (blocked) throw new Error(blocked)
  const cur = mountsOf(s, [...s.info.repos], currentModes(s))
  const next = mountsOf(s, [...patch.repos], normalizeRepoModes(patch.repos, patch.repoModes))
  if (!mountsChange(cur, next) && next.repos.every((r) => repoMode(cur, r) === repoMode(next, r))) return
  const reason = optionBlock(mgr, s, next)
  if (reason) throw new Error(reason)
  const { line, preface } = describeRepoChange(cur, next)

  // Nothing wakes or prompts the session until the record is written: a
  // prompt that arrives waits in the queue.
  s.reposApplying = true
  s.draining = true
  mgr.bus.emit('session.changed', { sessionId })
  try {
    if (s.attached || containerUp(s)) await mgr.stopContainer(sessionId)
    if (mgr.sessions.get(sessionId) !== s) throw new Error('session no longer exists')
    // A container record from before `readonlyRepos` reads as matching any
    // read-only set. Its mounts are the ones the session has now — modes
    // could not change on a started session before this — so they are
    // stamped before the record changes, and the next wake sees the change.
    const c = s.info.container
    if (c && !c.readonlyRepos && c.repos.length === cur.repos.length && c.repos.every((r, i) => r === cur.repos[i]))
      s.info.container = { ...c, readonlyRepos: readonlySet(cur) }
    s.info.repos = [...next.repos]
    s.info.repoModes = { ...next.repoModes }
    try {
      await mgr.persistNow(s)
    } catch (e) {
      // Not on disk, so not applied: the next wake must not act on it.
      s.info.repos = [...cur.repos]
      s.info.repoModes = { ...cur.repoModes }
      throw e
    }
    // Before a queued prompt is let through below, so it carries the note.
    mgr.push(s, { kind: 'system', text: line })
    // A claim change alone keeps the container: nothing for the agent to hear.
    if (mountsChange(cur, next)) s.preface = s.preface ? `${s.preface}\n\n${preface}` : preface
    log.info('session.repos', { s: sessionId, recreate: mountsChange(cur, next) })
  } finally {
    s.reposApplying = undefined
    s.draining = false
    mgr.bus.emit('session.changed', { sessionId })
    mgr.schedule()
    if (mgr.sessions.get(sessionId) === s) void mgr.drainPending(s)
  }
}
