// ACP v2 (the Preview) behind the protocol interface. Schemas: `../acpV2.ts`.
//
// What differs from v1, as far as gurt is concerned:
//
//  - The turn. `session/prompt` answers once the message is *inserted* (with
//    its `messageId`); the turn ends with an `idle` `state_update`, which
//    carries the stop reason (`error` included). A JSON-RPC error on
//    `session/prompt` means the message was not inserted.
//  - Upserts. Messages and tool calls are entities keyed by id: an update
//    creates or patches, a chunk appends. One `tool_call_update` replaces v1's
//    `tool_call` + `tool_call_update` pair.
//  - Subagents. An agent may announce child sessions (`subagent_update`) and
//    then talk about them under their own session ids. gurt has no subagent
//    view: each child becomes one placeholder on its root session's timeline.
//  - No modes (config options only), no client `fs/*` / `terminal/*`, and no
//    `session/load` — `session/resume`, here without replay.
//
// This module is only ever built after a successful v2 `initialize` (see
// `negotiate.ts`), so it installs its handlers on a peer that already speaks v2.
import { randomUUID } from 'node:crypto'
import type { CommandInfo, PermissionOption } from '../../shared/types'
import { parseOrDrop, type AcpToolContent } from '../acp'
import * as W from '../acpV2'
import { formatRpcError } from '../jsonrpc'
import { ACP_REQUEST_TIMEOUT_MS } from '../sessions/pure'
import { TurnSignal, type OpenTurn } from './turnSignal'
import type {
  AcpProtocol,
  AgentEvent,
  PermissionAnswer,
  ProtocolCapabilities,
  ProtocolSink,
  SessionSetup,
  TurnEnd
} from './types'
import type { ProtocolPeer } from './v1'

const CONTROL = { timeoutMs: ACP_REQUEST_TIMEOUT_MS }

/** `-32800` (Request cancelled): what a prompt that `session/cancel` dropped
 *  before it was inserted is answered with. */
const REQUEST_CANCELLED = -32800

/**
 * How long a cancelled turn may stay open once the session is idle. A v2 agent
 * ends a cancelled turn with `idle` (`cancelled`), or refuses the prompt it had
 * not inserted yet with `-32800`; but a cancel that reaches a session that is
 * already idle needs no update at all, and a prompt whose work went unnoticed
 * (see `prompt`) would otherwise wait forever. After this grace, an idle
 * session's cancelled turn ends here.
 */
export const CANCEL_GRACE_MS = 5000

/** Who gurt is, in the role-agnostic form v2 requires on `initialize`. */
export const CLIENT_INFO = { name: 'gurt', title: 'gurt', version: '1' }

/**
 * The v2 `initialize` params. gurt advertises no client capability: v2 has no
 * client `fs/*` / `terminal/*` at all, and gurt offers no terminal sign-in,
 * elicitation, prompt suggestions or command extras. (Support markers are
 * objects in v2 — an absent one is unsupported, so `{}` says "none".)
 */
export function initializeParams(): Record<string, unknown> {
  return { protocolVersion: 2, capabilities: {}, info: CLIENT_INFO }
}

type InitializeResult = ReturnType<typeof W.INITIALIZE_RESULT.parse>

/** The `_meta` member of a setup request, when there is one to send. */
const metaOf = (setup: SessionSetup): { _meta?: Record<string, unknown> } =>
  setup.meta ? { _meta: setup.meta } : {}

const setupParams = (setup: SessionSetup): Record<string, unknown> => ({
  cwd: setup.cwd,
  mcpServers: setup.mcpServers,
  ...metaOf(setup)
})

/** The text of a list of content blocks — what the timeline shows of them. */
function textOf(blocks: readonly unknown[]): string {
  let text = ''
  for (const b of blocks) {
    const block = W.CONTENT_BLOCK.safeParse(b)
    if (block.success && block.data.type === 'text') text += block.data.text ?? ''
  }
  return text
}

/**
 * v2 tool-call content, mapped onto the v1 shape the timeline preview
 * (`toolDetail`) already flattens. Text content maps as is. A diff is file
 * operations plus an optional `git_patch`: the preview shows the patch (its
 * `+`/`-` lines get the diff tint) under the files it touches, or the
 * operations alone. Agent-owned terminals and child-session links carry
 * nothing to show here (their output streams elsewhere) and are left out.
 */
export function toolContent(items: readonly unknown[]): AcpToolContent {
  const out: AcpToolContent = []
  for (const raw of items) {
    const item = W.TOOL_CONTENT_ITEM.safeParse(raw)
    if (!item.success) continue
    const c = item.data
    if (c.type === 'content' && c.content) {
      out.push({ type: 'content', content: { type: c.content.type, text: c.content.text } })
    } else if (c.type === 'diff') {
      const changes = c.changes ?? []
      const paths = changes.map((ch) => ch.path).filter((p): p is string => !!p)
      const ops = changes
        .map((ch) => `${ch.operation ?? 'change'} ${ch.oldPath ? `${ch.oldPath} → ` : ''}${ch.path ?? ''}`.trim())
        .join('\n')
      out.push({ type: 'diff', path: paths.join(', '), newText: c.patch?.text ?? ops })
    }
  }
  return out
}

/** v2 `availableCommands` (each tagged `command`, `skill`, …) as gurt lists them. */
export function commandsOf(list: readonly unknown[] | null | undefined): CommandInfo[] | undefined {
  if (!list) return undefined
  const out: CommandInfo[] = []
  for (const raw of list) {
    const c = W.COMMAND.safeParse(raw)
    if (c.success) out.push({ name: c.data.name, ...(c.data.description ? { description: c.data.description } : {}) })
  }
  return out
}

/**
 * v2 config options in the v1 wire shape `sessions/modes.ts` normalizes: v2
 * renamed the option's `id` to `configId` and a select group's `group` to
 * `groupId`. Nothing else is touched (stage 3 owns config options proper).
 */
export function v1ConfigOptions(list: readonly unknown[] | null | undefined): unknown[] | undefined {
  if (!list) return undefined
  return list.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
    const o = raw as Record<string, unknown>
    const groups = o['options']
    const options = Array.isArray(groups)
      ? groups.map((g: unknown) => {
          if (!g || typeof g !== 'object' || Array.isArray(g)) return g
          const group = g as Record<string, unknown>
          return 'groupId' in group && !('group' in group) ? { ...group, group: group['groupId'] } : group
        })
      : groups
    return {
      ...o,
      ...(o['id'] === undefined && o['configId'] !== undefined ? { id: o['configId'] } : {}),
      ...(options !== undefined ? { options } : {})
    }
  })
}

/** The v2 wire answer to a permission request (the same envelope as v1's). */
function permissionResult(answer: PermissionAnswer): unknown {
  return answer.outcome === 'selected'
    ? { outcome: { outcome: 'selected', optionId: answer.optionId } }
    : { outcome: { outcome: 'cancelled' } }
}

const errorCode = (e: unknown): number | undefined =>
  e && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'number'
    ? (e as { code: number }).code
    : undefined

/** One prompt's turn, waiting for the `idle` that ends it. */
interface TurnWatch {
  sessionId: string
  turn: OpenTurn
  /**
   * Whether the next end of foreground work (an `idle` after an active state)
   * is this turn's. True when the session was idle as the prompt went out
   * (nothing else can be running), once the prompt was answered (it is
   * inserted, so the work in progress now includes it), and once new work
   * starts after the prompt went out. Until then an `idle` ends work that
   * was already running — the agent's own, which v2 allows — and the prompt,
   * held behind it, is still to come.
   */
  armed: boolean
  /** `cancel` was asked for this turn. */
  cancelled: boolean
}

/**
 * ACP v2 over `peer`, for a connection whose `initialize` selected version 2
 * (`init` is its answer). Installs the `session/update` and
 * `session/request_permission` handlers, and nothing else — no client methods.
 */
export function createV2Protocol(peer: ProtocolPeer, sink: ProtocolSink, init: InitializeResult): AcpProtocol {
  const session = init.capabilities?.session
  const prompt = session?.prompt
  const capabilities: ProtocolCapabilities = {
    ...(prompt
      ? { prompt: { image: prompt.image, audio: prompt.audio, embeddedContext: prompt.embeddedContext } }
      : {}),
    // A v2 fork is not wired up yet: rewind falls back to a new session plus
    // the rewound conversation as a preface (the v1 path without fork).
    fork: false,
    modes: false,
    clientFs: false,
    clientTerminal: false
  }
  const turns = new TurnSignal()
  /** The last reported foreground state of each session (default `idle`). */
  const states = new Map<string, string>()
  const watches = new Set<TurnWatch>()
  /** Child session → the session that announced it. */
  const parents = new Map<string, string>()
  /** The plan each session shows (v2 may report several, gurt shows one). */
  const shownPlan = new Map<string, string>()

  /** The session gurt knows a (possibly nested) child by: its root. */
  const rootOf = (sessionId: string): string => {
    let id = sessionId
    for (let depth = 0; depth < 32; depth++) {
      const parent = parents.get(id)
      if (parent === undefined) return id
      id = parent
    }
    return id
  }

  const endOf = (u: { stopReason?: string | null | undefined; error?: { code?: number | null | undefined; message?: string | null | undefined; data?: unknown } | null | undefined }): TurnEnd => {
    const stopReason = u.stopReason ?? undefined
    if (stopReason !== 'error') return { stopReason }
    const e = u.error
    return {
      stopReason,
      error: formatRpcError({
        ...(typeof e?.code === 'number' ? { code: e.code } : {}),
        message: e?.message ?? 'the agent reported a failure',
        data: e?.data
      })
    }
  }

  /** A `state_update` of any session: what ends a turn. */
  const onState = (sessionId: string, u: ReturnType<typeof W.STATE_UPDATE.parse>): void => {
    const prev = states.get(sessionId) ?? 'idle'
    states.set(sessionId, u.state)
    for (const w of watches) {
      if (w.sessionId !== sessionId) continue
      if (u.state !== 'idle') {
        // An unknown or future state is "busy", never idle (v2's rule).
        if (prev === 'idle') w.armed = true
        continue
      }
      // A repeated `idle` is a snapshot, not a second end of work.
      if (prev === 'idle' || !w.armed) continue
      w.turn.end(endOf(u))
    }
  }

  /** Register `child` under `parent`, as a `subagent_update` announces it. */
  const announce = (parent: string, u: ReturnType<typeof W.SUBAGENT_UPDATE.parse>): void => {
    if (u.sessionId === parent || rootOf(parent) === u.sessionId) return // no cycles
    parents.set(u.sessionId, parent)
    sink.onEvent(rootOf(parent), {
      type: 'subagent',
      childSessionId: u.sessionId,
      ...(u.title ? { title: u.title } : {}),
      ...(u.state?.state ? { state: u.state.state } : {})
    })
  }

  /** One update of a root session (not a child's), as an internal event. */
  const decodeVariant = (sessionId: string, raw: { sessionUpdate?: string | undefined }): AgentEvent => {
    const other: AgentEvent = { type: 'other' }
    switch (raw.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const u = parseOrDrop(W.CONTENT_CHUNK, raw, raw.sessionUpdate)
        if (!u) return other
        return {
          type: 'message',
          kind: raw.sessionUpdate === 'agent_message_chunk' ? 'agent' : 'thought',
          messageId: u.messageId,
          text: u.content?.type === 'text' ? (u.content.text ?? '') : '',
          replace: false
        }
      }
      case 'agent_message':
      case 'agent_thought': {
        const u = parseOrDrop(W.MESSAGE_UPDATE, raw, raw.sessionUpdate)
        // `content` omitted: only metadata changed, nothing gurt shows.
        if (!u || u.content === undefined) return other
        return {
          type: 'message',
          kind: raw.sessionUpdate === 'agent_message' ? 'agent' : 'thought',
          messageId: u.messageId,
          text: u.content === null ? '' : textOf(u.content),
          replace: true
        }
      }
      case 'tool_call_update': {
        const u = parseOrDrop(W.TOOL_CALL_UPDATE, raw, 'tool_call_update')
        if (!u) return other
        return {
          type: 'tool_upsert',
          toolCallId: u.toolCallId,
          title: u.title ?? undefined,
          kind: u.kind ?? undefined,
          status: u.status ?? undefined,
          // `null` clears the content; absent leaves it.
          ...(u.content !== undefined ? { content: toolContent(u.content ?? []) } : {})
        }
      }
      case 'tool_call_content_chunk': {
        const u = parseOrDrop(W.TOOL_CALL_CONTENT_CHUNK, raw, 'tool_call_content_chunk')
        return u ? { type: 'tool_content', toolCallId: u.toolCallId, content: toolContent([u.content]) } : other
      }
      case 'plan_update': {
        const u = parseOrDrop(W.PLAN_UPDATE, raw, 'plan_update')
        // A markdown (or future) plan has no checklist for gurt's plan strip.
        if (!u?.plan.entries) return other
        shownPlan.set(sessionId, u.plan.planId)
        return {
          type: 'plan',
          entries: u.plan.entries.map((e) => ({
            content: e.content,
            ...(e.priority ? { priority: e.priority } : {}),
            status: e.status
          }))
        }
      }
      case 'plan_removed': {
        const u = parseOrDrop(W.PLAN_REMOVED, raw, 'plan_removed')
        if (!u || shownPlan.get(sessionId) !== u.planId) return other
        shownPlan.delete(sessionId)
        return { type: 'plan', entries: [] }
      }
      case 'available_commands_update': {
        const u = parseOrDrop(W.COMMANDS_UPDATE, raw, 'available_commands_update')
        const commands = commandsOf(u?.availableCommands ?? [])
        return commands ? { type: 'commands', commands } : other
      }
      case 'config_option_update': {
        const u = parseOrDrop(W.CONFIG_OPTION_UPDATE, raw, 'config_option_update')
        return u ? { type: 'config_options', configOptions: v1ConfigOptions(u.configOptions ?? []) } : other
      }
      case 'usage_update': {
        const u = parseOrDrop(W.USAGE_UPDATE, raw, 'usage_update')
        if (!u) return other
        return {
          type: 'usage',
          used: u.used,
          size: u.size,
          ...(u._meta ? { meta: u._meta } : {}),
          ...(u.cost ? { cost: u.cost } : {})
        }
      }
      case 'session_message':
      case 'session_message_chunk': {
        // A message to or from a child, in this session's transcript: the
        // child's placeholder stands for it.
        const u = parseOrDrop(W.SESSION_MESSAGE, raw, raw.sessionUpdate)
        const child = [u?.recipientSessionId, u?.senderSessionId].find((id) => !!id && parents.has(id))
        return child ? { type: 'subagent', childSessionId: child } : other
      }
      case 'replay_complete':
        return { type: 'replay_complete' }
      default:
        // `user_message(_chunk)` — gurt adds its own copy of the prompt;
        // agent-owned terminals (display only, not shown yet), notices,
        // compaction, session info and future variants — nothing gurt shows.
        return other
    }
  }

  peer.onNotification('session/update', (params) => {
    const p = parseOrDrop(W.SESSION_UPDATE, params, 'session/update')
    if (!p?.update) return
    const sessionId = p.sessionId
    const raw = p.update
    const root = rootOf(sessionId)
    switch (raw.sessionUpdate) {
      case 'subagent_update': {
        const u = parseOrDrop(W.SUBAGENT_UPDATE, raw, 'subagent_update')
        if (u) announce(sessionId, u)
        else sink.onEvent(root, { type: 'other' })
        return
      }
      case 'state_update': {
        // Any session's: it is what ends a turn. A child's is also the one
        // thing its placeholder shows.
        const u = parseOrDrop(W.STATE_UPDATE, raw, 'state_update')
        if (u) onState(sessionId, u)
        sink.onEvent(
          root,
          root === sessionId
            ? { type: 'other' }
            : { type: 'subagent', childSessionId: sessionId, ...(u ? { state: u.state } : {}) }
        )
        return
      }
    }
    // A child's own traffic: its placeholder on the root stands for all of it.
    if (root !== sessionId) sink.onEvent(root, { type: 'other' })
    else sink.onEvent(sessionId, decodeVariant(sessionId, raw))
  })

  peer.onRequest('session/request_permission', async (params) => {
    const p = parseOrDrop(W.PERMISSION_REQUEST, params, 'session/request_permission')
    // A request we cannot read is one the user can never answer: refuse it.
    if (!p) return permissionResult({ outcome: 'cancelled' })
    const options: PermissionOption[] = p.options.map((o) => ({
      optionId: o.optionId,
      name: o.name ?? o.optionId,
      ...(o.kind ? { kind: o.kind } : {})
    }))
    // The tool call's own title first: it is what v1 titled the request with,
    // and what a kind's `toolTitles` recognize (gurt's own MCP tools are
    // allowed by it). v2's prompt `title` ("Allow …?") otherwise.
    const title = p.subject?.toolCall?.title ?? p.title ?? p.subject?.command ?? undefined
    // A child's request is answered on its root's timeline (its own id stays
    // on the wire: the answer goes back on the request itself).
    const answer = await sink.onPermission({
      sessionId: rootOf(p.sessionId),
      ...(title !== undefined ? { title } : {}),
      options
    })
    return permissionResult(answer)
  })

  return {
    version: 2,
    capabilities,

    async initialize() {
      // Negotiated already (`negotiate.ts`): this protocol exists because the
      // adapter's `initialize` selected v2.
    },

    async newSession(setup) {
      const r = await peer.request('session/new', setupParams(setup), W.SESSION_NEW_RESULT, CONTROL)
      return {
        sessionId: r.sessionId,
        configOptions: v1ConfigOptions(r.configOptions),
        commands: commandsOf(r.availableCommands)
      }
    },

    async resumeSession(sessionId, setup) {
      // A resume makes the client drop what it held about the session's
      // children; the agent announces the ones that are still live again.
      const stale = [...parents.keys()].filter((child) => rootOf(child) === sessionId)
      for (const child of stale) parents.delete(child)
      // No `replayFrom`: gurt keeps its own timeline, so it asks for no
      // history. The answer comes after the current-state snapshot.
      const r = await peer.request(
        'session/resume',
        { sessionId, ...setupParams(setup) },
        W.SESSION_RESUME_RESULT,
        CONTROL
      )
      return { configOptions: v1ConfigOptions(r.configOptions), commands: commandsOf(r.availableCommands) }
    },

    forkSession() {
      return Promise.reject(new Error('this agent session cannot fork'))
    },

    prompt(sessionId, blocks, submission) {
      // One key per submission (the caller's), so a retry of the same
      // submission is recognized; an attempt without one gets its own.
      const idempotencyKey = submission?.idempotencyKey ?? randomUUID()
      const turn = turns.begin(sessionId)
      const w: TurnWatch = {
        sessionId,
        turn,
        armed: (states.get(sessionId) ?? 'idle') === 'idle',
        cancelled: false
      }
      watches.add(w)
      void turn.done.then(() => watches.delete(w))
      // Never timed out (a held prompt waits for the work ahead of it). The
      // answer only says "inserted"; the turn ends with its `idle`.
      peer.request('session/prompt', { sessionId, prompt: blocks, idempotencyKey }, W.PROMPT_RESULT).then(
        () => {
          w.armed = true
        },
        (e: unknown) => {
          // Not inserted. A prompt a cancel dropped is a cancelled turn.
          if (w.cancelled && errorCode(e) === REQUEST_CANCELLED) turn.end({ stopReason: 'cancelled' })
          else turn.end({ error: e instanceof Error ? e : new Error(String(e)) })
        }
      )
      return turn.done
    },

    cancel(sessionId) {
      const open = [...watches].filter((w) => w.sessionId === sessionId)
      for (const w of open) w.cancelled = true
      peer.notify('session/cancel', { sessionId })
      if (!open.length) return
      // The agent reports the end (`idle`, `cancelled`) or refuses the prompt
      // it held (-32800). A session that is idle by then has nothing left to
      // report: its turn ends here.
      const timer = setTimeout(() => {
        if ((states.get(sessionId) ?? 'idle') !== 'idle') return
        for (const w of open) w.turn.end({ stopReason: 'cancelled' })
      }, CANCEL_GRACE_MS)
      timer.unref?.()
      for (const w of open) void w.turn.done.then(() => clearTimeout(timer))
    },

    setMode() {
      return Promise.reject(new Error('this agent session has no modes'))
    },

    async setConfigOption(sessionId, configId, value) {
      // v2 tags the value: `boolean`, or `id` for a select's value id.
      const params = { sessionId, configId, type: typeof value === 'boolean' ? 'boolean' : 'id', value }
      const r = await peer.request('session/set_config_option', params, W.SET_CONFIG_OPTION_RESULT, CONTROL)
      return { configOptions: v1ConfigOptions(r.configOptions) }
    },

    close(err) {
      turns.closeAll(err)
    }
  }
}
