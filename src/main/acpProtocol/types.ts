// The per-connection ACP protocol layer: what the session manager says to an
// adapter, and what it hears back, in gurt's own terms.
//
// The manager never names an ACP method. It asks a connection's `AcpProtocol`
// to start, resume or fork an agent session, to prompt, cancel or set an
// option, and it receives normalized `AgentEvent`s, `PermissionRequest`s and —
// as the settling of `prompt()` — one "turn ended" signal. Which wire version
// sits behind that is the protocol implementation's business:
//
//   - `v1.ts` speaks ACP v1 (schemas in `../acp.ts`).
//   - `v2.ts` speaks ACP v2, the Preview (schemas in `../acpV2.ts`).
//   - `index.ts` picks one per connection: `createProtocol` asks for the
//     session's version, and `negotiate.ts` falls back to v1 when an adapter
//     refuses v2.
//
// Payloads stay as untrusted as before: an implementation parses everything it
// hands upward (tolerantly, `acp.ts`'s philosophy) and never logs values.
import type { CommandInfo, PermissionOption, PlanEntry, PromptCapabilities } from '../../shared/types'
import type { AcpToolContent } from '../acp'
import type { JsonRpcEndpoint } from '../jsonrpc'

/** What a protocol needs of its JSON-RPC peer. */
export type ProtocolPeer = Pick<JsonRpcEndpoint, 'request' | 'notify' | 'onRequest' | 'onNotification'>

/**
 * What the connection supports, as negotiated by `initialize`. Callers ask
 * this instead of assuming v1: a v2 adapter may offer no modes, no fork, and
 * never the client `fs/*` / `terminal/*` methods.
 */
export interface ProtocolCapabilities {
  /** Prompt content the agent accepts (agent-level); absent when the agent
   *  reported none. */
  prompt?: PromptCapabilities | undefined
  /** The agent can fork a session at a message (rewind without a preface).
   *  v1 and v2 alike: the agent advertised `session.fork`. */
  fork: boolean
  /** Session modes exist (`setMode`, mode updates). v1: always; v2: never. */
  modes: boolean
  /** gurt serves the agent's file reads/writes (advertised to it). */
  clientFs: boolean
  /** gurt serves the agent's terminals (advertised to it). */
  clientTerminal: boolean
  /** Reopening a session replays its history (v1 `session/load`), which the
   *  manager drops while it runs (`Session.replaying`). v2's resume, without
   *  replay, sends only live updates. */
  resumeReplays: boolean
  /** Known adapter limitation on updating MCP in an already open session. */
  liveMcpUnavailable?: string | undefined
}

/** One MCP server descriptor handed to the agent at session setup. Opaque
 *  here: it comes from the MCP layer in the shape the wire version needs. */
export type McpServerDescriptor = unknown

/** What every session setup carries: the agent's cwd, its MCP servers, and the
 *  `_meta` the kind's plugin asks to forward (see `startMeta`). */
export interface SessionSetup {
  cwd: string
  mcpServers: McpServerDescriptor[]
  additionalDirectories?: readonly string[] | undefined
  meta?: Record<string, unknown> | undefined
}

/**
 * What opening (or reopening) an agent session reports. `modes` and
 * `configOptions` are in the ACP v1 wire shape that `sessions/modes.ts`
 * normalizes (`normalizeModes`, `normalizeConfigOptions`): an implementation
 * for another version maps its own shapes onto these before handing them up.
 */
export interface OpenedSession {
  sessionId: string
  modes?: unknown
  configOptions?: unknown
  /** The session's slash commands, when the answer carries them (v2 reports
   *  them on `session/new` and `session/resume`; v1 only by update). */
  commands?: CommandInfo[] | undefined
}

/** A resumed session reports the same, minus the id it was resumed under. */
export type ResumedSession = Omit<OpenedSession, 'sessionId'>

/**
 * The one "turn ended" signal. `prompt()` settles with it when the agent's
 * turn is over, however the version reports that — v1: the `session/prompt`
 * response, or its rejection when the adapter dies; v2: the `idle`
 * `state_update`. Everything gurt does at a turn's end (the turn contract and
 * its nudge, watcher wakes, limits, `session.turn`, auto-stop) hangs off the
 * caller awaiting it.
 *
 * `error` set means the turn failed (the adapter died, the request was
 * refused, the agent reported a failure); `stopReason` is the agent's own
 * reason otherwise (`end_turn`, `cancelled`, …), absent when it gave none.
 */
export interface TurnEnd {
  stopReason?: string | undefined
  error?: Error | undefined
  /** `false`: the agent never took the prompt in — a v2 prompt cancelled
   *  while gurt held it, or dropped by the agent before insertion (-32800).
   *  Whatever rode on it (a rewind's preface) is still owed. Absent: it was
   *  taken in (v1's answer; v2's insertion), or the turn failed (`error`). */
  inserted?: false | undefined
}

/**
 * One prompt *submission*, as opposed to one attempt at sending it. v2 sends
 * `idempotencyKey` with every `session/prompt`, so that an agent that already
 * inserted the message answers a retry of the same submission with the
 * original message instead of inserting it twice. The caller mints the key
 * once per submission and passes the same one to every attempt; v1 has no
 * such field and ignores it.
 */
export interface PromptSubmission {
  idempotencyKey: string
}

/**
 * Everything the agent tells gurt about a session, normalized. Kinds the
 * version adds that gurt does not handle (and malformed variants, dropped by
 * their parse) arrive as `other`: the manager still sees *that* the agent
 * spoke (the start-to-first-update phase reads it), never what.
 */
export type AgentEvent =
  | { type: 'message_chunk'; kind: 'agent' | 'thought'; text: string; messageId?: string | undefined }
  /**
   * v2: one agent message or thought, keyed by `messageId` (its id is unique
   * per kind, so a thought and a message may share one). `replace`: `text` is
   * the message's whole content now (an `agent_message` / `agent_thought`
   * upsert); otherwise it appends (a chunk). An unknown id creates the entry.
   */
  | { type: 'message'; kind: 'agent' | 'thought'; messageId: string; text: string; replace: boolean }
  | {
      type: 'tool_call'
      toolCallId: string
      title?: string | undefined
      kind?: string | undefined
      status?: string | undefined
      content?: AcpToolContent | undefined
    }
  | {
      type: 'tool_call_update'
      toolCallId: string
      title?: string | undefined
      status?: string | undefined
      content?: AcpToolContent | undefined
    }
  /**
   * v2: a tool call upsert keyed by `toolCallId` — creates the call when the
   * manager has not seen the id, patches it otherwise (only the manager knows
   * which). Fields absent leave the call's as they are, `null` resets one to
   * its default (title unset, kind `other`, status `pending`); `content`
   * present replaces its content.
   */
  | {
      type: 'tool_upsert'
      toolCallId: string
      title?: string | null | undefined
      kind?: string | null | undefined
      status?: string | null | undefined
      content?: AcpToolContent | undefined
    }
  /** v2: content appended to a tool call (created when unknown).
   *  `joinsPrevious`: it is text continuing the text the call's content ended
   *  with — one continuous text, no separator. */
  | { type: 'tool_content'; toolCallId: string; content: AcpToolContent; joinsPrevious?: boolean | undefined }
  /**
   * v2: a child session (subagent) of this session — announced, relabelled,
   * or reporting its state and timeline events on the root connection.
   */
  | {
      type: 'subagent'
      childSessionId: string
      event?: AgentEvent | undefined
      title?: string | undefined
      state?: string | undefined
    }
  /** v2: the history replay a `session/resume` asked for is over. */
  | { type: 'replay_complete' }
  /**
   * v2: the session's foreground state as the agent reports it (`running`,
   * `idle`, `requires_action`, `unknown`, or a future one) and, when it
   * reports one, its background work (a complete snapshot; `[]` = none).
   * `background` absent: the agent does not report background work.
   */
  | { type: 'state'; state: string; background?: BackgroundWork[] | undefined }
  | { type: 'plan'; entries: PlanEntry[] }
  | { type: 'commands'; commands: CommandInfo[] }
  | { type: 'mode'; currentModeId: string }
  /** `configOptions` in the v1 wire shape (see `OpenedSession`). */
  | { type: 'config_options'; configOptions: unknown }
  /**
   * Context-window accounting. `cost` is the session's cost as it stands now
   * (absent: none reported). `meta` is the report's `_meta`, which a kind's
   * plugin may read plan state from (`usageMeta`). v1: the report's whole
   * `_meta`, standing alone. `metaPatch` (v2): `meta` patches what the
   * session's earlier reports said, by top-level key — a key absent leaves
   * its value as it was, a key `null` clears it, and `meta: null` clears all.
   */
  | {
      type: 'usage'
      used: number
      size: number
      meta?: Record<string, unknown> | null | undefined
      metaPatch?: true | undefined
      cost?: { amount: number; currency: string } | undefined
    }
  /** v2: a context compaction reached `status` (`in_progress`, `completed`,
   *  `failed`, `cancelled`, or a future one). Sent when the status changes;
   *  an update that leaves it out leaves it as it was. */
  | { type: 'compaction'; compactionId: string; status: string }
  | { type: 'background_controls' }
  | { type: 'other' }

/**
 * One piece of a session's background work (v2 `state_update.background`):
 * work that runs on while the session is idle — a process (`terminal`), a
 * tool call's detached work (`tool_call`), a detached subagent (`subagent`),
 * or something gurt cannot name (another `kind`). `id` is the entity's id
 * when the item names one.
 */
export interface BackgroundWork {
  kind: string
  id?: string | undefined
}

/**
 * What a permission request is about, when the agent says (v2 `subject`): a
 * tool call (its id, and the call's own title and tool name when known), or a
 * command it would run, and where.
 */
export type PermissionSubject =
  | { type: 'tool_call'; toolCallId: string; title?: string | undefined; name?: string | undefined }
  | { type: 'command'; command: string; cwd?: string | undefined }

/** The agent asks before it acts. */
export interface PermissionRequest {
  /** The agent's session id (`Session.acpSessionId`). */
  sessionId: string
  /** What it wants to do, as the agent titles it; absent when it gave none. */
  title?: string | undefined
  /** Why it asks, in the agent's words (v2); absent when it gave none. */
  description?: string | undefined
  /** What the request is about (v2); absent when the agent did not say. */
  subject?: PermissionSubject | undefined
  /**
   * Whether the request comes from an agent session without modes (ACP v2:
   * config options only). Where the kind's plugin names no mode-like option
   * either, an auto-allow session has nothing to put the agent in, so gurt
   * answers such a request with its allow option itself.
   */
  modeless?: true | undefined
  /** Aborted when the agent withdraws the request (v2 `$/cancel_request`):
   *  the answer is no longer awaited, and the prompt should close. */
  signal?: AbortSignal | undefined
  options: PermissionOption[]
}

/** gurt's answer to a permission request (the user's, or its own). */
export type PermissionAnswer = { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string }

/** Where a protocol delivers what the agent says. */
export interface ProtocolSink {
  /** A session event; `acpSessionId` names the agent's session. */
  onEvent(acpSessionId: string, event: AgentEvent): void
  /** A permission request; the agent waits for the answer. */
  onPermission(req: PermissionRequest): PermissionAnswer | Promise<PermissionAnswer>
}

/**
 * One adapter connection's protocol. Built over a live JSON-RPC peer before
 * `initialize`, so the agent's first notifications already find their
 * handlers; `capabilities` is meaningful once `initialize` resolved.
 */
export interface AcpProtocol {
  /** The wire version this connection speaks — the negotiated one, once
   *  `initialize` resolved (before that, the one asked for). */
  readonly version: 1 | 2
  readonly capabilities: ProtocolCapabilities
  /** Set when v2 was asked for and the adapter refused it, so the connection
   *  fell back to v1: why, in words the user can read. */
  readonly fallback?: string | undefined
  /** The handshake. Rejects when the adapter never became a peer. */
  initialize(): Promise<void>
  /** Open a new agent session. */
  newSession(setup: SessionSetup): Promise<OpenedSession>
  /** Reopen an agent session after a container wake, or update an open v2
   *  session's MCP set with `live`. V1 uses `session/load`, v2 uses
   *  `session/resume` without replay. */
  resumeSession(sessionId: string, setup: SessionSetup, live?: boolean): Promise<ResumedSession>
  /** Fork `sessionId` at the agent message `messageId`. Only when
   *  `capabilities.fork`. The fork point rides JetBrains' `_meta` convention
   *  (`jetbrains.air.fork`), the one the pinned adapters read on both
   *  versions. */
  forkSession(sessionId: string, messageId: string, setup: SessionSetup): Promise<OpenedSession>
  /**
   * Send one prompt and wait for the turn it starts to end: settles with the
   * {@link TurnEnd} signal, never rejects. Never timed out — a turn takes as
   * long as it takes. gurt never prompts a session whose turn is running.
   * `submission` carries the submission's idempotency key (v2); without one,
   * v2 mints a key for this attempt alone.
   */
  prompt(sessionId: string, blocks: unknown[], submission?: PromptSubmission): Promise<TurnEnd>
  /** Ask the agent to stop the running turn; its end still arrives as the
   *  turn's `TurnEnd` (`stopReason: 'cancelled'`, in v2 also when the prompt
   *  was dropped before it was inserted). It does not stop background work
   *  (v2): see `stopBackground`. */
  cancel(sessionId: string): void
  /** Ask the agent to stop the session's background work (v2): every item of
   *  its latest `background` list that currently advertises `cancel`. Items
   *  that do not run on; each one stopped is confirmed by the agent's own
   *  updates (a final status, an exit), not here. v1 has none: a no-op. */
  stopBackground(sessionId: string): void
  canStopBackground?(sessionId: string, item: BackgroundWork): boolean
  stopBackgroundTask?(sessionId: string, item: BackgroundWork): Promise<void>
  /** Switch the session's mode. Only when `capabilities.modes` (v1). */
  setMode(sessionId: string, modeId: string): Promise<void>
  /** Set one config option; answers with the full option set the agent now
   *  reports (v1 wire shape, see `OpenedSession`), when it reports one. */
  setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<{ configOptions?: unknown }>
  /** The adapter is gone: every turn still waiting ends with `err`. Idempotent;
   *  a turn that already ended is not touched. */
  close(err: Error): void
}
