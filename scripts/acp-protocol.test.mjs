// The per-connection ACP protocol layer, v1 (src/main/acpProtocol): the wire
// calls the session manager no longer makes itself, the `session/update` /
// `session/request_permission` decoding, and above all the one "turn ended"
// signal — `prompt()` settles with a `TurnEnd` on a normal end, on a cancel,
// when the agent refuses the prompt, and when the adapter dies mid-turn.
//
// A real `JsonRpcPeer` over a fake child process: the frames the protocol
// writes are read back from its stdin, the agent's answers are fed to stdout.
//
//   node --test scripts/acp-protocol.test.mjs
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
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-acp-protocol-'))
process.env.GURT_ROOT = path.join(sandbox, 'gurt')
const outfile = path.join(sandbox, 'entry.mjs')
await bundle({
  stdin: {
    contents:
      `export { createProtocol, decodeSessionUpdate } from ${S('src/main/acpProtocol/index.ts')}\n` +
      `export { JsonRpcPeer } from ${S('src/main/jsonrpc.ts')}\n` +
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

/** A v1 protocol over a peer over a fake adapter process. */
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
  const sink = {
    onEvent: (sessionId, event) => events.push({ sessionId, event }),
    onPermission: (req) => {
      permissions.push(req)
      return opts.answer ?? { outcome: 'cancelled' }
    }
  }
  const protocol = m.createProtocol(peer, sink, opts.client ? { client: opts.client } : {})
  const sent = () => writes.map((l) => JSON.parse(l))
  const feed = (msg) => child.stdout.emit('data', Buffer.from(JSON.stringify(msg) + '\n', 'utf8'))
  /** The last request the protocol sent for `method`. */
  const req = (method) => sent().filter((f) => f.method === method).at(-1)
  /** Answer the last request for `method`. */
  const answer = (method, result) => feed({ jsonrpc: '2.0', id: req(method).id, result })
  return { protocol, peer, child, sent, feed, req, answer, events, permissions }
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

test('initialize: v1 params, capabilities from the answer', async () => {
  const h = harness()
  assert.equal(h.protocol.version, 1)
  const init = h.protocol.initialize()
  await tick()
  assert.deepEqual(h.req('initialize').params, {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: { configOptions: { boolean: {} } }
    }
  })
  h.answer('initialize', {
    protocolVersion: 1,
    agentCapabilities: { promptCapabilities: { image: true }, sessionCapabilities: { fork: {} } }
  })
  await init
  const c = h.protocol.capabilities
  assert.equal(c.fork, true)
  assert.equal(c.modes, true)
  assert.equal(c.clientFs, false)
  assert.equal(c.clientTerminal, false)
  assert.equal(c.prompt.image, true)
})

test('initialize: no fork without the capability; client methods advertised and served with a client', async () => {
  const client = { handlers: { 'fs/read_text_file': async (p) => ({ content: `read:${p.path}` }) } }
  const h = harness({ client })
  const init = h.protocol.initialize()
  await tick()
  assert.deepEqual(h.req('initialize').params.clientCapabilities.fs, { readTextFile: true, writeTextFile: true })
  assert.equal(h.req('initialize').params.clientCapabilities.terminal, true)
  h.answer('initialize', { protocolVersion: 1, agentCapabilities: {} })
  await init
  assert.equal(h.protocol.capabilities.fork, false)
  assert.equal(h.protocol.capabilities.clientFs, true)
  assert.equal(h.protocol.capabilities.prompt, undefined)
  h.feed({ jsonrpc: '2.0', id: 'r1', method: 'fs/read_text_file', params: { path: '/a' } })
  await tick()
  assert.deepEqual(h.sent().find((f) => f.id === 'r1').result, { content: 'read:/a' })
})

test('turn ended: a normal end settles prompt() with the stop reason', async () => {
  const h = harness()
  const blocks = [{ type: 'text', text: 'hi' }]
  const ended = h.protocol.prompt('acp-1', blocks)
  await tick()
  assert.deepEqual(h.req('session/prompt').params, { sessionId: 'acp-1', prompt: blocks })
  assert.ok((await settled(ended)).pending, 'the turn runs until the agent answers')
  h.answer('session/prompt', { stopReason: 'end_turn' })
  assert.deepEqual(await ended, { stopReason: 'end_turn' })
})

test('turn ended: an answer without a stop reason is still an end', async () => {
  const h = harness()
  const ended = h.protocol.prompt('acp-1', [])
  await tick()
  h.answer('session/prompt', {})
  assert.deepEqual(await ended, { stopReason: undefined })
})

test('turn ended: cancel sends session/cancel, and the turn ends as the agent reports it', async () => {
  const h = harness()
  const ended = h.protocol.prompt('acp-1', [])
  await tick()
  h.protocol.cancel('acp-1')
  // No id: a notification.
  assert.deepEqual(h.sent().find((f) => f.method === 'session/cancel'), { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'acp-1' } })
  assert.ok((await settled(ended)).pending, 'a cancel alone does not end the turn')
  h.answer('session/prompt', { stopReason: 'cancelled' })
  assert.deepEqual(await ended, { stopReason: 'cancelled' })
})

test('turn ended: the adapter dying mid-turn ends it with an error, never a rejection', async () => {
  const h = harness()
  const ended = h.protocol.prompt('acp-1', [])
  await tick()
  h.child.emit('close', 1, null)
  const r = await settled(ended)
  assert.ok(r.value, 'settled, not rejected')
  assert.ok(r.value.error instanceof Error)
  assert.match(r.value.error.message, /agent process exited/)
})

test('turn ended: close() ends every waiting turn once; a later answer changes nothing', async () => {
  const h = harness()
  const a = h.protocol.prompt('acp-1', [])
  const b = h.protocol.prompt('acp-2', [])
  await tick()
  h.protocol.close(new Error('agent process exited'))
  h.protocol.close(new Error('second close'))
  assert.equal((await a).error.message, 'agent process exited')
  assert.equal((await b).error.message, 'agent process exited')
  // A turn that already ended stays ended.
  const c = h.protocol.prompt('acp-1', [])
  await tick()
  h.answer('session/prompt', { stopReason: 'end_turn' })
  await tick()
  h.protocol.close(new Error('late'))
  assert.deepEqual(await c, { stopReason: 'end_turn' })
})

test('turn ended: the agent refusing the prompt ends the turn with its error', async () => {
  const h = harness()
  const ended = h.protocol.prompt('acp-1', [])
  await tick()
  h.feed({ jsonrpc: '2.0', id: h.req('session/prompt').id, error: { code: -32603, message: 'rate limited' } })
  const end = await ended
  assert.ok(end.error instanceof Error)
  assert.match(end.error.message, /rate limited/)
})

test('session setup: new, load (resume) and fork speak the v1 wire', async () => {
  const h = harness()
  const setup = { cwd: '/app', mcpServers: [{ type: 'http', name: 'gurt' }], meta: { model: 'x' } }

  const opened = h.protocol.newSession(setup)
  await tick()
  assert.deepEqual(h.req('session/new').params, { cwd: '/app', mcpServers: setup.mcpServers, _meta: { model: 'x' } })
  h.answer('session/new', { sessionId: 'acp-9', modes: { currentModeId: 'a', availableModes: [] }, configOptions: [] })
  const o = await opened
  assert.equal(o.sessionId, 'acp-9')
  assert.equal(o.modes.currentModeId, 'a')

  const resumed = h.protocol.resumeSession('acp-9', { cwd: '/app', mcpServers: [] })
  await tick()
  assert.deepEqual(h.req('session/load').params, { sessionId: 'acp-9', cwd: '/app', mcpServers: [] })
  h.answer('session/load', {})
  await resumed

  const forked = h.protocol.forkSession('acp-9', 'msg-3', setup)
  await tick()
  assert.deepEqual(h.req('session/fork').params, {
    sessionId: 'acp-9',
    cwd: '/app',
    mcpServers: setup.mcpServers,
    _meta: { model: 'x', jetbrains: { air: { fork: { version: 1, messageId: 'msg-3' } } } }
  })
  h.answer('session/fork', { sessionId: 'acp-10' })
  assert.equal((await forked).sessionId, 'acp-10')
})

test('session/new without a session id fails loudly', async () => {
  const h = harness()
  const opened = h.protocol.newSession({ cwd: '/app', mcpServers: [] })
  await tick()
  h.answer('session/new', {})
  await assert.rejects(opened, /session\/new: malformed response/)
})

test('options: set_mode and set_config_option (a boolean carries its type)', async () => {
  const h = harness()
  const mode = h.protocol.setMode('acp-1', 'plan')
  await tick()
  assert.deepEqual(h.req('session/set_mode').params, { sessionId: 'acp-1', modeId: 'plan' })
  h.answer('session/set_mode', null)
  await mode

  const sel = h.protocol.setConfigOption('acp-1', 'model', 'fable')
  await tick()
  assert.deepEqual(h.req('session/set_config_option').params, { sessionId: 'acp-1', configId: 'model', value: 'fable' })
  h.answer('session/set_config_option', { configOptions: [{ id: 'model' }] })
  assert.deepEqual((await sel).configOptions, [{ id: 'model' }])

  const flag = h.protocol.setConfigOption('acp-1', 'fast', true)
  await tick()
  assert.deepEqual(h.req('session/set_config_option').params, { sessionId: 'acp-1', configId: 'fast', type: 'boolean', value: true })
  h.answer('session/set_config_option', {})
  await flag
})

test('session/update: each variant decodes to an internal event', async () => {
  const h = harness()
  const up = (update) => h.feed({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-1', update } })
  up({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'hello' } })
  up({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } })
  up({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', kind: 'read', status: 'pending' })
  up({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] })
  up({ sessionUpdate: 'plan', entries: [{ content: 'a', priority: 'high', status: 'pending' }] })
  up({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'init', description: 'Init' }] })
  up({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' })
  up({ sessionUpdate: 'config_option_update', configOptions: [{ id: 'x' }] })
  up({ sessionUpdate: 'usage_update', used: 1, size: 2, _meta: { k: 1 }, cost: { amount: 0.5, currency: 'USD' } })
  up({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'me' } })
  up({ sessionUpdate: 'tool_call' }) // malformed: no toolCallId
  await tick()
  assert.ok(h.events.every((e) => e.sessionId === 'acp-1'))
  assert.deepEqual(h.events.map((e) => e.event), [
    { type: 'message_chunk', kind: 'agent', text: 'hello', messageId: 'm1' },
    { type: 'message_chunk', kind: 'thought', text: 'hmm' },
    { type: 'tool_call', toolCallId: 't1', title: 'Read', status: 'pending', content: undefined, kind: 'read' },
    {
      type: 'tool_call_update',
      toolCallId: 't1',
      title: undefined,
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'ok' } }]
    },
    { type: 'plan', entries: [{ content: 'a', priority: 'high', status: 'pending' }] },
    { type: 'commands', commands: [{ name: 'init', description: 'Init' }] },
    { type: 'mode', currentModeId: 'plan' },
    { type: 'config_options', configOptions: [{ id: 'x' }] },
    { type: 'usage', used: 1, size: 2, meta: { k: 1 }, cost: { amount: 0.5, currency: 'USD' } },
    { type: 'other' },
    { type: 'other' }
  ])
})

test('session/update: an envelope naming no session reaches nobody', () => {
  assert.equal(m.decodeSessionUpdate({ update: { sessionUpdate: 'plan', entries: [] } }), undefined)
  assert.equal(m.decodeSessionUpdate({ sessionId: 'a' }), undefined)
  assert.deepEqual(m.decodeSessionUpdate({ sessionId: 'a', update: { sessionUpdate: 'some_future_update' } }), {
    sessionId: 'a',
    event: { type: 'other' }
  })
})

test('session/request_permission: normalized for gurt, answered on the v1 wire', async () => {
  const h = harness({ answer: { outcome: 'selected', optionId: 'ok' } })
  h.feed({
    jsonrpc: '2.0',
    id: 'perm-1',
    method: 'session/request_permission',
    params: {
      sessionId: 'acp-1',
      toolCall: { toolCallId: 't1', title: 'Write file' },
      options: [{ optionId: 'ok', name: 'Allow', kind: 'allow_once' }, { optionId: 'no' }]
    }
  })
  await tick()
  assert.deepEqual(h.permissions, [
    {
      sessionId: 'acp-1',
      title: 'Write file',
      options: [{ optionId: 'ok', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'no' }]
    }
  ])
  assert.deepEqual(h.sent().find((f) => f.id === 'perm-1').result, { outcome: { outcome: 'selected', optionId: 'ok' } })
})

test('session/request_permission: an unreadable request is refused without asking anyone', async () => {
  const h = harness({ answer: { outcome: 'selected', optionId: 'ok' } })
  h.feed({ jsonrpc: '2.0', id: 'perm-2', method: 'session/request_permission', params: { options: [] } })
  await tick()
  assert.equal(h.permissions.length, 0)
  assert.deepEqual(h.sent().find((f) => f.id === 'perm-2').result, { outcome: { outcome: 'cancelled' } })
})
