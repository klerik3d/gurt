import { useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react'
import type { Tree } from '../../../shared/types'
import type { ProactiveAgentView, ProactiveRun } from '../../../shared/proactive'
import type { Tone } from '../status'
import { Icon, Dot } from './icons'
import { LabelTag } from './tags'
import { RenameInput, scopeNamesOf } from './Sidebar'
import { scopeNameInput } from '../../../shared/scopeName'
import { alertDialog, confirmDialog } from '../dialog'
import { errorText } from '../errorText'
import { keepFocus } from '../hooks'
import { RowContextMenu } from './RowContextMenu'
import { run } from '../async'

/** What an agent's dot says: running, on schedule, or switched off. */
export function proactiveDot(a: ProactiveAgentView): {
  tone: Tone
  pulse?: boolean
  hollow?: boolean
  label: string
} {
  if (a.activeRun) return { tone: 'green', pulse: true, label: 'running' }
  if (a.config.enabled) return { tone: 'green', label: 'on schedule' }
  return { tone: 'faint', hollow: true, label: 'off' }
}

/** A run's dot, by how it ended. */
export const OUTCOME_TONE: Record<ProactiveRun['outcome'], Tone> = {
  running: 'accent',
  skipped: 'faint',
  finished: 'green',
  incomplete: 'yellow',
  failed: 'red',
  timeout: 'red',
  cancelled: 'faint',
  interrupted: 'faint'
}

/** "every 10m" / "every 2h" / "every 1d 6h" */
export function everyLabel(minutes: number): string {
  if (minutes < 60) return `every ${minutes}m`
  if (minutes < 24 * 60) return minutes % 60 ? `every ${Math.floor(minutes / 60)}h ${minutes % 60}m` : `every ${minutes / 60}h`
  const d = Math.floor(minutes / (24 * 60))
  const h = Math.round((minutes % (24 * 60)) / 60)
  return h ? `every ${d}d ${h}h` : `every ${d}d`
}

/** A run's start: the time alone today, the date and time before. */
export function runTime(iso: string): string {
  const d = new Date(iso)
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(undefined, { timeStyle: 'short' })
    : d.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })
}

/** Left sidebar of the Proactive mode: the workspace's proactive agents, each
 *  a container of its kept runs, newest first (docs/design-proactive-agents.md
 *  §7). The agent opens its pane; a run opens its chat. */
export function ProactiveSidebar({
  tree,
  ws,
  width,
  selected,
  selectedRun,
  onSelect,
  onSelectRun,
  onNew,
  onRenamed,
  onDeleted
}: {
  tree: Tree | null
  ws: string | null
  width: number
  selected: string | null
  selectedRun: string | null
  onSelect: (name: string) => void
  onSelectRun: (id: string) => void
  onNew: () => void
  onRenamed: (newName: string) => void
  onDeleted: (name: string) => void
}) {
  const agents = tree?.workspaces.find((w) => w.name === ws)?.proactive ?? []
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const toggle = (name: string): void =>
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (!next.delete(name)) next.add(name)
      return next
    })
  const wsData = tree?.workspaces.find((w) => w.name === ws)
  // Rename works as in the scope tree: Enter / F2 on a row, or a double click.
  const [renaming, setRenaming] = useState<{ name: string; draft: string } | null>(null)
  const rename = scopeNameInput(renaming?.draft ?? '', scopeNamesOf(wsData), renaming?.name)
  const startRename = (a: ProactiveAgentView): void => {
    if (!a.activeRun) setRenaming({ name: a.name, draft: a.name })
  }
  const commitRename = async (): Promise<void> => {
    const cur = renaming
    if (!cur || !ws) return
    setRenaming(null)
    if (!rename.name || rename.name === cur.name || rename.error) return
    try {
      await window.gurt.renameTask(ws, cur.name, rename.name)
      onRenamed(rename.name)
    } catch (e) {
      await alertDialog(errorText(e))
    }
  }
  const [ctx, setCtx] = useState<{ agent: ProactiveAgentView; x: number; y: number } | null>(null)
  const openMenu = (e: ReactMouseEvent, a: ProactiveAgentView): void => {
    e.preventDefault()
    e.stopPropagation()
    onSelect(a.name)
    setCtx({ agent: a, x: e.clientX, y: e.clientY })
  }
  const duplicate = async (a: ProactiveAgentView): Promise<void> => {
    if (!ws) return
    onSelect(await window.gurt.proactiveDuplicate(ws, a.name))
  }
  const del = async (a: ProactiveAgentView): Promise<void> => {
    if (!ws) return
    const ok = await confirmDialog(
      `Delete the proactive agent "${a.name}" with its template, runs and environments? Scopes it already raised stay.`,
      { title: 'Delete proactive agent', confirmText: 'Delete', danger: true }
    )
    if (!ok) return
    await window.gurt.removeTask(ws, a.name)
    onDeleted(a.name)
  }
  return (
    <aside className="sidebar" style={{ width }}>
      <div className="sb-head">
        <div className="sb-ws">
          <span className="sb-ws-name">Proactive agents</span>
        </div>
        <span className="spacer" />
        <button className="icon-sq" title="New proactive agent" aria-label="New proactive agent" onClick={onNew}>
          <Icon name="plus" size={14} />
        </button>
      </div>
      <div className="sb-tree" role="tree" aria-label="Proactive agents">
        {agents.map((a) => {
          const dot = proactiveDot(a)
          const open = !collapsed.has(a.name)
          const records = new Map(a.state.runs.map((r) => [r.id, r]))
          // The run sessions still kept, by their history entry; the history
          // itself (skips, collected runs) is the agent pane's.
          const runs = a.sessions
            .filter((s) => !s.template)
            .map((s) => ({ session: s, record: records.get(s.id) }))
            .sort((x, y) =>
              (y.record?.startedAt ?? y.session.title).localeCompare(x.record?.startedAt ?? x.session.title)
            )
          return (
            <div key={a.name} className="sb-group">
              <div
                className={`sb-task pa-row ${a.name === selected && !selectedRun ? 'selected' : ''}`}
                role="treeitem"
                aria-expanded={open}
                aria-selected={a.name === selected && !selectedRun}
                title={dot.label}
                tabIndex={0}
                onClick={() => onSelect(a.name)}
                onDoubleClick={() => startRename(a)}
                onContextMenu={renaming?.name === a.name ? undefined : (e) => openMenu(e, a)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return
                  if (e.key === 'Enter' || e.key === 'F2') {
                    e.preventDefault()
                    startRename(a)
                  }
                }}
              >
                <span
                  className="sb-chev"
                  onClick={(e) => {
                    e.stopPropagation()
                    toggle(a.name)
                  }}
                >
                  <Icon name="chevron" size={12} className={open ? '' : 'chev-closed'} />
                </span>
                <Dot tone={dot.tone} pulse={dot.pulse} hollow={dot.hollow} />
                {renaming?.name === a.name ? (
                  <RenameInput
                    ariaLabel="Agent name"
                    value={renaming.draft}
                    error={rename.error}
                    onChange={(draft) => setRenaming({ name: a.name, draft })}
                    onCommit={run(commitRename)}
                    onCancel={() => setRenaming(null)}
                  />
                ) : (
                  <span className="sb-task-name">{a.name}</span>
                )}
                <span className="spacer" />
                <span className="sb-session-client">{a.config.cron ?? everyLabel(a.config.everyMinutes)}</span>
                {a.config.label && <LabelTag label={a.config.label} />}
              </div>
              {open &&
                runs.map(({ session: s, record: r }) => {
                  const outcome = r?.outcome ?? (a.activeRun === s.id ? 'running' : undefined)
                  return (
                    <div
                      key={s.id}
                      className={`sb-session pa-run-row ${s.id === selectedRun ? 'selected' : ''}`}
                      role="treeitem"
                      aria-selected={s.id === selectedRun}
                      title={outcome ?? s.title}
                      onClick={() => onSelectRun(s.id)}
                    >
                      <Dot
                        tone={outcome ? OUTCOME_TONE[outcome] : 'faint'}
                        pulse={outcome === 'running'}
                        hollow={!outcome}
                      />
                      <span className="sb-session-name">{r ? runTime(r.startedAt) : s.title}</span>
                      {r && r.proposed.length > 0 && (
                        <span className="sb-session-client">+{r.proposed.length}</span>
                      )}
                    </div>
                  )
                })}
              {open && !runs.length && <div className="sb-empty" style={{ '--level': 1 } as CSSProperties}>No runs yet</div>}
            </div>
          )
        })}
        {tree && !agents.length && (
          <div className="sb-empty pa-empty" style={{ '--level': 1 } as CSSProperties}>
            No proactive agents yet. One watches a source on a schedule and raises scopes with draft
            sessions for you to launch — “+” to add one.
          </div>
        )}
      </div>
      {ctx && (
        <RowContextMenu x={ctx.x} y={ctx.y} onClose={() => setCtx(null)}>
          {!ctx.agent.activeRun && (
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="menu-item"
            onMouseDown={keepFocus}
            onClick={() => {
              const a = ctx.agent
              setCtx(null)
              startRename(a)
            }}
          >
            <Icon name="edit" size={13} className="faint" />
            <span>Rename</span>
          </button>
          )}
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="menu-item"
            onMouseDown={keepFocus}
            onClick={() => {
              const a = ctx.agent
              setCtx(null)
              run(duplicate)(a)
            }}
          >
            <Icon name="copy" size={13} className="faint" />
            <span>Clone</span>
          </button>
          <div className="menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="menu-item danger"
            onMouseDown={keepFocus}
            onClick={() => {
              const a = ctx.agent
              setCtx(null)
              run(del)(a)
            }}
          >
            <Icon name="trash" size={13} className="faint" />
            <span>Delete</span>
          </button>
        </RowContextMenu>
      )}
    </aside>
  )
}
