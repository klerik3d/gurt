import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import type { PublishResult, RepoConfig, Tree } from '../../../../shared/types'
import {
  credentialKindLabel,
  isGitKind,
  resolveForRepo,
  type CredentialEntry
} from '../../../../shared/credentials'
import { canonicalRepoId } from '../../../../shared/repoId'
import { focusMenuItem, keepFocus, onMenuKeyDown, useBusy, useCarriedFocus, useOutsideClose } from '../../hooks'
import { confirmDialog } from '../../dialog'
import { Icon } from '../icons'
import { Modal } from '../Modal'
import { saveRepo } from './repoSave'
import { run } from '../../async'
import { FieldProblem, problemAria, stripProtocol, useSaveCheck } from './shared'
import { NewCredentialForm } from './NewCredentialForm'
import { CONTAINER_ROOT } from '../../../../shared/files'
import { errorText } from '../../errorText'

// ---- Repos — the workspace's repo identities (url + credential) ----

export function ReposSection({ tree, ws }: { tree: Tree | null; ws: string | null }) {
  const [editing, setEditing] = useState<RepoConfig | null>(null)
  const [adding, setAdding] = useState(false)
  const wsData = tree?.workspaces.find((w) => w.name === ws)
  const repos = wsData?.repos ?? []

  return (
    <>
      <div className="set-head">
        <div className="set-title-wrap">
          <span className="set-title">Repos</span>
          <span className="set-count mono">
            {repos.length} repo{repos.length === 1 ? '' : 's'}
            {ws ? ` · ${ws}` : ''}
          </span>
        </div>
        <span className="spacer" />
        <button className="btn btn-primary" disabled={!ws} onClick={() => setAdding(true)}>
          + New repo
        </button>
      </div>
      <div className="set-list">
        {repos.map((r) => (
          <div key={r.name} className="set-row">
            <span className="set-row-label">{r.name}</span>
            <span className="set-row-url mono">
              {r.local ? 'local · not published' : stripProtocol(r.url)}
            </span>
            <button className="btn-link" onClick={() => setEditing(r)}>
              edit
            </button>
          </div>
        ))}
        {repos.length === 0 && (
          <div className="tp-dashed">No repos yet — add one to clone in a session</div>
        )}
      </div>
      {(editing || adding) && ws && (
        <RepoModal
          key={editing?.name ?? '__new'}
          ws={ws}
          initial={editing ?? undefined}
          onClose={() => {
            setEditing(null)
            setAdding(false)
          }}
        />
      )}
    </>
  )
}

function RepoModal({
  ws,
  initial,
  onClose
}: {
  ws: string
  initial?: RepoConfig | undefined
  onClose: () => void
}) {
  // A local repo that was created but whose settings did not save stays open as
  // an edit of that repo: saving again must not create it a second time.
  const [created, setCreated] = useState<RepoConfig | undefined>(undefined)
  const current = initial ?? created
  const editing = !!current
  // A new repo is either registered by URL or created by gurt as a local one
  // (docs/requirements-new-projects.md §2); an existing local repo has no url
  // to edit, only a publish to offer.
  const [local, setLocal] = useState(!!initial?.local)
  const [publishing, setPublishing] = useState(false)
  const [name, setName] = useState(initial?.name ?? '')
  const repoUrlLabelId = useId()
  const [url, setUrl] = useState(initial?.url ?? '')
  const [credentialId, setCredentialId] = useState(initial?.credentialId ?? '')
  const [credentials, setCredentials] = useState<CredentialEntry[]>([])
  const [credMenu, setCredMenu] = useState(false)
  // "+ New token…" from the credential menu: the token is made here, verified
  // and stored, and linked to this repo without a trip to Credentials.
  const [creatingCred, setCreatingCred] = useState(false)
  const [error, setError] = useState('')
  const [busy, during] = useBusy<'save' | 'delete'>()
  // The repo's check command — used by review. The user's alone to write: the
  // operator's repo writes are refused for it.
  const [check, setCheck] = useState(initial?.check ?? '')
  const credRef = useRef<HTMLDivElement>(null)
  // The credential picker is a menu button (WAI-ARIA APG): opening it focuses
  // an item, arrows move, Enter/Space pick, Escape returns to the button. The
  // button and the linked chip's × swap places as a credential is linked and
  // unlinked; focus follows whichever replaced the one it was on.
  const credMenuRef = useRef<HTMLDivElement | null>(null)
  const credBtnId = useId()
  const focus = useCarriedFocus()
  const closeCredMenu = useCallback(() => {
    focus.carry('add', credMenuRef.current)
    setCredMenu(false)
  }, [focus])
  useOutsideClose(credMenu, credRef, closeCredMenu)
  /** The item the menu focuses as it mounts. */
  const openAt = useRef<'first' | 'last'>('first')
  const openCredMenu = (at: 'first' | 'last') => {
    openAt.current = at
    setCredMenu(true)
  }
  const credMenuMounted = useCallback((el: HTMLDivElement | null) => {
    credMenuRef.current = el
    focusMenuItem(el, openAt.current)
  }, [])
  const pickCred = (id: string) => {
    focus.carry(id ? 'unlink' : 'add', credMenuRef.current)
    setCredentialId(id)
    setCredMenu(false)
  }
  // Items pick on click (`keepFocus` on mousedown); the keys are the shared menu's.
  const onCredMenuKey = (e: KeyboardEvent<HTMLDivElement>) => onMenuKeyDown(e, () => setCredMenu(false))

  useEffect(() => {
    window.gurt.getCredentials().then((f) => setCredentials(f.credentials)).catch(() => {})
  }, [])

  // docs/design-forms.md: Save checks the two required fields; their messages
  // show once it was tried.
  const saveCheck = useSaveCheck()
  const problemId = useId()
  const nameProblem = name.trim() ? null : 'Enter a name'
  const urlProblem = local || url.trim() ? null : 'Enter the repository URL'
  const shownName = saveCheck.tried && nameProblem
  const shownUrl = saveCheck.tried && urlProblem
  const draft: RepoConfig = {
    name: name.trim(),
    url: url.trim(),
    ...(credentialId ? { credentialId } : {}),
    ...(check.trim() ? { check: check.trim() } : {})
  }

  const linked = credentials.find((c) => c.id === credentialId)
  const resolution = url.trim() ? resolveForRepo(credentials, draft) : null
  const host = url.trim() ? canonicalRepoId(url.trim())?.host : undefined
  const accessNote = !url.trim()
    ? null
    : !host
      ? 'cannot parse a host from the url'
      : resolution?.error
        ? `⚠ ${resolution.error}`
        : linked
          ? null
          : resolution?.entry
            ? `auto → ${resolution.entry.label} · ${credentialKindLabel(resolution.entry.kind)} (${host})`
            : `host credentials (ambient) — ${host}`

  const save = () =>
    saveCheck.passes(nameProblem, urlProblem) &&
    during('save', async () => {
      setError('')
      const result = await saveRepo(window.gurt, ws, draft, editing ? 'update' : local ? 'create-local' : 'add')
      if (result.ok) return onClose()
      if (result.created) setCreated(result.created)
      setError(result.error)
    })

  const del = async () => {
    if (busy) return
    // A local repo's storage goes with it (store.removeRepo) — and it is the
    // only copy of whatever was merged into it, so the prompt says so.
    const message = current!.local
      ? `Delete repo "${current!.name}"? It is local and unpublished — its history, kept only by gurt on this machine, is deleted with it.`
      : `Delete repo "${current!.name}"?`
    if (!(await confirmDialog(message, { title: 'Delete repo', confirmText: 'Delete', danger: true })))
      return
    await during('delete', async () => {
      try {
        await window.gurt.removeRepo(ws, current!.name)
        onClose()
      } catch (e) {
        setError(errorText(e))
      }
    })
  }

  return (
    <Modal title={editing ? 'Edit repo' : 'New repo'} width={500} onClose={onClose} dismissible={!busy}>
      <div className="modal-body env-modal" aria-busy={!!busy} ref={saveCheck.ref}>
        {!editing && (
          <div className="fld">
            <span className="seclabel">SOURCE</span>
            <div className="seg">
              <button
                className={`seg-btn ${!local ? 'active' : ''}`}
                title="A repository that already exists on a forge or git server"
                onClick={() => setLocal(false)}
              >
                existing, by URL
              </button>
              <button
                className={`seg-btn ${local ? 'active' : ''}`}
                title="A new, empty repository kept by gurt on this machine — publish it to a forge later"
                onClick={() => setLocal(true)}
              >
                new, local
              </button>
            </div>
          </div>
        )}
        <label className="fld">
          <span className="fld-head">
            <span className="seclabel">NAME</span>
            <span className="fld-hint">required</span>
          </span>
          <input
            className="input"
            autoFocus={!editing}
            placeholder="checkout-web"
            aria-required
            {...problemAria(shownName, `${problemId}-name`)}
            value={name}
            disabled={editing}
            onChange={(e) => setName(e.target.value)}
          />
          <FieldProblem id={`${problemId}-name`} problem={shownName} />
        </label>

        {local ? (
          <div className="fld">
            <span className="seclabel">STORAGE</span>
            <div className="env-access-note">
              {editing
                ? 'kept by gurt on this machine, not on any forge yet — tasks clone it and "Merge into main" lands their work in it'
                : 'an empty repository with one initial commit, kept by gurt on this machine — no forge or credential needed'}
            </div>
            {editing && (
              <div className="changes-actions">
                <button className="btn btn-sm" onClick={() => setPublishing(true)}>
                  Publish to GitHub…
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="fld">
            <div className="fld-head" id={repoUrlLabelId}>
              <span className="seclabel">REPOSITORY URL</span>
              <span className="fld-hint">required</span>
            </div>
            <input
              aria-labelledby={repoUrlLabelId}
              aria-required
              {...problemAria(shownUrl, `${problemId}-url`)}
              className="input mono"
              placeholder="https://github.com/acme/checkout-web"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
            <FieldProblem id={`${problemId}-url`} problem={shownUrl} />
            <div className="env-access">
              <span className="seclabel">REPO ACCESS</span>
              <div className="env-access-chips" ref={credRef}>
                {linked ? (
                  <span className="chip-tag">
                    <Icon name="key" size={11} className="icon-warn" />
                    {linked.label}
                    <button
                      type="button"
                      className="chip-x"
                      aria-label="Unlink credential"
                      title="Unlink"
                      ref={focus.target('unlink')}
                      onClick={(e) => {
                        focus.carry('add', e.currentTarget)
                        setCredentialId('')
                      }}
                    >
                      ×
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    id={credBtnId}
                    ref={focus.target('add')}
                    className="chip-dashed clickable"
                    aria-haspopup="menu"
                    aria-expanded={credMenu}
                    onClick={() => (credMenu ? setCredMenu(false) : openCredMenu('first'))}
                    onKeyDown={(e) => {
                      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
                      e.preventDefault()
                      openCredMenu(e.key === 'ArrowDown' ? 'first' : 'last')
                    }}
                  >
                    + credential
                  </button>
                )}
                {credMenu && (
                  <div
                    ref={credMenuMounted}
                    className="menu pick-menu"
                    role="menu"
                    aria-labelledby={credBtnId}
                    onKeyDown={onCredMenuKey}
                  >
                    <div
                      className="menu-item"
                      role="menuitem"
                      tabIndex={-1}
                      onMouseDown={keepFocus}
                      onClick={() => pickCred('')}
                    >
                      auto (match by host)
                    </div>
                    {credentials.filter((c) => isGitKind(c.kind)).map((c) => (
                      <div
                        key={c.id}
                        className="menu-item"
                        role="menuitem"
                        tabIndex={-1}
                        onMouseDown={keepFocus}
                        onClick={() => pickCred(c.id)}
                      >
                        <Icon name="key" size={11} className="faint" />
                        {c.label} · {credentialKindLabel(c.kind)}
                      </div>
                    ))}
                    <div className="menu-sep" role="separator" />
                    <div
                      className="menu-item"
                      role="menuitem"
                      tabIndex={-1}
                      onMouseDown={keepFocus}
                      onClick={() => {
                        setCredMenu(false)
                        setCreatingCred(true)
                      }}
                    >
                      + New token…
                    </div>
                  </div>
                )}
                {accessNote && <span className="env-access-note mono">{accessNote}</span>}
              </div>
              {creatingCred && (
                <NewCredentialForm
                  spec={{ kinds: ['git-token'], label: host ?? '', hosts: host ? [host] : [] }}
                  onCancel={() => setCreatingCred(false)}
                  onCreated={(entry) => {
                    setCredentials((prev) => [...prev, entry])
                    setCredentialId(entry.id)
                    setCreatingCred(false)
                  }}
                />
              )}
            </div>
          </div>
        )}

        <label className="fld">
          <span className="seclabel">CHECK</span>
          <input
            className="input mono"
            placeholder="npm run lint && npm test"
            value={check}
            onChange={(e) => setCheck(e.target.value)}
          />
          <div className="env-access-note">
            used by review: run in the session container, from {CONTAINER_ROOT}/{name.trim() || '<repo>'}; empty = no
            check for this repo
          </div>
        </label>

        {error && <div className="error" role="alert">{error}</div>}
      </div>
      <div className="modal-foot">
        {editing && (
          <button className="btn btn-danger-text" disabled={!!busy} onClick={run(del)}>
            {busy === 'delete' ? 'Deleting…' : 'Delete'}
          </button>
        )}
        <span className="spacer" />
        <button className="btn" disabled={!!busy} onClick={onClose}>
          Cancel
        </button>
        <button className="btn btn-primary" disabled={!!busy} onClick={run(save)}>
          {busy === 'save' ? 'Saving…' : 'Save'}
        </button>
      </div>
      {publishing && current && (
        <PublishRepoModal
          ws={ws}
          repo={current}
          onClose={() => setPublishing(false)}
          onPublished={onClose}
        />
      )}
    </Modal>
  )
}

/**
 * Publish a local repo (docs/requirements-new-projects.md §6): one form that
 * creates the GitHub repository, pushes the history there, re-points every
 * clone.
 */
function PublishRepoModal({
  ws,
  repo,
  onClose,
  onPublished
}: {
  ws: string
  repo: RepoConfig
  onClose: () => void
  onPublished: () => void
}) {
  const [credentials, setCredentials] = useState<CredentialEntry[]>([])
  const [credentialId, setCredentialId] = useState('')
  // null until the store has been read: with no GitHub token in it, the form
  // to make one opens by itself, since publishing cannot go anywhere without.
  const [creating, setCreating] = useState<boolean | null>(null)
  const [remoteName, setRemoteName] = useState(repo.name)
  const [owner, setOwner] = useState('')
  const [priv, setPriv] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<PublishResult | null>(null)
  const doneRef = useRef<HTMLButtonElement>(null)
  // This Modal is the same instance across Publish and Published, so its
  // mount-time focus never re-runs: the Publish button that had focus is gone
  // by now. Say where focus goes once the result is showing.
  useEffect(() => {
    if (result) doneRef.current?.focus()
  }, [result])

  // Only a token can create a repository through the forge API, and only on a
  // forge gurt has a provider for — GitHub today.
  const usable = credentials.filter(
    (c) => c.kind === 'git-token' && c.hosts.some((h) => h.includes('github'))
  )
  useEffect(() => {
    window.gurt
      .getCredentials()
      .then((f) => {
        setCredentials(f.credentials)
        const first = f.credentials.find(
          (c) => c.kind === 'git-token' && c.hosts.some((h) => h.includes('github'))
        )
        if (first) setCredentialId((id) => id || first.id)
        setCreating((c) => c ?? !first)
      })
      .catch(() => setCreating((c) => c ?? false))
  }, [])

  const publish = async () => {
    setError('')
    setBusy(true)
    try {
      setResult(
        await window.gurt.publishRepo(ws, repo.name, {
          credentialId,
          remoteName,
          owner,
          private: priv
        })
      )
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  if (result)
    return (
      <Modal title="Published" width={500} onClose={onPublished}>
        <div className="modal-body env-modal">
          <div className="fld">
            <span className="seclabel">REPOSITORY</span>
            <span className="mono">{result.webUrl}</span>
          </div>
        </div>
        <div className="modal-foot">
          <span className="spacer" />
          <button key="done" ref={doneRef} className="btn btn-primary" onClick={onPublished}>
            Done
          </button>
        </div>
      </Modal>
    )

  return (
    <Modal title={`Publish "${repo.name}"`} width={500} onClose={busy ? () => {} : onClose}>
      <div className="modal-body env-modal">
        <div className="fld">
          <span className="seclabel">GITHUB CREDENTIAL</span>
          {usable.length > 0 && (
            <div className="seg">
              {usable.map((c) => (
                <button
                  key={c.id}
                  className={`seg-btn ${credentialId === c.id ? 'active' : ''}`}
                  onClick={() => setCredentialId(c.id)}
                >
                  {c.label}
                </button>
              ))}
              {!creating && (
                <button className="seg-btn" onClick={() => setCreating(true)}>
                  + new token
                </button>
              )}
            </div>
          )}
          {creating && (
            <NewCredentialForm
              spec={{ kinds: ['git-token'], label: 'github.com', hosts: ['github.com'] }}
              onCancel={() => setCreating(false)}
              onCreated={(entry) => {
                setCredentials((prev) => [...prev, entry])
                setCredentialId(entry.id)
                setCreating(false)
              }}
            />
          )}
          {creating === false && !usable.length && (
            <button className="btn btn-sm new-cred-open" onClick={() => setCreating(true)}>
              + New GitHub token
            </button>
          )}
        </div>
        <label className="fld">
          <span className="seclabel">NAME ON GITHUB</span>
          <input className="input" value={remoteName} onChange={(e) => setRemoteName(e.target.value)} />
        </label>
        <label className="fld">
          <span className="seclabel">ORGANIZATION</span>
          <input
            className="input"
            placeholder="empty = the token's own account"
            value={owner}
            onChange={(e) => setOwner(e.target.value)}
          />
        </label>
        <div className="fld">
          <span className="seclabel">VISIBILITY</span>
          <div className="seg">
            <button className={`seg-btn ${priv ? 'active' : ''}`} onClick={() => setPriv(true)}>
              private
            </button>
            <button className={`seg-btn ${!priv ? 'active' : ''}`} onClick={() => setPriv(false)}>
              public
            </button>
          </div>
        </div>
        <div className="env-access-note">
          Every branch is pushed, every task&apos;s clone follows the new origin, and gurt&apos;s local
          copy is removed. Uncommitted work in the clones is untouched.
        </div>
        {error && <div className="error" role="alert">{error}</div>}
      </div>
      <div className="modal-foot">
        <span className="spacer" />
        <button className="btn" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button
          className="btn btn-primary"
          disabled={busy || !credentialId || !remoteName.trim()}
          onClick={run(publish)}
        >
          {busy ? 'Publishing…' : 'Publish'}
        </button>
      </div>
    </Modal>
  )
}
