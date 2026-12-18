import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'

/** Close a popup on an outside mousedown or Escape while `open`. */
export function useOutsideClose(
  open: boolean,
  ref: RefObject<HTMLElement | null>,
  close: (event: MouseEvent | KeyboardEvent) => void
): void {
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close(e)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // A popup behind the topmost dialog (a dropdown left open in the
        // editor under a confirm) leaves Escape to that dialog.
        const top = openDialogs[openDialogs.length - 1]
        if (top && ref.current && !top.contains(ref.current)) return
        e.stopPropagation()
        close(e)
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

const FOCUSABLE = [
  'button',
  '[href]',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable]:not([contenteditable="false"])'
]
  .map((s) => `${s}:not(:disabled)`)
  .join(',')

/** Tabbable descendants of `root`, in DOM order: not disabled, not
 *  tabindex<0, not inside `[inert]`/`[hidden]` and actually rendered. */
function focusablesIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) =>
      el.tabIndex >= 0 &&
      !el.closest('[inert],[hidden]') &&
      el.getClientRects().length > 0 &&
      getComputedStyle(el).visibility !== 'hidden'
  )
}

/** Open dialogs, oldest first. Only the topmost one traps Tab, so an alert
 *  raised from inside a modal is not fought over by the modal's own trap. */
const openDialogs: HTMLElement[] = []

/** True while any modal dialog is open. App-level shortcuts stand down then:
 *  what is behind a modal is inert (APG), so ⌘K must not raise a palette
 *  whose input would then fight the modal's Tab trap. */
export function hasOpenDialog(): boolean {
  return openDialogs.length > 0
}

/** Whether an Escape keydown is for the dialog `el`: it must be the topmost
 *  open dialog (an alertdialog raised from a modal answers first) and nothing
 *  must have handled the key already (the alertdialog preventDefaults it). */
export function ownsEscape(el: HTMLElement | null, e: KeyboardEvent): boolean {
  return !e.defaultPrevented && !!el && openDialogs[openDialogs.length - 1] === el
}

/** Where focus lands when the element that opened a dialog is gone (a menu
 *  item, the command palette's input): the current activity-bar item — a
 *  stable control — rather than <body>. */
const returnFallback = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('.activitybar .ab-item.active')

/** Focus returns for dialogs that unmounted in the same update. Dialogs
 *  nested in one another close together, and React runs their cleanups in no
 *  order a restore can depend on; so each cleanup only files its claim and one
 *  microtask settles them all: the outermost dialog's opener wins, and only
 *  if focus was left on <body> (a dialog closing that took focus with it) —
 *  never over a control focus has already moved to. */
let dialogSeq = 0
const restores: { order: number; previous: Element | null }[] = []
function settleRestores(): void {
  const claims = restores.splice(0).sort((a, b) => a.order - b.order)
  const active = document.activeElement
  if (active && active !== document.body) return
  const usable = (el: Element | null): el is HTMLElement =>
    el instanceof HTMLElement && el !== document.body && el.isConnected
  const target = claims.find((c) => usable(c.previous))?.previous
  if (target instanceof HTMLElement) target.focus()
  // An opener that was <body> (nothing had focus) asks for nothing; one that is
  // gone asks for a stable control instead.
  else if (claims.some((c) => c.previous && c.previous !== document.body)) returnFallback()?.focus()
}

/** The WAI-ARIA APG modal-dialog focus contract for the element `ref` points
 *  at: on mount focus moves inside, Tab/Shift+Tab wrap inside it, and on
 *  unmount focus returns to what had it before the dialog rendered — or,
 *  if that is gone from the document, to the active activity-bar item.
 *
 *  Initial focus, first match wins: `opts.initial()`; an element inside that
 *  already has focus (a caller's `autoFocus`); the first tabbable descendant;
 *  the container itself (give it `tabIndex={-1}`).
 *
 *  A host that stays mounted while its content changes (the dialog queue)
 *  passes `opts.refocusKey`: a new key re-runs the initial focus without
 *  restoring or re-capturing anything. */
export function useDialogFocus(
  ref: RefObject<HTMLElement | null>,
  opts: { initial?: () => HTMLElement | null; refocusKey?: unknown } = {}
): void {
  // Read during render, before React's autoFocus or this hook's effect has
  // moved focus: this is the element that opened the dialog.
  const [{ previous, order }] = useState(() => ({ previous: document.activeElement, order: ++dialogSeq }))
  const initial = useRef(opts.initial)
  initial.current = opts.initial
  const landed = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    openDialogs.push(el)
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return
      if (openDialogs[openDialogs.length - 1] !== el) return
      const items = focusablesIn(el)
      const first = items[0]
      const last = items[items.length - 1]
      if (!first || !last) {
        e.preventDefault()
        el.focus()
        return
      }
      const active = document.activeElement
      if (!(active instanceof Node) || !el.contains(active)) {
        e.preventDefault()
        ;(e.shiftKey ? last : first).focus()
      } else if (e.shiftKey) {
        if (active === first || first.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_PRECEDING) {
          e.preventDefault()
          last.focus()
        }
      } else if (active === last || last.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      const at = openDialogs.indexOf(el)
      if (at >= 0) openDialogs.splice(at, 1)
      if (restores.push({ order, previous }) === 1) queueMicrotask(settleRestores)
    }
  }, [ref, previous, order])

  const { refocusKey } = opts
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const active = document.activeElement
    const inside = (n: Element | null): n is HTMLElement => n instanceof HTMLElement && n !== el && el.contains(n)
    const target =
      initial.current?.() ??
      (inside(active) ? active : null) ??
      // StrictMode's simulated unmount handed focus back; put it where it was.
      (landed.current && inside(landed.current) && landed.current.isConnected ? landed.current : null) ??
      focusablesIn(el)[0] ??
      el
    landed.current = target === el ? null : target
    target.focus()
  }, [ref, refocusKey])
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

/** In-flight state for a form's submit actions (Save, Delete): which one is
 *  running, or null. `during(kind, fn)` marks `kind` busy for as long as `fn`
 *  runs; while anything is already running it does not start `fn` and resolves
 *  to undefined, so a second click or keypress that lands before the re-render
 *  disables the button cannot send the request twice. The guard reads a ref,
 *  not the state, for that reason.
 *
 *  A Delete calls `during` only after its confirm has been answered: the busy
 *  state must never sit behind a dialog the user has not yet said yes to. */
export function useBusy<K extends string>(): [
  busy: K | null,
  during: <T>(kind: K, fn: () => Promise<T>) => Promise<T | undefined>
] {
  const [busy, setBusy] = useState<K | null>(null)
  const running = useRef<K | null>(null)
  const during = useCallback(async <T>(kind: K, fn: () => Promise<T>): Promise<T | undefined> => {
    if (running.current) return undefined
    running.current = kind
    setBusy(kind)
    try {
      return await fn()
    } finally {
      running.current = null
      setBusy(null)
    }
  }, [])
  return [busy, during]
}
