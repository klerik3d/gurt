// ACP v1 behind the protocol interface: the wire calls the session manager used
// to make itself (`initialize`, `session/new|load|fork|prompt|cancel|set_mode|
// set_config_option`), the `session/update` variants and
// `session/request_permission` it used to parse itself, and the client
// `fs/*` / `terminal/*` handlers it used to install itself. Schemas: `../acp.ts`.
import type { PermissionOption } from '../../shared/types'
import {
  COMMANDS_UPDATE,
  CONFIG_OPTION_UPDATE,
  INITIALIZE_RESULT,
  MODE_UPDATE,
  PERMISSION_REQUEST,
  PLAN_UPDATE,
  PROMPT_RESULT,
  SESSION_FORK_RESULT,
  SESSION_LOAD_RESULT,
  SESSION_NEW_RESULT,
  SESSION_UPDATE,
  SET_CONFIG_OPTION_RESULT,
  TEXT_CHUNK,
  TOOL_CALL,
  USAGE_UPDATE,
  parseOrDrop
} from '../acp'
import type { AcpClient } from '../acpClient'
import type { JsonRpcEndpoint } from '../jsonrpc'
import { ACP_REQUEST_TIMEOUT_MS } from '../sessions/pure'
import { TurnSignal } from './turnSignal'
import type {
  AcpProtocol,
  AgentEvent,
  PermissionAnswer,
  ProtocolCapabilities,
  ProtocolSink,
  SessionSetup
} from './types'

/** What a protocol needs of its JSON-RPC peer. */
export type ProtocolPeer = Pick<JsonRpcEndpoint, 'request' | 'notify' | 'onRequest' | 'onNotification'>

export interface ProtocolOptions {
  /** The `fs/*` + `terminal/*` handlers, for a session that masks
   *  (docs/requirements-pii-mask.md §9). Present = advertised to the agent. */
  client?: Pick<AcpClient, 'handlers'> | undefined
}

const CONTROL = { timeoutMs: ACP_REQUEST_TIMEOUT_MS }

/** The v1 wire answer to a permission request. */
function permissionResult(answer: PermissionAnswer): unknown {
  return answer.outcome === 'selected'
    ? { outcome: { outcome: 'selected', optionId: answer.optionId } }
    : { outcome: { outcome: 'cancelled' } }
}

/** The `_meta` member of a setup request, when there is one to send. */
const metaOf = (setup: SessionSetup): { _meta?: Record<string, unknown> } =>
  setup.meta ? { _meta: setup.meta } : {}

/**
 * One `session/update` notification, decoded. The envelope says which session
 * and which variant; each variant parses its own payload, so an adapter that
 * changes the shape of one update (or sends one gurt has never heard of) costs
 * that update only — it arrives as `other`, and the timeline around it keeps
 * flowing. Undefined when the envelope itself is unreadable.
 */
export function decodeSessionUpdate(params: unknown): { sessionId: string; event: AgentEvent } | undefined {
  const p = parseOrDrop(SESSION_UPDATE, params, 'session/update')
  if (!p?.update) return undefined
  return { sessionId: p.sessionId, event: decodeVariant(p.update) }
}

function decodeVariant(raw: { sessionUpdate?: string | undefined }): AgentEvent {
  const other: AgentEvent = { type: 'other' }
  switch (raw.sessionUpdate) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      const u = parseOrDrop(TEXT_CHUNK, raw, raw.sessionUpdate)
      return {
        type: 'message_chunk',
        kind: raw.sessionUpdate === 'agent_message_chunk' ? 'agent' : 'thought',
        text: u?.content?.type === 'text' ? (u.content.text ?? '') : '',
        ...(u?.messageId ? { messageId: u.messageId } : {})
      }
    }
    case 'tool_call':
    case 'tool_call_update': {
      const u = parseOrDrop(TOOL_CALL, raw, raw.sessionUpdate)
      if (!u) return other
      // Values as sent (an empty title is still a title): the manager decides
      // what an absent one falls back to.
      const fields = {
        toolCallId: u.toolCallId,
        title: u.title ?? undefined,
        status: u.status ?? undefined,
        content: u.content
      }
      return raw.sessionUpdate === 'tool_call'
        ? { type: 'tool_call', ...fields, kind: u.kind ?? undefined }
        : { type: 'tool_call_update', ...fields }
    }
    case 'plan': {
      const u = parseOrDrop(PLAN_UPDATE, raw, 'plan')
      if (!u) return other
      return {
        type: 'plan',
        entries: u.entries.map((e) => ({
          content: e.content,
          ...(e.priority ? { priority: e.priority } : {}),
          status: e.status
        }))
      }
    }
    case 'available_commands_update': {
      const u = parseOrDrop(COMMANDS_UPDATE, raw, 'available_commands_update')
      if (!u) return other
      return {
        type: 'commands',
        commands: u.availableCommands.map((c) => ({
          name: c.name,
          ...(c.description ? { description: c.description } : {})
        }))
      }
    }
    case 'current_mode_update': {
      const u = parseOrDrop(MODE_UPDATE, raw, 'current_mode_update')
      return u ? { type: 'mode', currentModeId: u.currentModeId } : other
    }
    case 'config_option_update': {
      const u = parseOrDrop(CONFIG_OPTION_UPDATE, raw, 'config_option_update')
      return u ? { type: 'config_options', configOptions: u.configOptions } : other
    }
    case 'usage_update': {
      const u = parseOrDrop(USAGE_UPDATE, raw, 'usage_update')
      if (!u) return other
      return {
        type: 'usage',
        used: u.used,
        size: u.size,
        ...(u._meta ? { meta: u._meta } : {}),
        ...(u.cost ? { cost: u.cost } : {})
      }
    }
    default:
      return other // user_message_chunk — gurt adds its own copy of the prompt
  }
}

/** ACP v1 over `peer`. Handlers are installed here, before `initialize`. */
export function createV1Protocol(peer: ProtocolPeer, sink: ProtocolSink, opts: ProtocolOptions = {}): AcpProtocol {
  const barrier = !!opts.client
  const capabilities: ProtocolCapabilities = {
    fork: false,
    modes: true,
    clientFs: barrier,
    clientTerminal: barrier,
    resumeReplays: true
  }
  const turns = new TurnSignal()

  peer.onNotification('session/update', (params) => {
    const u = decodeSessionUpdate(params)
    if (u) sink.onEvent(u.sessionId, u.event)
  })
  peer.onRequest('session/request_permission', async (params) => {
    const p = parseOrDrop(PERMISSION_REQUEST, params, 'session/request_permission')
    // A request we cannot read is one the user can never answer: refuse it
    // rather than leave the agent waiting on a prompt that was never shown.
    if (!p) return permissionResult({ outcome: 'cancelled' })
    const options: PermissionOption[] = p.options.map((o) => ({
      optionId: o.optionId,
      name: o.name ?? o.optionId,
      ...(o.kind ? { kind: o.kind } : {})
    }))
    const title = p.toolCall?.title ?? undefined
    return permissionResult(await sink.onPermission({ sessionId: p.sessionId, ...(title !== undefined ? { title } : {}), options }))
  })
  // Advertising the client methods is what makes an agent route its file
  // access and commands through gurt, where the PII barrier can reach them.
  for (const [method, handler] of Object.entries(opts.client?.handlers ?? {}))
    peer.onRequest(method, handler)

  return {
    version: 1,
    capabilities,

    async initialize() {
      const init = await peer.request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: barrier, writeTextFile: barrier },
            terminal: barrier,
            // Opt in to boolean config options so agents may expose native toggles
            // (e.g. Claude's "Fast mode") instead of degrading them to a select.
            session: { configOptions: { boolean: {} } }
          }
        },
        INITIALIZE_RESULT,
        CONTROL
      )
      capabilities.prompt = init.agentCapabilities?.promptCapabilities
      // Presence of `fork` (an empty object) is the capability.
      capabilities.fork = init.agentCapabilities?.sessionCapabilities?.fork != null
    },

    newSession(setup) {
      return peer.request(
        'session/new',
        { cwd: setup.cwd, mcpServers: setup.mcpServers, ...metaOf(setup) },
        SESSION_NEW_RESULT,
        CONTROL
      )
    },

    resumeSession(sessionId, setup) {
      return peer.request(
        'session/load',
        { sessionId, cwd: setup.cwd, mcpServers: setup.mcpServers, ...metaOf(setup) },
        SESSION_LOAD_RESULT,
        CONTROL
      )
    },

    forkSession(sessionId, messageId, setup) {
      return peer.request(
        'session/fork',
        {
          sessionId,
          cwd: setup.cwd,
          mcpServers: setup.mcpServers,
          // The fork point rides JetBrains' `_meta` convention, as adapters read it.
          _meta: { ...(setup.meta ?? {}), jetbrains: { air: { fork: { version: 1, messageId } } } }
        },
        SESSION_FORK_RESULT,
        CONTROL
      )
    },

    prompt(sessionId, blocks) {
      // v1 reports the turn's end as the `session/prompt` response — or, when
      // the adapter dies mid-turn, as its rejection (the peer fails every
      // pending request on close).
      const turn = turns.begin(sessionId)
      peer.request('session/prompt', { sessionId, prompt: blocks }, PROMPT_RESULT).then(
        (result) => turn.end({ stopReason: result.stopReason ?? undefined }),
        (e: unknown) => turn.end({ error: e instanceof Error ? e : new Error(String(e)) })
      )
      return turn.done
    },

    cancel(sessionId) {
      peer.notify('session/cancel', { sessionId })
    },

    // v1 reports no background work.
    stopBackground() {},

    async setMode(sessionId, modeId) {
      await peer.request('session/set_mode', { sessionId, modeId })
    },

    setConfigOption(sessionId, configId, value) {
      const params =
        typeof value === 'boolean'
          ? { sessionId, configId, type: 'boolean', value }
          : { sessionId, configId, value }
      return peer.request('session/set_config_option', params, SET_CONFIG_OPTION_RESULT, CONTROL)
    },

    close(err) {
      turns.closeAll(err)
    }
  }
}
