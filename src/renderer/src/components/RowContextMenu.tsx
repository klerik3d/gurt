import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { useMenuKeys, useOutsideClose } from '../hooks'

/** A `role="menu"` popup, mounted while it is open (WAI-ARIA APG Menu Button):
 *  focus goes to its first item (a picker's: the checked one), the arrows
 *  move, Enter/Space choose, and Tab or closing (Escape, an item chosen) hand
 *  focus back to `returnTo()` — by default whatever had it when the menu
 *  opened. An action that keeps the menu open keeps focus in it. Its items are
 *  `<button type="button" role="menuitem" tabIndex={-1}>` — a picker's choices
 *  `role="menuitemradio"` with `aria-checked` — and act on `click`, with
 *  `onMouseDown={keepFocus}`; Escape and outside clicks are the owner's
 *  `useOutsideClose`. */
export function MenuPopup({
  menuRef,
  className,
  style,
  labelledBy,
  onClose,
  returnTo,
  children
}: {
  menuRef?: RefObject<HTMLDivElement | null>
  className: string
  style?: CSSProperties
  labelledBy?: string
  onClose: () => void
  returnTo?: (() => HTMLElement | null | undefined) | undefined
  children: ReactNode
}) {
  const own = useRef<HTMLDivElement>(null)
  const ref = menuRef ?? own
  const keys = useMenuKeys(ref, { onClose, returnTo })
  return (
    <div ref={ref} className={className} style={style} role="menu" tabIndex={-1} aria-labelledby={labelledBy} {...keys}>
      {children}
    </div>
  )
}

/** A row's actions at the pointer instead of behind a button — opened by
 *  right-click (or a trackpad's two-finger tap, which the browser already
 *  maps to the same `contextmenu` event), or from the keyboard by the row's
 *  owner. Closes like any other dropdown: outside click or Escape. Keyboard
 *  and focus are {@link MenuPopup}'s; `returnTo` overrides where focus goes
 *  back to (a tree that keeps its own cursor wants it on the tree). */
export function RowContextMenu({
  x,
  y,
  onClose,
  returnTo,
  children
}: {
  x: number
  y: number
  onClose: () => void
  returnTo?: (() => HTMLElement | null | undefined) | undefined
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useOutsideClose(true, ref, onClose)
  // Anchored at the raw pointer position first, then nudged back on-screen
  // once its real size is known — a menu that opens near the window edge
  // should still land fully inside it, not spill off.
  const [pos, setPos] = useState({ x, y })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const margin = 6
    const rect = el.getBoundingClientRect()
    setPos({
      x: Math.max(margin, Math.min(x, window.innerWidth - rect.width - margin)),
      y: Math.max(margin, Math.min(y, window.innerHeight - rect.height - margin))
    })
  }, [x, y])

  return (
    <MenuPopup
      menuRef={ref}
      className="menu ctx-menu"
      style={{ left: pos.x, top: pos.y }}
      onClose={onClose}
      returnTo={returnTo}
    >
      {children}
    </MenuPopup>
  )
}
