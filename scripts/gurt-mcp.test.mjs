// Pure-node test for the `gurt` host MCP server: the turn contract (§7.1 of
// docs/requirements-turn-contract.md), the per-role tool set (§4 of
// docs/requirements-repo-mounts.md) and the mount table in the instructions.
// No docker, no electron: it bundles the
// server with esbuild and drives it over real HTTP with MCP JSON-RPC. Harness
// style of scripts/session-log.test.mjs.
//
//   node scripts/gurt-mcp.test.mjs
import { test, after } from 'node:test'
import { bundle } from './lib/bundle.mjs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(os.tmpdir(), `gurt-mcp-${process.pid}.mjs`)
const S = (rel) => JSON.stringify(path.join(ROOT, rel))

await bundle({
  stdin: {
    contents: `export { ensureDraftTask, cloneDir, branchFor } from ${S('src/main/store.ts')}
    export { buildGurtHttpServer, instructionsFor } from ${S('src/main/mcp/gurtServer.ts')}`,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  outfile
})

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-mcp-branches-'))
process.env.GURT_ROOT = root
const { buildGurtHttpServer, instructionsFor, ensureDraftTask, cloneDir, branchFor } = await import(pathToFileURL(outfile).href)

const TOKEN = 'test-token'
/** Payloads the host callbacks received — the machine-readable outcomes. */
const received = []
const drafted = []
const updated = []
/** Whatever the next `create_session` should do: return a draft, or throw the
 *  way a host-side rule (role gating, unknown repo) does. */
/** What the host callback answers with — a draft, or the rejection it throws.
 *  @type {{ sessionId: string, title: string } | Error} */
let draftResult = { sessionId: 'sess-1', title: 'fix review findings' }

/** One server per role, all on the same token — a session's role is fixed, so
 *  each is exactly what one session would be handed. */
const servers = {}
const ports = {}
for (const role of ['executor', 'researcher', 'inspector']) {
  const server = buildGurtHttpServer(TOKEN, {
    role,
    // Stands in for the session manager's host-side rule: a repo it does not
    // write is refused by throwing, which the tool turns into `isError`.
    onComplete: (p) => {
      if (p.repos?.some((r) => r.repo === 'nope')) throw new Error('repo "nope" is not mounted for write')
      received.push(p)
    },
    onCreateSession: async (req) => {
      if (req.branch !== undefined) await ensureDraftTask('ws', req.task, req.branch)
      drafted.push({ role, req })
      if (draftResult instanceof Error) throw draftResult
      return draftResult
    },
    // Stand-ins for the host's own-draft rule: only `sess-1` is this
    // session's, the rest is refused the way the session manager refuses it.
    onUpdateSession: async (sessionId, upd) => {
      if (upd.branch !== undefined) await ensureDraftTask('ws', upd.task ?? 'short', upd.branch)
      updated.push({ role, sessionId, upd })
      if (sessionId !== 'sess-1') throw new Error(`"${sessionId}" is not a session you drafted`)
      return { sessionId, title: upd.title ?? 'fix review findings', state: 'draft' }
    },
    onListDrafts: () => [{ sessionId: 'sess-1', title: 'fix review findings', state: 'draft' }]
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  servers[role] = server
  ports[role] = server.address().port
}

const url = (role, token = TOKEN) => `http://127.0.0.1:${ports[role]}/mcp/${token}`

/**
 * POST one JSON-RPC message; returns { status, body }.
 * @param {unknown} message
 * @param {{ role?: string, token?: string, method?: string }} [opts]
 */
async function post(message, { role = 'executor', token, method = 'POST' } = {}) {
  const res = await fetch(url(role, token), {
    method,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    },
    body: method === 'GET' ? undefined : JSON.stringify(message)
  })
  const text = await res.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = text
  }
  return { status: res.status, body }
}

let id = 0
/** Call a tool; returns { isError, text }. */
async function call(name, args, role = 'executor') {
  const { body } = await post(
    { jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } },
    { role }
  )
  return { isError: body.result?.isError === true, text: body.result?.content?.[0]?.text ?? '' }
}
const complete = (args) => call('complete', args, 'executor')

/** tools/list for one role, as name → tool. */
async function tools(role) {
  const { body } = await post({ jsonrpc: '2.0', id: ++id, method: 'tools/list', params: {} }, { role })
  return Object.fromEntries(body.result.tools.map((t) => [t.name, t]))
}

// --- tools/list: exactly `complete`, with a real (non-empty, strict) schema ---
test('tools/list', async () => {
  const executorTools = await tools('executor')
  assert.deepEqual(Object.keys(executorTools), ['complete'], 'executor gets exactly `complete`')
  const schema = executorTools.complete.inputSchema
  assert.equal(schema.additionalProperties, false, 'input schema rejects unknown keys')
  assert.deepEqual(
    Object.keys(schema.properties).sort(),
    ['commit', 'notes', 'outcome', 'pr', 'reason', 'repos', 'version'],
    'input schema advertises the proposal fields'
  )
})

// --- valid changes call → callback gets the payload, result not an error ----
test('valid changes', async () => {
  const before = received.length
  const ok = await complete({ version: 1, outcome: 'changes', commit: { subject: 'do the thing' } })
  assert.equal(ok.isError, false, 'valid changes call is not an error')
  assert.equal(received.length, before + 1, 'valid call fired the callback exactly once')
  assert.deepEqual(received[received.length - 1], {
    version: 1,
    outcome: 'changes',
    commit: { subject: 'do the thing' }
  })
})

// valid no_changes and blocked (+ optional pr on changes) also succeed --------
test('valid no_changes / blocked / changes+pr', async () => {
  assert.equal((await complete({ version: 1, outcome: 'no_changes' })).isError, false)
  assert.equal(
    (await complete({ version: 1, outcome: 'blocked', reason: 'missing credentials' })).isError,
    false
  )
  assert.equal(
    (
      await complete({
        version: 1,
        outcome: 'changes',
        commit: { subject: 's', body: 'b' },
        pr: { title: 't' }
      })
    ).isError,
    false
  )
})

// --- per-repo proposals (repo-mounts §3) ------------------------------------
test('per-repo proposals', async () => {
  const before = received.length
  const ok = await complete({
    version: 1,
    outcome: 'changes',
    repos: [
      { repo: 'alpha', commit: { subject: 'alpha: do it' } },
      { repo: 'beta', commit: { subject: 'beta: follow' }, pr: { title: 'beta pr' } }
    ]
  })
  assert.equal(ok.isError, false, 'repos alone satisfy "changes"')
  assert.equal(received.length, before + 1)
  assert.deepEqual(received.at(-1).repos.map((r) => r.repo), ['alpha', 'beta'])
  const both = await complete({
    version: 1,
    outcome: 'changes',
    commit: { subject: 'shared' },
    repos: [{ repo: 'alpha', commit: { subject: 'own' } }]
  })
  assert.equal(both.isError, false, 'a shared commit and per-repo entries may go together')
  const refused = await complete({
    version: 1,
    outcome: 'changes',
    repos: [{ repo: 'nope', commit: { subject: 's' } }]
  })
  assert.equal(refused.isError, true, 'a host-side refusal is an isError result')
  assert.match(refused.text, /not mounted for write/, 'carrying the host message')
  assert.equal(received.length, before + 2, 'the refused call recorded nothing')
})

// --- invalid calls: isError, and the callback never fires -------------------
test('invalid calls rejected, callback untouched', async () => {
  const guard = received.length
  const rejects = [
    ['changes without commit', { version: 1, outcome: 'changes' }],
    ['blocked without reason', { version: 1, outcome: 'blocked' }],
    ['commit outside changes', { version: 1, outcome: 'no_changes', commit: { subject: 's' } }],
    ['reason outside blocked', { version: 1, outcome: 'no_changes', reason: 'x' }],
    ['unknown top-level key', { version: 1, outcome: 'no_changes', bogus: 1 }],
    ['wrong version literal', { version: 2, outcome: 'no_changes' }],
    ['multi-line subject', { version: 1, outcome: 'changes', commit: { subject: 'a\nb' } }],
    ['over-long subject', { version: 1, outcome: 'changes', commit: { subject: 'x'.repeat(121) } }],
    ['repos outside changes', { version: 1, outcome: 'no_changes', repos: [{ repo: 'a', commit: { subject: 's' } }] }],
    ['empty repos', { version: 1, outcome: 'changes', repos: [] }],
    ['repo entry without commit', { version: 1, outcome: 'changes', repos: [{ repo: 'a' }] }]
  ]
  for (const [label, args] of rejects) {
    const r = await complete(args)
    assert.equal(r.isError, true, `${label} → isError`)
  }
  assert.equal(received.length, guard, 'no rejected call reached the host callback')
})

// --- per-role tool sets (repo-mounts §4) ------------------------------------
test('per-role tool sets', async () => {
  const researcherTools = await tools('researcher')
  assert.deepEqual(
    Object.keys(researcherTools),
    ['create_session', 'list_drafts', 'update_session'],
    'a researcher drafts, lists and edits its drafts, and has NO complete'
  )
  // No admin hooks wired here: an inspector's server is the drafting tools alone.
  const inspectorTools = await tools('inspector')
  assert.deepEqual(
    Object.keys(inspectorTools),
    ['create_session', 'list_drafts', 'update_session'],
    'an inspector gets the drafting tools and NO complete'
  )
  // The offered `role` is narrowed per spawner, in the schema itself.
  assert.deepEqual(
    researcherTools.create_session.inputSchema.properties.role.enum,
    ['executor', 'researcher'],
    'a researcher may draft executors and researchers'
  )
  assert.deepEqual(
    inspectorTools.create_session.inputSchema.properties.role.enum,
    ['operator'],
    'an inspector may draft the operator only'
  )
  for (const [role, t] of Object.entries({ researcher: researcherTools, inspector: inspectorTools })) {
    const props = t.create_session.inputSchema.properties
    assert.ok('task' in props, `${role} may aim a draft at another task`)
    // Repos come with their mode, and the mode is required: the agent states
    // how each repo is mounted, the way a user does.
    const item = props.repos.items
    assert.deepEqual(Object.keys(item.properties).sort(), ['mode', 'name'], `${role}: repos are { name, mode }`)
    assert.deepEqual(item.required.sort(), ['mode', 'name'], `${role}: both required`)
    assert.deepEqual(item.properties.mode.enum, ['write', 'read-locked', 'read'], `${role}: the three modes`)
    // The env rule is carried by the schema, not by a warning the agent has
    // to remember.
    assert.match(
      props.env.description,
      /target repo's own default environment/,
      `${role}: \`env\` documents the repo-based default, not the caller's env`
    )
    assert.equal(props.confirmNonDefaultEnv.type, 'boolean', `${role}: a non-default container takes an explicit confirmation`)
    assert.ok(
      !(t.create_session.inputSchema.required ?? []).includes('confirmNonDefaultEnv'),
      `${role}: which is optional — the common case names no env at all`
    )
  }
})

// --- the mount table rides the instructions ---------------------------------
test('instructions state each repo and its mode', () => {
  const text = instructionsFor('executor', [
    { repo: 'alpha', mode: 'write' },
    { repo: 'beta', mode: 'read-locked' },
    { repo: 'gamma', mode: 'read' }
  ])
  assert.match(text, /\/workspaces\/alpha — writable/)
  assert.match(text, /\/workspaces\/beta — read-only — the working tree does not move/)
  assert.match(text, /\/workspaces\/gamma — read-only — other sessions may change it/)
  assert.doesNotMatch(text, /`repos`/, 'one writable repo: no per-repo rule to explain')
  const multi = instructionsFor('executor', [
    { repo: 'alpha', mode: 'write' },
    { repo: 'beta', mode: 'write' }
  ])
  assert.match(multi, /its own commit in\n`complete`'s `repos`/, 'several writable repos: the per-repo rule is stated')
  assert.match(instructionsFor('researcher', []), /No repository is mounted/)
  for (const role of ['executor', 'researcher', 'operator'])
    assert.match(instructionsFor(role, []), /\/workspaces\/artifacts is this scope's shared scratch directory/, `${role}: the artifacts dir is stated`)
  assert.doesNotMatch(instructionsFor('researcher', []), /mounted read-only and you/, 'the role text claims nothing about mounts')
})

// --- create_session: valid call reaches the host, result names the draft ----
test('create_session', async () => {
  const draftedBefore = drafted.length
  const spawn = await call(
    'create_session',
    { role: 'researcher', repos: [{ name: 'alpha', mode: 'read-locked' }], prompt: 'review the changes', title: 'review' },
    'researcher'
  )
  assert.equal(spawn.isError, false, 'valid create_session is not an error')
  assert.equal(drafted.length, draftedBefore + 1, 'it reached the host exactly once')
  assert.deepEqual(drafted[drafted.length - 1].req, {
    role: 'researcher',
    repos: ['alpha'],
    repoModes: { alpha: 'read-locked' },
    prompt: 'review the changes',
    title: 'review'
  }, 'the { name, mode } list reaches the host as names + modes')
  assert.match(spawn.text, /sess-1/, 'the result carries the draft id')
  assert.match(spawn.text, /launch/, 'the result says the user still has to launch it')

  const crossSpawn = await call(
    'create_session',
    { role: 'executor', repos: [{ name: 'alpha', mode: 'write' }, { name: 'beta', mode: 'write' }], prompt: 'p', task: 'spinoff' },
    'researcher'
  )
  assert.equal(crossSpawn.isError, false, 'a cross-task spawn of several repos is not an error')
  assert.equal(drafted[drafted.length - 1].req.task, 'spinoff', 'the task name reaches the host')
  assert.match(crossSpawn.text, /in task "spinoff"/, 'the result names the target task')

  const op = await call('create_session', { role: 'operator', repos: [], prompt: 'add the env' }, 'inspector')
  assert.equal(op.isError, false, 'an inspector drafts a repo-less operator')
})

// --- names an agent gives: short, and capped below the user's own limit ----
test('create_session: short task names and titles', async () => {
  const props = (await tools('researcher')).create_session.inputSchema.properties
  assert.match(props.task.description, /2–4 words, kebab-case/, 'the task field says what a good name is')
  assert.match(props.task.description, /"csv-export"/)
  assert.equal(props.task.maxLength, 40, 'an agent-given task name is capped at 40')
  assert.match(props.title.description, /2–5 words/, 'so does the title')
  assert.equal(props.title.maxLength, 48, 'an agent-given title is capped at 48')
  for (const role of ['researcher', 'inspector'])
    assert.match(instructionsFor(role, []), /short: 2–4 words, kebab-case/, `${role}: told to name new tasks short`)

  const before = drafted.length
  const atLimit = await call(
    'create_session',
    { role: 'executor', repos: [], prompt: 'p', task: 'x'.repeat(40), title: 'y'.repeat(48) },
    'researcher'
  )
  assert.equal(atLimit.isError, false, 'names at the cap are taken')
  const long = await call(
    'create_session',
    { role: 'executor', repos: [], prompt: 'p', task: 'x'.repeat(41), title: 'y'.repeat(49) },
    'researcher'
  )
  assert.equal(long.isError, true, 'an over-long task name and title are refused')
  assert.match(long.text, /task name is too long \(at most 40 characters\): use 2–4 kebab-case words/, 'with a message the agent can act on')
  assert.match(long.text, /title is too long \(at most 48 characters\)/)
  assert.equal(drafted.length, before + 1, 'the refused call never reached the host')
})

// --- create_session rejections ---------------------------------------------
test('tool gating per role', async () => {
  const spawnGuard = drafted.length
  /** @type {[label: string, args: object, role: string][]} */
  const badSpawns = [
    ['role an inspector may not draft', { role: 'executor', repos: [], prompt: 'p' }, 'inspector'],
    ['role a researcher may not draft', { role: 'operator', repos: [], prompt: 'p' }, 'researcher'],
    ['a role that does not exist', { role: 'reviewer', repos: [], prompt: 'p' }, 'researcher'],
    ['a repo without a mode', { role: 'executor', repos: [{ name: 'a' }], prompt: 'p' }, 'researcher'],
    ['a bare repo name', { role: 'executor', repos: ['a'], prompt: 'p' }, 'researcher'],
    ['an unknown mode', { role: 'executor', repos: [{ name: 'a', mode: 'rw' }], prompt: 'p' }, 'researcher'],
    ['empty prompt', { role: 'executor', repos: [], prompt: '' }, 'researcher'],
    ['unknown key', { role: 'executor', repos: [], prompt: 'p', bogus: 1 }, 'researcher']
  ]
  for (const [label, args, role] of badSpawns) {
    const r = await call('create_session', args, role)
    assert.equal(r.isError, true, `${label} → isError`)
  }
  assert.equal(drafted.length, spawnGuard, 'no rejected spawn reached the host callback')

  // A host-side rule (unknown repo, role gating in the session manager) reads
  // like a schema failure to the agent: isError + the message, not a crash.
  draftResult = new Error('repo "nope" is not registered in "w"')
  const hostReject = await call(
    'create_session',
    { role: 'executor', repos: [{ name: 'nope', mode: 'write' }], prompt: 'p' },
    'researcher'
  )
  assert.equal(hostReject.isError, true, 'a host-side rejection is an isError result')
  assert.match(hostReject.text, /not registered/, 'and carries the host message')
  draftResult = { sessionId: 'sess-1', title: 'fix review findings' }

  // The executor has no create_session at all — calling it is an error, and it
  // never reaches the host.
  const notOffered = await call('create_session', { role: 'executor', repos: [], prompt: 'p' })
  assert.equal(notOffered.isError, true, 'an executor cannot spawn')
  // …and neither role without the contract can report a proposal.
  const noComplete = await call('complete', { version: 1, outcome: 'no_changes' }, 'researcher')
  assert.equal(noComplete.isError, true, 'a researcher has no `complete` tool')
})

// --- update_session / list_drafts: the way back to a draft -----------------
test('update_session', async () => {
  const t = await tools('researcher')
  const schema = t.update_session.inputSchema
  assert.deepEqual(schema.required, ['session'], 'only the draft id is required — every field is optional')
  assert.equal(schema.additionalProperties, false, 'unknown keys are rejected')
  assert.match(schema.properties.task.description, /NEW id/, 'a cross-task role may move the draft, and is told the id changes')
  assert.match(schema.properties.task.description, /2–4 words, kebab-case/, 'and how to name a new task')
  assert.equal(schema.properties.task.maxLength, 40)
  assert.equal(schema.properties.title.maxLength, 48, 'the title keeps its cap when edited')
  assert.deepEqual(schema.properties.role.enum, ['executor', 'researcher'], 'the role stays narrowed per spawner')
  assert.deepEqual(
    (await tools('inspector')).update_session.inputSchema.properties.role.enum,
    ['operator'],
    'an inspector can only keep its draft an operator'
  )
  assert.match(schema.properties.env.description, /target repo's own default environment/, 'env documents the same rule')

  const ok = await call(
    'update_session',
    { session: 'sess-1', role: 'executor', repos: [{ name: 'alpha', mode: 'write' }], prompt: 'do it properly', title: 'fixed' },
    'researcher'
  )
  assert.equal(ok.isError, false, 'a valid edit is not an error')
  assert.deepEqual(updated[updated.length - 1], {
    role: 'researcher',
    sessionId: 'sess-1',
    upd: { role: 'executor', repos: ['alpha'], repoModes: { alpha: 'write' }, prompt: 'do it properly', title: 'fixed' }
  }, 'the edit reaches the host with repos split into names + modes, nothing else added')
  assert.match(ok.text, /"title": "fixed"/, 'the result is the draft as it now stands')

  const promptOnly = await call('update_session', { session: 'sess-1', prompt: 'p2' }, 'researcher')
  assert.equal(promptOnly.isError, false)
  assert.deepEqual(updated[updated.length - 1].upd, { prompt: 'p2' }, 'an omitted field is not sent, so it stays as it was')

  const guard = updated.length
  for (const [label, args] of [
    ['no fields', { session: 'sess-1' }],
    ['no session', { prompt: 'p' }],
    ['a role it may not draft', { session: 'sess-1', role: 'operator' }],
    ['an empty task', { session: 'sess-1', task: '' }],
    ['a repo without a mode', { session: 'sess-1', repos: [{ name: 'alpha' }] }],
    ['empty prompt', { session: 'sess-1', prompt: '' }],
    ['an over-long title', { session: 'sess-1', title: 'y'.repeat(49) }],
    ['an over-long task', { session: 'sess-1', task: 'x'.repeat(41) }],
    ['unknown key', { session: 'sess-1', bogus: 1 }]
  ]) {
    const r = await call('update_session', args, 'researcher')
    assert.equal(r.isError, true, `${label} → isError`)
  }
  assert.equal(updated.length, guard, 'no rejected edit reached the host')

  const notMine = await call('update_session', { session: 'other', prompt: 'p' }, 'researcher')
  assert.equal(notMine.isError, true, 'a host-side refusal is an isError result')
  assert.match(notMine.text, /not a session you drafted/, 'carrying the host message')

  const list = await call('list_drafts', {}, 'researcher')
  assert.equal(list.isError, false)
  assert.equal(JSON.parse(list.text)[0].sessionId, 'sess-1', 'list_drafts returns the host list as JSON')

  assert.equal((await call('update_session', { session: 'sess-1', prompt: 'p' })).isError, true, 'an executor has no update_session')
  assert.match(instructionsFor('researcher', []), /`update_session`/, 'the researcher is told to fix drafts rather than redraft')
  assert.match(instructionsFor('inspector', []), /`update_session`/, 'and so is the inspector')
})

// --- the executor's instructions --------------------------------------------
test('instructions: an executor leaves shipping to the user', async () => {
  const plain = instructionsFor('executor', [{ repo: 'alpha', mode: 'write' }])
  assert.match(plain, /the user\nreviews and ships them/, 'an ordinary executor: the user ships')
  assert.match(plain, /Finish EVERY turn by calling the `complete` tool/)
  // Over the wire: the server hands each session its own text at MCP init.
  const { body } = await post({
    jsonrpc: '2.0',
    id: ++id,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } }
  })
  assert.match(body.result.instructions, /Finish EVERY turn by calling the `complete` tool/)
})

// --- transport guards -------------------------------------------------------
test('token / method guards', async () => {
  assert.equal((await post({ jsonrpc: '2.0', id: ++id, method: 'tools/list' }, { token: 'nope' })).status, 404, 'wrong token → 404')
  assert.equal((await post({}, { method: 'GET' })).status, 405, 'GET → 405')
})

after(() => {
  for (const server of Object.values(servers)) server.close()
  fs.rmSync(root, { force: true, recursive: true })
  fs.rmSync(outfile, { force: true })
})

test('MCP sets the target branch before cloning and refuses a different one afterwards', async () => {
  const args = { role: 'executor', repos: [], prompt: 'review', task: 'short', branch: 'feat/one' }
  assert.equal((await call('create_session', args, 'researcher')).isError, false)
  assert.equal(branchFor('ws', 'short'), 'feat/one')
  const patch = { session: 'sess-1', branch: 'feat/two' }
  assert.equal((await call('update_session', patch, 'researcher')).isError, false)
  assert.equal(branchFor('ws', 'short'), 'feat/two')
  fs.mkdirSync(path.join(cloneDir('ws', 'short', 'repo'), '.git'), { recursive: true })
  const refused = await call('create_session', args, 'researcher')
  assert.equal(refused.isError, true)
  assert.match(refused.text, /already has clones.*create a new scope/)
  assert.equal((await call('update_session', patch, 'researcher')).isError, false)
  assert.equal((await call('create_session', { ...args, branch: patch.branch }, 'researcher')).isError, false)
})

test('MCP rejects encoded aliases of a cloned scope with an inherited branch', async () => {
  await ensureDraftTask('ws', 'feat/login')
  fs.mkdirSync(path.join(cloneDir('ws', 'feat/login', 'repo'), '.git'), { recursive: true })
  const task = 'feat%2Flogin'
  const args = { role: 'executor', repos: [], prompt: 'review', task, branch: task }
  const refused = await call('create_session', args, 'researcher')
  assert.equal(refused.isError, true)
  assert.match(refused.text, /exact scope name/)
  await assert.rejects(ensureDraftTask('ws', task), /exact scope name/)
  assert.equal(branchFor('ws', 'feat/login'), 'feat/login')
  await ensureDraftTask('ws', 'feat/login', 'feat/login')
})

// --- agent events (docs/requirements-agent-events.md §6, §8.5, §9) ------------
/** A server for `role` with event hooks, registered like the others (closed by `after`). */
async function eventServer(key, hooks) {
  const server = buildGurtHttpServer(TOKEN, {
    onComplete: () => {},
    onCreateSession: async (req) => {
      drafted.push({ role: key, req })
      return { sessionId: 'sess-w', title: req.title ?? 'draft' }
    },
    ...hooks
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  servers[key] = server
  ports[key] = server.address().port
}
const TOPICS = [{ id: 'slack-dm', label: 'Slack DM', description: 'A direct message.' }]
const emitted = []
const reads = []
const watcherHooks = {
  wakeMe: async () => ({}), cancelWakeup: async () => ({}), watch: async () => ({}), notifyUser: async () => ({}), finishWatch: async () => ({}),
  readEvents: async (a) => (reads.push(a), { events: [] })
}
const proactiveHooks = (withEmit) => ({
  listOpen: async () => ({}), proposeScope: async () => ({}), attach: async () => ({}), finishRun: async () => ({}),
  ...(withEmit ? { emitEvent: async (a) => (emitted.push(a), emitted.length === 2 ? { duplicate: true } : { id: String(emitted.length) }) } : {})
})

test('the orchestrator: read_events and create_session (task required, executor/researcher, strict)', async () => {
  await eventServer('watcher', { role: 'watcher', watcher: watcherHooks, topics: TOPICS })
  const t = await tools('watcher')
  assert.deepEqual(
    Object.keys(t).sort(),
    ['cancel_wakeup', 'create_session', 'finish_watch', 'notify_user', 'read_events', 'wake_me', 'watch'],
    'its five tools, plus read_events and create_session (list_drafts / update_session come with the host\'s hooks) — no complete'
  )
  assert.ok(!('complete' in t))
  assert.deepEqual(t.create_session.inputSchema.properties.role.enum, ['executor', 'researcher'])
  assert.ok(t.create_session.inputSchema.required.includes('task'), 'never its own scope: task is required')
  assert.equal((await call('create_session', { role: 'researcher', repos: [], prompt: 'dig' }, 'watcher')).isError, true, 'no task: refused')
  assert.equal((await call('create_session', { role: 'operator', repos: [], prompt: 'x', task: 't' }, 'watcher')).isError, true, 'other roles refused')
  assert.equal((await call('create_session', { role: 'executor', repos: [], prompt: 'x', task: 't', autoRun: true }, 'watcher')).isError, true, 'no autoRun: unknown keys rejected')
  const ok = await call('create_session', { role: 'executor', repos: [], prompt: 'fix it', task: 'fix-login' }, 'watcher')
  assert.equal(ok.isError, false)
  assert.match(ok.text, /waiting for the user to launch it/)
  assert.equal(drafted.at(-1).req.task, 'fix-login')
  const r = await call('read_events', { since: '4', topics: ['slack-dm'], limit: 10 }, 'watcher')
  assert.equal(r.isError, false)
  assert.deepEqual(reads, [{ since: '4', topics: ['slack-dm'], limit: 10 }])
  assert.equal((await call('read_events', { limit: 101 }, 'watcher')).isError, true, 'limit ≤ 100')
  assert.equal((await call('read_events', { since: 'abc' }, 'watcher')).isError, true, 'ids are decimal')
  const { body } = await post({ jsonrpc: '2.0', id: ++id, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }, { role: 'watcher' })
  assert.match(body.result.instructions, /`slack-dm` \(Slack DM\): A direct message\./, 'the topics are in the instructions')
})

test('emit_event: only for an agent with emits, its topics only; a duplicate is not an error', async () => {
  await eventServer('producer', { role: 'proactive', proactive: proactiveHooks(true), topics: TOPICS })
  await eventServer('plainrun', { role: 'proactive', proactive: proactiveHooks(false) })
  assert.ok(!('emit_event' in (await tools('plainrun'))), 'no emits: no tool')
  const t = await tools('producer')
  assert.deepEqual(t.emit_event.inputSchema.properties.topic.enum, ['slack-dm'])
  assert.equal(t.emit_event.inputSchema.additionalProperties, false)
  const a = await call('emit_event', { topic: 'slack-dm', text: 'Ana: can you look at #123?', refs: ['slack:C1/1'] }, 'producer')
  assert.deepEqual(JSON.parse(a.text), { id: '1' })
  const dup = await call('emit_event', { topic: 'slack-dm', text: 'again', refs: ['slack:C1/1'] }, 'producer')
  assert.equal(dup.isError, false, 'a duplicate is an answer, not an error')
  assert.deepEqual(JSON.parse(dup.text), { duplicate: true })
  assert.equal((await call('emit_event', { topic: 'pr.merged', text: 'x' }, 'producer')).isError, true, 'not its topic')
  assert.equal((await call('emit_event', { topic: 'slack-dm', text: '' }, 'producer')).isError, true, 'text 1–2000')
  assert.equal((await call('emit_event', { topic: 'slack-dm', text: 'x'.repeat(2001) }, 'producer')).isError, true)
  assert.equal((await call('emit_event', { topic: 'slack-dm', text: 'x', from: 'gurt' }, 'producer')).isError, true, '`from` is the host\'s')
  assert.equal(emitted.length, 2)
})
