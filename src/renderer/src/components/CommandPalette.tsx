import { taskKey } from '../../../shared/keys'
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import {
  sessionFlow,
  sessionStatus,
  type SessionActivity,
  type SessionFlow,
  type SessionStatus,
  type Tree
} from '../../../shared/types'
import { bindingLabel } from '../../../shared/hotkeys'
import { agentKind, agentName, useAgents } from '../useAgents'
import { useHotkeys } from '../useHotkeys'
import { useDialogFocus } from '../hooks'
import { logErr } from '../log'
import { sessionDot } from '../status'
import { Icon, Dot } from './icons'
import { AgentMark } from './tags'

interface SessionItem {
  kind: 'session'
  id: string
  title: string
  client: string
  clientKind?: string | undefined
  status: SessionStatus
  flow?: SessionFlow | undefined
}

interface TaskItem {
  kind: 'task'
  ws: string
  task: string
  sessions: number
}

interface ActionItem {
  kind: 'action'
  id: 'new-session' | 'new-task' | 'welcome' | 'open-logs' | 'check-updates'
  title: string
  keys: string
}

/** Icon per action row. */
const ACTION_ICON: Record<ActionItem['id'], 'plus' | 'branch' | 'folder' | 'history' | 'info'> = {
  'new-session': 'plus',
  'new-task': 'branch',
  welcome: 'info',
  'open-logs': 'folder',
  'check-updates': 'history'
}

type Item = ActionItem | SessionItem | TaskItem

/** Short wording for the result row; its colour comes from the shared mark. */
const STATUS_WORD: Record<SessionStatus, string> = {
  draft: 'draft',
  queued: 'queued',
  starting: 'starting',
  running: 'working',
  waiting: 'waits',
  idle: 'idle',
  'idle-read': 'seen'
}

export function CommandPalette({
  tree,
  activity,
  onClose,
  onNewSession,
  onNewTask,
  onWelcome,
  onSelectSession,
  onSelectTask
}: {
  tree: Tree
  activity: Record<string, SessionActivity>
  onClose: () => void
  onNewSession: () => void
  onNewTask: () => void
  /** Bring the first-run screen back on a store that has moved past it
   *  (docs/requirements-first-run.md §2.3) — a machine that lost Docker, or a
   *  second demo. */
  onWelcome: () => void
  onSelectSession: (id: string) => void
  onSelectTask: (ws: string, task: string) => void
}) {
  const [query, setQuery] = useState('')
  const [idx, setIdx] = useState(0)
  const agents = useAgents()
  const hotkeys = useHotkeys()
  const listRef = useRef<HTMLDivElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  useDialogFocus(dialogRef)
  const uid = useId()
  const listId = `${uid}-list`
  const optionId = (i: number) => `${uid}-opt-${i}`
  const groupId = (name: string) => `${uid}-group-${name}`

  const { items, groups } = useMemo(() => {
    const q = query.trim().toLowerCase()
    const match = (s: string) => !q || s.toLowerCase().includes(q)

    const actions: ActionItem[] = [
      { kind: 'action', id: 'new-session', title: 'New session…', keys: bindingLabel(hotkeys.newSession) },
      { kind: 'action', id: 'new-task', title: 'New scope…', keys: bindingLabel(hotkeys.newTask) },
      { kind: 'action', id: 'welcome', title: 'Welcome & machine setup', keys: '' },
      { kind: 'action', id: 'open-logs', title: 'Open logs folder', keys: '' },
      { kind: 'action', id: 'check-updates', title: 'Check for updates', keys: '' }
    ].filter((a) => match(a.title)) as ActionItem[]

    const sessions: SessionItem[] = []
    const tasks: TaskItem[] = []
    for (const ws of tree.workspaces)
      for (const task of ws.tasks) {
        if (match(task.name)) tasks.push({ kind: 'task', ws: ws.name, task: task.name, sessions: task.sessions.length })
        for (const s of task.sessions)
          if (match(s.title))
            sessions.push({
              kind: 'session',
              id: s.id,
              title: s.title,
              client: agentName(agents, s.agent),
              clientKind: agentKind(agents, s.agent),
              status: sessionStatus({ ...s, ...activity[s.id] }),
              flow: sessionFlow({ ...s, ...activity[s.id] })
            })
      }

    const shownSessions = sessions.slice(0, 6)
    const shownTasks = tasks.slice(0, 5)
    const all: Item[] = [...actions, ...shownSessions, ...shownTasks]
    return { items: all, groups: { actions, sessions: shownSessions, tasks: shownTasks } }
  }, [tree, activity, agents, hotkeys, query])

  useEffect(() => {
    if (idx >= items.length) setIdx(0)
  }, [items.length, idx])

  const run = (item: Item) => {
    if (item.kind === 'action') {
      if (item.id === 'new-session') onNewSession()
      else if (item.id === 'new-task') onNewTask()
      else if (item.id === 'welcome') onWelcome()
      else if (item.id === 'open-logs') {
        // Reveals ~/.gurt/logs — the log is local, so "open it" is the whole
        // support story (see docs/logging.md).
        window.gurt.openLogsFolder().catch(logErr('openLogsFolder'))
        onClose()
      } else {
        // Feedback (up to date / downloading / restart prompt / error) comes
        // back as a native dialog from main, not through this call.
        window.gurt.checkForUpdates().catch(logErr('checkForUpdates'))
        onClose()
      }
    } else if (item.kind === 'session') onSelectSession(item.id)
    else onSelectTask(item.ws, item.task)
  }

  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setIdx((i) => Math.min(i + 1, items.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setIdx((i) => Math.max(i - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const item = items[idx]
      if (item) run(item)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    }
  }

  // Keep the active row in view while arrowing through a long list.
  useEffect(() => {
    listRef.current?.querySelector('.pal-item.active')?.scrollIntoView({ block: 'nearest' })
  }, [idx])

  const itemIndex = (item: Item) => items.indexOf(item)

  const row = (item: Item) => {
    const i = itemIndex(item)
    const active = i === idx
    const common = {
      id: optionId(i),
      role: 'option',
      'aria-selected': active,
      className: `pal-item ${active ? 'active' : ''}`,
      onMouseEnter: () => setIdx(i),
      onMouseDown: (e: ReactMouseEvent) => {
        e.preventDefault()
        run(item)
      }
    }
    if (item.kind === 'action')
      return (
        <div key={item.id} {...common}>
          <Icon name={ACTION_ICON[item.id]} size={15} className={active ? '' : 'dim'} />
          <span className={`pal-title ${active ? 'strong' : ''}`}>{item.title}</span>
          <span className="pal-meta mono">{item.keys}</span>
        </div>
      )
    if (item.kind === 'session') {
      const dot = sessionDot(item.status, item.flow)
      return (
        <div key={item.id} {...common}>
          <Dot tone={dot.tone} pulse={dot.pulse} hollow={dot.hollow} />
          <span className={`pal-title ${active ? 'strong' : ''}`}>{item.title}</span>
          <span className="pal-meta mono">
            {item.client && (
              <>
                <AgentMark kind={item.clientKind} name={item.client} /> ·{' '}
              </>
            )}
            <span className={dot.tone}>{STATUS_WORD[item.status]}</span>
          </span>
        </div>
      )
    }
    return (
      <div key={taskKey(item.ws, item.task)} {...common}>
        <Icon name="branch" size={15} className="dim" />
        <span className={`pal-title ${active ? 'strong' : ''}`}>{item.task}</span>
        <span className="pal-meta mono">
          scope · {item.sessions} session{item.sessions === 1 ? '' : 's'}
        </span>
      </div>
    )
  }

  const section = (name: string, label: string, list: Item[]) =>
    list.length > 0 && (
      <div className="pal-section" role="group" aria-labelledby={groupId(name)}>
        <div className="seclabel pal-group" id={groupId(name)}>
          {label}
        </div>
        {list.map(row)}
      </div>
    )

  return (
    <div className="modal-backdrop pal-backdrop" onMouseDown={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="palette"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="pal-head">
          <Icon name="search" size={15} className="dim" />
          <input
            autoFocus
            className="pal-input"
            role="combobox"
            aria-label="Search sessions, scopes and commands"
            aria-expanded={items.length > 0}
            aria-controls={listId}
            aria-activedescendant={items.length ? optionId(idx) : undefined}
            aria-autocomplete="list"
            placeholder="Jump to a session, scope, or run a command…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setIdx(0)
            }}
            onKeyDown={onKey}
          />
          <span className="kbd-tag">esc</span>
        </div>
        <div className="pal-list" ref={listRef}>
          <div className="pal-options" id={listId} role="listbox" aria-label="Results">
            {section('actions', 'ACTIONS', groups.actions)}
            {section('sessions', 'SESSIONS', groups.sessions)}
            {section('tasks', 'SCOPES', groups.tasks)}
          </div>
          <div className="menu-empty" role="status">
            {items.length === 0 && `nothing matches “${query}”`}
          </div>
        </div>
        <div className="pal-foot mono">
          <span>↑↓ navigate</span>
          <span>↵ open</span>
          <span className="spacer" />
          <span>{bindingLabel(hotkeys.palette)}</span>
        </div>
      </div>
    </div>
  )
}
