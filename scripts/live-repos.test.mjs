// Changing a started session's repos and modes between turns
// (docs/requirements-live-session-config.md §5.1, §6), against the kernel with
// restored sessions and no docker: what is available and why not, per repo
// and mode; Apply stops a session whose container is up through the ordinary
// stop path, then writes the record; a failed write is undone; the chat line
// and the agent's note. The container replacement itself (the next wake) is
// tested in docker-runtime.test.mjs.
//
//   node --test scripts/live-repos.test.mjs
import { test, after } from 'node:test'
import { bundle } from './lib/bundle.mjs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const S = (rel) => JSON.stringify(path.join(ROOT, rel))

const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-live-repos-'))
process.env.GURT_ROOT = GURT_ROOT

// No docker: the boot reconcile must never see a real daemon's containers.
const stubBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-live-repos-bin-'))
fs.writeFileSync(
  path.join(stubBin, 'docker'),
  '#!/bin/sh\necho "Cannot connect to the Docker daemon (test stub)" >&2\nexit 1\n',
  { mode: 0o755 }
)
process.env.PATH = `${stubBin}${path.delimiter}${process.env.PATH ?? ''}`

const outfile = path.join(os.tmpdir(), `gurt-live-repos-${process.pid}.mjs`)
await bundle({
  stdin: {
    contents:
      `export { createKernel } from ${S('src/main/kernel.ts')}\n` +
      `export { mountsChange, anchorChange } from ${S('src/main/sessions/liveRepos.ts')}\n` +
      `export { flushSync } from ${S('src/main/log.ts')}`,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  outfile
})
const m = await import(pathToFileURL(outfile).href)

after(() => {
  m.flushSync()
  fs.rmSync(outfile, { force: true })
  fs.rmSync(stubBin, { recursive: true, force: true })
  fs.rmSync(GURT_ROOT, { recursive: true, force: true })
})

const ws = 'w'
const task = 't'
const REPOS = ['a', 'b', 'c', 'd', 'e']
fs.mkdirSync(path.join(GURT_ROOT, ws, task), { recursive: true })
fs.writeFileSync(
  path.join(GURT_ROOT, ws, 'workspace.json'),
  JSON.stringify({
    repos: REPOS.map((name) => ({ name, url: `https://github.com/o/${name}.git` })),
    envs: [{ name: 'dev', image: 'x', repo: 'a' }]
  })
)
for (const repo of REPOS) execFileSync('git', ['init', '-q', path.join(GURT_ROOT, ws, task, repo)], { stdio: 'ignore' })
fs.writeFileSync(path.join(GURT_ROOT, ws, task, 'task.json'), JSON.stringify({}))
fs.writeFileSync(
  path.join(GURT_ROOT, 'agents.json'),
  JSON.stringify({
    cc: { kind: 'claude-code', label: 'Claude', credentialId: '' },
    cx: { kind: 'codex', label: 'Codex', credentialId: '' },
    gm: { kind: 'gemini', label: 'Gemini', credentialId: '' }
  })
)

const container = (repos, extra = {}) => ({
  status: 'stopped', id: `cid-${repos.join('')}`, remoteWorkspaceFolder: '/workspaces', user: 'dev', path: '/x',
  repos, artifacts: true, history: true, ...extra
})
const session = (id, info, extra = {}) => ({
  info: { id, env: 'dev', role: 'executor', task, workspace: ws, title: id.toUpperCase(), agent: 'cc', state: 'started', mcp: [], startPrompt: 'go', ...info },
  acpSessionId: `acp-${id}`,
  ...extra
})
fs.writeFileSync(
  path.join(GURT_ROOT, ws, task, 'sessions.json'),
  JSON.stringify([
    // The session under test, asleep: its container is stopped.
    session('me', { repos: ['a'], repoModes: { a: 'write' }, container: container(['a'], { readonlyRepos: [] }) }),
    // Another session writes `b`, its container up.
    session('w', { repos: ['b'], repoModes: { b: 'write' }, container: container(['b'], { status: 'running' }) }),
    // A queued session waits to write `c` — and `b`, which W holds, so it
    // stays queued.
    { ...session('q', { repos: ['b', 'c'], repoModes: { b: 'write', c: 'write' }, state: 'queued' }), acpSessionId: undefined },
    // Kinds and records the feature refuses.
    session('gem', { agent: 'gm', repos: ['d'], repoModes: { d: 'read' }, container: container(['d']) }),
    session('cdx', { agent: 'cx', repos: ['d'], repoModes: { d: 'read' } }),
    session('old', { repos: ['d'], repoModes: { d: 'read' }, container: container(['d'], { history: undefined }) }),
    session('pro', { role: 'proactive', repos: ['d'], container: container(['d']) }),
    // A codex session with a container to carry its history from.
    session('cx2', { agent: 'cx', role: 'researcher', repos: ['d'], repoModes: { d: 'read' }, container: container(['d']) }),
    // Its container up, for the stop-then-change path.
    session('live', { role: 'researcher', repos: ['a', 'd'], repoModes: { a: 'read', d: 'read' }, container: container(['a', 'd'], { status: 'running', readonlyRepos: ['a', 'd'] }) })
  ])
)

const kernel = m.createKernel()
await kernel.ready
const sess = kernel.sessions
const S_ = (id) => sess.sessions.get(id)
kernel.containers.noteIdle = () => {}
kernel.containers.noteActive = () => {}
/** What reached the ordinary stop path, and the record's repos at that moment. */
const stops = []
kernel.containers.stop = async (id, reason) => {
  const s = S_(id)
  stops.push({ id, reason, repos: [...s.info.repos] })
  sess.detach(id)
  s.info.container = { ...s.info.container, status: 'stopped' }
}
const onDisk = (id) =>
  JSON.parse(fs.readFileSync(path.join(GURT_ROOT, ws, task, 'sessions.json'), 'utf8')).find((x) => x.info.id === id).info

test('mountsChange / anchorChange: what replaces a container, what would change the environment', () => {
  const x = (repos, repoModes) => ({ role: 'executor', repos, repoModes })
  assert.equal(m.mountsChange(x(['a', 'b'], { a: 'write', b: 'read' }), x(['a', 'b'], { a: 'write', b: 'read-locked' })), false)
  assert.equal(m.mountsChange(x(['a'], { a: 'write' }), x(['a', 'b'], { a: 'write', b: 'read' })), true)
  assert.equal(m.mountsChange(x(['a', 'b'], { a: 'write', b: 'read' }), x(['a', 'b'], { a: 'write', b: 'write' })), true)
  assert.equal(m.anchorChange(x(['a'], { a: 'write' }), x(['a', 'b'], { a: 'write', b: 'write' })), undefined, 'the first write repo stays the anchor')
  assert.match(m.anchorChange(x(['a', 'b'], { a: 'read', b: 'read' }), x(['a', 'b'], { a: 'read', b: 'write' })), /built from a/)
  assert.match(m.anchorChange(x(['a'], { a: 'read' }), x(['a'], { a: 'write' })), /built from a/, 'the anchor turning writable runs its setup: a change')
})

test('options: busy clones and queued waiters are shown disabled with the session that holds or wants them', async () => {
  const o = await sess.liveRepoOptions('me')
  assert.equal(o.unavailable, undefined)
  const by = (r) => o.repos.find((x) => x.repo === r)
  assert.deepEqual(o.repos.map((r) => r.repo), ['a', 'b', 'c', 'd', 'e'], 'every repo of the workspace, the picked ones first')
  assert.equal(by('b').blocked, 'Used by W', 'another session writes it')
  assert.equal(by('b').modes.read, 'Used by W', 'not even read: a busy clone cannot be added in any mode')
  assert.equal(by('c').blocked, 'Q is waiting for it', 'a queued writer is not overtaken')
  assert.equal(by('d').blocked, undefined)
  assert.deepEqual(by('d').modes, {}, 'free: every mode; the anchor (a, the first write repo) stays')
})

test("options: the anchor and the role guard the session's own repos", async () => {
  const o = await sess.liveRepoOptions('me')
  const a = o.repos.find((x) => x.repo === 'a')
  assert.equal(a.picked, true)
  assert.ok(a.blocked, 'removing the anchor, the only write repo, is refused')
  assert.match(a.modes.read, /built from a/)
})

test("whole feature: kinds without history outside the container, records from before it, gurt's own roles", async () => {
  assert.match((await sess.liveRepoOptions('gem')).unavailable, /^gemini keeps its conversation inside the container; changing repositories would lose it\.$/)
  assert.match((await sess.liveRepoOptions('cdx')).unavailable, /started before its conversation was kept outside the container/, 'codex, no container to carry from')
  assert.match((await sess.liveRepoOptions('old')).unavailable, /started before its conversation was kept outside the container/)
  assert.match((await sess.liveRepoOptions('pro')).unavailable, /set by gurt/)
  assert.equal((await sess.liveRepoOptions('cx2')).unavailable, undefined, 'codex carries its history over')
  await assert.rejects(sess.setLiveRepos('gem', ['d', 'a'], { d: 'read', a: 'read' }), /keeps its conversation inside/)
  // A claude-code session whose host history dir holds something is fine,
  // whatever its container record says.
  const dir = path.join(GURT_ROOT, ws, task, '.multirepo', 'old', 'history', 'claude-projects')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'x.jsonl'), '{}\n')
  const o = await sess.liveRepoOptions('old')
  fs.rmSync(path.join(GURT_ROOT, ws, task, '.multirepo', 'old'), { recursive: true, force: true })
  if (o.unavailable) assert.fail(`the host history dir did not count (is it at ${dir}?): ${o.unavailable}`)
})

test('between turns only: a running turn or a queued prompt disables the change', async () => {
  const s = S_('me')
  s.busy = true
  try {
    assert.equal((await sess.liveRepoOptions('me')).unavailable, 'Repositories can be changed between turns.')
    await assert.rejects(sess.setLiveRepos('me', ['a', 'd'], { a: 'write', d: 'read' }), /between turns/)
  } finally {
    s.busy = false
  }
})

test('asleep: the record changes, nothing is stopped or woken, the user and the agent are told', async () => {
  const s = S_('me')
  const before = stops.length
  await sess.setLiveRepos('me', ['a', 'd'], { a: 'write', d: 'read' })
  assert.equal(stops.length, before, 'nothing to stop')
  assert.deepEqual(s.info.repos, ['a', 'd'])
  assert.equal(s.info.repoModes.d, 'read')
  assert.equal(s.attached, false)
  assert.equal(s.entries.at(-1).text, 'Repositories changed: + d (read). Applies with the next message.')
  assert.match(s.preface, /\/workspaces\/d — added, read/)
  assert.deepEqual(onDisk('me').repos, ['a', 'd'], 'persisted before it returns')
  assert.equal(s.reposApplying, undefined)
  assert.equal(s.draining, false)
  // A busy clone is refused at apply time too, in any mode.
  await assert.rejects(sess.setLiveRepos('me', ['a', 'd', 'b'], { a: 'write', d: 'read', b: 'read' }), /Used by W/)
  s.preface = undefined
})

test('container up: stopped through the ordinary path first, then the record changes', async () => {
  const s = S_('live')
  s.attached = true
  await assert.rejects(sess.setLiveRepos('live', ['a', 'd', 'c'], { a: 'read', d: 'read', c: 'read-locked' }), /Q is waiting for it/)
  await assert.rejects(sess.setLiveRepos('live', ['a', 'd', 'b'], { a: 'read', d: 'read', b: 'read' }), /Used by W/)
  assert.ok(!stops.some((x) => x.id === 'live'), 'a refused change touches nothing')
  await sess.setLiveRepos('live', ['a', 'd', 'e'], { a: 'read', d: 'read', e: 'read-locked' })
  const stop = stops.find((x) => x.id === 'live')
  assert.deepEqual(stop, { id: 'live', reason: 'user', repos: ['a', 'd'] }, 'stopped while the record still had the old repos')
  assert.equal(s.attached, false, 'the agent is detached; it reattaches with the next message')
  assert.equal(s.info.container.status, 'stopped')
  assert.deepEqual(s.info.repos, ['a', 'd', 'e'])
  assert.deepEqual(s.info.container.repos, ['a', 'd'], 'the container record is the old one: the next wake replaces it')
  assert.match(s.entries.at(-1).text, /\+ e \(read-locked\)\. Applies with the next message\./)
  assert.match(s.preface, /\/workspaces\/e — added, read-locked/)
  s.preface = undefined
})

test('read ↔ read-locked: the claim changes, the agent gets no note', async () => {
  const s = S_('live')
  await sess.setLiveRepos('live', ['a', 'd', 'e'], { a: 'read', d: 'read-locked', e: 'read-locked' })
  assert.equal(s.info.repoModes.d, 'read-locked')
  assert.deepEqual(sess.claims(s).map((c) => c.repo), ['d', 'e'])
  assert.equal(s.preface, undefined, 'the agent sees the same files')
  assert.match(s.entries.at(-1).text, /d: read → read-locked/)
})

test('a record that could not be written is not applied', async () => {
  const s = S_('live')
  const persistence = sess.persistNow
  sess.persistNow = async () => { throw new Error('disk full') }
  try {
    await assert.rejects(sess.setLiveRepos('live', ['a', 'd'], { a: 'read', d: 'read-locked' }), /disk full/)
    assert.deepEqual(s.info.repos, ['a', 'd', 'e'], 'the old repos are back')
    assert.equal(s.info.repoModes.e, 'read-locked')
    assert.equal(s.reposApplying, undefined)
    assert.equal(s.draining, false)
    assert.equal(s.preface, undefined)
  } finally {
    sess.persistNow = persistence
  }
})

test('a container record from before readonlyRepos gets the mounts it was created with stamped before the record changes', async () => {
  const s = S_('me')
  s.info.container = { ...s.info.container, status: 'stopped', repos: [...s.info.repos] }
  delete s.info.container.readonlyRepos
  await sess.setLiveRepos('me', s.info.repos, { a: 'write', d: 'read-locked' })
  assert.deepEqual(s.info.container.readonlyRepos, ['d'], 'the mounts the container was created with')
  s.preface = undefined
})

test('while the record is written, nothing wakes the session; a prompt waits and goes after', async () => {
  const s = S_('me')
  const persistence = sess.persistNow
  const originalAttach = sess.attach
  let attached = 0
  sess.attach = async () => { attached++; throw new Error('no agent in this test') }
  const drain = sess.drainPending
  const drained = []
  sess.drainPending = async (x) => { drained.push(x) }
  let seen
  sess.persistNow = async (x) => {
    if (!seen && x === s) {
      seen = { draining: x.draining, applying: x.reposApplying }
      await sess.prompt('me', 'hello').catch(() => undefined)
      await new Promise((r) => setImmediate(r))
      seen.attachedDuring = attached
      drained.length = 0
    }
    return persistence.call(sess, x)
  }
  try {
    await sess.setLiveRepos('me', [...s.info.repos, 'e'], { a: 'write', d: 'read-locked', e: 'read' })
    assert.deepEqual(seen, { draining: true, applying: true, attachedDuring: 0 }, 'no wake while the write runs')
    assert.equal(s.reposApplying, undefined)
    assert.ok(drained.includes(s), 'released after the write: the waiting prompt goes')
  } finally {
    sess.persistNow = persistence
    sess.attach = originalAttach
    sess.drainPending = drain
    s.pending.length = 0
    s.preface = undefined
  }
})

test('the wake after a replacement: the retiring container is removed once the agent has resumed, not before, not on failure', async () => {
  const s = S_('cx2')
  s.attached = false
  s.info.container = { ...s.info.container, id: 'cid-new', status: 'running', retiring: { ...s.info.container, id: 'cid-old' } }
  const saved = {
    resolveLaunch: sess.events.resolveLaunch,
    retire: sess.events.retireReplacedContainer,
    attachMcp: sess.attachMcp,
    connection: sess.connection,
    applyStartConfig: sess.applyStartConfig,
    applyAutoAllow: sess.applyAutoAllow
  }
  const calls = []
  let resumeFails = 1
  sess.events.resolveLaunch = async () => ({ remoteWorkspaceFolder: '/workspaces', agent: { id: 'codex' } })
  sess.events.retireReplacedContainer = async (id) => { calls.push(`retire:${id}`) }
  sess.attachMcp = async () => []
  sess.connection = async () => ({
    protocol: {
      version: 1,
      capabilities: {},
      resumeSession: async () => {
        calls.push('resume')
        if (resumeFails-- > 0) throw new Error('could not resume')
        return {}
      }
    }
  })
  sess.applyStartConfig = async () => {}
  sess.applyAutoAllow = async () => {}
  try {
    await assert.rejects(sess.attach(s), /could not resume/)
    assert.deepEqual(calls, ['resume'], 'kept: the agent did not come up in the new one')
    await sess.attach(s)
    assert.deepEqual(calls, ['resume', 'resume', 'retire:cx2'])
  } finally {
    Object.assign(sess.events, { resolveLaunch: saved.resolveLaunch, retireReplacedContainer: saved.retire })
    sess.attachMcp = saved.attachMcp
    sess.connection = saved.connection
    sess.applyStartConfig = saved.applyStartConfig
    sess.applyAutoAllow = saved.applyAutoAllow
    sess.connections.delete('cx2')
    s.attached = false
  }
})
