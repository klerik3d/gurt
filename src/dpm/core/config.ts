// The effective config (docs/requirements-delivery.md §3): several sessions in
// one unit, the strictest config wins. Folded over the sessions of a chain's
// sources by `coverage`; the commit step journals the result.
import { DEFAULT_DPM_CONFIG, type DpmConfig } from './model'

/** A fresh copy of the defaults (the shared constant stays untouched). */
export function defaultDpmConfig(): DpmConfig {
  return { ...DEFAULT_DPM_CONFIG, requires: { ...DEFAULT_DPM_CONFIG.requires } }
}

/**
 * `deliver` AND, `requires.*` OR, `draft` OR, `autoMerge` AND, `fixAttempts`
 * min. No config at all gives the defaults.
 */
export function effectiveConfig(configs: readonly DpmConfig[]): DpmConfig {
  const [first, ...rest] = configs
  if (!first) return defaultDpmConfig()
  return rest.reduce<DpmConfig>(
    (a, c) => ({
      deliver: a.deliver && c.deliver,
      requires: { review: a.requires.review || c.requires.review, approve: a.requires.approve || c.requires.approve },
      draft: a.draft || c.draft,
      autoMerge: a.autoMerge && c.autoMerge,
      fixAttempts: Math.min(a.fixAttempts, c.fixAttempts)
    }),
    { deliver: first.deliver, requires: { ...first.requires }, draft: first.draft, autoMerge: first.autoMerge, fixAttempts: first.fixAttempts }
  )
}
