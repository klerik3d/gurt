import { lazy, Suspense, useEffect, useState } from 'react'
import { targetKey, type DiffPair, type DiffTarget, type RepoChanges } from '../../../shared/types'
import { ScopeApprovals } from '../../../dpm/ui'
import type { DiffFileSelection } from './DiffSidebar'
import { Icon } from './icons'
import { errorText } from '../errorText'

const CodeDiff = lazy(() => import('./CodeDiff').then((module) => ({ default: module.CodeDiff })))

/** The pane's title for a target. */
function scopeLabel(target: DiffTarget): string {
  if (target.kind === 'commit') return `Commit ${target.sha.slice(0, 7)}`
  if (target.kind === 'tree') return `Undelivered · ${target.from ? target.from.slice(0, 7) : 'nothing'} → working tree`
  return 'Uncommitted changes'
}

export function DiffPane({ file, changes, ws, task }: {
  file: DiffFileSelection | null
  changes: RepoChanges[] | undefined
  ws: string | undefined
  task: string | undefined
}) {
  const repo = changes?.find((r) => r.repo === file?.repo)
  const target = file?.target ?? { kind: 'uncommitted' as const }
  // An undelivered diff (DPM's Approve) is between two objects: its files come from its own list, not the panel's.
  const exists = target.kind === 'tree'
    ? !!file
    : target.kind === 'commit' ? !!repo && !repo.integrated && repo.commits.some((c) => c.sha === target.sha) : !!repo?.files.some((f) => f.path === file?.path)
  return (
    <div className="diff-pane">
      <div className="chat-head">
        <Icon name="branch" size={15} className="faint" />
        <span className="chat-title">{task ?? 'Diff'}</span>
        <span className="spacer" />
        <span className="diff-scope">{scopeLabel(target)}</span>
      </div>
      {/* DPM's Approve (docs/requirements-delivery.md §12): per repo, the undelivered diff and its button. */}
      {ws !== undefined && task !== undefined && <ScopeApprovals ws={ws} task={task} active={file ?? undefined} />}
      {file && exists ? (
        <FileDiff key={`${file.ws}/${file.task}/${file.repo}/${targetKey(target)}/${file.path}`} file={file} revision={repo} />
      ) : (
        <div className="diff-placeholder">
          <Icon name="branch" size={36} />
          <span>{file ? 'This file is no longer in these changes' : 'Select a changed file'}</span>
          <span className="dim">Expand a repository in the sidebar to view its diff.</span>
        </div>
      )}
    </div>
  )
}

function FileDiff({ file, revision }: { file: DiffFileSelection; revision: RepoChanges | undefined }) {
  const [pair, setPair] = useState<DiffPair | null>(null)
  const [error, setError] = useState('')
  const [mode, setMode] = useState<'split' | 'unified'>(() =>
    localStorage.getItem('gurt.diff.view') === 'unified' ? 'unified' : 'split'
  )
  const { ws, task, repo, path } = file
  const target: DiffTarget = file.target ?? { kind: 'uncommitted' }
  const key = targetKey(target)
  const sha = target.kind === 'commit' ? target.sha : undefined
  useEffect(() => {
    let live = true
    // FileDiff is keyed by file and target. Keep the current comparison mounted
    // during background refreshes of the same file so focus and search survive.
    setError('')
    window.gurt.getDiffPair(ws, task, repo, target, path)
      .then((value) => { if (live) setPair(value) })
      .catch((e: unknown) => { if (live) setError(errorText(e)) })
    return () => { live = false }
    // `key` stands for the target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws, task, repo, path, key, revision])

  return (
    <div className="review-diff">
      <div className="review-diff-head">
        <span className="diff-file-repo">{repo}</span>
        <span className="faint">/</span>
        <span className="mono review-diff-path" title={path}>{path}</span>
        <span className="spacer" />
        <div className="review-view" role="group" aria-label="Diff layout">
          {(['split', 'unified'] as const).map((view) => (
            <button key={view} className={`btn btn-xs${mode === view ? ' active' : ''}`} aria-pressed={mode === view} onClick={() => {
              setMode(view)
              localStorage.setItem('gurt.diff.view', view)
            }}>
              {view === 'split' ? 'Split' : 'Unified'}
            </button>
          ))}
        </div>
      </div>
      {mode === 'split' && <div className="diff-sides mono">
        <span>{sha ? `${sha.slice(0, 7)}^` : target.kind === 'tree' ? (target.from ? target.from.slice(0, 7) : 'nothing delivered') : 'HEAD'}</span>
        <span>{sha ? sha.slice(0, 7) : target.kind === 'tree' ? `Working tree · ${target.tree.slice(0, 7)}` : 'Working tree'}</span>
      </div>}
      {error && <div className="error review-error" role="alert">{error}</div>}
      {!pair && !error && <div className="tp-empty" role="status">loading diff…</div>}
      {pair?.binary && <div className="tp-empty">binary file — no text diff</div>}
      {pair && !pair.binary && <Suspense fallback={<div className="tp-empty" role="status">loading editor…</div>}>
        <CodeDiff before={pair.before} after={pair.after} path={path} mode={mode} />
      </Suspense>}
    </div>
  )
}
