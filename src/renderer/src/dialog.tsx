import { useCallback, useEffect, useId, useRef, useState, type JSX } from 'react'
import { useDialogFocus } from './hooks'

/**
 * App-native replacement for `window.alert` / `window.confirm`. The OS chrome of
 * the built-in dialogs looks foreign inside the app, so every warning/confirm is
 * routed through {@link DialogHost} — a single in-app modal mounted at the root.
 *
 * The two entry points are plain functions (not hooks) so any code — event
 * handlers, promise `catch`, non-component modules — can call them exactly like
 * the native ones, just `await`-ed:
 *   `void alertDialog('boom')`  ·  `if (await confirmDialog('Delete?')) …`
 */

interface DialogRequest {
  message: string
  title?: string
  confirmText?: string
  cancelText?: string
  /** Destructive action — the confirm button reads as a warning. */
  danger?: boolean
}

interface ActiveDialog extends DialogRequest {
  kind: 'alert' | 'confirm'
  resolve: (ok: boolean) => void
}

/** Module-level bridge into the mounted host; null until it renders. */
let enqueue: ((d: ActiveDialog) => void) | null = null

function request(kind: 'alert' | 'confirm', req: DialogRequest): Promise<boolean> {
  if (!enqueue) {
    // No host mounted (shouldn't happen in-app) — degrade to native chrome.
    return Promise.resolve(kind === 'confirm' ? window.confirm(req.message) : (window.alert(req.message), true))
  }
  const push = enqueue
  return new Promise<boolean>((resolve) => push({ ...req, kind, resolve }))
}

/** In-app alert. Resolves once dismissed. */
export const alertDialog = (message: string, opts?: Omit<DialogRequest, 'message'>): Promise<boolean> =>
  request('alert', { message, ...opts })

/** In-app confirm. Resolves true if the user confirmed, false otherwise. */
export const confirmDialog = (message: string, opts?: Omit<DialogRequest, 'message'>): Promise<boolean> =>
  request('confirm', { message, ...opts })

/** Root-mounted host that renders queued dialogs one at a time. */
export function DialogHost(): JSX.Element | null {
  const [queue, setQueue] = useState<ActiveDialog[]>([])
  const current = queue[0]

  useEffect(() => {
    enqueue = (d) => setQueue((q) => [...q, d])
    return () => {
      enqueue = null
    }
  }, [])

  const close = useCallback((ok: boolean) => {
    setQueue((q) => {
      const head = q[0]
      if (head) queueMicrotask(() => head.resolve(ok))
      return q.slice(1)
    })
  }, [])

  if (!current) return null
  return <DialogView current={current} close={close} />
}

/** Mounted for as long as the queue is non-empty (not per dialog), so focus
 *  returns to the opener once, when the queue drains — not between dialogs. */
function DialogView({ current, close }: { current: ActiveDialog; close: (ok: boolean) => void }): JSX.Element {
  const okRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const messageId = useId()

  // Focus the default action and wire Enter/Esc while a dialog is open. For a
  // destructive confirm the safe button is the default — Enter must not delete;
  // confirming takes a deliberate Tab or click.
  useDialogFocus(dialogRef, {
    initial: () => (current.danger ? cancelRef.current ?? okRef.current : okRef.current),
    refocusKey: current
  })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        close(false)
      } else if (e.key === 'Enter') {
        // Enter confirms only from the default action. On any other element of
        // the dialog — Cancel, or the container a click on the message focuses —
        // it must not: Cancel gets its own activation, the rest does nothing.
        // With focus outside the dialog a destructive confirm still refuses:
        // confirming takes a deliberate Tab or click.
        const a = document.activeElement
        if (a !== okRef.current && (current.danger || dialogRef.current?.contains(a))) return
        e.preventDefault()
        close(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [close, current.danger])

  return (
    <div className="modal-backdrop" onMouseDown={() => close(false)}>
      <div
        ref={dialogRef} tabIndex={-1}
        className="dialog"
        role="alertdialog" aria-modal="true"
        aria-labelledby={current.title ? titleId : undefined}
        aria-label={current.title ? undefined : current.kind === 'confirm' ? 'Confirm' : 'Alert'}
        aria-describedby={messageId}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {current.title && <div id={titleId} className="dialog-title">{current.title}</div>}
        <div id={messageId} className="dialog-message">{current.message}</div>
        <div className="dialog-buttons">
          {current.kind === 'confirm' && (
            <button ref={cancelRef} className="dialog-cancel" onClick={() => close(false)}>
              {current.cancelText ?? 'Cancel'}
            </button>
          )}
          <button
            ref={okRef}
            className={`dialog-ok${current.danger ? ' danger' : ''}`}
            onClick={() => close(true)}
          >
            {current.confirmText ?? (current.kind === 'confirm' ? 'OK' : 'Dismiss')}
          </button>
        </div>
      </div>
    </div>
  )
}
