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
//    then talk about them under their own session ids. Each child has its
//    own timeline in a card on its root session.
//  - No modes (config options only), no client `fs/*` / `terminal/*`, and no
//    `session/load` — `session/resume`, here without replay.
//  - Background work. A session may keep work running while it is idle
//    (`state_update.background`); `session/cancel` leaves it running, so it
//    is stopped item by item (`tool_call/cancel`, `terminal/cancel`, a
//    child's `session/cancel`) where the agent advertises `cancel`.
//
// This module is only ever built after a successful v2 `initialize` (see
// `negotiate.ts`), so it installs its handlers on a peer that already speaks v2.
import { randomUUID } from 'node:crypto'
import type { CommandInfo, PermissionOption } from '../../shared/types'
import { parseOrDrop, type AcpToolContent } from '../acp'
import * as W from '../acpV2'
import { formatRpcError } from '../jsonrpc'
import { TurnSignal, type OpenTurn } from './turnSignal'
import type {
  AcpProtocol,
  AgentEvent,
  BackgroundWork,
  ProtocolCapabilities,
  ProtocolPeer,
  ProtocolSink,
  SessionSetup,
  TurnEnd
} from './types'
import { CONTROL, errorCode, metaOf, permissionResult } from './wire'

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

const setupParams = (setup: SessionSetup): Record<string, unknown> => ({
  cwd: setup.cwd,
  mcpServers: mcpServers(setup.mcpServers),
  ...(setup.additionalDirectories ? { additionalDirectories: setup.additionalDirectories } : {}),
  ...metaOf(setup)
})

/**
 * The `mcpServers` of a v2 setup request. v2 requires a `type` on every
 * transport and a unique `name` per server (an agent may refuse the whole
 * request with `-32602` otherwise), and a stdio server's `command` must be an
 * absolute path. gurt's own servers are all `type: 'http'`; anything that
 * breaks those rules is left out rather than costing the session its setup,
 * and of two servers with one name the first is kept.
 */
export function mcpServers(list: readonly unknown[]): unknown[] {
  const out: unknown[] = []
  const names = new Set<string>()
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const server = raw as Record<string, unknown>
    const { type, name } = server
    if (typeof type !== 'string' || !type || typeof name !== 'string' || names.has(name)) continue
    if (type === 'stdio' && !(typeof server['command'] === 'string' && server['command'].startsWith('/'))) continue
    names.add(name)
    out.push(server)
  }
  return out
}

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
function toolContent(items: readonly unknown[]): AcpToolContent {
  const out: AcpToolContent = []
  for (const raw of items) {
    const item = W.TOOL_CONTENT_ITEM.safeParse(raw)
    if (!item.success) continue
    const c = item.data
    if (c.type === 'content' && c.content) {
      // Adjacent text items are one continuous text (v2 content rules): joined
      // without a separator, so `hel` + `lo` previews as `hello`.
      const prev = out.at(-1)
      if (c.content.type === 'text' && prev && isText(prev)) {
        prev.content = { ...prev.content, text: `${prev.content?.text ?? ''}${c.content.text ?? ''}` }
        continue
      }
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

/** A preview item that is text content. */
const isText = (item: AcpToolContent[number] | undefined): boolean =>
  item?.type === 'content' && item.content?.type === 'text'

/** v2 `availableCommands` (each tagged `command`, `skill`, …) as gurt lists them. */
function commandsOf(list: readonly unknown[] | null | undefined): CommandInfo[] | undefined {
  if (!list) return undefined
  const out: CommandInfo[] = []
  for (const raw of list) {
    const c = W.COMMAND.safeParse(raw)
    if (c.success) out.push({ name: c.data.name, ...(c.data.description ? { description: c.data.description } : {}) })
  }
  return out
}

/**
 * v2 config options in the v1 wire shape `sessions/modes.ts` normalizes. v2
 * renamed the option's `id` to `configId` and a select group's `group` to
 * `groupId`, and its `type` is open. Read defensively, since gurt keys
 * everything by these ids (a pick, a chip, `configValues`):
 *
 *  - an option without `configId`, `name` or `type`, or of a type gurt cannot
 *    render (neither `select` nor `boolean`), is left out;
 *  - ids must be unique, so of two options with one `configId`, two groups
 *    with one `groupId`, or two values with one `value` (in one option,
 *    across its groups too) the first is kept;
 *  - a boolean's `currentValue` is a boolean, a select's a value id.
 *
 * Undefined when the agent reported no list at all ("keep what we had").
 */
export function v1ConfigOptions(list: readonly unknown[] | null | undefined): unknown[] | undefined {
  if (!list) return undefined
  const out: unknown[] = []
  const ids = new Set<string>()
  for (const raw of list) {
    const parsed = W.CONFIG_OPTION.safeParse(raw)
    if (!parsed.success) continue
    const o = parsed.data
    if (ids.has(o.configId) || (o.type !== 'select' && o.type !== 'boolean')) continue
    ids.add(o.configId)
    const common = {
      id: o.configId,
      name: o.name,
      ...(o.description ? { description: o.description } : {}),
      ...(o.category ? { category: o.category } : {})
    }
    if (o.type === 'boolean') {
      out.push({ ...common, type: 'boolean', currentValue: o.currentValue === true })
      continue
    }
    const values = new Set<string>()
    const valueOf = (item: unknown): Record<string, unknown> | undefined => {
      const v = W.CONFIG_SELECT_VALUE.safeParse(item)
      if (!v.success || values.has(v.data.value)) return undefined
      values.add(v.data.value)
      return {
        value: v.data.value,
        ...(v.data.name ? { name: v.data.name } : {}),
        ...(v.data.description ? { description: v.data.description } : {})
      }
    }
    const groups = new Set<string>()
    const options: unknown[] = []
    for (const item of o.options ?? []) {
      const group = W.CONFIG_SELECT_GROUP.safeParse(item)
      if (group.success) {
        if (groups.has(group.data.groupId)) continue
        groups.add(group.data.groupId)
        const inner = (group.data.options ?? []).map(valueOf).filter((v) => v !== undefined)
        if (inner.length)
          options.push({ group: group.data.groupId, ...(group.data.name ? { name: group.data.name } : {}), options: inner })
        continue
      }
      const value = valueOf(item)
      if (value) options.push(value)
    }
    out.push({
      ...common,
      type: 'select',
      currentValue: typeof o.currentValue === 'string' ? o.currentValue : '',
      options
    })
  }
  return out
}

/** One prompt's turn, waiting for the `idle` that ends it. */
interface TurnWatch {
  sessionId: string
  turn: OpenTurn
  /**
   * Sends the prompt; set while it is held back. gurt never prompts a busy
   * session (plan decision 8): a prompt made while the agent reports
   * foreground work of its own (a cycle it started after a background task,
   * say) waits for that work's `idle`, so it starts a turn of its own instead
   * of joining the agent's work or its queue.
   */
  send?: (() => void) | undefined
  /** The prompt was answered: inserted. */
  answered: boolean
  /**
   * An end of work that came before the answer. v2 puts no order between the
   * two, so the turn ends with it once the answer says the prompt was
   * inserted — and with the answer's error if it was not (a foreground hook
   * that failed before insertion reports both).
   */
  idleEnd?: TurnEnd | undefined
  /** `cancel` was asked for this turn. */
  cancelled: boolean
  /** The cancel's grace ran out before the answer came. */
  graceOver: boolean
}

/**
 * ACP v2 over `peer`, for a connection whose `initialize` selected version 2
 * (`init` is its answer). Installs the `session/update` and
 * `session/request_permission` handlers, and nothing else — no client methods.
 */
export function createV2Protocol(
  peer: ProtocolPeer, sink: ProtocolSink, init: InitializeResult, liveMcpUnavailable?: string
): AcpProtocol {
  const session = init.capabilities?.session
  const prompt = session?.prompt
  const capabilities: ProtocolCapabilities = {
    ...(prompt
      ? { prompt: { image: prompt.image, audio: prompt.audio, embeddedContext: prompt.embeddedContext } }
      : {}),
    // `session/fork` is UNSTABLE in the Preview; both pinned adapters
    // advertise and serve it. Without it a v2 session cannot be rewound
    // (plan decision 10: no `session/new` + preface emulation in v2).
    fork: session?.fork === true,
    modes: false,
    clientFs: false,
    clientTerminal: false,
    resumeReplays: false,
    ...(liveMcpUnavailable ? { liveMcpUnavailable } : {})
  }
  const turns = new TurnSignal()
  /** The last reported foreground state of each session (default `idle`). */
  const states = new Map<string, string>()
  const watches = new Set<TurnWatch>()
  /** Child session → the session that announced it. */
  const parents = new Map<string, string>()
  /** Whether a tool call's content so far ends in text, by session and call:
   *  a text chunk after it continues that text rather than starting a line. */
  const textTail = new Map<string, boolean>()
  /** The plan each session shows (v2 may report several, gurt shows one). */
  const shownPlan = new Map<string, string>()
  /** Each session's cost as its usage reports left it: `cost` is a patch
   *  field (omitted = unchanged, `null` = cleared). */
  const costs = new Map<string, { amount: number; currency: string }>()
  /** Each compaction's status, by session and compaction: an update that
   *  leaves `status` out leaves it as it was. */
  const compactions = new Map<string, string>()
  /** The permission requests still waiting for gurt's answer, by JSON-RPC id:
   *  what `$/cancel_request` withdraws. */
  const asking = new Map<string | number, AbortController>()
  /** Each session's latest `background` list, as reported (absent: none
   *  reported). What `stopBackground` stops. */
  const backgrounds = new Map<string, BackgroundWork[]>()
  /** The entities that currently advertise `cancel`: tool calls and terminals
   *  by session and id, children by their session id. */
  const cancellable = new Set<string>()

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

  /** A `state_update` of any session: what ends a turn, and what lets a
   *  held prompt go. */
  const onState = (sessionId: string, u: ReturnType<typeof W.STATE_UPDATE.parse>): void => {
    const prev = states.get(sessionId) ?? 'idle'
    states.set(sessionId, u.state)
    for (const w of [...watches]) {
      if (w.sessionId !== sessionId) continue
      // An unknown or future state is "busy", never idle (v2's rule). Work
      // that starts after an end kept for the answer does not undo it: the
      // prompt went out on an idle session, so the first end of work after
      // it is its own, and the answer may be read after the next cycle's
      // `running` (same stdout read, promise continuation runs later).
      if (u.state !== 'idle') continue
      // The agent's own work is over: the held prompt goes now.
      if (w.send) {
        w.send()
        continue
      }
      // A repeated `idle` is a snapshot, not a second end of work.
      if (prev === 'idle') continue
      if (w.answered) w.turn.end(endOf(u))
      // The first end of work after the prompt is its own; a later cycle read
      // before the answer's continuation runs must not replace it.
      else w.idleEnd ??= endOf(u)
    }
  }

  /** Register `child` under `parent`, as a `subagent_update` announces it. */
  const announce = (parent: string, u: ReturnType<typeof W.SUBAGENT_UPDATE.parse>): void => {
    if (u.sessionId === parent || rootOf(parent) === u.sessionId) return // no cycles
    parents.set(u.sessionId, parent)
    noteControls(`child\0${u.sessionId}`, u.capabilities, false)
    if (u.state?.state) states.set(u.sessionId, u.state.state)
    sink.onEvent(rootOf(parent), {
      type: 'subagent',
      childSessionId: u.sessionId,
      ...(u.title ? { title: u.title } : {}),
      ...(u.state?.state ? { state: u.state.state } : {})
    })
  }

  /** Children whose last known state was active become `unknown` (v2: never
   *  present an earlier running/requires_action as live once it cannot be
   *  observed). An idle child stays as it was. */
  const unconfirm = (children: string[]): void => {
    for (const child of children) {
      const state = states.get(child)
      states.delete(child)
      if (state === 'idle') continue
      sink.onEvent(rootOf(child), { type: 'subagent', childSessionId: child, state: 'unknown' })
    }
  }

  /** A `background` list as gurt keeps it: each item's kind and the id of
   *  the entity it names. An unreadable item is still running work. */
  const backgroundOf = (list: readonly unknown[]): BackgroundWork[] =>
    list.map((raw) => {
      const p = W.BACKGROUND_WORK.safeParse(raw)
      const item = p.success ? p.data : {}
      const kind = ('type' in item && item.type) || 'other'
      const id =
        kind === 'terminal'
          ? item.terminalId
          : kind === 'tool_call'
            ? item.toolCallId
            : kind === 'subagent'
              ? item.sessionId
              : undefined
      return { kind, ...(id ? { id } : {}) }
    })

  /** Record what an update says about an entity's `cancel` control (patch
   *  semantics: omitted keeps it, `null` or an object without it clears it).
   *  A final status or an exit ends it: there is nothing left to stop. */
  const noteControls = (key: string, controls: { cancel: boolean } | null | undefined, over: boolean): void => {
    if (over || controls === null || (controls && !controls.cancel)) cancellable.delete(key)
    else if (controls?.cancel) cancellable.add(key)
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
        const content = u.content !== undefined ? toolContent(u.content ?? []) : undefined
        const key = `${sessionId}\0${u.toolCallId}`
        const final = u.status === 'completed' || u.status === 'failed' || u.status === 'cancelled'
        noteControls(`tool\0${key}`, u.capabilities, final)
        if (content) textTail.set(key, isText(content.at(-1)))
        if (final) textTail.delete(key)
        // Omitted leaves a field as it is, `null` resets it to its default.
        return {
          type: 'tool_upsert',
          toolCallId: u.toolCallId,
          ...(u.title !== undefined ? { title: u.title } : {}),
          ...(u.kind !== undefined ? { kind: u.kind } : {}),
          ...(u.status !== undefined ? { status: u.status } : {}),
          // `null` (or `[]`) clears the content; absent leaves it.
          ...(content ? { content } : {})
        }
      }
      case 'tool_call_content_chunk': {
        const u = parseOrDrop(W.TOOL_CALL_CONTENT_CHUNK, raw, 'tool_call_content_chunk')
        if (!u) return other
        const content = toolContent([u.content])
        const key = `${sessionId}\0${u.toolCallId}`
        const joins = !!textTail.get(key) && isText(content[0])
        if (content.length) textTail.set(key, isText(content.at(-1)))
        return { type: 'tool_content', toolCallId: u.toolCallId, content, joinsPrevious: joins }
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
        // Patch fields: what the update leaves out stands as it was.
        if (u.cost === null) costs.delete(sessionId)
        else if (u.cost) costs.set(sessionId, u.cost)
        const cost = costs.get(sessionId)
        return {
          type: 'usage',
          used: u.used,
          size: u.size,
          // The `_meta` patch itself: what it means to a kind is its plugin's
          // to merge (`usageMeta`), over what the earlier reports said.
          ...(u._meta !== undefined ? { meta: u._meta } : {}),
          metaPatch: true,
          ...(cost ? { cost } : {})
        }
      }
      case 'compaction_update': {
        const u = parseOrDrop(W.COMPACTION_UPDATE, raw, 'compaction_update')
        if (!u?.status) return other
        const key = `${sessionId}\0${u.compactionId}`
        if (compactions.get(key) === u.status) return other
        compactions.set(key, u.status)
        return { type: 'compaction', compactionId: u.compactionId, status: u.status }
      }
      case 'session_message': {
        const u = parseOrDrop(W.SESSION_MESSAGE, raw, 'session_message')
        if (!u) return other
        if (parents.has(sessionId)) {
          return u.content === undefined ? other : {
            type: 'message', kind: 'agent', messageId: `session:${u.messageId}`,
            text: u.content === null ? '' : textOf(u.content), replace: true
          }
        }
        // The child's transcript carries the other copy of the message.
        const child = [u.recipientSessionId, u.senderSessionId].find((id) =>
          !!id && parents.has(id) && rootOf(id) === sessionId)
        return child ? { type: 'subagent', childSessionId: child } : other
      }
      case 'session_message_chunk': {
        if (!parents.has(sessionId)) return other
        const u = parseOrDrop(W.CONTENT_CHUNK, raw, 'session_message_chunk')
        if (!u) return other
        return {
          type: 'message', kind: 'agent', messageId: `session:${u.messageId}`,
          text: u.content?.type === 'text' ? (u.content.text ?? '') : '', replace: false
        }
      }
      case 'replay_complete':
        return { type: 'replay_complete' }
      case 'terminal_update': {
        // Agent-owned terminals are not shown (deferred); only whether one
        // can be stopped is kept, for `stopBackground`.
        const u = parseOrDrop(W.TERMINAL_UPDATE, raw, 'terminal_update')
        if (!u) return other
        const key = `terminal\0${sessionId}\0${u.terminalId}`
        const before = cancellable.has(key)
        noteControls(key, u.capabilities, u.exitStatus != null)
        return cancellable.has(key) !== before ? { type: 'background_controls' } : other
      }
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
        // A child's state updates its own card and never ends the root's turn.
        const u = parseOrDrop(W.STATE_UPDATE, raw, 'state_update')
        if (u) onState(sessionId, u)
        if (root !== sessionId) {
          sink.onEvent(root, { type: 'subagent', childSessionId: sessionId, ...(u ? { state: u.state } : {}) })
          return
        }
        if (!u) {
          sink.onEvent(root, { type: 'other' })
          return
        }
        // The root's own: its foreground state and background work, which
        // decide whether the session is idle for the auto-stop policy and
        // whether it waits on the user (`requires_action`).
        const background = u.background ? backgroundOf(u.background) : undefined
        if (background) backgrounds.set(sessionId, background)
        else backgrounds.delete(sessionId)
        sink.onEvent(root, { type: 'state', state: u.state, ...(background ? { background } : {}) })
        return
      }
    }
    // Keep the child's timeline scoped to its own session on the root.
    const event = decodeVariant(sessionId, raw)
    if (root !== sessionId) sink.onEvent(root, {
      type: 'subagent', childSessionId: sessionId, ...(event.type !== 'other' ? { event } : {})
    })
    else sink.onEvent(sessionId, event)
  })

  peer.onRequest('session/request_permission', async (params, ctx) => {
    const p = parseOrDrop(W.PERMISSION_REQUEST, params, 'session/request_permission')
    // A request we cannot read, or one with no option to pick, is one the
    // user can never answer: refuse it.
    if (!p?.options.length) return permissionResult({ outcome: 'cancelled' })
    const options: PermissionOption[] = p.options.map((o) => ({
      optionId: o.optionId,
      name: o.name ?? o.optionId,
      ...(o.kind ? { kind: o.kind } : {})
    }))
    const root = rootOf(p.sessionId)
    const subject = p.subject
    const call = subject?.type === 'tool_call' ? subject.toolCall : undefined
    // A tool call subject is applied to the stored call exactly like a
    // `tool_call_update` (creating it when first seen), before the prompt.
    const raw = (params as { subject?: { toolCall?: unknown } }).subject?.toolCall
    if (call && raw && typeof raw === 'object') {
      const event = decodeVariant(p.sessionId, { ...raw, sessionUpdate: 'tool_call_update' })
      sink.onEvent(root, root === p.sessionId ? event : { type: 'subagent', childSessionId: p.sessionId, event })
    }
    const command =
      subject?.type === 'command' && subject.command
        ? { type: 'command' as const, command: subject.command, ...(subject.cwd ? { cwd: subject.cwd } : {}) }
        : undefined
    // v2's own prompt title first; the call's, or the command, when the agent
    // gave none (the spec requires one).
    const title = p.title || call?.title || subject?.command || undefined
    const withdrawn = new AbortController()
    asking.set(ctx.id, withdrawn)
    try {
      // A child's request is answered on its root's timeline (its own id stays
      // on the wire: the answer goes back on the request itself).
      const answer = await sink.onPermission({
        sessionId: root,
        ...(title !== undefined ? { title } : {}),
        ...(p.description ? { description: p.description } : {}),
        ...(call
          ? {
              subject: {
                type: 'tool_call' as const,
                toolCallId: call.toolCallId,
                ...(call.title ? { title: call.title } : {}),
                ...(call.name ? { name: call.name } : {})
              }
            }
          : command
            ? { subject: command }
            : {}),
        modeless: true,
        signal: withdrawn.signal,
        options
      })
      // A withdrawn request is answered `cancelled`, whatever came after.
      return permissionResult(withdrawn.signal.aborted ? { outcome: 'cancelled' } : answer)
    } finally {
      asking.delete(ctx.id)
    }
  })

  // The agent no longer waits for one of its permission requests (it was
  // cancelled, or settled another way): the prompt closes, and the request
  // is answered `cancelled`.
  peer.onNotification('$/cancel_request', (params) => {
    const p = W.CANCEL_REQUEST.safeParse(params)
    if (p.success) asking.get(p.data.requestId)?.abort()
  })

  const additionalRoots = new Map<string, readonly string[]>()

  function canStopBackground(sessionId: string, { kind, id }: BackgroundWork): boolean {
    if (!id || !backgrounds.get(sessionId)?.some((item) => item.kind === kind && item.id === id)) return false
    switch (kind) {
      case 'tool_call': return cancellable.has(`tool\0${sessionId}\0${id}`)
      case 'terminal': return cancellable.has(`terminal\0${sessionId}\0${id}`)
      case 'subagent': return cancellable.has(`child\0${id}`)
      default: return false
    }
  }

  async function stopBackgroundTask(sessionId: string, item: BackgroundWork): Promise<void> {
    if (!canStopBackground(sessionId, item)) throw new Error('Background task cannot be stopped')
    if (item.kind === 'tool_call')
      await peer.request('tool_call/cancel', { sessionId, toolCallId: item.id }, W.ANY_RESULT, CONTROL)
    else if (item.kind === 'terminal')
      await peer.request('terminal/cancel', { sessionId, terminalId: item.id }, W.ANY_RESULT, CONTROL)
    else peer.notify('session/cancel', { sessionId: item.id })
  }

  return {
    version: 2,
    capabilities,

    async initialize() {
      // Negotiated already (`negotiate.ts`): this protocol exists because the
      // adapter's `initialize` selected v2.
    },

    async newSession(setup) {
      const r = await peer.request('session/new', setupParams(setup), W.SESSION_NEW_RESULT, CONTROL)
      additionalRoots.set(r.sessionId, setup.additionalDirectories ?? [])
      return {
        sessionId: r.sessionId,
        configOptions: v1ConfigOptions(r.configOptions),
        // Omitted means none in v2 (the list is always an array there).
        commands: commandsOf(r.availableCommands) ?? []
      }
    },

    async resumeSession(sessionId, setup, live) {
      if (live && capabilities.liveMcpUnavailable) throw new Error(capabilities.liveMcpUnavailable)
      // A resume makes the client drop what it held about the session's
      // children; the agent announces the ones that are still live again.
      const stale = live ? [] : [...parents.keys()].filter((child) => rootOf(child) === sessionId)
      // What gurt showed of them is no longer confirmed: a child the resume
      // does not restore must not stay "in progress" (it is announced again,
      // with its state, if it is).
      unconfirm(stale)
      for (const child of stale) parents.delete(child)
      // No `replayFrom`: gurt keeps its own timeline, so it asks for no
      // history. The answer comes after the current-state snapshot.
      const additionalDirectories = setup.additionalDirectories ?? (live ? additionalRoots.get(sessionId) : undefined)
      const r = await peer.request(
        'session/resume',
        { sessionId, ...setupParams({ ...setup, additionalDirectories }) },
        W.SESSION_RESUME_RESULT,
        CONTROL
      )
      additionalRoots.set(sessionId, additionalDirectories ?? [])
      // Omitted means none: a command the session listed before is gone.
      return { configOptions: v1ConfigOptions(r.configOptions), commands: commandsOf(r.availableCommands) ?? [] }
    },

    async forkSession(sessionId, messageId, setup) {
      if (!capabilities.fork) throw new Error('this agent session cannot fork')
      // The fork point rides JetBrains' `_meta` convention, which both pinned
      // adapters read on v2's `session/fork` as on v1's (the Preview's own
      // fork-at-a-cursor is not served by them). Their v2 message ids are the
      // ones their v1 side matches against.
      const meta = { ...(setup.meta ?? {}), jetbrains: { air: { fork: { version: 1, messageId } } } }
      const r = await peer.request(
        'session/fork',
        { sessionId, ...setupParams({ ...setup, meta }) },
        W.SESSION_NEW_RESULT,
        CONTROL
      )
      additionalRoots.set(r.sessionId, setup.additionalDirectories ?? [])
      return {
        sessionId: r.sessionId,
        configOptions: v1ConfigOptions(r.configOptions),
        commands: commandsOf(r.availableCommands) ?? []
      }
    },

    prompt(sessionId, blocks, submission) {
      // One key per submission (the caller's), so a retry of the same
      // submission is recognized; an attempt without one gets its own.
      const idempotencyKey = submission?.idempotencyKey ?? randomUUID()
      const turn = turns.begin(sessionId)
      const w: TurnWatch = { sessionId, turn, answered: false, cancelled: false, graceOver: false }
      watches.add(w)
      void turn.done.then(() => watches.delete(w))
      const send = (): void => {
        w.send = undefined
        // Never timed out. The answer only says "inserted"; the turn ends with
        // its `idle`.
        peer.request('session/prompt', { sessionId, prompt: blocks, idempotencyKey }, W.PROMPT_RESULT).then(
          () => {
            w.answered = true
            if (w.idleEnd) turn.end(w.idleEnd)
            else if (w.graceOver && (states.get(sessionId) ?? 'idle') === 'idle')
              turn.end({ stopReason: 'cancelled' })
          },
          (e: unknown) => {
            // Not inserted — whatever an `idle` said meanwhile. A prompt a
            // cancel dropped is a cancelled turn.
            if (w.cancelled && errorCode(e) === REQUEST_CANCELLED) turn.end({ stopReason: 'cancelled', inserted: false })
            else turn.end({ error: e instanceof Error ? e : new Error(String(e)) })
          }
        )
      }
      if ((states.get(sessionId) ?? 'idle') === 'idle') send()
      else w.send = send
      return turn.done
    },

    cancel(sessionId) {
      const open = [...watches].filter((w) => w.sessionId === sessionId)
      for (const w of open) {
        w.cancelled = true
        // Held back, never sent: nothing to stop on the agent's side.
        if (w.send) {
          w.send = undefined
          w.turn.end({ stopReason: 'cancelled', inserted: false })
        }
      }
      peer.notify('session/cancel', { sessionId })
      const sent = open.filter((w) => !w.turn.ended)
      if (!sent.length) return
      // The agent reports the end (`idle`, `cancelled`) or refuses the prompt
      // it held (-32800). An inserted prompt on a session that is idle by then
      // has nothing left to report: its turn ends here (or at its answer).
      const timer = setTimeout(() => {
        const idle = (states.get(sessionId) ?? 'idle') === 'idle'
        for (const w of sent) {
          w.graceOver = true
          if (idle && w.answered) w.turn.end({ stopReason: 'cancelled' })
        }
      }, CANCEL_GRACE_MS)
      timer.unref?.()
      for (const w of sent) void w.turn.done.then(() => clearTimeout(timer))
    },

    canStopBackground,
    stopBackgroundTask,
    stopBackground(sessionId) {
      for (const item of backgrounds.get(sessionId) ?? []) {
        if (canStopBackground(sessionId, item)) void stopBackgroundTask(sessionId, item).catch(() => {})
      }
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
      // Nobody is left to answer: every prompt still open closes.
      for (const withdrawn of asking.values()) withdrawn.abort()
      asking.clear()
      // The connection is gone: no child's last activity is confirmed any more.
      unconfirm([...parents.keys()])
      parents.clear()
      additionalRoots.clear()
      // Nor is any background work: it went with the adapter.
      backgrounds.clear()
      cancellable.clear()
    }
  }
}
