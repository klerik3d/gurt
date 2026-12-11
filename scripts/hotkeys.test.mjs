// Pure-logic test for shared/hotkeys.ts — the default map, sanitizing
// untrusted input, matching a live keydown, and conflict detection for the
// settings editor's remap flow. No docker, no electron. Harness style of
// scripts/notifications.test.mjs.
//
//   node scripts/hotkeys.test.mjs
import { test, after } from 'node:test'
import { bundle } from './lib/bundle.mjs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(os.tmpdir(), `gurt-hotkeys-${process.pid}.mjs`)
const S = (rel) => JSON.stringify(path.join(ROOT, rel))

await bundle({
  stdin: {
    contents: [`export * from ${S('src/shared/hotkeys.ts')}`].join('\n'),
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  outfile
})

const {
  HOTKEY_DEFAULTS,
  HOTKEY_DEFS,
  sanitizeHotkeys,
  bindingEquals,
  conflictsFor,
  bindingLabel,
  bindingRestLabel,
  modKeyLabel,
  codeLabel,
  bindingMatchesEvent,
  bindingFromEvent,
  isRecordable,
  reservedFor,
  RESERVED_COMBOS
} = await import(pathToFileURL(outfile).href)

const evt = (over) => ({ code: 'KeyK', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...over })

// bindingLabel/bindingRestLabel/modKeyLabel read the platform live off
// `navigator` (see shared/hotkeys.ts) so a renderer running on Windows/Linux
// doesn't get Mac-only ⌘/⌥ glyphs. Node's own global `navigator` (Node 21+)
// reports as neither — force it per-test instead of relying on whatever host
// this suite happens to run on.
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'
const WIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
const setPlatform = (userAgent) =>
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent }, configurable: true, writable: true })

// --- defaults: every action has one, and none collide out of the box -----
test('every default action has a binding, and no two collide', () => {
  for (const def of HOTKEY_DEFS) assert.ok(HOTKEY_DEFAULTS[def.id], `${def.id} has a default`)
  for (const def of HOTKEY_DEFS)
    assert.deepEqual(
      conflictsFor(def.id, HOTKEY_DEFAULTS[def.id], HOTKEY_DEFAULTS),
      [],
      `${def.id}'s default does not collide with another action's default`
    )
})

// --- bindingMatchesEvent: mod is either meta or ctrl, exactly -------------
test('bindingMatchesEvent: meta or ctrl both satisfy mod, shift/alt must match exactly', () => {
  const b = HOTKEY_DEFAULTS.palette // KeyK, mod
  assert.ok(bindingMatchesEvent(b, evt({ metaKey: true })))
  assert.ok(bindingMatchesEvent(b, evt({ ctrlKey: true })), 'ctrl stands in for meta cross-platform')
  assert.ok(!bindingMatchesEvent(b, evt({})), 'no modifier at all does not match')
  assert.ok(!bindingMatchesEvent(b, evt({ metaKey: true, shiftKey: true })), 'an extra held shift breaks the match')
  assert.ok(!bindingMatchesEvent(b, evt({ metaKey: true, code: 'KeyJ' })), 'wrong physical key does not match')
})

// --- bindingFromEvent / isRecordable: modifier-only keydowns don't count -
test('isRecordable rejects bare modifier codes, bindingFromEvent captures the rest', () => {
  assert.ok(!isRecordable('ShiftLeft'))
  assert.ok(!isRecordable('MetaRight'))
  assert.ok(isRecordable('KeyN'))
  assert.ok(isRecordable('Backquote'))
  const b = bindingFromEvent(evt({ metaKey: true, shiftKey: true, code: 'Backquote' }))
  assert.deepEqual(b, { code: 'Backquote', mod: true, shift: true, alt: false })
  const c = bindingFromEvent(evt({ ctrlKey: true, code: 'KeyN' }))
  assert.equal(c.mod, true, 'ctrl alone still sets mod')
})

// --- conflictsFor: finds every other action sharing a combination --------
test('conflictsFor finds the collision and only the collision', () => {
  const map = { ...HOTKEY_DEFAULTS }
  // Force a collision: newTask now shares newSession's combination.
  map.newTask = map.newSession
  assert.deepEqual(conflictsFor('newSession', map.newSession, map), ['newTask'])
  assert.deepEqual(conflictsFor('newTask', map.newTask, map), ['newSession'])
  assert.deepEqual(conflictsFor('palette', map.palette, map), [], 'an unrelated action reports no conflict')
})

// --- bindingLabel / codeLabel: the app's existing ⌘⇧N-style convention ---
test('bindingLabel renders the app convention, codeLabel strips Key/Digit prefixes', () => {
  setPlatform(MAC_UA)
  assert.equal(bindingLabel(HOTKEY_DEFAULTS.palette), '⌘K')
  assert.equal(bindingLabel(HOTKEY_DEFAULTS.newTask), '⌘⇧N')
  assert.equal(bindingLabel(HOTKEY_DEFAULTS.workspacePrev), '⌘⇧`')
  assert.equal(codeLabel('KeyN'), 'N')
  assert.equal(codeLabel('Digit1'), '1')
  assert.equal(codeLabel('Backquote'), '`')
  assert.equal(codeLabel('F5'), 'F5', 'an unmapped code falls back to itself rather than vanishing')
})

// --- bindingLabel / modKeyLabel: Ctrl/Alt text off macOS, live per-call ---
test('bindingLabel, bindingRestLabel and modKeyLabel switch to Ctrl/Alt text off macOS', () => {
  setPlatform(WIN_UA)
  assert.equal(bindingLabel(HOTKEY_DEFAULTS.palette), 'Ctrl+K')
  assert.equal(bindingLabel(HOTKEY_DEFAULTS.newTask), 'Ctrl+Shift+N')
  assert.equal(bindingRestLabel(HOTKEY_DEFAULTS.newTask), 'Shift+N')
  assert.equal(modKeyLabel(), 'Ctrl')

  setPlatform(MAC_UA)
  assert.equal(bindingLabel(HOTKEY_DEFAULTS.newTask), '⌘⇧N')
  assert.equal(bindingRestLabel(HOTKEY_DEFAULTS.newTask), '⇧N')
  assert.equal(modKeyLabel(), '⌘')
})

// --- sanitizeHotkeys: untrusted input never crashes/corrupts -------------
test('sanitizeHotkeys: untrusted input never crashes/corrupts', () => {
  assert.deepEqual(sanitizeHotkeys({ bogus: 'nope' }), HOTKEY_DEFAULTS, 'garbage input falls back to defaults per action')
  assert.deepEqual(sanitizeHotkeys(null), HOTKEY_DEFAULTS)
  assert.deepEqual(sanitizeHotkeys('nonsense'), HOTKEY_DEFAULTS)
  const partial = sanitizeHotkeys({ palette: { code: 'KeyJ', mod: true, shift: false, alt: false } })
  assert.deepEqual(partial.palette, { code: 'KeyJ', mod: true, shift: false, alt: false })
  assert.deepEqual(partial.newSession, HOTKEY_DEFAULTS.newSession, 'an action missing from the payload keeps its fallback')
  // A malshaped single entry degrades to that action's fallback, not to
  // discarding every other action's already-persisted remap.
  const persisted = { ...HOTKEY_DEFAULTS, newTask: { code: 'KeyJ', mod: true, shift: true, alt: false } }
  const recovered = sanitizeHotkeys({ palette: 'not a binding' }, persisted)
  assert.deepEqual(recovered.palette, persisted.palette, 'the bad field recovers to the persisted value, not the hardcoded default')
  assert.deepEqual(recovered.newTask, persisted.newTask, 'an untouched action is carried through unchanged')
})

// --- reservedFor: system and fixed in-app combinations -------------------
const mod = (code, shift = false) => ({ code, mod: true, shift, alt: false })
test('reservedFor matches system and app combinations, not free ones', () => {
  assert.equal(reservedFor(mod('KeyC'))?.kind, 'system')
  assert.equal(reservedFor(mod('KeyC'))?.label, 'Copy')
  assert.equal(reservedFor(mod('KeyZ', true))?.label, 'Redo')
  const save = reservedFor(mod('KeyS'))
  assert.equal(save?.kind, 'app')
  assert.equal(save?.label, 'Save file (Files)')
  assert.equal(reservedFor(mod('KeyK')), undefined)
  assert.equal(reservedFor({ code: 'KeyC', mod: false, shift: false, alt: false }), undefined, 'no mod, no match')
  assert.equal(reservedFor({ ...mod('KeyC'), alt: true }), undefined, 'alt makes it a different combination')
})

test('no default binding is reserved, and no two reserved entries share a combination', () => {
  for (const def of HOTKEY_DEFS) assert.equal(reservedFor(HOTKEY_DEFAULTS[def.id]), undefined, `${def.id} default is free`)
  for (const r of RESERVED_COMBOS) assert.equal(reservedFor(r.binding), r, `${r.label} is matched by its own binding, not shadowed`)
})

test('reservedFor covers the modifiers the fixed handlers ignore', () => {
  const alt = (b) => ({ ...b, alt: true })
  assert.equal(reservedFor(mod('KeyS', true))?.label, 'Save file (Files)', 'Ctrl+Shift+S still saves')
  assert.equal(reservedFor(alt(mod('KeyS')))?.label, 'Save file (Files)')
  assert.equal(reservedFor(alt(mod('KeyW', true)))?.label, 'Close file (Files)')
  assert.equal(reservedFor(alt(mod('KeyR', true)))?.label, 'Reload file (Files)')
  assert.equal(reservedFor(mod('KeyR')), undefined, 'reload needs Shift')
  assert.equal(reservedFor(alt(mod('Enter')))?.label, 'Commit (Git)')
  assert.equal(reservedFor(alt(mod('Enter', true)))?.label, 'Commit and push (Git)')
  assert.equal(reservedFor(mod('NumpadEnter'))?.label, 'Commit (Git)', 'keypad Enter shares event.key')
  assert.equal(reservedFor(mod('NumpadEnter', true))?.label, 'Commit and push (Git)')
  assert.equal(reservedFor(alt(mod('KeyC'))), undefined, 'system entries stay exact')
})

test('sanitizeHotkeys drops a system combo to the default, keeps an app one', () => {
  const persisted = { ...HOTKEY_DEFAULTS, palette: mod('KeyJ') }
  const out = sanitizeHotkeys({ palette: mod('KeyC'), newSession: mod('KeyS') }, persisted)
  assert.deepEqual(out.palette, HOTKEY_DEFAULTS.palette, 'default, not the persisted fallback')
  assert.deepEqual(out.newSession, mod('KeyS'), 'an accepted app-level collision survives')
})

// --- bindingEquals ---------------------------------------------------------
test('bindingEquals compares every field', () => {
  const a = { code: 'KeyK', mod: true, shift: false, alt: false }
  assert.ok(bindingEquals(a, { ...a }))
  assert.ok(!bindingEquals(a, { ...a, shift: true }))
  assert.ok(!bindingEquals(a, { ...a, code: 'KeyJ' }))
})

after(async () => {
  await import('node:fs').then((fs) => fs.promises.rm(outfile, { force: true }))
})
