// dpm/ui — the only public entry for the renderer (docs/requirements-delivery.md
// §12 UI). React: the Delivery config block, Approve, chat lines (task 13), and
// the host the app provides (IPC, the scope's sessions, links, app components
// dpm/ui may not import), and (task 14) the Delivery views: the task pane's
// section and the `delivery` work mode; the session's Delivery tab with the
// plan of its deliveries; and the tone of the scope row's delivery slot.
export { DpmHostProvider, useDpmHost, type DpmApi, type DpmHost, type DpmPresetsProps, type DpmSession } from './host'
export { DeliverySettings } from './Settings'
export { ApproveRow, ExecutorApprove, ScopeApprovals, type ActiveFile } from './Approve'
export { DpmChatLine } from './ChatLine'
export { approveState, configProblems, configSummary, effectiveHints, INFO as SETTINGS_INFO } from './labels'
export { DeliveryCard, DeliveryPane, DeliveryPlan, DeliverySection, DeliverySidebar, StageTrack, selectionIn, type DeliverySelection } from './DeliveryViews'
export { DeliveryTab, DeliveryTabBadge } from './DeliveryTab'
export { busyRepoQueues, byUrgency, commandsFor, deliveryPlan, entryText, repoQueues, statusMark, unitTone, type DpmTone, type Stage, type StageId, type StageState } from './deliveryLabels'
