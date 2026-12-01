// Pure-logic test for the notifications subscriber (docs/requirements-notifications.md
// §7): drives `createNotifications` over a fake bus with synthetic domain events —
// no docker, no electron, no real sessions. Harness style of
// scripts/turn-contract.test.mjs.
//
//   node scripts/notifications.test.mjs
import { test, after } from 'node:test'
import { bundle } from './lib/bundle.mjs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(os.tmpdir(), `gurt-notifications-${process.pid}.mjs`)
const S = (rel) => JSON.stringify(path.join(ROOT, rel))

await bundle({
  stdin: {
    contents: [
      `export { createNotifications } from ${S('src/main/notifications.ts')}`,
      `export { createBus } from ${S('src/main/bus.ts')}`,
      `export { NOTIFICATION_DEFAULTS, normalizeNotificationPrefs } from ${S('src/shared/notifications.ts')}`,
      `export { createDpmNotifyPort } from ${S('src/main/dpmPorts/notify.ts')}`
    ].join('\n'),
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  outfile
})

const { createNotifications, createBus, NOTIFICATION_DEFAULTS, normalizeNotificationPrefs, createDpmNotifyPort } =
  await import(pathToFileURL(outfile).href)

const ref = { workspace: 'ws', task: 'task', env: 'env' }
const sessionInfo = (id) => (id === 'gone' ? undefined : { title: `title-${id}` })

/** Fresh bus + subscriber pair, prefs defaulted unless overridden. */
function setup(prefs) {
  const bus = createBus()
  const notifications = createNotifications(
    bus,
    prefs ?? JSON.parse(JSON.stringify(NOTIFICATION_DEFAULTS)),
    sessionInfo
  )
  return { bus, notifications }
}

const allOn = () => {
  const p = JSON.parse(JSON.stringify(NOTIFICATION_DEFAULTS))
  for (const t of Object.keys(p)) p[t] = { inApp: true, external: false }
  return p
}

// --- §2 priority: error supersedes proposal and turn-ended -------------
test('§2 priority: error supersedes proposal and turn-ended', () => {
  const { bus, notifications } = setup(allOn())
  bus.emit('session.turn', { sessionId: 's1', ref, phase: 'started' })
  bus.emit('container.status', { sessionId: 's1', ref, status: 'error', reason: 'error' })
  bus.emit('session.proposal', { sessionId: 's1', ref, proposal: { outcome: 'changes' } })
  bus.emit('session.turn', { sessionId: 's1', ref, phase: 'ended', final: true })
  const types = notifications.list().map((n) => n.type)
  assert.deepEqual(types, ['error'], 'error suppresses both proposal and turn-ended for the same turn')
})

// --- §2 priority: proposal supersedes turn-ended ------------------------
test('§2 priority: proposal supersedes turn-ended', () => {
  const { bus, notifications } = setup(allOn())
  bus.emit('session.turn', { sessionId: 's1', ref, phase: 'started' })
  bus.emit('session.proposal', { sessionId: 's1', ref, proposal: { outcome: 'changes' } })
  bus.emit('session.turn', { sessionId: 's1', ref, phase: 'ended', final: true })
  const types = notifications.list().map((n) => n.type)
  assert.deepEqual(types, ['proposal'], 'proposal suppresses turn-ended for the same turn')
})

// --- turn-ended fires when nothing else claimed the turn ---------------
test('turn-ended fires when nothing else claimed the turn', () => {
  const { bus, notifications } = setup(allOn())
  bus.emit('session.turn', { sessionId: 's1', ref, phase: 'started' })
  bus.emit('session.turn', { sessionId: 's1', ref, phase: 'ended', final: true })
  assert.deepEqual(notifications.list().map((n) => n.type), ['turn-ended'])
})

// --- nudge boundary (final:false) must not fire turn-ended --------------
test('nudge boundary (final:false) must not fire turn-ended', () => {
  const { bus, notifications } = setup(allOn())
  bus.emit('session.turn', { sessionId: 's1', ref, phase: 'started' })
  bus.emit('session.turn', { sessionId: 's1', ref, phase: 'ended', final: false }) // nudge boundary
  bus.emit('session.turn', { sessionId: 's1', ref, phase: 'started' }) // the nudge turn itself
  bus.emit('session.turn', { sessionId: 's1', ref, phase: 'ended', final: true })
  const turnEnded = notifications.list().filter((n) => n.type === 'turn-ended')
  assert.equal(turnEnded.length, 1, 'exactly one turn-ended per user-visible turn, not per sendTurn call')
})

// --- awaiting: fires once per false->true edge, clears on false --------
test('awaiting: fires once per false->true edge, clears on false', () => {
  const { bus, notifications } = setup()
  bus.emit('session.awaiting', { sessionId: 's1', ref, awaiting: true })
  bus.emit('session.awaiting', { sessionId: 's1', ref, awaiting: true }) // replay, not a fresh edge
  assert.equal(notifications.list().filter((n) => n.type === 'awaiting').length, 1)
  const reads = []
  bus.on('notification.read', (e) => reads.push(e))
  bus.emit('session.awaiting', { sessionId: 's1', ref, awaiting: false })
  assert.equal(notifications.list()[0].read, true, 'stopping awaiting clears its own notification')
  assert.deepEqual(reads, [{ sessionId: 's1' }], 'clearing pushes notification.read for other windows')
  bus.emit('session.awaiting', { sessionId: 's1', ref, awaiting: true }) // a fresh edge fires again
  assert.equal(notifications.list().filter((n) => n.type === 'awaiting').length, 2)
})

// --- defaults merge / live pref swap ------------------------------------
test('defaults merge / live pref swap', () => {
  const prefs = JSON.parse(JSON.stringify(NOTIFICATION_DEFAULTS))
  prefs.proposal = { inApp: false, external: false }
  const { bus, notifications } = setup(prefs)
  bus.emit('session.proposal', { sessionId: 's1', ref, proposal: { outcome: 'changes' } })
  assert.equal(notifications.list().length, 0, 'pref off at construction — nothing recorded')
  notifications.setPrefs(allOn())
  bus.emit('session.proposal', { sessionId: 's1', ref, proposal: { outcome: 'changes' } })
  assert.equal(notifications.list().length, 1, 'live pref swap takes effect for the next event')
})

// --- adapterExited: expected and !wasLive both suppress error ----------
test('adapterExited: expected and !wasLive both suppress error', () => {
  const { bus, notifications } = setup(allOn())
  bus.emit('session.adapterExited', { sessionId: 's1', expected: true, wasLive: true })
  assert.equal(notifications.list().length, 0, 'a host-initiated detach is never an error')
  bus.emit('session.adapterExited', { sessionId: 's1', expected: false, wasLive: false })
  assert.equal(notifications.list().length, 0, 'an idle session dying is not "while running/waiting"')
  bus.emit('session.adapterExited', { sessionId: 's1', expected: false, wasLive: true })
  assert.equal(notifications.list().length, 1, 'unexpected exit while busy/awaiting is an error')
})

// --- a late complete() outside any turn must not poison the next turn --
test('a late complete() outside any turn must not poison the next turn', () => {
  const { bus, notifications } = setup(allOn())
  bus.emit('session.turn', { sessionId: 's1', ref, phase: 'started' })
  bus.emit('session.turn', { sessionId: 's1', ref, phase: 'ended', final: true }) // ends clean, no complete
  assert.equal(notifications.list().filter((n) => n.type === 'turn-ended').length, 1)
  // A benign late POST — no turn open right now.
  bus.emit('session.proposal', { sessionId: 's1', ref, proposal: { outcome: 'changes' } })
  assert.equal(
    notifications.list().filter((n) => n.type === 'proposal').length,
    1,
    'the late proposal is still surfaced'
  )
  // The next real turn must still get its own turn-ended — not suppressed
  // by the stale outcome marker the late proposal would have left behind.
  bus.emit('session.turn', { sessionId: 's1', ref, phase: 'started' })
  bus.emit('session.turn', { sessionId: 's1', ref, phase: 'ended', final: true })
  assert.equal(
    notifications.list().filter((n) => n.type === 'turn-ended').length,
    2,
    'a late complete from a previous turn must not suppress the next turn-ended'
  )
})

// --- session.deleted prunes ring entries and bookkeeping ----------------
test('session.deleted prunes ring entries and bookkeeping', () => {
  const { bus, notifications } = setup(allOn())
  bus.emit('session.awaiting', { sessionId: 's1', ref, awaiting: true })
  bus.emit('session.awaiting', { sessionId: 's2', ref, awaiting: true })
  assert.equal(notifications.list().length, 2)
  bus.emit('session.deleted', { sessionId: 's1' })
  const remaining = notifications.list()
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0].sessionId, 's2')
  // Bookkeeping forgotten too: the same session can raise a fresh awaiting
  // notification immediately (no lingering awaitingOpen guard).
  bus.emit('session.awaiting', { sessionId: 's1', ref, awaiting: true })
  assert.equal(notifications.list().filter((n) => n.sessionId === 's1').length, 1)
})

// --- DPM's kinds (docs/requirements-delivery.md §12, T12) ---------------
test('DPM: what waits for you is awaiting, the news is proposal; each opens its delivery', () => {
  const bus = createBus()
  const info = (id) => (id === 'gone' ? undefined : { title: `title-${id}`, workspace: 'w', task: 'feat', env: 'e', role: 'executor' })
  const notifications = createNotifications(bus, allOn(), info)
  const created = []
  bus.on('notification.created', (r) => created.push(r))
  const notify = createDpmNotifyPort(notifications)
  const kinds = ['needs-approval', 'called', 'ready', 'pr-opened', 'merged', 'closed']
  for (const kind of kinds) notify.notify({ ws: 'w', task: 'feat', repo: 'app', sessionId: 'ex', kind, text: `app · ${kind}` })
  assert.deepEqual(created.map((r) => [r.detail, r.type]), [
    ['app · needs-approval', 'awaiting'],
    ['app · called', 'awaiting'],
    ['app · ready', 'awaiting'],
    ['app · pr-opened', 'proposal'],
    ['app · merged', 'proposal'],
    ['app · closed', 'proposal']
  ])
  for (const r of created) {
    assert.deepEqual(r.open, { sessionId: 'ex', tab: 'delivery', ws: 'w', task: 'feat', repo: 'app' })
    assert.deepEqual(r.ref, { workspace: 'w', task: 'feat', env: 'e' })
    assert.equal(r.title, 'feat · title-ex')
  }
  // No session to point at (all gone, no fallback), or an unknown kind: nothing.
  notify.notify({ ws: 'w', task: 'feat', repo: 'app', kind: 'merged', text: 'nobody' })
  notify.notify({ ws: 'w', task: 'feat', repo: 'app', sessionId: 'gone', kind: 'merged', text: 'gone' })
  notify.notify({ ws: 'w', task: 'feat', repo: 'app', sessionId: 'ex', kind: 'bogus', text: 'bogus' })
  assert.equal(created.length, kinds.length)
})

test('DPM: with no session named (session-gone), another session of the scope gets it; with none at all, nothing', () => {
  const bus = createBus()
  const info = (id) => ({ title: `title-${id}`, workspace: 'w', task: 'feat', env: 'e', role: 'executor' })
  const notifications = createNotifications(bus, allOn(), info)
  const asked = []
  let left = 'other'
  const notify = createDpmNotifyPort(notifications, { fallback: (ws, task, repo) => (asked.push(`${ws}/${task}/${repo}`), left) })
  notify.notify({ ws: 'w', task: 'feat', repo: 'app', kind: 'called', text: 'app · delivery needs you · the session is gone' })
  notify.notify({ ws: 'w', task: 'feat', repo: 'app', sessionId: 'ex', kind: 'merged', text: 'app · merged #12' })
  left = undefined
  notify.notify({ ws: 'w', task: 'feat', repo: 'app', kind: 'called', text: 'nobody left' })
  assert.deepEqual(asked, ['w/feat/app', 'w/feat/app'], 'asked only when DPM names nobody')
  assert.deepEqual(notifications.list().map((r) => [r.sessionId, r.type, r.detail]), [
    ['other', 'awaiting', 'app · delivery needs you · the session is gone'],
    ['ex', 'proposal', 'app · merged #12']
  ])
})

test('DPM: never quieted by a live review, and a closed permission request leaves its calls unread', () => {
  const bus = createBus()
  const info = (id) => ({ title: `title-${id}`, workspace: 'w', task: 'feat', env: 'e', role: 'executor' })
  const notifications = createNotifications(bus, allOn(), info)
  notifications.setQuiets(() => true)
  const notify = createDpmNotifyPort(notifications)
  notify.notify({ ws: 'w', task: 'feat', repo: 'app', sessionId: 'ex', kind: 'pr-opened', text: 'app · PR #12 opened' })
  notify.notify({ ws: 'w', task: 'feat', repo: 'app', sessionId: 'ex', kind: 'called', text: 'app · CI timed out' })
  bus.emit('session.awaiting', { sessionId: 'ex', ref, awaiting: true })
  bus.emit('session.awaiting', { sessionId: 'ex', ref, awaiting: false })
  assert.deepEqual(notifications.list().map((r) => [r.detail, r.read]), [
    ['app · PR #12 opened', false],
    ['app · CI timed out', false],
    ['waiting on a permission request', true]
  ])
})

// --- dismiss removes the record (distinct from markRead) ---------------
test('dismiss removes the record (distinct from markRead)', () => {
  const { bus, notifications } = setup(allOn())
  bus.emit('session.awaiting', { sessionId: 's1', ref, awaiting: true })
  const [rec] = notifications.list()
  notifications.dismiss(rec.id)
  assert.equal(notifications.list().length, 0)
})

// --- normalizeNotificationPrefs: untrusted input never crashes/corrupts -
test('normalizeNotificationPrefs: untrusted input never crashes/corrupts', () => {
  const garbage = normalizeNotificationPrefs({ bogus: 'nope' })
  assert.deepEqual(garbage, NOTIFICATION_DEFAULTS, 'garbage input falls back to defaults per type')
  const partial = normalizeNotificationPrefs({ awaiting: { inApp: false } })
  assert.equal(partial.awaiting.inApp, false)
  assert.equal(partial.awaiting.external, NOTIFICATION_DEFAULTS.awaiting.external, 'missing field falls back to default, not false')
  assert.deepEqual(partial.proposal, NOTIFICATION_DEFAULTS.proposal)
  const nonsense = normalizeNotificationPrefs(null)
  assert.deepEqual(nonsense, NOTIFICATION_DEFAULTS)
  for (const type of Object.keys(NOTIFICATION_DEFAULTS)) {
    const v = normalizeNotificationPrefs({ [type]: { inApp: 'yes', external: 1 } })[type]
    assert.equal(typeof v.inApp, 'boolean')
    assert.equal(typeof v.external, 'boolean')
  }
  // A custom fallback (the currently-persisted prefs) is preferred over the
  // hardcoded defaults for anything the payload doesn't supply — a garbage
  // write must not silently discard a prior legitimate toggle.
  const persisted = JSON.parse(JSON.stringify(NOTIFICATION_DEFAULTS))
  persisted['turn-ended'] = { inApp: true, external: false }
  const recovered = normalizeNotificationPrefs({ bogus: 'nope' }, persisted)
  assert.deepEqual(recovered, persisted, 'garbage payload recovers to the prior persisted state, not hardcoded defaults')
})

after(async () => {
  await import('node:fs').then((fs) => fs.promises.rm(outfile, { force: true }))
})
