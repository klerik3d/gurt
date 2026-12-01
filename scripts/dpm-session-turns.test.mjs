// DPM task 7 (docs/requirements-delivery.md §14 T7): what the session manager
// and RPM give DPM.
//
//   - a message with `origin: { dpm: key }`: queued like a typed one, kept when
//     the user types, settles as `origin: 'dpm'` with its key, shows as a DPM
//     line, carries its turn and a checkpoint (`checkpointBefore`), is in
//     `userPrompts`; `sent` and idempotence; it survives a restart;
//   - writers, quiet, onQuiet;
//   - the queue-level clone hold of §9: nothing starts or takes a queued
//     prompt while it is held; a restart releases it;
//   - draftExecutor: a copy like Duplicate with a start prompt, idempotent by key;
//   - ChatSystem.dpm lines;
//   - the adapters (dpmPorts/sessions.ts, dpmPorts/rpm.ts), and a `dpm` turn
//     with changes opening an RPM run from the base override.
//
// A headless kernel on a temp GURT_ROOT with a fake agent, as in
// scripts/rpm-session-turns.test.mjs.
//
//   node --test scripts/dpm-session-turns.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const S = (rel) => JSON.stringify(path.join(ROOT, rel))
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-dpm-turns-'))
process.env.GURT_ROOT = GURT_ROOT
const outfile = path.join(os.tmpdir(), `gurt-dpm-turns-${process.pid}.mjs`)
await bundle({
  stdin: {
    contents:
      `export { createKernel } from ${S('src/main/kernel.ts')}\n` +
      `export { createDpmSessionsPort, createDpmRpmPort } from ${S('src/main/dpmPorts/index.ts')}\n` +
      `export { keptWhenTyping, turnOriginOf } from ${S('src/main/sessions/pure.ts')}`,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  outfile
})
const mod = await import(pathToFileURL(outfile).href)
const { createDpmSessionsPort, createDpmRpmPort, keptWhenTyping, turnOriginOf } = mod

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
fs.writeFileSync(path.join(GURT_ROOT, 'agents.json'), JSON.stringify({}))

/** A scope with real clones: a user (or DPM) message snapshots them first. */
function scope(task) {
  const dir = path.join(GURT_ROOT, ws, task)
  if (fs.existsSync(dir)) return
  fs.mkdirSync(dir, { recursive: true })
  for (const repo of ['alpha', 'beta']) {
    const clone = path.join(dir, repo)
    execFileSync('git', ['init', '-q', '-b', task, clone], { stdio: 'ignore' })
    fs.writeFileSync(path.join(clone, 'a.txt'), 'one\n')
    execFileSync('git', ['-C', clone, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { stdio: 'ignore' })
    execFileSync('git', ['-C', clone, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one'], { stdio: 'ignore' })
  }
  fs.writeFileSync(path.join(dir, 'task.json'), JSON.stringify({}))
}

after(() => {
  fs.rmSync(outfile, { force: true })
  fs.rmSync(GURT_ROOT, { recursive: true, force: true })
})

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))
async function until(fn, what) {
  for (let i = 0; i < 300; i++) {
    const v = fn()
    if (v) return v
    await tick(15)
  }
  throw new Error(`never: ${what}`)
}

const rowOf = (task, id) =>
  JSON.parse(fs.readFileSync(path.join(GURT_ROOT, ws, task, 'sessions.json'), 'utf8')).find((r) => r.info.id === id)

/** Wire one kernel life: no containers, a fake agent per session. */
function wire(kernel) {
  kernel.containers.reconcile = async () => {}
  kernel.containers.resolveLaunch = async () => {
    throw new Error('no containers in this test')
  }
  kernel.containers.stop = async () => {}
  kernel.containers.isRunning = async () => true
  const scripts = {}
  kernel.sessions.attach = async (s) => ({
    promptCapabilities: undefined,
    peer: {
      request: async (method, params) => {
        if (method !== 'session/prompt') return {}
        const sc = (scripts[s.info.id] ??= { run: async () => ({}), texts: [] })
        sc.n = (sc.n ?? 0) + 1
        sc.texts.push(params.prompt[0].text)
        return { stopReason: 'end_turn', ...(await sc.run(sc.n)) }
      },
      notify() {}
    }
  })
  const agent = (id, run) => (scripts[id] = { run, texts: [] })
  const settled = []
  kernel.bus.on('session.settled', (e) => settled.push(e))
  /** A started session with its container up (it holds its clones). */
  function started(id, task, repos = ['alpha'], extra = {}) {
    scope(task)
    kernel.sessions.restore([
      {
        info: {
          id, env: 'dev', role: 'executor', repos,
          repoModes: Object.fromEntries(repos.map((r) => [r, 'write'])),
          task, workspace: ws, title: id, agent: 'a1', state: 'started', mcp: [], startPrompt: 'x',
          ...extra
        },
        acpSessionId: `acp-${id}`,
        log: []
      }
    ])
    kernel.sessions.patchContainer(id, { status: 'running', id: `container-${id}`, remoteWorkspaceFolder: '/app', repos })
  }
  const settledOf = (id) => settled.filter((e) => e.sessionId === id)
  return { kernel, agent, settled, settledOf, started, scripts }
}

const kernel = mod.createKernel()
const h = wire(kernel)
await kernel.ready
const sm = kernel.sessions
const S_ = (id) => sm['sessions'].get(id)
const complete = (id, outcome = 'changes') =>
  sm['onComplete'](id, outcome === 'changes' ? { version: 1, outcome, commit: { subject: 'fix the build' } } : { version: 1, outcome })
const LINE = { ws, task: 'x', repo: 'alpha', n: 1, seq: 7, kind: 'fix-sent', label: 'CI red → fix sent', text: 'Fix the build: the log' }

test('pure: a dpm origin is its own turn, with its key and line, and is kept when the user types', () => {
  assert.deepEqual(turnOriginOf({ auto: true, origin: { dpm: 'alpha:1:3', line: LINE } }), { origin: 'dpm', key: 'alpha:1:3', dpmLine: LINE })
  assert.deepEqual(turnOriginOf({ auto: true, origin: { dpm: 'k' } }), { origin: 'dpm', key: 'k' })
  assert.deepEqual(turnOriginOf({ auto: true, origin: { rpm: 'k' } }), { origin: 'rpm', key: 'k' }, 'RPM as before')
  assert.deepEqual(turnOriginOf({}), { origin: 'user' })
  assert.deepEqual(turnOriginOf({ auto: true }), { origin: 'other' })
  assert.equal(keptWhenTyping({ auto: true, origin: { dpm: 'k' } }), true)
  assert.equal(keptWhenTyping({ auto: true, origin: { rpm: 'k' } }), true)
  assert.equal(keptWhenTyping({ auto: true }), false, 'a plain continue is still replaced')
})

test('a DPM message: settles dpm with its key; a DPM line with its turn and a checkpoint; in userPrompts', async () => {
  h.started('d1', 't1')
  h.agent('d1', async () => (complete('d1'), {}))
  assert.equal(sm.dpmSent('d1', 'alpha:1:3'), 'unknown')
  await sm.dpmSend('d1', { key: 'alpha:1:3', text: 'Fix the build: the log', line: LINE })
  const e = await until(() => h.settledOf('d1')[0], 'd1 settles')
  assert.deepEqual(e.turn, { sessionId: 'd1', turnId: 'd1:1', origin: 'dpm', key: 'alpha:1:3', outcome: 'changes', tools: [] })
  assert.equal(h.scripts.d1.texts[0], 'Fix the build: the log', 'the agent gets the message')
  assert.equal(sm.dpmSent('d1', 'alpha:1:3'), 'taken')
  assert.equal(sm.rpmSent('d1', 'alpha:1:3') === 'taken', true, 'RPM\'s `sent` answers as before (its key checks are origin-blind)')

  const entry = sm.snapshot('d1').entries.find((x) => x.kind === 'system' && x.dpm)
  const lineKept = { ...LINE }
  delete lineKept.text
  assert.deepEqual(entry.dpm, lineKept, 'the line keeps no text of its own')
  assert.equal(entry.text, 'Fix the build: the log', 'the entry text is the message as sent')
  assert.equal(entry.turn, 'd1:1')
  assert.ok(!sm.snapshot('d1').entries.some((x) => x.kind === 'user'), 'no user message')

  const cp = sm.checkpointBefore('d1', 'd1:1')
  assert.deepEqual(cp?.map((c) => c.repo), ['alpha'], 'a checkpoint of the write clone')
  assert.match(cp[0].commit, /^[0-9a-f]{40}$/)
  assert.equal(execFileSync('git', ['-C', path.join(GURT_ROOT, ws, 't1', 'alpha'), 'cat-file', '-t', cp[0].commit]).toString().trim(), 'commit')

  // A user turn after it: both are the task the reviewer reviews.
  await sm.prompt('d1', 'and the docs')
  await until(() => h.settledOf('d1').length === 2, 'the user turn settles')
  assert.deepEqual(sm.userPrompts('d1'), ['Fix the build: the log', 'and the docs'])
  assert.deepEqual(sm.userPrompts('d1', 'd1:1'), ['and the docs'])
  assert.ok(sm.checkpointBefore('d1', 'd1:2'), 'a user turn still has its checkpoint')
  assert.equal(h.settledOf('d1')[1].turn.origin, 'user')
})

test('send is idempotent by key, refuses a session that is not started, and a typed message keeps it', async () => {
  h.started('d2', 't2')
  const s = S_('d2')
  // Hold the session in a turn so the queue fills.
  let release
  h.agent('d2', async (n) => {
    if (n === 1) await new Promise((r) => (release = r))
    complete('d2', 'no_changes')
    return {}
  })
  await sm.prompt('d2', 'first')
  await until(() => release, 'the first turn runs')
  await sm.dpmSend('d2', { key: 'k2', text: 'conflict: merge it', line: { ...LINE, kind: 'fix-sent' } })
  assert.equal(sm.dpmSent('d2', 'k2'), 'queued')
  await sm.dpmSend('d2', { key: 'k2', text: 'conflict: merge it', line: LINE })
  assert.equal(s.pending.filter((p) => p.origin && 'dpm' in p.origin).length, 1, 'not queued twice')
  assert.equal(rowOf('t2', 'd2').pending.find((p) => p.origin?.dpm === 'k2')?.text, 'conflict: merge it', 'durable before send resolves')
  await sm.prompt('d2', 'typed')
  assert.deepEqual(s.pending.map((p) => p.text), ['conflict: merge it', 'typed'], 'the typed message does not replace it')
  release()
  await until(() => h.settledOf('d2').length === 3, 'three turns')
  assert.deepEqual(h.settledOf('d2').map((e) => [e.turn.origin, e.turn.key]), [['user', undefined], ['dpm', 'k2'], ['user', undefined]])
  assert.equal(sm.dpmSent('d2', 'k2'), 'taken')
  await sm.dpmSend('d2', { key: 'k2', text: 'again', line: LINE })
  assert.equal(s.pending.length, 0, 'a taken key is not sent again')

  scope('t2')
  const draft = sm.createSession({ workspace: ws, task: 't2', env: 'dev' }, ['alpha'], 'a1', 'go', 'draft')
  await assert.rejects(sm.dpmSend(draft.id, { key: 'k3', text: 'x', line: LINE }), /not started/)
  await assert.rejects(sm.dpmSend('nobody', { key: 'k3', text: 'x', line: LINE }), /unknown session/)
  assert.equal(sm.dpmSent('nobody', 'k3'), 'unknown')
})

test('writers: executors that mount the repo for writing, in any state', () => {
  h.started('w1', 't3', ['alpha', 'beta'], { repoModes: { alpha: 'write', beta: 'read' } })
  scope('t3')
  const draft = sm.createSession({ workspace: ws, task: 't3', env: 'dev' }, ['alpha'], 'a1', 'go', 'draft', [], true, {}, 'executor', undefined, undefined, { alpha: 'write' })
  sm.createSession({ workspace: ws, task: 't3', env: 'dev' }, ['alpha'], 'a1', 'go', 'draft', [], true, {}, 'researcher', undefined, undefined, { alpha: 'read' })
  assert.deepEqual(sm.writers(ws, 't3', 'alpha').sort(), ['w1', draft.id].sort())
  assert.deepEqual(sm.writers(ws, 't3', 'beta'), [], 'a read mount is no writer')
  assert.deepEqual(sm.writers(ws, 'nope', 'alpha'), [])
})

test('quiet and onQuiet: a turn, a queued prompt and a start are not quiet; onQuiet fires once it is', async () => {
  h.started('q1', 't4')
  const s = S_('q1')
  const heard = []
  // The kernel's own DPM listens too (T12): only this test's listener is counted.
  const before = sm['quietListeners'].size
  const off = sm.onQuiet((w, t, r) => heard.push(`${w}/${t}/${r}`))
  assert.equal(sm.quiet(ws, 't4', 'alpha'), true)
  assert.equal(sm.quiet(ws, 't4', 'beta'), true, 'no writer at all is quiet')
  let release
  h.agent('q1', async (n) => {
    if (n === 1) await new Promise((r) => (release = r))
    complete('q1')
    return {}
  })
  await sm.prompt('q1', 'go')
  await until(() => release, 'the turn runs')
  assert.equal(sm.quiet(ws, 't4', 'alpha'), false, 'mid-turn')
  await sm.prompt('q1', 'next') // queued behind the turn
  release()
  await until(() => h.settledOf('q1').length === 1, 'first turn settles')
  // The queued prompt runs next: still not quiet in between.
  await until(() => h.settledOf('q1').length === 2, 'second turn settles')
  await until(() => heard.includes(`${ws}/t4/alpha`), 'onQuiet fires')
  assert.equal(heard.filter((x) => x === `${ws}/t4/alpha`).length, 1, 'once, when it turned quiet')
  assert.equal(sm.quiet(ws, 't4', 'alpha'), true)
  // A start is not quiet either.
  s.info.state = 'starting'
  assert.equal(sm.quiet(ws, 't4', 'alpha'), false)
  s.info.state = 'started'
  kernel.bus.emit('session.changed', { sessionId: 'q1' })
  await until(() => heard.filter((x) => x === `${ws}/t4/alpha`).length === 2, 'fires again after the start')
  off()
  assert.equal(sm['quietListeners'].size, before)
})

test('the clone hold: only when quiet; no queued prompt is taken and nothing starts until release', async () => {
  h.started('h1', 't5')
  const s = S_('h1')
  h.agent('h1', async () => (complete('h1', 'no_changes'), {}))
  assert.equal(sm.holdClone(ws, 't5', 'alpha'), true)
  assert.equal(sm.holdClone(ws, 't5', 'alpha'), false, 'held already')
  assert.equal(sm.quiet(ws, 't5', 'alpha'), true, 'the hold itself is quiet')

  // A typed prompt waits for the hold, and says why.
  await sm.prompt('h1', 'while held')
  await tick(50)
  assert.equal(s.pending.length, 1, 'not taken into a turn')
  assert.equal(h.settledOf('h1').length, 0)
  assert.equal(sm.snapshot('h1').pendingBlocked, 'delivery holds alpha for a moment')
  assert.equal(sm.quiet(ws, 't5', 'alpha'), false, 'a queued prompt is not quiet')
  assert.equal(sm.holdersBlockingQueue().includes('h1'), false, 'no handoff reaps for a DPM hold')

  // A draft on the clone does not start either: Run now queues it.
  scope('t5')
  const draft = sm.createSession({ workspace: ws, task: 't5', env: 'dev' }, ['alpha'], 'a1', 'go', 'draft', [], true, {}, 'executor', undefined, undefined, { alpha: 'write' })
  sm.run(draft.id)
  assert.equal(sm.snapshot(draft.id).info.state, 'queued')
  assert.equal(sm.snapshot(draft.id).waiting, 'delivery holds alpha for a moment')
  // A reader that locks the clone is held off too.
  const reader = sm.createSession({ workspace: ws, task: 't5', env: 'dev' }, ['alpha'], 'a1', 'go', 'draft', [], true, {}, 'researcher', undefined, undefined, { alpha: 'read-locked' })
  sm.run(reader.id)
  assert.equal(sm.snapshot(reader.id).info.state, 'queued')
  // Another clone of the scope is free.
  assert.equal(sm.holdClone(ws, 't5', 'beta'), true)
  sm.releaseClone(ws, 't5', 'beta')

  sm.releaseClone(ws, 't5', 'alpha')
  await until(() => h.settledOf('h1').length === 1, 'the prompt runs once released')
  assert.equal(h.scripts.h1.texts[0], 'while held')
  // The draft now waits for h1's container only, as it would have without the hold.
  assert.equal(sm.snapshot(draft.id).waiting, undefined, 'the hold no longer keeps the queued draft')
  sm.releaseClone(ws, 't5', 'alpha') // a second release is a no-op

  // Not quiet → no hold.
  let release
  h.agent('h1', async () => {
    await new Promise((r) => (release = r))
    complete('h1', 'no_changes')
    return {}
  })
  sm.deleteSession(draft.id)
  sm.deleteSession(reader.id)
  await sm.prompt('h1', 'busy now')
  await until(() => release, 'the turn runs')
  assert.equal(sm.holdClone(ws, 't5', 'alpha'), false)
  release()
  await until(() => h.settledOf('h1').length === 2, 'settles')
})

test('draftExecutor: a copy like Duplicate with the start prompt, not started, idempotent by key; RPM copies its config', async () => {
  h.started('src1', 't6', ['alpha', 'beta'], {
    repoModes: { alpha: 'write', beta: 'read' },
    autoAllow: false,
    configValues: { model: 'big' },
    skills: [{ name: 'lint' }],
    network: { mode: 'bridge' },
    mcp: [{ id: 'github', mode: 'read-only' }]
  })
  await kernel.rpm.setConfig('src1', { enabled: true, threshold: 'minor' })
  const copied = []
  const off = kernel.bus.on('session.copied', (e) => copied.push(e))
  const id = await sm.draftExecutor('src1', { key: 'alpha:2:5', title: 'fix · PR #12', prompt: 'The brief: fix CI.' })
  off()
  const info = sm.snapshot(id).info
  assert.equal(info.state, 'draft', 'never started by itself')
  assert.equal(info.title, 'fix · PR #12')
  assert.equal(info.startPrompt, 'The brief: fix CI.')
  assert.equal(info.role, 'executor')
  assert.deepEqual(info.repos, ['alpha', 'beta'])
  assert.deepEqual(info.repoModes, { alpha: 'write', beta: 'read' })
  assert.equal(info.agent, 'a1')
  assert.equal(info.autoAllow, false)
  assert.deepEqual(info.configValues, { model: 'big' })
  assert.deepEqual(info.skills, [{ name: 'lint' }])
  assert.deepEqual(info.mcp, [{ id: 'github', mode: 'read-only' }])
  assert.equal(info.env, 'dev')
  assert.deepEqual(info.dpmDraft, { from: 'src1', key: 'alpha:2:5' })
  assert.deepEqual(copied, [{ from: 'src1', to: id }], 'session.copied: RPM and DPM copy their configs')
  assert.deepEqual(rowOf('t6', id)?.info.dpmDraft, { from: 'src1', key: 'alpha:2:5' }, 'durable when it returns')
  assert.equal(await sm.draftExecutor('src1', { key: 'alpha:2:5', title: 'other', prompt: 'other' }), id, 'same key, same draft')
  await until(() => kernel.rpm.config(id).threshold === 'minor', 'RPM copied the config')
  assert.equal(kernel.rpm.config(id).enabled, true)
  // A Duplicate of the draft is no DPM draft.
  const dup = sm.duplicateSession(id)
  assert.equal(sm.snapshot(dup.id).info.dpmDraft, undefined)
  await assert.rejects(sm.draftExecutor('nobody', { key: 'k', title: 't', prompt: 'p' }), /unknown session/)
  h.started('res1', 't6b', ['alpha'], { role: 'researcher', repoModes: { alpha: 'read' } })
  await assert.rejects(sm.draftExecutor('res1', { key: 'k', title: 't', prompt: 'p' }), /only an executor/)
})

test('ChatSystem.dpm: a DPM line in the chat, its summary as the text', () => {
  h.started('c1', 't7')
  const line = { ws, task: 't7', repo: 'alpha', n: 1, seq: 3, kind: 'committed', label: 'committed 2 changes · PR #12' }
  const entryId = sm.dpmChatLine('c1', line)
  const e = sm.snapshot('c1').entries.find((x) => x.id === entryId)
  assert.deepEqual({ kind: e.kind, text: e.text, dpm: e.dpm }, { kind: 'system', text: 'alpha · committed 2 changes · PR #12', dpm: line })
  assert.equal(sm.dpmChatLine('nobody', line), undefined)
})

test('the adapters: SessionsPort and RpmPort over the manager and RPM', async () => {
  const port = createDpmSessionsPort(sm, { bus: kernel.bus })
  assert.deepEqual(port.info('d1'), { id: 'd1', ws, task: 't1', title: 'd1', role: 'executor', writeRepos: ['alpha'], state: 'started' })
  assert.equal(port.info('nobody'), undefined)
  assert.ok(port.list().includes('d1'))
  assert.deepEqual(port.writers(ws, 't1', 'alpha'), ['d1'])
  assert.equal(port.sent('d1', 'alpha:1:3'), 'taken')
  assert.deepEqual(port.userPrompts('d1'), ['Fix the build: the log', 'and the docs'])
  assert.deepEqual(port.checkpointBefore('d1', 'd1:1'), sm.checkpointBefore('d1', 'd1:1'))
  assert.equal(port.lastSettled('d1').turnId, 'd1:2')
  // The proposal, resolved to the repo: its own entry, else the shared texts.
  S_('d1').proposal = {
    version: 1, outcome: 'changes', at: 'now',
    commit: { subject: 'shared' },
    pr: { title: 'PR', body: 'why' },
    repos: [{ repo: 'beta', commit: { subject: 'beta only', body: 'b' } }]
  }
  assert.deepEqual(port.proposal('d1', 'alpha'), { commit: { subject: 'shared' }, pr: { title: 'PR', body: 'why' } })
  assert.deepEqual(port.proposal('d1', 'beta'), { commit: { subject: 'beta only', body: 'b' } })
  S_('d1').proposal = undefined
  assert.equal(port.proposal('d1', 'alpha'), undefined)
  assert.equal(port.hold(ws, 't1', 'alpha'), true)
  assert.equal(port.quiet(ws, 't1', 'alpha'), true)
  port.release(ws, 't1', 'alpha')
  assert.equal(port.hold(ws, 't1', 'alpha'), true)
  port.release(ws, 't1', 'alpha')
  const copies = []
  const off = port.onCopied((from, to) => copies.push([from, to]))
  const dup = sm.duplicateSession('d1')
  off()
  assert.deepEqual(copies, [['d1', dup.id]])
  port.chatLine('d1', { ws, task: 't1', repo: 'alpha', n: 1, seq: 9, kind: 'merged', label: 'merged #12' })
  assert.equal(sm.snapshot('d1').entries.at(-1).text, 'alpha · merged #12')

  const rpmPort = createDpmRpmPort(kernel.rpm)
  assert.equal(rpmPort.enabled('d1'), false)
  assert.equal(rpmPort.enabled('src1'), true)
  assert.equal(rpmPort.live('d1'), false)
  assert.deepEqual(rpmPort.marks('d1'), [])
  await rpmPort.setBaseOverride('d1', 'alpha:9:9', [{ repo: 'alpha', commit: 'abc' }])
  const file = path.join(GURT_ROOT, ws, 't1', 'rpm', 'd1', 'base-overrides.json')
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { 'alpha:9:9': [{ repo: 'alpha', commit: 'abc' }] }, 'in the RPM journal dir')
  await assert.rejects(rpmPort.setBaseOverride('d1', 'k', []), /non-empty/)
})

test('a dpm turn with changes opens an RPM run like a user turn, from the base override', async () => {
  h.started('r1', 't8')
  await kernel.rpm.setConfig('r1', { enabled: true })
  const onto = execFileSync('git', ['-C', path.join(GURT_ROOT, ws, 't8', 'alpha'), 'rev-parse', 'HEAD']).toString().trim()
  await kernel.rpm.setBaseOverride('r1', 'alpha:1:4', [{ repo: 'alpha', commit: onto }])
  h.agent('r1', async () => (complete('r1'), {}))
  await sm.dpmSend('r1', { key: 'alpha:1:4', text: 'merge origin/main', line: { ...LINE, task: 't8' } })
  const run = await until(() => kernel.rpm.state('r1'), 'a run opens')
  const start = run.journal[0]
  assert.equal(start.kind, 'start')
  assert.equal(start.turnId, 'r1:1')
  assert.deepEqual(start.base, [{ repo: 'alpha', commit: onto }], 'the override, not the checkpoint')
  assert.notEqual(sm.checkpointBefore('r1', 'r1:1')[0].commit, onto)
  const file = path.join(GURT_ROOT, ws, 't8', 'rpm', 'r1', 'base-overrides.json')
  await until(() => !JSON.parse(fs.readFileSync(file, 'utf8'))['alpha:1:4'], 'the override is spent')
  await kernel.rpm.command('r1', 'stop').catch(() => {})
})

test('after a restart: a queued DPM message survives, taken keys are taken, and the holds are gone', async () => {
  h.started('p1', 't9')
  const s = S_('p1')
  // Keep the queue as it is until the restart, and through it: an interrupted
  // session waits for its Resume instead of draining at boot.
  s.recovering = true
  s.interrupted = true
  await sm.dpmSend('p1', { key: 'k-p1', text: 'fix after restart', line: { ...LINE, task: 't9' } })
  assert.equal(s.pending.length, 1)
  assert.equal(sm.holdClone(ws, 't1', 'alpha'), true, 'a hold that the restart must release')
  await sm.flushForRestart()

  const mod2 = await import(`${pathToFileURL(outfile).href}?boot=2`)
  const k2 = mod2.createKernel()
  const h2 = wire(k2)
  await k2.ready
  for (const id of k2.sessions['sessions'].keys()) if (id !== 'p1' && id !== 'd1') k2.sessions.patchContainer(id, undefined)
  const s2 = k2.sessions['sessions'].get('p1')
  assert.deepEqual(s2.pending.map((p) => [p.text, p.auto, p.origin?.dpm, p.origin?.line?.kind]), [['fix after restart', true, 'k-p1', 'fix-sent']])
  assert.equal(k2.sessions.dpmSent('p1', 'k-p1'), 'queued')
  assert.equal(k2.sessions.dpmSent('d1', 'alpha:1:3'), 'taken', 'dpmTaken is persisted')
  assert.equal(k2.sessions.holdClone(ws, 't1', 'alpha'), true, 'the old hold did not survive')
  k2.sessions.releaseClone(ws, 't1', 'alpha')
  h2.agent('p1', async () => (k2.sessions['onComplete']('p1', { version: 1, outcome: 'no_changes' }), {}))
  assert.equal(s2.recovering, true)
  s2.recovering = false
  s2.interrupted = false
  void k2.sessions['drainPending'](s2)
  const e = await until(() => h2.settledOf('p1')[0], 'the DPM message runs')
  assert.deepEqual([e.turn.origin, e.turn.key, e.turn.outcome], ['dpm', 'k-p1', 'no_changes'])
})

// --- review findings (T7) ---------------------------------------------------------------------------

test('F1 · draftExecutor is idempotent per scope: the same step key in two scopes gives two drafts', async () => {
  h.started('fa', 'f1a')
  h.started('fb', 'f1b')
  const a = await sm.draftExecutor('fa', { key: 'alpha:1:4', title: 'fix A', prompt: 'brief A' })
  const b = await sm.draftExecutor('fb', { key: 'alpha:1:4', title: 'fix B', prompt: 'brief B' })
  assert.notEqual(a, b)
  assert.deepEqual([sm.snapshot(b).info.task, sm.snapshot(b).info.startPrompt], ['f1b', 'brief B'])
  assert.equal(await sm.draftExecutor('fa', { key: 'alpha:1:4', title: 'x', prompt: 'x' }), a)
  assert.equal(await sm.draftExecutor('fb', { key: 'alpha:1:4', title: 'x', prompt: 'x' }), b)
  // With its source gone, the draft copied from it is still found by the key.
  sm.deleteSession('fa')
  assert.equal(await sm.draftExecutor('fa', { key: 'alpha:1:4', title: 'x', prompt: 'x' }), a)
})

test('F4 · a retried draftExecutor copies the configs again (a restart may have cut the copy short)', async () => {
  h.started('fc', 'f4')
  const id = await sm.draftExecutor('fc', { key: 'alpha:2:1', title: 'fix', prompt: 'brief' })
  await kernel.rpm.setConfig('fc', { enabled: true, threshold: 'nit' })
  // As if RPM's copy never landed: the draft has the defaults.
  await kernel.rpm.setConfig(id, { enabled: false, threshold: 'major' })
  const copied = []
  const off = kernel.bus.on('session.copied', (e) => copied.push(e))
  assert.equal(await sm.draftExecutor('fc', { key: 'alpha:2:1', title: 'fix', prompt: 'brief' }), id)
  off()
  assert.deepEqual(copied, [{ from: 'fc', to: id }])
  await until(() => kernel.rpm.config(id).threshold === 'nit', 'RPM copies the config again')
  assert.equal(kernel.rpm.config(id).enabled, true)
})

test('F2 · a start is not quiet until its start prompt is a turn: no hold in between', async () => {
  h.started('fs', 'f2')
  const s = S_('fs')
  s.startInFlight = true // `started`, the start prompt not entered yet (applyStartConfig awaits)
  assert.equal(sm.quiet(ws, 'f2', 'alpha'), false)
  assert.equal(sm.holdClone(ws, 'f2', 'alpha'), false)
  s.startInFlight = undefined
  assert.equal(sm.holdClone(ws, 'f2', 'alpha'), true)
  sm.releaseClone(ws, 'f2', 'alpha')
  // A real start that fails before its prompt ends the stir and is heard.
  const draft = sm.createSession({ workspace: ws, task: 'f2', env: 'dev' }, ['alpha'], 'a1', 'go', 'draft', [], true, {}, 'executor', undefined, undefined, { alpha: 'write' })
  sm.patchContainer('fs', undefined)
  const heard = []
  const off = sm.onQuiet((w, t, r) => heard.push(`${w}/${t}/${r}`))
  assert.equal(sm.quiet(ws, 'f2', 'alpha'), true)
  const started = sm['startSession'](draft.id, 'user')
  assert.equal(sm.quiet(ws, 'f2', 'alpha'), false, 'starting')
  await started
  assert.equal(sm.snapshot(draft.id).info.state, 'draft', 'the start failed (no containers here)')
  assert.equal(S_(draft.id).startInFlight, undefined)
  await until(() => heard.includes(`${ws}/f2/alpha`), 'onQuiet after the failed start')
  off()
})

test('F3 · a DPM turn cut by a limit: the turn that carries it on has its checkpoint and message', async () => {
  h.started('fl', 'f3', ['alpha'], { agent: 'a-f3' })
  const s = S_('fl')
  h.agent('fl', async (n) => {
    if (n === 1) throw new Error('429 too many requests — limit will reset in 2 hours')
    complete('fl')
    return {}
  })
  await sm.dpmSend('fl', { key: 'alpha:3:2', text: 'Fix CI: the tail', line: { ...LINE, task: 'f3' } })
  const cut = await until(() => h.settledOf('fl')[0], 'the cut turn settles')
  assert.equal(cut.turn.outcome, 'limited')
  const cp = sm.checkpointBefore('fl', cut.turn.turnId)
  assert.ok(cp?.length)
  const msgEntry = sm.snapshot('fl').entries.find((x) => x.dpm)
  assert.equal(rowOf('f3', 'fl').carry.entry, msgEntry.id, 'the carry names the fix message')
  const realHold = sm['limitHold']
  sm['limitHold'] = () => undefined
  s.info.limitedUntil = undefined
  void sm['drainPending'](s)
  const done = await until(() => h.settledOf('fl')[1], 'the continue settles')
  sm['limitHold'] = realHold
  assert.deepEqual([done.turn.origin, done.turn.key, done.turn.outcome], ['dpm', 'alpha:3:2', 'changes'])
  assert.notEqual(done.turn.turnId, cut.turn.turnId)
  assert.deepEqual(sm.checkpointBefore('fl', done.turn.turnId), cp, 'the opening snapshot, under the id it settled with')
  assert.deepEqual(sm.userPrompts('fl'), ['Fix CI: the tail'], 'the message once; the continue is no prompt')
  assert.equal(s.carry, undefined)
})

test('F5 · masking fails: the DPM message is not sent, and its clear text stays out of the chat', async () => {
  h.started('fm', 'f5')
  h.agent('fm', async () => (complete('fm'), {}))
  const realMask = sm['mask']
  const realEnabled = sm['maskEnabled']
  sm['mask'] = { ...realMask, encode: async () => { throw new Error('masking is not ready') } }
  sm['maskEnabled'] = () => true
  try {
    await sm.dpmSend('fm', { key: 'alpha:5:1', text: 'CI failed for jane@example.com', line: { ...LINE, task: 'f5' } })
    const e = await until(() => h.settledOf('fm')[0], 'the turn settles')
    assert.equal(e.turn.outcome, 'failed')
  } finally {
    sm['mask'] = realMask
    sm['maskEnabled'] = realEnabled
  }
  assert.equal(h.scripts.fm.texts.length, 0, 'nothing reached the agent')
  const log = JSON.stringify(sm.snapshot('fm').entries)
  assert.ok(!log.includes('jane@example.com'), 'no clear text in the chat')
  assert.equal(sm.snapshot('fm').entries.find((x) => x.dpm).text, 'alpha · CI red → fix sent')
  assert.ok(!sm.userPrompts('fm').join('\n').includes('jane@example.com'))
})

test('F7 · a restart during a DPM fix: Resume carries the fix on — origin, key, checkpoint, RPM override', async () => {
  h.started('fr', 'f7')
  await kernel.rpm.setConfig('fr', { enabled: true })
  h.agent('fr', async () => new Promise(() => {})) // the app goes down while the agent works
  await sm.dpmSend('fr', { key: 'alpha:7:3', text: 'merge origin/main, resolve the conflicts', line: { ...LINE, task: 'f7' } })
  await until(() => h.scripts.fr.n === 1, 'the fix turn runs')
  const opened = S_('fr').turn.id
  await until(() => rowOf('f7', 'fr').dpmInFlight?.key === 'alpha:7:3', 'the turn in flight is on disk')
  assert.equal(rowOf('f7', 'fr').interrupted, true)
  const onto = execFileSync('git', ['-C', path.join(GURT_ROOT, ws, 'f7', 'alpha'), 'rev-parse', 'HEAD']).toString().trim()
  await kernel.rpm.setBaseOverride('fr', 'alpha:7:3', [{ repo: 'alpha', commit: onto }])
  const cp = sm.checkpointBefore('fr', opened)
  assert.ok(cp?.length)
  await sm.flushForRestart()
  die('f7') // the app goes down here

  const mod3 = await import(`${pathToFileURL(outfile).href}?boot=3`)
  const k3 = mod3.createKernel()
  const h3 = wire(k3)
  await k3.ready
  for (const id of k3.sessions['sessions'].keys()) if (id !== 'fr') k3.sessions.patchContainer(id, undefined)
  assert.equal(k3.sessions.dpmSent('fr', 'alpha:7:3'), 'taken')
  h3.agent('fr', async () => (k3.sessions['onComplete']('fr', { version: 1, outcome: 'changes', commit: { subject: 'merge main' } }), {}))
  await k3.sessions.resumeInterrupted('fr')
  const e = await until(() => h3.settledOf('fr')[0], 'the resumed fix settles')
  assert.deepEqual([e.turn.origin, e.turn.key, e.turn.outcome], ['dpm', 'alpha:7:3', 'changes'], 'it answers the fix')
  assert.match(h3.scripts.fr.texts[0], /application restarted/)
  assert.deepEqual(k3.sessions.checkpointBefore('fr', e.turn.turnId), cp, 'the fix’s opening snapshot')
  assert.deepEqual(k3.sessions.userPrompts('fr'), ['merge origin/main, resolve the conflicts'])
  const s3 = k3.sessions['sessions'].get('fr')
  assert.equal(s3.carry, undefined)
  assert.equal(s3.dpmInFlight, undefined)
  const run = await until(() => k3.rpm.state('fr'), 'RPM opens a run on it')
  assert.deepEqual(run.journal[0].base, [{ repo: 'alpha', commit: onto }], 'from the persisted override')
  await k3.rpm.command('fr', 'stop').catch(() => {})
})


/** The session's chat log on disk, as records. */
const logOf = (task, id) =>
  fs.readFileSync(path.join(GURT_ROOT, ws, task, 'sessions', `${id}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))

/** Boot another kernel life over the same GURT_ROOT; every container down but `keep`'s. */
let boots = 10
async function reboot(keep) {
  const m = await import(`${pathToFileURL(outfile).href}?boot=${++boots}`)
  const k = m.createKernel()
  const hk = wire(k)
  await k.ready
  for (const id of k.sessions['sessions'].keys()) if (id !== keep) k.sessions.patchContainer(id, undefined)
  return { k, hk }
}

/** This kernel life stops writing `task` from now on, as if the app had died: a later
 *  timer or turn of it must not overwrite what the next life reads. Writes "succeed"
 *  without touching the disk, so nothing waits on them. */
function die(task) {
  const ev = sm['events']
  const persist = ev.persist
  const append = ev.appendLog
  ev.persist = (w, t, records) => (t === task ? undefined : persist(w, t, records))
  ev.appendLog = (w, t, id, records) => (t === task ? Promise.resolve() : append(w, t, id, records))
}

test('F9 · the DPM message and its checkpoint are on disk before the agent is asked', async () => {
  h.started('fd', 'f9')
  let seen
  h.agent('fd', async () => {
    seen = logOf('f9', 'fd')
    complete('fd')
    return {}
  })
  await sm.dpmSend('fd', { key: 'alpha:9:1', text: 'Fix CI please', line: { ...LINE, task: 'f9' } })
  await until(() => h.settledOf('fd')[0], 'settles')
  const entry = seen.find((r) => r.type === 'entry' && r.entry.dpm)?.entry
  assert.equal(entry?.text, 'Fix CI please', 'the message is in the log on disk')
  assert.ok(seen.some((r) => r.type === 'patch' && r.id === entry.id && r.patch.checkpoint?.length), 'and its checkpoint')
})

test('F9 · a restart before the message went out forgets it: sent → unknown, DPM sends it again', async () => {
  h.started('fu', 'f9u')
  h.agent('fu', async () => (complete('fu'), {}))
  const events = sm['events']
  const realAppend = events.appendLog
  // The session's log writes hang: the fix's message never reaches the disk.
  const stuck = []
  events.appendLog = (w, t, id, records) =>
    id === 'fu' ? new Promise((_resolve, reject) => stuck.push({ records, reject })) : realAppend(w, t, id, records)
  await sm.dpmSend('fu', { key: 'alpha:9:2', text: 'Fix after all', line: { ...LINE, task: 'f9u' } })
  // Wait until the turn itself waits on the log write of its message (the checkpoint comes first).
  await until(() => S_('fu').entries.find((e) => e.dpm)?.checkpoint && S_('fu').flushInFlight && stuck.length, 'the turn waits on its log write')
  assert.equal(h.scripts.fu?.texts.length ?? 0, 0, 'the agent was not asked: the log is not on disk')
  assert.equal(rowOf('f9u', 'fu').dpmInFlight?.delivered, undefined)
  assert.equal(rowOf('f9u', 'fu').dpmInFlight?.key, 'alpha:9:2')
  die('f9u') // the app dies here
  events.appendLog = (w, t, id, records) => (t === 'f9u' ? Promise.resolve() : realAppend(w, t, id, records))
  const { k, hk } = await reboot('fu')
  // The dead life's hung write fails at last: its turn ends without asking the agent.
  for (const x of stuck) x.reject(new Error('the app died'))
  assert.equal(k.sessions.dpmSent('fu', 'alpha:9:2'), 'unknown', 'forgotten: DPM sends it again')
  const s = k.sessions['sessions'].get('fu')
  assert.equal(s.recovering, false, 'nothing of it reached the agent: nothing to resume')
  assert.equal(s.dpmInFlight, undefined)
  hk.agent('fu', async () => (k.sessions['onComplete']('fu', { version: 1, outcome: 'changes', commit: { subject: 'x' } }), {}))
  await k.sessions.dpmSend('fu', { key: 'alpha:9:2', text: 'Fix after all', line: { ...LINE, task: 'f9u' } })
  const e = await until(() => hk.settledOf('fu')[0], 'the resent fix settles')
  assert.deepEqual([e.turn.origin, e.turn.key], ['dpm', 'alpha:9:2'])
  assert.deepEqual(k.sessions.userPrompts('fu'), ['Fix after all'], 'the message once')
  assert.ok(k.sessions.checkpointBefore('fu', e.turn.turnId)?.length)
})

test('F7 · a restart between the fix turn’s round-trips (before its nudge) still resumes the fix', async () => {
  h.started('fn', 'f7n')
  // The first reply omits `complete`; the nudge would go next. Keep the disk as it is in that gap.
  let gap
  const real = sm['persistNow'].bind(sm)
  sm['persistNow'] = async (s) => {
    await real(s)
    if (s.info.id === 'fn' && s.nudgePending && !s.interrupted && !gap) gap = fs.readFileSync(path.join(GURT_ROOT, ws, 'f7n', 'sessions.json'))
  }
  h.agent('fn', async (n) => (n === 1 ? {} : new Promise(() => {})))
  try {
    await sm.dpmSend('fn', { key: 'alpha:7:9', text: 'Resolve the conflict', line: { ...LINE, task: 'f7n' } })
    await until(() => gap && h.scripts.fn.n === 2, 'the nudge is out')
  } finally {
    delete sm['persistNow']
  }
  await sm.flushForRestart()
  die('f7n') // the app died in the gap: this is what it left on disk
  fs.writeFileSync(path.join(GURT_ROOT, ws, 'f7n', 'sessions.json'), gap)
  const row = rowOf('f7n', 'fn')
  assert.equal(row.interrupted, false, 'the gap: interrupted is already cleared')
  assert.equal(row.dpmInFlight?.delivered, true)
  const { k, hk } = await reboot('fn')
  assert.ok(k.sessions.interruptedSessions().some((x) => x.id === 'fn'), 'offered for Resume')
  hk.agent('fn', async () => (k.sessions['onComplete']('fn', { version: 1, outcome: 'changes', commit: { subject: 'merged' } }), {}))
  await k.sessions.resumeInterrupted('fn')
  const e = await until(() => hk.settledOf('fn')[0], 'the resumed fix settles')
  assert.deepEqual([e.turn.origin, e.turn.key, e.turn.outcome], ['dpm', 'alpha:7:9', 'changes'])
  assert.match(hk.scripts.fn.texts[0], /application restarted[\s\S]*The message that started that turn:\n\nResolve the conflict$/, 'the fix message again')
  assert.ok(k.sessions.checkpointBefore('fn', e.turn.turnId)?.length)
})

/** A DPM fix cut by a plan limit; returns the session with its continue queued. */
async function cutFix(id, task, key) {
  h.started(id, task, ['alpha'], { agent: `acct-${id}` })
  h.agent(id, async () => {
    throw new Error('429 too many requests — limit will reset in 2 hours')
  })
  await sm.dpmSend(id, { key, text: 'Fix CI', line: { ...LINE, task } })
  const cut = await until(() => h.settledOf(id)[0], 'the cut turn settles')
  assert.equal(cut.turn.outcome, 'limited')
  const s = S_(id)
  assert.equal(s.pending[0]?.continues, true)
  return s
}

test('F8 · Stop drops a cut DPM fix’s continue: the fix settles cancelled with its key', async () => {
  const s = await cutFix('fx', 'f8', 'alpha:8:1')
  sm.clearPending('fx')
  const e = await until(() => h.settledOf('fx')[1], 'the fix settles')
  assert.deepEqual([e.turn.origin, e.turn.key, e.turn.outcome], ['dpm', 'alpha:8:1', 'cancelled'])
  assert.equal(s.carry, undefined)
  assert.ok(!s.promptRunning, 'no turn was running, and none is now')
  assert.equal(rowOf('f8', 'fx').lastSettled.outcome, 'cancelled', 'on disk')
})

test('F8 · cancelling the continue row does the same; another session’s RPM carry is untouched', async () => {
  const s = await cutFix('fy', 'f8b', 'alpha:8:2')
  sm.cancelPending('fy', s.pending[0].id)
  const e = await until(() => h.settledOf('fy')[1], 'the fix settles')
  assert.deepEqual([e.turn.origin, e.turn.key, e.turn.outcome], ['dpm', 'alpha:8:2', 'cancelled'])
  // An RPM carry stays as it was (unchanged behaviour).
  h.started('fz', 'f8c')
  const z = S_('fz')
  z.carry = { origin: 'rpm', key: 'k-z', tools: [] }
  z.pending.push({ id: 'pz', text: 'continue', auto: true, continues: true })
  sm.clearPending('fz')
  await tick(30)
  assert.equal(h.settledOf('fz').length, 0)
  assert.deepEqual(z.carry, { origin: 'rpm', key: 'k-z', tools: [] })
})

test('F10 · a session with a `read` mount of the clone neither starts nor takes a prompt while DPM holds it', async () => {
  h.started('rd', 'f10', ['alpha'], { role: 'researcher', repoModes: { alpha: 'read' } })
  h.agent('rd', async () => ({}))
  assert.equal(sm.holdClone(ws, 'f10', 'alpha'), true)
  await sm.prompt('rd', 'read something')
  await tick(50)
  assert.equal(S_('rd').pending.length, 1, 'not taken')
  assert.equal(sm.snapshot('rd').pendingBlocked, 'delivery holds alpha for a moment')
  const draft = sm.createSession({ workspace: ws, task: 'f10', env: 'dev' }, ['alpha'], 'a1', 'go', 'draft', [], true, {}, 'researcher', undefined, undefined, { alpha: 'read' })
  sm.run(draft.id)
  assert.equal(sm.snapshot(draft.id).info.state, 'queued')
  sm.schedule()
  await tick(30)
  assert.equal(sm.snapshot(draft.id).info.state, 'queued', 'the scheduler keeps it')
  sm.releaseClone(ws, 'f10', 'alpha')
  await until(() => S_('rd').pending.length === 0, 'the prompt runs once released')
  sm.deleteSession(draft.id)
})

test('F9 · a restart while the fix is still being masked: the record written meanwhile lets restore forget it', async () => {
  h.started('fk', 'f9k')
  h.started('fk2', 'f9k', ['beta']) // another session of the scope, whose writes carry fk's record too
  const realMask = sm['mask']
  const realEnabled = sm['maskEnabled']
  const hung = []
  sm['mask'] = { ...realMask, encode: (id, text) => (id === 'fk' ? new Promise((_r, reject) => hung.push(reject)) : realMask.encode(id, text)) }
  sm['maskEnabled'] = () => true
  try {
    await sm.dpmSend('fk', { key: 'alpha:9:5', text: 'Fix it', line: { ...LINE, task: 'f9k' } })
    await until(() => hung.length && sm.dpmSent('fk', 'alpha:9:5') === 'taken', 'taken, the masking pending')
    await sm['persistNow'](S_('fk2')) // the other session writes the task's sessions.json now
    const row = rowOf('f9k', 'fk')
    assert.deepEqual([row.dpmTaken, row.interrupted, row.pending.length], [['alpha:9:5'], true, 0], 'the intermediate state is on disk')
    assert.deepEqual(row.dpmInFlight, { key: 'alpha:9:5' }, 'and says the fix is in flight, undelivered')
    die('f9k') // the app dies before the masking answers
  } finally {
    sm['mask'] = realMask
    sm['maskEnabled'] = realEnabled
  }
  const { k, hk } = await reboot('fk')
  for (const reject of hung) reject(new Error('the app died'))
  assert.equal(k.sessions.dpmSent('fk', 'alpha:9:5'), 'unknown', 'forgotten: DPM sends it again')
  const s = k.sessions['sessions'].get('fk')
  assert.equal(s.recovering, false, 'nothing to resume')
  hk.agent('fk', async () => (k.sessions['onComplete']('fk', { version: 1, outcome: 'changes', commit: { subject: 'x' } }), {}))
  await k.sessions.dpmSend('fk', { key: 'alpha:9:5', text: 'Fix it', line: { ...LINE, task: 'f9k' } })
  const e = await until(() => hk.settledOf('fk')[0], 'the resent fix settles')
  assert.deepEqual([e.turn.origin, e.turn.key, e.turn.outcome], ['dpm', 'alpha:9:5', 'changes'])
  assert.ok(k.sessions.checkpointBefore('fk', e.turn.turnId)?.length)
})
