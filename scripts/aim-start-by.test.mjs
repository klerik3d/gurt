// AIM step 1, part 2 (docs/requirements-invocations.md): who started a session.
// `SessionInfo.started` says who queued or ran the session last and in the name
// of what; copies never carry it. A headless kernel on a temp GURT_ROOT; no
// agent, no containers (a start that is attempted fails into a draft, which
// leaves `started` as it was).
//
//   node --test scripts/aim-start-by.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const S = (rel) => JSON.stringify(path.join(ROOT, rel))
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-aim-start-'))
process.env.GURT_ROOT = GURT_ROOT
const outfile = path.join(os.tmpdir(), `gurt-aim-start-${process.pid}.mjs`)
await bundle({
  stdin: {
    contents:
      `export { createKernel } from ${S('src/main/kernel.ts')}\n` +
      `export { flushSync } from ${S('src/main/log.ts')}\n` +
      `export { writeProactiveState } from ${S('src/main/store.ts')}\n` +
      `export * from ${S('src/shared/aim/index.ts')}`,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  outfile
})
const m = await import(pathToFileURL(outfile).href)

const ws = 'w'
const task = 't'
fs.mkdirSync(path.join(GURT_ROOT, ws, task), { recursive: true })
fs.writeFileSync(
  path.join(GURT_ROOT, ws, 'workspace.json'),
  JSON.stringify({
    repos: [{ name: 'alpha', url: 'https://github.com/o/alpha.git' }],
    envs: [{ name: 'dev', image: 'x', repo: 'alpha' }],
    defaultAgent: 'a1'
  })
)
fs.writeFileSync(path.join(GURT_ROOT, ws, task, 'task.json'), JSON.stringify({}))
fs.writeFileSync(path.join(GURT_ROOT, 'agents.json'), JSON.stringify({}))

const kernel = m.createKernel()
kernel.containers.reconcile = async () => {}
kernel.containers.resolveLaunch = async () => {
  throw new Error('no containers in this test')
}
kernel.containers.stop = async () => {}
await kernel.ready
kernel.proactive.stop()

// The kernel is still writing when the last test returns: session logs and
// sessions.json behind their timers, the turn journal, gurt.log. A file landing
// in a directory `rmSync` is taking down fails the whole file with ENOTEMPTY.
// So, as in plan-limits.test.mjs: write out every session (test 5's runs live
// in other tasks), drop the workspace's sessions (their timers go with them),
// flush the logs, and only then remove the root, retrying, for the journal's
// last append, which nothing here can wait on.
//
// Dropping a proactive agent's run session ends the run, and that writes the
// agent's proactive-state.json without anyone awaiting it. Writes to one file
// are chained, so writing the same state again and awaiting it waits that one
// out.
after(async () => {
  await kernel.sessions.flushForRestart().catch(() => {})
  kernel.sessions.dropWorkspaceSessions(ws)
  for (const a of kernel.proactive.views(ws)) await m.writeProactiveState(ws, a.name, a.state).catch(() => {})
  m.flushSync()
  fs.rmSync(outfile, { force: true })
  fs.rmSync(GURT_ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

const ref = { workspace: ws, task, env: 'dev' }
const draft = (prompt = 'go') => kernel.sessions.createSession(ref, ['alpha'], 'a1', prompt, 'draft', [], true, {}, 'executor', undefined, undefined, { alpha: 'write' })
const rows = () => JSON.parse(fs.readFileSync(path.join(GURT_ROOT, ws, task, 'sessions.json'), 'utf8'))
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms))

test('1: enqueue records who, in memory and on disk', async () => {
  const d = draft()
  const by = { actor: m.USER, cause: m.userCause(d.id) }
  kernel.sessions.enqueue(d.id, by)
  assert.deepEqual(kernel.sessions.sessionInfo(d.id).started, by)
  assert.notEqual(kernel.sessions.sessionInfo(d.id).started, by, 'a copy, not the caller\'s object')
  await kernel.sessions.flushTask(ws, task)
  assert.deepEqual(rows().find((r) => r.info.id === d.id).info.started, by)
  await tick()
})

test('2: a DPM fix draft run by the user: the user, in the name of the fix', async () => {
  const d = draft()
  kernel.sessions['sessions'].get(d.id).info.dpmDraft = { from: 'src', key: 'web:2:5' }
  const info = kernel.sessions.sessionInfo(d.id)
  const by = m.userStartBy(info)
  assert.deepEqual(by, { actor: m.USER, cause: m.dpmCause(ws, task, 'web:2:5') })
  assert.deepEqual(by.cause, { correlation: 'dpm:w/t/web#2', step: 'web:2:5' })
  kernel.sessions.run(d.id, by)
  assert.deepEqual(kernel.sessions.sessionInfo(d.id).started, by)
  // An ordinary draft is the user's own session.
  const plain = draft()
  assert.deepEqual(m.userStartBy(kernel.sessions.sessionInfo(plain.id)), { actor: m.USER, cause: { correlation: `session:${plain.id}` } })
  await tick()
})

test('3: an RPM reviewer is started by RPM, in the name of its run', async () => {
  const ex = draft()
  const id = await kernel.sessions.createReviewer({
    key: 'ex:3:7', executor: ex.id, agent: 'a1', options: {}, title: 'review', prompt: 'review it',
    line: { executor: ex.id, run: 3, seq: 1, items: [] }
  })
  assert.deepEqual(kernel.sessions.sessionInfo(id).started, { actor: m.rpmActor('ex:3:7'), cause: m.rpmCause('ex:3:7') })
  assert.equal(kernel.sessions.sessionInfo(id).started.actor.instance, 'ex#3')
  await tick()
})

test('4: duplicate, recreate and branch never copy `started`', async () => {
  const d = draft()
  const by = { actor: m.USER, cause: m.userCause(d.id) }
  kernel.sessions.enqueue(d.id, by)
  await tick()
  kernel.sessions['sessions'].get(d.id).info.started = by
  assert.equal(kernel.sessions.duplicateSession(d.id).started, undefined, 'duplicate')
  const s = kernel.sessions['sessions'].get(d.id)
  s.info.state = 'started'
  const user = kernel.sessions['push'](s, { kind: 'user', text: 'hello' })
  assert.equal(kernel.sessions.branchSession(d.id, user.id).started, undefined, 'branch')
  assert.equal(kernel.sessions.recreateSession(d.id).started, undefined, 'recreate')
  assert.deepEqual(by.actor, m.USER, 'the source kept its own')
})

test('5: a proactive agent\'s run: the clock is the agent, Run now is the user; the cause is the agent\'s either way', async () => {
  const seen = []
  kernel.sessions.spawnRun = function (templateId, title, by) {
    seen.push(by)
    const info = this.duplicateSession(templateId)
    this.renameSession(info.id, title)
    return info
  }
  await kernel.proactive.create(ws, 'tick-agent')
  await kernel.proactive.create(ws, 'now-agent')
  await kernel.proactive.update(ws, 'tick-agent', { enabled: true, everyMinutes: 5 })
  kernel.proactive.tick()
  assert.equal(seen.length, 1, 'the clock started the run')
  assert.deepEqual(seen[0], { actor: m.proactiveActor(ws, 'tick-agent'), cause: m.proactiveCause(ws, 'tick-agent') })
  await kernel.proactive.update(ws, 'tick-agent', { enabled: false })
  await kernel.proactive.runNow(ws, 'now-agent')
  assert.equal(seen.length, 2)
  assert.deepEqual(seen[1], { actor: m.USER, cause: m.proactiveCause(ws, 'now-agent') })
})
