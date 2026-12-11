// ACP v2 behind the protocol layer (src/main/acpProtocol/{negotiate,v2}.ts),
// against a fake v2 adapter: a real `JsonRpcPeer` over a fake child process,
// whose stdin we read and whose stdout we write, as the v1 suite does.
//
//   - negotiation: v2 asked and selected; the fallback to v1 for both kinds
//     of refusal (-32022, a version-1 answer), on the same connection, with
//     no v2 handler left behind; a respawn when the repeat is refused;
//   - the turn: `session/prompt` answers on insertion, the `idle`
//     `state_update` ends the turn (normal, cancel, error), a refused prompt
//     ends it with the error, and the `idempotencyKey` is the submission's;
//   - upserts: messages and tool calls keyed by id, content chunks;
//   - resume without replay, and a session that fell back resuming as v1;
//   - subagents: a placeholder, never the parent's turn, never dropped;
//   - no client fs/terminal in v2;
//   - and the manager's side (`onAgentEvent`) of the new events.
//
//   node --test scripts/acp-protocol-v2.test.mjs
import { test, after } from 'node:test'
import { bundle } from './lib/bundle.mjs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const S = (rel) => JSON.stringify(path.join(ROOT, rel))
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-acp-v2-'))
process.env.GURT_ROOT = path.join(sandbox, 'gurt')
const outfile = path.join(sandbox, 'entry.mjs')
await bundle({
  stdin: {
    contents:
      `export { createProtocol, RespawnAsV1, CANCEL_GRACE_MS } from ${S('src/main/acpProtocol/index.ts')}\n` +
      `export { manifest as codexManifest } from ${S('src/plugins/agents/codex/manifest.ts')}\n` +
      `export { JsonRpcPeer } from ${S('src/main/jsonrpc.ts')}\n` +
      `export { onAgentEvent, toolDetail } from ${S('src/main/sessions/agentEvents.ts')}\n` +
      `export { acpVersionToAsk } from ${S('src/main/sessions/connection.ts')}\n` +
      `export { applyLog } from ${S('src/shared/types.ts')}\n` +
      `export { flushSync } from ${S('src/main/log.ts')}`,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  external: ['electron'],
  outfile
})
const m = await import(pathToFileURL(outfile).href)
after(() => {
  m.flushSync()
  fs.rmSync(sandbox, { recursive: true, force: true })
})

const tick = () => new Promise((r) => setImmediate(r))

/** A protocol asked for `version` over a peer over a fake adapter process. */
function harness(opts = {}) {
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
  const permissions = []
  let clientsBuilt = 0
  const sink = {
    onEvent: (sessionId, event) => events.push({ sessionId, event }),
    onPermission: (req) => {
      permissions.push(req)
      return opts.answer ?? { outcome: 'cancelled' }
    }
  }
  const makeClient = () => {
    clientsBuilt++
    return { handlers: { 'fs/read_text_file': async (p) => ({ content: `read:${p.path}` }) } }
  }
  const protocol = m.createProtocol(peer, sink, { version: opts.version ?? 2, makeClient, liveMcpUnavailable: opts.liveMcpUnavailable })
  const sent = () => writes.map((l) => JSON.parse(l))
  const feed = (...msgs) =>
    child.stdout.emit('data', Buffer.from(msgs.map((msg) => JSON.stringify(msg) + '\n').join(''), 'utf8'))
  const reqs = (method) => sent().filter((f) => f.method === method)
  const req = (method) => reqs(method).at(-1)
  const answer = (method, result) => feed({ jsonrpc: '2.0', id: req(method).id, result })
  const refuse = (method, error) => feed({ jsonrpc: '2.0', id: req(method).id, error })
  const update = (sessionId, update) => feed({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
  const state = (sessionId, state, extra = {}) => update(sessionId, { sessionUpdate: 'state_update', state, ...extra })
  return {
    protocol, peer, child, sent, feed, req, reqs, answer, refuse, update, state, events, permissions,
    clientsBuilt: () => clientsBuilt
  }
}

const V2_INIT = {
  protocolVersion: 2,
  info: { name: 'fake-agent', version: '0' },
  capabilities: { session: { prompt: { image: {}, embeddedContext: {} }, mcp: { http: {} } } }
}

/** A v2 connection, initialized. */
async function v2(opts) {
  const h = harness(opts)
  const init = h.protocol.initialize()
  await tick()
  h.answer('initialize', V2_INIT)
  await init
  return h
}

/** Settles-or-not, without waiting forever. */
async function settled(p) {
  /** @type {{ pending?: boolean, value?: any, error?: any }} */
  let out = { pending: true }
  p.then((v) => (out = { value: v }), (e) => (out = { error: e }))
  await tick()
  await tick()
  return out
}

// ---------------------------------------------------------------------------
// Negotiation
// ---------------------------------------------------------------------------

test('negotiation: v2 asked with capabilities and info, selected; no client fs/terminal', async () => {
  const h = harness()
  const init = h.protocol.initialize()
  await tick()
  const params = h.req('initialize').params
  assert.equal(params.protocolVersion, 2)
  assert.deepEqual(params.capabilities, {}, 'no fs, no terminal, no other client capability')
  assert.equal(params.info.name, 'gurt')
  assert.equal(typeof params.info.version, 'string')
  assert.equal('clientCapabilities' in params, false)
  h.answer('initialize', V2_INIT)
  await init
  assert.equal(h.protocol.version, 2)
  assert.equal(h.protocol.fallback, undefined)
  const c = h.protocol.capabilities
  assert.deepEqual(c.prompt, { image: true, audio: false, embeddedContext: true }, 'object markers, not booleans')
  assert.equal(c.modes, false)
  assert.equal(c.fork, false)
  assert.equal(c.clientFs, false)
  assert.equal(c.clientTerminal, false)
  assert.equal(h.clientsBuilt(), 0, 'no masking client is built for v2')
  assert.equal(h.reqs('initialize').length, 1)
  // An agent calling a v1 client method gets "method not found".
  h.feed({ jsonrpc: '2.0', id: 'fs1', method: 'fs/read_text_file', params: { path: '/a' } })
  await tick()
  assert.equal(h.sent().find((f) => f.id === 'fs1').error.code, -32601)
})

test('negotiation: -32022 falls back to v1 on the same, still uninitialized connection', async () => {
  const h = harness()
  const init = h.protocol.initialize()
  await tick()
  h.refuse('initialize', { code: -32022, message: 'Unsupported protocol version', data: { requested: 2, supported: [1] } })
  await tick()
  const inits = h.reqs('initialize')
  assert.equal(inits.length, 2, 'initialize again, for v1')
  assert.equal(inits[1].params.protocolVersion, 1)
  assert.deepEqual(inits[1].params.clientCapabilities.fs, { readTextFile: true, writeTextFile: true })
  h.answer('initialize', { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } })
  await init
  assert.equal(h.protocol.version, 1)
  assert.match(h.protocol.fallback, /does not support ACP v2/)
  assert.equal(h.protocol.capabilities.modes, true)
  assert.equal(h.protocol.capabilities.clientFs, true)
  assert.equal(h.clientsBuilt(), 1, 'v1 masks files again: the client is built after the fallback')
  // v1's handlers serve: the client method, and v1's own update variants.
  h.feed({ jsonrpc: '2.0', id: 'fs1', method: 'fs/read_text_file', params: { path: '/a' } })
  h.update('s1', { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read' })
  await tick()
  assert.deepEqual(h.sent().find((f) => f.id === 'fs1').result, { content: 'read:/a' })
  assert.equal(h.events.at(-1).event.type, 'tool_call', 'decoded as v1, not as v2')
})

test('negotiation: a version-1 answer repeats initialize with v1 params; no v2 handler is left', async () => {
  const h = harness()
  const init = h.protocol.initialize()
  await tick()
  h.answer('initialize', { protocolVersion: 1, agentCapabilities: {} })
  await tick()
  const inits = h.reqs('initialize')
  assert.equal(inits.length, 2)
  assert.equal(inits[1].params.protocolVersion, 1)
  h.answer('initialize', { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } })
  await init
  assert.equal(h.protocol.version, 1)
  assert.match(h.protocol.fallback, /answered with ACP v1/)
  assert.equal(h.protocol.capabilities.fork, true)
  // A v2-only variant is just an unknown one to v1.
  h.update('s1', { sessionUpdate: 'tool_call_update', toolCallId: 't1', title: 'x' })
  h.update('s1', { sessionUpdate: 'subagent_update', sessionId: 'child' })
  await tick()
  assert.deepEqual(h.events.map((e) => e.event.type), ['tool_call_update', 'other'])
  // And the turn is v1's: the prompt response ends it.
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }], { idempotencyKey: 'k' })
  await tick()
  assert.equal('idempotencyKey' in h.req('session/prompt').params, false, 'v1 has no key')
  h.answer('session/prompt', { stopReason: 'end_turn' })
  assert.deepEqual(await ended, { stopReason: 'end_turn' })
})

test('negotiation: an adapter that answers v1 but refuses the repeat asks for a new connection', async () => {
  const h = harness()
  const init = h.protocol.initialize()
  await tick()
  h.answer('initialize', { protocolVersion: 1 })
  await tick()
  h.refuse('initialize', { code: -32600, message: 'already initialized' })
  const err = await init.then(() => undefined, (e) => e)
  assert.ok(err instanceof m.RespawnAsV1)
  assert.match(err.reason, /answered with ACP v1/)
})

test('negotiation: -32022 that rules v1 out too, or any other failure, fails the start', async () => {
  const h = harness()
  const init = h.protocol.initialize()
  await tick()
  h.refuse('initialize', { code: -32022, message: 'Unsupported protocol version', data: { requested: 2, supported: [3] } })
  await assert.rejects(init, /ACP 3 only/)
  assert.equal(h.reqs('initialize').length, 1)

  const h2 = harness()
  const init2 = h2.protocol.initialize()
  await tick()
  h2.refuse('initialize', { code: -32602, message: 'bad params' })
  await assert.rejects(init2, /bad params/)
})

test('negotiation: an update read in the same chunk as the answer is not lost', async () => {
  const h = harness()
  const init = h.protocol.initialize()
  await tick()
  // One stdout chunk: the answer, then an update and a permission request.
  h.feed(
    { jsonrpc: '2.0', id: h.req('initialize').id, result: V2_INIT },
    { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'early' } } } },
    { jsonrpc: '2.0', id: 'perm', method: 'session/request_permission', params: { sessionId: 's1', title: 'Allow?', options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }] } }
  )
  await init
  await tick()
  assert.deepEqual(h.events.map((e) => e.event), [
    { type: 'message', kind: 'agent', messageId: 'm1', text: 'early', replace: false }
  ])
  assert.equal(h.permissions.length, 1)
  assert.deepEqual(h.sent().find((f) => f.id === 'perm').result, { outcome: { outcome: 'cancelled' } })
})

test('asked for v1, a connection is v1 exactly as before', async () => {
  const h = harness({ version: 1 })
  assert.equal(h.protocol.version, 1)
  assert.equal(h.clientsBuilt(), 1)
  const init = h.protocol.initialize()
  await tick()
  assert.equal(h.req('initialize').params.protocolVersion, 1)
  h.answer('initialize', { protocolVersion: 1 })
  await init
  assert.equal(h.protocol.fallback, undefined)
})

// ---------------------------------------------------------------------------
// The turn
// ---------------------------------------------------------------------------

test('turn: the prompt answers on insertion; the idle state_update ends the turn with its stop reason', async () => {
  const h = await v2()
  const blocks = [{ type: 'text', text: 'hi' }]
  const ended = h.protocol.prompt('s1', blocks, { idempotencyKey: 'key-1' })
  await tick()
  assert.deepEqual(h.req('session/prompt').params, { sessionId: 's1', prompt: blocks, idempotencyKey: 'key-1' })
  h.answer('session/prompt', { messageId: 'u1' })
  h.update('s1', { sessionUpdate: 'user_message', messageId: 'u1', content: blocks })
  h.state('s1', 'running')
  assert.ok((await settled(ended)).pending, 'inserted is not ended')
  h.state('s1', 'running') // a repeated snapshot
  h.state('s1', 'requires_action')
  h.state('s1', 'running')
  assert.ok((await settled(ended)).pending)
  h.state('s1', 'idle', { stopReason: 'end_turn' })
  assert.deepEqual(await ended, { stopReason: 'end_turn' })
})

test('turn: the idle may come before the prompt answer, and ends the turn once it is answered', async () => {
  const h = await v2()
  // A repeated idle snapshot (background list changed) ends nothing.
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }])
  await tick()
  h.state('s1', 'idle', { stopReason: 'end_turn', background: [] })
  assert.ok((await settled(ended)).pending, 'idle → idle is no end of work')
  h.state('s1', 'running')
  h.state('s1', 'idle', { stopReason: 'max_tokens' })
  assert.ok((await settled(ended)).pending, 'inserted or not is still open')
  h.answer('session/prompt', { messageId: 'u1' })
  assert.deepEqual(await ended, { stopReason: 'max_tokens' }, 'no ordering against the answer')
})

test('turn: a prompt error read with an idle wins over it — the message was not inserted', async () => {
  const h = await v2()
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }])
  await tick()
  // A foreground hook ran before insertion and failed: running, then the
  // idle and the prompt's error in the same stdout read.
  h.state('s1', 'running')
  h.feed(
    { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' } } },
    { jsonrpc: '2.0', id: h.req('session/prompt').id, error: { code: -32603, message: 'hook refused the prompt' } }
  )
  const end = await ended
  assert.equal(end.stopReason, undefined)
  assert.match(end.error.message, /hook refused the prompt/)
})

test('turn: the answer read after the next cycle\'s running still ends the prompt with its own idle', async () => {
  const h = await v2()
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }])
  await tick()
  h.state('s1', 'running')
  h.state('s1', 'idle', { stopReason: 'end_turn' })
  // One stdout read: the prompt's answer, then a background-triggered cycle.
  h.feed(
    { jsonrpc: '2.0', id: h.req('session/prompt').id, result: { messageId: 'u1' } },
    { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'state_update', state: 'running' } } }
  )
  assert.deepEqual(await ended, { stopReason: 'end_turn' }, 'its own end, not the follow-up\'s')
})

test('turn: a whole later cycle read before the answer\'s continuation does not replace the prompt\'s own end', async () => {
  const h = await v2()
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }])
  await tick()
  h.state('s1', 'running')
  h.state('s1', 'idle', { stopReason: 'end_turn' })
  const st = (state, extra = {}) => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'state_update', state, ...extra } } })
  // One stdout read: the answer, then a short background-triggered cycle that fails.
  h.feed(
    { jsonrpc: '2.0', id: h.req('session/prompt').id, result: { messageId: 'u1' } },
    st('running'),
    st('idle', { stopReason: 'error', error: { code: -32603, message: 'follow-up failed' } })
  )
  assert.deepEqual(await ended, { stopReason: 'end_turn' })
})

test('turn: gurt never prompts a busy session — a prompt waits for the agent\'s own work to end', async () => {
  const h = await v2()
  h.state('s1', 'running') // the agent's own work (a background task finished)
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }], { idempotencyKey: 'k' })
  await tick()
  assert.equal(h.reqs('session/prompt').length, 0, 'held while the agent works')
  h.state('s1', 'requires_action')
  await tick()
  assert.equal(h.reqs('session/prompt').length, 0)
  h.state('s1', 'idle', { stopReason: 'end_turn' })
  await tick()
  assert.equal(h.reqs('session/prompt').length, 1, 'sent once that work is over')
  assert.ok((await settled(ended)).pending, 'that idle was not this prompt\'s')
  h.answer('session/prompt', { messageId: 'u1' })
  h.state('s1', 'running')
  h.state('s1', 'idle', { stopReason: 'end_turn' })
  assert.deepEqual(await ended, { stopReason: 'end_turn' })
})

test('turn: a held prompt cancelled before it went out ends at once and is never sent', async () => {
  const h = await v2()
  h.state('s1', 'running')
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }])
  await tick()
  h.protocol.cancel('s1')
  assert.deepEqual(await ended, { stopReason: 'cancelled', inserted: false }, 'never taken in')
  h.state('s1', 'idle', { stopReason: 'cancelled' })
  await tick()
  assert.equal(h.reqs('session/prompt').length, 0)
})

test('turn: cancel sends session/cancel; the cancelled idle ends the turn', async () => {
  const h = await v2()
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }])
  await tick()
  h.answer('session/prompt', { messageId: 'u1' })
  h.state('s1', 'running')
  await tick()
  h.protocol.cancel('s1')
  assert.deepEqual(h.req('session/cancel').params, { sessionId: 's1' })
  h.state('s1', 'idle', { stopReason: 'cancelled' })
  assert.deepEqual(await ended, { stopReason: 'cancelled' })
})

test('turn: a prompt a cancel dropped before insertion (-32800) is a cancelled turn', async () => {
  const h = await v2()
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }])
  await tick()
  h.state('s1', 'running')
  h.protocol.cancel('s1')
  h.refuse('session/prompt', { code: -32800, message: 'Request cancelled' })
  assert.deepEqual(await ended, { stopReason: 'cancelled', inserted: false })
})

test('turn: a cancelled turn on a session that is idle ends after the grace', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = await v2()
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }])
  await tick()
  h.answer('session/prompt', { messageId: 'u1' })
  await tick()
  // Inserted, but the agent never reported work: nothing will end the turn.
  h.protocol.cancel('s1')
  assert.ok((await settled(ended)).pending)
  t.mock.timers.tick(m.CANCEL_GRACE_MS)
  assert.deepEqual(await ended, { stopReason: 'cancelled' })
  // Not answered yet when the grace ran out: it ends at its answer.
  const again = h.protocol.prompt('s1', [{ type: 'text', text: 'again' }])
  await tick()
  h.protocol.cancel('s1')
  t.mock.timers.tick(m.CANCEL_GRACE_MS)
  assert.ok((await settled(again)).pending, 'maybe not inserted: the answer decides')
  h.answer('session/prompt', { messageId: 'u2' })
  assert.deepEqual(await again, { stopReason: 'cancelled' })
})

test('turn: a cancelled turn still running after the grace waits for its idle', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = await v2()
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }])
  await tick()
  h.answer('session/prompt', { messageId: 'u1' })
  h.state('s1', 'running')
  await tick()
  h.protocol.cancel('s1')
  t.mock.timers.tick(m.CANCEL_GRACE_MS)
  assert.ok((await settled(ended)).pending, 'still stopping')
  h.state('s1', 'idle', { stopReason: 'cancelled' })
  assert.deepEqual(await ended, { stopReason: 'cancelled' })
})

test('turn: an error idle ends the turn with the failure the agent reported', async () => {
  const h = await v2()
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }])
  await tick()
  h.answer('session/prompt', { messageId: 'u1' })
  h.state('s1', 'running')
  h.state('s1', 'idle', {
    stopReason: 'error',
    error: { code: -32603, message: "You've hit your session limit · resets 3pm", data: { errorKind: 'rate_limit' } }
  })
  const end = await ended
  assert.equal(end.stopReason, 'error')
  assert.ok(end.error instanceof Error)
  assert.match(end.error.message, /hit your session limit/)
  assert.equal(end.error.code, -32603)
  // Without details.
  const again = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }])
  await tick()
  h.answer('session/prompt', { messageId: 'u2' })
  h.state('s1', 'running')
  h.state('s1', 'idle', { stopReason: 'error' })
  assert.match((await again).error.message, /reported a failure/)
})

test('turn: a refused prompt (not inserted) ends the turn with the refusal', async () => {
  const h = await v2()
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }])
  await tick()
  h.refuse('session/prompt', { code: -32602, message: 'Content blocks of type audio are not supported' })
  const end = await ended
  assert.match(end.error.message, /audio are not supported/)
  // The idle of a foreground hook that failed it ends nothing more.
  h.state('s1', 'running')
  h.state('s1', 'idle', { stopReason: 'error' })
  await tick()
})

test('turn: the adapter dying mid-turn ends it with an error; a late idle changes nothing', async () => {
  const h = await v2()
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }])
  await tick()
  h.answer('session/prompt', { messageId: 'u1' })
  h.state('s1', 'running')
  await tick()
  h.protocol.close(new Error('agent process exited'))
  h.child.emit('close')
  const end = await ended
  assert.equal(end.error.message, 'agent process exited')
})

test('turn: a child session going idle never ends its parent\'s turn', async () => {
  const h = await v2()
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }])
  await tick()
  h.answer('session/prompt', { messageId: 'u1' })
  h.state('s1', 'running')
  h.update('s1', { sessionUpdate: 'subagent_update', sessionId: 'c1', title: 'Explore' })
  h.state('c1', 'running')
  h.state('c1', 'idle', { stopReason: 'end_turn' })
  assert.ok((await settled(ended)).pending)
  h.state('s1', 'idle', { stopReason: 'end_turn' })
  assert.deepEqual(await ended, { stopReason: 'end_turn' })
})

test('idempotencyKey: the submission\'s key on every attempt; a key of its own without one', async () => {
  const h = await v2()
  const submission = { idempotencyKey: 'sub-1' }
  const first = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }], submission)
  await tick()
  // The attempt failed before insertion; the same submission is sent again.
  h.refuse('session/prompt', { code: -32603, message: 'try again' })
  await first
  const retry = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }], submission)
  await tick()
  const keys = h.reqs('session/prompt').map((r) => r.params.idempotencyKey)
  assert.deepEqual(keys, ['sub-1', 'sub-1'], 'stable across the retry')
  h.answer('session/prompt', { messageId: 'u1' })
  h.state('s1', 'running')
  h.state('s1', 'idle', { stopReason: 'end_turn' })
  await retry
  // No submission given: a fresh, valid key per attempt.
  const a = h.protocol.prompt('s1', [{ type: 'text', text: 'a' }])
  await tick()
  const b = h.protocol.prompt('s1', [{ type: 'text', text: 'b' }])
  await tick()
  const [ka, kb] = h.reqs('session/prompt').slice(-2).map((r) => r.params.idempotencyKey)
  assert.ok(ka && kb && ka !== kb && ka.length <= 255)
  h.protocol.close(new Error('done'))
  await a
  await b
})

// ---------------------------------------------------------------------------
// Session setup
// ---------------------------------------------------------------------------

test('session/new: commands and config options from the answer (config ids mapped to v1 shape)', async () => {
  const h = await v2()
  const opened = h.protocol.newSession({
    cwd: '/w',
    mcpServers: [{ type: 'http', name: 'gurt', url: 'http://p/mcp', headers: [] }],
    meta: { claudeCode: { options: { model: 'opus' } } }
  })
  await tick()
  assert.deepEqual(h.req('session/new').params, {
    cwd: '/w',
    mcpServers: [{ type: 'http', name: 'gurt', url: 'http://p/mcp', headers: [] }],
    _meta: { claudeCode: { options: { model: 'opus' } } }
  })
  h.answer('session/new', {
    sessionId: 's1',
    configOptions: [
      { configId: 'model', name: 'Model', type: 'select', currentValue: 'opus', options: [{ groupId: 'g', name: 'G', options: [{ value: 'opus', name: 'Opus' }] }] }
    ],
    availableCommands: [{ type: 'command', name: 'review', description: 'Review' }, { type: 'skill', name: 'pdf', description: '' }, { bad: 1 }]
  })
  const r = await opened
  assert.equal(r.sessionId, 's1')
  assert.equal(r.modes, undefined)
  assert.equal(r.configOptions[0].id, 'model')
  assert.equal(r.configOptions[0].options[0].group, 'g')
  assert.deepEqual(r.commands, [{ name: 'review', description: 'Review' }, { name: 'pdf' }])
})

test('session/resume: no replay asked; commands and config options from the answer', async () => {
  const h = await v2()
  const resumed = h.protocol.resumeSession('s1', { cwd: '/w', mcpServers: [] })
  await tick()
  assert.deepEqual(h.req('session/resume').params, { sessionId: 's1', cwd: '/w', mcpServers: [] })
  assert.equal(h.reqs('session/load').length, 0)
  // The current-state snapshot precedes the answer.
  h.state('s1', 'idle', { stopReason: 'end_turn' })
  h.answer('session/resume', { configOptions: [], availableCommands: [{ type: 'command', name: 'x', description: 'X' }] })
  const r = await resumed
  assert.deepEqual(r.commands, [{ name: 'x', description: 'X' }])
  assert.deepEqual(r.configOptions, [])
  // Omitted commands are none (v2's lists are always arrays): stale ones go.
  const again = h.protocol.resumeSession('s1', { cwd: '/w', mcpServers: [] })
  await tick()
  h.answer('session/resume', {})
  assert.deepEqual((await again).commands, [])
  // And the next prompt's turn ends on its idle.
  const ended = h.protocol.prompt('s1', [{ type: 'text', text: 'hi' }])
  await tick()
  h.answer('session/prompt', { messageId: 'u1' })
  h.state('s1', 'running')
  h.state('s1', 'idle', { stopReason: 'end_turn' })
  assert.deepEqual(await ended, { stopReason: 'end_turn' })
})

test('live resume keeps additional roots and child routing on the existing connection', async () => {
  const h = await v2()
  const opened = h.protocol.newSession({ cwd: '/w', additionalDirectories: ['/extra'], mcpServers: [] })
  await tick()
  h.answer('session/new', { sessionId: 's1' })
  await opened
  h.update('s1', { sessionUpdate: 'subagent_update', sessionId: 'c1', title: 'Child' })
  const server = { type: 'http', name: 'example', url: 'http://gurt-proxy/mcp/token/example', headers: [] }
  const resumed = h.protocol.resumeSession('s1', { cwd: '/w', mcpServers: [server] }, true)
  await tick()
  assert.deepEqual(h.req('session/resume').params, {
    sessionId: 's1', cwd: '/w', additionalDirectories: ['/extra'], mcpServers: [server]
  })
  h.answer('session/resume', {})
  await resumed
  h.update('c1', { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'still here' } })
  await tick()
  assert.equal(h.events.at(-1).sessionId, 's1')
  assert.equal(h.events.at(-1).event.event.text, 'still here')
  assert.equal(h.reqs('session/new').length, 1)
})

test('Codex ACP 2.7.0 refuses live MCP edits while cold resume remains available', async () => {
  const h = await v2({ liveMcpUnavailable: m.codexManifest.acpV2LiveMcpUnavailable })
  const setup = { cwd: '/w', mcpServers: [] }
  assert.match(h.protocol.capabilities.liveMcpUnavailable, /Codex ACP 2.7.0/)
  await assert.rejects(h.protocol.resumeSession('s1', setup, true), /cannot change MCP/)
  assert.equal(h.reqs('session/resume').length, 0)
  const cold = h.protocol.resumeSession('s1', setup)
  await tick()
  h.answer('session/resume', {})
  await cold
})

test('resume: the version the agent session was created under is the one asked for', async () => {
  const agent = { acpV2: true }
  const draft = (acpVersion) => ({ info: { state: 'starting', ...(acpVersion ? { acpVersion } : {}) } })
  assert.equal(m.acpVersionToAsk(draft(2), agent), 2, 'a v2 pick starts as v2')
  assert.equal(m.acpVersionToAsk(draft(2), {}), 1, 'a kind without acpV2 starts as v1')
  assert.equal(m.acpVersionToAsk(draft(undefined), agent), 1)
  // A session that fell back at its start: picked 2, created under 1.
  const fellBack = { info: { state: 'started', acpVersion: 2 }, acpSessionId: 's1' }
  assert.equal(m.acpVersionToAsk(fellBack, agent), 1)
  assert.equal(m.acpVersionToAsk({ ...fellBack, acpSessionVersion: 2 }, agent), 2)

  // So its resume is v1's `session/load`, not `session/resume`.
  const h = harness({ version: m.acpVersionToAsk(fellBack, agent) })
  const init = h.protocol.initialize()
  await tick()
  h.answer('initialize', { protocolVersion: 1 })
  await init
  const resumed = h.protocol.resumeSession('s1', { cwd: '/w', mcpServers: [] })
  await tick()
  assert.equal(h.reqs('session/resume').length, 0)
  h.answer('session/load', {})
  await resumed
})

test('options: set_config_option tags the value (id / boolean); no modes', async () => {
  const h = await v2()
  const set = h.protocol.setConfigOption('s1', 'model', 'sonnet')
  await tick()
  assert.deepEqual(h.req('session/set_config_option').params, { sessionId: 's1', configId: 'model', type: 'id', value: 'sonnet' })
  h.answer('session/set_config_option', { configOptions: [{ configId: 'model', name: 'Model', type: 'select', currentValue: 'sonnet', options: [] }] })
  assert.equal((await set).configOptions[0].id, 'model')
  const fast = h.protocol.setConfigOption('s1', 'fast', true)
  await tick()
  assert.equal(h.req('session/set_config_option').params.type, 'boolean')
  h.answer('session/set_config_option', { configOptions: [] })
  await fast
  await assert.rejects(h.protocol.setMode('s1', 'auto'), /no modes/)
  assert.equal(h.reqs('session/set_mode').length, 0)
})

// ---------------------------------------------------------------------------
// session/update
// ---------------------------------------------------------------------------

test('updates: messages and thoughts as upserts and chunks keyed by messageId', async () => {
  const h = await v2()
  h.update('s1', { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Hel' } })
  h.update('s1', { sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: 'hmm' } })
  h.update('s1', { sessionUpdate: 'agent_message', messageId: 'm1', content: [{ type: 'text', text: 'Hello' }, { type: 'image', data: 'x', mimeType: 'image/png' }, { type: 'text', text: '!' }] })
  h.update('s1', { sessionUpdate: 'agent_thought', messageId: 'm1', content: null })
  h.update('s1', { sessionUpdate: 'agent_message', messageId: 'm1', _meta: { x: 1 } })
  h.update('s1', { sessionUpdate: 'user_message', messageId: 'u1', content: [{ type: 'text', text: 'hi' }] })
  h.update('s1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'no id' } })
  await tick()
  assert.deepEqual(h.events.map((e) => e.event), [
    { type: 'message', kind: 'agent', messageId: 'm1', text: 'Hel', replace: false },
    { type: 'message', kind: 'thought', messageId: 'm1', text: 'hmm', replace: false },
    { type: 'message', kind: 'agent', messageId: 'm1', text: 'Hello!', replace: true },
    { type: 'message', kind: 'thought', messageId: 'm1', text: '', replace: true },
    { type: 'other' }, // metadata only
    { type: 'other' }, // gurt shows its own copy of the prompt
    { type: 'other' } // a chunk without its required id
  ])
})

test('updates: one tool-call upsert shape plus content chunks; diffs and statuses', async () => {
  const h = await v2()
  h.update('s1', { sessionUpdate: 'tool_call_update', toolCallId: 't1', title: 'Edit a.ts', kind: 'edit', status: 'pending' })
  h.update('s1', { sessionUpdate: 'tool_call_content_chunk', toolCallId: 't1', content: { type: 'content', content: { type: 'text', text: 'line' } } })
  h.update('s1', {
    sessionUpdate: 'tool_call_update',
    toolCallId: 't1',
    status: 'completed',
    content: [
      { type: 'diff', changes: [{ operation: 'modify', path: '/w/a.ts' }], patch: { format: 'git_patch', text: '-a\n+b' } },
      { type: 'diff', changes: [{ operation: 'move', oldPath: '/w/x', path: '/w/y' }] },
      { type: 'terminal', terminalId: 'term1' },
      { type: 'session', sessionId: 'c1' },
      { type: '_custom', whatever: true }
    ]
  })
  h.update('s1', { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'cancelled' })
  h.update('s1', { sessionUpdate: 'tool_call_update', toolCallId: 't3', status: 'paused', content: null })
  h.update('s1', { sessionUpdate: 'terminal_update', terminalId: 'term1', command: 'ls' })
  h.update('s1', { sessionUpdate: 'terminal_output_chunk', terminalId: 'term1', data: 'aGk=' })
  await tick()
  const ev = h.events.map((e) => e.event)
  assert.deepEqual(ev[0], { type: 'tool_upsert', toolCallId: 't1', title: 'Edit a.ts', kind: 'edit', status: 'pending' })
  assert.deepEqual(ev[1], { type: 'tool_content', toolCallId: 't1', content: [{ type: 'content', content: { type: 'text', text: 'line' } }], joinsPrevious: false })
  assert.equal(ev[2].type, 'tool_upsert')
  assert.equal(ev[2].status, 'completed')
  assert.deepEqual(ev[2].content, [
    { type: 'diff', path: '/w/a.ts', newText: '-a\n+b' },
    { type: 'diff', path: '/w/y', newText: 'move /w/x → /w/y' }
  ])
  assert.equal(ev[3].status, 'cancelled')
  assert.equal(ev[4].status, 'paused')
  assert.deepEqual(ev[4].content, [], '`null` clears the content')
  assert.deepEqual(ev.slice(5), [{ type: 'other' }, { type: 'other' }], 'agent-owned terminals: ignored safely')
})

test('updates: null resets a tool field; adjacent text items and chunks are one text', async () => {
  const h = await v2()
  h.update('s1', { sessionUpdate: 'tool_call_update', toolCallId: 't1', title: null, kind: null, status: null })
  h.update('s1', { sessionUpdate: 'tool_call_update', toolCallId: 't1', content: [
    { type: 'content', content: { type: 'text', text: 'he' } },
    { type: 'content', content: { type: 'text', text: 'l' } }
  ] })
  h.update('s1', { sessionUpdate: 'tool_call_content_chunk', toolCallId: 't1', content: { type: 'content', content: { type: 'text', text: 'lo' } } })
  h.update('s1', { sessionUpdate: 'tool_call_content_chunk', toolCallId: 't1', content: { type: 'diff', changes: [{ operation: 'add', path: '/w/n' }] } })
  h.update('s1', { sessionUpdate: 'tool_call_content_chunk', toolCallId: 't1', content: { type: 'content', content: { type: 'text', text: 'after' } } })
  await tick()
  const ev = h.events.map((e) => e.event)
  assert.deepEqual(ev[0], { type: 'tool_upsert', toolCallId: 't1', title: null, kind: null, status: null })
  assert.deepEqual(ev[1].content, [{ type: 'content', content: { type: 'text', text: 'hel' } }])
  assert.equal(ev[2].joinsPrevious, true)
  assert.equal(ev[3].joinsPrevious, false)
  assert.equal(ev[4].joinsPrevious, false)
})

test('updates: item plans, plan removal, commands, config options, usage, replay_complete', async () => {
  const h = await v2()
  h.update('s1', { sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'p1', entries: [{ content: 'a', priority: 'high', status: 'cancelled' }] } })
  h.update('s1', { sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'p2', content: '# x' } })
  h.update('s1', { sessionUpdate: 'plan_removed', planId: 'p2' })
  h.update('s1', { sessionUpdate: 'plan_removed', planId: 'p1' })
  h.update('s1', { sessionUpdate: 'available_commands_update', availableCommands: [{ type: 'command', name: 'c', description: 'd' }] })
  h.update('s1', { sessionUpdate: 'config_option_update', configOptions: [{ configId: 'effort', name: 'Effort', type: 'select', currentValue: 'hi', options: [] }] })
  h.update('s1', { sessionUpdate: 'usage_update', used: 5, size: 10, cost: { amount: 1, currency: 'USD' } })
  h.update('s1', { sessionUpdate: 'replay_complete' })
  h.update('s1', { sessionUpdate: '_vendor_thing', x: 1 })
  await tick()
  const ev = h.events.map((e) => e.event)
  assert.deepEqual(ev[0], { type: 'plan', entries: [{ content: 'a', priority: 'high', status: 'cancelled' }] })
  assert.deepEqual(ev[1], { type: 'other' }, 'a markdown plan has no checklist')
  assert.deepEqual(ev[2], { type: 'other' }, 'removing a plan gurt does not show')
  assert.deepEqual(ev[3], { type: 'plan', entries: [] })
  assert.deepEqual(ev[4], { type: 'commands', commands: [{ name: 'c', description: 'd' }] })
  assert.equal(ev[5].configOptions[0].id, 'effort')
  assert.deepEqual(ev[6], { type: 'usage', used: 5, size: 10, metaPatch: true, cost: { amount: 1, currency: 'USD' } })
  assert.deepEqual(ev[7], { type: 'replay_complete' })
  assert.deepEqual(ev[8], { type: 'other' })
})

test('subagents: nested child traffic is scoped on the root', async () => {
  const h = await v2({ answer: { outcome: 'selected', optionId: 'allow' } })
  h.update('s1', { sessionUpdate: 'subagent_update', sessionId: 'c1', title: 'Explore the repo', state: { state: 'running' } })
  h.update('c1', { sessionUpdate: 'session_message', messageId: 'x', senderSessionId: 's1' })
  h.update('c1', { sessionUpdate: 'tool_call_update', toolCallId: 't1', title: 'Read' })
  h.update('c1', { sessionUpdate: 'subagent_update', sessionId: 'c2', title: 'Nested' })
  h.update('c2', { sessionUpdate: 'state_update', state: 'running' })
  h.update('s1', { sessionUpdate: 'session_message', messageId: 'y', recipientSessionId: 'c1' })
  h.update('c1', { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' })
  h.feed({ jsonrpc: '2.0', id: 'perm', method: 'session/request_permission', params: { sessionId: 'c2', title: 'Allow Bash?', subject: { type: 'tool_call', toolCall: { toolCallId: 't9', title: 'Bash' } }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } })
  await tick()
  await tick()
  assert.ok(h.events.every((e) => e.sessionId === 's1'), 'everything lands on the root session')
  assert.deepEqual(h.events.map((e) => e.event), [
    { type: 'subagent', childSessionId: 'c1', title: 'Explore the repo', state: 'running' },
    { type: 'subagent', childSessionId: 'c1' },
    { type: 'subagent', childSessionId: 'c1', event: { type: 'tool_upsert', toolCallId: 't1', title: 'Read' } },
    { type: 'subagent', childSessionId: 'c2', title: 'Nested' },
    { type: 'subagent', childSessionId: 'c2', state: 'running' },
    { type: 'subagent', childSessionId: 'c1' },
    { type: 'subagent', childSessionId: 'c1', state: 'idle' },
    { type: 'subagent', childSessionId: 'c2', event: { type: 'tool_upsert', toolCallId: 't9', title: 'Bash' } }
  ])
  // A child's permission request is answered on its root's timeline, with
  // its own title and the tool call it names, and the answer goes back on
  // the child's request. (The child's call itself is not applied to the
  // root's timeline: its placeholder stands for it.)
  const { signal, ...asked } = h.permissions[0]
  assert.ok(signal instanceof AbortSignal)
  assert.deepEqual(asked, {
    sessionId: 's1',
    title: 'Allow Bash?',
    subject: { type: 'tool_call', toolCallId: 't9', title: 'Bash' },
    modeless: true,
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
  })
  assert.deepEqual(h.sent().find((f) => f.id === 'perm').result, { outcome: { outcome: 'selected', optionId: 'allow' } })

  // A resume drops what was known of the session's children, nested ones too:
  // until announced again, their ids are nobody's.
  const resumed = h.protocol.resumeSession('s1', { cwd: '/w', mcpServers: [] })
  await tick()
  h.answer('session/resume', {})
  await resumed
  const before = h.events.length
  h.state('c2', 'idle')
  h.state('c1', 'running')
  await tick()
  assert.deepEqual(h.events.slice(before).map((e) => e.sessionId), ['c2', 'c1'])
})

test('subagents: unconfirmed once their activity cannot be observed (close, or a resume that drops them)', async () => {
  const h = await v2()
  h.update('s1', { sessionUpdate: 'subagent_update', sessionId: 'c1', title: 'Busy', state: { state: 'running' } })
  h.update('s1', { sessionUpdate: 'subagent_update', sessionId: 'c2', title: 'Done' })
  h.state('c2', 'idle', { stopReason: 'end_turn' })
  h.update('s1', { sessionUpdate: 'subagent_update', sessionId: 'c3', title: 'Blocked', state: { state: 'requires_action' } })
  await tick()
  let before = h.events.length
  const resumed = h.protocol.resumeSession('s1', { cwd: '/w', mcpServers: [] })
  await tick()
  assert.deepEqual(h.events.slice(before).map((e) => e.event), [
    { type: 'subagent', childSessionId: 'c1', state: 'unknown' },
    { type: 'subagent', childSessionId: 'c3', state: 'unknown' }
  ], 'the idle child keeps its outcome')
  // The resume restores c3: announced again, with its state.
  h.update('s1', { sessionUpdate: 'subagent_update', sessionId: 'c3', state: { state: 'running' } })
  h.answer('session/resume', {})
  await resumed
  before = h.events.length
  h.protocol.close(new Error('agent process exited'))
  assert.deepEqual(h.events.slice(before).map((e) => e.event), [
    { type: 'subagent', childSessionId: 'c3', state: 'unknown' }
  ])
})

test('session/request_permission: v2 title when there is no tool call; unreadable ones refused', async () => {
  const h = await v2()
  h.feed({ jsonrpc: '2.0', id: 'p1', method: 'session/request_permission', params: { sessionId: 's1', title: 'Run make?', subject: { type: 'command', command: 'make', cwd: '/w' }, options: [{ optionId: 'a', name: 'Yes', kind: 'allow_once' }] } })
  h.feed({ jsonrpc: '2.0', id: 'p2', method: 'session/request_permission', params: { title: 'no session' } })
  await tick()
  await tick()
  assert.equal(h.permissions.length, 1)
  assert.equal(h.permissions[0].title, 'Run make?')
  assert.deepEqual(h.sent().find((f) => f.id === 'p2').result, { outcome: { outcome: 'cancelled' } })
})

// ---------------------------------------------------------------------------
// The manager's side
// ---------------------------------------------------------------------------

/** Just enough of the manager for `onAgentEvent`: the log fold and a bus. */
function fakeManager() {
  const s = { info: { id: 'g1', agent: 'a' }, entries: [], nextEntryId: 1, loading: false }
  const emitted = []
  const mgr = {
    bySessionId: (id) => (id === 's1' ? s : undefined),
    append: (sess, rec) => {
      sess.entries = m.applyLog(sess.entries, [{ ...rec, seq: 0 }])
    },
    push: (sess, entry) => {
      const full = { ...entry, id: sess.nextEntryId++, at: Date.now() }
      mgr.append(sess, { type: 'entry', entry: full })
      return full
    },
    toolDetail: m.toolDetail,
    bus: { emit: (name, payload) => emitted.push({ name, payload }) },
    cacheAgentConfig: () => {},
    agentKinds: new Map()
  }
  const on = (event) => m.onAgentEvent(mgr, 's1', event)
  return { s, mgr, on, emitted }
}

test('manager: message upserts replace, chunks append, each kind keyed by its own id', () => {
  const { s, on } = fakeManager()
  on({ type: 'message', kind: 'agent', messageId: 'm1', text: 'Hel', replace: false })
  on({ type: 'message', kind: 'thought', messageId: 'm1', text: 'think', replace: false })
  on({ type: 'message', kind: 'agent', messageId: 'm1', text: 'lo', replace: false })
  on({ type: 'message', kind: 'agent', messageId: 'm2', text: 'Second', replace: true })
  on({ type: 'message', kind: 'agent', messageId: 'm1', text: 'Hello, whole', replace: true })
  on({ type: 'message', kind: 'thought', messageId: 'm3', text: '', replace: false })
  assert.deepEqual(
    s.entries.map((e) => [e.kind, e.acpMessageId, e.text]),
    [
      ['agent', 'm1', 'Hello, whole'],
      ['thought', 'm1', 'think'],
      ['agent', 'm2', 'Second']
    ]
  )
})

test('manager: tool-call upserts create then patch; chunks append; cancelled/paused are fine', () => {
  const { s, on } = fakeManager()
  on({ type: 'tool_content', toolCallId: 't0', content: [{ type: 'content', content: { type: 'text', text: 'early' } }] })
  on({ type: 'tool_upsert', toolCallId: 't0', title: 'Run', kind: 'execute', status: 'in_progress' })
  on({ type: 'tool_upsert', toolCallId: 't1', title: 'Read', kind: 'read', status: 'pending' })
  on({ type: 'tool_content', toolCallId: 't1', content: [{ type: 'content', content: { type: 'text', text: 'a' } }] })
  on({ type: 'tool_content', toolCallId: 't1', content: [{ type: 'content', content: { type: 'text', text: 'b' } }] })
  on({ type: 'tool_upsert', toolCallId: 't1', status: 'paused' })
  on({ type: 'tool_upsert', toolCallId: 't0', status: 'cancelled', content: [{ type: 'diff', path: '/w/a', newText: '+x' }] })
  on({ type: 'tool_content', toolCallId: 't1', content: [{ type: 'content', content: { type: 'text', text: 'c' } }], joinsPrevious: true })
  const [t0, t1] = s.entries
  assert.equal(s.entries.length, 2)
  assert.equal(t0.title, 'Run')
  assert.equal(t0.status, 'cancelled')
  assert.ok(t0.endAt, 'cancelled is a final status')
  assert.equal(t0.detail, '--- /w/a\n+x', 'content replaces')
  assert.equal(t1.status, 'paused')
  assert.equal(t1.endAt, undefined, 'paused is still live')
  assert.equal(t1.detail, 'a\nbc', 'a chunk continuing text joins it')
  assert.equal(t1.toolKind, 'read')
})

test('manager: a later upsert sets the kind of a call a chunk created; null resets to defaults', () => {
  const { s, on } = fakeManager()
  on({ type: 'tool_content', toolCallId: 't1', content: [{ type: 'content', content: { type: 'text', text: 'x' } }] })
  on({ type: 'tool_upsert', toolCallId: 't1', title: 'make', kind: 'execute', status: 'in_progress' })
  let [t1] = s.entries
  assert.equal(t1.toolKind, 'execute')
  assert.equal(t1.title, 'make')
  on({ type: 'tool_upsert', toolCallId: 't1', title: null, kind: null, status: null })
  ;[t1] = s.entries
  assert.equal(t1.toolKind, 'other')
  assert.equal(t1.status, 'pending')
  assert.notEqual(t1.title, 'make', 'a null title is unset, not kept')
})

test('manager: child cards fold message deltas and tool updates with child-scoped ids', () => {
  const { s, on } = fakeManager()
  const message = (text) => ({ type: 'message', kind: 'agent', messageId: 'm1', text, replace: false })
  const tool = (title, status) => ({ type: 'tool_upsert', toolCallId: 't1', title, status })
  on(message('root'))
  on(tool('root tool', 'pending'))
  on({ type: 'subagent', childSessionId: 'c1', title: 'Explore', state: 'running' })
  on({ type: 'subagent', childSessionId: 'c1', event: message('child') })
  on({ type: 'subagent', childSessionId: 'c1', event: message(' message') })
  on({ type: 'subagent', childSessionId: 'c1', event: tool('Read', 'in_progress') })
  on({ type: 'subagent', childSessionId: 'c2', event: message('another child') })
  on({ type: 'subagent', childSessionId: 'c1', event: tool('Read', 'completed') })
  on({ type: 'subagent', childSessionId: 'c1', state: 'idle' })
  assert.equal(s.entries.length, 4)
  const [root, rootTool, c1, c2] = s.entries
  assert.equal(root.text, 'root')
  assert.equal(rootTool.status, 'pending')
  assert.equal(c1.kind, 'subagent')
  assert.equal(c1.title, 'Explore')
  assert.equal(c1.state, 'idle')
  assert.equal(c1.entries[0].text, 'child message')
  assert.equal(c1.entries[1].status, 'completed')
  assert.equal(c2.entries[0].text, 'another child')
})

test('manager: a replay is dropped until replay_complete; a resume without one drops nothing', () => {
  const { s, on } = fakeManager()
  s.replaying = true
  on({ type: 'message', kind: 'agent', messageId: 'm1', text: 'replayed', replace: false })
  assert.equal(s.entries.length, 0)
  on({ type: 'replay_complete' })
  assert.equal(s.replaying, undefined)
  on({ type: 'message', kind: 'agent', messageId: 'm2', text: 'live', replace: false })
  assert.equal(s.entries.length, 1)
  // A v2 resume (loading, no replay): the restored child's announcement is
  // live and gets its placeholder.
  s.loading = true
  on({ type: 'subagent', childSessionId: 'c1', title: 'Restored', state: 'running' })
  assert.equal(s.entries.length, 2)
  assert.equal(s.entries[1].title, 'Restored')
})

