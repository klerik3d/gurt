import type { SessionRole } from '../types'
import type { TurnOutcome } from '../usage'

// AIM step 1 — the vocabulary of an Invocation: one request to a session, who
// made it, what it belongs to, and which kind of turn each round-trip is
// (docs/requirements-invocations.md). Pure types: nothing here is imported
// for its runtime value except by `cause.ts` and `events.ts`.

/** Who asked for the work. */
export type Actor =
  | { kind: 'user' }
  /** `id` is a string, not a union: 'rpm' | 'dpm' | 'watchers' | 'proactive' today, more later. */
  | { kind: 'process'; id: string; instance: string }
  /** Reserved (`create_session` drafts); step 1 does not produce it. */
  | { kind: 'agent'; session: string }
  /** Records written before step 1. */
  | { kind: 'unknown' }

/** What the work belongs to. */
export interface Cause {
  /** The process instance (or the session, for attended work). Formats: `cause.ts`. */
  correlation: string
  /** The process's own step key, verbatim. */
  step?: string
}

export type TurnKind = 'initial' | 'nudge' | 'continue' | 'resume'

/** Where in the code the work entered — for debugging and counting, never for branching. */
export type InvocationVia =
  | 'user'
  | 'start'
  | 'rpm'
  | 'dpm'
  | 'wake'
  | 'limit-continue'
  | 'restore-continue'
  | 'restart-resume'

/** Carried by every queued prompt and by the start prompt. */
export interface InvocationTag {
  /** `inv:<sessionId>:<n>` */
  invocation: string
  actor: Actor
  cause: Cause
  /** The kind of the turn this prompt starts (initial | continue | resume). */
  kind: TurnKind
  via: InvocationVia
  /** Reconstructed without data (a record from before step 1). */
  legacy?: true
}

/** The invocation a session has open (in flight, or cut by a limit and waiting for its continue). */
export interface OpenInvocation {
  invocation: string
  actor: Actor
  cause: Cause
  role: SessionRole
  /** Round-trips so far. */
  turns: number
  /** `TurnTrack.id` for executor/reviewer, if any. */
  logicalTurn?: string
  legacy?: true
}

/** Who started a session and in the name of what; "who queued or ran it last". */
export interface StartBy {
  actor: Actor
  cause: Cause
}

export type InvocationOutcome =
  /** From `complete` (roles with a TurnTrack). */
  | 'changes'
  | 'no_changes'
  | 'blocked'
  /** Other roles: ended with end_turn, contract (if any) satisfied. */
  | 'ok'
  | 'incomplete'
  | 'failed'
  | 'cancelled'
  /** NOT final: a continue may follow. */
  | 'limited'

/** The current round-trip of the open invocation (memory only). */
export interface InvocationTurn {
  id: string
  kind: TurnKind
  n: number
}

export type { TurnOutcome }
