// The app's side of dpm/ui (docs/requirements-delivery.md §12 UI): IPC, the
// scope's sessions from the tree, the link into the Diff view and the app
// components the Delivery block uses but may not import. One host for the
// whole window: what it answers depends on the tree, not on a pane.
import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { DpmHostProvider, type DpmHost, type DpmPresetsProps, type DpmSession } from '../../../dpm/ui'
import { DEFAULT_DPM_CONFIG } from '../../../dpm/core'
import { sessionRole, writeRepos, type DiffTarget, type SessionInfo, type Tree } from '../../../shared/types'
import { InfoDot } from './icons'
import { confirmDialog } from '../dialog'
import { CatchUpBar } from './CatchUpBar'
import { PresetPanel } from './PresetPanel'

/** The tree for the presets slot: a context, so the slot stays one component
 *  (a new one per tree would remount the panel and fold it on every save). */
const TreeOf = createContext<Tree | null>(null)

/** A session's delivery settings under the workspace's delivery presets (`DpmHost.Presets`). */
function DeliveryPresets({ session, config, summary, attention, onApply, children }: DpmPresetsProps) {
  const tree = useContext(TreeOf)
  const ws = tree?.workspaces.find((w) => w.tasks.some((t) => t.sessions.some((s) => s.id === session)))
  if (!ws) return <>{children}</>
  return (
    <PresetPanel
      ws={ws.name}
      kind="delivery"
      presets={ws.presets?.delivery ?? []}
      builtin={DEFAULT_DPM_CONFIG}
      current={config}
      onApply={onApply}
      summary={summary}
      attention={attention}
    >
      {children}
    </PresetPanel>
  )
}

const asSession = (ws: string, task: string, s: SessionInfo): DpmSession => ({
  id: s.id,
  title: s.title || s.id,
  ws,
  task,
  executor: sessionRole(s) === 'executor',
  writeRepos: writeRepos(s)
})

export function DeliveryHost({
  tree,
  openDiff,
  openScope,
  children
}: {
  tree: Tree | null
  /** The scope's Diff view on this file of this target. */
  openDiff: (ws: string, task: string, repo: string, path: string, target: DiffTarget) => void
  /** The scope's pane (its Delivery section). */
  openScope: (ws: string, task: string) => void
  children: ReactNode
}) {
  const host = useMemo<DpmHost>(() => {
    const byId = new Map<string, DpmSession>()
    const byScope = new Map<string, DpmSession[]>()
    for (const w of tree?.workspaces ?? [])
      for (const t of w.tasks) {
        const list = t.sessions.map((s) => asSession(w.name, t.name, s))
        byScope.set(JSON.stringify([w.name, t.name]), list)
        for (const s of list) byId.set(s.id, s)
      }
    return {
      api: window.gurt,
      session: (id) => byId.get(id),
      scopeSessions: (ws, task) => byScope.get(JSON.stringify([ws, task])) ?? [],
      repoMethod: (ws, repo) => (tree?.workspaces.find((w) => w.name === ws)?.repos.find((r) => r.name === repo)?.local ? 'local' : 'pr'),
      openDiff,
      // Main's window-open handler sends a web link to the browser.
      openUrl: (url) => {
        if (/^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener')
      },
      openScope,
      confirm: (text, opts) => confirmDialog(text, opts),
      InfoDot,
      // Delivery switched on after the change: Run, once the settings are done.
      CatchUp: CatchUpBar,
      Presets: DeliveryPresets
    }
  }, [tree, openDiff, openScope])
  return (
    <TreeOf.Provider value={tree}>
      <DpmHostProvider host={host}>{children}</DpmHostProvider>
    </TreeOf.Provider>
  )
}
