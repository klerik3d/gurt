// The resource broker (docs/requirements-docker-resources.md): its pure decisions
// (admission, throttling, weights, reading docker) on plain data, and the broker
// itself over a fake docker and fake files — leases, peaks, the throttle record
// written before the update, the way back on calm, on a stopped session and at
// start, a daemon that does not answer. No docker needed.
//
//   node scripts/resources.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const S = (rel) => JSON.stringify(path.join(ROOT, rel))
const outfile = path.join(os.tmpdir(), `gurt-resources-${process.pid}.mjs`)
await bundle({
  stdin: {
    contents:
      `export * from ${S('src/main/resources/policy.ts')}\n` +
      `export { ResourceBroker } from ${S('src/main/resources/broker.ts')}\n` +
      `export { normalizeResourceSettings, RESOURCE_DEFAULTS } from ${S('src/shared/resources.ts')}`,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  external: ['electron'],
  outfile
})
const m = await import(pathToFileURL(outfile).href)
after(() => fs.rmSync(outfile, { force: true }))

const GiB = 1024 ** 3
const label = (s) => `title of ${s}`
const lease = (id, cpu, extra = {}) => ({ id, weight: { cpu, mem: GiB }, label: id, kind: 'check', seq: Number(id.replace(/\D/g, '')) || 0, priority: 0, since: 0, ...extra })
const sample = (...cs) => ({ at: 0, containers: cs.map(([id, session, cpu, mem = 0]) => ({ id, session, cpu, mem })) })
const BUDGET = { cpu: 3, mem: 6 * GiB }

// --- admission ------------------------------------------------------------------------------

test('budget: the daemon minus the reserve, never below half a core', () => {
  assert.deepEqual(m.budgetOf({ cpu: 4, mem: 10 * GiB }, { reserveCpus: 1, reserveMemoryPercent: 20 }), { cpu: 3, mem: 8 * GiB })
  assert.equal(m.budgetOf({ cpu: 1, mem: GiB }, { reserveCpus: 4, reserveMemoryPercent: 0 }).cpu, 0.5)
})

test('one lease is always granted, even over the budget or on a busy machine', () => {
  const r = m.admit({ budget: BUDGET, sample: sample(['c1', 'a', 5]), granted: [], queue: [lease('l1', 10)], labelOf: label })
  assert.deepEqual(r.grant, ['l1'])
})

test('a lease waits when load + granted-but-unseen + its weight exceed the budget', () => {
  // l1 holds 2 cores but its container shows 0.5 so far: 1.5 still to come.
  const granted = [{ ...lease('l1', 2), session: 'x' }]
  const s = sample(['cx', 'x', 0.5], ['ca', 'a', 0.4])
  const r = m.admit({ budget: BUDGET, sample: s, granted, queue: [lease('l2', 1)], labelOf: label })
  assert.deepEqual(r.grant, [])
  const w = r.waits.get('l2')
  assert.equal(w.position, 1)
  assert.equal(w.short, 'cpu')
  assert.equal(Math.round(w.used.cpu * 10) / 10, 2.4)
  assert.deepEqual(w.holders.map((h) => [h.label, h.kind]), [['l1', 'check'], ['title of a', 'agent']])
  // Once its container shows the load, nothing is counted twice: 2 + 0.4 + 0.5 fits.
  const seen = m.admit({ budget: BUDGET, sample: sample(['cx', 'x', 2], ['ca', 'a', 0.4]), granted, queue: [lease('l2', 0.5)], labelOf: label })
  assert.deepEqual(seen.grant, ['l2'])
})

test('FIFO within a priority: a small lease never overtakes the head; a higher priority goes first', () => {
  const granted = [{ ...lease('l1', 2), session: 'x' }]
  const queue = [lease('l2', 2), lease('l3', 0.5)]
  const r = m.admit({ budget: BUDGET, sample: undefined, granted, queue, labelOf: label })
  assert.deepEqual(r.grant, [], 'l3 would fit but l2 is ahead of it')
  assert.deepEqual([...r.waits.values()].map((w) => w.position), [1, 2])
  const hi = m.admit({ budget: BUDGET, sample: undefined, granted, queue: [lease('l2', 2), lease('l4', 0.5, { priority: 1 })], labelOf: label })
  assert.deepEqual(hi.grant, ['l4'])
})

test('an unknown budget admits one lease at a time', () => {
  const r = m.admit({ budget: undefined, sample: undefined, granted: [], queue: [lease('l1', 1), lease('l2', 1)], labelOf: label })
  assert.deepEqual(r.grant, ['l1'])
  assert.equal(r.waits.get('l2').budget, undefined)
})

test('a waiting lease is not told that its own agent holds the machine', () => {
  const s = sample(['ce', 'e', 2.5])
  const r = m.admit({ budget: BUDGET, sample: s, granted: [{ ...lease('l1', 1), session: 'x' }], queue: [{ ...lease('l2', 1), session: 'e' }], labelOf: label })
  assert.ok(!r.waits.get('l2').holders.some((h) => h.session === 'e'))
})

// --- throttling -------------------------------------------------------------------------------

const settings = { enabled: true, throttle: true, hotCpus: 1.5 }
const step = (state, s, extra = {}) =>
  m.throttleStep({ settings, budget: BUDGET, sample: s, leased: new Set(), waiting: 0, throttled: [], skip: new Set(), state, ...extra })

test('a container is throttled only after three hot samples in a row, and only under pressure', () => {
  let st = m.EMPTY_THROTTLE
  const hot = sample(['ca', 'a', 2], ['cb', 'b', 1.5])
  for (let i = 0; i < 2; i++) {
    const r = step(st, hot)
    assert.deepEqual(r.throttle, [])
    st = r.state
  }
  // Third hot sample, but 3.5 cores > the 3-core budget is pressure: throttle a (b is at, not above, 1.5).
  const r = step(st, hot)
  assert.deepEqual(r.throttle.map((c) => c.id), ['ca'])
  // A cool sample in between starts the count again.
  const cooled = step(step(step(m.EMPTY_THROTTLE, hot).state, sample(['ca', 'a', 0.2])).state, hot)
  assert.deepEqual(cooled.throttle, [])
  // Hot, but no pressure (under budget, nothing waiting): left alone.
  let calm = m.EMPTY_THROTTLE
  for (let i = 0; i < 3; i++) calm = step(calm, sample(['ca', 'a', 2])).state
  assert.deepEqual(step(calm, sample(['ca', 'a', 2])).throttle, [])
  // …until a lease waits.
  assert.deepEqual(step(calm, sample(['ca', 'a', 2]), { waiting: 1 }).throttle.map((c) => c.id), ['ca'])
})

test('a container running a granted check is never throttled, and gets its limit back at once', () => {
  let st = m.EMPTY_THROTTLE
  for (let i = 0; i < 3; i++) st = step(st, sample(['ca', 'a', 4])).state
  assert.deepEqual(step(st, sample(['ca', 'a', 4]), { leased: new Set(['a']) }).throttle, [])
  const t = { container: 'ca', session: 'a', cpus: 1, original: 0, since: '2026-01-01' }
  assert.deepEqual(step(st, sample(['ca', 'a', 4]), { leased: new Set(['a']), throttled: [t] }).restore, ['ca'])
})

test('limits go back after three calm samples, one container per sample, oldest first; off gives all back', () => {
  const t1 = { container: 'c1', session: 'a', cpus: 1, original: 0, since: '2026-01-01T00:00:01Z' }
  const t2 = { container: 'c2', session: 'b', cpus: 1, original: 2e9, since: '2026-01-01T00:00:00Z' }
  const calm = sample(['c1', 'a', 0.5], ['c2', 'b', 0.5])
  let st = m.EMPTY_THROTTLE
  for (let i = 0; i < 2; i++) {
    const r = step(st, calm, { throttled: [t1, t2] })
    assert.deepEqual(r.restore, [])
    st = r.state
  }
  assert.deepEqual(step(st, calm, { throttled: [t1, t2] }).restore, ['c2'])
  // Load at 70%+ of the budget is not calm (hysteresis): 2.2 of 3 cores.
  let warm = m.EMPTY_THROTTLE
  for (let i = 0; i < 5; i++) warm = step(warm, sample(['c1', 'a', 1.1], ['c2', 'b', 1.1]), { throttled: [t1] }).state
  assert.equal(warm.calm, 0)
  const off = m.throttleStep({ settings: { ...settings, throttle: false }, budget: BUDGET, sample: calm, leased: new Set(), waiting: 0, throttled: [t1, t2], skip: new Set(), state: m.EMPTY_THROTTLE })
  assert.deepEqual(off.restore.sort(), ['c1', 'c2'])
})

test('the way back: the original limit, or — Docker ignores --cpus 0 — all of the daemon cores', () => {
  assert.equal(m.restoreCpus(2.5e9, 8), 2.5)
  assert.equal(m.restoreCpus(0, 8), 8)
  assert.equal(m.restoreCpus(0, undefined), undefined)
})

// --- weights and docker's words ----------------------------------------------------------------------

test('a check weighs the heaviest of its last peaks, the default when unknown, never more than the budget', () => {
  let h = {}
  assert.deepEqual(m.weightOf(h, 'w/api', undefined), m.DEFAULT_CHECK_WEIGHT)
  h = m.recordPeak(h, 'w/api', { cpu: 1.234, mem: GiB }, 'now')
  h = m.recordPeak(h, 'w/api', { cpu: 0.5, mem: 3 * GiB }, 'now')
  assert.deepEqual(m.weightOf(h, 'w/api', undefined), { cpu: 1.23, mem: 3 * GiB })
  assert.deepEqual(m.weightOf(h, 'w/api', { cpu: 1, mem: 2 * GiB }), { cpu: 1, mem: 2 * GiB })
  for (let i = 0; i < 10; i++) h = m.recordPeak(h, 'w/api', { cpu: 0.3, mem: GiB }, 'now')
  assert.equal(h['w/api'].peaks.length, m.PEAKS_KEPT)
  assert.equal(m.weightOf(h, 'w/api', undefined).cpu, 0.3, 'old peaks age out')
})

test('docker stats lines read as cores and bytes', () => {
  const rows = m.parseStats('abc\t153.20%\t1.5GiB / 7.6GiB\nbad line\ndef\t0.00%\t512MiB / 7.6GiB\n')
  assert.deepEqual(rows.map((r) => ({ ...r, cpu: Math.round(r.cpu * 1000) / 1000 })), [
    { id: 'abc', cpu: 1.532, mem: 1.5 * GiB },
    { id: 'def', cpu: 0, mem: 512 * 1024 ** 2 }
  ])
  assert.equal(m.parseSize('800kB'), 800e3)
  assert.equal(m.parseCpuPerc('--'), undefined)
})

test('settings from disk or IPC are coerced into bounds', () => {
  const s = m.normalizeResourceSettings({ reserveCpus: -3, reserveMemoryPercent: 400, throttle: 'yes', throttleCpus: 0 })
  assert.equal(s.reserveCpus, 0)
  assert.equal(s.reserveMemoryPercent, 90)
  assert.equal(s.throttle, true)
  assert.equal(s.throttleCpus, 0.25)
  assert.deepEqual(m.normalizeResourceSettings(null), m.RESOURCE_DEFAULTS)
})

// --- the broker over fakes -----------------------------------------------------------------------------

function fakes({ containers = [], limits = {}, throttled = [] } = {}) {
  const f = {
    calls: [],
    up: true,
    containers,
    limits: /** @type {Record<string, { nanoCpus: number, quota: number, period: number }>} */ ({ ...limits }),
    files: { throttle: /** @type {any[]} */ (throttled), history: /** @type {Record<string, any>} */ ({}) },
    writes: []
  }
  const need = () => {
    if (!f.up) throw new Error('Cannot connect to the Docker daemon')
  }
  f.docker = {
    async info() {
      need()
      return { cpu: 4, mem: 8 * GiB }
    },
    async sample() {
      need()
      if (f.sampleGate) await f.sampleGate
      return f.containers.map((c) => ({ ...c, cpu: f.limits[c.id]?.nanoCpus ? Math.min(c.cpu, f.limits[c.id].nanoCpus / 1e9) : c.cpu }))
    },
    async cpuLimit(id) {
      need()
      f.calls.push(['inspect', id])
      if (f.inspectGate) await f.inspectGate
      return f.limits[id] ?? (f.containers.some((c) => c.id === id) ? { nanoCpus: 0, quota: 0, period: 0 } : null)
    },
    async setCpus(id, cpus) {
      need()
      // The record must be on disk before the update.
      f.calls.push(['update', id, cpus, f.files.throttle.some((t) => t.container === id)])
      f.limits[id] = { ...(f.limits[id] ?? { quota: 0, period: 0 }), nanoCpus: Math.round(cpus * 1e9) }
    }
  }
  f.store = {
    readThrottled: async () => f.files.throttle,
    writeThrottled: async (l) => {
      f.files.throttle = l
      f.writes.push(l.map((t) => t.container))
    },
    readHistory: async () => f.files.history,
    writeHistory: async (h) => void (f.files.history = h)
  }
  f.broker = new m.ResourceBroker({
    docker: f.docker,
    store: f.store,
    settings: async () => ({ ...m.RESOURCE_DEFAULTS }),
    labelOf: label,
    tickMs: 3_600_000
  })
  return f
}

test('broker: a check waits for the one holding the machine, starts when it is released, and its peak is kept', async () => {
  const f = fakes({ containers: [{ id: 'c1', session: 'e1', cpu: 0.1, mem: GiB }, { id: 'c2', session: 'e2', cpu: 0.1, mem: GiB }] })
  await f.broker.start()
  const waits = []
  const a = f.broker.acquire({ kind: 'check', session: 'e1', key: 'w/api', label: 'check one' })
  const b = f.broker.acquire({ kind: 'check', session: 'e2', key: 'w/api', label: 'check two', onWait: (w) => waits.push(w) })
  assert.equal(await a.granted, true)
  let got = false
  void b.granted.then((ok) => (got = ok))
  await f.broker.tick()
  assert.equal(got, false, 'two default weights (2 + 2 cores) do not fit a 3-core budget')
  assert.equal(b.wait().position, 1)
  assert.ok(waits.at(-1).holders.some((h) => h.label === 'check one'))
  // The first check works hard; its peak is recorded on release.
  f.containers[0].cpu = 2.6
  await f.broker.tick()
  a.release()
  assert.equal(await b.granted, true)
  assert.equal(b.wait(), undefined)
  assert.equal(f.files.history['w/api'].peaks[0].cpu, 2.6)
  assert.equal(f.broker.weightFor('w/api').cpu, 2.6)
  b.release()
  b.release() // idempotent
  assert.equal(f.broker.snapshot().leases.length, 0)
})

test('broker: a cancelled wait resolves false and leaves the queue; the next one moves up', async () => {
  const f = fakes()
  await f.broker.start()
  const a = f.broker.acquire({ kind: 'check', session: 'e1', label: 'a' })
  const b = f.broker.acquire({ kind: 'check', session: 'e2', label: 'b' })
  const c = f.broker.acquire({ kind: 'check', session: 'e3', label: 'c' })
  assert.equal(await a.granted, true)
  assert.equal(c.wait().position, 2)
  b.cancel()
  assert.equal(await b.granted, false)
  assert.equal(c.wait().position, 1)
  a.release()
  assert.equal(await c.granted, true)
})

test('broker: throttles a hot agent while a check waits (record first), gives its own limit back when calm', async () => {
  const f = fakes({
    containers: [{ id: 'ca', session: 'agent', cpu: 3.5, mem: GiB }, { id: 'c1', session: 'e1', cpu: 0, mem: 0 }],
    limits: { ca: { nanoCpus: 3e9, quota: 0, period: 0 } }
  })
  await f.broker.start()
  const a = f.broker.acquire({ kind: 'check', session: 'e1', label: 'a' })
  const b = f.broker.acquire({ kind: 'check', session: 'e2', label: 'b' })
  for (let i = 0; i < 3; i++) await f.broker.tick()
  await f.broker.settled()
  assert.deepEqual(f.calls.filter((c) => c[0] === 'update'), [['update', 'ca', 1, true]])
  assert.deepEqual(f.files.throttle.map((t) => [t.container, t.original]), [['ca', 3e9]])
  assert.equal(f.broker.snapshot().throttled[0].label, 'title of agent')
  // The checks end and the agent calms: three calm samples, then its own 3 cores again.
  a.release()
  b.release()
  f.containers[0].cpu = 0.2
  for (let i = 0; i < 2; i++) await f.broker.tick()
  await f.broker.settled()
  assert.equal(f.files.throttle.length, 1, 'not before the third calm sample')
  await f.broker.tick()
  await f.broker.settled()
  assert.deepEqual(f.calls.filter((c) => c[0] === 'update').at(-1), ['update', 'ca', 3, true])
  assert.deepEqual(f.files.throttle, [])
})

test('broker: the container a check is granted on gets its limit back at once', async () => {
  const f = fakes({ containers: [{ id: 'ca', session: 'agent', cpu: 3.5, mem: 0 }] })
  await f.broker.start()
  const a = f.broker.acquire({ kind: 'check', session: 'e1', label: 'a' })
  const b = f.broker.acquire({ kind: 'check', session: 'e2', label: 'b' })
  for (let i = 0; i < 3; i++) await f.broker.tick()
  await f.broker.settled()
  assert.equal(f.limits.ca.nanoCpus, 1e9)
  // The throttled agent's own executor gets a lease: no check runs squeezed.
  const mine = f.broker.acquire({ kind: 'check', session: 'agent', label: 'check on a throttled container' })
  b.cancel()
  a.release()
  assert.equal(await mine.granted, true)
  await f.broker.settled()
  // Unlimited before: all 4 daemon cores (Docker ignores --cpus 0).
  assert.deepEqual(f.calls.filter((c) => c[0] === 'update').at(-1), ['update', 'ca', 4, true])
  assert.deepEqual(f.files.throttle, [])
})

test('broker: what a crash left throttled is given back at start; a gone container is just forgotten', async () => {
  const f = fakes({
    containers: [{ id: 'ca', session: 'agent', cpu: 0, mem: 0 }],
    limits: { ca: { nanoCpus: 1e9, quota: 0, period: 0 } },
    throttled: [
      { container: 'ca', session: 'agent', cpus: 1, original: 2e9, since: 'x' },
      { container: 'gone', session: 'old', cpus: 1, original: 0, since: 'x' }
    ]
  })
  await f.broker.start()
  await f.broker.settled()
  assert.equal(f.limits.ca.nanoCpus, 2e9)
  assert.deepEqual(f.files.throttle, [])
  assert.ok(!f.calls.some((c) => c[0] === 'update' && c[1] === 'gone'))
})

test('broker: docker down keeps the records and the leases going; a session stop gives its limit back', async () => {
  const f = fakes({
    containers: [{ id: 'ca', session: 'agent', cpu: 0, mem: 0 }],
    limits: { ca: { nanoCpus: 1e9, quota: 0, period: 0 } },
    throttled: [{ container: 'ca', session: 'agent', cpus: 1, original: 0, since: 'x' }]
  })
  f.up = false
  await f.broker.start()
  await f.broker.settled()
  assert.equal(f.files.throttle.length, 1, 'not given back: kept for later')
  assert.match(f.broker.snapshot().error, /Cannot connect/)
  const l = f.broker.acquire({ kind: 'check', session: 'e1', label: 'a' })
  assert.equal(await l.granted, true, 'a lease is still granted (one at a time)')
  f.up = true
  await f.broker.restoreSession('agent')
  assert.deepEqual(f.files.throttle, [])
  assert.equal(f.limits.ca.nanoCpus, 4e9)
})

test('broker: a container with its own CPU quota is never throttled (--cpus would conflict)', async () => {
  const f = fakes({ containers: [{ id: 'ca', session: 'agent', cpu: 3.5, mem: 0 }], limits: { ca: { nanoCpus: 0, quota: 200000, period: 100000 } } })
  await f.broker.start()
  for (let i = 0; i < 4; i++) await f.broker.tick()
  await f.broker.settled()
  assert.ok(!f.calls.some((c) => c[0] === 'update'))
  assert.deepEqual(f.files.throttle, [])
})

test('broker: switched off, every lease is granted at once and no agent is throttled', async () => {
  const f = fakes({ containers: [{ id: 'ca', session: 'agent', cpu: 3.5, mem: 0 }] })
  f.broker = new m.ResourceBroker({ docker: f.docker, store: f.store, settings: async () => ({ ...m.RESOURCE_DEFAULTS, enabled: false }), labelOf: label, tickMs: 3_600_000 })
  await f.broker.start()
  const ls = [1, 2, 3].map((i) => f.broker.acquire({ kind: 'check', session: `e${i}`, label: `${i}` }))
  assert.deepEqual(await Promise.all(ls.map((l) => l.granted)), [true, true, true])
  for (let i = 0; i < 4; i++) await f.broker.tick()
  await f.broker.settled()
  assert.ok(!f.calls.some((c) => c[0] === 'update'))
})

test('F1 · a limit that must go back is retried on every sample, not only when calm: a crash leftover with Docker down at start, a stopped session', async () => {
  const f = fakes({
    // Other agents keep the machine busy: never calm.
    containers: [{ id: 'ca', session: 'agent', cpu: 0, mem: 0 }, { id: 'cb', session: 'busy', cpu: 2.8, mem: 0 }],
    limits: { ca: { nanoCpus: 1e9, quota: 0, period: 0 }, cb: { nanoCpus: 0, quota: 0, period: 200000 } },
    throttled: [{ container: 'ca', session: 'agent', cpus: 1, original: 2e9, since: 'x' }]
  })
  f.up = false
  await f.broker.start()
  await f.broker.settled()
  assert.equal(f.files.throttle.length, 1)
  f.up = true
  await f.broker.tick()
  await f.broker.settled()
  assert.equal(f.limits.ca.nanoCpus, 2e9, 'given back on the first sample Docker answers, busy machine or not')
  assert.deepEqual(f.files.throttle, [])

  // A session stop whose restore meets a down daemon: retried on the next sample, still busy.
  const g = fakes({
    containers: [{ id: 'ca', session: 'agent', cpu: 3.5, mem: 0 }, { id: 'cb', session: 'busy', cpu: 2.8, mem: 0 }],
    limits: { cb: { nanoCpus: 0, quota: 0, period: 200000 } }
  })
  await g.broker.start()
  const a = g.broker.acquire({ kind: 'check', session: 'e1', label: 'a' })
  g.broker.acquire({ kind: 'check', session: 'e2', label: 'b' })
  for (let i = 0; i < 3; i++) await g.broker.tick()
  await g.broker.settled()
  assert.equal(g.limits.ca.nanoCpus, 1e9)
  g.up = false
  await g.broker.restoreSession('agent')
  assert.equal(g.files.throttle.length, 1)
  g.up = true
  await g.broker.tick()
  await g.broker.settled()
  assert.equal(g.limits.ca.nanoCpus, 4e9)
  assert.deepEqual(g.files.throttle, [])
  a.release()
})

test('F2 · a session granted a lease while its throttle is on the way is not throttled', async () => {
  const f = fakes({ containers: [{ id: 'ca', session: 'agent', cpu: 3.5, mem: 0 }] })
  await f.broker.start()
  const a = f.broker.acquire({ kind: 'check', session: 'e1', label: 'a' })
  const b = f.broker.acquire({ kind: 'check', session: 'e2', label: 'b' })
  await f.broker.tick() // with start()'s own sample: two hot samples
  // The third hot sample picks the agent; its inspect hangs while the agent's own executor gets a lease.
  let open
  f.inspectGate = new Promise((r) => (open = r))
  await f.broker.tick()
  const mine = f.broker.acquire({ kind: 'check', session: 'agent', label: 'check on the hot container' })
  b.cancel()
  a.release()
  assert.equal(await mine.granted, true)
  assert.ok(f.calls.some((c) => c[0] === 'inspect' && c[1] === 'ca'), 'the throttle was on its way')
  open()
  await f.broker.settled()
  assert.ok(!f.calls.some((c) => c[0] === 'update'), 'no --cpus on a container running a granted check')
  assert.deepEqual(f.files.throttle, [])
})

test('F5 · a session stopped while its throttle waits for the inspect is not throttled (and no record stays)', async () => {
  let t = 1000
  const f = fakes({ containers: [{ id: 'ca', session: 'agent', cpu: 3.5, mem: 0 }] })
  f.broker = new m.ResourceBroker({ docker: f.docker, store: f.store, settings: async () => ({ ...m.RESOURCE_DEFAULTS }), labelOf: label, tickMs: 3_600_000, now: () => (t += 10) })
  await f.broker.start()
  f.broker.acquire({ kind: 'check', session: 'e1', label: 'a' })
  f.broker.acquire({ kind: 'check', session: 'e2', label: 'b' })
  await f.broker.tick()
  let open
  f.inspectGate = new Promise((r) => (open = r))
  await f.broker.tick() // the third hot sample: the throttle is on its way, held at the inspect
  assert.ok(f.calls.some((c) => c[0] === 'inspect' && c[1] === 'ca'))
  // The user stops the session now: no longer sampled, still there to inspect (a stopped container).
  f.limits.ca = { nanoCpus: 0, quota: 0, period: 0 }
  f.containers = []
  const restored = f.broker.restoreSession('agent')
  open()
  await restored
  await f.broker.settled()
  assert.ok(!f.calls.some((c) => c[0] === 'update'), 'no --cpus on the stopped container')
  assert.deepEqual(f.files.throttle, [])
})

test('F5 · a session stopped while the deciding sample is taken is not throttled by that sample', async () => {
  let t = 1000
  const f = fakes({ containers: [{ id: 'ca', session: 'agent', cpu: 3.5, mem: 0 }] })
  f.broker = new m.ResourceBroker({ docker: f.docker, store: f.store, settings: async () => ({ ...m.RESOURCE_DEFAULTS }), labelOf: label, tickMs: 3_600_000, now: () => (t += 10) })
  await f.broker.start()
  f.broker.acquire({ kind: 'check', session: 'e1', label: 'a' })
  f.broker.acquire({ kind: 'check', session: 'e2', label: 'b' })
  await f.broker.tick()
  let open
  f.sampleGate = new Promise((r) => (open = r))
  const third = f.broker.tick() // docker stats still answering when the session stops
  await new Promise((r) => setImmediate(r))
  await f.broker.restoreSession('agent')
  open()
  await third
  await f.broker.settled()
  assert.ok(!f.calls.some((c) => c[0] === 'update'))
  assert.deepEqual(f.files.throttle, [])
  // A later sample of a running agent (restarted) is throttled as usual.
  f.sampleGate = undefined
  for (let i = 0; i < 3; i++) await f.broker.tick()
  await f.broker.settled()
  assert.deepEqual(f.calls.filter((c) => c[0] === 'update'), [['update', 'ca', 1, true]])
})
