// Global keyboard shortcuts + user overrides — shared between main (persists
// the override file) and renderer (the App-level listener, the settings UI).

/** True in a macOS renderer, false everywhere else (including main, and Node
 *  generally, which either has no `navigator` or a bare `Node.js/xx` one) —
 *  the one thing that differs between platforms is how `mod`/`alt` are
 *  *drawn* (⌘/⌥ vs Ctrl/Alt); matching and the Electron accelerator
 *  (`CmdOrCtrl`, see `bindingToAccelerator`) are already the same on every
 *  OS. Read live rather than cached at module load so tests can swap
 *  `navigator` between assertions (see scripts/hotkeys.test.mjs). */
function isMac(): boolean {
  return typeof navigator !== 'undefined' && /Mac/.test(navigator.platform ?? navigator.userAgent ?? '')
}

/** One combination: `code` is a `KeyboardEvent.code` (layout-independent —
 *  `Backquote` stays the physical key left of "1" on any layout), `mod` is
 *  either metaKey or ctrlKey (gurt treats them as the same modifier, the way
 *  most cross-platform apps do — ⌘ on macOS, Ctrl elsewhere). */
export interface HotkeyBinding {
  code: string
  mod: boolean
  shift: boolean
  alt: boolean
}

export type HotkeyActionId =
  | 'palette'
  | 'newSession'
  | 'newTask'
  | 'workspaceNext'
  | 'workspacePrev'
  | 'gotoDashboard'
  | 'gotoTasks'
  | 'gotoDiff'
  | 'gotoFiles'
  | 'gotoProactive'
  | 'gotoWatchers' // shown as "Go to orchestrators"; the id is persisted in users' hotkey config
  | 'gotoArchive'
  | 'toggleTerminal'
  | 'gotoSettings'
  | 'chatLatest'

export interface HotkeyDef {
  id: HotkeyActionId
  label: string
  hint: string
}

/** Nav order in the settings list — also the order actions are checked in,
 *  though no default combination collides so that only matters for a user's
 *  own remap. */
export const HOTKEY_DEFS: HotkeyDef[] = [
  { id: 'palette', label: 'Command palette', hint: 'open the command palette' },
  { id: 'newSession', label: 'New session', hint: 'start a new session draft in the current scope' },
  { id: 'newTask', label: 'New scope', hint: 'create a new scope in the current workspace' },
  { id: 'workspaceNext', label: 'Next workspace', hint: 'cycle to the next workspace' },
  { id: 'workspacePrev', label: 'Previous workspace', hint: 'cycle to the previous workspace' },
  { id: 'gotoDashboard', label: 'Go to dashboard', hint: 'open the dashboard' },
  { id: 'gotoTasks', label: 'Go to agents', hint: 'show or hide scopes, focusing the list' },
  { id: 'gotoDiff', label: 'Go to diff', hint: 'show or hide scope changes, focusing the list' },
  { id: 'gotoFiles', label: 'Go to files', hint: 'show or hide scope files, focusing the tree' },
  { id: 'gotoProactive', label: 'Go to proactive', hint: 'show or hide proactive agents, focusing the list' },
  { id: 'gotoWatchers', label: 'Go to orchestrators', hint: 'show or hide orchestrators, focusing the list' },
  { id: 'gotoArchive', label: 'Go to archive', hint: 'open the archive' },
  { id: 'toggleTerminal', label: 'Toggle terminal', hint: 'show or hide the scope terminal' },
  { id: 'gotoSettings', label: 'Go to settings', hint: 'open settings' },
  { id: 'chatLatest', label: 'Jump to latest', hint: 'scroll the open chat to its end and keep following it' }
]

export const HOTKEY_DEFAULTS: Record<HotkeyActionId, HotkeyBinding> = {
  palette: { code: 'KeyK', mod: true, shift: false, alt: false },
  newSession: { code: 'KeyN', mod: true, shift: false, alt: false },
  newTask: { code: 'KeyN', mod: true, shift: true, alt: false },
  workspaceNext: { code: 'Backquote', mod: true, shift: false, alt: false },
  workspacePrev: { code: 'Backquote', mod: true, shift: true, alt: false },
  gotoDashboard: { code: 'Digit1', mod: true, shift: false, alt: false },
  gotoTasks: { code: 'Digit2', mod: true, shift: false, alt: false },
  gotoDiff: { code: 'Digit3', mod: true, shift: false, alt: false },
  gotoFiles: { code: 'Digit5', mod: true, shift: false, alt: false },
  gotoProactive: { code: 'Digit6', mod: true, shift: false, alt: false },
  gotoWatchers: { code: 'Digit8', mod: true, shift: false, alt: false },
  gotoArchive: { code: 'Digit7', mod: true, shift: false, alt: false },
  toggleTerminal: { code: 'Digit4', mod: true, shift: false, alt: false },
  gotoSettings: { code: 'Digit0', mod: true, shift: false, alt: false },
  chatLatest: { code: 'KeyJ', mod: true, shift: false, alt: false }
}

export type HotkeyMap = Record<HotkeyActionId, HotkeyBinding>

function isBinding(v: unknown): v is HotkeyBinding {
  if (!v || typeof v !== 'object') return false
  const b = v as Record<string, unknown>
  return (
    typeof b['code'] === 'string' &&
    !!b['code'] &&
    typeof b['mod'] === 'boolean' &&
    typeof b['shift'] === 'boolean' &&
    typeof b['alt'] === 'boolean'
  )
}

/** The IPC boundary is untrusted input, not `HotkeyMap` — walks the known
 *  actions and keeps each one's stored binding only if it is shaped right,
 *  falling back to `fallback`'s (the currently-persisted map, by default the
 *  built-in defaults) otherwise. A garbage or partial payload degrades to
 *  "leave that binding as it was", never to losing every other action's
 *  remap over one bad field. A well-formed binding on a `system` reserved
 *  combination (see `reservedFor`) is dropped to the action's *default*, not
 *  `fallback`: the persisted value may be that same bad edit. `app` ones are
 *  kept — the user may have accepted that warning on purpose. */
export function sanitizeHotkeys(
  raw: unknown,
  fallback: HotkeyMap = HOTKEY_DEFAULTS
): HotkeyMap {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<HotkeyActionId, unknown>>
  const out = {} as HotkeyMap
  for (const def of HOTKEY_DEFS) {
    const v = r[def.id]
    if (!isBinding(v)) {
      out[def.id] = fallback[def.id]
      continue
    }
    const b: HotkeyBinding = { code: v.code, mod: v.mod, shift: v.shift, alt: v.alt }
    // The settings UI refuses these, so one here was hand-edited in; it would
    // swallow copy/paste/undo app-wide. Back to the built-in default.
    out[def.id] = reservedFor(b)?.kind === 'system' ? HOTKEY_DEFAULTS[def.id] : b
  }
  return out
}

/** Same combination, modifiers and physical key alike. */
export function bindingEquals(a: HotkeyBinding, b: HotkeyBinding): boolean {
  return a.code === b.code && a.mod === b.mod && a.shift === b.shift && a.alt === b.alt
}

/** Every other action currently bound to the same combination — the set a
 *  remap would collide with. */
export function conflictsFor(
  id: HotkeyActionId,
  binding: HotkeyBinding,
  map: HotkeyMap
): HotkeyActionId[] {
  return HOTKEY_DEFS.filter((d) => d.id !== id && bindingEquals(map[d.id], binding)).map((d) => d.id)
}

/** Where a reserved combination comes from. `system` is a platform edit/app
 *  shortcut the user expects to behave the same in every app (Apple HIG →
 *  Keyboard: don't repurpose the standard shortcuts for custom actions);
 *  binding an action to one would also eat it in every text field, since the
 *  global listener preventDefaults on a match. `app` is a fixed in-app
 *  shortcut handled locally by one pane (not remappable); a global binding on
 *  the same combination is tolerated, but only knowingly. */
export type ReservedKind = 'system' | 'app'

export interface ReservedCombo {
  binding: HotkeyBinding
  /** What it does — `Copy` for a system entry (rendered as "the system Copy
   *  shortcut"), `Save file (Files)` for an app one (names where it lives). */
  label: string
  kind: ReservedKind
  /** Modifiers the handler behind this entry never looks at, so it also
   *  fires (and preventDefaults) with them held: `binding`'s value for each
   *  is only the canonical form. Mirrors the hard-coded checks exactly —
   *  FilesPane tests the key and Mod only (Shift too for reload), GitActions
   *  tests Enter and Mod, with Shift picking push. */
  ignores?: readonly ('shift' | 'alt')[]
}

const reserved = (
  kind: ReservedKind,
  label: string,
  code: string,
  shift = false,
  ignores?: readonly ('shift' | 'alt')[]
): ReservedCombo => ({
  kind,
  label,
  binding: { code, mod: true, shift, alt: false },
  ...(ignores ? { ignores } : {})
})

/** Combinations the remap UI must not hand out silently. Kept short on
 *  purpose: only what a user would be surprised to lose, not every OS or
 *  browser shortcut. `mod` is ⌘ or Ctrl, matching how bindings are stored.
 *
 *  system — the edit shortcuts every text field relies on (C/V/X/Z/A, redo as
 *  ⇧Z or Windows' Y) and the app-level ones macOS puts in the app menu
 *  (Q quit, H hide, M minimize, comma preferences) plus Tab, the app/window
 *  switcher. Order matters: `reservedFor` returns the first match.
 *
 *  app — the fixed shortcuts hard-coded in components, labelled by where they
 *  live. Mod+C / Mod+V on the files tree (FilesSidebar) are not listed
 *  separately: the system entries above already match them first.
 *    FilesPane.tsx     Mod+S save, Mod+W close, Mod+Shift+R reload
 *    FileEditor.tsx    CodeMirror Mod-s / Mod-w (same combinations)
 *    GitActions.tsx    Mod+Enter commit, Mod+Shift+Enter commit and push
 *  FilePreview.tsx forwards Mod+keys from its iframe, so they apply there too.
 *  Those handlers stay where they are; this list only describes them. */
export const RESERVED_COMBOS: readonly ReservedCombo[] = [
  reserved('system', 'Copy', 'KeyC'),
  reserved('system', 'Paste', 'KeyV'),
  reserved('system', 'Cut', 'KeyX'),
  reserved('system', 'Undo', 'KeyZ'),
  reserved('system', 'Redo', 'KeyZ', true),
  reserved('system', 'Redo', 'KeyY'),
  reserved('system', 'Select all', 'KeyA'),
  reserved('system', 'Quit', 'KeyQ'),
  reserved('system', 'Hide', 'KeyH'),
  reserved('system', 'Minimize', 'KeyM'),
  reserved('system', 'Preferences', 'Comma'),
  reserved('system', 'Switch window', 'Tab'),
  reserved('app', 'Save file (Files)', 'KeyS', false, ['shift', 'alt']),
  reserved('app', 'Close file (Files)', 'KeyW', false, ['shift', 'alt']),
  reserved('app', 'Reload file (Files)', 'KeyR', true, ['alt']),
  reserved('app', 'Commit (Git)', 'Enter', false, ['alt']),
  reserved('app', 'Commit and push (Git)', 'Enter', true, ['alt']),
  // GitActions tests `event.key === 'Enter'`, which the keypad's Enter shares.
  reserved('app', 'Commit (Git)', 'NumpadEnter', false, ['alt']),
  reserved('app', 'Commit and push (Git)', 'NumpadEnter', true, ['alt'])
]

/** The reserved combination a binding lands on, if any — pure, no map. A
 *  fixed handler that ignores Shift or Alt (`ignores`) owns those variants
 *  too: Ctrl+Shift+S still saves in Files, so it is not free. */
export function reservedFor(binding: HotkeyBinding): ReservedCombo | undefined {
  return RESERVED_COMBOS.find((r) => {
    const b = r.binding
    return (
      b.code === binding.code &&
      b.mod === binding.mod &&
      (b.shift === binding.shift || !!r.ignores?.includes('shift')) &&
      (b.alt === binding.alt || !!r.ignores?.includes('alt'))
    )
  })
}

const CODE_LABEL: Record<string, string> = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Space: 'Space',
  Enter: '↵',
  Escape: 'Esc',
  Tab: 'Tab',
  Backspace: '⌫',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→'
}

/** A `KeyboardEvent.code` in the way the rest of the UI already writes key
 *  names (`⌘K`, `⌘⇧N`): `KeyK` → `K`, `Digit1` → `1`, `F5` → `F5`, anything
 *  else falls back to the code itself so an unmapped key still shows
 *  something instead of nothing. */
export function codeLabel(code: string): string {
  if (CODE_LABEL[code]) return CODE_LABEL[code]
  if (code.startsWith('Key')) return code.slice(3)
  if (code.startsWith('Digit')) return code.slice(5)
  return code
}

/** `⌘⇧N`-style display string on macOS, `Ctrl+Shift+N` elsewhere — the app's
 *  existing convention for a combination (see the composer, the command
 *  palette, the sidebar's "new task" tooltip). */
export function bindingLabel(b: HotkeyBinding): string {
  if (isMac()) return `${b.mod ? '⌘' : ''}${b.alt ? '⌥' : ''}${b.shift ? '⇧' : ''}${codeLabel(b.code)}`
  const parts: string[] = []
  if (b.mod) parts.push('Ctrl')
  if (b.alt) parts.push('Alt')
  if (b.shift) parts.push('Shift')
  parts.push(codeLabel(b.code))
  return parts.join('+')
}

/** Everything in `bindingLabel` except the modifier — what a corner badge
 *  shows once the user is already holding it down (App's activity-bar
 *  hint: hold ⌘/Ctrl, see which key finishes each icon's shortcut). */
export function bindingRestLabel(b: HotkeyBinding): string {
  if (isMac()) return `${b.alt ? '⌥' : ''}${b.shift ? '⇧' : ''}${codeLabel(b.code)}`
  const parts: string[] = []
  if (b.alt) parts.push('Alt')
  if (b.shift) parts.push('Shift')
  parts.push(codeLabel(b.code))
  return parts.join('+')
}

/** `hold ⌘` on macOS, `hold Ctrl` elsewhere — the modifier-prompt half of the
 *  Settings → Hotkeys recording hint. */
export function modKeyLabel(): string {
  return isMac() ? '⌘' : 'Ctrl'
}

/** `KeyboardEvent.code` → the key name Electron's `accelerator` strings use
 *  (`Menu.buildFromTemplate`) — a different vocabulary from `CODE_LABEL`'s
 *  display glyphs (`Return` not `↵`, `Up` not `↑`, and symbol keys spelled
 *  with their literal character). */
const ACCELERATOR_KEY: Record<string, string> = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Space: 'Space',
  Enter: 'Return',
  Escape: 'Escape',
  Tab: 'Tab',
  Backspace: 'Backspace',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right'
}

/** `HotkeyBinding` → an Electron `accelerator` string (`CmdOrCtrl+\``,
 *  `CmdOrCtrl+Shift+N`, …). Only ever needed by main, and only for the
 *  handful of combinations macOS reserves for itself (window cycling on
 *  Cmd+`/Cmd+Shift+`) and would otherwise consume before a DOM keydown in
 *  the renderer ever saw it — see `main/menu.ts`. Every other binding is
 *  matched purely in the renderer via `bindingMatchesEvent` and never
 *  reaches this. */
export function bindingToAccelerator(b: HotkeyBinding): string {
  const parts: string[] = []
  if (b.mod) parts.push('CmdOrCtrl')
  if (b.alt) parts.push('Alt')
  if (b.shift) parts.push('Shift')
  const key =
    ACCELERATOR_KEY[b.code] ??
    (b.code.startsWith('Key')
      ? b.code.slice(3)
      : b.code.startsWith('Digit')
        ? b.code.slice(5)
        : b.code)
  parts.push(key)
  return parts.join('+')
}

/** True when a live keydown event matches a stored binding — `code`
 *  (layout-independent), `mod` (either metaKey or ctrlKey, gurt's one
 *  cross-platform modifier), `shift` and `alt` exactly. */
export function bindingMatchesEvent(
  b: HotkeyBinding,
  e: { code: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }
): boolean {
  return (
    e.code === b.code &&
    (e.metaKey || e.ctrlKey) === b.mod &&
    e.shiftKey === b.shift &&
    e.altKey === b.alt
  )
}

/** A captured keydown, as a binding — used while recording a remap. `mod`
 *  requires at least one of meta/ctrl to be held; a bare letter or a bare
 *  modifier key is not a usable binding (see `isRecordable`). */
export function bindingFromEvent(e: {
  code: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
}): HotkeyBinding {
  return { code: e.code, mod: e.metaKey || e.ctrlKey, shift: e.shiftKey, alt: e.altKey }
}

/** Modifier-only keydowns (`ShiftLeft`, `MetaRight`, …) never land as a
 *  binding on their own — recording waits for the next non-modifier key. */
const MODIFIER_CODES = new Set([
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
  'CapsLock'
])

export function isRecordable(code: string): boolean {
  return !MODIFIER_CODES.has(code)
}
