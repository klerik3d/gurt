// dpm/ui — the only public entry for the renderer (docs/requirements-delivery.md
// §12 UI). React: the Delivery config block, Approve, chat lines (task 13), and
// the host the app provides (IPC, the scope's sessions, links, app components
// dpm/ui may not import). The Delivery views follow in task 14.
export { DpmHostProvider, useDpmHost, type DpmApi, type DpmHost, type DpmSession } from './host'
export { DeliverySettings } from './Settings'
export { ApproveRow, ExecutorApprove, ScopeApprovals, type ActiveFile } from './Approve'
export { DpmChatLine } from './ChatLine'
export { approveState, configProblems, configSummary, effectiveHints, INFO as SETTINGS_INFO } from './labels'
