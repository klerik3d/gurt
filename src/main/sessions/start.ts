import type { AgentManifest } from '../../shared/agentPlugin'
import type { InvocationTag } from '../../shared/aim/types'
import type { Vocabulary } from '../../shared/agentVocabulary'
import type { SessionStateReason } from '../../shared/events'
import {
  anchorRepo,
  missingRepoReason,
  sessionRole,
  type AcpHttpMcpServer,
  type ChatEntry,
  type ChatEntryBase,
  type EnvRef,
  type McpSelection,
  type PromptContext,
  type PromptImage,
  type SessionInfo,
} from '../../shared/types'
import type { SessionSetup } from '../acpProtocol'
import { agentMain } from '../agentPlugins'
import type { Bus } from '../bus'
import type { LaunchContext } from '../containers'
import type { GurtHooks } from '../mcp/gurtServer'
import { oauthStoredAccess } from '../oauth'
import { scopeKeeper } from '../oauth/keeper'
import type { PiiMask } from '../pii'
import { servePiiRewrite, stopPiiRewrite } from '../piiRewrite'
import { resolveProxyPlan, type ResolvedProxyPlan } from '../proxy/config'
import { timedPhase } from '../provision'
import { sessionStarted, submitStart, type InvocationsCtx } from './invocations'
import { autoAllowOfMode, modeOption, modesOfOption, nextModeId, normalizeConfigOptions, normalizeModes } from './modes'
import { assertNotTemplate, mcpApplyPath, mcpEditBlock, noteConnection } from './pure'
import type { Connection, Session, SessionEvents, TurnOrigin } from './types'

// Starting a session: the MCP servers and skills it gets, the config the agent is
// given once its ACP session exists, and the start sequence itself.

export type McpLaunchContext = Pick<LaunchContext, 'remoteWorkspaceFolder' | 'proxy'>

/** What start.ts needs of the session manager: its state and the manager's own
 *  operations it calls back into. */
export interface StartCtx extends InvocationsCtx {
  readonly agentKinds: Map<string, string>
  applyAutoAllow(s: Session, conn: Connection): Promise<void>
  applyStartConfig(s: Session, conn: Connection): Promise<void>
  assertSessionWritable(id: string): void
  attach(s: Session): Promise<Connection>
  attachMcp(s: Session, ctx: LaunchContext): Promise<AcpHttpMcpServer[]>
  readonly bus: Bus
  cacheAgentConfig(s: Session): void
  connection(s: Session, ctx: LaunchContext): Promise<Connection>
  readonly connections: Map<string, Connection>
  detach(sessionId: string): void
  readonly detachEpoch: Map<string, number>
  drainPending(s: Session): Promise<void>
  emitState(s: Session, reason?: SessionStateReason, err?: unknown): void
  readonly events: SessionEvents
  gurtHooks(s: Session): GurtHooks
  keepOAuthScopeFresh(s: Session, ctx: McpLaunchContext, selection: McpSelection[] | undefined, planOpts: Parameters<typeof resolveProxyPlan>[4], pushedPlan: ResolvedProxyPlan): void
  readonly mask: PiiMask
  maskEnabled(): boolean
  materializeSkills(s: Session): Promise<void>
  noteUnattachedMcp(s: Session, attached: AcpHttpMcpServer[]): void
  persistNow(s: Session): Promise<void>
  push(s: Session, entry: ChatEntryBase): ChatEntry
  pushConfigOption(s: Session, conn: Connection, configId: string, value: string | boolean): Promise<void>
  repoConflict(s: Session): { holder: { info: Pick<SessionInfo, 'id' | 'title'> }; repo: string } | undefined
  /** RPM's entry id when this executor is a review entry (requirements-rpm-review-entry §6.2), else undefined. */
  rpmEntryOf(sessionId: string): string | undefined
  runPrompt(s: Session, text: string, context?: PromptContext[], images?: PromptImage[], origin?: TurnOrigin, tag?: InvocationTag): Promise<void>
  schedule(): void
  schedulePersist(ref: EnvRef): void
  readonly sessions: Map<string, Session>
  startMeta(agent: AgentManifest, configValues: Record<string, string | boolean> | undefined): Record<string, unknown> | undefined
  vocabulary(s: Session): Vocabulary
}

/**
 * Say so when a selected MCP server did not make it into the descriptors the
 * agent is about to receive — the scope the session got is not the scope the
 * user picked, and the difference is otherwise invisible from the outside.
 *
 * Both sources are routed now (built-ins through gurt's host listeners,
 * registry entries straight from the proxy), so landing here means the id did
 * not resolve at all: the workspace no longer offers it, or its credential
 * refused to resolve — an unresolvable credential blocks, it never falls back
 * to an unauthenticated call. `attachMcp` logs the reason immediately above.
 *
 * Rides the session's provisioning log, where the rest of "what happened on
 * the way up" is written.
 */
export function noteUnattachedMcp(mgr: StartCtx, s: Session, attached: AcpHttpMcpServer[]): void {
  for (const sel of s.pendingMcp ?? s.info.mcp ?? []) {
    if (attached.some((m) => m.name === sel.id)) continue
    mgr.bus.emit('provision.log', {
      key: s.info.id,
      line: `[mcp] "${sel.id}" is selected but is not in this session's scope — the agent will not see it`
    })
  }
}

/**
 * Everything the agent needs to reach an MCP server, in the order it has to
 * happen (docs/requirements-mcp-proxy.md §4.3, §5.3):
 *
 *   1. gurt's own host listeners come up (`github`, `gurt`), each on its own
 *      port with its own token — the `host` upstreams of the scope below;
 *   2. the scope is built from the session's selection resolved against the
 *      workspace registry and the credential store, and *pushed to the proxy*;
 *   3. the descriptors the agent receives are returned — every one of them a
 *      `http://gurt-proxy:8100/mcp/<token>/<id>` URL.
 *
 * So the session container holds a URL and an opaque token, and never an MCP
 * credential, never a host token, and never an upstream address (§2). It runs
 * before the adapter opens a session. A live MCP edit also pushes the new
 * scope here before asking the current adapter to resume with those routes.
 */
export async function attachMcp(
  mgr: StartCtx, s: Session, ctx: McpLaunchContext, desired?: McpSelection[]
): Promise<AcpHttpMcpServer[]> {
  // `detach` may run while this is awaiting (a token refresh inside the plan,
  // a host listener coming up): a watch armed after it would outlive the
  // teardown it was supposed to be undone by.
  const epoch = mgr.detachEpoch.get(s.info.id) ?? 0
  const selection = desired ?? s.pendingMcp ?? s.info.mcp
  // A renewal of the old selection must not enqueue a push after this edit.
  if (s.mcpApplying) scopeKeeper.unwatch(s.info.id)
  const isCurrent = () => (mgr.detachEpoch.get(s.info.id) ?? 0) === epoch && mgr.sessions.get(s.info.id) === s
  if (!isCurrent()) throw new Error('The session disconnected')
  const hosted = [
    ...(await mgr.events.resolveMcpServers(s.ref, s.info.id, anchorRepo(s.info), selection)),
    await mgr.events.resolveGurtServer(s.ref, s.info.id, mgr.gurtHooks(s))
  ]
  // A masking session's MCP traffic is rewritten at the proxy (§9.2) through
  // the host's endpoint; any other session's is forwarded as it always was.
  let piiUrl: string | undefined
  if (mgr.maskEnabled()) piiUrl = await servePiiRewrite(s.info.id, mgr.mask)
  else stopPiiRewrite(s.info.id)
  // Captured once: the live-scope refresh below rebuilds exactly this scope,
  // with only the tokens renewed — it is not a second way to apply an edit.
  const planOpts = {
    piiUrl,
    // One URL per built-in, because gurt still runs one listener per (session,
    // mcp id); §10.4 collapses these into a single `hostMcpUrl`.
    hostMcpUrls: Object.fromEntries(hosted.map((m) => [m.name, m.url])),
    network: s.info.network,
    proxyBase: ctx.proxy.base
  }
  const plan = await resolveProxyPlan(s.ref, s.info.id, ctx.proxy.token, selection, planOpts)
  for (const line of plan.errors)
    mgr.bus.emit('provision.log', { key: s.info.id, line: `[mcp] ${line}` })
  const attached = [...plan.mcpServers, ...plan.recoverable]
  if (!isCurrent()) throw new Error('The session disconnected')
  if (desired) {
    const unavailable = desired.filter(({ id }) => !plan.mcpServers.some((server) => server.name === id))
    if (unavailable.length) throw new Error(`Could not attach MCP servers: ${unavailable.map(({ id }) => id).join(', ')}`)
  }
  await mgr.events.pushProxyScope(s.info.id, plan.config)
  if (!isCurrent()) throw new Error('The session disconnected')
  mgr.keepOAuthScopeFresh(s, ctx, selection, planOpts, plan)
  if (!desired) {
    s.attachedMcp = plan.mcpServers.map(({ name }) => name)
    mgr.noteUnattachedMcp(s, attached)
  }
  return attached
}

/**
 * An MCP access token rides in the scope the proxy reads and has a short
 * life, so a session that outlives it would start answering 401
 * (docs/requirements-oauth-credentials.md §5.2). The keeper refreshes the
 * linked `oauth` entries ahead of expiry and calls back here to rewrite the
 * scope — the proxy watches the file, and the agent's URL and token do not
 * change. No-op for a session whose servers link no `oauth` entry.
 *
 * A rebuild that lost a route to a failed refresh pushes nothing: the old
 * scope still holds a token for a few more minutes, which beats removing the
 * server from a running session.
 */
export function keepOAuthScopeFresh(mgr: StartCtx, s: Session,
  ctx: McpLaunchContext,
  selection: McpSelection[] | undefined,
  planOpts: Parameters<typeof resolveProxyPlan>[4],
  pushedPlan: ResolvedProxyPlan): void {
  const oauthIds = pushedPlan.oauthCredentialIds
  // The scope the proxy holds. A rebuild keeps the routes whose credential
  // failed *this time* exactly as they are here: dropping a server from a
  // running session over a transient failure of another entry's refresh is
  // worse than leaving its old token to run out.
  let last = pushedPlan.config
  // One rebuild at a time per session: two entries' timers can fire together,
  // and each rebuild composes from the store as it is when its turn comes, so
  // the last push is always the newest — never an older plan landing late.
  let queue: Promise<unknown> = Promise.resolve()
  const serially = <T,>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.catch(() => {}).then(fn)
    queue = run
    return run
  }
  scopeKeeper.watch(
    s.info.id,
    oauthIds,
    {
      rebuild: (isCurrent, credentialId, token) =>
        serially(async () => {
          if (!isCurrent()) return
          // No second refresh: the renewed entry's token is the one the keeper
          // just resolved, and the others are used as stored while still
          // valid — a refresh here would persist, and short-lived tokens would
          // chase their own writes.
          const reuse: Record<string, string> = {}
          for (const id of oauthIds) {
            const stored = id === credentialId ? token : await oauthStoredAccess(id)
            if (stored) reuse[id] = stored
          }
          const plan = await resolveProxyPlan(
            s.ref,
            s.info.id,
            ctx.proxy.token,
            selection,
            planOpts,
            reuse
          )
          // Only the entry being renewed can fail this renewal.
          const failed = plan.oauthErrors[credentialId]
          if (failed) throw new Error(failed)
          // A route whose own credential failed *this time* keeps its previous
          // upstream. Only those: a route that is simply gone (the entry was
          // deleted or edited out of the registry meanwhile) stays gone.
          for (const [route, upstream] of Object.entries(last.mcp)) {
            if (upstream.kind !== 'registry' || route in plan.config.mcp) continue
            const atRisk = plan.oauthRoutes[route]?.some((cid) => plan.oauthErrors[cid])
            if (atRisk) plan.config.mcp[route] = upstream
          }
          if (!isCurrent()) return
          await mgr.events.pushProxyScope(s.info.id, plan.config)
          last = plan.config
        }),
      onProblem: (message) =>
        mgr.bus.emit('provision.log', {
          key: s.info.id,
          line: `[mcp] could not renew an MCP sign-in for this running session — ${message}`
        })
    },
    pushedPlan.oauthTokens
  )
}

/**
 * Stage this session's skills on the host, and say on its provision log which
 * selected names resolved to nothing.
 *
 * Reported rather than thrown, the way `resolveProxyPlan`'s errors are: a
 * skill deleted behind a draft is the user's to notice and fix, and refusing
 * to start over it would strand the session on a problem the picker already
 * shows as an error row (docs/requirements-skills.md §4.4).
 */
export async function materializeSkills(mgr: StartCtx, s: Session): Promise<void> {
  if (!s.info.skills?.length) return
  const { missing } = await mgr.events.materializeSkills(
    s.ref.workspace,
    s.ref.task,
    s.info.id,
    s.info.skills
  )
  for (const name of missing)
    mgr.bus.emit('provision.log', {
      key: s.info.id,
      line: `[skills] "${name}" is not in this workspace's registry — not mounted`
    })
}

/** Provision (if needed), open the ACP session, and send the start prompt. */
export async function startSession(mgr: StartCtx, sessionId: string, by: 'user' | 'scheduler'): Promise<void> {
  const s = mgr.sessions.get(sessionId)
  if (!s || s.info.state === 'starting' || s.info.state === 'started') return
  // A watcher stopped while it waited in the queue never starts (§3).
  if (s.info.role === 'watcher' && s.info.watcher?.end) {
    s.info.state = 'draft'
    s.info.queuedAt = undefined
    mgr.bus.emit('tree.changed', undefined)
    mgr.emitState(s, by)
    return
  }
  mgr.bus.emit('session.activity', { sessionId: s.info.id })
  s.info.state = 'starting'
  s.startInFlight = true
  // Launched: whatever becomes of this start, the draft is the user's now.
  s.info.handedOff = true
  s.info.queuedAt = undefined
  s.startError = undefined
  s.startedAt = Date.now()
  s.startTiming = { since: s.startedAt, promptSent: false }
  s.turns = 0
  mgr.bus.emit('tree.changed', undefined)
  mgr.emitState(s, by)
  mgr.bus.emit('session.changed', { sessionId })
  try {
    // Gate 4: every start path funnels here, so the gate is checked once,
    // here — the scheduler pre-checks it to pick queue items, "Run now"
    // doesn't need to. Only the roles that need a repo are refused one-less.
    const missing = missingRepoReason(s.info)
    if (missing) throw new Error(missing)
    assertNotTemplate(s.info)
    const conflict = mgr.repoConflict(s)
    if (conflict)
      throw new Error(
        `repository "${conflict.repo}" is in use by session "${conflict.holder.info.title}" — queue this one instead`
      )
    // Before the container is resolved: `resolveLaunch` provisions it, and
    // the read-only bind it adds points at the directory this call fills
    // (docs/requirements-skills.md §5). Re-run on every start, so a skill
    // edited in Settings between two starts of the same draft is delivered as
    // it is now.
    await mgr.materializeSkills(s)
    const ctx = await mgr.events.resolveLaunch(s.info.id)
    s.remoteCwd = ctx.remoteWorkspaceFolder
    // Before the adapter, not after: the agent must never observe a proxy
    // that has no scope, and its environment names that proxy from its first
    // instruction.
    const mcpServers = await mgr.attachMcp(s, ctx)
    const conn = await mgr.connection(s, ctx)
    // Picks the adapter reads from `_meta` (model/effort, for one that does)
    // ride it so the very first turn already runs on them; any other picks
    // (e.g. fast mode) are reconciled below, before the prompt.
    const meta = mgr.startMeta(ctx.agent, s.info.configValues)
    const result = await timedPhase(s.info.id, 'acp-session-new', () =>
      conn.protocol.newSession({ cwd: ctx.remoteWorkspaceFolder, mcpServers, meta })
    )
    s.acpSessionId = result.sessionId
    // The version it was created under, for every later resume.
    s.acpSessionVersion = conn.protocol.version === 2 ? 2 : undefined
    noteConnection(s, conn.protocol)
    s.modes = normalizeModes(result.modes) ?? s.modes
    s.configOptions = normalizeConfigOptions(result.configOptions, ctx.agent.id)
    if (result.commands) s.commands = result.commands
    s.attached = true
    s.info.state = 'started'
    await mgr.applyStartConfig(s, conn)
    mgr.cacheAgentConfig(s)
    await mgr.applyAutoAllow(s, conn)
    mgr.bus.emit('tree.changed', undefined)
    mgr.emitState(s, by)
    mgr.schedulePersist(s.ref)
    sessionStarted(mgr, s)
    const startImages = s.startImages
    s.startImages = undefined
    if (s.info.role === 'watcher') {
      // Stopped while it was starting: the start prompt is never sent (§3).
      if (s.info.watcher?.end) return
      s.ranOrigin = 'user'
      s.guardStart = true
    }
    // A review entry (requirements-rpm-review-entry §6.2): the first message is
    // the review's goal, not a task — the executor gets no turn and stays idle,
    // and RPM opens the run. On disk first: a crash before the event leaves a
    // started session that RPM's recovery finds.
    const entry = sessionRole(s.info) === 'executor' ? mgr.rpmEntryOf(s.info.id) : undefined
    if (entry) {
      await mgr.persistNow(s)
      mgr.bus.emit('session.rpmEntry', { sessionId: s.info.id, ref: s.ref, entry })
      return
    }
    // A reviewer's start prompt is RPM's message (t3v2 §6.4): it settles with
    // the review's key and shows as RPM's line.
    const rev = s.info.reviewerOf
    const line = s.startLine
    s.startLine = undefined
    // `runPrompt` sets `promptRunning` before its first await: the start is
    // a turn from here on.
    s.startInFlight = undefined
    await mgr.runPrompt(s, s.info.startPrompt, undefined, startImages,
      rev ? { origin: 'rpm', key: rev.key, ...(line ? { line } : {}) } : undefined,
      submitStart(mgr, s))
  } catch (e) {
    // Deleted while the start was in flight (the user saw the misconfigured
    // session go up and pulled it). The delete already took down everything
    // that existed by then, and the container manager removes one that came
    // up after it — so there is no state left to fail into, and nothing to
    // announce about a session the tree no longer has.
    if (mgr.sessions.get(sessionId) !== s) return
    const message = e instanceof Error ? e.message : String(e)
    s.info.state = 'draft'
    s.info.queuedAt = undefined
    s.startError = message
    mgr.push(s, { kind: 'system', text: `start failed: ${message}` })
    mgr.bus.emit('tree.changed', undefined)
    mgr.emitState(s, 'start-failed', e)
    mgr.schedulePersist(s.ref)
    // A failed start must not block the queue — let the next item try.
    mgr.schedule()
  } finally {
    s.startTiming = undefined
    // A start that ended without its prompt (failed, a watcher stopped meanwhile).
    if (s.startInFlight) {
      s.startInFlight = undefined
      mgr.bus.emit('session.changed', { sessionId: s.info.id })
    }
  }
}

/** Build the `_meta` passed to `session/new`, the resume (`session/load` /
 *  `session/resume`) and a rewind's `session/fork` from a
 *  draft's chosen config — the kind's plugin says what its adapter reads
 *  (`sessionMeta`). Returns undefined when there is nothing to forward. */
export function startMeta(agent: AgentManifest,
  configValues: Record<string, string | boolean> | undefined): Record<string, unknown> | undefined {
  if (!configValues) return undefined
  return agentMain(agent.id)?.sessionMeta?.(configValues)
}

/** Reconcile a freshly-opened session against the draft's chosen config values:
 *  for every pick whose live current value differs, push it via
 *  `session/set_config_option`. Runs before the first prompt so the turn uses
 *  the intended settings even for options `_meta` can't carry (e.g. fast mode).
 *  Best-effort — a rejected option is logged, not fatal. */
export async function applyStartConfig(mgr: StartCtx, s: Session, conn: Connection): Promise<void> {
  const values = s.info.configValues
  if (!values) return
  // The model first: picking one may rewrite its siblings (another model's
  // effort levels, reset to its default), so an effort set before it would be
  // lost. The picks keep the order they were made in, which may be either.
  const isModel = (id: string): boolean => s.configOptions?.find((o) => o.id === id)?.category === 'model'
  const ordered = Object.entries(values).sort(([a], [b]) => Number(isModel(b)) - Number(isModel(a)))
  for (const [configId, value] of ordered) {
    const opt = s.configOptions?.find((o) => o.id === configId)
    // Skip when the option isn't offered here or already holds the value.
    if (!opt || opt.currentValue === value) continue
    try {
      await mgr.pushConfigOption(s, conn, configId, value)
    } catch (e) {
      mgr.push(s, {
        kind: 'system',
        text: `could not set ${configId}: ${e instanceof Error ? e.message : String(e)}`
      })
    }
  }
}

/** Issue one `session/set_config_option` and adopt the echoed option set. The
 *  agent may rewrite sibling options (picking a model swaps its effort levels),
 *  so we replace `s.configOptions` wholesale from the response. */
export async function pushConfigOption(mgr: StartCtx, s: Session,
  conn: Connection,
  configId: string,
  value: string | boolean): Promise<void> {
  if (!s.acpSessionId) throw new Error('session was never started')
  const res = await conn.protocol.setConfigOption(s.acpSessionId, configId, value)
  const next = normalizeConfigOptions(res.configOptions, mgr.agentKinds.get(s.info.agent ?? ''))
  if (next) s.configOptions = next
}

/** Switch the freshly (re)opened ACP session into the mode it belongs in —
 *  the user's own last pick, or the one implied by the session-start
 *  auto/manual choice (see {@link nextModeId}). Best-effort: unknown mode
 *  sets are left alone.
 *
 *  An agent session without modes (ACP v2) keeps its mode in a config option
 *  its kind's plugin names (`ModeWords.option`): the same choice is put into
 *  that option. Without one, nothing is switched — an auto-allowing session
 *  then has its permission requests answered by gurt (`onPermission`). */
export async function applyAutoAllow(mgr: StartCtx, s: Session, conn: Connection): Promise<void> {
  if (!s.acpSessionId) return
  const words = mgr.vocabulary(s).modes
  const opt = conn.protocol.capabilities.modes ? undefined : modeOption(s.configOptions, words)
  if (!conn.protocol.capabilities.modes && !opt) return
  const target = nextModeId(s.info, opt ? modesOfOption(opt) : s.modes, words)
  if (!target) return
  try {
    if (opt) {
      await mgr.pushConfigOption(s, conn, opt.id, target)
    } else {
      await conn.protocol.setMode(s.acpSessionId, target)
      if (s.modes) s.modes.currentModeId = target
    }
    // The mode chips read `modes.currentModeId`; a start/reattach that lands
    // in a different mode than the last snapshot showed has to say so, or the
    // popup keeps highlighting the mode the session left behind. (claude-code
    // also sends `current_mode_update` for this — an agent that does not is
    // exactly the case this covers.)
    mgr.cacheAgentConfig(s)
    mgr.bus.emit('session.changed', { sessionId: s.info.id })
  } catch (e) {
    mgr.push(s, {
      kind: 'system',
      text: `could not set mode: ${e instanceof Error ? e.message : String(e)}`
    })
  }
}

/** Change a live agent-reported config option (model, effort, fast-mode, …) via
 *  ACP `session/set_config_option`. Also records the choice on the draft-time
 *  `configValues` so it survives a detach and re-applies on the next start, and
 *  refreshes the agent cache with the new option set. */
export async function setConfigOption(mgr: StartCtx, sessionId: string, configId: string, value: string | boolean): Promise<void> {
  mgr.assertSessionWritable(sessionId)
  const s = mgr.sessions.get(sessionId)
  if (!s) throw new Error('unknown session')
  // A sleeping session is woken first — attach brings the container up and
  // session/loads, with the usual "resuming…" indicator and repo-clone gate —
  // so the change applies to the live agent and is validated by it right now,
  // exactly like a change on a running session.
  const conn = await mgr.attach(s)
  try {
    await mgr.pushConfigOption(s, conn, configId, value)
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    // The agent validates a pick against what its own picker currently
    // offers — and that list may only contain a model the CLI wasn't
    // launched pinned to (claude-code's does, see `startMeta`) once this
    // session's adapter has been restarted with it already set. Recording
    // the choice anyway means the next `session/new`/`session/load` sends
    // it via `_meta` and the agent comes up already offering it, instead of
    // the pick silently reverting.
    if (/invalid value/i.test(message)) {
      s.info.configValues = { ...s.info.configValues, [configId]: value }
      mgr.schedulePersist(s.ref)
      throw new Error(
        `agent does not offer ${configId} ${value} in this session; it will be pinned on the next start`,
        { cause: e }
      )
    }
    throw e
  }
  s.info.configValues = { ...s.info.configValues, [configId]: value }
  // In an agent session without modes, its mode-like option *is* the mode:
  // the pick is what a reattach restores, and it keeps the auto/manual
  // preference in step — exactly what picking an ACP mode does (`setMode`).
  const words = mgr.vocabulary(s).modes
  const modeOpt = conn.protocol.capabilities.modes ? undefined : modeOption(s.configOptions, words)
  if (modeOpt?.id === configId && typeof value === 'string') {
    s.info.modeId = value
    const name = modeOpt.options?.find((o) => o.value === value)?.name ?? ''
    const auto = autoAllowOfMode({ id: value, name }, words)
    if (auto !== undefined) s.info.autoAllow = auto
  }
  // Confirm the change in the timeline. Failures already leave system entries
  // ("could not set …"); a success was only visible as the popup's highlight,
  // which is gone the moment the popup closes — and the switch itself is
  // history: it changes how everything below it in the feed should be read.
  // Read names from the post-push option set — the agent may have rewritten it.
  const opt = s.configOptions?.find((o) => o.id === configId)
  const picked = opt?.options?.find((o) => o.value === value)?.name
  const shown = picked ?? (typeof value === 'boolean' ? (value ? 'on' : 'off') : value)
  mgr.push(s, { kind: 'system', text: `${opt?.name ?? configId} → ${shown}` })
  mgr.cacheAgentConfig(s)
  mgr.bus.emit('session.changed', { sessionId })
  mgr.schedulePersist(s.ref)
}

/** Ask the live adapter to resume the session with `mcpServers`, take the
 *  config options and commands it reports back, and re-apply the start config
 *  and auto-allow on top. `afterResume` runs right after the resume returns. */
async function resumeWithMcp(mgr: StartCtx, s: Session, conn: Connection, acpSessionId: string,
  setup: Omit<SessionSetup, 'mcpServers'>, mcpServers: AcpHttpMcpServer[], afterResume?: () => void): Promise<void> {
  const result = await conn.protocol.resumeSession(acpSessionId, { ...setup, mcpServers }, true)
  afterResume?.()
  s.configOptions = normalizeConfigOptions(result.configOptions, conn.agent) ?? s.configOptions
  s.commands = result.commands ?? s.commands
  await mgr.applyStartConfig(s, conn)
  await mgr.applyAutoAllow(s, conn)
}

/** Change a started session's MCP servers between turns, by whichever path
 *  reaches it (`mcpApplyPath`, docs/requirements-live-session-config.md §4):
 *  - asleep: only the record changes; the next wake attaches the new list;
 *  - in place (ACP v2 that applies it): push the new scope to the proxy and
 *    resume the live adapter with the new routes;
 *  - reconnect (anything else): a fresh adapter process, resumed with the
 *    new list. The container stays up.
 *  On failure, the previous selection is restored; if even that fails, the
 *  session is disconnected and its proxy scope revoked. */
export async function setLiveMcp(mgr: StartCtx, sessionId: string, selection: McpSelection[]): Promise<void> {
  mgr.assertSessionWritable(sessionId)
  const s = mgr.sessions.get(sessionId)
  if (!s) throw new Error('unknown session')
  if (!Array.isArray(selection) || selection.some((item) => !item ||
    typeof item.id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(item.id) || item.id === 'gurt' ||
    (item.mode !== 'read-only' && item.mode !== 'full')) ||
    new Set(selection.map(({ id }) => id)).size !== selection.length)
    throw new Error('Invalid MCP selection')
  const conn = mgr.connections.get(sessionId)
  const path = mcpApplyPath(s, conn)
  const blocked = mcpEditBlock(s, path)
  if (blocked) throw new Error(blocked)
  const old = s.info.mcp
  const same = selection.length === (old?.length ?? 0) &&
    selection.every(({ id, mode }) => old?.some((item) => item.id === id && item.mode === mode))
  if (path === 'asleep') {
    if (same) return
    // Nothing wakes the session while the write runs: a wake would attach
    // the new list from the record and could keep it after the write failed.
    // A prompt that arrives waits in the queue.
    s.draining = true
    s.mcpApplying = true
    mgr.bus.emit('session.changed', { sessionId })
    s.info.mcp = selection
    try {
      await mgr.persistNow(s)
    } catch (e) {
      // Not on disk, so not applied: the next wake must not pick it up.
      if (old) s.info.mcp = old
      else delete s.info.mcp
      throw e
    } finally {
      s.mcpApplying = undefined
      s.draining = false
      mgr.bus.emit('session.changed', { sessionId })
      if (mgr.sessions.get(sessionId) === s) void mgr.drainPending(s)
      mgr.bus.emit('session.mcpSettled', { sessionId })
    }
    mgr.bus.emit('session.changed', { sessionId })
    return
  }
  if (same && selection.every(({ id }) => s.attachedMcp?.includes(id))) return
  if (path === 'reconnect') return reconnectWithMcp(mgr, s, selection)
  if (!s.acpSessionId || !conn?.mcpContext) throw new Error('The session disconnected')

  const acpSessionId = s.acpSessionId
  const ctx = conn.mcpContext
  const live = () => mgr.sessions.get(sessionId) === s && mgr.connections.get(sessionId) === conn &&
    s.attached && s.acpSessionId === acpSessionId && !conn.expectedExit
  const assertLive = () => { if (!live()) throw new Error('The session disconnected') }
  s.draining = true
  s.mcpApplying = true
  mgr.bus.emit('session.activity', { sessionId })
  mgr.bus.emit('session.changed', { sessionId })
  const setup = { cwd: s.remoteCwd ?? ctx.remoteWorkspaceFolder }
  let resumeSent = false
  try {
    const mcpServers = await attachMcp(mgr, s, ctx, selection)
    assertLive()
    if (s.pendingPermissions.size || (s.agentState && s.agentState !== 'idle'))
      throw new Error('The agent started working while preparing MCP servers')
    resumeSent = true
    await resumeWithMcp(mgr, s, conn, acpSessionId, setup, mcpServers, assertLive)
    assertLive()
    s.info.mcp = selection
    s.attachedMcp = mcpServers.map(({ name }) => name)
    mgr.cacheAgentConfig(s)
    mgr.schedulePersist(s.ref)
  } catch (e) {
    if (live()) {
      try {
        const mcpServers = await attachMcp(mgr, s, ctx)
        if (resumeSent && live()) {
          await resumeWithMcp(mgr, s, conn, acpSessionId, setup, mcpServers)
          mgr.cacheAgentConfig(s)
        }
      } catch {
        if (live()) {
          mgr.detach(sessionId)
          await mgr.events.revokeProxyScope(sessionId)
        }
        throw new Error('MCP changes failed and the previous setup could not be restored. Send a message to reconnect.')
      }
    }
    const message = e instanceof Error ? e.message : String(e)
    throw new Error(ctx.proxy.token ? message.replaceAll(ctx.proxy.token, '[redacted]') : message, { cause: e })
  } finally {
    s.mcpApplying = undefined
    s.draining = false
    mgr.bus.emit('session.changed', { sessionId })
    if (mgr.sessions.get(sessionId) === s) void mgr.drainPending(s)
    mgr.bus.emit('session.mcpSettled', { sessionId })
  }
}

/** The reconnect path of {@link setLiveMcp}: kill the adapter (the container
 *  stays up), and attach a fresh one — the same reattach a wake does, which
 *  rebuilds the proxy scope from the record and resumes the agent session
 *  (`session/load` on v1, `session/resume` on v2) with the new list. The
 *  record carries the new selection while it attaches; a failure puts the
 *  old one back and attaches again with it. */
/** Kill the session's adapter (the container stays up) so the next attach
 *  spawns a fresh one. The killed process is taken out of the slot at once
 *  and marked superseded: otherwise the next attach could find it still
 *  cached, and its late exit would reset the session its successor runs. */
export function dropAdapter(mgr: Pick<StartCtx, 'connections' | 'detach'>, sessionId: string): void {
  const conn = mgr.connections.get(sessionId)
  mgr.detach(sessionId)
  if (!conn) return
  conn.superseded = true
  if (mgr.connections.get(sessionId) === conn) mgr.connections.delete(sessionId)
}

async function reconnectWithMcp(mgr: StartCtx, s: Session, selection: McpSelection[]): Promise<void> {
  const sessionId = s.info.id
  const old = s.info.mcp
  s.draining = true
  s.mcpApplying = true
  mgr.bus.emit('session.activity', { sessionId })
  mgr.bus.emit('session.changed', { sessionId })
  /** Back to the old list: the record, the scope and a fresh adapter on it. */
  const restore = async (cause: unknown): Promise<void> => {
    s.pendingMcp = undefined
    if (old) s.info.mcp = old
    else delete s.info.mcp
    if (mgr.sessions.get(sessionId) !== s) return
    dropAdapter(mgr, sessionId)
    try {
      await mgr.attach(s)
    } catch {
      mgr.detach(sessionId)
      await mgr.events.revokeProxyScope(sessionId)
      throw new Error('MCP changes failed and the previous setup could not be restored. Send a message to reconnect.', { cause })
    }
  }
  try {
    // Prepared against the live adapter's context first, as the in-place path
    // does: a server that cannot be attached fails here, before the adapter
    // is touched, and the old scope is pushed back.
    const ctx = mgr.connections.get(sessionId)?.mcpContext
    if (ctx) {
      try {
        await attachMcp(mgr, s, ctx, selection)
      } catch (e) {
        await attachMcp(mgr, s, ctx).catch(() => undefined)
        throw e
      }
    }
    // The reattach reads the new list from `pendingMcp`; the record keeps the
    // old one until the adapter has resumed with it, so nothing persisted in
    // the meantime (another session's save of the same file) carries it.
    s.pendingMcp = selection
    dropAdapter(mgr, sessionId)
    try {
      await mgr.attach(s)
      // The reattach builds its own plan and, unlike the check above, drops a
      // server it cannot attach instead of failing: what actually came up
      // decides, not what was checked a moment earlier.
      const missing = selection.filter(({ id }) => !s.attachedMcp?.includes(id))
      if (missing.length) throw new Error(`Could not attach MCP servers: ${missing.map(({ id }) => id).join(', ')}`)
      s.info.mcp = selection
      s.pendingMcp = undefined
      // Applied only once it is on disk: a failed write goes back to the old
      // list everywhere — the record, the scope and the adapter.
      await mgr.persistNow(s)
    } catch (e) {
      await restore(e)
      throw e
    }
  } finally {
    s.pendingMcp = undefined
    s.mcpApplying = undefined
    s.draining = false
    mgr.bus.emit('session.changed', { sessionId })
    if (mgr.sessions.get(sessionId) === s) void mgr.drainPending(s)
    mgr.bus.emit('session.mcpSettled', { sessionId })
  }
}

/** Ask the agent to stop one of an attached session's background tasks. */
export async function stopBackgroundTask(mgr: StartCtx, sessionId: string, kind: string, id: string): Promise<void> {
  mgr.assertSessionWritable(sessionId)
  const s = mgr.sessions.get(sessionId)
  const protocol = mgr.connections.get(sessionId)?.protocol
  if (!s?.attached || !s.acpSessionId || !protocol?.stopBackgroundTask)
    throw new Error('Background task cannot be stopped')
  await protocol.stopBackgroundTask(s.acpSessionId, { kind, id })
}
