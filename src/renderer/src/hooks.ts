import { useEffect, useMemo, useRef, type RefObject } from 'react'

/** Close a popup on an outside mousedown or Escape while `open`. */
export function useOutsideClose(
  open: boolean,
  ref: RefObject<HTMLElement | null>,
  close: () => void
): void {
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close()
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open, ref, close])
}

/** Where focus follows a control that a state change swaps for another one —
 *  a collapsed row for its expanded card's head and back, "+ credential" for
 *  the linked chip's ×. Left alone, React unmounts the focused element and
 *  focus falls to <body>, so a keyboard user has to Tab in from the top.
 *
 *  `carry(key, from)`, called just before the state change, notes that focus
 *  is to follow if it is inside `from` (a mouse click that left focus
 *  elsewhere carries nothing). The element rendered with `ref={target(key)}`
 *  takes it as it mounts. A carry that no target picks up by the end of the
 *  task is dropped, so it can't steal focus later. */
export function useCarriedFocus(): {
  carry: (key: string, from: Element | null) => void
  target: (key: string) => (el: HTMLElement | null) => void
} {
  const pending = useRef<string | null>(null)
  return useMemo(
    () => ({
      carry: (key, from) => {
        if (!from?.contains(document.activeElement)) return
        pending.current = key
        setTimeout(() => {
          if (pending.current === key) pending.current = null
        })
      },
      target: (key) => (el) => {
        if (el && pending.current === key) {
          pending.current = null
          el.focus()
        }
      }
    }),
    []
  )
}
