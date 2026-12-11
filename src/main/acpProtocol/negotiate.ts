// Asking an adapter for ACP v2, and falling back to v1 when it refuses.
//
// What the spec and the two adapters gurt offers v2 for do with `initialize`
// (checked against the spec and the pinned adapters, docs/requirements-acp-v2.md §4):
//
//  - An adapter that supports no version at or below 2 refuses with `-32022`.
//    That leaves the connection uninitialized, and the client may send
//    `initialize` again on it — here, asking for v1.
//  - An adapter that supports v1 only *selects* v1 and answers in v1's shape.
//    It may have ignored our v2 params, so `initialize` is repeated with v1's
//    (the spec allows a repeat before any other request; the ACP SDK's v1 side
//    accepts one at any time). An adapter that refuses the repeat gets a fresh
//    process asked for v1 from the start: `RespawnAsV1`.
//
// Either way the session carries on in v1, and `fallback` says why. Until the
// version is known, the agent's `session/update` and `session/request_permission`
// wait (in order) and then go to the protocol that won; the losing one never
// had a handler installed, so nothing of it is left behind.
import type { AcpClient } from '../acpClient'
import * as W from '../acpV2'
import { RpcError, type RequestContext } from '../jsonrpc'
import type { AcpProtocol, ProtocolCapabilities, ProtocolPeer, ProtocolSink } from './types'
import { createV1Protocol } from './v1'
import { createV2Protocol, initializeParams } from './v2'
import { CONTROL, errorCode } from './wire'

/** The adapter answered v1 and refused the repeated `initialize` that would
 *  have set v1's params: open a new connection, asking for v1 only. */
export class RespawnAsV1 extends Error {
  constructor(
    /** The fallback reason, for the chat message the new connection posts. */
    readonly reason: string,
    options?: ErrorOptions
  ) {
    super(`ACP v1 fallback needs a new connection (${reason})`, options)
  }
}

/** Methods both versions call on gurt: routed to whichever protocol won. */
const ROUTED = new Set(['session/update', 'session/request_permission'])

type Handler = (params: unknown, ctx: RequestContext) => unknown

export interface NegotiateOptions {
  liveMcpUnavailable?: string | undefined
  /** The v1 client methods (`fs/*`, `terminal/*`), built only if the
   *  connection ends up speaking v1 — v2 has none. */
  makeClient?: (() => Pick<AcpClient, 'handlers'> | undefined) | undefined
}

/**
 * A protocol that asks for v2 in `initialize` and becomes v2 or v1 by the
 * answer. Before `initialize` resolves, `version` reads 2 (asked) and the
 * capabilities read "nothing".
 */
export function createNegotiatingProtocol(peer: ProtocolPeer, sink: ProtocolSink, opts: NegotiateOptions = {}): AcpProtocol {
  let active: AcpProtocol | undefined
  let fallback: string | undefined
  const notifications = new Map<string, (params: unknown) => void>()
  const requests = new Map<string, Handler>()
  let settled = false
  let settle!: () => void
  const negotiated = new Promise<void>((resolve) => (settle = resolve))
  const done = (): void => {
    settled = true
    settle()
  }

  // What the chosen protocol registers lands here for the shared methods, and
  // on the real peer for its own (v1's client methods).
  const routed: ProtocolPeer = {
    request: peer.request.bind(peer),
    notify: peer.notify.bind(peer),
    onRequest: (method, handler) => {
      if (ROUTED.has(method)) requests.set(method, handler)
      else peer.onRequest(method, handler)
    },
    onNotification: (method, handler) => {
      if (ROUTED.has(method)) notifications.set(method, handler)
      else peer.onNotification(method, handler)
    }
  }

  // Installed now, before `initialize`: an update may be read in the same
  // chunk as the answer, before the answer's continuation has picked a side.
  peer.onNotification('session/update', (params) => {
    if (settled) notifications.get('session/update')?.(params)
    else void negotiated.then(() => notifications.get('session/update')?.(params))
  })
  peer.onRequest('session/request_permission', async (params, ctx) => {
    if (!settled) await negotiated
    const handler = requests.get('session/request_permission')
    if (!handler) throw new RpcError(-32601, 'method not found: session/request_permission')
    return handler(params, ctx)
  })

  const need = (): AcpProtocol => {
    if (!active) throw new Error('agent is not initialized')
    return active
  }

  const useV1 = async (): Promise<void> => {
    const v1 = createV1Protocol(routed, sink, { client: opts.makeClient?.() })
    active = v1
    await v1.initialize()
  }

  const none: ProtocolCapabilities = {
    fork: false,
    modes: false,
    clientFs: false,
    clientTerminal: false,
    resumeReplays: false
  }

  return {
    get version() {
      return active?.version ?? 2
    },
    get capabilities() {
      return active?.capabilities ?? none
    },
    get fallback() {
      return fallback
    },

    async initialize() {
      try {
        let answer: unknown
        try {
          answer = await peer.request('initialize', initializeParams(), W.INITIALIZE_VERSION, CONTROL)
        } catch (e) {
          if (errorCode(e) !== W.UNSUPPORTED_PROTOCOL_VERSION) throw e
          const data = W.UNSUPPORTED_VERSION_DATA.safeParse((e as { data?: unknown }).data)
          const supported = data.success ? data.data.supported : undefined
          if (supported && !supported.includes(1))
            throw new Error(`the agent speaks ACP ${supported.join(', ')} only, which gurt does not`, { cause: e })
          // The refusal left the connection uninitialized: ask again, for v1.
          fallback = 'the agent does not support ACP v2'
          await useV1()
          return
        }
        const version = W.INITIALIZE_VERSION.parse(answer).protocolVersion
        if (version === 2) {
          const init = W.INITIALIZE_RESULT.safeParse(answer)
          if (!init.success) throw new Error('initialize: malformed ACP v2 answer')
          active = createV2Protocol(routed, sink, init.data, opts.liveMcpUnavailable)
          return
        }
        // The agent selected an older version (or none it could name).
        fallback = `the agent answered with ACP v${version ?? 1}`
        try {
          await useV1()
        } catch (e) {
          throw new RespawnAsV1(fallback, { cause: e })
        }
      } finally {
        done()
      }
    },

    newSession: (setup) => need().newSession(setup),
    resumeSession: (sessionId, setup, live) => need().resumeSession(sessionId, setup, live),
    forkSession: (sessionId, messageId, setup) => need().forkSession(sessionId, messageId, setup),
    prompt: (sessionId, blocks, submission) => need().prompt(sessionId, blocks, submission),
    cancel: (sessionId) => need().cancel(sessionId),
    stopBackground: (sessionId) => need().stopBackground(sessionId),
    canStopBackground: (sessionId, item) => need().canStopBackground?.(sessionId, item) ?? false,
    stopBackgroundTask: async (sessionId, item) => {
      const protocol = need()
      if (!protocol.stopBackgroundTask) throw new Error('Background task cannot be stopped')
      await protocol.stopBackgroundTask(sessionId, item)
    },
    setMode: (sessionId, modeId) => need().setMode(sessionId, modeId),
    setConfigOption: (sessionId, configId, value) => need().setConfigOption(sessionId, configId, value),
    close(err) {
      active?.close(err)
    }
  }
}
