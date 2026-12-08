// T12: DPM wired into the app (docs/requirements-delivery.md §12, §14 T12) —
// the kernel builds it over the real ports, the IPC surface mirrors `Dpm` with
// its remote access, archiving refuses while a delivery step runs, and a
// scope's delete or archive ends its deliveries (`dpm/` goes into the archive
// and comes back with them ended); a rename waits for its open deliveries.
//
//   node --test scripts/dpm-wiring.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-dpm-wiring-'))
process.env.GURT_ROOT = path.join(root, 'gurt')
const project = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'bundle.mjs')
const source = (name) => JSON.stringify(path.join(project, name))
await bundle({ stdin: { contents: `
  export { createKernel } from ${source('src/main/kernel.ts')}
  export * as store from ${source('src/main/store.ts')}
  export { API_METHODS, METHOD_EXPOSURE } from ${source('src/shared/api.ts')}
  export { remoteDelivery, remoteDeliveryQueue, remoteDeliveryUnit } from ${source('src/shared/remoteDelivery.ts')}
  export { REMOTE_API_METHODS, REMOTE_EVENTS } from ${source('src/shared/remoteApi.ts')}
`, resolveDir: project, loader: 'ts' }, outfile })
const {
  createKernel, store, API_METHODS, METHOD_EXPOSURE, remoteDelivery, remoteDeliveryQueue, remoteDeliveryUnit, REMOTE_API_METHODS, REMOTE_EVENTS
} = await import(pathToFileURL(outfile).href)
fs.mkdirSync(path.join(process.env.GURT_ROOT, 'work'), { recursive: true })
fs.writeFileSync(path.join(process.env.GURT_ROOT, 'work', 'workspace.json'), JSON.stringify({ repos: [], envs: [] }))
const kernel = createKernel()
await kernel.ready
kernel.containers.teardownTask = async () => {}
kernel.containers.stopTask = async () => {}
kernel.containers.release = async () => {}

after(async () => {
  for (const task of await store.listTasks('work')) kernel.sessions.dropTaskSessions('work', task)
  kernel.rpm.stop()
  kernel.dpm.stop()
  fs.rmSync(root, { recursive: true, force: true })
})

const AT = '2026-11-30T10:00:00.000Z'
/** Delivery 1 of (work, task, app) on disk: a start, a source and `more` entries. */
function seed(task, more = []) {
  const bodies = [
    { by: 'dpm', kind: 'start', ws: 'work', task, repo: 'app', n: 1, method: 'pr', delivered: { commit: 'c0', tree: 'T0' } },
    { by: 'dpm', kind: 'source', source: { id: 'turn:x:1', session: 'x', kind: 'turn', base: 'c0', baseTree: 'T0', head: 'h1', tree: 'T1', at: AT } },
    ...more
  ]
  const dir = path.join(store.taskDir('work', task), 'dpm', 'units', 'app')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, '1.jsonl')
  fs.writeFileSync(file, bodies.map((b, i) => JSON.stringify({ seq: i + 1, at: AT, ...b }) + '\n').join(''))
  return file
}
const kinds = (file) => fs.readFileSync(file, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l)).map((e) => [e.kind, e.why ?? e.reason])
const queueFile = path.join(store.wsDir('work'), 'dpm-queue.json')

test('IPC carries the dpm* methods of §12 with their remote access', () => {
  const want = {
    dpmConfig: 'read', dpmSetConfig: 'none', dpmUnits: 'read', dpmState: 'read', dpmApprove: 'none',
    dpmCommand: 'none', dpmQueue: 'read', dpmOverview: 'none', dpmQueueMove: 'none', dpmQueuePause: 'none'
  }
  for (const [m, exposure] of Object.entries(want)) {
    assert.ok(API_METHODS.includes(m), m)
    assert.equal(METHOD_EXPOSURE[m], exposure, m)
  }
})

test('the kernel builds DPM: an executor draft has a config, setConfig lands in <scope>/dpm; onChange reaches the bus', async () => {
  await store.createTask('work', 'cfg')
  const info = kernel.sessions.createSession({ workspace: 'work', task: 'cfg' }, [], 'agent', 'Hello', 'draft', [], true, {}, 'executor')
  assert.equal(kernel.dpm.config(info.id).deliver, false)
  await kernel.dpm.setConfig(info.id, { deliver: true })
  assert.equal(kernel.dpm.config(info.id).deliver, true)
  const file = path.join(store.taskDir('work', 'cfg'), 'dpm', 'sessions', `${info.id}.json`)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).deliver, true)
  assert.deepEqual(kernel.dpm.units('work', 'cfg'), [])

  seed('cfg')
  kernel.dpm.forget('work', 'cfg')
  assert.deepEqual(kernel.dpm.units('work', 'cfg').map((u) => [u.repo, u.open]), [['app', true]])
  // The scope rows' read: who delivers, and every open delivery, across workspaces.
  const o = kernel.dpm.overview()
  assert.deepEqual(o.delivering.filter((d) => d.task === 'cfg'), [{ session: info.id, ws: 'work', task: 'cfg' }])
  assert.deepEqual(o.open.filter((u) => u.task === 'cfg').map((u) => [u.ws, u.repo, u.n]), [['work', 'app', 1]])
  await kernel.dpm.setConfig(info.id, { deliver: false })
  assert.equal(kernel.dpm.overview().delivering.some((d) => d.session === info.id), false)
  const events = []
  const off = kernel.bus.on('dpm', (e) => events.push(e))
  await kernel.dpm.queuePause('work', 'app', true)
  off()
  assert.deepEqual(events, [{ ws: 'work', task: 'cfg', repo: 'app' }])
})

test('archiving refuses while a delivery step runs in the scope', async () => {
  await store.createTask('work', 'busy')
  const info = kernel.sessions.createSession({ workspace: 'work', task: 'busy' }, [], 'agent', 'Hello', 'draft', [], true, {}, 'executor')
  await kernel.sessions.flushTask('work', 'busy')
  const real = kernel.dpm.stepRunning
  kernel.dpm.stepRunning = (ws, task) => ws === 'work' && task === 'busy'
  try {
    await assert.rejects(kernel.archive.archive('work', 'busy'), /delivery step is running/)
    await assert.rejects(kernel.archive.archiveSession(info.id), /delivery step is running/)
  } finally {
    kernel.dpm.stepRunning = real
  }
  assert.ok(store.taskExists('work', 'busy'))
})

test('archive: the open delivery ends `archived`, dpm/ is packed, and a restore brings it back ended', async () => {
  await store.createTask('work', 'arch')
  seed('arch')
  assert.deepEqual(kernel.dpm.units('work', 'arch').map((u) => [u.repo, u.open]), [['app', true]])
  const archive = await kernel.archive.archive('work', 'arch')
  assert.equal(store.taskExists('work', 'arch'), false)
  assert.deepEqual(kernel.dpm.units('work', 'arch'), [], 'forgotten with its files')
  await kernel.archive.restore(archive.id)
  const file = path.join(store.taskDir('work', 'arch'), 'dpm', 'units', 'app', '1.jsonl')
  assert.deepEqual(kinds(file).at(-1), ['end', 'archived'])
  assert.equal(kernel.dpm.state('work', 'arch', 'app').state.ended, 'archived')
})

test('delete: the open delivery ends `scope-deleted` and leaves its queue; the scope is forgotten', async () => {
  await store.createTask('work', 'del')
  await store.createTask('work', 'keep')
  seed('del')
  seed('keep')
  fs.writeFileSync(queueFile, JSON.stringify({ app: { order: ['keep#1', 'del#1'], paused: true } }))
  kernel.dpm.forget('work')
  assert.deepEqual(kernel.dpm.queue('work').repos[0].order, ['keep#1', 'del#1'])
  await kernel.deleteTask('work', 'del')
  assert.equal(store.taskExists('work', 'del'), false)
  assert.deepEqual(JSON.parse(fs.readFileSync(queueFile, 'utf8')).app.order, ['keep#1'])
  assert.deepEqual(kernel.dpm.units('work', 'del'), [])
  assert.equal(fs.existsSync(path.join(store.taskDir('work', 'del'), 'dpm')), false, 'nothing written back into the removed scope')
})

test('rename: refused while a delivery is open; with none, dpm/ moves and is read under the new name', async () => {
  await store.createTask('work', 'ren')
  const file = seed('ren')
  await assert.rejects(kernel.renameTask('work', 'ren', 'ren2'), /A delivery of app is open in this scope/)
  assert.ok(store.taskExists('work', 'ren'))
  await kernel.dpm.command('work', 'ren', 'app', 'stop')
  assert.deepEqual(kinds(file).at(-1), ['end', 'stopped'])
  await kernel.renameTask('work', 'ren', 'ren2')
  assert.deepEqual(kernel.dpm.units('work', 'ren'), [])
  // The views name the scope of now (T14): the journal's `start` keeps the old name.
  assert.deepEqual(kernel.dpm.units('work', 'ren2').map((u) => [u.task, u.repo, u.n, u.open, u.ended]), [['ren2', 'app', 1, false, 'stopped']])
})

// --- the review of T12 ---------------------------------------------------------------------------

test('F2 · the archive decides the refusal again with DPM held still: a step found then ends nothing', async () => {
  await store.createTask('work', 'late')
  const file = seed('late', [{ by: 'dpm', kind: 'step', step: 1, what: 'push', key: 'app:1:1' }])
  // The first check saw no step (it started after it): DPM's own check refuses.
  const real = kernel.dpm.stepRunning
  kernel.dpm.stepRunning = () => false
  try {
    await assert.rejects(kernel.archive.archive('work', 'late'), /A delivery step of app is running in this scope/)
  } finally {
    kernel.dpm.stepRunning = real
  }
  assert.ok(store.taskExists('work', 'late'))
  assert.deepEqual(kinds(file).at(-1), ['step', undefined], 'nothing ended')
  assert.equal(kernel.dpm.units('work', 'late')[0].open, true)
})

test('F6 · an archive that fails before the deliveries end leaves DPM\'s state of the scope alone', async () => {
  await store.createTask('work', 'fails')
  seed('fails')
  const forgotten = []
  const realForget = kernel.dpm.forget
  const realPreviews = kernel.archive.savePreviews
  kernel.dpm.forget = (ws, task) => { forgotten.push([ws, task]); realForget(ws, task) }
  kernel.archive.savePreviews = async () => { throw new Error('disk full') }
  try {
    await assert.rejects(kernel.archive.archive('work', 'fails'), /disk full/)
  } finally {
    kernel.dpm.forget = realForget
    kernel.archive.savePreviews = realPreviews
  }
  assert.deepEqual(forgotten, [])
  assert.equal(kernel.dpm.units('work', 'fails')[0].open, true)
})

test('F4 · a single-session archive keeps the executor\'s delivery settings; its restore brings them back', async () => {
  await store.createTask('work', 'one')
  const keep = kernel.sessions.createSession({ workspace: 'work', task: 'one' }, [], 'agent', 'Stay', 'draft', [], true, {}, 'executor')
  const info = kernel.sessions.createSession({ workspace: 'work', task: 'one' }, [], 'agent', 'Go', 'draft', [], true, {}, 'executor')
  await kernel.dpm.setConfig(info.id, { deliver: true, fixAttempts: 2 })
  await kernel.sessions.flushTask('work', 'one')
  const archive = await kernel.archive.archiveSession(info.id)
  assert.equal(kernel.sessions.sessionInfo(info.id), undefined)
  await new Promise((r) => setTimeout(r, 50)) // the deletion's config drop
  assert.equal(fs.existsSync(path.join(store.taskDir('work', 'one'), 'dpm', 'sessions', `${info.id}.json`)), false)
  await kernel.archive.restore(archive.id)
  assert.deepEqual([kernel.dpm.config(info.id).deliver, kernel.dpm.config(info.id).fixAttempts], [true, 2])
  assert.equal(kernel.dpm.config(keep.id).deliver, false)
})

test('F1 · the remote API carries the deliveries; DPM\'s views map onto its shapes', async () => {
  for (const m of ['delivery.config', 'delivery.setConfig', 'delivery.units', 'delivery.get', 'delivery.approve', 'delivery.command', 'delivery.queue', 'delivery.queueMove', 'delivery.queuePause'])
    assert.ok(REMOTE_API_METHODS.includes(m), m)
  assert.ok(REMOTE_EVENTS.includes('delivery-changed'))

  await store.createTask('work', 'remote')
  seed('remote')
  const [u] = kernel.dpm.units('work', 'remote')
  const unit = remoteDeliveryUnit(u)
  assert.deepEqual(Object.keys(unit).sort(), ['method', 'n', 'open', 'repo', 'scope', 'status', 'workspace'])
  assert.deepEqual([unit.workspace, unit.scope, unit.repo, unit.method, unit.n, unit.open], ['work', 'remote', 'app', 'pr', 1, true])
  assert.equal(unit.status, u.status.text)
  const d = remoteDelivery('work', 'remote', 'app', kernel.dpm.state('work', 'remote', 'app'))
  assert.deepEqual([d.paused, d.ended, d.tip, d.canApprove], [false, undefined, 'c0', false])
  assert.equal('journal' in d, false, 'no journal over the wire')
  const q = remoteDeliveryQueue(kernel.dpm.queue('work'))
  assert.equal(q.workspace, 'work')
  assert.ok(q.open.some((x) => x.scope === 'remote' && x.repo === 'app'))
})
