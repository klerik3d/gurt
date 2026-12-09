import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { z } from 'zod'
import { createLogger, enabled } from './log'

// Minimal JSON-RPC 2.0 peer. The envelope handling (ids, pending requests,
// dispatch, the trace) is `JsonRpcEndpoint`; a transport is a subclass:
// `JsonRpcPeer` speaks newline-delimited JSON on a child's stdio, which is what
// ACP (Agent Client Protocol) speaks, and `JsonRpcMessagePeer` takes whole
// messages from something that already frames them — the remote-access channel
// (docs/requirements-remote-access.md §6.4).

/** Our own requests are numbered; an agent may address us with either form. */
const RPC_ID = z.union([z.number(), z.string()])

/**
 * The envelope, and only the envelope: everything on the other end of this pipe
 * is a subprocess we do not control, so a line is a frame only once it has
 * parsed as one. `params`/`result` deliberately stay `unknown` — their shape
 * belongs to the protocol spoken on top (see acp.ts), and this peer must not
 * pretend to know it. Loose object: unknown members of a frame are ignored, not
 * a parse failure, so a newer agent's extra fields still dispatch.
 */
const RPC_FRAME = z.looseObject({
  id: RPC_ID.optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z
    .looseObject({ code: z.number().optional(), message: z.string().optional(), data: z.unknown().optional() })
    .optional()
})

type RpcFrame = z.infer<typeof RPC_FRAME>

/** Which inbound request a handler is answering: its JSON-RPC id, as the
 *  sender numbered it — what a cancellation of it (ACP v2's
 *  `$/cancel_request`) names. */
export interface RequestContext {
  id: string | number
}

/** Returns the request's result, or a promise of it. */
type Handler = (params: unknown, ctx: RequestContext) => unknown

/**
 * The ACP SDK wraps most agent-side errors as a flat "Internal error", with
 * the real cause demoted to `error.data` — sometimes `data.details` (the
 * shape claude-agent-acp uses), sometimes a bare string, sometimes some other
 * object. `message` alone is what every caller sees today, which is how a
 * concrete rejection like "Invalid value for config option model: fable"
 * disappears into a useless "Internal error" in the UI. This recovers
 * whatever detail is available and appends it to the message so callers (and
 * users) can see the real reason.
 */
export function formatRpcError(error: {
  code?: number | undefined
  message?: string | undefined
  data?: unknown
}): Error {
  const base = error.message ?? 'agent error'
  let detail: string | undefined
  if (error.data && typeof error.data === 'object' && 'details' in error.data) {
    const d = (error.data as { details?: unknown }).details
    if (typeof d === 'string' && d) detail = d
  }
  if (detail === undefined && typeof error.data === 'string' && error.data) detail = error.data
  if (detail === undefined && error.data !== undefined && error.data !== null) {
    try {
      detail = JSON.stringify(error.data).slice(0, 500)
    } catch {
      // Not JSON-serializable (e.g. a circular structure) — no detail to add.
    }
  }
  const err = new Error(detail ? `${base}: ${detail}` : base)
  if (error.code !== undefined) (err as Error & { code?: number }).code = error.code
  // Kept as sent for callers that act on it (ACP v2's -32022 lists the
  // versions the agent supports); never logged, like any payload.
  if (error.data !== undefined) (err as Error & { data?: unknown }).data = error.data
  return err
}

/**
 * Where a payload failed to match, and nothing else. Zod's own messages quote
 * the value it received, and everything crossing this pipe is prompt text, agent
 * output or tool arguments — so a rejection reports paths and issue codes only,
 * never content. Same rule as the frame trace above.
 */
export function issuePaths(err: z.ZodError): string {
  return err.issues
    .map((i) => `${i.path.length ? i.path.join('.') : '<root>'}: ${i.code}`)
    .join(', ')
}

/**
 * Cap on one inbound frame — and so on the unterminated remainder buffered
 * between chunks, since that remainder *is* a frame still arriving. An adapter
 * that never writes a '\n' must not grow `buffer` until the app runs out of
 * memory.
 *
 * Deliberately far above `provision.ts`'s 32 KiB `MAX_LINE_BUFFER`: that one
 * bounds a line of a log, this one bounds an ACP message. The large ones are
 * `session/update` tool calls, whose content carries whole file bodies and
 * diffs (`TOOL_CONTENT` in acp.ts) — a multi-megabyte generated or lock file
 * edited in one turn is legitimate traffic, and a cap that rejected it would
 * break normal work worse than the unbounded growth it replaces. 16 MiB clears
 * the largest plausible frame by a wide margin and still bounds the buffer at
 * ~32 MB in memory per session. Counted in code units, not bytes: this is a
 * memory bound, and a code unit is what `buffer` actually costs.
 */
export const MAX_FRAME = 16 * 1024 * 1024

const log = createLogger('rpc')
/** Frames carry prompts, agent output and tool arguments, so the trace is the
 *  envelope only — method, id, direction, size. Never params, at any level. */
const trace = enabled('debug')

/** An error a request handler throws to answer with a specific JSON-RPC code
 *  instead of the generic -32603. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message)
  }
}

const rpcCode = (e: unknown): number => (e instanceof RpcError ? e.code : -32603)

/**
 * The JSON-RPC envelope over some transport: request ids, pending requests,
 * handler dispatch and the frame trace. A subclass delivers each inbound
 * message to `receive` and puts each outbound one on the wire in `write`.
 */
export abstract class JsonRpcEndpoint {
  private nextId = 1
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >()
  private requestHandlers = new Map<string, Handler>()
  private notificationHandlers = new Map<string, (params: unknown) => void>()

  protected constructor(
    /** Owner of this peer (a session, a remote stream), for the frame trace. */
    protected readonly traceId?: string
  ) {}

  /** Put one serialized message on the wire, framed as the transport needs.
   *  Returns the frame actually written, whose byte size the trace reports. */
  protected abstract write(json: string): string

  onRequest(method: string, handler: Handler): void {
    this.requestHandlers.set(method, handler)
  }

  onNotification(method: string, handler: (params: unknown) => void): void {
    this.notificationHandlers.set(method, handler)
  }

  /**
   * Send a request. The result is whatever the agent chose to send back, so a
   * caller that wants to *use* it passes the schema it expects and gets a
   * checked value — a response that does not match rejects the call instead of
   * seeding an unchecked object into the session state. Callers that ignore the
   * result (`session/set_mode`, …) pass no schema and get `unknown`.
   *
   * `timeoutMs` bounds control-plane calls (initialize, session/new, …) whose
   * answer should come in seconds — an adapter that never answers would
   * otherwise hold its caller (and the session's `starting` state) forever.
   * Deliberately never set on `session/prompt`: a turn takes as long as it
   * takes.
   */
  request<T>(method: string, params: unknown, schema: z.ZodType<T>, opts?: { timeoutMs?: number }): Promise<T>
  request(method: string, params: unknown): Promise<unknown>
  request<T>(
    method: string,
    params: unknown,
    schema?: z.ZodType<T>,
    opts?: { timeoutMs?: number }
  ): Promise<unknown> {
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = opts?.timeoutMs
        ? setTimeout(() => {
            if (!this.pending.delete(id)) return
            reject(
              new Error(
                `${method}: no response after ${Math.round((opts.timeoutMs ?? 0) / 1000)}s — the agent looks stuck`
              )
            )
          }, opts.timeoutMs)
        : undefined
      timer?.unref?.()
      this.pending.set(id, {
        resolve: (v) => {
          if (timer) clearTimeout(timer)
          if (!schema) return resolve(v)
          const parsed = schema.safeParse(v)
          if (parsed.success) resolve(parsed.data)
          else reject(new Error(`${method}: malformed response (${issuePaths(parsed.error)})`))
        },
        reject: (e) => {
          if (timer) clearTimeout(timer)
          reject(e)
        }
      })
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params })
  }

  /** Reject every request still waiting for an answer — the far end is gone. */
  protected failPending(err: Error): void {
    for (const p of this.pending.values()) p.reject(err)
    this.pending.clear()
  }

  /**
   * One whole inbound message, without its framing. Returns false when it is
   * not a JSON-RPC frame at all (unparsable, or JSON that is not one), which
   * each transport treats its own way.
   */
  protected receive(text: string): boolean {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return false
    }
    const frame = RPC_FRAME.safeParse(parsed)
    if (!frame.success) return false
    if (trace) this.traceFrame('in', frame.data, Buffer.byteLength(text, 'utf8'))
    void this.dispatch(frame.data)
    return true
  }

  /**
   * Every message goes out on its own: one request, notification or response
   * per frame, never a JSON-RPC batch (ACP v2 forbids them, and no ACP
   * version uses them). Our own request ids are positive integers from
   * `nextId`, so a request never carries a `null` id either (v2 requires a
   * string or integer); a response echoes the id of the request it answers.
   */
  protected send(msg: Record<string, unknown>): void {
    const json = JSON.stringify(msg)
    // Byte length, not code units — the trace's `bytes` is what went on the wire.
    const frame = this.write(json)
    if (trace) this.traceFrame('out', msg, Buffer.byteLength(frame, 'utf8'))
  }

  private traceFrame(dir: 'in' | 'out', msg: RpcFrame | Record<string, unknown>, bytes: number): void {
    log.debug('rpc.msg', {
      s: this.traceId,
      dir,
      method: typeof msg?.method === 'string' ? msg.method : undefined,
      id: typeof msg?.id === 'number' || typeof msg?.id === 'string' ? msg.id : undefined,
      bytes
    })
  }

  private async dispatch(msg: RpcFrame): Promise<void> {
    if (msg.id !== undefined && msg.method) {
      const handler = this.requestHandlers.get(msg.method)
      if (!handler) {
        this.send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `method not found: ${msg.method}` }
        })
        return
      }
      try {
        const result = await handler(msg.params, { id: msg.id })
        this.send({ jsonrpc: '2.0', id: msg.id, result })
      } catch (e) {
        this.send({
          jsonrpc: '2.0',
          id: msg.id,
          // A handler that wants the peer to see a specific JSON-RPC code (ACP's
          // "resource not found" is -32002) throws an Error carrying one.
          error: { code: rpcCode(e), message: e instanceof Error ? e.message : String(e) }
        })
      }
    } else if (msg.method) {
      this.notificationHandlers.get(msg.method)?.(msg.params)
    } else if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      if (msg.error) p.reject(formatRpcError(msg.error))
      else p.resolve(msg.result)
    }
  }
}

/** The peer over a child's stdio: newline-delimited JSON, as ACP speaks it. */
export class JsonRpcPeer extends JsonRpcEndpoint {
  /** A chunk boundary can land mid multi-byte UTF-8 sequence; decoding each
   *  chunk on its own turns both halves into U+FFFD — silently, because the
   *  frame still parses as JSON and the corruption only shows up in the payload
   *  the app then acts on. The decoder carries the partial sequence into the
   *  next chunk, the same way `buffer` carries the partial line, and for the
   *  same reason `lineBuffer()` in provision.ts uses one. */
  private utf8 = new StringDecoder('utf8')
  private buffer = ''
  /** Set while the tail of an over-cap frame is being discarded: everything up
   *  to the next '\n' belongs to a frame that was already dropped and
   *  reported, so it must not be parsed and must not be reported twice. */
  private discarding = false

  constructor(
    private child: ChildProcessWithoutNullStreams,
    private onFatal: (err: Error) => void,
    /** Owning session, for the frame trace. */
    sessionId?: string
  ) {
    super(sessionId)
    child.stdout.on('data', (d: Buffer) => this.onData(this.utf8.write(d)))
    child.on('close', () => this.failPending(new Error('agent process exited')))
    child.on('error', (e) => this.onFatal(e))
    // A write into a dead adapter's pipe (EPIPE — e.g. a cancel sent right
    // after the process crashed) surfaces as an 'error' on the *stream*, not on
    // the process; without a listener it throws as an uncaught exception and
    // takes the whole app down.
    child.stdin.on('error', (e) => this.onFatal(e))
  }

  protected write(json: string): string {
    const line = json + '\n'
    this.child.stdin.write(line)
    return line
  }

  /**
   * An over-cap frame is dropped whole, never truncated: a cut-off line is
   * invalid JSON at best and — if the cut lands somewhere JSON still closes —
   * a *valid* frame with a silently shortened payload at worst, which is the
   * same class of quiet corruption the decoder above exists to prevent.
   *
   * Reported, not swallowed. `onFatal` is the module's channel to the owner,
   * and the owner (sessions.ts) logs it and leaves the peer running — which is
   * what this case wants: the pipe itself is intact and the stream resumes at
   * the next newline. But the loss is real and asymmetric — a dropped
   * `session/update` costs a timeline entry, while a dropped *response* leaves
   * its request pending until its timeout, and `session/prompt` has none by
   * design. A record is the only thing that tells those apart from an agent
   * that simply went quiet. Size only, never the frame: same rule as the trace.
   */
  private reportOversize(chars: number): void {
    log.warn('rpc.oversize', { s: this.traceId, chars, cap: MAX_FRAME })
    this.onFatal(
      new Error(`agent frame exceeded the ${MAX_FRAME / (1024 * 1024)} MiB cap and was dropped`)
    )
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let nl: number
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const raw = this.buffer.slice(0, nl)
      this.buffer = this.buffer.slice(nl + 1)
      // The tail of a frame already dropped below: it ends at this newline.
      if (this.discarding) {
        this.discarding = false
        continue
      }
      // A whole over-cap frame delivered inside one chunk never passed through
      // the remainder check, so it is caught here.
      if (raw.length > MAX_FRAME) {
        this.reportOversize(raw.length)
        continue
      }
      const line = raw.trim()
      if (!line) continue
      // Unparsable, or JSON-shaped but not a frame: a stray log line on
      // stdout, or an adapter printing something that is not a message. Noise,
      // skipped either way.
      this.receive(line)
    }
    // What is left holds no newline, so it is one frame still arriving. Past
    // the cap it can only get worse: drop it, remember that its tail is still
    // coming, and resynchronize at the next newline.
    if (this.buffer.length > MAX_FRAME) {
      if (!this.discarding) {
        this.discarding = true
        this.reportOversize(this.buffer.length)
      }
      this.buffer = ''
    }
  }
}

/** Something that carries whole messages, framed already (the remote channel's
 *  reassembled application messages, docs/requirements-remote-protocol.md §6.4). */
export interface MessageTransport {
  send(message: string): void
}

/**
 * The peer over a message transport. The transport frames and sizes the
 * messages, so there is no line splitting and no decoder here: the owner hands
 * each whole message to `deliver` and calls `close` when the transport is gone.
 *
 * Unlike a child's stdout, nothing legitimate on such a transport is noise —
 * a message that is not a JSON-RPC frame is answered with -32600 (invalid
 * request), id `null`, as JSON-RPC 2.0 asks.
 */
export class JsonRpcMessagePeer extends JsonRpcEndpoint {
  private closed = false

  constructor(
    private transport: MessageTransport,
    /** Owner of this peer, for the frame trace. */
    traceId?: string
  ) {
    super(traceId)
  }

  protected write(json: string): string {
    if (!this.closed) this.transport.send(json)
    return json
  }

  /** One whole inbound message. Ignored after `close`. */
  deliver(message: string): void {
    if (this.closed) return
    if (!this.receive(message)) {
      this.send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } })
    }
  }

  /** The transport is gone: every pending request rejects with `err`, and
   *  nothing more is sent or dispatched. Idempotent. */
  close(err: Error = new Error('transport closed')): void {
    if (this.closed) return
    this.closed = true
    this.failPending(err)
  }
}
