// The app's adapters for DPM's ports (docs/requirements-delivery.md §11); kernel.ts assembles them (T12).
export { createDpmGitPort, type DpmGitDeps, type DpmRemote } from './git'
export { createDpmForgePort, DpmForgeError, forgeRepo, prFacts, plainLog, failureClass, type DpmForgeDeps } from './forge'
export { createDpmSessionsPort, type DpmSessionsPortDeps } from './sessions'
export { createDpmRpmPort } from './rpm'
export { createDpmStorePort } from './store'
export { createDpmNotifyPort, type DpmNotifyPortDeps } from './notify'
