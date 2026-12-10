// ACP v2, stage 3: config options, auto-allow, permissions and patch semantics
// — the protocol (src/main/acpProtocol/v2.ts) against a fake v2 adapter, and
// the manager's side of it (sessions/start.ts, sessions/agentEvents.ts) with
// the real claude-code and codex plugins.
//
//   - config options: `configId` / `groupId` / `type` read, duplicates and
//     unknown types dropped, set / get / reconcile (`_meta` on session/new,
//     then `session/set_config_option` for the rest);
//   - auto-allow onto the adapters' `mode` config option, at the start and
//     when the option is picked later; never `session/set_mode`; gurt answers
//     permissions itself when there is nothing to put the agent in;
//   - permission requests: each subject kind, `$/cancel_request`, the
//     connection closing;
//   - patch semantics: `usage_update.cost`, `_meta` (claude's rate-limit
//     state merges; a partial patch keeps it, `null` clears it),
//     `compaction_update.status`;
//   - `mcpServers`: a `type` on every entry, unique names.
//
//   node --test scripts/acp-v2-config.test.mjs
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
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-acp-v2-config-'))
process.env.GURT_ROOT = path.join(sandbox, 'gurt')
const outfile = path.join(sandbox, 'entry.mjs')
await bundle({
  stdin: {
    contents:
      `export { createProtocol, versionHasModes } from ${S('src/main/acpProtocol/index.ts')}\n` +
      `export { mcpServers, v1ConfigOptions } from ${S('src/main/acpProtocol/v2.ts')}\n` +
      `export { JsonRpcPeer } from ${S('src/main/jsonrpc.ts')}\n` +
      `export { applyAutoAllow, applyStartConfig, pushConfigOption, setConfigOption, startMeta } from ${S('src/main/sessions/start.ts')}\n` +
      `export { normalizeConfigOptions } from ${S('src/main/sessions/modes.ts')}\n` +
      `export { onAgentEvent, onPermission, permissionDetail, toolDetail } from ${S('src/main/sessions/agentEvents.ts')}\n` +
      `export { agentVocabulary } from ${S('src/shared/agentVocabulary.ts')}\n` +
      `export { agentDef } from ${S('src/shared/agents.ts')}\n` +
      `export { shownConfigOptions } from ${S('src/shared/agentConfig.ts')}\n` +
      `export { claudeUsageMeta, mergeClaudeRateLimitState } from ${S('src/plugins/agents/claude-code/main.ts')}\n` +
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

// ---------------------------------------------------------------------------
// A fake v2 adapter
// ---------------------------------------------------------------------------

/** claude-agent-acp@0.108.1's v2 options (`buildConfigOptions` +
 *  `v2ConfigOptions`): the mode option first, then model, Fast mode. */
const claudeOptions = (v) => [
  {
    configId: 'mode',
    name: 'Mode',
    description: 'Session permission mode',
    category: 'mode',
    type: 'select',
    currentValue: v.mode,
    options: [
      { value: 'default', name: 'Manual', description: 'Always ask before making changes' },
      { value: 'acceptEdits', name: 'Accept edits' },
      { value: 'plan', name: 'Plan' },
      { value: 'auto', name: 'Auto' },
      { value: 'bypassPermissions', name: 'Bypass permissions' }
    ]
  },
  {
    configId: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: v.model,
    options: [{ value: 'fable', name: 'Fable' }, { value: 'opus', name: 'Opus' }, { value: 'sonnet', name: 'Sonnet' }]
  },
  { configId: 'fast', name: 'Fast mode', type: 'boolean', currentValue: v.fast }
]

/** codex-acp@2.7.0's v2 mode option (`AgentMode.toConfigOption`), its
 *  default `agent` ("Auto review"). */
const codexOptions = (v) => [
  {
    configId: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: v.mode,
    options: [
      { value: 'read-only', name: 'Read-only' },
      { value: 'workspace-write', name: 'Workspace access' },
      { value: 'agent', name: 'Auto review' },
      { value: 'agent-full-access', name: 'Full access' }
    ]
  }
]

/**
 * A protocol asked for v2 over a fake adapter process that answers
 * `initialize` with v2 and keeps a config of its own: `session/new`,
 * `session/resume` and `session/set_config_option` answer with `options(state)`.
 *
 * @param {{ options?: (v: any) => any[], state?: Record<string, any>, answer?: (req: any) => any }} [opts]
 */
async function adapter({ options = claudeOptions, state = { mode: 'default', model: 'opus', fast: false }, answer } = {}) {
  const writes = []
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), {
      write(line) {
        writes.push(line)
        const msg = JSON.parse(line)
        setImmediate(() => serve(msg))
        return true
      }
    })
  })
  const feed = (msg) => child.stdout.emit('data', Buffer.from(JSON.stringify(msg) + '\n', 'utf8'))
  const reply = (msg, result) => feed({ jsonrpc: '2.0', id: msg.id, result })
  function serve(msg) {
    if (!msg.method || msg.id === undefined) return
    switch (msg.method) {
      case 'initialize':
        return reply(msg, { protocolVersion: 2, info: { name: 'fake', version: '0' }, capabilities: { session: {} } })
      case 'session/new':
        return reply(msg, { sessionId: 's1', configOptions: options(state), availableCommands: [] })
      case 'session/resume':
        return reply(msg, { configOptions: options(state), availableCommands: [] })
      case 'session/set_config_option': {
        const { configId, type, value } = msg.params
        const known = options(state).find((o) => o.configId === configId)
        const fits = known && (known.type === 'boolean' ? type === 'boolean' : type === 'id')
        if (!fits) return feed({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Invalid value for ${configId}` } })
        state[configId] = value
        return reply(msg, { configOptions: options(state) })
      }
    }
  }
  const peer = new m.JsonRpcPeer(child, () => {}, 'p')
  const events = []
  const permissions = []
  const sink = {
    onEvent: (sessionId, event) => events.push({ sessionId, event }),
    onPermission: (req) => {
      permissions.push(req)
      return answer ? answer(req) : { outcome: 'cancelled' }
    }
  }
  const protocol = m.createProtocol(peer, sink, { version: 2 })
  await protocol.initialize()
  const sent = () => writes.map((l) => JSON.parse(l))
  const reqs = (method) => sent().filter((f) => f.method === method)
  const update = (update) => feed({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update } })
  return { protocol, peer, child, state, sent, reqs, feed, update, events, permissions }
}

// ---------------------------------------------------------------------------
// A session, and just enough of the manager around it
// ---------------------------------------------------------------------------

/**
 * @param {string} kind
 * @param {any} [h]
 * @param {Record<string, any>} [info]
 */
function world(kind, h, info = {}) {
  /** @type {any} */
  const s = {
    info: { id: 'g1', agent: 'a1', autoAllow: true, ...info },
    acpSessionId: 's1',
    entries: [],
    nextEntryId: 1,
    pendingPermissions: new Map(),
    busy: false,
    turnRejected: false
  }
  const conn = { protocol: h?.protocol }
  const pushed = []
  const emitted = []
  const mgr = {
    agentKinds: new Map([['a1', kind]]),
    sessions: new Map([['g1', s]]),
    vocabulary: () => m.agentVocabulary(kind),
    assertSessionWritable: () => {},
    attach: async () => conn,
    pushConfigOption: (sess, c, id, value) => m.pushConfigOption(mgr, sess, c, id, value),
    applyStartConfig: (sess, c) => m.applyStartConfig(mgr, sess, c),
    applyAutoAllow: (sess, c) => m.applyAutoAllow(mgr, sess, c),
    cacheAgentConfig: () => {},
    schedulePersist: () => {},
    bus: { emit: (name, payload) => emitted.push({ name, payload }) },
    bySessionId: (id) => (id === 's1' ? s : undefined),
    append: (sess, rec) => {
      sess.entries = m.applyLog(sess.entries, [{ ...rec, seq: 0 }])
    },
    push: (sess, entry) => {
      pushed.push(entry)
      const full = { ...entry, id: sess.nextEntryId++, at: Date.now() }
      mgr.append(sess, { type: 'entry', entry: full })
      return full
    },
    toolDetail: m.toolDetail
  }
  return { s, conn, mgr, pushed, emitted }
}

/** `session/new` through the protocol, as start.ts opens a session. */
async function open(h, w, meta) {
  const r = await h.protocol.newSession({ cwd: '/w', mcpServers: [], ...(meta ? { meta } : {}) })
  w.s.configOptions = m.normalizeConfigOptions(r.configOptions, w.mgr.agentKinds.get('a1'))
  return r
}

const option = (s, id) => s.configOptions.find((o) => o.id === id)

// ---------------------------------------------------------------------------
// Config options
// ---------------------------------------------------------------------------

test('config options: configId, groupId and type are read; every option arrives as one array', async () => {
  const h = await adapter()
  const w = world('claude-code', h)
  await open(h, w)
  assert.deepEqual(w.s.configOptions.map((o) => [o.id, o.type, o.currentValue]), [
    ['mode', 'select', 'default'],
    ['model', 'select', 'opus'],
    ['fast', 'boolean', false]
  ])
  assert.equal(option(w.s, 'mode').category, 'mode')
  // The plugin's pass still runs over the mapped list (claude-code keeps Fable).
  assert.ok(option(w.s, 'model').options.some((o) => o.value === 'fable'))
})

test('config options: duplicate option, group and value ids keep the first; unknown types are left out', () => {
  const mapped = m.v1ConfigOptions([
    { configId: 'mode', name: 'Mode', type: 'select', currentValue: 'a', options: [
      { groupId: 'g1', name: 'One', options: [{ value: 'a', name: 'A' }, { value: 'a', name: 'A again' }, { value: 'b', name: 'B' }] },
      { groupId: 'g1', name: 'One again', options: [{ value: 'c', name: 'C' }] },
      { groupId: 'g2', name: 'Two', options: [{ value: 'b', name: 'B elsewhere' }, { value: 'd', name: 'D' }, { bad: 1 }] }
    ] },
    { configId: 'mode', name: 'Mode twice', type: 'select', currentValue: 'x', options: [] },
    { configId: 'budget', name: 'Budget', type: 'number', currentValue: 3 },
    { configId: 'fast', name: 'Fast', type: 'boolean', currentValue: 'yes' },
    { name: 'no id', type: 'boolean', currentValue: true },
    'junk'
  ])
  assert.deepEqual(mapped, [
    {
      id: 'mode',
      name: 'Mode',
      type: 'select',
      currentValue: 'a',
      options: [
        { group: 'g1', name: 'One', options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B' }] },
        { group: 'g2', name: 'Two', options: [{ value: 'd', name: 'D' }] }
      ]
    },
    { id: 'fast', name: 'Fast', type: 'boolean', currentValue: false }
  ])
  // And flattened for the UI: one chip per value, none twice.
  const flat = m.normalizeConfigOptions(mapped)
  assert.deepEqual(flat[0].options.map((o) => o.value), ['a', 'b', 'd'])
  assert.equal(m.v1ConfigOptions(undefined), undefined, 'no list: keep what we had')
})

test('config options: set tags the value, the answer replaces the set; a refused value is an error', async () => {
  const h = await adapter()
  const w = world('claude-code', h)
  await open(h, w)
  await m.pushConfigOption(w.mgr, w.s, w.conn, 'model', 'sonnet')
  await m.pushConfigOption(w.mgr, w.s, w.conn, 'fast', true)
  assert.deepEqual(h.reqs('session/set_config_option').map((r) => r.params), [
    { sessionId: 's1', configId: 'model', type: 'id', value: 'sonnet' },
    { sessionId: 's1', configId: 'fast', type: 'boolean', value: true }
  ])
  assert.equal(option(w.s, 'model').currentValue, 'sonnet')
  assert.equal(option(w.s, 'fast').currentValue, true)
  await assert.rejects(m.pushConfigOption(w.mgr, w.s, w.conn, 'nope', 'x'), /Invalid value/)
  // An update from the agent replaces the set too.
  h.update({ sessionUpdate: 'config_option_update', configOptions: claudeOptions({ mode: 'plan', model: 'opus', fast: false }) })
  await tick()
  const ev = h.events.at(-1).event
  assert.equal(ev.type, 'config_options')
  assert.equal(ev.configOptions.find((o) => o.id === 'mode').currentValue, 'plan')
})

test('start: configValues ride _meta on session/new where the plugin reads them, the rest is reconciled', async () => {
  const h = await adapter()
  const w = world('claude-code', h, { configValues: { model: 'sonnet', fast: true } })
  const meta = m.startMeta(m.agentDef('claude-code'), w.s.info.configValues)
  assert.deepEqual(meta, { claudeCode: { options: { model: 'sonnet' } } })
  await open(h, w, meta)
  assert.deepEqual(h.reqs('session/new')[0].params._meta, meta)
  // This adapter did not take the model from `_meta`: both are reconciled,
  // and no v1 boolean opt-in was ever needed for `fast`.
  await m.applyStartConfig(w.mgr, w.s, w.conn)
  assert.deepEqual(
    h.reqs('session/set_config_option').map((r) => [r.params.configId, r.params.type, r.params.value]),
    [['model', 'id', 'sonnet'], ['fast', 'boolean', true]]
  )
  assert.equal(option(w.s, 'fast').currentValue, true)
  // A resume sends the same `_meta`, then reconciles what differs: nothing.
  const r = await h.protocol.resumeSession('s1', { cwd: '/w', mcpServers: [], meta })
  assert.deepEqual(h.reqs('session/resume')[0].params._meta, meta)
  w.s.configOptions = m.normalizeConfigOptions(r.configOptions, 'claude-code')
  await m.applyStartConfig(w.mgr, w.s, w.conn)
  assert.equal(h.reqs('session/set_config_option').length, 2)
})

// ---------------------------------------------------------------------------
// Auto-allow (plan decision 9)
// ---------------------------------------------------------------------------

test('auto-allow, claude-code: the mode option is set to auto at the start, never session/set_mode', async () => {
  const h = await adapter()
  const w = world('claude-code', h, { autoAllow: true })
  await open(h, w)
  await m.applyAutoAllow(w.mgr, w.s, w.conn)
  assert.deepEqual(h.reqs('session/set_config_option').map((r) => r.params), [
    { sessionId: 's1', configId: 'mode', type: 'id', value: 'auto' }
  ])
  assert.equal(option(w.s, 'mode').currentValue, 'auto')
  assert.equal(h.reqs('session/set_mode').length, 0)
  assert.ok(w.emitted.some((e) => e.name === 'session.changed'))
  // Already there: a reattach sends nothing.
  await m.applyAutoAllow(w.mgr, w.s, w.conn)
  assert.equal(h.reqs('session/set_config_option').length, 1)
})

test('auto-allow, claude-code: manual is its default mode; a saved pick wins over the derivation', async () => {
  const h = await adapter({ state: { mode: 'auto', model: 'opus', fast: false } })
  const w = world('claude-code', h, { autoAllow: false })
  await open(h, w)
  await m.applyAutoAllow(w.mgr, w.s, w.conn)
  assert.equal(h.reqs('session/set_config_option').at(-1).params.value, 'default')

  const h2 = await adapter()
  const w2 = world('claude-code', h2, { autoAllow: true, modeId: 'acceptEdits' })
  await open(h2, w2)
  await m.applyAutoAllow(w2.mgr, w2.s, w2.conn)
  assert.equal(h2.reqs('session/set_config_option').at(-1).params.value, 'acceptEdits')
  assert.equal(h2.reqs('session/set_mode').length, 0)
})

test('auto-allow, codex: auto is "Auto review" (agent); manual names no codex mode and leaves it', async () => {
  const h = await adapter({ options: codexOptions, state: { mode: 'read-only' } })
  const w = world('codex', h, { autoAllow: true })
  await open(h, w)
  await m.applyAutoAllow(w.mgr, w.s, w.conn)
  assert.deepEqual(h.reqs('session/set_config_option').map((r) => r.params), [
    { sessionId: 's1', configId: 'mode', type: 'id', value: 'agent' }
  ])
  const h2 = await adapter({ options: codexOptions, state: { mode: 'agent' } })
  const w2 = world('codex', h2, { autoAllow: false })
  await open(h2, w2)
  await m.applyAutoAllow(w2.mgr, w2.s, w2.conn)
  assert.equal(h2.reqs('session/set_config_option').length, 0, 'as in v1: no codex mode reads as manual')
  assert.equal(h2.reqs('session/set_mode').length, 0)
})

test('auto-allow, codex: grouped values (permission profiles listed) still find Auto review', async () => {
  const grouped = (v) => [{
    configId: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: v.mode,
    options: [
      { groupId: 'sandbox-modes', name: 'Sandbox Modes', options: codexOptions(v)[0].options },
      { groupId: 'permission-profiles', name: 'Permission Profiles', options: [{ value: 'permission-profile:x', name: 'Team' }] }
    ]
  }]
  const h = await adapter({ options: grouped, state: { mode: 'read-only' } })
  const w = world('codex', h, { autoAllow: true })
  await open(h, w)
  await m.applyAutoAllow(w.mgr, w.s, w.conn)
  assert.equal(h.reqs('session/set_config_option').at(-1).params.value, 'agent')
})

test('auto-allow: picking the mode option later keeps autoAllow and the saved pick in step', async () => {
  /** @type {[string, (v: any) => any[], [string, boolean][]][]} */
  const cases = [
    ['claude-code', claudeOptions, [['default', false], ['acceptEdits', true], ['plan', true], ['auto', true]]],
    ['codex', codexOptions, [['read-only', true], ['agent', true]]]
  ]
  for (const [kind, options, picks] of cases) {
    const h = await adapter({ options, state: { mode: kind === 'codex' ? 'agent' : 'auto', model: 'opus', fast: false } })
    const w = world(kind, h, { autoAllow: true })
    await open(h, w)
    for (const [value, autoAllow] of picks) {
      await m.setConfigOption(w.mgr, 'g1', 'mode', value)
      assert.equal(w.s.info.modeId, value, `${kind}: ${value} is the saved pick`)
      assert.equal(w.s.info.autoAllow, autoAllow, `${kind}: ${value} → autoAllow ${autoAllow}`)
      assert.equal(w.s.info.configValues.mode, value)
    }
    assert.equal(h.reqs('session/set_mode').length, 0)
    // The next start restores the pick, not the derivation.
    const before = h.reqs('session/set_config_option').length
    await m.applyAutoAllow(w.mgr, w.s, w.conn)
    assert.equal(h.reqs('session/set_config_option').length, before, `${kind}: already on the pick`)
  }
})

test('no modes on v2: setMode is refused without a request; a mode picker is never fed', async () => {
  const h = await adapter()
  assert.equal(h.protocol.capabilities.modes, false)
  await assert.rejects(h.protocol.setMode('s1', 'auto'), /no modes/)
  assert.equal(h.reqs('session/set_mode').length, 0)
  assert.equal(m.versionHasModes(2), false)
  assert.equal(m.versionHasModes(1), true)
  // A modeless session shows the mode option with the others, minus the
  // blanket ones; a session with modes leaves it to its mode group.
  const opts = m.normalizeConfigOptions(m.v1ConfigOptions(claudeOptions({ mode: 'auto', model: 'opus', fast: false })))
  const shown = m.shownConfigOptions(opts, true, 'claude-code')
  assert.deepEqual(shown.find((o) => o.id === 'mode').options.map((o) => o.value), ['default', 'acceptEdits', 'plan', 'auto'])
  assert.deepEqual(m.shownConfigOptions(opts, false, 'claude-code').map((o) => o.id), ['model', 'fast'])
})

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

const ALLOW = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
]
const ask = (h, id, params) =>
  h.feed({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: 's1', options: ALLOW, ...params } })
const answerOf = (h, id) => h.sent().find((f) => f.id === id && !f.method)

test('permission, tool_call subject: applied to the stored call first, then asked with its title', async () => {
  const h = await adapter()
  ask(h, 'p1', {
    title: 'Run command?',
    description: 'Reason: it writes outside the workspace',
    subject: { type: 'tool_call', toolCall: { toolCallId: 't1', name: 'Bash', title: 'rm -rf build', kind: 'execute', status: 'pending', content: [{ type: 'content', content: { type: 'text', text: 'rm -rf build' } }] } }
  })
  await tick()
  await tick()
  assert.deepEqual(h.events[0].event, {
    type: 'tool_upsert',
    toolCallId: 't1',
    title: 'rm -rf build',
    kind: 'execute',
    status: 'pending',
    content: [{ type: 'content', content: { type: 'text', text: 'rm -rf build' } }]
  })
  const { signal, ...req } = h.permissions[0]
  assert.ok(signal instanceof AbortSignal)
  assert.deepEqual(req, {
    sessionId: 's1',
    title: 'Run command?',
    description: 'Reason: it writes outside the workspace',
    subject: { type: 'tool_call', toolCallId: 't1', title: 'rm -rf build', name: 'Bash' },
    modeless: true,
    options: ALLOW
  })
  assert.equal(m.permissionDetail(h.permissions[0]), 'rm -rf build\nReason: it writes outside the workspace')
  assert.deepEqual(answerOf(h, 'p1').result, { outcome: { outcome: 'cancelled' } })
})

test('permission, command subject: the command and its cwd are shown; no subject: the title alone', async () => {
  const h = await adapter({ answer: () => ({ outcome: 'selected', optionId: 'allow' }) })
  ask(h, 'p1', { title: 'Run make?', subject: { type: 'command', command: 'make test', cwd: '/w/app', toolCallId: 't2' } })
  ask(h, 'p2', { title: 'Allow network access?' })
  ask(h, 'p3', { subject: { type: '_vendor', x: 1 } })
  ask(h, 'p4', { title: 'no options', options: [] })
  await tick()
  await tick()
  assert.equal(h.events.length, 0, 'a command subject touches no tool call')
  const [cmd, none, vendor] = h.permissions
  assert.deepEqual(cmd.subject, { type: 'command', command: 'make test', cwd: '/w/app' })
  assert.equal(m.permissionDetail(cmd), '$ make test\nin /w/app')
  assert.equal(none.subject, undefined)
  assert.equal(m.permissionDetail(none), undefined)
  assert.equal(vendor.title, undefined, 'an unknown subject is no subject')
  assert.equal(vendor.subject, undefined)
  assert.equal(h.permissions.length, 3, 'a request with no option is never shown')
  assert.deepEqual(answerOf(h, 'p1').result, { outcome: { outcome: 'selected', optionId: 'allow' } })
  assert.deepEqual(answerOf(h, 'p4').result, { outcome: { outcome: 'cancelled' } })
})

test('permission: $/cancel_request closes the prompt and answers it cancelled; so does the connection closing', async () => {
  const h = await adapter({ answer: (req) => new Promise((resolve) => req.signal.addEventListener('abort', () => resolve({ outcome: 'selected', optionId: 'allow' }))) })
  ask(h, 7, { title: 'one' })
  ask(h, 'eight', { title: 'two' })
  await tick()
  await tick()
  h.feed({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: 7 } })
  await tick()
  await tick()
  // Withdrawn: `cancelled`, whatever the user's side resolved with after.
  assert.deepEqual(answerOf(h, 7).result, { outcome: { outcome: 'cancelled' } })
  assert.equal(answerOf(h, 'eight'), undefined)
  h.protocol.close(new Error('agent process exited'))
  await tick()
  await tick()
  assert.deepEqual(answerOf(h, 'eight').result, { outcome: { outcome: 'cancelled' } })
})

test('permission, manager: a withdrawn prompt settles as cancelled and stops awaiting', async () => {
  const w = world('claude-code', undefined, { autoAllow: false })
  const ctl = new AbortController()
  const answer = m.onPermission(w.mgr, { sessionId: 's1', title: 'Run make?', subject: { type: 'command', command: 'make', cwd: '/w' }, modeless: true, signal: ctl.signal, options: ALLOW })
  const card = w.s.entries.at(-1)
  assert.equal(card.kind, 'permission')
  assert.equal(card.detail, '$ make\nin /w')
  assert.equal(w.s.pendingPermissions.size, 1)
  ctl.abort()
  assert.deepEqual(await answer, { outcome: 'cancelled' })
  assert.equal(w.s.pendingPermissions.size, 0)
  assert.equal(w.s.entries.at(-1).chosen, 'cancelled')
  assert.deepEqual(w.emitted.filter((e) => e.name === 'session.awaiting').map((e) => e.payload.awaiting), [true, false])
})

test('permission, manager: gurt\'s own tools are allowed by the tool name a v2 subject carries', () => {
  // claude-agent-acp titles the prompt with the tool's heading; the call's
  // `name` is the raw MCP tool name either way.
  const w = world('claude-code', undefined, { autoAllow: false })
  w.s.configOptions = m.normalizeConfigOptions(m.v1ConfigOptions(claudeOptions({ mode: 'default', model: 'opus', fast: false })))
  const answer = m.onPermission(w.mgr, { sessionId: 's1', title: 'Use tool?', subject: { type: 'tool_call', toolCallId: 't1', name: 'mcp__gurt__complete' }, modeless: true, options: ALLOW })
  assert.deepEqual(answer, { outcome: 'selected', optionId: 'allow' })
  assert.equal(w.s.entries.length, 0)
})

test('permission, manager: auto-allow with nothing to put the agent in — gurt answers allow itself', () => {
  // A kind without a mode-like option (or an agent not offering it).
  const w = world('claude-code', undefined, { autoAllow: true })
  w.s.configOptions = []
  const req = { sessionId: 's1', title: 'Run make?', modeless: true, options: ALLOW }
  assert.deepEqual(m.onPermission(w.mgr, req), { outcome: 'selected', optionId: 'allow' })
  assert.equal(w.s.entries.length, 0)
  // Manual: asked. With the mode option there: the agent's mode decides, so
  // what it still asks is asked. And never for a v1 session.
  w.s.info.autoAllow = false
  assert.ok(m.onPermission(w.mgr, req) instanceof Promise)
  w.s.info.autoAllow = true
  w.s.configOptions = m.normalizeConfigOptions(m.v1ConfigOptions(claudeOptions({ mode: 'auto', model: 'opus', fast: false })))
  assert.ok(m.onPermission(w.mgr, req) instanceof Promise)
  w.s.configOptions = []
  assert.ok(m.onPermission(w.mgr, { ...req, modeless: undefined }) instanceof Promise)
})

// ---------------------------------------------------------------------------
// Patch semantics
// ---------------------------------------------------------------------------

test('usage: cost omitted is unchanged, null clears it; _meta is handed up as a patch', async () => {
  const h = await adapter()
  const usage = (extra) => h.update({ sessionUpdate: 'usage_update', used: 1, size: 10, ...extra })
  usage({ cost: { amount: 0.5, currency: 'USD' } })
  usage({ _meta: { '_claude/model': 'opus' } })
  usage({ cost: null, _meta: { '_claude/rateLimit': null } })
  usage({ cost: 'junk', _meta: null })
  await tick()
  assert.deepEqual(h.events.map((e) => e.event), [
    { type: 'usage', used: 1, size: 10, metaPatch: true, cost: { amount: 0.5, currency: 'USD' } },
    { type: 'usage', used: 1, size: 10, meta: { '_claude/model': 'opus' }, metaPatch: true, cost: { amount: 0.5, currency: 'USD' } },
    { type: 'usage', used: 1, size: 10, meta: { '_claude/rateLimit': null }, metaPatch: true },
    { type: 'usage', used: 1, size: 10, meta: null, metaPatch: true }
  ])
})

const LIMIT = (over) => ({
  status: 'allowed',
  resetsAt: 1792673400,
  rateLimitType: 'five_hour',
  utilization: 0.4,
  overageStatus: 'rejected',
  unifiedWindows: { five_hour: { utilization: 0.4, resets_at: 1792673400 }, seven_day: { utilization: 0.2 } },
  ...over
})

test('claude rate limit, v2: a partial patch keeps the state, a new event merges over it, null clears it', () => {
  const u = m.claudeUsageMeta
  const empty = { windows: [] }
  const first = u({ '_claude/rateLimit': LIMIT() }, empty)
  assert.deepEqual(first.windows.map((w) => w.id), ['five_hour', 'seven_day'])
  assert.equal(first.rejected, false)
  assert.equal(first.overage, false)
  // A patch without the key — or no `_meta` at all — is the same state.
  assert.equal(u({ '_claude/model': 'opus' }, first), first)
  assert.equal(u(undefined, first), first)
  // One window's event keeps the other window.
  const one = u({ '_claude/rateLimit': { rateLimitType: 'seven_day', utilization: 0.9, status: 'rejected', resetsAt: 1792700000 } }, first)
  assert.deepEqual(one.windows.map((w) => [w.id, w.utilization]), [['five_hour', 40], ['seven_day', 90]])
  assert.equal(one.rejected, true)
  assert.equal(one.rejectedUntil, new Date(1792700000 * 1000).toISOString())
  // A report that says nothing about the refusal neither clears nor moves it.
  const quiet = u({ '_claude/rateLimit': { unifiedWindows: { five_hour: { utilization: 0.5 } } } }, one)
  assert.equal(quiet.rejected, true)
  assert.equal(quiet.rejectedUntil, one.rejectedUntil)
  assert.equal(quiet.overage, false)
  assert.equal(quiet.windows.find((w) => w.id === 'five_hour').utilization, 50)
  // An allowed status is the account accepting again.
  const allowed = u({ '_claude/rateLimit': { status: 'allowed' } }, quiet)
  assert.equal(allowed.rejected, false)
  assert.equal(allowed.rejectedUntil, undefined)
  // `null` clears: the key, or the whole `_meta`.
  assert.deepEqual(u({ '_claude/rateLimit': null }, one), empty)
  assert.deepEqual(u(null, one), empty)
  // v1 is untouched: each report stands alone.
  assert.deepEqual(u({ '_claude/model': 'opus' }), { windows: [] })
  assert.equal(u({ '_claude/rateLimit': LIMIT({ status: 'rejected' }) }).rejected, true)
})

test('claude rate limit, manager: patches merge per session; only news sets turnRejected or reaches the plan store', () => {
  const w = world('claude-code')
  w.s.busy = true
  const on = (ev) => m.onAgentEvent(w.mgr, 's1', { type: 'usage', used: 1, size: 10, metaPatch: true, ...ev })
  const plan = () => w.emitted.filter((e) => e.name === 'agent.planUsage').map((e) => e.payload)
  on({ meta: { '_claude/rateLimit': LIMIT({ status: 'rejected' }) } })
  assert.equal(w.s.turnRejected, true)
  assert.equal(plan().length, 1)
  assert.equal(plan()[0].rejected, true)
  // The next turn: a usage report carrying only the model is not a refusal.
  w.s.turnRejected = false
  on({ meta: { '_claude/model': 'opus' } })
  on({})
  assert.equal(w.s.turnRejected, false, 'a partial patch does not set turnRejected')
  assert.equal(plan().length, 1, 'nor tells the plan store anything')
  assert.equal(w.s.planState.rejected, true, 'nor clears what is known')
  // A new event for one window keeps the other in the store's view.
  on({ meta: { '_claude/rateLimit': { rateLimitType: 'five_hour', utilization: 0.1, status: 'allowed' } } })
  assert.deepEqual(plan().at(-1).windows.map((w) => w.id), ['five_hour', 'seven_day'])
  assert.equal(plan().at(-1).rejected, false)
  // `null` clears the session's state.
  on({ meta: { '_claude/rateLimit': null } })
  assert.deepEqual(w.s.planState, { windows: [] })
  assert.equal(plan().length, 2, 'an empty state says nothing to the store')
  // v1 (no metaPatch) is as before and keeps no state.
  const v1 = world('claude-code')
  v1.s.busy = true
  m.onAgentEvent(v1.mgr, 's1', { type: 'usage', used: 1, size: 10, meta: { '_claude/rateLimit': LIMIT({ status: 'rejected' }) } })
  assert.equal(v1.s.turnRejected, true)
  assert.equal(v1.s.planState, undefined)
})

test('claude rate limit, manager: a refusal kept from an earlier turn does not mark a later one (F1)', () => {
  const w = world('claude-code')
  w.s.busy = true
  const on = (meta) => m.onAgentEvent(w.mgr, 's1', { type: 'usage', used: 1, size: 10, metaPatch: true, meta })
  on({ '_claude/rateLimit': LIMIT({ status: 'rejected' }) })
  assert.equal(w.s.turnRejected, true)
  // Next turn: only a window's utilization changes, no status.
  w.s.turnRejected = false
  on({ '_claude/rateLimit': { unifiedWindows: { five_hour: { utilization: 0.9 } } } })
  assert.equal(w.s.planState.rejected, true, 'the refusal is still known')
  assert.equal(w.s.planState.windows.find((x) => x.id === 'five_hour').utilization, 90)
  assert.equal(w.s.turnRejected, false, 'but this report did not state it')
  // A report that does state it marks the turn.
  on({ '_claude/rateLimit': { status: 'rejected' } })
  assert.equal(w.s.turnRejected, true)
})

test('claude rate limit, manager: null withdraws what the session told the plan store (F2)', () => {
  const w = world('claude-code')
  const on = (meta) => m.onAgentEvent(w.mgr, 's1', { type: 'usage', used: 1, size: 10, metaPatch: true, meta })
  on({ '_claude/rateLimit': LIMIT({ status: 'rejected' }) })
  const said = w.emitted.filter((e) => e.name === 'agent.planUsage').at(-1).payload
  on(null)
  const cleared = w.emitted.filter((e) => e.name === 'agent.planUsageCleared')
  assert.equal(cleared.length, 1)
  assert.deepEqual(cleared[0].payload, said)
  // Clearing what is already clear says nothing.
  on({ '_claude/rateLimit': null })
  assert.equal(w.emitted.filter((e) => e.name === 'agent.planUsageCleared').length, 1)
})

test('claude rate limit, v2: a partial window or a repeated refusal keeps the reset already known (F3)', () => {
  const u = m.claudeUsageMeta
  const first = u({ '_claude/rateLimit': LIMIT({ status: 'rejected' }) }, { windows: [] })
  const reset = first.windows.find((x) => x.id === 'five_hour').resetsAt
  assert.ok(reset)
  assert.ok(first.rejectedUntil)
  const partial = u({ '_claude/rateLimit': { unifiedWindows: { five_hour: { utilization: 0.6 } } } }, first)
  const five = partial.windows.find((x) => x.id === 'five_hour')
  assert.equal(five.utilization, 60)
  assert.equal(five.resetsAt, reset, 'the window keeps its known reset')
  const again = u({ '_claude/rateLimit': { status: 'rejected' } }, partial)
  assert.equal(again.rejected, true)
  assert.equal(again.rejectedUntil, first.rejectedUntil, 'a repeated refusal keeps its known reset')
  // A refusal after an accept names no reset it could keep.
  const ok = u({ '_claude/rateLimit': { status: 'allowed' } }, again)
  assert.equal(u({ '_claude/rateLimit': { status: 'rejected' } }, ok).rejectedUntil, undefined)
  // And a new reset replaces the old one.
  const later = u({ '_claude/rateLimit': { status: 'rejected', resetsAt: 1792800000 } }, again)
  assert.equal(later.rejectedUntil, new Date(1792800000 * 1000).toISOString())
})

test('compaction: status is a patch field; a change of status is reported once, and shown when it ends', async () => {
  const h = await adapter()
  const c = (extra) => h.update({ sessionUpdate: 'compaction_update', compactionId: 'c1', ...extra })
  c({ status: 'in_progress' })
  c({ summary: [{ type: 'text', text: 'so far' }] })
  c({ status: 'in_progress' })
  c({ status: 'completed', _meta: null })
  h.update({ sessionUpdate: 'compaction_update', compactionId: 'c2', status: 'failed', error: 'too big' })
  await tick()
  assert.deepEqual(h.events.map((e) => e.event), [
    { type: 'compaction', compactionId: 'c1', status: 'in_progress' },
    { type: 'other' },
    { type: 'other' },
    { type: 'compaction', compactionId: 'c1', status: 'completed' },
    { type: 'compaction', compactionId: 'c2', status: 'failed' }
  ])
  const w = world('claude-code')
  for (const e of h.events) m.onAgentEvent(w.mgr, 's1', e.event)
  assert.deepEqual(w.pushed.map((e) => e.text), ['context compacted', 'context compaction failed'])
})

// ---------------------------------------------------------------------------
// mcpServers
// ---------------------------------------------------------------------------

test('mcpServers: every entry carries a type, names are unique, a stdio command is absolute', async () => {
  const gurt = { type: 'http', name: 'gurt', url: 'http://h/mcp', headers: [] }
  assert.deepEqual(
    m.mcpServers([
      gurt,
      { type: 'http', name: 'gurt', url: 'http://other' },
      { name: 'untyped', url: 'http://x' },
      { type: 'stdio', name: 'rel', command: 'node', args: [] },
      { type: 'stdio', name: 'abs', command: '/usr/bin/node', args: [] },
      null
    ]),
    [gurt, { type: 'stdio', name: 'abs', command: '/usr/bin/node', args: [] }]
  )
  const h = await adapter()
  await h.protocol.newSession({ cwd: '/w', mcpServers: [gurt, gurt] })
  assert.deepEqual(h.reqs('session/new')[0].params.mcpServers, [gurt])
  await h.protocol.resumeSession('s1', { cwd: '/w', mcpServers: [] })
  assert.deepEqual(h.reqs('session/resume')[0].params.mcpServers, [])
})
