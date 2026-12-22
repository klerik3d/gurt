// ACP v2, the last stage (docs/requirements-acp-v2.md): background work,
// `requires_action`, fork/rewind, and the version on the run's log records.
//
//   - the protocol (src/main/acpProtocol/v2.ts), against a fake v2 adapter: a
//     root `state_update` reaches the manager as a `state` event with its
//     background list; `stopBackground` cancels exactly the listed items that
//     advertise `cancel`, and `session/cancel` alone does not; `session.fork`
//     is read from `initialize`, and `session/fork` carries the fork point;
//   - the manager and the kernel (restored sessions, no docker, no agent):
//     background work keeps a session from being idle (auto-stop, the queue
//     reaper) and releases it when it ends; `requires_action` joins the
//     permission prompts in `session.awaiting` without a second emit; a Stop
//     keeps the prompt of a background tool call; a v2 agent session without
//     fork cannot be rewound (API and snapshot), one with fork is forked and
//     never re-created with a preface; the `acp` field of `agent.turn`.
//
//   node --test scripts/acp-v2-polish.test.mjs
import { test, after } from 'node:test'
import { bundle } from './lib/bundle.mjs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const S = (rel) => JSON.stringify(path.join(ROOT, rel))

// store.ts reads GURT_ROOT at module load — set it before the import.
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-acp-v2-polish-'))
process.env.GURT_ROOT = GURT_ROOT

// No docker on any host (see prompt-queue.test.mjs: the boot reconcile must
// never see a real daemon's containers).
const stubBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-acp-v2-polish-bin-'))
fs.writeFileSync(
  path.join(stubBin, 'docker'),
  '#!/bin/sh\necho "Cannot connect to the Docker daemon (test stub)" >&2\nexit 1\n',
  { mode: 0o755 }
)
process.env.PATH = `${stubBin}${path.delimiter}${process.env.PATH ?? ''}`

const outfile = path.join(os.tmpdir(), `gurt-acp-v2-polish-${process.pid}.mjs`)
await bundle({
  stdin: {
    contents:
      `export { createKernel } from ${S('src/main/kernel.ts')}\n` +
      `export { createProtocol } from ${S('src/main/acpProtocol/index.ts')}\n` +
      `export { JsonRpcPeer } from ${S('src/main/jsonrpc.ts')}\n` +
      `export { REWIND_NEEDS_FORK, REQUIRES_ACTION_GRACE_MS, acpVersionOf } from ${S('src/main/sessions/pure.ts')}\n` +
      `export { flushSync, logDir } from ${S('src/main/log.ts')}`,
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

const tick = () => new Promise((r) => setImmediate(r))

// The kernel: restored sessions, set up before any test is registered (a
// top-level await after a `test()` would let the runner finish without them).
const ws = 'w'
const task = 't'
const REPOS = ['r-bg', 'r-wait', 'r-stop', 'r-rw1', 'r-rw2', 'r-rw3', 'r-log', 'r-q1', 'r-mcp']
fs.mkdirSync(path.join(GURT_ROOT, ws, task), { recursive: true })
fs.writeFileSync(
  path.join(GURT_ROOT, ws, 'workspace.json'),
  JSON.stringify({
    repos: REPOS.map((name) => ({ name, url: `https://github.com/o/${name}.git` })),
    envs: [{ name: 'dev', image: 'x', repo: 'r-bg' }],
    mcpServers: [{ id: 'docs', url: 'https://docs.example/mcp' }]
  })
)
for (const repo of REPOS) execFileSync('git', ['init', '-q', path.join(GURT_ROOT, ws, task, repo)], { stdio: 'ignore' })
fs.writeFileSync(path.join(GURT_ROOT, ws, task, 'task.json'), JSON.stringify({}))
fs.writeFileSync(path.join(GURT_ROOT, ws, 'agents.json'), JSON.stringify({}))

/** A session restored `started` (no docker, no agent): on ACP v2 unless `v1`. */
const started = (id, repo, extra = {}) => ({
  info: {
    id,
    env: 'dev',
    role: 'executor',
    repos: [repo],
    task,
    workspace: ws,
    title: id,
    agent: 'a1',
    state: 'started',
    mcp: [],
    startPrompt: 'go'
  },
  acpSessionId: `acp-${id}`,
  acpSessionVersion: 2,
  ...extra
})
fs.writeFileSync(
  path.join(GURT_ROOT, ws, task, 'sessions.json'),
  JSON.stringify([
    started('bg', 'r-bg'),
    started('wait', 'r-wait'),
    started('stop', 'r-stop'),
    started('rw1', 'r-rw1', { acpForkless: true }),
    started('rw2', 'r-rw2'),
    { ...started('rw3', 'r-rw3'), acpSessionVersion: undefined },
    started('log', 'r-log'),
    started('mcp', 'r-mcp'),
    { ...started('mcp1', 'r-mcp1'), acpSessionVersion: undefined },
    { ...started('mcpz', 'r-mcpz'), acpSessionVersion: undefined },
    // Queued behind `bg`'s clone, for the reaper.
    { ...started('q1', 'r-bg'), acpSessionVersion: undefined }
  ])
)

const kernel = m.createKernel()
await kernel.ready
const sess = kernel.sessions
const S_ = (id) => sess.sessions.get(id)

// The idle policy's two ends, recorded: nothing reaches for a container.
const idles = []
const actives = []
const stops = []
kernel.containers.noteIdle = (id) => idles.push(id)
kernel.containers.noteActive = (id) => actives.push(id)
kernel.containers.stop = async (id, reason) => {
  stops.push({ id, reason })
}
const emitted = []
for (const name of ['session.awaiting', 'session.agentWork'])
  kernel.bus.on(name, (payload) => emitted.push({ name, ...payload }))
const awaitings = (id) => emitted.filter((e) => e.name === 'session.awaiting' && e.sessionId === id).map((e) => e.awaiting)

/** What the protocol would report for `id`'s agent session. */
const agent = (id, event) => sess.onAgentEvent(S_(id).acpSessionId, event)

// ---------------------------------------------------------------------------
// The protocol, against a fake v2 adapter
// ---------------------------------------------------------------------------

/** An initialized v2 connection over a fake adapter process. */
async function v2(init = {}) {
  const writes = []
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), {
      write(line) {
        writes.push(line)
        return true
      }
    })
  })
  const peer = new m.JsonRpcPeer(child, () => {}, 'p')
  const events = []
  const sink = {
    onEvent: (sessionId, event) => events.push({ sessionId, event }),
    onPermission: () => ({ outcome: 'cancelled' })
  }
  const protocol = m.createProtocol(peer, sink, { version: 2 })
  const sent = () => writes.map((l) => JSON.parse(l))
  const feed = (...msgs) =>
    child.stdout.emit('data', Buffer.from(msgs.map((msg) => JSON.stringify(msg) + '\n').join(''), 'utf8'))
  const reqs = (method) => sent().filter((f) => f.method === method)
  const req = (method) => reqs(method).at(-1)
  const answer = (method, result) => feed({ jsonrpc: '2.0', id: req(method).id, result })
  const update = (sessionId, u) => feed({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } })
  const pending = protocol.initialize()
  await tick()
  answer('initialize', {
    protocolVersion: 2,
    info: { name: 'fake-agent', version: '0' },
    capabilities: { session: { prompt: {}, ...init } }
  })
  await pending
  return { protocol, sent, feed, reqs, req, answer, update, events }
}

test('protocol: a root state_update is a `state` event with its background list; a child\'s stays its placeholder', async () => {
  const h = await v2()
  h.update('s1', {
    sessionUpdate: 'state_update',
    state: 'idle',
    background: [
      { type: 'terminal', terminalId: 't1' },
      { type: 'tool_call', toolCallId: 'c1' },
      { type: 'subagent', sessionId: 'k1' },
      { type: '_custom/thing' },
      'not even an object'
    ]
  })
  h.update('s1', { sessionUpdate: 'state_update', state: 'running' })
  h.update('s1', { sessionUpdate: 'subagent_update', sessionId: 'k1', title: 'helper' })
  h.update('k1', { sessionUpdate: 'state_update', state: 'running', background: [] })
  await tick()
  const states = h.events.filter((e) => e.event.type === 'state')
  assert.deepEqual(states.map((e) => e.sessionId), ['s1', 's1'], "only the root's own states are `state` events")
  assert.deepEqual(states[0].event, {
    type: 'state',
    state: 'idle',
    background: [
      { kind: 'terminal', id: 't1' },
      { kind: 'tool_call', id: 'c1' },
      { kind: 'subagent', id: 'k1' },
      { kind: '_custom/thing' },
      { kind: 'other' }
    ]
  }, 'every item counts as running work, even one gurt cannot read')
  assert.deepEqual(states[1].event, { type: 'state', state: 'running' }, 'omitted: not reported')
  assert.deepEqual(h.events.at(-1), { sessionId: 's1', event: { type: 'subagent', childSessionId: 'k1', state: 'running' } })
})

test('protocol: stopBackground cancels the listed items that advertise cancel — session/cancel alone does not', async () => {
  const h = await v2()
  // Tool calls and terminals advertise `cancel` on their own updates; a
  // child on its `subagent_update`.
  h.update('s1', { sessionUpdate: 'tool_call_update', toolCallId: 'c1', title: 'watch', capabilities: { cancel: {} } })
  h.update('s1', { sessionUpdate: 'tool_call_update', toolCallId: 'c2', title: 'no control' })
  h.update('s1', { sessionUpdate: 'tool_call_update', toolCallId: 'c3', title: 'done', capabilities: { cancel: {} } })
  h.update('s1', { sessionUpdate: 'tool_call_update', toolCallId: 'c3', status: 'completed' })
  h.update('s1', { sessionUpdate: 'terminal_update', terminalId: 't1', capabilities: { cancel: {} } })
  h.update('s1', { sessionUpdate: 'terminal_update', terminalId: 't2', capabilities: { cancel: {} } })
  h.update('s1', { sessionUpdate: 'terminal_update', terminalId: 't2', capabilities: null })
  h.update('s1', { sessionUpdate: 'subagent_update', sessionId: 'k1', capabilities: { cancel: {} } })
  h.update('s1', { sessionUpdate: 'subagent_update', sessionId: 'k2' })
  h.update('s1', {
    sessionUpdate: 'state_update',
    state: 'idle',
    background: [
      { type: 'tool_call', toolCallId: 'c1' },
      { type: 'tool_call', toolCallId: 'c2' },
      { type: 'tool_call', toolCallId: 'c3' },
      { type: 'terminal', terminalId: 't1' },
      { type: 'terminal', terminalId: 't2' },
      { type: 'subagent', sessionId: 'k1' },
      { type: 'subagent', sessionId: 'k2' }
    ]
  })
  await tick()
  h.protocol.cancel('s1')
  assert.equal(h.reqs('tool_call/cancel').length + h.reqs('terminal/cancel').length, 0, 'cancel touches no background item')
  assert.deepEqual(h.reqs('session/cancel').map((f) => f.params), [{ sessionId: 's1' }])

  h.protocol.stopBackground('s1')
  assert.deepEqual(h.reqs('tool_call/cancel').map((f) => f.params), [{ sessionId: 's1', toolCallId: 'c1' }],
    'only the call that still advertises cancel (c2 never did, c3 is final)')
  assert.deepEqual(h.reqs('terminal/cancel').map((f) => f.params), [{ sessionId: 's1', terminalId: 't1' }],
    't2 cleared its capability')
  assert.deepEqual(h.reqs('session/cancel').map((f) => f.params), [{ sessionId: 's1' }, { sessionId: 'k1' }],
    'a child that permits it is cancelled on its own; one that does not is left')
  // A refusal (already over) is quiet; nothing is listed once the list empties.
  h.feed({ jsonrpc: '2.0', id: h.req('tool_call/cancel').id, error: { code: -32602, message: 'already final' } })
  h.update('s1', { sessionUpdate: 'state_update', state: 'idle', background: [] })
  await tick()
  const before = h.sent().length
  h.protocol.stopBackground('s1')
  assert.equal(h.sent().length, before, 'an empty list stops nothing')
})

test('protocol: targeted Stop checks the current capability and leaves the other tasks running', async () => {
  const h = await v2()
  const terminal = { kind: 'terminal', id: 'terminal-1' }
  h.update('s1', { sessionUpdate: 'terminal_update', terminalId: terminal.id, capabilities: { cancel: {} } })
  h.update('s1', { sessionUpdate: 'subagent_update', sessionId: 'child', capabilities: { cancel: {} } })
  h.update('s1', { sessionUpdate: 'state_update', state: 'idle', background: [
    { type: 'terminal', terminalId: terminal.id }, { type: 'subagent', sessionId: 'child' }
  ] })
  await tick()
  assert.equal(h.protocol.canStopBackground('s1', terminal), true)
  await assert.rejects(h.protocol.stopBackgroundTask('different-session', terminal), /cannot be stopped/)
  const stop = h.protocol.stopBackgroundTask('s1', terminal)
  assert.deepEqual(h.req('terminal/cancel').params, { sessionId: 's1', terminalId: terminal.id })
  assert.equal(h.reqs('session/cancel').length, 0)
  h.answer('terminal/cancel', {})
  await stop
  h.update('s1', { sessionUpdate: 'terminal_update', terminalId: terminal.id, capabilities: null })
  await tick()
  await assert.rejects(h.protocol.stopBackgroundTask('s1', terminal), /cannot be stopped/)
  assert.equal(h.reqs('terminal/cancel').length, 1)
  await h.protocol.stopBackgroundTask('s1', { kind: 'subagent', id: 'child' })
  assert.deepEqual(h.req('session/cancel').params, { sessionId: 'child' })
})

test('protocol: v1 has no background work — stopBackground is a no-op', async () => {
  const writes = []
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), { write: (l) => (writes.push(l), true) })
  })
  const protocol = m.createProtocol(new m.JsonRpcPeer(child, () => {}, 'p'), { onEvent() {}, onPermission: () => ({ outcome: 'cancelled' }) }, { version: 1 })
  protocol.stopBackground('s1')
  assert.equal(writes.length, 0)
})

test('protocol: fork is the advertised `session.fork`; session/fork carries the fork point', async () => {
  const none = await v2()
  assert.equal(none.protocol.capabilities.fork, false, 'not advertised: no fork')
  await assert.rejects(none.protocol.forkSession('s1', 'm1', { cwd: '/w', mcpServers: [] }), /cannot fork/)
  assert.equal(none.reqs('session/fork').length, 0)

  const notAMarker = await v2({ fork: true })
  assert.equal(notAMarker.protocol.capabilities.fork, false, 'a boolean is no v2 marker')

  const h = await v2({ fork: {} })
  assert.equal(h.protocol.capabilities.fork, true)
  const forked = h.protocol.forkSession('s1', 'msg-7', {
    cwd: '/w',
    mcpServers: [{ type: 'http', name: 'gurt', url: 'http://x', headers: [] }],
    meta: { claudeCode: { options: { model: 'm' } } }
  })
  await tick()
  const params = h.req('session/fork').params
  assert.equal(params.sessionId, 's1')
  assert.equal(params.cwd, '/w')
  assert.equal(params.mcpServers.length, 1)
  assert.deepEqual(params._meta, {
    claudeCode: { options: { model: 'm' } },
    jetbrains: { air: { fork: { version: 1, messageId: 'msg-7' } } }
  })
  h.answer('session/fork', {
    sessionId: 's2',
    configOptions: [{ configId: 'model', name: 'Model', type: 'select', currentValue: 'a', options: [{ value: 'a' }] }],
    availableCommands: [{ name: 'init', type: 'command' }]
  })
  const r = await forked
  assert.equal(r.sessionId, 's2')
  assert.deepEqual(r.commands, [{ name: 'init' }])
  assert.equal(r.configOptions[0].id, 'model', 'config options in the v1 shape, as for session/new')
})

// ---------------------------------------------------------------------------
// The manager and the kernel
// ---------------------------------------------------------------------------

test('background work keeps a v2 session from idling; its end releases it to the auto-stop policy', () => {
  const s = S_('bg')
  assert.equal(sess.isSessionIdle('bg'), true, 'idle to begin with')
  agent('bg', { type: 'state', state: 'idle', background: [{ kind: 'terminal', id: 't1' }, { kind: 'tool_call', id: 'c1' }] })
  assert.equal(sess.isSessionIdle('bg'), false, 'background work: not idle')
  assert.deepEqual(actives.filter((id) => id === 'bg'), ['bg'], 'a pending auto-stop is cancelled')
  assert.equal(sess.snapshot('bg').backgroundWork, 2, 'the snapshot shows it')
  assert.deepEqual(sess.snapshot('bg').backgroundTasks.map(({ kind, id, cancellable }) => [kind, id, cancellable]),
    [['terminal', 't1', false], ['tool_call', 'c1', false]])

  // A turn ending meanwhile must not put the container to sleep under it.
  const idleBefore = idles.length
  kernel.bus.emit('session.turn', { sessionId: 'bg', ref: s.ref, phase: 'ended', final: true })
  assert.equal(idles.length, idleBefore, 'no auto-stop scheduled at a turn end while background work runs')

  // A repeated snapshot changes nothing.
  agent('bg', { type: 'state', state: 'idle', background: [{ kind: 'terminal', id: 't1' }] })
  assert.equal(emitted.filter((e) => e.name === 'session.agentWork' && e.sessionId === 'bg').length, 1)

  agent('bg', { type: 'state', state: 'idle', background: [] })
  assert.equal(sess.isSessionIdle('bg'), true)
  assert.deepEqual(idles.slice(idleBefore), ['bg'], 'the end of the work schedules the auto-stop')
  assert.equal(sess.snapshot('bg').backgroundWork, undefined)
  assert.deepEqual(
    emitted.filter((e) => e.name === 'session.agentWork' && e.sessionId === 'bg').map((e) => e.working),
    [true, false]
  )
})

test('a foreground cycle of the agent\'s own counts too; an unreported background list holds nothing', () => {
  agent('bg', { type: 'state', state: 'running' })
  assert.equal(sess.isSessionIdle('bg'), false, 'the agent works on its own (no gurt turn)')
  const idleBefore = idles.length
  agent('bg', { type: 'state', state: 'idle' })
  assert.equal(sess.isSessionIdle('bg'), true, 'omitted background: nothing known to wait for')
  assert.deepEqual(idles.slice(idleBefore), ['bg'])
})

test('Stop reaches a cycle the agent started itself, requires_action with nothing to answer included', () => {
  const calls = []
  sess.connections.set('bg', {
    protocol: {
      capabilities: {},
      cancel: (id) => calls.push(['cancel', id]),
      stopBackground: (id) => calls.push(['stopBackground', id])
    }
  })
  try {
    assert.equal(sess.snapshot('bg').agentWorking, undefined, 'idle: nothing to stop')
    agent('bg', { type: 'state', state: 'requires_action', background: [] })
    const snap = sess.snapshot('bg')
    assert.equal(snap.busy, false, 'no gurt turn')
    assert.equal(snap.backgroundWork, undefined)
    assert.equal(snap.agentWorking, true, 'the UI offers Stop (Esc) for it')
    sess.cancel('bg')
    assert.deepEqual(calls, [['cancel', 'acp-bg'], ['stopBackground', 'acp-bg']], 'Stop cancels the foreground cycle')
    agent('bg', { type: 'state', state: 'idle', stopReason: 'cancelled', background: [] })
    assert.equal(sess.snapshot('bg').agentWorking, undefined)
    assert.equal(sess.isSessionIdle('bg'), true)
  } finally {
    sess.connections.delete('bg')
  }
})

test('the queue reaper leaves a holder with background work alone', () => {
  sess.patchContainer('bg', { status: 'running', id: 'container-bg', remoteWorkspaceFolder: '/app', repos: ['r-bg'] })
  const q = S_('q1')
  q.pending.push({ id: 'p1', text: 'waiting on r-bg', queuedAt: new Date().toISOString() })
  try {
    assert.deepEqual(sess.holdersBlockingQueue(), ['bg'], 'an idle holder is reaped (baseline)')
    agent('bg', { type: 'state', state: 'idle', background: [{ kind: 'subagent', id: 'k1' }] })
    assert.deepEqual(sess.holdersBlockingQueue(), [], 'not while its agent works in the background')
    agent('bg', { type: 'state', state: 'idle', background: [] })
    assert.deepEqual(sess.holdersBlockingQueue(), ['bg'])
  } finally {
    q.pending.length = 0
    sess.patchContainer('bg', undefined)
  }
})

test('requires_action joins the permission prompts in session.awaiting — one true, one false', async () => {
  const s = S_('wait')
  // A prompt the user has to answer; the agent reports itself blocked on it.
  const answer = sess.onPermission({ sessionId: 'acp-wait', title: 'Run it?', options: [{ optionId: 'ok', name: 'OK', kind: 'allow_once' }] })
  agent('wait', { type: 'state', state: 'requires_action' })
  assert.deepEqual(awaitings('wait'), [true], 'the prompt opens the wait')
  await new Promise((r) => setTimeout(r, m.REQUIRES_ACTION_GRACE_MS + 50))
  assert.deepEqual(awaitings('wait'), [true], 'requires_action past its grace: no second emit')
  const entry = s.entries.findLast((e) => e.kind === 'permission')
  sess.respondPermission('wait', entry.id, 'ok')
  assert.deepEqual(await answer, { outcome: 'selected', optionId: 'ok' })
  assert.deepEqual(awaitings('wait'), [true], 'answered, but the agent still says it waits on the user')
  assert.equal(sess.snapshot('wait').info.awaitingInput, true)
  agent('wait', { type: 'state', state: 'running' })
  assert.deepEqual(awaitings('wait'), [true, false], 'running again: the wait ends, once')
  assert.equal(sess.snapshot('wait').info.awaitingInput, undefined)
  agent('wait', { type: 'state', state: 'idle' })
})

test('requires_action alone waits only past its grace (a request gurt answers itself never flashes)', async () => {
  const before = awaitings('wait').length
  agent('wait', { type: 'state', state: 'requires_action' })
  agent('wait', { type: 'state', state: 'running' })
  await new Promise((r) => setTimeout(r, m.REQUIRES_ACTION_GRACE_MS + 50))
  assert.equal(awaitings('wait').length, before, 'a short requires_action is no wait')

  agent('wait', { type: 'state', state: 'requires_action' })
  agent('wait', { type: 'state', state: 'requires_action' }) // a repeated snapshot
  await new Promise((r) => setTimeout(r, m.REQUIRES_ACTION_GRACE_MS + 50))
  assert.deepEqual(awaitings('wait').slice(before), [true], 'blocked on the user with nothing gurt can show')
  // A prompt that opens and closes inside the wait changes nothing.
  const answer = sess.onPermission({ sessionId: 'acp-wait', title: 'More?', options: [{ optionId: 'no', name: 'No', kind: 'reject_once' }] })
  sess.respondPermission('wait', S_('wait').entries.findLast((e) => e.kind === 'permission').id, 'no')
  await answer
  assert.deepEqual(awaitings('wait').slice(before), [true])
  agent('wait', { type: 'state', state: 'idle' })
  assert.deepEqual(awaitings('wait').slice(before), [true, false])
})

test('Stop stops background work too, and keeps the prompt of a background tool call', async () => {
  const s = S_('stop')
  const calls = []
  sess.connections.set('stop', {
    protocol: {
      cancel: (id) => calls.push(['cancel', id]),
      stopBackground: (id) => calls.push(['stopBackground', id])
    }
  })
  try {
    agent('stop', { type: 'state', state: 'running', background: [{ kind: 'tool_call', id: 'bg-call' }] })
    const opt = [{ optionId: 'ok', name: 'OK', kind: 'allow_once' }]
    const fg = sess.onPermission({ sessionId: 'acp-stop', title: 'fg', subject: { type: 'tool_call', toolCallId: 'fg-call' }, options: opt })
    const bg = sess.onPermission({ sessionId: 'acp-stop', title: 'bg', subject: { type: 'tool_call', toolCallId: 'bg-call' }, options: opt })
    sess.cancel('stop')
    assert.deepEqual(calls, [['cancel', 'acp-stop'], ['stopBackground', 'acp-stop']])
    assert.deepEqual(await fg, { outcome: 'cancelled' }, 'the foreground prompt closes')
    assert.equal(s.pendingPermissions.size, 1, 'the background one stays for the agent to withdraw or the user to answer')
    assert.deepEqual(awaitings('stop'), [true], 'still waiting on the user')
    sess.respondPermission('stop', s.entries.findLast((e) => e.kind === 'permission').id, 'ok')
    assert.deepEqual(await bg, { outcome: 'selected', optionId: 'ok' })
    assert.deepEqual(awaitings('stop'), [true, false])
  } finally {
    sess.connections.delete('stop')
    agent('stop', { type: 'state', state: 'idle', background: [] })
  }
})

/** Entries to rewind over: user, agent (with its v2 message id), user. */
function conversation(id) {
  const s = S_(id)
  sess.push(s, { kind: 'user', text: 'first' })
  sess.push(s, { kind: 'agent', text: 'answer', acpMessageId: 'msg-1' })
  return sess.push(s, { kind: 'user', text: 'second' })
}

/** Stub everything a rewind reaches for beyond the protocol. */
function rewindStubs(id, protocol) {
  sess.patchContainer(id, { status: 'running', id: `container-${id}`, remoteWorkspaceFolder: '/app', repos: S_(id).info.repos })
  const saved = {
    attach: sess.attach,
    attachMcp: sess.attachMcp,
    resolveLaunch: sess.events.resolveLaunch,
    restoreCheckpoint: sess.events.restoreCheckpoint,
    applyStartConfig: sess.applyStartConfig,
    applyAutoAllow: sess.applyAutoAllow
  }
  sess.attach = async () => ({ protocol })
  sess.attachMcp = async () => []
  sess.events.resolveLaunch = async () => ({ remoteWorkspaceFolder: '/app', agent: { id: 'claude-code' } })
  sess.events.restoreCheckpoint = async () => ({ restored: false, notice: 'not restored (test)' })
  sess.applyStartConfig = async () => {}
  sess.applyAutoAllow = async () => {}
  return () => {
    sess.attach = saved.attach
    sess.attachMcp = saved.attachMcp
    sess.events.resolveLaunch = saved.resolveLaunch
    sess.events.restoreCheckpoint = saved.restoreCheckpoint
    sess.applyStartConfig = saved.applyStartConfig
    sess.applyAutoAllow = saved.applyAutoAllow
    sess.patchContainer(id, undefined)
  }
}

test('rewind: a v2 agent session without fork cannot be rewound — the API refuses, the snapshot says why', async () => {
  // Known from its last connection (persisted): refused before anything wakes.
  const target = conversation('rw1')
  assert.equal(sess.snapshot('rw1').rewindUnavailable, m.REWIND_NEEDS_FORK)
  let attached = false
  const restore = rewindStubs('rw1', {})
  sess.attach = async () => ((attached = true), {})
  try {
    await assert.rejects(sess.rewindSession('rw1', target.id), (e) => e instanceof Error && e.message === m.REWIND_NEEDS_FORK)
    assert.equal(attached, false)
    assert.equal(S_('rw1').entries.at(-1).id, target.id, 'nothing was truncated')
  } finally {
    restore()
  }
})

test('rewind: a live v2 connection without fork refuses too, and records it; no session/new, no preface', async () => {
  const s = S_('rw2')
  const target = conversation('rw2')
  assert.equal(sess.snapshot('rw2').rewindUnavailable, undefined, 'not known yet')
  const calls = []
  const restore = rewindStubs('rw2', {
    version: 2,
    capabilities: { fork: false },
    forkSession: async () => calls.push('fork'),
    newSession: async () => (calls.push('new'), { sessionId: 'fresh' })
  })
  try {
    await assert.rejects(sess.rewindSession('rw2', target.id), (e) => e instanceof Error && e.message === m.REWIND_NEEDS_FORK)
    assert.deepEqual(calls, [], 'no emulation: no new agent session')
    assert.equal(s.acpSessionId, 'acp-rw2', 'the agent session is untouched')
    assert.equal(s.preface, undefined)
    assert.equal(sess.snapshot('rw2').rewindUnavailable, m.REWIND_NEEDS_FORK, 'the UI now knows')
    const rec = sess.recordsFor(ws, task).find((r) => r.info.id === 'rw2')
    assert.equal(rec.acpForkless, true, 'persisted for the next run')
  } finally {
    restore()
    s.forkless = undefined
  }
})

test('rewind: a v2 connection with fork forks at the last kept agent message; a failed fork is an error', async () => {
  const s = S_('rw2')
  const target = conversation('rw2')
  const calls = []
  let fail = true
  const restore = rewindStubs('rw2', {
    version: 2,
    capabilities: { fork: true },
    forkSession: async (sessionId, messageId) => {
      calls.push(['fork', sessionId, messageId])
      if (fail) throw new Error('fork point not found')
      return { sessionId: 'forked' }
    },
    newSession: async () => (calls.push(['new']), { sessionId: 'fresh' })
  })
  try {
    await assert.rejects(sess.rewindSession('rw2', target.id), /could not fork.*fork point not found/)
    assert.deepEqual(calls, [['fork', 'acp-rw2', 'msg-1']], 'no fallback to a new session with a preface')
    assert.equal(s.acpSessionId, 'acp-rw2')
    fail = false
    const { text } = await sess.rewindSession('rw2', target.id)
    assert.equal(text, 'second')
    assert.equal(s.acpSessionId, 'forked')
    assert.equal(s.acpSessionVersion, 2)
    assert.equal(s.preface, undefined, 'native: no preface')
    assert.equal(calls.filter((c) => c[0] === 'new').length, 0)
    assert.equal(sess.snapshot('rw2').rewindUnavailable, undefined)
  } finally {
    restore()
  }
})

test('rewind: refused while the agent still works in the background', async () => {
  const target = conversation('rw2')
  agent('rw2', { type: 'state', state: 'idle', background: [{ kind: 'terminal', id: 't' }] })
  try {
    await assert.rejects(sess.rewindSession('rw2', target.id), /still working in the background/)
  } finally {
    agent('rw2', { type: 'state', state: 'idle', background: [] })
  }
})

test('rewind: v1 without fork is unchanged — a new session and the kept conversation as a preface', async () => {
  const s = S_('rw3')
  const target = conversation('rw3')
  const calls = []
  const restore = rewindStubs('rw3', {
    version: 1,
    capabilities: { fork: false },
    forkSession: async () => calls.push('fork'),
    newSession: async () => (calls.push('new'), { sessionId: 'fresh' })
  })
  try {
    await sess.rewindSession('rw3', target.id)
    assert.deepEqual(calls, ['new'])
    assert.equal(s.acpSessionId, 'fresh')
    assert.equal(s.acpSessionVersion, undefined)
    assert.match(s.preface, /first/)
    assert.equal(sess.snapshot('rw3').rewindUnavailable, undefined, 'v1 rewind is never disabled for fork')
  } finally {
    restore()
    s.preface = undefined
  }
})

test('drafts copied from a v2 session still work (duplicate, branch)', () => {
  S_('log').info.acpVersion = 2
  const copy = sess.duplicateSession('log')
  assert.equal(copy.state, 'draft')
  assert.equal(copy.acpVersion, 2, 'the pick comes along')
  assert.equal(sess.snapshot(copy.id).rewindUnavailable, undefined)
  const target = conversation('log')
  const branch = sess.branchSession('log', target.id)
  assert.equal(branch.state, 'draft')
  assert.match(S_(branch.id).info.startPrompt, /first[\s\S]*answer[\s\S]*second/)
})

test('logs: agent.turn carries the ACP version the run speaks', () => {
  const s = S_('log')
  kernel.bus.emit('agent.turn', { ts: new Date().toISOString(), agent: 'a1', kind: 'claude-code', sessionId: 'log', workspace: ws, task, ms: 5, outcome: 'ok' })
  // A resume that fell back to v1 under a v2 agent session speaks v1.
  s.acpSpoken = 1
  kernel.bus.emit('agent.turn', { ts: new Date().toISOString(), agent: 'a1', kind: 'claude-code', sessionId: 'log', workspace: ws, task, ms: 5, outcome: 'ok' })
  s.acpSpoken = undefined
  m.flushSync()
  const lines = fs
    .readFileSync(path.join(m.logDir(), 'gurt.log'), 'utf8')
    .split('\n')
    .filter((l) => l.includes('agent.turn') && l.includes('log'))
  assert.equal(lines.length, 2, lines.join('\n'))
  assert.match(lines[0], /acp[=:"]+2\b/)
  assert.match(lines[1], /acp[=:"]+1\b/)
  assert.equal(m.acpVersionOf({}), 1, 'a v1 session, or one never attached')
  assert.equal(m.acpVersionOf({ acpSessionVersion: 2 }), 2)
})

test('live MCP commits only on resume success, serializes prompt delivery and restores on failure', async () => {
  const s = S_('mcp')
  s.attached = true
  s.remoteCwd = '/same-cwd'
  const originalScope = sess.events.pushProxyScope
  const originalGurt = sess.events.resolveGurtServer
  const originalRun = sess.runPrompt
  const calls = []
  const scopes = []
  const gurt = { name: 'gurt', type: 'http', url: 'http://host.internal:42/private', headers: [] }
  sess.events.resolveGurtServer = async () => gurt
  sess.events.pushProxyScope = async (_id, config) => scopes.push(config)
  sess.runPrompt = async (_s, text) => calls.push(['prompt', text])
  let rejectNext = false
  let release
  let gate = new Promise((resolve) => { release = resolve })
  const protocol = {
    version: 2,
    capabilities: {},
    async resumeSession(sessionId, setup, live) {
      calls.push(['resume', sessionId, setup, live])
      await gate
      if (rejectNext) {
        rejectNext = false
        throw new Error('test refusal')
      }
      return { commands: [] }
    }
  }
  sess.connections.set('mcp', {
    protocol, agent: 'codex', mcpContext: {
      remoteWorkspaceFolder: '/same-cwd', proxy: { base: 'http://gurt-proxy:8100', token: 'proxy-handle' }
    }
  })
  const docs = [{ id: 'docs', mode: 'full' }]
  try {
    agent('mcp', { type: 'message', kind: 'agent', text: 'keep me', messageId: 'history', replace: false })
    const entries = s.entries
    const applying = sess.setLiveMcp('mcp', docs)
    await assert.rejects(sess.setLiveMcp('mcp', docs), /Applying the previous change/)
    await sess.prompt('mcp', 'wait until applied')
    assert.deepEqual(s.info.mcp, [])
    assert.equal(sess.snapshot('mcp').liveMcp.applying, true)
    assert.equal(sess.isSessionIdle('mcp'), false)
    assert.equal(calls.some(([type]) => type === 'prompt'), false)
    release()
    await applying
    await tick()
    assert.deepEqual(calls.map(([type]) => type), ['resume', 'prompt'])
    const [, id, setup, live] = calls[0]
    assert.equal(id, 'acp-mcp')
    assert.equal(setup.cwd, '/same-cwd')
    assert.equal(live, true)
    assert.deepEqual(setup.mcpServers.map((item) => item.name).sort(), ['docs', 'gurt'])
    assert.ok(setup.mcpServers.every((item) => item.url.startsWith('http://gurt-proxy:8100/mcp/')))
    assert.equal(s.entries, entries)
    assert.deepEqual(s.info.mcp, docs)
    await sess.setLiveMcp('mcp', docs)
    assert.equal(calls.length, 2, 'identical apply sends no requests')
    await assert.rejects(sess.setLiveMcp('mcp', [...docs, { id: 'missing', mode: 'full' }]), /Could not attach MCP servers: missing/)
    assert.equal(calls.length, 2, 'failed preparation never reaches the adapter')
    assert.deepEqual(s.info.mcp, docs)
    rejectNext = true
    gate = Promise.resolve()
    await assert.rejects(sess.setLiveMcp('mcp', []), /test refusal/)
    assert.deepEqual(s.info.mcp, docs)
    assert.equal(s.entries, entries)
    assert.ok(Object.hasOwn(scopes.at(-1).mcp, 'docs'))
    assert.deepEqual(calls.at(-1)[2].mcpServers.map((item) => item.name).sort(), ['docs', 'gurt'])
    await sess.setLiveMcp('mcp', [])
    assert.deepEqual(s.info.mcp, [])
    assert.deepEqual(calls.at(-1)[2].mcpServers.map((item) => item.name), ['gurt'])
    assert.equal(Object.hasOwn(scopes.at(-1).mcp, 'docs'), false)
    protocol.version = 1
    assert.equal(sess.snapshot('mcp').liveMcp.path, 'reconnect', 'v1 is not refused: it reconnects')
  } finally {
    release()
    sess.events.pushProxyScope = originalScope
    sess.events.resolveGurtServer = originalGurt
    sess.runPrompt = originalRun
    sess.connections.delete('mcp')
  }
})

test('live MCP on v1 (or a v2 adapter that cannot apply it in place) reconnects the agent: a fresh adapter, the container untouched', async () => {
  const s = S_('mcp1')
  s.attached = true
  s.attachedMcp = ['gurt']
  const originalScope = sess.events.pushProxyScope
  const originalGurt = sess.events.resolveGurtServer
  const originalAttach = sess.attach
  const originalDetach = sess.detach
  const gurt = { name: 'gurt', type: 'http', url: 'http://host.internal:42/private', headers: [] }
  sess.events.resolveGurtServer = async () => gurt
  sess.events.pushProxyScope = async () => {}
  const calls = []
  /** What the persisted record said while each attach ran. */
  const recorded = []
  let failAttach = 0
  /** A server the reattach's own plan leaves out. */
  let dropServer = ''
  const killed = { superseded: false }
  sess.detach = (id) => {
    calls.push(['detach', id])
    S_(id).attached = false
  }
  sess.attach = async (x) => {
    const list = x.pendingMcp ?? x.info.mcp
    calls.push(['attach', list.map(({ id }) => id)])
    recorded.push(x.info.mcp.map(({ id }) => id))
    if (failAttach) {
      failAttach--
      throw new Error('adapter refused')
    }
    x.attached = true
    x.attachedMcp = ['gurt', ...list.map(({ id }) => id).filter((id) => id !== dropServer)]
    return {}
  }
  const protocol = { version: 1, capabilities: {} }
  const conn = Object.assign(killed, {
    protocol, agent: 'claude-code', containerId: 'c1',
    mcpContext: { remoteWorkspaceFolder: '/workspaces', proxy: { base: 'http://gurt-proxy:8100', token: 't' } }
  })
  sess.connections.set('mcp1', conn)
  const docs = [{ id: 'docs', mode: 'full' }]
  try {
    assert.equal(sess.snapshot('mcp1').liveMcp.path, 'reconnect')
    assert.equal(sess.snapshot('mcp1').liveMcp.editable, true)
    await sess.setLiveMcp('mcp1', docs)
    assert.deepEqual(calls, [['detach', 'mcp1'], ['attach', ['docs']]])
    assert.deepEqual(recorded, [[]], 'the record keeps the old list until the resume succeeded')
    assert.equal(conn.superseded, true, "the killed adapter's late exit cannot reset its successor")
    assert.equal(sess.connections.get('mcp1'), undefined, 'the killed adapter left the slot at once')
    assert.deepEqual(s.info.mcp, docs)
    // Background work holds the reconnect path off: the adapter would take it along.
    sess.connections.set('mcp1', conn)
    s.background = [{ kind: 'terminal', id: 't' }]
    assert.match(sess.snapshot('mcp1').liveMcp.unavailable, /background work/)
    await assert.rejects(sess.setLiveMcp('mcp1', []), /background work/)
    s.background = undefined
    // A refused attach: the old list is put back and attached again.
    calls.length = 0
    failAttach = 1
    await assert.rejects(sess.setLiveMcp('mcp1', []), /adapter refused/)
    assert.deepEqual(calls.filter(([t]) => t === 'attach').map(([, ids]) => ids), [[], ['docs']])
    assert.deepEqual(s.info.mcp, docs)
    assert.equal(s.attached, true)
    assert.equal(s.mcpApplying, undefined)
    assert.equal(s.draining, false)
    // The reattach came up without a server the check had accepted: refused,
    // and back on the old list.
    calls.length = 0
    dropServer = 'wiki'
    // No live context: the up-front check is skipped, the reattach decides.
    sess.connections.set('mcp1', { ...conn, mcpContext: undefined })
    await assert.rejects(sess.setLiveMcp('mcp1', [...docs, { id: 'wiki', mode: 'full' }]), /Could not attach MCP servers: wiki/)
    assert.deepEqual(calls.filter(([t]) => t === 'attach').map(([, ids]) => ids), [['docs', 'wiki'], ['docs']])
    assert.deepEqual(s.info.mcp, docs)
    dropServer = ''
    // Resumed fine, but the record could not be written: not applied either.
    const persistence = sess.persistNow
    sess.persistNow = async () => { throw new Error('disk full') }
    sess.connections.set('mcp1', { ...conn, mcpContext: undefined })
    calls.length = 0
    try {
      await assert.rejects(sess.setLiveMcp('mcp1', []), /disk full/)
    } finally {
      sess.persistNow = persistence
    }
    assert.deepEqual(calls.filter(([t]) => t === 'attach').map(([, ids]) => ids), [[], ['docs']])
    assert.deepEqual(s.info.mcp, docs, 'the old list, in the record and on the adapter')
  } finally {
    sess.events.pushProxyScope = originalScope
    sess.events.resolveGurtServer = originalGurt
    sess.attach = originalAttach
    sess.detach = originalDetach
    sess.connections.delete('mcp1')
  }
})

test('live MCP on a sleeping session changes only the record; the wake attaches it', async () => {
  const s = S_('mcpz')
  s.attached = false
  const originalAttach = sess.attach
  let attached = 0
  sess.attach = async () => { attached++; return {} }
  const docs = [{ id: 'docs', mode: 'read-only' }]
  try {
    const live = sess.snapshot('mcpz').liveMcp
    assert.equal(live.path, 'asleep')
    assert.equal(live.editable, true, 'canEditMcp would say no: it needs an attached adapter')
    const persistence = sess.persistNow
    let during
    sess.persistNow = async (x) => {
      during ??= { draining: x.draining, applying: x.mcpApplying }
      return persistence.call(sess, x)
    }
    try {
      await sess.setLiveMcp('mcpz', docs)
    } finally {
      sess.persistNow = persistence
    }
    assert.deepEqual(during, { draining: true, applying: true }, 'no wake while the record is written')
    assert.equal(s.draining, false)
    assert.equal(s.mcpApplying, undefined)
    assert.deepEqual(s.info.mcp, docs)
    assert.equal(attached, 0, 'nothing is woken')
    const onDisk = JSON.parse(fs.readFileSync(path.join(GURT_ROOT, ws, task, 'sessions.json'), 'utf8'))
    assert.deepEqual(onDisk.find((x) => x.info.id === 'mcpz').info.mcp, docs, 'persisted before it returns')
    // Something on its way to attaching: no edit.
    s.loading = true
    assert.equal(sess.snapshot('mcpz').liveMcp.editable, false)
    await assert.rejects(sess.setLiveMcp('mcpz', []), /between turns/)
  } finally {
    s.loading = false
    sess.attach = originalAttach
  }
})
