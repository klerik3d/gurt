import { taskKey } from '../../shared/keys'
import { formatResetAt } from '../../shared/planUsage'
import { usePreference, readPreference, selectionSchema, diffFileSchema, z } from './persisted'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import type { BootProgress } from '../../shared/api'
import {
  applyLog,
  sessionFlow,
  sessionStatus,
  type DiffTarget,
  type RepoChanges,
  type InterruptedSession,
  type SessionActivity,
  type SessionInfo,
  type SessionSnapshot,
  type Tree,
  sessionRole
} from '../../shared/types'
import { NOTIFICATION_RING_CAP, type NotificationRecord } from '../../shared/notifications'
import { containerDot, sessionDot } from './status'
import { Icon, Logo } from './components/icons'
import { EnvRepoMarks } from './components/tags'
import { Sidebar, NameModal, DeleteWorkspaceModal, scopeNamesOf } from './components/Sidebar'
import { SessionPane } from './components/SessionPane'
import { TerminalSidebar } from './components/TerminalSidebar'
import { TaskPane } from './components/TaskPane'
import { DiffPane } from './components/DiffPane'
import { DeliveryHost } from './components/DeliveryHost'
import { DeliveryPane, DeliverySidebar, type DeliverySelection } from '../../dpm/ui'
import { FilesPane } from './components/FilesPane'
import { FilesSidebar } from './components/FilesSidebar'
import { ProactiveSidebar } from './components/ProactiveSidebar'
import { ProactivePane } from './components/ProactivePane'
import { WatcherSidebar } from './components/WatcherSidebar'
import { WatcherPane } from './components/WatcherPane'
import { useFiles } from './useFiles'
import { DiffOpener, FileOpener, type OpenScopeDiff, type OpenScopeFile } from './fileLinks'
import { requestReviewJump } from './reviewJump'
import { useScopeList } from './useScopeList'
import type { DiffFileSelection } from './components/DiffSidebar'
import { SettingsPage, SETTINGS_SECTIONS, type SettingsSection } from './components/SettingsPage'
import { Dashboard } from './components/Dashboard'
import { ArchivePane } from './components/ArchivePane'
import { CommandPalette } from './components/CommandPalette'
import { Welcome } from './components/Welcome'
import { SessionRecoveryModal } from './components/SessionRecoveryModal'
import {
  PREPARE_LOG_KEY,
  WELCOME_MODE_DEFAULT,
  welcomeShows,
  type WelcomeMode
} from '../../shared/doctor'
import { NotificationsPanel } from './components/NotificationsPanel'
import { NotificationPopups } from './components/NotificationPopups'
import { hasOpenDialog, useOutsideClose } from './hooks'
import { isReviewed, lastTurns, markSeen, useSeen, useUsage } from './reviewed'
import { scopeStatus, type ScopeStatus } from './scopeStatus'
import { useRpmOverview } from './useRpmOverview'
import { useDpmOverview } from './useDpmOverview'
import { useAgents } from './useAgents'
import { DialogHost, alertDialog, confirmDialog } from './dialog'
import { errorText } from './errorText'
import { ToastHost } from './components/ToastHost'
import { ArchiveProgress } from './components/ArchiveProgress'
import { logErr } from './log'
import { run } from './async'
import { bindingLabel, bindingMatchesEvent, bindingRestLabel } from '../../shared/hotkeys'
import { useHotkeys } from './useHotkeys'

export type Selection =
  | { type: 'session'; id: string }
  | { type: 'task'; ws: string; task: string }
  | null

export const VIEWS = ['work', 'dashboard', 'archive', 'settings'] as const
export type View = (typeof VIEWS)[number]

// 'watchers' is shown as Orchestrators in the UI (the id is persisted in preferences).
export const WORK_MODES = ['sessions', 'diff', 'files', 'proactive', 'watchers', 'delivery'] as const
type WorkMode = (typeof WORK_MODES)[number]

// Draggable sidebar width, persisted across launches.
const SIDEBAR_MIN = 200
const SIDEBAR_MAX = 600
const SIDEBAR_DEFAULT = 284
const SIDEBAR_WIDTH_KEY = 'gurt.sidebarWidth'
// Distance from the window edge to the sidebar's left border: .workbench's
// 4px padding + the 44px activity bar + its 4px margin-right (styles.css).
const SIDEBAR_LEFT_OFFSET = 52

const clampSidebar = (w: number) => Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, w))

// How long ⌘/Ctrl must be held alone before the activity bar's shortcut
// badges appear — long enough that typing a chord (⌘K, ⌘N, …) never shows them.
const MOD_HOLD_DELAY_MS = 350

/** At most three popups on screen. An error is closed only by the user, so a
 *  newer popup pushes out the oldest *transient* one first — an error goes
 *  only to make room for another error. */
function capPopups(list: NotificationRecord[]): NotificationRecord[] {
  const out = [...list]
  while (out.length > 3) {
    const i = out.findIndex((n) => n.type !== 'error')
    out.splice(i < 0 ? 0 : i, 1)
  }
  return out
}

/** Global FIFO positions (1-based) of every queued session, keyed by id. */
function queuePositions(tree: Tree | null): Record<string, number> {
  const queued: SessionInfo[] = []
  for (const ws of tree?.workspaces ?? [])
    for (const task of ws.tasks)
      for (const s of task.sessions) if (s.state === 'queued' || s.pending?.length) queued.push(s)
  queued.sort((a, b) => (a.queuedAt ?? a.pending?.[0]?.queuedAt ?? '').localeCompare(b.queuedAt ?? b.pending?.[0]?.queuedAt ?? ''))
  const map: Record<string, number> = {}
  queued.forEach((s, i) => (map[s.id] = i + 1))
  return map
}

export function App() {
  const [tree, setTree] = useState<Tree | null>(null)
  const scopeList = useScopeList()
  const seenMarks = useSeen()
  const { turns: usage, loaded: readStateReady } = useUsage()
  const rpmBriefs = useRpmOverview()
  // Who delivers changes with the tree's executors too (a delete, a copy), not only on `dpm` events.
  const executorsKey = (tree?.workspaces ?? [])
    .flatMap((w) => w.tasks.flatMap((t) => t.sessions.filter((s) => sessionRole(s) === 'executor').map((s) => `${w.name}/${t.name}/${s.id}`)))
    .sort()
    .join('\n')
  const deliveries = useDpmOverview(executorsKey)
  const [selection, setSelection] = usePreference<Selection>('selection', null, selectionSchema)
  const [view, setView] = usePreference<View>('view', 'work', z.enum(VIEWS))
  const [leftSidebarVisible, setLeftSidebarVisible] = usePreference('leftSidebar', true, z.boolean())
  const [terminalVisible, setTerminalVisible] = usePreference('terminalVisible', false, z.boolean())
  const [workMode, setWorkMode] = usePreference<WorkMode>('workMode', 'sessions', z.enum(WORK_MODES))
  /** The proactive agent open in the Proactive mode, by name within the
   *  current workspace. */
  const [proactiveAgent, setProactiveAgent] = usePreference<string | null>('proactiveAgent', null, z.string().nullable())
  /** The run of that agent whose chat is open in the Proactive mode — null
   *  while the agent's own pane is. Kept apart from `selection`: a run's scope
   *  is the agent, which the scopes sidebar does not list. */
  const [proactiveRun, setProactiveRun] = usePreference<string | null>('proactiveRun', null, z.string().nullable())
  const [newProactive, setNewProactive] = useState(false)
  /** The watcher open in the Watchers mode, by name within the workspace. */
  const [watcherName, setWatcherName] = usePreference<string | null>('watcherName', null, z.string().nullable())
  /** The delivery open in the Delivery mode (docs/requirements-delivery.md §12 UI), within the workspace. */
  const [deliverySel, setDeliverySel] = usePreference<DeliverySelection | null>(
    'deliverySelection',
    null,
    // With its workspace: a scope of the same name in another workspace is another delivery (review F2). A
    // value stored without one fails the schema and reads as no selection.
    z.object({ ws: z.string(), task: z.string(), repo: z.string() }).nullable()
  )
  const [newWatcher, setNewWatcher] = useState(false)
  const [diffFile, setDiffFile] = usePreference<DiffFileSelection | null>('diffFile', null, diffFileSchema)
  const [settingsSection, setSettingsSection] = usePreference<SettingsSection>('settingsSection', 'environments', z.enum(SETTINGS_SECTIONS))
  const [snapshots, setSnapshots] = useState<Record<string, SessionSnapshot>>({})
  const [logs, setLogs] = useState<Record<string, string[]>>({})
  /** Per-task git changes snapshot, keyed `ws/task` — read by git mode and the sidebar badge. */
  const [changes, setChanges] = useState<Record<string, RepoChanges[]>>({})
  /** Epoch ms of the turn each busy session is in — the dashboard's "N in this
   *  turn" readout. Only turns that started while this window was open are here;
   *  main does not persist turn starts, and inventing one would misreport. */
  const [turnStarts, setTurnStarts] = useState<Record<string, number>>({})
  const [paletteOpen, setPaletteOpen] = useState(false)
  /** ⌘K → "Welcome & machine setup": forces the welcome screen into the main
   *  pane whatever the store holds, for a machine that lost Docker or a second
   *  demo on one that already has sessions
   *  (docs/requirements-first-run.md §2.3). Cleared by any selection. */
  const [forceWelcome, setForceWelcome] = useState(false)
  /** Skipped for this run: the × / Esc / backdrop / "Skip for now" of the
   *  welcome popup. Deliberately renderer state and not persisted — the
   *  lasting answer is §2.1.1's `never` mode, which the popup's checkbox
   *  writes, and latching a dismissal here as well would give the same
   *  question two homes that can disagree. ⌘K re-opens it either way. */
  const [welcomeSkipped, setWelcomeSkipped] = useState(false)
  /** Whether the welcome screen shows itself, and when (§2.1). Read once at
   *  mount: `GURT_WELCOME` and `welcome.json` are both start-of-run settings,
   *  and a mode that changed under a rendered screen would be a surprise, not
   *  a feature. The Settings picker re-reads it where it is edited. */
  const [welcomeMode, setWelcomeMode] = useState<WelcomeMode>(WELCOME_MODE_DEFAULT)
  useEffect(() => {
    window.gurt.getWelcomeMode().then(setWelcomeMode).catch(logErr('getWelcomeMode'))
  }, [])
  const agents = useAgents()
  const hotkeys = useHotkeys()
  const [sidebarCollapsed, setSidebarCollapsed] = useState<Set<string>>(() => new Set(readPreference('sidebarCollapsed', [], z.array(z.string()))))
  const sidebarSeeded = useRef(new Set(readPreference('sidebarSeeded', [], z.array(z.string()))))
  /** Accordion mode — see the effect that applies it, next to `diffTask`. */
  const [scopeFocus, setScopeFocus] = usePreference('scopeFocus', true, z.boolean())
  useEffect(() => {
    try {
      localStorage.setItem('gurt.ui.sidebarCollapsed', JSON.stringify([...sidebarCollapsed]))
      localStorage.setItem('gurt.ui.sidebarSeeded', JSON.stringify([...sidebarSeeded.current]))
    } catch { /* Storage is optional. */ }
  }, [sidebarCollapsed])
  /** Bumped when a left activity item is activated; focuses its tree when visible. */
  const [focusTasksSignal, setFocusTasksSignal] = useState(0)
  /** ⌘/Ctrl held alone, past `MOD_HOLD_DELAY_MS` — drives the activity bar's
   *  "hold to see the shortcut" badges (below). Delayed so a quick chord
   *  (⌘K, ⌘N, …) never flashes them; see `MOD_HOLD_DELAY_MS`. */
  const [modHeld, setModHeld] = useState(false)
  /** Boot restore progress — the footer bar while main is still restoring
   *  sessions / reconciling containers. Null until first heard from; hidden
   *  once `done`. */
  const [boot, setBoot] = useState<BootProgress | null>(null)
  useEffect(() => {
    const off = window.gurt.onBootProgress((p) =>
      setBoot((prev) => (prev && prev.percent > p.percent ? prev : p))
    )
    // Pull the current value too — this window may have opened after some (or
    // all) of the pushes fired. Monotonic guard: a pushed update that beat this
    // reply is newer and must not be rolled back.
    window.gurt
      .getBootProgress()
      .then((p) => setBoot((prev) => (prev && prev.percent > p.percent ? prev : p)))
      .catch(logErr('getBootProgress'))
    return off
  }, [])
  const [popups, setPopups] = useState<NotificationRecord[]>([])
  const closePopup = useCallback((id: string) => {
    setPopups((prev) => prev.filter((n) => n.id !== id))
  }, [])
  const [notifications, setNotifications] = useState<NotificationRecord[]>([])
  /** Invalidates in-flight notification resyncs: a push (created/read) that
   *  lands while a `getNotifications` reply is in flight makes that reply
   *  stale — letting it land would revert the pushed record. */
  const notifSyncSeq = useRef(0)
  const syncNotifications = useCallback(() => {
    const seq = ++notifSyncSeq.current
    window.gurt
      .getNotifications()
      .then((list) => {
        if (seq === notifSyncSeq.current) setNotifications(list)
      })
      .catch(logErr('getNotifications'))
  }, [])
  const [notifOpen, setNotifOpen] = useState(false)
  const notifRef = useRef<HTMLDivElement>(null)
  useOutsideClose(notifOpen, notifRef, () => setNotifOpen(false))
  const [newTask, setNewTask] = useState<string | null>(null)
  const [newWorkspace, setNewWorkspace] = useState(false)
  const [deletingWorkspace, setDeletingWorkspace] = useState<string | null>(null)
  const [curWs, setCurWs] = usePreference<string | null>('workspace', null, z.string().nullable())
  /** Titlebar workspace-switcher dropdown — the single place to change `curWs`
   *  now, visible from every view (see the sidebar's now-static readout). */
  const [wsMenuOpen, setWsMenuOpen] = useState(false)
  const wsMenuRef = useRef<HTMLDivElement>(null)
  const wsMenuButtonRef = useRef<HTMLButtonElement>(null)
  const wsMenuButtonId = useId()
  /** Version of a downloaded-and-ready app update — shows the titlebar's
   *  "update" button (see main/update.ts). Null in dev and while up to date. */
  const [updateVersion, setUpdateVersion] = useState<string | null>(null)
  const [updateDeferred, setUpdateDeferred] = useState(false)
  const [updateMenu, setUpdateMenu] = useState(false)
  const updateRef = useRef<HTMLDivElement>(null)
  useOutsideClose(updateMenu, updateRef, () => setUpdateMenu(false))
  const [interrupted, setInterrupted] = useState<InterruptedSession[]>([])
  const [recoveryOpen, setRecoveryOpen] = useState(false)
  useEffect(() => {
    let disposed = false
    void window.gurt.getInterruptedSessions().then((items) => {
      if (disposed) return
      setInterrupted(items)
      setRecoveryOpen(items.length > 0)
    }).catch(logErr('getInterruptedSessions'))
    return () => { disposed = true }
  }, [])
  useEffect(() => {
    const off = window.gurt.onUpdateReady((u) => { setUpdateVersion(u.version); setUpdateDeferred(!!u.deferred) })
    // Pull the current value too — this window may have opened after the push.
    window.gurt
      .getUpdateStatus()
      .then((u) => {
        if (u) { setUpdateVersion(u.version); setUpdateDeferred(u.deferred) }
      })
      .catch(logErr('getUpdateStatus'))
    return off
  }, [])
  /** ⌘`/⌘⇧` hold-to-switch: while the modifier stays down, cycling only moves
   *  this highlight (`order[index]`) and opens the same dropdown read-only —
   *  `curWs` itself only changes once the modifier is released (see
   *  `commitWsSwitch`), the same two-step gesture as macOS's own ⌘Tab. */
  const [wsSwitcher, setWsSwitcher] = useState<{ order: string[]; index: number } | null>(null)
  const wsSwitcherRef = useRef(wsSwitcher)
  wsSwitcherRef.current = wsSwitcher
  useOutsideClose(wsMenuOpen, wsMenuRef, (event) => {
    if (event.type === 'keydown' && !wsSwitcherRef.current) wsMenuButtonRef.current?.focus()
    setWsMenuOpen(false)
  })

  useEffect(() => {
    if (!wsMenuOpen || wsSwitcherRef.current) return
    const items = wsMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
    if (items) ([...items].find((item) => item.classList.contains('active')) ?? items[0])?.focus()
  }, [wsMenuOpen])
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY))
    return saved ? clampSidebar(saved) : SIDEBAR_DEFAULT
  })
  const selectionRef = useRef(selection)
  selectionRef.current = selection
  const treeRef = useRef(tree)
  treeRef.current = tree
  /** Workspace names, most-recently-activated first — drives ⌘`/⌘⇧` cycling
   *  (see `cycleWorkspace`) instead of the tree's filesystem-readdir order. */
  const mruRef = useRef<string[]>([])
  /** Tasks whose changes were already requested at least once (app-start lazy load). */
  const changesRequested = useRef<Set<string>>(new Set())

  const refreshTree = useCallback(() => {
    window.gurt.getTree().then(setTree).catch(logErr('getTree'))
  }, [])

  const changesSeq = useRef(new Map<string, number>())

  /** `fetch` reaches the network — only the panel's own triggers pass it. */
  const loadChanges = useCallback((ws: string, task: string, fetch = false) => {
    const key = taskKey(ws, task)
    changesRequested.current.add(key)
    const seq = (changesSeq.current.get(key) ?? 0) + 1
    changesSeq.current.set(key, seq)
    return window.gurt
      .getTaskChanges(ws, task, { fetch })
      .then((c) => {
        if (changesSeq.current.get(key) === seq)
          setChanges((prev) => ({ ...prev, [key]: c }))
      })
  }, [])

  const refreshChanges = useCallback((ws: string, task: string, fetch = false) => {
    void loadChanges(ws, task, fetch).catch(logErr('getTaskChanges'))
  }, [loadChanges])

  useEffect(() => {
    refreshTree()
    const offTree = window.gurt.onTreeChanged(refreshTree)
    // session-changed carries no entries — keep the timeline we already hold;
    // session:snapshot (on select) delivers the full fold.
    const offSession = window.gurt.onSessionChanged((snap) => {
      setTree((prev) => prev && ({
        ...prev,
        workspaces: prev.workspaces.map((w) => ({
          ...w, tasks: w.tasks.map((t) => ({
            ...t, sessions: t.sessions.map((s) => s.id === snap.info.id ? snap.info : s)
          }))
        }))
      }))
      setSnapshots((prev) => ({
        ...prev,
        [snap.info.id]: { ...snap, entries: snap.entries ?? prev[snap.info.id]?.entries }
      }))
    })
    // Timeline deltas. Records for a session whose snapshot (with entries) isn't
    // here yet are dropped — the snapshot fetch that follows selection supersedes them.
    const offSessionLog = window.gurt.onSessionLog(({ sessionId, records }) => {
      setSnapshots((prev) => {
        const cur = prev[sessionId]
        if (!cur?.entries) return prev
        return { ...prev, [sessionId]: { ...cur, entries: applyLog(cur.entries, records) } }
      })
    })
    // End of an agent turn — recompute the task's git state, but never fetch.
    const offTurn = window.gurt.onSessionTurn(({ sessionId, ref, phase }) => {
      setTurnStarts((prev) => {
        if (phase === 'started') return { ...prev, [sessionId]: Date.now() }
        if (!(sessionId in prev)) return prev
        const { [sessionId]: _gone, ...rest } = prev
        return rest
      })
      if (phase === 'ended') refreshChanges(ref.workspace, ref.task)
    })
    // DPM commits, merges and resets the clone on the host (docs/requirements-delivery.md
    // §5): recompute the scope's git state after its journal moves, once per burst.
    const dpmRefresh = new Map<string, ReturnType<typeof setTimeout>>()
    const offDpm = window.gurt.onDpm(({ ws: dws, task }) => {
      const key = taskKey(dws, task)
      clearTimeout(dpmRefresh.get(key))
      dpmRefresh.set(key, setTimeout(() => {
        dpmRefresh.delete(key)
        refreshChanges(dws, task)
      }, 500))
    })
    const offLog = window.gurt.onProvisionLog(({ key, line }) => {
      setLogs((prev) => ({ ...prev, [key]: [...(prev[key] ?? []).slice(-500), line] }))
    })
    const offNotif = window.gurt.onNotification((record) => {
      // A push supersedes any resync still in flight — its reply predates this
      // record and would clobber it.
      notifSyncSeq.current++
      if (!record.read) {
        setPopups((prev) => capPopups([...prev.filter((n) => n.id !== record.id), record]))
      }
      // Same cap as main's ring (§6: in-memory, oldest dropped) — otherwise
      // this array outlives it and the two permanently disagree.
      setNotifications((prev) => [...prev, record].slice(-NOTIFICATION_RING_CAP))
    })
    // Main marking a session's notifications read server-side (its `awaiting`
    // cleared, or opened some other way) doesn't go through this window's own
    // markRead/markAllRead calls — mirror it so the badge doesn't go stale.
    const offNotifRead = window.gurt.onNotificationRead(({ sessionId }) => {
      notifSyncSeq.current++
      setPopups((prev) => prev.filter((n) => n.sessionId !== sessionId))
      setNotifications((prev) =>
        prev.map((n) => (n.sessionId === sessionId && !n.read ? { ...n, read: true } : n))
      )
    })
    // A new event can change an orchestrator's pending count, which rides the
    // tree (`WatcherView.events`) but not `tree-changed`: re-read it, once per
    // burst (a producer run may emit 20 in a row).
    let eventTimer: ReturnType<typeof setTimeout> | undefined
    const offAgentEvent = window.gurt.onAgentEvent(() => {
      clearTimeout(eventTimer)
      eventTimer = setTimeout(refreshTree, 300)
    })
    return () => {
      offTree()
      offAgentEvent()
      clearTimeout(eventTimer)
      offSession()
      offSessionLog()
      offTurn()
      offDpm()
      for (const t of dpmRefresh.values()) clearTimeout(t)
      offLog()
      offNotif()
      offNotifRead()
    }
  }, [refreshTree, refreshChanges])

  useEffect(() => {
    syncNotifications()
  }, [syncNotifications])

  // Resync with main's ring whenever the popover opens — main's ring is
  // capped independently (§6) and read-state can also change without a push
  // reaching this window (e.g. another window's panel), so an open is a
  // convenient, cheap point to reconcile both without polling continuously.
  useEffect(() => {
    if (notifOpen) syncNotifications()
  }, [notifOpen, syncNotifications])

  // Lazy app-start load: fetch changes once for every task the tree shows,
  // so sidebar badges appear without opening each task pane.
  useEffect(() => {
    for (const ws of tree?.workspaces ?? [])
      for (const task of ws.tasks)
        if (!changesRequested.current.has(taskKey(ws.name, task.name)))
          refreshChanges(ws.name, task.name)
  }, [tree, refreshChanges])

  // Keep the current workspace valid as the tree changes.
  const workspaces = tree?.workspaces ?? []
  const ws = workspaces.find((w) => w.name === curWs) ?? workspaces[0]

  /** First run is "the store has never produced a session"
   *  (docs/requirements-first-run.md §2.1) — derived from the tree the
   *  renderer already holds, never a persisted flag: a flag would be a fourth
   *  thing that can be wrong on a machine gurt has never seen. It stops
   *  matching the moment any session exists in any state, a draft included, so
   *  clicking the sidebar's "+" is itself the way out of it. */
  const firstRun =
    !!tree &&
    tree.workspaces.every((w) => w.proactive.length === 0 && w.watchers.length === 0 && w.tasks.every((t) => t.sessions.length === 0))
  // `welcomeShows` is shared with main's own tests, so the rule cannot be
  // stated twice and drift: `always` every launch, `auto` while the store has
  // never produced a session, `never` only through the command palette.
  const showWelcome =
    forceWelcome || (!selection && !welcomeSkipped && welcomeShows(welcomeMode, firstRun))
  /** Seeds the welcome screen's kind picker from an instance that already
   *  exists: an agent registry with no sessions is still a first run (§2.1),
   *  and asking which kind they meant would be asking twice. */
  const firstAgentKind = Object.values(agents)[0]?.kind
  useEffect(() => {
    if (tree && !tree.workspaces.some((w) => w.name === curWs))
      setCurWs(tree.workspaces[0]?.name ?? null)
  }, [tree, curWs, setCurWs])

  // Track activation order for cycleWorkspace: every time curWs changes (via
  // any path — hotkey, titlebar dropdown, selectSession/selectTask jumping to
  // a workspace, new-workspace creation) it becomes the new MRU head. Deleted
  // workspaces are dropped whenever the tree changes so the list can't grow
  // unbounded across create/delete churn.
  useEffect(() => {
    if (curWs) mruRef.current = [curWs, ...mruRef.current.filter((n) => n !== curWs)]
  }, [curWs])
  useEffect(() => {
    if (!tree) return
    const names = new Set(tree.workspaces.map((w) => w.name))
    mruRef.current = mruRef.current.filter((n) => names.has(n))
  }, [tree])

  // The tree is the source of truth for what still exists. A task or session
  // that was deleted can no longer be selected — otherwise ⌘N/⌘⇧N and the
  // header actions keep silently targeting it, e.g. a new-session modal
  // pre-filled with a deleted task's name.
  //
  // Only what the tree has already shown is pruned: creating a task or session
  // selects it right after the IPC returns, one tree refresh *before* it shows
  // up in `tree` — pruning on absence alone would wipe every fresh selection.
  const treeKnown = useRef<Set<string>>(new Set(selection ? [selection.type === 'session' ? `session:${selection.id}` : `task:${taskKey(selection.ws, selection.task)}`] : []))
  useEffect(() => {
    if (!tree) return
    const alive = new Set<string>()
    for (const w of tree.workspaces)
      for (const t of w.tasks) {
        alive.add(`task:${taskKey(w.name, t.name)}`)
        for (const s of t.sessions) alive.add(`session:${s.id}`)
      }
    const key = selection
      ? selection.type === 'session'
        ? `session:${selection.id}`
        : `task:${taskKey(selection.ws, selection.task)}`
      : null
    if (key && treeKnown.current.has(key) && !alive.has(key)) setSelection(null)
    treeKnown.current = alive
  }, [tree, selection, setSelection])

  // Drag the divider between sidebar and main; the new width is clientX
  // minus the sidebar's left offset (see SIDEBAR_LEFT_OFFSET).
  const startSidebarResize = useCallback((e: ReactMouseEvent) => {
    e.preventDefault()
    const onMove = (ev: MouseEvent) =>
      setSidebarWidth(clampSidebar(ev.clientX - SIDEBAR_LEFT_OFFSET))
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    // A mouseup this window never sees (released over devtools, a native menu,
    // another window) would leave the drag armed forever — losing focus is the
    // reliable signal that the drag is over.
    window.addEventListener('blur', onUp)
  }, [])

  useEffect(() => {
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidth))
  }, [sidebarWidth])

  const selectSession = useCallback((id: string) => {
    setPopups((prev) => prev.filter((n) => n.sessionId !== id))
    setView('work')
    setForceWelcome(false)
    // Keep curWs in step with whatever workspace actually owns this session —
    // otherwise a cross-workspace jump (e.g. via the palette) leaves curWs
    // pointing at the old workspace, and the next ⌘N/⌘⇧N silently targets it.
    const owner = treeRef.current?.workspaces.find(
      (w) =>
        w.tasks.some((t) => t.sessions.some((s) => s.id === id)) ||
        w.proactive.some((a) => a.sessions.some((s) => s.id === id)) ||
        w.watchers.some((x) => x.sessionId === id)
    )
    if (owner) setCurWs(owner.name)
    // A watcher (from its sidebar or a notification) opens inside the Watchers
    // mode: the Sessions sidebar does not list it.
    const watcher = owner?.watchers.find((x) => x.sessionId === id)
    const agent = owner?.proactive.find((a) => a.sessions.some((s) => s.id === id))
    if (watcher) {
      setWorkMode('watchers')
      setWatcherName(watcher.name)
    } else if (agent) {
      // A proactive agent's run (from its sidebar, its Runs list or a
      // notification) opens inside the Proactive mode, under its agent; the
      // template is the agent's own pane.
      setWorkMode('proactive')
      setProactiveAgent(agent.name)
      setProactiveRun(agent.config.templateId === id ? null : id)
    } else {
      setWorkMode('sessions')
      setSelection({ type: 'session', id })
    }
    // Opening a session is what "reviewed" means on the dashboard — the same
    // act that clears its notifications (§4.2) clears it from the review list.
    markSeen(id)
    // The IPC call marks this session's pending notifications read server-side
    // (§4.2 — opening a session another way, not just a panel click); mirror
    // that locally so the bell badge updates without waiting on a push event.
    setNotifications((prev) =>
      prev.map((n) => (n.sessionId === id && !n.read ? { ...n, read: true } : n))
    )
  }, [setView, setWorkMode, setSelection, setCurWs, setProactiveAgent, setProactiveRun, setWatcherName])

  // Reload the open session (the selected one, or the run open in the
  // Proactive mode) on restore as well as explicit navigation.
  const openWatcherSession = watcherName ? ws?.watchers.find((x) => x.name === watcherName)?.sessionId ?? null : null
  const openSessionId =
    view !== 'work'
      ? null
      : workMode === 'sessions'
        ? selection?.type === 'session' ? selection.id : null
        : workMode === 'proactive' ? proactiveRun : workMode === 'watchers' ? openWatcherSession : null
  useEffect(() => {
    if (!openSessionId) return
    let cancelled = false
    window.gurt.sessionSnapshot(openSessionId).then((snap) => {
      if (!cancelled && snap) setSnapshots((prev) => ({ ...prev, [openSessionId]: snap }))
    }).catch(logErr('sessionSnapshot'))
    return () => { cancelled = true }
  }, [openSessionId])

  const selectTask = useCallback((tws: string, task: string) => {
    setView('work')
    setForceWelcome(false)
    setSelection({ type: 'task', ws: tws, task })
    setCurWs(tws)
  }, [setView, setSelection, setCurWs])

  const setScopeCollapsed = useCallback((workspace: string, task: string, on: boolean) => {
    // In accordion mode a scope only opens as the active one: opening another
    // makes it active, and the accordion then folds the rest.
    if (!on && scopeFocus) {
      const active = selection?.type === 'task'
        ? selection
        : selection?.type === 'session'
          ? (() => {
              for (const w of treeRef.current?.workspaces ?? []) {
                const owner = w.tasks.find((t) => t.sessions.some((s) => s.id === selection.id))
                if (owner) return { ws: w.name, task: owner.name }
              }
              return null
            })()
          : null
      if (active?.ws !== workspace || active.task !== task) selectTask(workspace, task)
    }
    sidebarSeeded.current.add(workspace)
    setSidebarCollapsed((previous) => {
      const next = new Set(previous)
      if (on) next.add(taskKey(workspace, task))
      else next.delete(taskKey(workspace, task))
      return next
    })
    // A collapsed scope must not leave its selected session hidden in Agents.
    if (on && selection?.type === 'session' && treeRef.current?.workspaces
      .find((w) => w.name === workspace)?.tasks.find((t) => t.name === task)?.sessions.some((s) => s.id === selection.id))
      selectTask(workspace, task)
  }, [selection, selectTask, scopeFocus])

  const markNotificationRead = useCallback((id: string) => {
    setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, read: true } : n)))
    window.gurt.markNotificationRead(id).catch(logErr('markNotificationRead'))
  }, [])

  const markAllNotificationsRead = useCallback(() => {
    setNotifications((prev) => prev.map((n) => (n.read ? n : { ...n, read: true })))
    window.gurt.markAllRead().catch(logErr('markAllRead'))
  }, [])

  const dismissNotification = useCallback((id: string) => {
    setNotifications((prev) => prev.filter((n) => n.id !== id))
    window.gurt.dismissNotification(id).catch(logErr('dismissNotification'))
  }, [])

  // A new session is a bare draft from the moment it exists — nothing to pick
  // up front, no modal round-trip. Its env/repo/agent/harness get filled in on
  // the draft's own Config tab; only its task is decided here, since a session
  // cannot exist outside one (the IPC boundary requires it, ipc.ts).
  const createDraft = useCallback(
    (wsName: string, task: string) => {
      window.gurt
        .createSession(
          { workspace: wsName, task, env: '' },
          [],
          '',
          '',
          'draft',
          [],
          true,
          {},
          'executor',
          // Nothing picked yet, not "none picked": the config tab seeds the
          // workspace's `defaultSkills` into a draft that has never chosen
          // (docs/requirements-skills.md §4.2).
          [],
          // Internal by default: the mode that actually enforces the allow list
          // is the one a session gets without asking for it. A draft that needs
          // its own route out (SSH git, a process that ignores HTTP_PROXY)
          // turns it off on the Config tab's Network toggle.
          { internal: true }
        )
        .then((s) => selectSession(s.id))
        .catch((e: unknown) => alertDialog(errorText(e)))
    },
    [selectSession]
  )

  const openNewSession = useCallback(
    (ctx?: { ws: string; task: string }) => {
      if (ctx) {
        createDraft(ctx.ws, ctx.task)
        return
      }
      if (!ws) return
      // No explicit context (⌘N, palette) — prefill the task the user is looking at.
      const sel = selectionRef.current
      let task = ''
      if (sel?.type === 'task' && sel.ws === ws.name) task = sel.task
      else if (sel?.type === 'session')
        task = ws.tasks.find((t) => t.sessions.some((s) => s.id === sel.id))?.name ?? ''
      // The selection can lag the tree (a task deleted while selected). Never
      // target a task that no longer exists — the session would be created
      // inside a task that isn't there.
      if (task && !ws.tasks.some((t) => t.name === task)) task = ''
      // Still nothing — fall back to the workspace's first task.
      if (!task) task = ws.tasks[0]?.name ?? ''
      // No tasks at all: a session cannot exist outside one, so send the user
      // through the ordinary "new task" flow first instead of failing silently.
      if (!task) {
        setNewTask(ws.name)
        return
      }
      createDraft(ws.name, task)
    },
    [ws, createDraft]
  )

  // Shared with the ⌘`/⌘⇧` IPC path below — macOS reclaims that combination
  // as a hidden menu accelerator (main/menu.ts) since the OS reserves it
  // system-wide for window cycling and never delivers it as a DOM keydown, so
  // this needs to be callable from outside the keydown handler too.
  //
  // Each call only moves the highlight — a held modifier means repeated
  // presses (each its own call: real key-repeat off macOS, one accelerator
  // fire per press on macOS) just walk it further. The first call in a
  // fresh gesture opens the switcher from `ws`'s position; later calls
  // advance whatever it's already showing. `commitWsSwitch` (below) is what
  // actually changes `curWs`, once the modifier lifts.
  const cycleWorkspace = useCallback(
    (dir: 1 | -1) => {
      const wsList = treeRef.current?.workspaces ?? []
      if (wsList.length < 2) return
      const cur = wsSwitcherRef.current
      if (cur) {
        setWsSwitcher({ order: cur.order, index: (cur.index + dir + cur.order.length) % cur.order.length })
        return
      }
      // Cycle by activation recency (mruRef), not tree/readdir order — a
      // workspace never yet activated this session falls back to its tree
      // position, appended after everything with a known MRU rank.
      const order = [
        ...mruRef.current.filter((n) => wsList.some((w) => w.name === n)),
        ...wsList.map((w) => w.name).filter((n) => !mruRef.current.includes(n))
      ]
      const idx = order.indexOf(ws?.name ?? '')
      setWsSwitcher({ order, index: (idx + dir + order.length) % order.length })
    },
    [ws]
  )

  // Applies the switcher's current highlight to `curWs` and closes it — the
  // ⌘/Ctrl-up half of the gesture `cycleWorkspace` starts. Also fired on
  // window blur so a focus change mid-hold (a native dialog, another app)
  // can't strand the switcher open with a keyup that'll never arrive.
  const commitWsSwitch = useCallback(() => {
    const cur = wsSwitcherRef.current
    setWsSwitcher(null)
    if (!cur) return
    const target = cur.order[cur.index]
    if (!target || target === ws?.name) return
    // Same rule as the titlebar dropdown: leaving a workspace clears whatever
    // session/task was open so the sidebar/breadcrumb don't show stale content.
    setSelection(null)
    setCurWs(target)
  }, [ws, setSelection, setCurWs])

  useEffect(() => {
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Meta' || e.key === 'Control') commitWsSwitch()
    }
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', commitWsSwitch)
    return () => {
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', commitWsSwitch)
    }
  }, [commitWsSwitch])

  // Activity-bar shortcut badges: ⌘/Ctrl held alone for MOD_HOLD_DELAY_MS
  // shows each icon's ⌘1/⌘2/⌘0. `timer` only ever arms once per hold — a held
  // modifier key can itself repeat keydown events, and a chord (⌘K) fires a
  // second keydown for the letter, not another one for the modifier.
  useEffect(() => {
    let timer: number | null = null
    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
    }
    const release = () => {
      clearTimer()
      setModHeld(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.key !== 'Meta' && e.key !== 'Control') || timer !== null) return
      timer = window.setTimeout(() => {
        timer = null
        setModHeld(true)
      }, MOD_HOLD_DELAY_MS)
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Meta' || e.key === 'Control') release()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', release)
    return () => {
      clearTimer()
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', release)
    }
  }, [])

  // macOS never lets ⌘`/⌘⇧` reach here as a keydown (see `cycleWorkspace`
  // above) — main forwards it over IPC instead once its hidden accelerator
  // fires. Harmless no-op on other platforms, which just never emit it.
  useEffect(
    () => window.gurt.onHotkeyCycleWorkspace((dir) => { if (!hasOpenDialog()) cycleWorkspace(dir) }),
    [cycleWorkspace]
  )

  const toggleWorkSidebar = useCallback((mode: WorkMode) => {
    setLeftSidebarVisible((visible) => view === 'work' && workMode === mode ? !visible : true)
    setView('work')
    setWorkMode(mode)
    setForceWelcome(false)
    setFocusTasksSignal((n) => n + 1)
  }, [view, workMode, setLeftSidebarVisible, setView, setWorkMode])

  // Global hotkeys: palette · new session · new task · cycle workspaces ·
  // navigation and sidebar toggles (remappable in Settings → Hotkeys).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return
      // A pane-local handler already took this keystroke (FilesPane save,
      // the editor's Mod-s, …): it wins over a global binding on the same
      // combination. Those handlers run before the window listener.
      if (e.defaultPrevented) return
      // What is behind an open modal is inert: no palette, navigation or new
      // session from under it.
      if (hasOpenDialog()) return
      if (bindingMatchesEvent(hotkeys.workspaceNext, e)) {
        e.preventDefault()
        cycleWorkspace(1)
      } else if (bindingMatchesEvent(hotkeys.workspacePrev, e)) {
        e.preventDefault()
        cycleWorkspace(-1)
      } else if (bindingMatchesEvent(hotkeys.palette, e)) {
        e.preventDefault()
        setPaletteOpen((o) => !o)
      } else if (bindingMatchesEvent(hotkeys.newTask, e)) {
        e.preventDefault()
        if (ws) setNewTask(ws.name)
      } else if (bindingMatchesEvent(hotkeys.newSession, e)) {
        e.preventDefault()
        openNewSession()
      } else if (bindingMatchesEvent(hotkeys.gotoDashboard, e)) {
        e.preventDefault()
        setView('dashboard')
      } else if (bindingMatchesEvent(hotkeys.gotoTasks, e)) {
        e.preventDefault()
        if (!e.repeat) toggleWorkSidebar('sessions')
      } else if (bindingMatchesEvent(hotkeys.gotoDiff, e)) {
        e.preventDefault()
        if (!e.repeat) toggleWorkSidebar('diff')
      } else if (bindingMatchesEvent(hotkeys.gotoFiles, e)) {
        e.preventDefault()
        if (!e.repeat) toggleWorkSidebar('files')
      } else if (bindingMatchesEvent(hotkeys.gotoProactive, e)) {
        e.preventDefault()
        if (!e.repeat) toggleWorkSidebar('proactive')
      } else if (bindingMatchesEvent(hotkeys.gotoWatchers, e)) {
        e.preventDefault()
        if (!e.repeat) toggleWorkSidebar('watchers')
      } else if (bindingMatchesEvent(hotkeys.gotoArchive, e)) {
        e.preventDefault()
        setView('archive')
      } else if (bindingMatchesEvent(hotkeys.toggleTerminal, e)) {
        e.preventDefault()
        if (!e.repeat && view === 'work') setTerminalVisible((visible) => !visible)
      } else if (bindingMatchesEvent(hotkeys.gotoSettings, e)) {
        e.preventDefault()
        setView('settings')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ws, openNewSession, hotkeys, cycleWorkspace, toggleWorkSidebar, view, setView, setTerminalVisible])

  const positions = queuePositions(tree)
  // The dropdown reads from whichever is driving it: the switcher's MRU
  // order while a ⌘/Ctrl hold is in progress (so it shows the same reel
  // `cycleWorkspace` is walking, in that order), the plain tree otherwise.
  const wsMenuList = wsSwitcher
    ? wsSwitcher.order
        .map((n) => tree?.workspaces.find((w) => w.name === n))
        .filter((w): w is NonNullable<typeof w> => !!w)
    : (tree?.workspaces ?? [])
  const wsMenuActiveName = wsSwitcher ? wsSwitcher.order[wsSwitcher.index] : ws?.name
  const onWsMenuKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (wsSwitcher) {
      if (e.key === 'Enter' || e.key === ' ') e.preventDefault()
      return
    }
    const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button.menu-item')]
    const target = e.target as HTMLElement
    const name = target.matches('.sb-act') ? target.previousElementSibling : target
    const at = items.findIndex((item) => item === name)
    const move = (index: number) => items[(index + items.length) % items.length]?.focus()
    if (e.key === 'ArrowDown') move(at + 1)
    else if (e.key === 'ArrowUp') move(at < 0 ? -1 : at - 1)
    else if (e.key === 'Home') move(0)
    else if (e.key === 'End') move(-1)
    else {
      // The forward tab from a workspace name reaches its delete action.
      if (e.key === 'Tab' && (e.shiftKey || !target.matches('.tb-ws-name'))) {
        wsMenuButtonRef.current?.focus()
        setWsMenuOpen(false)
      }
      return
    }
    e.preventDefault()
  }
  const keepWsMenuFocus = (e: ReactMouseEvent) => e.preventDefault()
  const unreadCount = notifications.reduce((n, r) => n + (r.read ? 0 : 1), 0)
  const unreadBadge = unreadCount > 9 ? '9+' : String(unreadCount)

  // The tree only refetches on `tree-changed`, which doesn't fire on busy /
  // permission transitions. Overlay the freshest runtime flags from snapshots
  // (pushed on every session change) so the sidebar's run/wait/idle marks stay live.
  const activity: Record<string, SessionActivity> = {}
  for (const [id, snap] of Object.entries(snapshots))
    activity[id] = { busy: snap.info.busy, awaitingInput: snap.info.awaitingInput, flow: snap.info.flow }
  // Read state rides the same overlay, so every status mark in the app splits
  // `idle` into seen/unseen from one source. Keyed off the tree rather than the
  // snapshots: a session with no live snapshot still has a mark worth reading.
  const turns = lastTurns(usage)
  for (const w of workspaces)
    for (const t of w.tasks)
      for (const s of t.sessions)
        activity[s.id] = {
          ...activity[s.id],
          seen: isReviewed(s.id, seenMarks, turns.get(s.id)?.ts)
        }

  // Each scope row's status strip, the same in every scope panel. The
  // sessions slot reads what the Dashboard reads: the live overlay above, the
  // ledger's last turn, and a failed start (kept on the snapshot only). The
  // review slot reads each executor's entry in the RPM overview, the delivery
  // slot the scope's entry in the DPM overview.
  const scopeStatuses: Record<string, ScopeStatus> = {}
  const now = Date.now()
  for (const w of workspaces)
    for (const t of w.tasks) {
      const key = taskKey(w.name, t.name)
      scopeStatuses[key] = scopeStatus(
        t.sessions.map((s) => ({
          info: { ...s, ...activity[s.id] },
          startError: snapshots[s.id]?.startError,
          lastTurn: turns.get(s.id),
          formatTime: (iso: string) => formatResetAt(iso, now),
          rpm: rpmBriefs.get(s.id)
        })),
        changes[key] ?? [],
        deliveries.get(key)
      )
    }

  const activeSnap = selection?.type === 'session' ? snapshots[selection.id] : undefined
  const activeInfo = activeSnap?.info
  // The container is the session's own — no lookup through the task any more.
  const activeContainer = activeInfo?.container

  // Footer counters across every session, live overlay included.
  let runningCount = 0
  let needYouCount = 0
  for (const w of workspaces)
    for (const t of w.tasks)
      for (const s of t.sessions) {
        const st = sessionStatus({ ...s, ...activity[s.id] })
        // gurt's own check on a session counts as work going on.
        if (st === 'running' || st === 'starting' || sessionFlow({ ...s, ...activity[s.id] }) === 'check' || sessionFlow({ ...s, ...activity[s.id] }) === 'review') runningCount++
        else if (st === 'waiting') needYouCount++
      }

  const activeFlow = activeInfo ? sessionFlow({ ...activeInfo, ...activity[activeInfo.id] }) : undefined
  const activeStatus = activeInfo
    ? sessionStatus({ ...activeInfo, ...activity[activeInfo.id] })
    : null

  // Opening a session marks it read (`selectSession`), but a turn can also end
  // while the user sits on it — which is the plainest "seen" there is. Read off
  // the busy edge rather than off `idle`, so that marking a session unread by
  // hand survives: the status alone would flip back the moment it went unread.
  const openId = view === 'work' && workMode === 'sessions' ? (activeInfo?.id ?? null) : null
  const openBusy = !!(openId && activity[openId]?.busy)
  const wasOpen = useRef<{ id: string | null; busy: boolean }>({ id: null, busy: false })
  useEffect(() => {
    const was = wasOpen.current
    wasOpen.current = { id: openId, busy: openBusy }
    if (openId && was.id === openId && was.busy && !openBusy) markSeen(openId)
  }, [openId, openBusy])

  // A mode changes what a task shows, without replacing its session selection.
  const diffTask = selection?.type === 'task'
    ? { ws: selection.ws, task: selection.task }
    : selection?.type === 'session'
      ? (() => {
          for (const w of workspaces) {
            const owner = w.tasks.find((t) => t.sessions.some((s) => s.id === selection.id))
            if (owner) return { ws: w.name, task: owner.name }
          }
          return null
        })()
      : null
  const activeDiffFile = diffTask && diffFile?.ws === diffTask.ws && diffFile.task === diffTask.task
    ? diffFile : null
  const fileScope = diffTask && diffTask.ws === ws?.name && ws.tasks.some((t) => t.name === diffTask.task) ? diffTask : null
  /** Accordion mode, on by default: whenever the active scope changes — or a
   *  scope comes or goes — every other scope of the workspace folds and the
   *  active one opens. Folding by hand still works until the next change.
   *  With no active scope every scope folds, except the one that was active
   *  last, which keeps its fold.
   *  A launch folds the others too, but leaves the active scope as it was
   *  restored — folded by hand last time, it stays folded. Opening another
   *  scope by hand makes it the active one (`setScopeCollapsed`), and "Expand
   *  all" is off, so the mode never shows more than one scope open. */
  const focusWs = ws?.name ?? null
  const focusTask = diffTask?.ws === focusWs ? diffTask?.task ?? null : null
  const focusScopes = ws?.tasks.map((t) => t.name).join('\n') ?? ''
  const focusLaunch = useRef(true)
  /** The last active scope: a selection that goes away (its session deleted,
   *  say) leaves this one as it was rather than folding the scope just used. */
  const focusKept = useRef<{ ws: string; task: string } | null>(null)
  useEffect(() => {
    if (!focusWs) return
    const launch = focusLaunch.current
    focusLaunch.current = false
    if (focusTask) focusKept.current = { ws: focusWs, task: focusTask }
    if (!scopeFocus) return
    sidebarSeeded.current.add(focusWs)
    const keys = focusScopes ? focusScopes.split('\n') : []
    const kept = focusTask ?? (focusKept.current?.ws === focusWs ? focusKept.current.task : null)
    setSidebarCollapsed((previous) => {
      const next = new Set(previous)
      for (const name of keys) {
        if (name !== kept) next.add(taskKey(focusWs, name))
        else if (!launch && focusTask) next.delete(taskKey(focusWs, name))
      }
      return next.size === previous.size && [...next].every((key) => previous.has(key)) ? previous : next
    })
  }, [scopeFocus, focusWs, focusTask, focusScopes])
  const toggleScopeFocus = useCallback(() => setScopeFocus((on) => !on), [setScopeFocus])
  const files = useFiles(fileScope, refreshChanges)
  // A path in an agent's message, clicked: the file view of that scope, on the
  // file. The session stays selected when it is the scope's own — that keeps
  // the way back to the chat one click.
  const openFile = files.open
  // A notification, clicked: its session; an RPM one leads to the executor's
  // Review tab with its filter (t3v2 §11, t2v3 D). A DPM one opens its
  // scope's pane, whose Delivery section shows the delivery
  // (docs/requirements-delivery.md §12 UI, T14), and marks it read.
  const openNotificationTarget = useCallback((n: NotificationRecord) => {
    if (n.open?.tab === 'delivery') {
      setWorkMode('sessions')
      selectTask(n.open.ws, n.open.task)
      markNotificationRead(n.id)
      return
    }
    if (n.open?.tab === 'review') requestReviewJump(n.open.sessionId, { ...(n.open.finding && { finding: n.open.finding }), ...(n.open.filter && { filter: n.open.filter }) })
    selectSession(n.open?.sessionId ?? n.sessionId)
  }, [selectSession, selectTask, setWorkMode, markNotificationRead])
  // The Delivery mode's "open the scope": its pane, with the Delivery section.
  const openDeliveryScope = useCallback((dws: string, task: string) => {
    setWorkMode('sessions')
    selectTask(dws, task)
  }, [selectTask, setWorkMode])
  const openScopeFile = useCallback<OpenScopeFile>((fws, task, path, jump) => {
    if (fws !== diffTask?.ws || task !== diffTask.task) selectTask(fws, task)
    setView('work')
    setWorkMode('files')
    setLeftSidebarVisible(true)
    setForceWelcome(false)
    openFile({ ws: fws, task, path }, jump)
  }, [diffTask?.ws, diffTask?.task, selectTask, setView, setWorkMode, setLeftSidebarVisible, openFile])
  // The review loop's "approve the changes" note, clicked: the Diff view of
  // that scope, where the uncommitted changes are read and approved.
  // RPM's "marked N files" (t2v3 D): the same, with the list filtered to those files.
  const [diffOnly, setDiffOnly] = useState<{ ws: string; task: string; files: string[] } | null>(null)
  const openScopeDiff = useCallback<OpenScopeDiff>((dws, task, only) => {
    if (dws !== diffTask?.ws || task !== diffTask.task) selectTask(dws, task)
    setView('work')
    setWorkMode('diff')
    setLeftSidebarVisible(true)
    setForceWelcome(false)
    setDiffOnly(only ? { ws: dws, task, files: only } : null)
    const first = only?.[0]
    const cut = first ? first.indexOf('/') : -1
    // TODO(rpm): a repo name with '/' in it splits wrong here; a marked file committed since is not in the list.
    if (first && cut > 0) setDiffFile({ ws: dws, task, repo: first.slice(0, cut), path: first.slice(cut + 1) })
  }, [diffTask?.ws, diffTask?.task, selectTask, setView, setWorkMode, setLeftSidebarVisible, setDiffFile])
  // DPM's Approve (docs/requirements-delivery.md §12): one file of a delivery's
  // undelivered diff, in that scope's Diff view.
  const openDeliveryDiff = useCallback((dws: string, task: string, repo: string, path: string, target: DiffTarget) => {
    if (dws !== diffTask?.ws || task !== diffTask.task) selectTask(dws, task)
    setView('work')
    setWorkMode('diff')
    setLeftSidebarVisible(true)
    setForceWelcome(false)
    setDiffOnly(null)
    setDiffFile({ ws: dws, task, repo, path, target })
  }, [diffTask?.ws, diffTask?.task, selectTask, setView, setWorkMode, setLeftSidebarVisible, setDiffFile])
  useEffect(() => {
    if (workMode !== 'diff') setDiffOnly(null)
  }, [workMode])
  const sidebarChanges = useMemo(() => {
    const key = diffOnly && taskKey(diffOnly.ws, diffOnly.task)
    const list = key ? changes[key] : undefined
    if (!diffOnly || !key || !list) return changes
    const keep = new Set(diffOnly.files)
    const only = list
      .map((r) => ({ ...r, files: r.files.filter((f) => keep.has(`${r.repo}/${f.path}`)) }))
      .filter((r) => r.files.length)
    return { ...changes, [key]: only }
  }, [changes, diffOnly])
  const diffWorkspace = ws?.name
  useEffect(() => {
    if (view !== 'work' || workMode !== 'diff' || !diffWorkspace) return
    const workspace = treeRef.current?.workspaces.find((w) => w.name === diffWorkspace)
    for (const task of workspace?.tasks ?? []) refreshChanges(diffWorkspace, task.name, true)
  }, [view, workMode, diffWorkspace, refreshChanges])

  // The workspace name itself is now the interactive `.tb-ws` button — this is
  // only the rest of the breadcrumb, shown as plain text after it. Dropping
  // `activeInfo.workspace` / `selection.ws` here is safe: selectSession/
  // selectTask already keep curWs in step with whatever's open (see the note
  // in selectSession about cross-workspace jumps), so the button's label is
  // always in sync.
  const openAgent = proactiveAgent ? ws?.proactive.find((a) => a.name === proactiveAgent) : undefined
  const openProactive = openAgent ? openAgent.name : null
  const openWatcher = watcherName ? ws?.watchers.find((x) => x.name === watcherName) : undefined
  // A run still kept (not collected, not deleted); otherwise the agent's pane.
  const openRun =
    proactiveRun && openAgent?.sessions.some((s) => s.id === proactiveRun && !s.template)
      ? openAgent.sessions.find((s) => s.id === proactiveRun)
      : undefined
  const crumbRest =
    view === 'settings'
      ? 'settings'
      : view === 'dashboard'
        ? 'dashboard'
        : view === 'archive'
          ? 'archive'
        : workMode === 'diff'
          ? `${diffTask?.task ? `${diffTask.task} · ` : ''}diff`
          : workMode === 'files'
            ? `${fileScope?.task ? `${fileScope.task} · ` : ''}files`
          : workMode === 'watchers'
            ? `${openWatcher ? `${openWatcher.name} · ` : ''}orchestrators`
          : workMode === 'delivery'
            ? `${deliverySel && deliverySel.ws === ws?.name ? `${deliverySel.task} · ${deliverySel.repo} · ` : ''}delivery`
          : workMode === 'proactive'
            ? `${openProactive ? `${openProactive} · ` : ''}${openRun ? `${openRun.title} · ` : ''}proactive`
          : activeInfo
            ? `${activeInfo.task} · ${activeInfo.title}`
            : selection?.type === 'task'
              ? selection.task
              : null

  const crumbDot = view === 'work' && workMode === 'sessions' && activeStatus ? sessionDot(activeStatus, activeFlow) : null

  return (
    <FileOpener.Provider value={openScopeFile}>
    <DiffOpener.Provider value={openScopeDiff}>
    <DeliveryHost tree={tree} openDiff={openDeliveryDiff} openScope={openDeliveryScope}>
    <div className="app">
      <div className="titlebar">
        <div className="tb-center">
          <div className="tb-crumb">
            <div className="tb-ws" ref={wsMenuRef}>
              <button
                type="button"
                id={wsMenuButtonId}
                ref={wsMenuButtonRef}
                className="tb-ws-btn"
                aria-haspopup="menu"
                aria-expanded={wsMenuOpen || !!wsSwitcher}
                onClick={() => {
                  if (!wsSwitcher) setWsMenuOpen((o) => !o)
                }}
              >
                {ws?.name ?? 'gurt'}
                <Icon name="chevron" size={12} className="faint" />
              </button>
              {(wsMenuOpen || wsSwitcher) && (
                <div
                  className="menu tb-ws-menu"
                  role="menu"
                  aria-labelledby={wsMenuButtonId}
                  onKeyDown={onWsMenuKey}
                  onClickCapture={(e) => {
                    if (wsSwitcher && e.detail === 0) e.stopPropagation()
                  }}
                >
                  {wsMenuList.map((w) => (
                    <div className="tb-ws-row" role="presentation" key={w.name}>
                      <button
                        type="button"
                        role="menuitem"
                        tabIndex={-1}
                        className={`menu-item tb-ws-name ${w.name === wsMenuActiveName ? 'active' : ''}`}
                        onMouseDown={keepWsMenuFocus}
                        onClick={() => {
                          if (!wsSwitcher) wsMenuButtonRef.current?.focus()
                          setWsMenuOpen(false)
                          setWsSwitcher(null)
                          // A selected session/task belongs to the workspace being left.
                          if (w.name !== ws?.name) setSelection(null)
                          setCurWs(w.name)
                        }}
                      >
                        {w.name}
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        tabIndex={wsSwitcher ? -1 : 0}
                        className="icon-sq sb-act"
                        title="Delete workspace"
                        onMouseDown={keepWsMenuFocus}
                        onClick={() => {
                          if (!wsSwitcher) wsMenuButtonRef.current?.focus()
                          setWsMenuOpen(false)
                          setWsSwitcher(null)
                          setDeletingWorkspace(w.name)
                        }}
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    </div>
                  ))}
                  <div className="menu-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className="menu-item"
                    onMouseDown={keepWsMenuFocus}
                    onClick={() => {
                      if (!wsSwitcher) wsMenuButtonRef.current?.focus()
                      setWsMenuOpen(false)
                      setWsSwitcher(null)
                      setNewWorkspace(true)
                    }}
                  >
                    + new workspace
                  </button>
                </div>
              )}
            </div>
            {crumbRest && (
              <>
                <span className="tb-crumb-sep">/</span>
                {crumbDot && (
                  <span
                    className={`dot dot-md dot-${crumbDot.tone}${crumbDot.hollow ? ' dot-hollow' : ''}${crumbDot.pulse ? ' dot-pulse' : ''}`}
                    title={crumbDot.label}
                  />
                )}
                <span className="tb-crumb-rest">{crumbRest}</span>
              </>
            )}
          </div>
        </div>
        <div className="tb-icons">
          {interrupted.length > 0 && <button className="tb-update-btn" onClick={() => setRecoveryOpen(true)}>resume ({interrupted.length})</button>}
          {updateVersion && <div className="notif-wrap" ref={updateRef}>
            <button className="tb-update-btn" title={`Update to ${updateVersion}`} onClick={() => setUpdateMenu((v) => !v)}>
              {updateDeferred ? 'update pending' : 'update'}
            </button>
            {updateMenu && <div className="menu tb-update-menu">
              <button className="menu-item" onClick={() => {
                setUpdateMenu(false)
                void confirmDialog('Restart now? Running sessions will be interrupted and can be resumed after restart.', { title: `Update to ${updateVersion}`, confirmText: 'Update now' })
                  .then(async (ok) => { if (ok) await window.gurt.installUpdate() }).catch(logErr('installUpdate'))
              }}>Update now…</button>
              <button className="menu-item" onClick={() => {
                setUpdateMenu(false)
                void window.gurt.deferUpdate(!updateDeferred).catch(logErr('deferUpdate'))
              }}>{updateDeferred ? 'Cancel scheduled update' : 'Update when sessions finish'}</button>
              <button className="menu-item" onClick={() => setUpdateMenu(false)}>Later</button>
            </div>}
          </div>}
          <button
            className="icon-sq tb-btn"
            title={`Search · ${bindingLabel(hotkeys.palette)}`}
            onClick={() => setPaletteOpen(true)}
          >
            <Icon name="search" size={16} />
          </button>
          <div className="notif-wrap" ref={notifRef}>
            <button
              className={`icon-sq tb-btn ${notifOpen ? 'active' : ''}`}
              title="Notifications"
              onClick={() => setNotifOpen((o) => !o)}
            >
              <Icon name="bell" size={16} />
              {unreadCount > 0 && <span className="notif-badge">{unreadBadge}</span>}
            </button>
            {notifOpen && (
              <NotificationsPanel
                notifications={notifications}
                tree={tree}
                onClose={() => setNotifOpen(false)}
                onOpen={openNotificationTarget}
                onMarkRead={markNotificationRead}
                onMarkAllRead={markAllNotificationsRead}
                onDismiss={dismissNotification}
              />
            )}
          </div>
        </div>
      </div>

      <div className="workbench">
        <div className="activitybar">
          <button
            className={`ab-item ${view === 'dashboard' ? 'active' : ''}`}
            title={`Dashboard · ${bindingLabel(hotkeys.gotoDashboard)}`}
            onClick={() => setView('dashboard')}
          >
            <Icon name="grid" size={17} />
            {modHeld && <span className="ab-badge">{bindingRestLabel(hotkeys.gotoDashboard)}</span>}
          </button>
          <button
            className={`ab-item ${view === 'work' && workMode === 'watchers' ? 'active' : ''}`}
            title={`Orchestrators · ${bindingLabel(hotkeys.gotoWatchers)}`}
            aria-label="Orchestrators"
            aria-pressed={view === 'work' && workMode === 'watchers'}
            onClick={() => toggleWorkSidebar('watchers')}
          >
            <Icon name="hub" size={18} />
            {modHeld && <span className="ab-badge">{bindingRestLabel(hotkeys.gotoWatchers)}</span>}
          </button>
          <button
            className={`ab-item ${view === 'work' && workMode === 'sessions' ? 'active' : ''}`}
            title={`Agents · ${bindingLabel(hotkeys.gotoTasks)}`}
            aria-pressed={view === 'work' && workMode === 'sessions'}
            onClick={() => toggleWorkSidebar('sessions')}
          >
            <Icon name="bot" size={17} />
            {modHeld && <span className="ab-badge">{bindingRestLabel(hotkeys.gotoTasks)}</span>}
          </button>
          <button
            className={`ab-item ${view === 'work' && workMode === 'diff' ? 'active' : ''}`}
            title={`Diff · ${bindingLabel(hotkeys.gotoDiff)}`}
            aria-label="Diff"
            aria-pressed={view === 'work' && workMode === 'diff'}
            onClick={() => toggleWorkSidebar('diff')}
          >
            <Icon name="branch" size={18} />
            {modHeld && <span className="ab-badge">{bindingRestLabel(hotkeys.gotoDiff)}</span>}
          </button>
          <button
            className={`ab-item ${view === 'work' && workMode === 'files' ? 'active' : ''}`}
            title={`Files · ${bindingLabel(hotkeys.gotoFiles)}`}
            aria-label="Files"
            aria-pressed={view === 'work' && workMode === 'files'}
            onClick={() => toggleWorkSidebar('files')}
          >
            <Icon name="folder" size={18} />
            {modHeld && <span className="ab-badge">{bindingRestLabel(hotkeys.gotoFiles)}</span>}
          </button>
          <button
            className={`ab-item ${view === 'work' && workMode === 'proactive' ? 'active' : ''}`}
            title={`Proactive agents · ${bindingLabel(hotkeys.gotoProactive)}`}
            aria-label="Proactive agents"
            aria-pressed={view === 'work' && workMode === 'proactive'}
            onClick={() => toggleWorkSidebar('proactive')}
          >
            <Icon name="history" size={18} />
            {modHeld && <span className="ab-badge">{bindingRestLabel(hotkeys.gotoProactive)}</span>}
          </button>
          <button
            className={`ab-item ${view === 'work' && workMode === 'delivery' ? 'active' : ''}`}
            title="Delivery: merge queues and open deliveries"
            aria-label="Delivery"
            aria-pressed={view === 'work' && workMode === 'delivery'}
            onClick={() => toggleWorkSidebar('delivery')}
          >
            <Icon name="pull-request" size={18} />
          </button>
          <button className={`ab-item ${view === 'archive' ? 'active' : ''}`} title={`Archive · ${bindingLabel(hotkeys.gotoArchive)}`}
            aria-label="Archive" aria-pressed={view === 'archive'} onClick={() => setView('archive')}>
            <Icon name="archive" size={18} />
            {modHeld && <span className="ab-badge">{bindingRestLabel(hotkeys.gotoArchive)}</span>}
          </button>
          <span className="spacer" />
          <button
            className={`ab-item ${view === 'settings' ? 'active' : ''}`}
            title={`Settings · ${bindingLabel(hotkeys.gotoSettings)}`}
            onClick={() => setView('settings')}
          >
            <Icon name="gear" size={17} />
            {modHeld && <span className="ab-badge">{bindingRestLabel(hotkeys.gotoSettings)}</span>}
          </button>
        </div>

        {view === 'work' && (
          <>
            <div className="left-sidebar" hidden={!leftSidebarVisible}>
              <div className="scope-sidebar-content" hidden={workMode === 'files' || workMode === 'proactive' || workMode === 'watchers' || workMode === 'delivery'}>
              <Sidebar
                collapsed={sidebarCollapsed}
                setCollapsed={setSidebarCollapsed}
                setCollapse={setScopeCollapsed}
                seeded={sidebarSeeded}
                width={sidebarWidth}
                tree={tree}
                scopeList={scopeList}
                ws={ws?.name ?? null}
                selection={workMode === 'diff' && diffTask ? { type: 'task', ...diffTask } : selection}
                mode={workMode === 'diff' ? 'diff' : 'sessions'}
                diffFile={activeDiffFile}
                onSelectDiffFile={(file) => {
                  if (file.ws !== diffTask?.ws || file.task !== diffTask?.task) selectTask(file.ws, file.task)
                  setDiffFile(file)
                }}
                onRefreshChanges={(w, t) => loadChanges(w, t, true)}
                changes={workMode === 'diff' ? sidebarChanges : changes}
                scopeStatuses={scopeStatuses}
                diffFilter={workMode === 'diff' && diffOnly ? { files: diffOnly.files.length, onClear: () => setDiffOnly(null) } : null}
                scopeFocus={scopeFocus}
                onToggleScopeFocus={toggleScopeFocus}
                activity={activity}
                focusSignal={focusTasksSignal}
                readStateReady={readStateReady}
                onNewSession={(w, t) => createDraft(w, t)}
                onSelectTask={selectTask}
                onSelectSession={selectSession}
              />
              </div>
              {workMode === 'files' && <FilesSidebar controller={files}
                tree={tree}
                collapsed={sidebarCollapsed}
                setCollapse={setScopeCollapsed}
                scopeStatuses={scopeStatuses}
                scopeList={scopeList}
                ws={ws?.name ?? null}
                width={sidebarWidth}
                focusSignal={focusTasksSignal}
                selection={files.activeTab?.file ?? null}
                activeTask={fileScope?.task ?? null}
                scopeFocus={scopeFocus}
                onToggleScopeFocus={toggleScopeFocus}
                onSelectTask={(w, task) => {
                  if (w !== diffTask?.ws || task !== diffTask.task) selectTask(w, task)
                }}
                onOpen={(file) => {
                  if (file.ws !== diffTask?.ws || file.task !== diffTask.task) selectTask(file.ws, file.task)
                  files.open(file)
                }}
                onNewTask={() => { if (ws) setNewTask(ws.name) }}
              />}
              {workMode === 'delivery' && (
                <DeliverySidebar ws={ws?.name ?? null} width={sidebarWidth} selected={deliverySel} onSelect={setDeliverySel} />
              )}
              {workMode === 'watchers' && (
                <WatcherSidebar
                  tree={tree}
                  ws={ws?.name ?? null}
                  width={sidebarWidth}
                  selected={watcherName}
                  onSelect={setWatcherName}
                  onNew={() => setNewWatcher(true)}
                  onRenamed={setWatcherName}
                  onDeleted={(n) => watcherName === n && setWatcherName(null)}
                />
              )}
              {workMode === 'proactive' && (
                <ProactiveSidebar
                  tree={tree}
                  ws={ws?.name ?? null}
                  width={sidebarWidth}
                  selected={openProactive}
                  selectedRun={openRun?.id ?? null}
                  onSelect={(name) => {
                    setProactiveAgent(name)
                    setProactiveRun(null)
                  }}
                  onSelectRun={selectSession}
                  onNew={() => setNewProactive(true)}
                  onRenamed={setProactiveAgent}
                  onDeleted={(n) => {
                    if (proactiveAgent === n) setProactiveAgent(null)
                  }}
                />
              )}
              <div className="sidebar-resizer" onMouseDown={startSidebarResize} />
            </div>
            <main className="main">
              <FilesPane controller={files} scope={fileScope} visible={workMode === 'files'} />
              {workMode === 'sessions' && selection?.type === 'session' && (
                <SessionPane
                  tree={tree}
                  snapshot={snapshots[selection.id]}
                  sessionId={selection.id}
                  queuePosition={positions[selection.id]}
                  log={logs[selection.id] ?? []}
                  onSelect={selectSession}
                  onDeleted={() => setSelection(null)}
                />
              )}
              {workMode === 'sessions' && selection?.type === 'task' && (
                <TaskPane
                  tree={tree}
                  ws={selection.ws}
                  task={selection.task}
                  logs={logs}
                  positions={positions}
                  onSelectSession={selectSession}
                />
              )}
              {workMode === 'diff' && (
                <DiffPane
                  file={activeDiffFile}
                  ws={diffTask?.ws}
                  task={diffTask?.task}
                  changes={diffTask ? changes[taskKey(diffTask.ws, diffTask.task)] : undefined}
                />
              )}
              {workMode === 'proactive' && openAgent && openRun && (
                <SessionPane
                  tree={tree}
                  snapshot={snapshots[openRun.id]}
                  sessionId={openRun.id}
                  log={logs[openRun.id] ?? []}
                  composerNote={
                    openAgent.activeRun === openRun.id
                      ? undefined
                      : {
                          text: 'this run has ended — its gurt tools are closed',
                          hint:
                            'You can still talk to it (to tune the instructions, say), but it can no longer ' +
                            'raise or attach scopes, or move the cursor. Only a run in progress can.'
                        }
                  }
                  onSelect={selectSession}
                  onDeleted={() => setProactiveRun(null)}
                />
              )}
              {workMode === 'proactive' && ws && openProactive && !openRun && (
                <ProactivePane
                  key={`${ws.name}/${openProactive}`}
                  tree={tree}
                  ws={ws.name}
                  name={openProactive}
                  snapshots={snapshots}
                  onSelectTask={(w, t) => {
                    setWorkMode('sessions')
                    selectTask(w, t)
                  }}
                  onDeleted={() => setProactiveAgent(null)}
                />
              )}
              {workMode === 'delivery' && ws && (
                <DeliveryPane key={ws.name} ws={ws.name} selected={deliverySel} onSelect={setDeliverySel} />
              )}
              {workMode === 'watchers' && ws && openWatcher && (
                <WatcherPane
                  key={`${ws.name}/${openWatcher.name}`}
                  tree={tree}
                  ws={ws.name}
                  name={openWatcher.name}
                  snapshots={snapshots}
                  renderSession={(id, composerNote) => (
                    <SessionPane
                      tree={tree}
                      snapshot={snapshots[id]}
                      sessionId={id}
                      log={logs[id] ?? []}
                      composerNote={composerNote}
                      onSelect={selectSession}
                      onDeleted={() => setWatcherName(null)}
                    />
                  )}
                  onDeleted={() => setWatcherName(null)}
                  onDuplicated={(n) => setWatcherName(n)}
                  onStale={refreshTree}
                />
              )}
              {workMode === 'watchers' && !openWatcher && (
                <div className="placeholder">
                  <div className="placeholder-text">
                    An orchestrator is one long-lived session that monitors an outside process and calls you
                    when it needs you — pick one on the left, or add one with “+”
                  </div>
                </div>
              )}
              {workMode === 'proactive' && !openProactive && (
                <div className="placeholder">
                  <div className="placeholder-text">
                    A proactive agent runs on a schedule, reads its sources and raises scopes with
                    draft sessions — pick one on the left, or add one with “+”
                  </div>
                </div>
              )}
              {workMode === 'sessions' && !selection && (
                <div className="placeholder">
                  <div className="placeholder-logo">
                    <Logo size={240} />
                  </div>
                  <div className="placeholder-text">
                    Select a session on the left, or press{' '}
                    <span className="kbd">{bindingLabel(hotkeys.palette)}</span> to get started
                  </div>
                </div>
              )}
            </main>
          </>
        )}

        {view === 'archive' && <ArchivePane workspace={ws?.name ?? null} width={sidebarWidth} />}
        {view === 'dashboard' && (
          <main className="main">
            <Dashboard
              tree={tree}
              activity={activity}
              changes={changes}
              positions={positions}
              turnStarts={turnStarts}
              onSelectSession={selectSession}
              onSelectTask={selectTask}
            />
          </main>
        )}

        {view === 'settings' && (
          <SettingsPage
            tree={tree}
            ws={ws?.name ?? null}
            section={settingsSection}
            onSection={setSettingsSection}
          />
        )}
        <TerminalSidebar
          visible={view === 'work' && terminalVisible}
          scope={fileScope}
          onHide={() => setTerminalVisible(false)}
        />
        {view === 'work' && (
          <div className="activitybar activitybar-right">
            <button
              className={`ab-item ${terminalVisible ? 'active' : ''}`}
              title={`Terminal · ${bindingLabel(hotkeys.toggleTerminal)}`}
              aria-label="Terminal"
              aria-pressed={terminalVisible}
              onClick={() => setTerminalVisible((visible) => !visible)}
            >
              <Icon name="terminal" size={17} />
              {modHeld && <span className="ab-badge">{bindingRestLabel(hotkeys.toggleTerminal)}</span>}
            </button>
          </div>
        )}
      </div>

      <div className="footer">
        <span className="foot-left">
          {(runningCount > 0 || needYouCount > 0) && (
            <span
              className={`dot dot-sm ${runningCount > 0 ? 'dot-green dot-pulse' : 'dot-yellow'}`}
            />
          )}
          {runningCount} running · {needYouCount} need you
        </span>
        {boot && !boot.done && (
          <span className="foot-boot">
            <span className="foot-boot-track">
              <span className="foot-boot-fill" style={{ width: `${boot.percent}%` }} />
            </span>
            starting up · {boot.label} · {boot.percent}%
          </span>
        )}
        <span className="spacer" />
        {/* A draft has no container yet, but its environment and repositories
            are already chosen — the footer shows them as it does for a started session. */}
        {activeInfo && (
          <span className="foot-env">
            <EnvRepoMarks env={activeInfo.env} repos={activeInfo.repos} branch={workspaces.find(w => w.name === activeInfo.workspace)?.tasks.find(t => t.name === activeInfo.task)?.branch} session={activeInfo} />
            {activeContainer && <span>{containerDot(activeContainer.status).label}</span>}
          </span>
        )}
      </div>

      {/* A popup over whatever the main pane holds, not a pane of its own
          (docs/requirements-first-run.md §2.1): skipping it has to leave the
          user where they already were. */}
      {showWelcome && (
        <Welcome
          log={logs[PREPARE_LOG_KEY] ?? []}
          preferredKind={firstAgentKind}
          onStarted={selectSession}
          onClose={() => {
            setForceWelcome(false)
            setWelcomeSkipped(true)
          }}
        />
      )}
      {paletteOpen && tree && (
        <CommandPalette
          tree={tree}
          activity={activity}
          onClose={() => setPaletteOpen(false)}
          onNewSession={() => {
            setPaletteOpen(false)
            openNewSession()
          }}
          onNewTask={() => {
            setPaletteOpen(false)
            if (ws) setNewTask(ws.name)
          }}
          onWelcome={() => {
            setPaletteOpen(false)
            setView('work')
            setSelection(null)
            setForceWelcome(true)
          }}
          onSelectSession={(id) => {
            setPaletteOpen(false)
            selectSession(id)
          }}
          onSelectTask={(w, t) => {
            setPaletteOpen(false)
            selectTask(w, t)
          }}
        />
      )}
      {newTask && (
        <NameModal
          title={`New scope in ${newTask}`}
          placeholder="scope name"
          scopeNames={scopeNamesOf(workspaces.find((w) => w.name === newTask))}
          onClose={() => setNewTask(null)}
          onSubmit={run(async (name) => {
            try {
              await window.gurt.createTask(newTask, name)
              setNewTask(null)
              selectTask(newTask, name)
            } catch (e) {
              void alertDialog(errorText(e))
            }
          })}
        />
      )}
      {newWatcher && ws && (
        <NameModal
          title={`New orchestrator in ${ws.name}`}
          placeholder="orchestrator name, e.g. release-412"
          onClose={() => setNewWatcher(false)}
          onSubmit={run(async (name) => {
            try {
              await window.gurt.watcherCreate(ws.name, name)
              setNewWatcher(false)
              setWatcherName(name)
            } catch (e) {
              void alertDialog(errorText(e))
            }
          })}
        />
      )}
      {newProactive && ws && (
        <NameModal
          title={`New proactive agent in ${ws.name}`}
          placeholder="agent name, e.g. sentry-triage"
          onClose={() => setNewProactive(false)}
          onSubmit={run(async (name) => {
            try {
              await window.gurt.proactiveCreate(ws.name, name)
              setNewProactive(false)
              setProactiveAgent(name)
            } catch (e) {
              void alertDialog(errorText(e))
            }
          })}
        />
      )}
      {newWorkspace && (
        <NameModal
          title="New workspace"
          placeholder="workspace name"
          onClose={() => setNewWorkspace(false)}
          onSubmit={run(async (name) => {
            try {
              await window.gurt.createWorkspace(name)
              setNewWorkspace(false)
              setCurWs(name)
            } catch (e) {
              void alertDialog(errorText(e))
            }
          })}
        />
      )}
      {deletingWorkspace && (
        <DeleteWorkspaceModal
          ws={deletingWorkspace}
          onClose={() => setDeletingWorkspace(null)}
          onDeleted={() => setDeletingWorkspace(null)}
        />
      )}
      <div className="popup-stack">
        <NotificationPopups
          notifications={popups.filter((n) =>
            notifications.some((item) => item.id === n.id && !item.read)
          )}
          tree={tree}
          onDismiss={closePopup}
          onOpen={(n) => {
            closePopup(n.id)
            markNotificationRead(n.id)
            openNotificationTarget(n)
          }}
        />
        <ToastHost />
        <ArchiveProgress />
      </div>
      {recoveryOpen && <SessionRecoveryModal sessions={interrupted}
        onResumed={(id) => setInterrupted((items) => items.filter((s) => s.id !== id))}
        onClose={() => setRecoveryOpen(false)} />}
      <DialogHost />
    </div>
    </DeliveryHost>
    </DiffOpener.Provider>
    </FileOpener.Provider>
  )
}
