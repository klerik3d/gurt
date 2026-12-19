// dpm/core — the only public entry (docs/requirements-delivery.md §10). Pure
// TS: the types and defaults, the effective config (§3), the journal fold,
// coverage (§4.2), "what next", and (task 4) the views with their status
// lines, the texts DPM writes, and its chat lines (§5, §12).
export * from './model'
export { effectiveConfig, defaultDpmConfig } from './config'
export { fold, pollChanged } from './fold'
export { coverage, chainConfig } from './coverage'
export { next, CI_TIMEOUT_MS } from './next'
export {
  deliveryView,
  deliveryStatus,
  statusText,
  callText,
  callParts,
  coverageText,
  checksText,
  unitView,
  queueView,
  type SessionNames
} from './view'
export {
  commitMessage,
  commitMessages,
  firstChain,
  reviewFactsLine,
  prTexts,
  fixCiMessage,
  fixConflictMessage,
  draftTitle,
  draftBrief,
  fenced,
  CI_LOG_MAX_CHARS,
  CI_LOG_RUN_MAX_CHARS
} from './texts'
export { dpmChatLines, dpmChatLineSummary } from './chatLines'
