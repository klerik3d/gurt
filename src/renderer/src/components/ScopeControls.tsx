import type { Tree } from '../../../shared/types'
import { branchChangeProblem } from '../../../shared/scopeName'
import { errorText } from '../errorText'
import { useId, useRef, useState, type ReactNode } from 'react'
import { useOutsideClose } from '../hooks'
import { SORT_DIR_LABEL, SORT_KEY_LABEL, type ScopeListController, type TaskSortDir, type TaskSortKey } from '../useScopeList'
import { Dot, Icon } from './icons'

export function ScopeSort({ controller, disabled }: { controller: ScopeListController; disabled: boolean }) {
  const { sort, setSort } = controller
  const [open, setOpen] = useState(false)
  const popRef = useRef<HTMLDivElement>(null)
  useOutsideClose(open, popRef, () => setOpen(false))
  return <div className="sb-sort" ref={popRef}>
    <button className={`icon-sq${open ? ' active' : ''}`} disabled={disabled} aria-expanded={open}
      title={`Sort scopes · ${SORT_KEY_LABEL[sort.key]}, ${SORT_DIR_LABEL[sort.key][sort.dir]}`}
      onClick={() => setOpen((value) => !value)}>
      <Icon name="sort" size={14} style={sort.dir === 'desc' ? { transform: 'scaleY(-1)' } : undefined} />
    </button>
    {open && <div className="menu sb-sort-menu">
      {(['name', 'created'] as TaskSortKey[]).map((key) => <button key={key} type="button" aria-pressed={sort.key === key}
        className={`menu-item ${sort.key === key ? 'active' : ''}`} onClick={() => setSort({ ...sort, key })}>
        <Dot tone={sort.key === key ? 'accent' : 'faint'} hollow={sort.key !== key} size={6} />
        {SORT_KEY_LABEL[key]}
      </button>)}
      <div className="menu-sep" />
      {(['asc', 'desc'] as TaskSortDir[]).map((dir) => <button key={dir} type="button" aria-pressed={sort.dir === dir}
        className={`menu-item ${sort.dir === dir ? 'active' : ''}`} onClick={() => setSort({ ...sort, dir })}>
        <Dot tone={sort.dir === dir ? 'accent' : 'faint'} hollow={sort.dir !== dir} size={6} />
        {SORT_DIR_LABEL[sort.key][dir]}
      </button>)}
    </div>}
  </div>
}

/** Accordion mode: every scope folded but the active one. It sits right of
 *  the panel title and reads the same in Agents, Git and Files. */
export function ScopeFocusToggle({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  const title = on ? 'Only the active scope open · on' : 'Only the active scope open · off'
  return <button className={`icon-sq${on ? ' active' : ''}`} title={title} aria-label="Only the active scope open"
    aria-pressed={on} onClick={onToggle}>
    <Icon name="focus" size={14} />
  </button>
}

/** `children` sit to the right of the field, on the same line: mode-specific
 *  actions live here rather than in the header, so the header — and every row
 *  under it — keeps one height in every mode. */
export function ScopeFilter({ controller, onFocusTree, children }: { controller: ScopeListController; onFocusTree: () => void; children?: ReactNode }) {
  const { query, setQuery, error } = controller
  const errorId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  return <div className="sb-filter-wrap">
    <div className="sb-filter-row">
      <div className={`sb-filter${error ? ' invalid' : ''}`}>
        <Icon name="search" size={12} />
        <input ref={inputRef} value={query} aria-label="Filter scopes (regular expression)"
          aria-invalid={!!error} aria-describedby={error ? errorId : undefined} spellCheck={false}
          onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setQuery(''); onFocusTree() }
            if (event.key === 'ArrowDown' || event.key === 'Enter') { event.preventDefault(); onFocusTree() }
          }} />
        {query && <button className="icon-sq" title="Clear scope filter" aria-label="Clear scope filter"
          onClick={() => { setQuery(''); inputRef.current?.focus() }}><Icon name="x" size={12} /></button>}
      </div>
      {children}
    </div>
    {error && <div className="sb-filter-error" id={errorId} role="alert">{error}</div>}
  </div>
}

export function ScopeBranchField({ tree, ws, task, review }: {
  tree: Tree | null
  ws: string
  task: string
  review?: boolean
}) {
  const workspace = tree?.workspaces.find(w => w.name === ws)
  const scope = workspace?.tasks.find(t => t.name === task)
  if (!workspace || !scope) return null
  return <BranchEditor key={JSON.stringify([ws, task, scope.branch])} workspace={workspace} scope={scope} review={!!review} />
}

type Workspace = Tree['workspaces'][number]

function BranchEditor({ workspace, scope, review }: {
  workspace: Workspace
  scope: Workspace['tasks'][number]
  review: boolean
}) {
  const [value, setValue] = useState(scope.branch)
  const [attempted, setAttempted] = useState(false)
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const id = useId()
  if (scope.branchLocked) return <div className="tp-section">
    <span className="seclabel">BRANCH</span> <code>{scope.branch}</code>{' '}
    <span className="dim">Fixed because this scope has clones.{review && ' For a different PR head, use another scope.'}</span>
  </div>

  const others = [...workspace.tasks, ...workspace.proactive, ...workspace.watchers]
    .filter(t => t.name !== scope.name).map(t => t.branch ?? t.name)
  const problem = branchChangeProblem(scope.branch, value, false, others)
  const error = attempted ? problem : null
  const save = async () => {
    setAttempted(true)
    setFailure('')
    if (problem) {
      requestAnimationFrame(() => input.current?.focus())
      return
    }
    try {
      setBusy(true)
      await window.gurt.setTaskBranch(workspace.name, scope.name, value)
    } catch (e) {
      setFailure(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return <form className="tp-section" onSubmit={e => { e.preventDefault(); void save() }}>
    <label htmlFor={id} className="tp-sec-head">
      <span className="seclabel">{review ? 'SET SCOPE BRANCH TO PR HEAD' : 'BRANCH'}</span>
      <span className="fld-hint">required</span>
    </label>
    <div className="fld-inline">
      <input className="input mono" id={id} ref={input} value={value} readOnly={busy} spellCheck={false} aria-required="true"
        aria-invalid={!!error} aria-describedby={error ? id + '-error' : undefined} data-problem={error || undefined}
        onChange={e => { setValue(e.target.value); setFailure('') }} />{' '}
      <button className="btn" disabled={busy}>Set branch</button>
    </div>
    {error && <div id={id + '-error'} className="error">{error}</div>}
    <span className="tp-sec-hint">Current branch: {scope.branch}. Fixed after the first clone.</span>
    {failure && <div className="error" role="alert">{failure}</div>}
  </form>
}
