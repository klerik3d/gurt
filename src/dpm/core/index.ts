// dpm/core — the only public entry (docs/requirements-delivery.md §10). Pure
// TS: the types and defaults, the effective config (§3), the journal fold,
// coverage (§4.2) and "what next"; the view, texts and chat lines (task 4) are
// exported from here when they land.
export * from './model'
export { effectiveConfig, defaultDpmConfig } from './config'
export { fold, pollChanged } from './fold'
export { coverage, chainConfig } from './coverage'
export { next, CI_TIMEOUT_MS } from './next'
