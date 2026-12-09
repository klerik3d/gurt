// The per-connection ACP protocol layer — see `types.ts` for the interface.
import { createV1Protocol, type ProtocolOptions, type ProtocolPeer } from './v1'
import type { AcpProtocol, ProtocolSink } from './types'

export type * from './types'
export { decodeSessionUpdate, type ProtocolOptions, type ProtocolPeer } from './v1'

/**
 * The protocol for one new adapter connection, its handlers already installed
 * on `peer`; the caller runs `initialize()` next.
 *
 * Today every connection speaks v1.
 * TODO(acp-v2 stage 2): pick the version here — the session's `acpVersion`
 * (and the kind's `AgentManifest.acpV2`) asks for v2; an adapter that refuses
 * it (`-32022`, or answers version 1) falls back to v1. In v2 no client
 * handlers are installed or advertised (`opts.client` ignored).
 */
export function createProtocol(peer: ProtocolPeer, sink: ProtocolSink, opts: ProtocolOptions = {}): AcpProtocol {
  return createV1Protocol(peer, sink, opts)
}
