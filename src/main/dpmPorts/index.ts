// The app's adapters for DPM's ports (docs/requirements-delivery.md §11); kernel.ts assembles them (T12).
export { createDpmGitPort, WORK_TREE_UNSAFE, type DpmGitDeps, type DpmRemote } from './git'
