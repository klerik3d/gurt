// Schemas for everything an ACP **v2** adapter sends us (the v1 ones are
// `acp.ts`). Same rules as there, for the same reasons: the adapter is a
// subprocess we do not control, so nothing here reaches into a payload without
// parsing it, every object is loose, every field gurt does not act on is
// optional, a cosmetic field of the wrong type degrades to `undefined`
// (`.catch()`) instead of costing the payload, and payloads are never logged.
//
// v2 is ACP's Preview (https://agentclientprotocol.com/protocol/v2/schema).
// Only what gurt reads is modelled; everything else rides along unparsed.
// v2 enums and tagged unions are open: an unknown `sessionUpdate`, state,
// status, stop reason or content `type` must never fail its envelope, so those
// are plain strings here and the protocol (`acpProtocol/v2.ts`) decides what
// an unknown one means.
import { z } from 'zod'

/** A cosmetic string: absent, null, or the wrong type all read as "not set". */
const soft = z.string().nullish().catch(undefined)

/** A field whose shape gurt does not read at all, but whose presence it may. */
const opaque = z.unknown().optional()

// ---------------------------------------------------------------------------
// initialize
// ---------------------------------------------------------------------------

/** The protocol version an `initialize` answer selected — what decides whether
 *  the connection speaks v2 or falls back to v1. Read before anything else, so
 *  a v1 answer (whose other members are v1-shaped) is recognized as one. */
export const INITIALIZE_VERSION = z.looseObject({
  protocolVersion: z.number().nullish().catch(undefined)
})

/** v2 capability markers are objects: present (`{}`) means supported, absent
 *  or `null` means not. Booleans are not markers in v2 — read as unsupported. */
const marker = z
  .unknown()
  .optional()
  .transform((v) => v !== null && typeof v === 'object' && !Array.isArray(v))

export const INITIALIZE_RESULT = z.looseObject({
  protocolVersion: z.number(),
  capabilities: z
    .looseObject({
      session: z
        .looseObject({
          prompt: z
            .looseObject({ image: marker, audio: marker, embeddedContext: marker })
            .nullish()
            .catch(undefined),
          // `session/fork` (UNSTABLE in the Preview, served by both pinned
          // adapters): a marker like the others.
          fork: marker
        })
        .nullish()
        .catch(undefined)
    })
    .nullish()
    .catch(undefined)
})

/** `-32022` (Unsupported protocol version): the agent supports no version at
 *  or below the one asked for. `data.supported` lists what it does support. */
export const UNSUPPORTED_PROTOCOL_VERSION = -32022

export const UNSUPPORTED_VERSION_DATA = z.looseObject({
  supported: z.array(z.number()).nullish().catch(undefined)
})

// ---------------------------------------------------------------------------
// Request results
// ---------------------------------------------------------------------------

/** Items stay `unknown` so one malformed entry is skipped, not the list. */
const LIST = z.array(z.unknown()).nullish().catch(undefined)

/** `session/new`: the session id has no fallback, as in v1. `configOptions`
 *  and `availableCommands` are always arrays in v2; tolerated when absent. */
export const SESSION_NEW_RESULT = z.looseObject({
  sessionId: z.string(),
  configOptions: LIST,
  availableCommands: LIST
})

export const SESSION_RESUME_RESULT = z.looseObject({
  configOptions: LIST,
  availableCommands: LIST
})

/**
 * `session/prompt` answers once the user message is *inserted*, with its id —
 * not when the turn ends (that is the `idle` `state_update`). The id is
 * required by the spec but only kept for reference here: a success response
 * is what says "inserted", whatever it carries.
 */
export const PROMPT_RESULT = z.looseObject({ messageId: soft })

export const SET_CONFIG_OPTION_RESULT = z.looseObject({ configOptions: LIST })

/** An answer gurt only awaits (`tool_call/cancel`, `terminal/cancel`): its
 *  content says nothing the agent's later updates do not. */
export const ANY_RESULT = z.unknown()

// ---------------------------------------------------------------------------
// session/update
// ---------------------------------------------------------------------------

/** The envelope: which session, which variant. Variants parse on their own. */
export const SESSION_UPDATE = z.looseObject({
  sessionId: z.string(),
  update: z.looseObject({ sessionUpdate: z.string().optional() }).optional()
})

/** One content block, as far as the timeline reads it (text). */
export const CONTENT_BLOCK = z.looseObject({ type: soft, text: soft })

/** `*_message_chunk`: appends one block to the message `messageId`. */
export const CONTENT_CHUNK = z.looseObject({
  messageId: z.string(),
  content: CONTENT_BLOCK.optional().catch(undefined)
})

/** `agent_message` / `agent_thought`: an upsert. `content` present replaces the
 *  message's content (`null` clears it); absent leaves it as it is. */
export const MESSAGE_UPDATE = z.looseObject({
  messageId: z.string(),
  content: z.array(z.unknown()).nullish().catch(undefined)
})

/** A JSON-RPC error object, as an idle `state_update` carries the failure. */
const ERROR_OBJECT = z.looseObject({
  code: z.number().nullish().catch(undefined),
  message: soft,
  data: opaque
})

/**
 * One item of a `background` list: work running independently of the
 * session's foreground, referencing an entity the client already tracks — a
 * `terminal` (`terminalId`), a `tool_call` (`toolCallId`), a detached
 * `subagent` (`sessionId`), or a custom/future `type` (still running work,
 * even when gurt cannot say what it is). Malformed items still count.
 */
export const BACKGROUND_WORK = z.looseObject({
  type: soft,
  terminalId: soft,
  toolCallId: soft,
  sessionId: soft
})

/** `state_update`: the session's foreground activity. `state` is open
 *  (`running`, `idle`, `requires_action`, `unknown`, or a future one).
 *  `background` is a complete snapshot of the session's background work:
 *  omitted or `null` means the agent does not report it (not "nothing runs"),
 *  `[]` means nothing runs. A malformed list reads as not reported. */
export const STATE_UPDATE = z.looseObject({
  state: z.string(),
  stopReason: soft,
  error: ERROR_OBJECT.nullish().catch(undefined),
  background: z
    .array(z.unknown())
    .nullish()
    .catch(undefined)
})

/**
 * A client-initiated control an entity currently supports (`capabilities` on
 * a `tool_call_update`, a `terminal_update` or a `subagent_update`). Patch
 * semantics: omitted leaves the stored value, `null` clears it, an object
 * replaces the whole of it. Only `cancel` is read (a marker).
 */
const CONTROLS = z
  .looseObject({ cancel: marker })
  .nullish()
  .catch(undefined)

/** One v2 `ToolCallContent` item. `type` is open; the members below are the
 *  ones the timeline preview reads. */
export const TOOL_CONTENT_ITEM = z.looseObject({
  type: soft,
  // `content`
  content: CONTENT_BLOCK.optional().catch(undefined),
  // `diff` (diff file states): file operations plus an optional patch.
  changes: z
    .array(z.looseObject({ operation: soft, path: soft, oldPath: soft }).catch({}))
    .nullish()
    .catch(undefined),
  patch: z.looseObject({ format: soft, text: soft }).nullish().catch(undefined),
  // `terminal` (agent-owned, display-only) and `session` (a child session).
  terminalId: soft,
  sessionId: soft
})
export type V2ToolContentItem = z.infer<typeof TOOL_CONTENT_ITEM>

/** `tool_call_update`: an upsert keyed by `toolCallId`. `content` present
 *  replaces the call's content; absent leaves it. */
export const TOOL_CALL_UPDATE = z.looseObject({
  toolCallId: z.string(),
  title: soft,
  kind: soft,
  status: soft,
  content: z.array(z.unknown()).nullish().catch(undefined),
  capabilities: CONTROLS
})

/** `terminal_update`: an upsert of an agent-owned terminal. gurt shows no
 *  terminal; it reads only whether the terminal can be cancelled now and
 *  whether it has exited (`exitStatus` present = exited). */
export const TERMINAL_UPDATE = z.looseObject({
  terminalId: z.string(),
  exitStatus: opaque,
  capabilities: CONTROLS
})

/** `tool_call_content_chunk`: appends one content item to the call. */
export const TOOL_CALL_CONTENT_CHUNK = z.looseObject({
  toolCallId: z.string(),
  content: z.unknown()
})

/** `plan_update`: replaces the whole plan `planId`. Item plans only are read;
 *  a markdown (or future) plan has no `entries`. */
export const PLAN_UPDATE = z.looseObject({
  plan: z.looseObject({
    type: soft,
    planId: z.string(),
    entries: z
      .array(z.looseObject({ content: z.string(), priority: soft, status: z.string() }))
      .nullish()
      .catch(undefined)
  })
})

export const PLAN_REMOVED = z.looseObject({ planId: z.string() })

/** `availableCommands`, on updates and on `session/new` / `session/resume`.
 *  v2 tags each with a `type` (`command`, `skill`, …); gurt lists them all. */
export const COMMAND = z.looseObject({ name: z.string(), description: soft })

export const COMMANDS_UPDATE = z.looseObject({ availableCommands: LIST })

export const CONFIG_OPTION_UPDATE = z.looseObject({ configOptions: LIST })

/**
 * One v2 `SessionConfigOption`. `configId` (v1: `id`), `name` and `type` carry
 * its identity: an entry without them is skipped. `type` is open (`select`,
 * `boolean`, or a future one gurt cannot render). A select's `options` are
 * values, or groups of them (`groupId`, v1: `group`); items stay `unknown` so
 * one malformed value is skipped, not the option.
 */
export const CONFIG_OPTION = z.looseObject({
  configId: z.string(),
  name: z.string(),
  type: z.string(),
  description: soft,
  category: soft,
  currentValue: z.unknown(),
  options: LIST
})

/** A value of a select option. */
export const CONFIG_SELECT_VALUE = z.looseObject({ value: z.string(), name: soft, description: soft })

/** A group of a select option's values. */
export const CONFIG_SELECT_GROUP = z.looseObject({ groupId: z.string(), name: soft, options: LIST })

/** Context-window accounting, as in v1, with v2's patch fields: `cost`
 *  omitted leaves the session's cost as it was, `null` clears it; `_meta`
 *  patches by top-level key (a key `null` is removed, `_meta: null` clears
 *  all). A malformed `cost` or `_meta` reads as omitted. */
export const USAGE_UPDATE = z.looseObject({
  used: z.number(),
  size: z.number(),
  _meta: z.record(z.string(), z.unknown()).nullish().catch(undefined),
  cost: z.looseObject({ amount: z.number(), currency: z.string() }).nullish().catch(undefined)
})

/** `compaction_update`: an upsert keyed by `compactionId`. `status` is open
 *  (`in_progress`, `completed`, `failed`, `cancelled`, …); omitted leaves the
 *  compaction's status as it was. */
export const COMPACTION_UPDATE = z.looseObject({ compactionId: z.string(), status: soft })

/** `subagent_update`: announces (first time) or patches a child session. */
export const SUBAGENT_UPDATE = z.looseObject({
  sessionId: z.string(),
  title: soft,
  description: soft,
  /** Client-initiated mutations the child permits (`cancel`: `session/cancel`
   *  of its work without ending it). Unset permits none. */
  capabilities: CONTROLS,
  state: z.looseObject({ state: soft }).nullish().catch(undefined)
})

/** `session_message` / `session_message_chunk`: a message between sessions. */
export const SESSION_MESSAGE = z.looseObject({
  messageId: soft,
  senderSessionId: soft,
  recipientSessionId: soft
})

// ---------------------------------------------------------------------------
// session/request_permission
// ---------------------------------------------------------------------------

/**
 * v2 asks with its own `title` (required, tolerated absent), an optional
 * `description`, and an optional `subject`, whose `type` is open: a
 * `tool_call` carries the same patch a `tool_call_update` does (kept raw here:
 * it is applied as one, `TOOL_CALL_UPDATE` reads it), a `command` the command
 * line and the directory it would run in. At least one option is required;
 * none reads as a request the user cannot answer.
 */
export const PERMISSION_REQUEST = z.looseObject({
  sessionId: z.string(),
  title: soft,
  description: soft,
  subject: z
    .looseObject({
      type: soft,
      toolCall: z.looseObject({ toolCallId: z.string(), title: soft, name: soft }).nullish().catch(undefined),
      command: soft,
      cwd: soft
    })
    .nullish()
    .catch(undefined),
  options: z.array(z.looseObject({ optionId: z.string(), name: soft, kind: soft })).default([])
})

/** `$/cancel_request`: the sender withdraws a request it sent (here: the
 *  agent, one of its permission requests), named by its JSON-RPC id. */
export const CANCEL_REQUEST = z.looseObject({ requestId: z.union([z.string(), z.number()]) })
