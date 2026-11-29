// `StorePort` (docs/requirements-delivery.md §11, §12 Disk): DPM's directory
// inside the scope's own dir, so a rename, an archive or a restore of the scope
// carries it along, and the workspace dir for `dpm-queue.json`. `dpm` is a
// reserved repo name and `dpm-queue.json` a reserved scope name (store.ts
// RESERVED_NAMES): neither a clone nor a scope can take the path.
import path from 'node:path'
import type { StorePort } from '../../dpm/main'
import { taskDir, wsDir } from '../store'

export function createDpmStorePort(): StorePort {
  return {
    dir: (ws, task) => path.join(taskDir(ws, task), 'dpm'),
    wsDir: (ws) => wsDir(ws)
  }
}
