// What dpm/ui needs from the app (docs/requirements-delivery.md §12 UI, T13):
// the IPC methods, the scope's sessions as the app knows them, the links into
// the Diff view and the scope's pane, the confirm dialog, and the app's own
// components DPM may not import (dpm/ui does
// not import src/renderer, nor rpm/ui — scripts/lib/pm-boundaries.mjs). The
// renderer builds one `DpmHost` and provides it with `DpmHostProvider`.
import { createContext, useContext, type ComponentType, type ReactNode } from 'react'
import type { GurtApi, GurtEvents } from '../../shared/api'
import type { DiffTarget } from '../../shared/types'
import type { DpmConfig, Method } from '../core'

/** The `window.gurt.dpm*` methods, the `dpm` event, and what the Delivery block
 *  and Approve read beside them: the review switch (§3, `requires.review` with
 *  RPM off) and the undelivered diff's files. */
export type DpmApi = Pick<
  GurtApi,
  | 'dpmConfig' | 'dpmSetConfig' | 'dpmUnits' | 'dpmState' | 'dpmApprove' | 'rpmConfig' | 'getDiffFiles'
  // T14: the Delivery views.
  | 'dpmCommand' | 'dpmQueue' | 'dpmQueueMove' | 'dpmQueuePause'
> & {
  onDpm(cb: (event: GurtEvents['dpm']) => void): () => void
  onRpm(cb: (event: GurtEvents['rpm']) => void): () => void
}

/** A session as the Delivery block needs it. */
export interface DpmSession {
  id: string
  /** The session's title, else its id. */
  title: string
  ws: string
  task: string
  /** The role decides whether the session delivers at all: executors only (§3). */
  executor: boolean
  /** The repos it mounts for write: the units it contributes to. */
  writeRepos: string[]
}

/** What the app's presets slot gets (`DpmHost.Presets`): the session's settings,
 *  a way to apply a preset's values, and the settings block itself as
 *  `children`, which the slot folds under its presets. */
export interface DpmPresetsProps {
  session: string
  config: DpmConfig
  /** The folded settings in one line (`configSummary`). */
  summary: string
  /** The settings have problems to read: start unfolded. */
  attention: boolean
  /** Rejects with the reason when the settings refuse the values. */
  onApply: (values: Partial<DpmConfig>) => Promise<void>
  children: ReactNode
}

export interface DpmHost {
  api: DpmApi
  /** A session of the app, or undefined when it does not know it (gone, another window's). */
  session: (id: string) => DpmSession | undefined
  /** Every session of a scope (for the effective config, §3: other executors writing the same repos). */
  scopeSessions: (ws: string, task: string) => DpmSession[]
  /** The scope's Diff view on one file of an undelivered diff (`DiffTarget` kind `tree`). */
  openDiff: (ws: string, task: string, repo: string, path: string, target: DiffTarget) => void
  /** A PR's web page, in the browser. */
  openUrl: (url: string) => void
  /** How a repo of the workspace is delivered (§2): `local` for a repo gurt keeps, else `pr` — the plan of a repo
   *  with no delivery yet. */
  repoMethod: (ws: string, repo: string) => Method
  /** T14: the scope's own pane (its Delivery section), from the Delivery mode. */
  openScope: (ws: string, task: string) => void
  /** T14: the app's confirm dialog, for Stop and Adopt. */
  confirm: (text: string, opts: { title: string; confirmText: string; danger?: boolean }) => Promise<boolean>
  InfoDot: ComponentType<{ text: string }>
  /** A slot at the top of the Delivery tab: the app's Run bar for a delivery switched on after the session's change
   *  (`Dpm.catchUp`). It shows itself only when there is something to run; none = nothing shown. */
  CatchUp?: ComponentType<{ session: string }> | undefined
  /** Named presets over a session's delivery settings: the app's, stored per
   *  workspace. It renders its presets, then the settings it is given, folded;
   *  none = the settings as they are (folded where the tab folds them). */
  Presets?: ComponentType<DpmPresetsProps> | undefined
}

const HostContext = createContext<DpmHost | null>(null)

export function DpmHostProvider({ host, children }: { host: DpmHost; children: ReactNode }) {
  return <HostContext.Provider value={host}>{children}</HostContext.Provider>
}

/** The host, or null where the app provides none (an archived chat): links are off there. */
export function useDpmHostOptional(): DpmHost | null {
  return useContext(HostContext)
}

export function useDpmHost(): DpmHost {
  const host = useContext(HostContext)
  if (!host) throw new Error('dpm/ui: no DpmHostProvider above this component')
  return host
}
