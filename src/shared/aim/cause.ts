import type { SessionInfo } from '../types'
import type { Actor, Cause, StartBy } from './types'

// The only place that builds an `Actor` or a `Cause` (and the only place, with
// `main/sessions/invocations.ts`, that may spell a correlation format —
// scripts/invocation-door.test.mjs). Key parsing reads from the END, like
// `runOfStepKey`: an executor id is opaque and may hold a `:`.

export const USER: Actor = Object.freeze({ kind: 'user' as const })
export const UNKNOWN: Actor = Object.freeze({ kind: 'unknown' as const })

/** Attended work: the correlation is the session itself. */
export const userCause = (sessionId: string): Cause => ({ correlation: `session:${sessionId}` })

/** Called once with the key when it cannot be parsed. */
export type OnUnparsed = (key: string) => void

/** `<executor>:<run>:<step>` (`rpm/core/keys.ts`). */
export function parseRpmKey(key: string): { executor: string; run: number; step: number } | undefined {
  const m = /^(.*):(\d+):(\d+)$/.exec(key)
  return m ? { executor: m[1]!, run: Number(m[2]), step: Number(m[3]) } : undefined
}

/** `<repo>:<n>:<step>` (`dpm/main/engine.ts`). */
export function parseDpmKey(key: string): { repo: string; n: number; step: number } | undefined {
  const m = /^(.*):(\d+):(\d+)$/.exec(key)
  return m ? { repo: m[1]!, n: Number(m[2]), step: Number(m[3]) } : undefined
}

export function rpmActor(stepKey: string, onUnparsed?: OnUnparsed): Actor {
  const k = parseRpmKey(stepKey)
  if (!k) onUnparsed?.(stepKey)
  return { kind: 'process', id: 'rpm', instance: k ? `${k.executor}#${k.run}` : '?' }
}

export function rpmCause(stepKey: string, onUnparsed?: OnUnparsed): Cause {
  const k = parseRpmKey(stepKey)
  if (!k) onUnparsed?.(stepKey)
  return { correlation: k ? `rpm:${k.executor}#${k.run}` : 'rpm:?', step: stepKey }
}

export function dpmActor(ws: string, task: string, stepKey: string, onUnparsed?: OnUnparsed): Actor {
  const k = parseDpmKey(stepKey)
  if (!k) onUnparsed?.(stepKey)
  return { kind: 'process', id: 'dpm', instance: k ? `${ws}/${task}/${k.repo}#${k.n}` : '?' }
}

export function dpmCause(ws: string, task: string, stepKey: string, onUnparsed?: OnUnparsed): Cause {
  const k = parseDpmKey(stepKey)
  if (!k) onUnparsed?.(stepKey)
  return { correlation: k ? `dpm:${ws}/${task}/${k.repo}#${k.n}` : 'dpm:?', step: stepKey }
}

export const watcherActor = (ws: string, task: string): Actor => ({ kind: 'process', id: 'watchers', instance: `${ws}/${task}` })

export const watcherCause = (ws: string, task: string, step?: string): Cause => ({
  correlation: `watcher:${ws}/${task}`,
  ...(step !== undefined ? { step } : {})
})

/** `agent` is the proactive agent's scope name (the `task` of its sessions). */
export const proactiveActor = (ws: string, agent: string): Actor => ({ kind: 'process', id: 'proactive', instance: `${ws}/${agent}` })

export const proactiveCause = (ws: string, agent: string): Cause => ({ correlation: `proactive:${ws}/${agent}` })

/** A person pressed Run / Queue on a session. A draft that is a DPM fix is the fix's: its cause is DPM's step. */
export function userStartBy(info: Pick<SessionInfo, 'id' | 'workspace' | 'task' | 'dpmDraft'>, onUnparsed?: OnUnparsed): StartBy {
  return {
    actor: USER,
    cause: info.dpmDraft ? dpmCause(info.workspace, info.task, info.dpmDraft.key, onUnparsed) : userCause(info.id)
  }
}
