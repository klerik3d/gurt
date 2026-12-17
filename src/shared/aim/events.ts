import type { SessionRole } from '../types'
import type { TurnOutcome } from '../usage'
import type { Actor, Cause, InvocationOutcome, InvocationVia, TurnKind } from './types'

// The journal's event envelope (docs/requirements-invocations.md §Journal).
// Metadata only: prompt, reply and tool texts never ride in an event.

export type AimEventType =
  | 'session.started'
  | 'invocation.submitted'
  | 'invocation.continued'
  | 'invocation.dropped'
  | 'turn.started'
  | 'turn.ended'
  | 'invocation.ended'

export interface AimEventData {
  'session.started': { role: SessionRole; agent: string; kind: string }
  'invocation.submitted': { role: SessionRole; agent: string; kind: string; via: InvocationVia; logicalTurn?: string }
  'invocation.continued': { kind: 'continue' | 'resume'; via: InvocationVia }
  'invocation.dropped': { reason: string; via: InvocationVia }
  'turn.started': { kind: TurnKind; n: number }
  'turn.ended': {
    kind: TurnKind
    n: number
    ms: number
    outcome: TurnOutcome
    stopReason?: string
    ctx?: number
    cost?: number
    currency?: string
  }
  'invocation.ended': { outcome: InvocationOutcome; turns: number; logicalTurn?: string }
}

export interface AimSubject {
  session: string
  workspace: string
  task: string
  invocation?: string
  turn?: string
}

export interface AimEvent<T extends AimEventType = AimEventType> {
  v: 1
  id: string
  /** ISO, UTC. */
  ts: string
  type: T
  actor: Actor
  cause: Cause
  subject: AimSubject
  data: AimEventData[T]
  legacy?: true
}

export interface AimEventInit<T extends AimEventType> {
  actor: Actor
  cause: Cause
  subject: AimSubject
  data: AimEventData[T]
  legacy?: boolean | undefined
  /** Injected by tests. */
  id?: string
  now?: () => number
}

export function aimEvent<T extends AimEventType>(type: T, init: AimEventInit<T>): AimEvent<T> {
  return {
    v: 1,
    id: init.id ?? globalThis.crypto.randomUUID(),
    ts: new Date((init.now ?? Date.now)()).toISOString(),
    type,
    actor: init.actor,
    cause: init.cause,
    subject: init.subject,
    data: init.data,
    ...(init.legacy ? { legacy: true as const } : {})
  }
}
