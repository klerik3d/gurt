// Per-client cap on concurrently running sessions (`AgentInstance.
// maxConcurrentSessions`) — the client-level twin of a scope's cap
// (task-concurrency-cap.test.mjs). It counts the client's active sessions
// across every scope, and sits on top of each scope's own cap.
//
// Also the registry round-trip: a client's limits are coerced on write and on
// read, and a "default" value is dropped rather than stored.
//
//   node scripts/client-concurrency-cap.test.mjs
import { test, after } from 'node:test'
import { bundle } from './lib/bundle.mjs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// GURT_ROOT must be set before the store module loads (read at import time).
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-client-cap-'))
process.env.GURT_ROOT = GURT_ROOT

const outfile = path.join(os.tmpdir(), `gurt-client-cap-${process.pid}.mjs`)
const S = (rel) => JSON.stringify(path.join(ROOT, rel))

await bundle({
  stdin: {
    contents: `export { createKernel } from ${S('src/main/kernel.ts')}\nexport * as store from ${S('src/main/store.ts')}`,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  outfile
})

const { createKernel, store } = await import(pathToFileURL(outfile).href)

after(() => {
  fs.rmSync(outfile, { force: true })
  fs.rmSync(GURT_ROOT, { recursive: true, force: true })
})

const ws = 'w'
fs.mkdirSync(path.join(GURT_ROOT, ws), { recursive: true })
fs.writeFileSync(
  path.join(GURT_ROOT, ws, 'workspace.json'),
  JSON.stringify({
    repos: [
      { name: 'alpha', url: 'https://github.com/o/alpha.git' },
      { name: 'beta', url: 'https://github.com/o/beta.git' }
    ],
    envs: [{ name: 'dev', image: 'x', repo: 'alpha' }]
  })
)
// capped runs one session at a time; free has no cap.
const AGENTS = {
  capped: { kind: 'claude-code', label: 'capped', maxConcurrentSessions: 1 },
  free: { kind: 'claude-code', label: 'free' }
}
fs.writeFileSync(path.join(GURT_ROOT, 'agents.json'), JSON.stringify(AGENTS))

const kernel = createKernel()
await kernel.ready

/** Wait until the session leaves `starting` and report how it settled. */
async function settle(id) {
  for (let i = 0; i < 200; i++) {
    const snap = kernel.sessions.snapshot(id)
    if (snap && snap.info.state !== 'starting') return snap
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`session ${id} never left "starting"`)
}

let nextTask = 0
/** A fresh scope per call: the cap under test spans scopes, so two sessions
 *  of one client in two scopes is exactly the case to prove. */
function newRef() {
  const task = `t${nextTask++}`
  fs.mkdirSync(path.join(GURT_ROOT, ws, task), { recursive: true })
  fs.writeFileSync(path.join(GURT_ROOT, ws, task, 'task.json'), JSON.stringify({}))
  return { workspace: ws, task, env: 'dev' }
}

const mk = (ref, repo, agent, title) => {
  const info = kernel.sessions.createSession(ref, [repo], agent, 'hi', 'draft', [], true, {}, 'executor', undefined, undefined, { [repo]: 'write' })
  kernel.sessions.renameSession(info.id, title)
  return info.id
}
const markActive = (id, repo) =>
  kernel.sessions.patchContainer(id, { status: 'running', id: `container-${id}`, remoteWorkspaceFolder: '/app', repos: [repo] })
const markIdle = (id) => kernel.sessions.patchContainer(id, undefined)

test('cap of 1 spans scopes: a second session of the client queues, another client does not', async () => {
  const a = mk(newRef(), 'alpha', 'capped', 'A')
  markActive(a, 'alpha')
  const ref = newRef()
  const b = mk(ref, 'beta', 'capped', 'B')
  kernel.sessions.run(b)
  const queued = kernel.sessions.snapshot(b)
  assert.equal(queued.info.state, 'queued', '"Run now" queues behind the client\'s full slot')
  assert.match(queued.waiting ?? '', /client runs 1 session at once/)

  const c = mk(ref, 'alpha', 'free', 'C')
  kernel.sessions.run(c)
  assert.notEqual((await settle(c)).info.state, 'queued', 'an uncapped client is not held by it')

  markIdle(a)
  kernel.sessions.schedule()
  assert.notEqual((await settle(b)).info.state, 'queued', 'a freed slot lets the queued session start')
})

test('cap of 1: the scheduler starts only the earlier queued item per pass, across scopes', async () => {
  const a = mk(newRef(), 'alpha', 'capped', 'A')
  const b = mk(newRef(), 'alpha', 'capped', 'B')
  kernel.sessions.enqueue(a)
  kernel.sessions.enqueue(b)
  assert.equal(kernel.sessions.snapshot(a).info.state, 'starting', 'earlier item takes the slot')
  assert.equal(kernel.sessions.snapshot(b).info.state, 'queued', 'later item waits its turn')
  await settle(a)
  await settle(b)
})

test('raising the cap in the registry releases what it held', async () => {
  const a = mk(newRef(), 'alpha', 'capped', 'A')
  markActive(a, 'alpha')
  const b = mk(newRef(), 'alpha', 'capped', 'B')
  kernel.sessions.enqueue(b)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(kernel.sessions.snapshot(b).info.state, 'queued')

  kernel.sessions.loadAgentKinds({ ...AGENTS, capped: { ...AGENTS.capped, maxConcurrentSessions: 2 } })
  assert.notEqual((await settle(b)).info.state, 'queued')
  kernel.sessions.loadAgentKinds(AGENTS)
  markIdle(a)
})

test('a client\'s limits are coerced on write and read; defaults are not stored', async () => {
  await store.setAgents({
    x: { kind: 'claude-code', label: 'x', maxConcurrentSessions: 2.7, holdAtPercent: 30 },
    y: { kind: 'claude-code', label: 'y', maxConcurrentSessions: 0, holdAtPercent: Number.NaN }
  })
  const disk = JSON.parse(fs.readFileSync(path.join(GURT_ROOT, 'agents.json'), 'utf8'))
  assert.deepEqual(disk.x, { kind: 'claude-code', label: 'x', maxConcurrentSessions: 2, holdAtPercent: 50 })
  assert.deepEqual(disk.y, { kind: 'claude-code', label: 'y' })

  // A hand-edited file is read the same way.
  fs.writeFileSync(
    path.join(GURT_ROOT, 'agents.json'),
    JSON.stringify({ z: { kind: 'claude-code', label: 'z', maxConcurrentSessions: 'lots', holdAtPercent: 120 } })
  )
  assert.deepEqual((await store.getAgents()).z, { kind: 'claude-code', label: 'z', holdAtPercent: 100 })
})
