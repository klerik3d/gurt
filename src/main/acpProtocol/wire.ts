import type { PermissionAnswer, SessionSetup } from './types'

/** Bound on ACP control-plane calls (initialize, session/new, session/load,
 *  set_config_option): they answer in seconds when the adapter is healthy, and
 *  a hung one would otherwise pin the session in `starting` forever. Never
 *  applied to `session/prompt` — a turn takes as long as it takes. */
export const ACP_REQUEST_TIMEOUT_MS = 60_000

export const CONTROL = { timeoutMs: ACP_REQUEST_TIMEOUT_MS }

/** The shared v1 and v2 wire answer to a permission request. */
export function permissionResult(answer: PermissionAnswer): unknown {
  return answer.outcome === 'selected'
    ? { outcome: { outcome: 'selected', optionId: answer.optionId } }
    : { outcome: { outcome: 'cancelled' } }
}

/** The `_meta` member of a v1 or v2 setup request, when there is one to send. */
export const metaOf = (setup: SessionSetup): { _meta?: Record<string, unknown> } =>
  setup.meta ? { _meta: setup.meta } : {}

export const errorCode = (e: unknown): number | undefined =>
  e && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'number'
    ? (e as { code: number }).code
    : undefined
