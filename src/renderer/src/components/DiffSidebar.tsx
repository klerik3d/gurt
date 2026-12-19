import { useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react'
import {
  targetKey,
  isActionable,
  isDelivered,
  type ChangedFile,
  type DiffTarget,
  type RepoChanges
} from '../../../shared/types'
import { run } from '../async'
import { Icon } from './icons'
import { keepFocus } from '../hooks'
import { RowContextMenu } from './RowContextMenu'
import { commitInputId, GitPushModal } from './GitActions'
import { FileTreeRow } from './FileTreeRow'

export type FileLayout = 'list' | 'tree'
export interface DiffFileSelection {
  ws: string
  task: string
  repo: string
  path: string
  target?: DiffTarget | undefined
}

interface FileNode {
  name: string
  path: string
  file?: ChangedFile
  children: Map<string, FileNode>
}

function fileTree(files: ChangedFile[]): FileNode[] {
  const root = new Map<string, FileNode>()
  for (const file of files) {
    let children = root
    let path = ''
    const parts = file.path.split('/')
    parts.forEach((name, i) => {
      path = path ? `${path}/${name}` : name
      let node = children.get(name)
      if (!node) {
        node = { name, path, children: new Map() }
        children.set(name, node)
      }
      if (i === parts.length - 1) node.file = file
      children = node.children
    })
  }
  return [...root.values()]
}

/** One visible line under a task in diff mode — the rows the sidebar's arrow
 *  keys walk, built by the same function the rendering reads so the two can't
 *  drift apart. */
export type DiffRow =
  | { kind: 'repo'; repo: string }
  | { kind: 'group'; repo: string; target: DiffTarget; label: string; pushed?: boolean }
  | { kind: 'folder'; target: DiffTarget; repo: string; path: string; name: string; depth: number }
  | { kind: 'file'; target: DiffTarget; repo: string; path: string; file: ChangedFile; depth: number; flat: boolean }

export const diffRowKey = (r: { kind: DiffRow['kind']; repo: string; path?: string; target?: DiffTarget | undefined }): string =>
  r.kind === 'repo' ? `repo:${r.repo}` : `${r.kind}:${r.repo}:${targetKey(r.target ?? { kind: 'uncommitted' })}:${r.path ?? ''}`

export const groupKey = (ws: string, task: string, repo: string, target: DiffTarget): string =>
  JSON.stringify([ws, task, repo, target])

/** Folding the sidebar owns — repos start closed, folders open. */
export interface DiffFolding {
  repoOpen: (repo: string) => boolean
  groupOpen: (repo: string, target: DiffTarget) => boolean
  groupFiles: (repo: string, target: DiffTarget) => { files?: ChangedFile[]; error?: string } | undefined
  folderOpen: (repo: string, path: string, target: DiffTarget) => boolean
}

/** Everything a task's repositories need from the tree they sit in. */
export interface DiffNav extends DiffFolding {
  setRepoOpen: (repo: string, open: boolean) => void
  setGroupOpen: (repo: string, target: DiffTarget, open: boolean) => void
  setFolderOpen: (repo: string, path: string, target: DiffTarget, open: boolean) => void
  /** Key of the row the tree's cursor is on, when it is in this task. */
  cursor: string | null
  /** A click landed on this row: move the cursor there, focus back on the tree. */
  point: (row: DiffRow) => void
  busy: (repo: string) => boolean
  act: (repo: string, fn: () => Promise<void>) => Promise<boolean>
  menu: { repo: string; x: number; y: number; target?: DiffTarget } | null
  setMenu: (menu: { repo: string; x: number; y: number; target?: DiffTarget } | null) => void
}

export function diffRows(changes: RepoChanges[], layout: FileLayout, folding: DiffFolding): DiffRow[] {
  return changes.flatMap((r): DiffRow[] => [
    { kind: 'repo', repo: r.repo },
    ...(folding.repoOpen(r.repo) ? groupRows(r, layout, folding) : [])
  ])
}

function groupRows(r: RepoChanges, layout: FileLayout, folding: DiffFolding): DiffRow[] {
  const groups: Extract<DiffRow, { kind: 'group' }>[] = [
    ...(r.files.length ? [{ kind: 'group' as const, repo: r.repo, target: { kind: 'uncommitted' as const }, label: 'Uncommitted' }] : []),
    ...(!r.integrated ? r.commits.map((c) => ({
      kind: 'group' as const, repo: r.repo, target: { kind: 'commit' as const, sha: c.sha },
      label: c.subject, pushed: c.pushed
    })) : [])
  ]
  return groups.flatMap((group) => [group, ...(folding.groupOpen(r.repo, group.target)
    ? fileRows(r.repo, group.target.kind === 'uncommitted' ? r.files : folding.groupFiles(r.repo, group.target)?.files ?? [], group.target, layout, folding)
    : [])])
}

function fileRows(repo: string, files: ChangedFile[], target: DiffTarget, layout: FileLayout, folding: DiffFolding): DiffRow[] {
  if (layout === 'list')
    return [...files]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((file) => ({ kind: 'file', repo, target, path: file.path, file, depth: 0, flat: true }))
  const out: DiffRow[] = []
  const walk = (nodes: FileNode[], depth: number) => {
    for (const node of [...nodes].sort((a, b) => Number(!!a.file) - Number(!!b.file) || a.name.localeCompare(b.name))) {
      if (node.file) {
        out.push({ kind: 'file', repo, target, path: node.path, file: node.file, depth, flat: false })
        continue
      }
      out.push({ kind: 'folder', repo, target, path: node.path, name: node.name, depth })
      if (folding.folderOpen(repo, node.path, target)) walk([...node.children.values()], depth + 1)
    }
  }
  walk(fileTree(files), 0)
  return out
}

/** Rows are buttons for the click, not for focus: the tree holds the caret and
 *  walks them with its own cursor, so a click must not leave focus on one. */
const keepTreeFocus = (e: ReactMouseEvent) => e.preventDefault()

export function TaskRepositories({ ws, task, changes, layout, selection, nav }: {
  ws: string
  task: string
  changes: RepoChanges[] | undefined
  layout: FileLayout
  selection: DiffFileSelection | null
  nav: DiffNav
}) {
  if (!changes) return <div className="sb-empty" style={{ '--level': 1 } as CSSProperties} role="status">Loading repositories…</div>
  if (!changes.length) return <div className="sb-empty" style={{ '--level': 1 } as CSSProperties}>No repositories yet</div>
  return (
    <div role="group">
      {changes.map((repo) => (
        <Repository
          key={repo.repo}
          ws={ws}
          task={task}
          repo={repo}
          layout={layout}
          nav={nav}
          activeTarget={selection?.target}
          activePath={selection?.ws === ws && selection.task === task && selection.repo === repo.repo
            ? selection.path : null}
        />
      ))}
    </div>
  )
}

function Repository({ ws, task, repo: r, layout, nav, activePath, activeTarget }: {
  ws: string
  task: string
  repo: RepoChanges
  layout: FileLayout
  nav: DiffNav
  activeTarget?: DiffTarget | undefined
  activePath: string | null
}) {
  const open = nav.repoOpen(r.repo)
  const menu = nav.menu?.repo === r.repo ? nav.menu : null
  const setMenu = (m: { x: number; y: number } | null) => nav.setMenu(m && { repo: r.repo, ...m })
  const repoRow: DiffRow = { kind: 'repo', repo: r.repo }
  const [pushing, setPushing] = useState(false)
  const busy = nav.busy(r.repo)
  const hasChanges = isActionable(r) || isDelivered(r)
  const act = (fn: () => Promise<void>) => nav.act(r.repo, fn)

  return (
    <div className="diff-repo" aria-busy={busy}>
      <FileTreeRow
        className="diff-repo-row" labelClassName="diff-repo-name" label={r.repo} depth={1} icon="branch"
        cursor={nav.cursor === diffRowKey(repoRow)} open={open}
        title={`${r.repo} · ${r.files.length} changed files${busy ? ' · working…' : ''}`}
        onMouseDown={keepTreeFocus}
        onClick={() => {
          nav.point(repoRow)
          nav.setRepoOpen(r.repo, !open)
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          nav.point(repoRow)
          setMenu({ x: e.clientX, y: e.clientY })
        }}
      >
        <span
          className={`diff-repo-dot${hasChanges ? ' changed' : ''}${isDelivered(r) ? ' delivered' : ''}`}
          title={isActionable(r) ? 'Uncommitted or unpushed changes' : isDelivered(r) ? 'Pushed · awaiting merge' : 'No changes'}
        />
        <span className="spacer" />
        <span className="diff-counts mono" title="Uncommitted tracked lines">
          <span className="ins">+{r.insertions}</span>
          <span className="del">−{r.deletions}</span>
        </span>
        <span
          className={`diff-behind mono${r.behind ? ' behind' : ''}${r.conflicted ? ' red' : ''}`}
          title={r.conflicted ? 'Merge conflicts — resolve and commit' : `${r.behind} commits behind ${r.defaultBranch}`}
        >
          {r.conflicted ? '!' : `↓${r.behind}`}
        </span>
      </FileTreeRow>
      {open && (
        <div className="diff-files" role="group" aria-label={`Changed files in ${r.repo}`}>
          {groupRows(r, layout, nav).map((row) => row.kind === 'group'
            ? <ChangeGroup key={diffRowKey(row)} row={row} nav={nav} files={row.target.kind === 'uncommitted' ? r.files : undefined} />
            : row.kind === 'folder'
              ? <Folder key={diffRowKey(row)} row={row} nav={nav} />
              : row.kind === 'file' && <FileRow key={diffRowKey(row)} row={row} nav={nav} active={activePath === row.path && targetKey(activeTarget ?? { kind: 'uncommitted' }) === targetKey(row.target)} />)}
        </div>
      )}
      {menu && (
        <RowContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
          <button type="button" role="menuitem" tabIndex={-1} onMouseDown={keepFocus} className="menu-item diff-menu-action" disabled={busy} onClick={run(async () => {
            setMenu(null)
            await act(() => window.gurt.changesOpenTerminal(ws, task, r.repo))
          })}><Icon name="terminal" size={13} /> Open in Terminal</button>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            onMouseDown={keepFocus}
            className="menu-item diff-menu-action"
            disabled={busy || r.conflicted}
            onClick={run(async () => {
              setMenu(null)
              await act(() => window.gurt.changesUpdateFromMain(ws, task, r.repo, 'merge'))
            })}
          >
            <Icon name="history" size={13} /> Merge pull from {r.defaultBranch}
          </button>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            onMouseDown={keepFocus}
            className="menu-item diff-menu-action"
            disabled={busy || r.conflicted}
            onClick={run(async () => {
              setMenu(null)
              await act(() => window.gurt.changesUpdateFromMain(ws, task, r.repo, 'rebase'))
            })}
          >
            <Icon name="branch" size={13} /> Rebase onto {r.defaultBranch}
          </button>
          <button type="button" role="menuitem" tabIndex={-1} onMouseDown={keepFocus} className="menu-item diff-menu-action" disabled={busy || !r.dirty} onClick={() => {
            setMenu(null)
            document.getElementById(commitInputId(ws, task, r.repo))?.focus()
          }}>
            <Icon name="plus" size={13} /> Commit changes…
          </button>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            onMouseDown={keepFocus}
            className="menu-item diff-menu-action"
            disabled={busy || r.integrated || !r.commits.some((c) => !c.pushed)}
            onClick={() => { setMenu(null); setPushing(true) }}
          >
            <Icon name="send" size={13} /> Push changes…
          </button>
          {!r.local && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              onMouseDown={keepFocus}
              className="menu-item diff-menu-action"
              disabled={busy || r.integrated || r.commits.length === 0}
              title="Push the branch if needed, then open the pull request in the browser"
              onClick={run(async () => {
                setMenu(null)
                await act(async () => {
                  if (r.commits.some((c) => !c.pushed)) await window.gurt.changesPush(ws, task, r.repo)
                  await window.gurt.changesOpenPr(ws, task, r.repo)
                })
              })}
            >
              <Icon name="pull-request" size={13} /> Create PR
            </button>
          )}
          {r.local && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              onMouseDown={keepFocus}
              className="menu-item diff-menu-action"
              disabled={busy || r.integrated || r.behind > 0 || r.commits.length === 0}
              onClick={run(async () => {
                setMenu(null)
                await act(() => window.gurt.changesMergeToMain(ws, task, r.repo))
              })}
            >
              <Icon name="branch" size={13} /> Merge into {r.defaultBranch}
            </button>
          )}
        </RowContextMenu>
      )}
      {pushing && <GitPushModal repo={r.repo} busy={busy} onClose={() => setPushing(false)}
        onPush={(options) => act(() => window.gurt.changesPush(ws, task, r.repo, options))} />}
    </div>
  )
}

function ChangeGroup({ row, nav, files }: { row: Extract<DiffRow, { kind: 'group' }>; nav: DiffNav; files?: ChangedFile[] | undefined }) {
  const open = nav.groupOpen(row.repo, row.target)
  const state = files ? { files } : nav.groupFiles(row.repo, row.target)
  return <>
    <FileTreeRow className="diff-file-row diff-change-group" labelClassName="diff-file-name"
      label={row.label} depth={2} icon={row.target.kind === 'commit' ? 'branch' : 'folder'}
      cursor={nav.cursor === diffRowKey(row)} open={open} title={row.label}
      beforeLabel={row.target.kind === 'commit' ? <span className="commit-sha mono">{row.target.sha.slice(0, 7)}</span> : undefined}
      onMouseDown={keepTreeFocus} onClick={() => { nav.point(row); nav.setGroupOpen(row.repo, row.target, !open) }}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        nav.point(row)
        nav.setMenu({ repo: row.repo, target: row.target, x: e.clientX, y: e.clientY })
      }}>
      {row.target.kind === 'commit' && <span className={`tag ${row.pushed ? 'tag-green' : ''}`}>{row.pushed ? 'pushed' : 'local'}</span>}
    </FileTreeRow>
    {open && (!state?.files || state.files.length === 0) && (state?.error
      ? <div className="diff-files-empty error" role="alert">{state.error}</div>
      : state?.files
        ? <div className="diff-files-empty">No changed files</div>
        : <div className="diff-files-empty" role="status">Loading files…</div>)}
  </>
}

function Folder({ row, nav }: { row: Extract<DiffRow, { kind: 'folder' }>; nav: DiffNav }) {
  const open = nav.folderOpen(row.repo, row.path, row.target)
  return (
    <FileTreeRow
      className="diff-file-row diff-folder" labelClassName="diff-file-name"
      label={row.name} depth={3 + row.depth} icon="folder" open={open}
      cursor={nav.cursor === diffRowKey(row)}
      onMouseDown={keepTreeFocus}
      onClick={() => {
        nav.point(row)
        nav.setFolderOpen(row.repo, row.path, row.target, !open)
      }}
    />
  )
}

function FileRow({ row, nav, active }: {
  row: Extract<DiffRow, { kind: 'file' }>
  nav: DiffNav
  active: boolean
}) {
  const { file, flat } = row
  const slash = file.path.lastIndexOf('/')
  return (
    <FileTreeRow
      className="diff-file-row" labelClassName="diff-file-name"
      label={file.path.slice(slash + 1)} depth={3 + row.depth} icon="file"
      selected={active} cursor={nav.cursor === diffRowKey(row)}
      title={file.path}
      aria-pressed={active}
      onMouseDown={keepTreeFocus}
      onClick={() => nav.point(row)}
    >
      {flat && slash >= 0 && <span className="diff-file-dir">{file.path.slice(0, slash)}</span>}
      <span className={`file-status st-${file.status}`}>{file.status}</span>
    </FileTreeRow>
  )
}
