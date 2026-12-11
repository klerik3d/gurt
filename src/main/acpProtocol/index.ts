// The per-connection ACP protocol layer — see `types.ts` for the interface.
import type { AcpClient } from '../acpClient'
import { createNegotiatingProtocol } from './negotiate'
import { createV1Protocol, type ProtocolOptions } from './v1'
import type { AcpProtocol, ProtocolPeer, ProtocolSink } from './types'

export type * from './types'
export { decodeSessionUpdate, type ProtocolOptions } from './v1'
export { RespawnAsV1 } from './negotiate'
export { CANCEL_GRACE_MS } from './v2'

/** Whether an agent session of this ACP version has modes (`session/set_mode`,
 *  mode updates): v1 does, v2 does not — its mode-like state is a config
 *  option. What a session shows before (or without) a live connection, whose
 *  `capabilities.modes` says the same. */
export const versionHasModes = (version: 1 | 2): boolean => version === 1

export interface CreateProtocolOptions extends ProtocolOptions {
  /** The ACP version to ask the adapter for. Absent = 1. */
  version?: 1 | 2 | undefined
  liveMcpUnavailable?: string | undefined
  /** The v1 client methods, built on demand: right away for a v1 connection,
   *  and for a v2 one only if it falls back to v1. `client` wins if both. */
  makeClient?: (() => Pick<AcpClient, 'handlers'> | undefined) | undefined
}

/**
 * The protocol for one new adapter connection, its handlers already installed
 * on `peer`; the caller runs `initialize()` next.
 *
 * Asked for v1, it is v1, exactly as before. Asked for v2 (a session that
 * picked it, of a kind whose manifest sets `acpV2`), it negotiates: v2 if the
 * adapter selects it, v1 — with `fallback` set — if it refuses (`-32022`) or
 * answers v1. A v2 connection advertises and installs no client methods.
 */
export function createProtocol(peer: ProtocolPeer, sink: ProtocolSink, opts: CreateProtocolOptions = {}): AcpProtocol {
  if (opts.version === 2) {
    const client = opts.client
    return createNegotiatingProtocol(peer, sink, {
      makeClient: client ? () => client : opts.makeClient,
      liveMcpUnavailable: opts.liveMcpUnavailable
    })
  }
  return createV1Protocol(peer, sink, { client: opts.client ?? opts.makeClient?.() })
}
