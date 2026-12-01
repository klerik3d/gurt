// Approve (docs/requirements-delivery.md §4.1, §12 UI): per repo, the
// undelivered diff — the delivery's tip → the working tree as DPM read it —
// with the coverage reason, and the button that approves exactly that tree, or
// withdraws the approval while it holds. Shown in the scope's Diff view and,
// through rpm/ui's `Passed` slot, under a passed review.
import { useEffect, useState } from 'react'
import type { DeliveryView } from '../core'
import type { ChangedFile, DiffTarget } from '../../shared/types'
import { useDpmHost } from './host'
import { approveState } from './labels'
import { errorText, undeliveredTarget, useDeliveries, useUndeliveredFiles } from './useDpm'

/** Every repo of a scope with something to approve or withdraw: the head of the Diff view. */
export function ScopeApprovals({ ws, task, active }: { ws: string; task: string; active?: ActiveFile | undefined }) {
  const { views } = useDeliveries(ws, task)
  const shown = views.filter((v) => approveState(v).shown)
  if (!shown.length) return null
  return (
    <div className="dpm-approvals">
      {shown.map((v) => (
        <ApproveRow key={v.state.repo} ws={ws} task={task} view={v} active={active} />
      ))}
    </div>
  )
}

/** The repos an executor writes, under its passed review (rpm/ui's `Passed` slot, filled by the app). */
export function ExecutorApprove({ executor }: { executor: string }) {
  const me = useDpmHost().session(executor)
  if (!me?.executor || !me.writeRepos.length) return null
  return <ExecutorApproveOf ws={me.ws} task={me.task} repos={me.writeRepos} />
}

function ExecutorApproveOf({ ws, task, repos }: { ws: string; task: string; repos: string[] }) {
  const { views } = useDeliveries(ws, task, repos)
  const shown = views.filter((v) => approveState(v).shown)
  if (!shown.length) return null
  return (
    <div className="dpm-approvals dpm-approvals-review">
      {shown.map((v) => (
        <ApproveRow key={v.state.repo} ws={ws} task={task} view={v} />
      ))}
    </div>
  )
}

/** The file the Diff view shows, to mark it in the list. */
export interface ActiveFile {
  repo: string
  path: string
  target?: DiffTarget | undefined
}

const sameTarget = (a: DiffTarget | undefined, b: Extract<DiffTarget, { kind: 'tree' }>): boolean =>
  a?.kind === 'tree' && a.from === b.from && a.tree === b.tree

const short = (sha: string): string => (sha ? sha.slice(0, 7) : 'nothing')

/** What `approve` is called with (T13): approving names the tree whose diff is listed, so a change made since
 *  (Files view, terminal) is refused, never approved unseen; withdrawing names none. */
export function approveArgs(
  ws: string,
  task: string,
  view: Pick<DeliveryView, 'state' | 'tree'>,
  on: boolean
): [string, string, string, boolean, undefined, string | undefined] {
  return [ws, task, view.state.repo, on, undefined, on ? view.tree : undefined]
}

/** The Diff view shows a file of this repo's undelivered diff, but of another tree than the one Approve names. */
export function staleActive(view: Pick<DeliveryView, 'state' | 'tip' | 'tree'>, active: ActiveFile | undefined): boolean {
  return active?.repo === view.state.repo && active.target?.kind === 'tree' && !sameTarget(active.target, undeliveredTarget(view))
}

/** One repo: the reason, Approve / Withdraw, and the files of the diff. */
export function ApproveRow({ ws, task, view, active }: { ws: string; task: string; view: DeliveryView; active?: ActiveFile | undefined }) {
  const { api, openDiff } = useDpmHost()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const files = useUndeliveredFiles(ws, task, view.state.repo, view)
  // The pane shows a file of an earlier tree of this repo (a fix changed the working tree since it was opened):
  // move it onto the tree Approve now names, so what is on screen is what is approved (review F2).
  const stale = staleActive(view, active)
  const target = undeliveredTarget(view)
  useEffect(() => {
    if (stale && active) openDiff(ws, task, view.state.repo, active.path, target)
    // `target` is named by the view's tip and tree.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stale, active?.path, view.tip, view.tree])
  const act = (on: boolean): void => {
    setBusy(true)
    api.dpmApprove(...approveArgs(ws, task, view, on)).then(
      () => setError(''),
      (e: unknown) => setError(errorText(e))
    ).finally(() => setBusy(false))
  }
  return <ApproveRowView ws={ws} task={task} view={view} files={files} active={active} busy={busy} error={error} onAct={act} />
}

/** The row over what was read (exported for the tests). */
export function ApproveRowView({
  ws,
  task,
  view,
  files: { loaded, files, error: filesError },
  active,
  busy,
  error,
  onAct
}: {
  ws: string
  task: string
  view: DeliveryView
  files: { loaded: boolean; files: ChangedFile[]; error: string | undefined }
  active?: ActiveFile | undefined
  busy: boolean
  error: string
  onAct: (on: boolean) => void
}) {
  const { openDiff } = useDpmHost()
  const repo = view.state.repo
  const st = approveState(view)
  const target = undeliveredTarget(view)
  const stale = staleActive(view, active)
  const isActive = (path: string): boolean => active?.repo === repo && active.path === path && sameTarget(active.target, target)

  return (
    <div className="dpm-approve" data-repo={repo}>
      <div className="dpm-approve-head">
        <span className="dpm-approve-repo">{repo}</span>
        <span className="faint">·</span>
        <span className={view.approvalHolds ? 'dpm-approved' : 'dim'}>{st.reason}</span>
        <span className="spacer" />
        {st.action === 'withdraw' && (
          <button type="button" className="btn btn-xs" disabled={busy} onClick={() => onAct(false)}>
            Withdraw
          </button>
        )}
        {st.action === 'approve' && (
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={busy || !!st.blocked || !loaded || files.length === 0 || stale}
            title={
              st.blocked ??
              (stale
                ? 'The diff on screen is of an earlier working tree: it is being opened again on the new one.'
                : 'Approve this diff for delivery: the working tree exactly as listed here.')
            }
            onClick={() => onAct(true)}
          >
            Approve
          </button>
        )}
      </div>
      <div className="dpm-approve-files">
        <span className="faint mono">{short(view.tip)} → working tree</span>
        <span className="faint">·</span>
        {!loaded ? (
          <span className="faint">reading the diff…</span>
        ) : filesError ? (
          <span className="error">{filesError}</span>
        ) : files.length === 0 ? (
          <span className="faint">no changed files</span>
        ) : (
          <>
            <span className="dim">
              {files.length} {files.length === 1 ? 'file' : 'files'}
            </span>
            {files.map((f) => (
              <button
                key={f.path}
                type="button"
                className={`btn-link rpm-link mono dpm-file ${isActive(f.path) ? 'active' : ''}`}
                aria-current={isActive(f.path) || undefined}
                title={`${f.status} ${f.path}`}
                onClick={() => openDiff(ws, task, repo, f.path, target)}
              >
                <span className={`file-status st-${f.status}`}>{f.status}</span> {f.path}
              </button>
            ))}
          </>
        )}
      </div>
      {error && <div className="error dpm-error">{error}</div>}
    </div>
  )
}
