// The Delivery views (docs/requirements-delivery.md §12 UI, T14):
//
//   - `DeliverySection`: the task pane's Delivery section — per repo, the
//     status line with its reason, the PR link, the checks, Approve when
//     something waits for it, Pause / Resume / Retry / Stop / Adopt, and the
//     journal timeline;
//   - `DeliverySidebar` and `DeliveryPane`: the `delivery` work mode — per
//     repo, the merge queue (move, pause) and every open delivery of the
//     workspace;
//   - `StageTrack`: the plan of a delivery — its stages, done, now and next —
//     on every card and in the session's Delivery tab.
//
// The scope row shows deliveries in its status strip's delivery slot
// (renderer/src/scopeStatus.ts), not with a badge of its own.
import { useState, type CSSProperties } from 'react'
import { DEFAULT_DPM_CONFIG, type DeliveryView, type DpmConfig, type Method, type UnitView } from '../core'
import { ApproveRow } from './Approve'
import { commandsFor, deliveryPlan, entryText, entryTime, entryTone, repoQueues, statusMark, type CommandOffer, type RepoQueue, type Stage, type StatusMark } from './deliveryLabels'
import { useDpmHost } from './host'
import { approveState } from './labels'
import { errorText, queueWritten, useDeliveries, useDpmQueue, usePlanConfig } from './useDpm'

function Mark({ mark, title }: { mark: StatusMark; title?: string | undefined }) {
  return (
    <span
      className={`dot dot-${mark.tone}${mark.hollow ? ' dot-hollow' : ''}${mark.pulse ? ' dot-pulse' : ''}`}
      title={title}
      aria-label={title ?? mark.short}
    />
  )
}

// --- the plan ----------------------------------------------------------------------------

/** The stages of a delivery in a row: done ones checked, the one it stands at in its status colour, the rest ahead. */
export function StageTrack({ stages }: { stages: readonly Stage[] }) {
  return (
    <ol className="dpm-plan" aria-label="delivery plan">
      {stages.map((st) => (
        <li
          key={st.id}
          className={`dpm-stage ${st.state}${st.tone ? ` tone-${st.tone}` : ''}`}
          title={`${st.label}${st.state === 'done' ? ' — done' : st.state === 'now' ? ' — now' : ''}: ${st.title}`}
          aria-current={st.state === 'now' ? 'step' : undefined}
        >
          <span className="dpm-stage-mark" aria-hidden="true">
            {st.state === 'done' ? '✓' : ''}
          </span>
          <span className="dpm-stage-label">{st.label}</span>
          {st.note && <span className="dpm-stage-note mono">{st.note}</span>}
        </li>
      ))}
    </ol>
  )
}

/** The plan of a repo's last delivery (or of its first, before there is one), with the settings it goes by.
 *  `preview`: delivery is off — the stages only, none standing. */
export function DeliveryPlan({ ws, task, repo, method, view, preview }: { ws: string; task: string; repo: string; method: Method; view?: DeliveryView | undefined; preview?: boolean }) {
  const config = usePlanConfig(ws, task, repo)
  const stages = deliveryPlan(view?.state.config ?? config, method, view, config.requires)
  return <StageTrack stages={preview ? stages.map(({ tone: _tone, note: _note, ...st }) => ({ ...st, state: 'next' as const })) : stages} />
}

// --- the task pane's section ----------------------------------------------------------

/** The task pane's Delivery section: one card per repo with any delivery (its last one). */
export function DeliverySection({ ws, task }: { ws: string; task: string }) {
  const { loaded, views, error } = useDeliveries(ws, task)
  return (
    <div className="tp-section dpm-section">
      <div className="tp-sec-head">
        <span className="seclabel">DELIVERY</span>
        <span className="tp-sec-hint">· per repository: commit, push, PR, merge (an executor's Delivery tab)</span>
      </div>
      {error && <div className="error dpm-error">{error}</div>}
      {loaded && !views.length && !error && (
        <div className="tp-empty">
          no deliveries yet — an executor with Deliver on (its Delivery tab) opens one with its first change
        </div>
      )}
      {views.map((v) => (
        <DeliveryCard key={cardKey(ws, task, v)} ws={ws} task={task} view={v} />
      ))}
    </div>
  )
}

/** What `dpmCommand` is called with: the delivery's number, so the command lands on the delivery it was chosen for. */
export function commandArgs(
  ws: string,
  task: string,
  view: Pick<DeliveryView, 'state'>,
  cmd: CommandOffer['cmd']
): [string, string, string, CommandOffer['cmd'], undefined, number] {
  return [ws, task, view.state.repo, cmd, undefined, view.state.n]
}

/** One delivery: status, PR, checks, Approve, the commands, and the journal. `ws`/`task` are the scope's name of
 *  now: an ended delivery of a renamed scope names the old one in its journal. */
export function DeliveryCard({ ws, task, view, showScope, journalOpen }: { ws: string; task: string; view: DeliveryView; showScope?: boolean; journalOpen?: boolean }) {
  const { api, confirm } = useDpmHost()
  const config = usePlanConfig(ws, task, view.state.repo)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const act = async (c: CommandOffer): Promise<void> => {
    if (c.confirm && !(await confirm(c.confirm, { title: `${c.label} the delivery`, confirmText: c.label, danger: c.cmd === 'stop' })))
      return
    setBusy(true)
    try {
      // Names the delivery on screen: one that ended while the dialog was open is refused, not its successor (F1).
      await api.dpmCommand(...commandArgs(ws, task, view, c.cmd))
      setError('')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <DeliveryCardView
      ws={ws}
      task={task}
      view={view}
      showScope={showScope}
      config={config}
      journalOpen={journalOpen}
      busy={busy}
      error={error}
      onCommand={(c) => void act(c)}
    />
  )
}

/** The card over a view (exported for the tests). */
export function DeliveryCardView({
  ws,
  task,
  view,
  showScope,
  config,
  journalOpen,
  busy,
  error,
  onCommand
}: {
  ws: string
  task: string
  view: DeliveryView
  showScope?: boolean | undefined
  /** The settings to plan with until the delivery has its own (`state.config`); the defaults when absent. */
  config?: DpmConfig | undefined
  /** The journal starts unfolded. */
  journalOpen?: boolean | undefined
  busy: boolean
  error: string
  onCommand: (c: CommandOffer) => void
}) {
  const { openUrl, openScope, session } = useDpmHost()
  const s = view.state
  const mark = statusMark(view.status, { method: s.method, pr: view.pr, ended: s.ended, called: s.called })
  const commands = commandsFor(s)
  const [journal, setJournal] = useState(journalOpen ?? false)
  // The committed settings for the steps; the gates of a change not committed yet by the settings of now (F3).
  const plan = deliveryPlan(s.config ?? config ?? DEFAULT_DPM_CONFIG, s.method, view, config?.requires)
  const names = (id: string): string => session(id)?.title ?? id
  return (
    <div className="dpm-card" data-repo={s.repo}>
      <div className="dpm-card-head">
        <Mark mark={mark} title={mark.short} />
        {showScope && (
          <>
            <button type="button" className="btn-link dpm-scope" title="open the scope" onClick={() => openScope(ws, task)}>
              {task}
            </button>
            <span className="faint">·</span>
          </>
        )}
        <span className="dpm-card-repo">{s.repo}</span>
        <span className="faint mono">#{s.n}</span>
        {s.method === 'local' && <span className="tag mono">local</span>}
        <span className="dpm-card-status">{view.status.text}</span>
      </div>
      <StageTrack stages={plan} />
      <div className="dpm-card-facts">
        {view.pr ? (
          <button type="button" className="btn-link rpm-link mono" title={view.pr.url} onClick={() => openUrl(view.pr!.url)}>
            PR #{view.pr.number}
          </button>
        ) : (
          <span className="faint">{s.method === 'local' ? 'no PR: a gurt-local repo' : 'no PR yet'}</span>
        )}
        {view.checks && (
          <>
            <span className="faint">·</span>
            <span className={/red/.test(view.checks) ? 'red' : /green|no checks/.test(view.checks) ? 'green' : 'dim'}>{view.checks}</span>
          </>
        )}
        {s.commits.length > 0 && (
          <>
            <span className="faint">·</span>
            <span className="dim">
              {s.commits.length} {s.commits.length === 1 ? 'commit' : 'commits'}
            </span>
          </>
        )}
        {s.config?.autoMerge && (
          <>
            <span className="faint">·</span>
            <span className="dim">auto-merge</span>
          </>
        )}
        <span className="spacer" />
        {commands.map((c) => (
          <button
            key={c.cmd}
            type="button"
            className={`btn btn-xs${c.cmd === 'retry' ? ' btn-primary' : ''}`}
            disabled={busy || !!c.disabled}
            title={c.disabled ?? c.title}
            onClick={() => onCommand(c)}
          >
            {c.label}
          </button>
        ))}
      </div>
      {error && <div className="error dpm-error">{error}</div>}
      {approveState(view).shown && <ApproveRow ws={ws} task={task} view={view} />}
      <button type="button" className="btn-link dpm-journal-toggle" aria-expanded={journal} onClick={() => setJournal(!journal)}>
        {journal ? '▴' : '▾'} journal · {view.journal.length} {view.journal.length === 1 ? 'entry' : 'entries'}
      </button>
      {journal && (
        <ol className="dpm-journal">
          {view.journal.map((e) => {
            const tone = entryTone(e)
            return (
              <li key={e.seq} className="dpm-journal-entry">
                <span className="faint mono dpm-journal-at" title={e.at}>
                  {entryTime(e.at)}
                </span>
                <span className="faint mono dpm-journal-by">{e.by}</span>
                <span className={tone ? `tone-${tone}` : 'dim'}>{entryText(e, names)}</span>
              </li>
            )
          })}
        </ol>
      )}
    </div>
  )
}

// --- the delivery work mode ------------------------------------------------------------

/** The selection of the Delivery mode: one delivery, with the workspace it belongs to (F2: the app keeps one
 *  selection across workspaces, and a scope of the same name elsewhere is not this one). */
export interface DeliverySelection {
  ws: string
  task: string
  repo: string
}

/** The selection if it belongs to this workspace, else none. */
export const selectionIn = (sel: DeliverySelection | null, ws: string | null): DeliverySelection | null =>
  sel && ws && sel.ws === ws ? sel : null

const unitLabel = (u: UnitView): string => u.status.text

/** The Delivery mode's sidebar: per repo of the workspace, its queue in order, then its other open deliveries. */
export function DeliverySidebar({
  ws,
  width,
  selected: selectedAny,
  onSelect
}: {
  ws: string | null
  width: number
  selected: DeliverySelection | null
  onSelect: (s: DeliverySelection) => void
}) {
  const { workspaceRepos } = useDpmHost()
  const { loaded, queue, error } = useDpmQueue(ws)
  const repos = repoQueues(queue, ws ? workspaceRepos(ws) : [])
  const selected = selectionIn(selectedAny, ws)
  const row = (u: UnitView, pos?: number) => {
    const mark = statusMark(u.status, u)
    const isSel = selected?.ws === u.ws && selected.task === u.task && selected.repo === u.repo
    return (
      <div
        key={`${u.task}#${u.n}`}
        className={`sb-session${isSel ? ' selected' : ''}`}
        style={{ '--level': 1 } as CSSProperties}
        role="treeitem"
        aria-selected={isSel}
        tabIndex={0}
        title={unitLabel(u)}
        onClick={() => onSelect({ ws: u.ws, task: u.task, repo: u.repo })}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onSelect({ ws: u.ws, task: u.task, repo: u.repo })
        }}
      >
        <span className="sb-fold" />
        <Mark mark={mark} />
        <span className="sb-task-name">{u.task}</span>
        <span className="spacer" />
        <span className="sb-session-client">{pos !== undefined ? `${pos + 1}. ${mark.short}` : mark.short}</span>
      </div>
    )
  }
  return (
    <aside className="sidebar" style={{ width }}>
      <div className="sb-head">
        <div className="sb-ws">
          <span className="sb-ws-name">Delivery</span>
        </div>
      </div>
      <div className="sb-tree" role="tree" aria-label="Deliveries">
        {error && <div className="sb-empty error">{error}</div>}
        {repos.map((r) => (
          <div key={r.repo} className="sb-group">
            <div className="sb-task" role="treeitem" aria-expanded title={queueTitle(r)}>
              <span className="sb-chev" />
              <span className="sb-task-name">{r.repo}</span>
              <span className="spacer" />
              <span className="sb-session-client">{r.paused ? 'queue paused' : r.queued.length ? `${r.queued.length} queued` : ''}</span>
            </div>
            {r.queued.map((q, i) => (q.unit ? row(q.unit, i) : null))}
            {r.others.map((u) => row(u))}
          </div>
        ))}
        {loaded && !repos.length && !error && (
          <div className="sb-empty" style={{ '--level': 1 } as CSSProperties}>
            No open deliveries. An executor with Deliver on (its Delivery tab) opens one with its first change.
          </div>
        )}
      </div>
    </aside>
  )
}

const queueTitle = (r: RepoQueue): string =>
  r.paused
    ? `The merge queue of ${r.repo} is paused: nothing of it is updated or merged.`
    : `The merge queue of ${r.repo}: only its head is updated and merged, one at a time.`

/** The Delivery mode's pane: per repo, the merge queue (move, pause) and the open deliveries; the selected one in
 *  full below. */
export function DeliveryPane({
  ws,
  selected: selectedAny,
  onSelect
}: {
  ws: string
  selected: DeliverySelection | null
  onSelect: (s: DeliverySelection) => void
}) {
  const { api, workspaceRepos } = useDpmHost()
  const { loaded, queue, error } = useDpmQueue(ws)
  const [actError, setActError] = useState('')
  const selected = selectionIn(selectedAny, ws)
  const [busy, setBusy] = useState(false)
  const repos = repoQueues(queue, workspaceRepos(ws))
  // A queue write re-reads every queue view of the window (the sidebar, the badges, this pane), even when main
  // emits nothing for it (review F8); a refused one too, since the queue may have moved under it.
  const act = (run: () => Promise<void>): void => {
    setBusy(true)
    run().then(
      () => setActError(''),
      (e: unknown) => setActError(errorText(e))
    ).finally(() => {
      setBusy(false)
      queueWritten(ws)
    })
  }
  return (
    <div className="task-pane dpm-pane">
      <div className="chat-head">
        <span className="chat-title">
          <span className="dim">{ws} /</span> delivery
        </span>
      </div>
      <div className="tp-body">
        {error && <div className="error dpm-error">{error}</div>}
        {actError && <div className="error dpm-error">{actError}</div>}
        {loaded && !repos.length && !error && (
          <div className="tp-dashed">
            no open deliveries in this workspace — an executor with Deliver on (its Delivery tab) opens one with its first change
          </div>
        )}
        {repos.map((r) => (
          <RepoQueueView
            key={r.repo}
            ws={ws}
            queue={r}
            busy={busy}
            selected={selected}
            onSelect={onSelect}
            onMove={(item, delta) => act(() => api.dpmQueueMove(...moveArgs(ws, r, item, delta)))}
            onPause={(paused) => act(() => api.dpmQueuePause(ws, r.repo, paused))}
          />
        ))}
        {selected && <SelectedDelivery ws={ws} selected={selected} />}
      </div>
    </div>
  )
}

/** What `dpmQueueMove` is called with for an arrow: a relative move (`by`), which main resolves against the queue
 *  it writes, in the same serialized write — never an index from the order on screen (review F6). `to` is the
 *  on-screen target, ignored by main when `by` is given. */
export function moveArgs(ws: string, r: Pick<RepoQueue, 'repo' | 'queued'>, item: string, delta: -1 | 1): [string, string, string, number, number] {
  const i = r.queued.findIndex((q) => q.item === item)
  return [ws, r.repo, item, Math.max(0, i + delta), delta]
}

/** One repo's queue and its other open deliveries (exported for the tests). */
export function RepoQueueView({
  ws,
  queue: r,
  busy,
  selected,
  onSelect,
  onMove,
  onPause
}: {
  ws: string
  queue: RepoQueue
  busy: boolean
  selected: DeliverySelection | null
  onSelect: (s: DeliverySelection) => void
  /** One place up (-1) or down (+1), from where the item is now. */
  onMove: (item: string, delta: -1 | 1) => void
  onPause: (paused: boolean) => void
}) {
  const line = (u: UnitView | undefined, task: string, n: number) => {
    const mark = u ? statusMark(u.status, u) : undefined
    // Only a row with its open delivery is selectable: a stale item (#1 after #2 opened) would open #2's card,
    // which the selection names by scope and repo (review F7). A unit has one open delivery, so this row is the one.
    const isSel = !!u && selected?.ws === ws && selected.task === task && selected.repo === r.repo
    return (
      <>
        {mark && <Mark mark={mark} title={mark.short} />}
        {u ? (
          <button
            type="button"
            className={`btn-link dpm-scope${isSel ? ' active' : ''}`}
            aria-current={isSel || undefined}
            onClick={() => onSelect({ ws, task, repo: r.repo })}
          >
            {task}
          </button>
        ) : (
          <span className="dim dpm-scope">{task}</span>
        )}
        <span className="faint mono">#{n}</span>
        {u?.pr && <span className="faint mono">PR #{u.pr.number}</span>}
        <span className="dim dpm-queue-status">{u ? u.status.text : 'no open delivery: dropped at its next decision'}</span>
      </>
    )
  }
  return (
    <div className="tp-section dpm-repo" data-repo={r.repo}>
      <div className="tp-sec-head">
        <span className="seclabel">{r.repo.toUpperCase()}</span>
        <span className="tp-sec-hint">
          · merge queue{r.paused ? ' paused' : ''} · only its head is updated and merged
        </span>
        <span className="spacer" />
        <button
          type="button"
          className="btn btn-xs"
          disabled={busy}
          title={r.paused ? 'Let the head of the queue be updated and merged again.' : 'Hold the queue: no update or merge starts. Running steps finish.'}
          onClick={() => onPause(!r.paused)}
        >
          {r.paused ? 'Resume queue' : 'Pause queue'}
        </button>
      </div>
      {r.queued.length === 0 && <div className="tp-dashed">the queue is empty — a delivery with auto-merge enters when it is ready</div>}
      {r.queued.map((q, i) => (
        <div key={q.item} className="queue-row dpm-queue-row">
          <span className="queue-pos mono">{i + 1}.</span>
          {line(q.unit, q.task, q.n)}
          <span className="spacer" />
          <button type="button" className="btn btn-xs" disabled={busy || i === 0} title="Move up" aria-label={`move ${q.item} up`} onClick={() => onMove(q.item, -1)}>
            ↑
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={busy || i === r.queued.length - 1}
            title="Move down"
            aria-label={`move ${q.item} down`}
            onClick={() => onMove(q.item, 1)}
          >
            ↓
          </button>
        </div>
      ))}
      {r.others.length > 0 && (
        <>
          <div className="tp-sec-hint dpm-others">open deliveries not in the queue</div>
          {r.others.map((u) => (
            <div key={`${u.task}#${u.n}`} className="queue-row dpm-queue-row">
              {line(u, u.task, u.n)}
            </div>
          ))}
        </>
      )}
    </div>
  )
}

function SelectedDelivery({ ws, selected }: { ws: string; selected: DeliverySelection }) {
  const { loaded, views, error } = useDeliveries(ws, selected.task, [selected.repo])
  return <SelectedDeliveryView ws={ws} selected={selected} loaded={loaded} view={views[0]} error={error} />
}

/** The selected delivery's card, or why there is none (review F11): a failed read says so, and so does a delivery
 *  that is gone (exported for the tests). */
export function SelectedDeliveryView({
  ws,
  selected,
  loaded,
  view,
  error
}: {
  ws: string
  selected: DeliverySelection
  loaded: boolean
  view: DeliveryView | undefined
  error: string | undefined
}) {
  const body = view ? (
    // Keyed by the delivery: another selection (or #n+1) is a new card, never this one's error or pending command
    // (review F10).
    <DeliveryCard key={cardKey(ws, selected.task, view)} ws={ws} task={selected.task} view={view} showScope />
  ) : error ? (
    <div className="error dpm-error">
      {selected.task} · {selected.repo}: {error}
    </div>
  ) : loaded ? (
    <div className="tp-dashed">
      {selected.task} · {selected.repo}: no delivery to show — it may have been removed with its scope
    </div>
  ) : (
    <div className="tp-empty">reading the delivery of {selected.task} · {selected.repo}…</div>
  )
  return (
    <>
      <div className="tp-sep" />
      <div className="tp-section">{body}</div>
    </>
  )
}

/** A card's identity: the delivery, not the slot it is shown in. */
export const cardKey = (ws: string, task: string, v: Pick<DeliveryView, 'state'>): string =>
  JSON.stringify([ws, task, v.state.repo, v.state.n])
