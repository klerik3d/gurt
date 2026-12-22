import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject
} from 'react'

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
/** A menu item that had focus when its menu closed, to the control the menu
 *  handed focus back to (`useMenuKeys`). A dialog an item opened as its menu
 *  closed remembers the item as its opener; by the time the dialog closes the
 *  item is gone, and focus belongs where the menu sent it. */
const handoffs = new WeakMap<Element, HTMLElement>()
function settleRestores(): void {
  const claims = restores.splice(0).sort((a, b) => a.order - b.order)
  const active = document.activeElement
  if (active && active !== document.body) return
  const resolve = (el: Element | null): Element | null => {
    let at = el
    for (let next = at && handoffs.get(at); at && !at.isConnected && next; next = handoffs.get(at)) at = next
    return at
  }
  const usable = (el: Element | null): el is HTMLElement =>
    el instanceof HTMLElement && el !== document.body && el.isConnected
  const target = claims.map((c) => resolve(c.previous)).find(usable)
  if (target) {
    target.focus()
    // An opener that is disabled now (a menu item busy with the action the
    // dialog belongs to) can't take focus; its nearest focusable container
    // (the menu) can.
    if (document.activeElement !== target) target.parentElement?.closest<HTMLElement>('[tabindex]')?.focus()
  }
  // An opener that was <body> (nothing had focus) asks for nothing; one that is
  // gone asks for a stable control instead.
  if (document.activeElement === document.body && claims.some((c) => c.previous && c.previous !== document.body))
    returnFallback()?.focus()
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

/** A menu's items that can take focus: `[role="menuitem"]` (an action) or
 *  `[role="menuitemradio"]` (a picker's choice), not disabled. */
function menuItems(menu: Element): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>('[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"]')].filter(
    (el) => !el.matches(':disabled,[aria-disabled="true"]')
  )
}

/** Focus the first (or last) item of `menu` — where a menu puts focus as it
 *  opens (WAI-ARIA APG Menu Button). `'checked'` is a picker's: the current
 *  choice (`aria-checked="true"`), or the first item when nothing is picked. */
export function focusMenuItem(menu: Element | null, at: 'first' | 'last' | 'checked' = 'first'): void {
  const items = menu ? menuItems(menu) : []
  const checked = at === 'checked' ? items.find((el) => el.getAttribute('aria-checked') === 'true') : undefined
  ;(checked ?? items[at === 'last' ? items.length - 1 : 0])?.focus()
}

/** For a menu item's `onMouseDown`: a click picks the item without moving
 *  focus, so the item acts on `click` — the event a pointer, the keys of
 *  {@link onMenuKeyDown} and an assistive technology's activate action all
 *  produce. */
export const keepFocus = (e: { preventDefault: () => void }): void => e.preventDefault()

/** `onKeyDown` for a `role="menu"` container (WAI-ARIA APG Menu): ArrowUp/Down
 *  move between the enabled items and wrap, Home/End jump to the ends, Enter
 *  and Space click the focused item. Tab calls `onTab` (the menu closes) and
 *  is left to move focus on. Keys typed into a text field inside the menu (a
 *  rename box) stay that field's. Escape is the popup's outside-close's. */
export function onMenuKeyDown(e: ReactKeyboardEvent<HTMLElement>, onTab?: () => void): void {
  const target = e.target as HTMLElement
  if (target.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
  const items = menuItems(e.currentTarget)
  const at = items.indexOf(document.activeElement as HTMLElement)
  const move = (i: number) => items[(i + items.length) % items.length]?.focus()
  if (e.key === 'ArrowDown') move(at + 1)
  else if (e.key === 'ArrowUp') move(at < 0 ? -1 : at - 1)
  else if (e.key === 'Home') move(0)
  else if (e.key === 'End') move(-1)
  else if ((e.key === 'Enter' || e.key === ' ') && at >= 0) items[at]?.click()
  else {
    if (e.key === 'Tab') onTab?.()
    return
  }
  e.preventDefault()
}

/** Focus for a `role="menu"` popup at `ref` (give it `tabIndex={-1}`), for a
 *  component mounted while the menu is open: as it mounts focus goes to the
 *  checked item of a picker, else the first enabled item (the menu itself when
 *  none is enabled) — unless a field inside already took it (`autoFocus` on a
 *  search box, whose ArrowDown hands over to the items); when it closes with focus still inside (Escape, an item
 *  chosen) focus goes back to `returnTo()` — by default the element focused
 *  when the menu opened — and Tab does the same before it moves on. Spread the
 *  result onto the menu element.
 *
 *  An action that leaves the menu open keeps focus in it: an item that turns
 *  disabled while it works hands focus to the menu itself, where the arrows
 *  still reach the items. */
export function useMenuKeys(
  ref: RefObject<HTMLElement | null>,
  { onClose, returnTo }: { onClose: () => void; returnTo?: (() => HTMLElement | null | undefined) | undefined }
): { onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => void } {
  // Read during render, before the effect below moves focus into the menu.
  const [previous] = useState(() => document.activeElement)
  const target = useRef<() => HTMLElement | null>(() => null)
  target.current = () => {
    const el = returnTo?.() ?? previous
    return el instanceof HTMLElement && el !== document.body && el.isConnected ? el : null
  }
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    if (!el.contains(document.activeElement)) focusMenuItem(el, 'checked')
    // Every item disabled (the row is busy): the menu itself takes focus, so
    // the arrows reach the items once they are enabled again.
    if (!el.contains(document.activeElement)) el.focus()
    // Chromium drops focus to <body> when the focused button is disabled.
    const onFocusOut = (e: FocusEvent) => {
      if (!e.relatedTarget && e.target instanceof Element && e.target.matches(':disabled') && el.isConnected) el.focus()
    }
    el.addEventListener('focusout', onFocusOut)
    return () => {
      el.removeEventListener('focusout', onFocusOut)
      const active = document.activeElement
      if (!active || !el.contains(active)) return
      const to = target.current()
      if (!to) return
      handoffs.set(active, to)
      to.focus()
    }
  }, [ref])
  return {
    onKeyDown: (e) =>
      onMenuKeyDown(e, () => {
        target.current()?.focus()
        onClose()
      })
  }
}
