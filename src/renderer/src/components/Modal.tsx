import { useEffect, useId, useRef, type ReactNode } from 'react'
import { ownsEscape, useDialogFocus } from '../hooks'
import { Icon } from './icons'

export function Modal({
  title,
  titleId,
  onClose,
  dismissible = true,
  wide,
  full,
  width,
  children
}: {
  title: string
  titleId?: string
  onClose: () => void
  dismissible?: boolean
  wide?: boolean
  /** Fill the window (less a margin) — for surfaces that need the room, like the review. */
  full?: boolean
  width?: number
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useDialogFocus(ref)

  // Esc dismisses the modal — unless a nested popup (menu) captured it first.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && dismissible && ownsEscape(ref.current, e)) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, dismissible])

  return (
    <div className="modal-backdrop" onMouseDown={() => { if (dismissible) onClose() }}>
      <div
        ref={ref} tabIndex={-1}
        role="dialog" aria-modal="true" aria-labelledby={titleId}
        className={`modal${wide ? ' modal-wide' : ''}${full ? ' modal-full' : ''}`}
        style={width ? { width } : undefined}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
<<<<<<< HEAD
          <span className="modal-title" id={titleId}>{title}</span>
=======
          <span id={titleId} className="modal-title">{title}</span>
>>>>>>> origin/main
          <span className="spacer" />
          {dismissible && <span className="kbd-tag">esc</span>}
          <button className="icon-sq" onClick={onClose} disabled={!dismissible} title="Close">
            <Icon name="x" size={13} />
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}
