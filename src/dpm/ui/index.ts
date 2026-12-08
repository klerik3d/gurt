// dpm/ui — the only public entry for the renderer (docs/requirements-delivery.md
// §12 UI). React: the Delivery config block, Approve, chat lines (task 13), and
// the host the app provides (IPC, the scope's sessions, links, app components
// dpm/ui may not import), and (task 14) the Delivery views: the task pane's
// section, the `delivery` work mode, and the sidebar row's badge.
export { DpmHostProvider, useDpmHost, type DpmApi, type DpmHost, type DpmSession } from './host'
export { DeliverySettings } from './Settings'
export { ApproveRow, ExecutorApprove, ScopeApprovals, type ActiveFile } from './Approve'
export { DpmChatLine } from './ChatLine'
export { approveState, configProblems, configSummary, effectiveHints, INFO as SETTINGS_INFO } from './labels'
export { DeliveryBadge, DeliveryCard, DeliveryPane, DeliverySection, DeliverySidebar, useScopeBadges, selectionIn, type DeliverySelection } from './DeliveryViews'
export { busyRepoQueues, commandsFor, entryText, repoQueues, scopeBadge, statusMark, type ScopeBadge } from './deliveryLabels'
