// The two ways out of a session that was set up wrong: copy it into a corrected
// draft, or delete it outright. Both are reachable from every place a session is
// shown (sidebar row, draft/queued pane, chat header), so the confirmation
// wording and the follow-up navigation live here once instead of in each caller.
import { useCallback, useId, useRef, useState, type JSX } from 'react'
import type { SessionInfo } from '../../../shared/types'
import { alertDialog, confirmDialog } from '../dialog'
import { errorText } from '../errorText'
import { keepFocus, useOutsideClose } from '../hooks'
import { Icon } from './icons'
import { MenuPopup } from './RowContextMenu'
import { settleReviewEntry } from '../../../rpm/ui'

/** What either action needs to know about its target — a tree row carries this
 *  much, so the sidebar doesn't have to hold a snapshot to offer them. */
export type SessionTarget = Pick<SessionInfo, 'id' | 'title' | 'container' | 'state'>

/** An executor's RPM reviewer sessions — deleted along with it (Delete, and
 *  Recreate, which deletes the original). Read from the tree at the moment of
 *  asking; a failed read says nothing rather than blocking the dialog. */
async function reviewersOf(id: string): Promise<SessionInfo[]> {
  try {
    const tree = await window.gurt.getTree()
    return tree.workspaces.flatMap((w) => w.tasks.flatMap((t) => t.sessions.filter((x) => x.reviewerOf?.executor === id)))
  } catch {
    return []
  }
}

// A reviewer's container goes down once its turn is over, so a running one
// means a review still in progress.
const reviewing = (reviewers: SessionInfo[]): boolean =>
  reviewers.some((r) => r.state === 'starting' || r.container?.status === 'running')

/** The sentence a confirmation adds when the session's reviewers go too. */
function reviewersNote(reviewers: SessionInfo[]): string {
  if (!reviewers.length) return ''
  const running = reviewing(reviewers)
  return (
    (reviewers.length === 1
      ? 'Its review session is deleted too, with its conversation'
      : `Its ${reviewers.length} review sessions are deleted too, with their conversations`) +
    (running ? ' — a review in progress is stopped.' : '.')
  )
}

/**
 * Ask `ask(note)` — `note` says which reviewers go too — and answer true only
 * when what was confirmed is still all that goes. RPM can create a reviewer
 * (or start a review) while the dialog is open; then the dialog comes back with
 * the new note, saying so, instead of deleting more than the user read.
 */
async function confirmWithReviewers(id: string, ask: (note: string) => Promise<boolean>): Promise<boolean> {
  let shown = await reviewersOf(id)
  let note = reviewersNote(shown)
  for (;;) {
    if (!(await ask(note))) return false
    const now = await reviewersOf(id)
    const known = new Set(shown.map((r) => r.id))
    if (!now.some((r) => !known.has(r.id)) && (reviewing(shown) || !reviewing(now))) return true
    shown = now
    note = `A review started while you were deciding. ${reviewersNote(now)}`
  }
}

/**
 * Confirm, then delete. Resolves true once the delete has been sent — callers
 * use that to step a selection off the row before it disappears (a cancelled
 * dialog must leave the selection exactly where it was).
 */
export async function deleteSession(s: SessionTarget): Promise<boolean> {
  // A session owns its container, so deleting it takes the container down —
  // say so, and say what survives: the clone and whatever is uncommitted in it.
  const ok = await confirmWithReviewers(s.id, (reviewers) =>
    confirmDialog(
      [
        `Delete session "${s.title}"?`,
        s.container && s.container.status !== 'stopped'
          ? 'Its container goes down with it; the clone and any uncommitted changes stay.'
          : '',
        reviewers
      ]
        .filter(Boolean)
        .join(' '),
      { title: 'Delete session', confirmText: 'Delete', danger: true }
    )
  )
  if (!ok) return false
  window.gurt.sessionDelete(s.id).catch((e: unknown) => alertDialog(errorText(e)))
  return true
}

/** Copy into a draft of the same task and hand the copy to `onCreated` (which
 *  selects it — the copy exists to be corrected, so it should be on screen). */
export async function duplicateSession(
  id: string,
  onCreated?: (info: SessionInfo) => void
): Promise<void> {
  try {
    // RPM copies a review draft's entry at the copy: the form's last choices must be in main first.
    await settleReviewEntry(id)
    // Main takes back a copy that did not get the review settings, and the call fails (`drafts.copied`).
    const copy = await window.gurt.sessionDuplicate(id)
    onCreated?.(copy)
  } catch (e) {
    await alertDialog(errorText(e))
  }
}

/**
 * Confirm, then turn a launched session back into a draft with the same
 * configuration (`sessionRecreate`). Hands the new draft to `onCreated` — it
 * has a new id, and it exists to be corrected, so it should be on screen.
 * Resolves true once the draft exists (a cancelled dialog changes nothing).
 */
export async function recreateSession(
  s: SessionTarget,
  onCreated?: (info: SessionInfo) => void
): Promise<boolean> {
  const ok = await confirmWithReviewers(s.id, (reviewers) =>
    confirmDialog(
      `Recreate session "${s.title}" as a draft? Its conversation is discarded and any running turn is stopped` +
        (s.container ? ', and its container goes down' : '') +
        '. ' +
        (reviewers ? `${reviewers} ` : '') +
        'The configuration and first prompt stay, ready to edit and launch again; the clone and any uncommitted changes stay too.',
      { title: 'Recreate session', confirmText: 'Recreate', danger: true }
    )
  )
  if (!ok) return false
  try {
    onCreated?.(await window.gurt.sessionRecreate(s.id))
    return true
  } catch (e) {
    await alertDialog(errorText(e))
    return false
  }
}

/**
 * Overflow menu for a session pane's header — the only delete affordance a
 * *started* session has, since its pane is the chat. Behind a menu rather than a
 * bare button: one stray click next to "stop" should not end a running session,
 * and the confirmation is not the only thing that should stand in the way.
 */
export function SessionMenu({
  info,
  onSelect,
  onDeleted
}: {
  info: SessionTarget
  onSelect: (id: string) => void
  onDeleted: () => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const buttonId = useId()
  const close = useCallback(() => setOpen(false), [])
  useOutsideClose(open, ref, close)

  return (
    <div className="session-menu" ref={ref}>
      <button
        ref={buttonRef}
        id={buttonId}
        type="button"
        className={`icon-sq ${open ? 'active' : ''}`}
        title="Session actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="dots" size={15} />
      </button>
      {open && (
        <MenuPopup
          className="menu session-menu-pop"
          labelledBy={buttonId}
          onClose={close}
          returnTo={() => buttonRef.current}
        >
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="menu-item"
            onMouseDown={keepFocus}
            onClick={() => {
              setOpen(false)
              void duplicateSession(info.id, (copy) => onSelect(copy.id))
            }}
          >
            <Icon name="copy" size={13} className="faint" />
            <span>Duplicate</span>
          </button>
          {info.state !== 'draft' && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="menu-item"
              onMouseDown={keepFocus}
              onClick={() => {
                setOpen(false)
                void recreateSession(info, (draft) => onSelect(draft.id))
              }}
            >
              <Icon name="history" size={13} className="faint" />
              <span>Recreate…</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="menu-item"
            onMouseDown={keepFocus}
            onClick={() => {
              setOpen(false)
              void window.gurt.archiveSession(info.id).then(onDeleted).catch((error: unknown) => alertDialog(errorText(error)))
            }}
          >
            <Icon name="archive" size={13} className="faint" />
            <span>Archive session</span>
          </button>
          <div className="menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="menu-item danger"
            onMouseDown={keepFocus}
            onClick={() => {
              setOpen(false)
              void deleteSession(info).then((deleted) => deleted && onDeleted())
            }}
          >
            <Icon name="trash" size={13} className="faint" />
            <span>Delete session</span>
          </button>
        </MenuPopup>
      )}
    </div>
  )
}
