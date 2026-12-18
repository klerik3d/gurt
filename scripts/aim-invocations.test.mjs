// AIM step 1, part 3 (docs/requirements-invocations.md): an invocation through
// the real session manager, and what the journal says about it. A headless
// kernel on a temp GURT_ROOT with a fake agent (as scripts/rpm-session-turns
// and scripts/dpm-session-turns): every case checks the state AND the journal
// (`kernel.ledger.read`).
//
//   node --test scripts/aim-invocations.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { bundle } from './lib/bundle.mjs'
import { validate } from './lib/mini-schema.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const S = (rel) => JSON.stringify(path.join(ROOT, rel))
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-aim-inv-'))
process.env.GURT_ROOT = GURT_ROOT
const outfile = path.join(os.tmpdir(), `gurt-aim-inv-${process.pid}.mjs`)
await bundle({
  stdin: {
    contents:
      `export { createKernel } from ${S('src/main/kernel.ts')}\n` +
      `export { flushSync } from ${S('src/main/log.ts')}\n` +
      `export * from ${S('src/shared/aim/index.ts')}`,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  outfile
})
const m = await import(pathToFileURL(outfile).href)
const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/shared/aim/ledger.v1.schema.json'), 'utf8'))

const ws = 'w'
const MIN = 60_000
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
  if (process.env.GURT_KEEP_LEDGER) fs.cpSync(path.join(GURT_ROOT, 'ledger'), process.env.GURT_KEEP_LEDGER, { recursive: true })
  fs.rmSync(outfile, { force: true })
  fs.rmSync(GURT_ROOT, { recursive: true, force: true })
})

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))
async function until(fn, what) {
  for (let i = 0; i < 300; i++) {
    const v = await fn()
    if (v) return v
    await tick(15)
  }
  throw new Error(`never: ${what}`)
}

const rowOf = (task, id) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(GURT_ROOT, ws, task, 'sessions.json'), 'utf8')).find((r) => r.info.id === id)
  } catch {
    return undefined // not written yet
  }
}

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
    protocol: {
      prompt: async (_sessionId, prompt) => {
        const sc = (scripts[s.info.id] ??= { run: async () => ({}), texts: [] })
        sc.n = (sc.n ?? 0) + 1
        sc.texts.push(prompt[0].text)
        return { stopReason: 'end_turn', ...(await sc.run(sc.n)) }
      },
      cancel() {}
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
  /** A typed prompt, and wait for its logical turn to settle (executor, reviewer). */
  async function turn(id, text = 'go') {
    const before = settled.filter((e) => e.sessionId === id).length
    await kernel.sessions.prompt(id, text)
    await until(() => settled.filter((e) => e.sessionId === id).length > before, `${id} settles`)
  }
  return { agent, started, turn, settled, scripts }
}

const kernel = m.createKernel()
const h = wire(kernel)
await kernel.ready
kernel.proactive.stop()
const sm = kernel.sessions
const live = (id) => sm['sessions'].get(id)
const complete = (id, p) => sm['onComplete'](id, p)
const NO_CHANGES = { version: 1, outcome: 'no_changes' }
const CHANGES = { version: 1, outcome: 'changes', commit: { subject: 'fix' } }
const LIMIT = () => new Error('429 too many requests — limit will reset in 2 hours ERR-MARKER')

/** The session's journal, once `ready(events)` holds. */
const journal = (id, ready) =>
  until(async () => {
    const es = await kernel.ledger.read({ session: id })
    return ready(es) ? es : undefined
  }, `the journal of ${id}`)
const ended = (n = 1) => (es) => es.filter((e) => e.type === 'invocation.ended').length >= n
const D = (e) => e.data
/** One short line per event. */
function brief(e) {
  const d = D(e)
  switch (e.type) {
    case 'session.started': return 'session.started'
    case 'invocation.submitted': return `submitted:${d.via}`
    case 'invocation.continued': return `continued:${d.kind}:${d.via}`
    case 'invocation.dropped': return `dropped:${d.reason}:${d.via}`
    case 'turn.started': return `turn.started:${d.n}:${d.kind}`
    case 'turn.ended': return `turn.ended:${d.n}:${d.kind}:${d.outcome}`
    case 'invocation.ended': return `ended:${d.outcome}:${d.turns}`
    default: return e.type
  }
}
/** The account's hold on a limited session lifts; its queue drains again. */
async function liftHold(id) {
  sm['limitHold'] = () => undefined
  live(id).info.limitedUntil = undefined
  void sm['drainPending'](live(id))
}

// --- 1, 2 ---------------------------------------------------------------------------
test('1: a typed message to an executor — submitted, two turns (initial, nudge), ended no_changes; the invocation is closed', async () => {
  h.started('e1', 't1')
  h.agent('e1', async (n) => {
    sm['push'](live('e1'), { kind: 'agent', text: `REPLY-MARKER ${n}` })
    if (n === 2) complete('e1', NO_CHANGES)
    return {}
  })
  await h.turn('e1', 'PROMPT-MARKER one')
  const es = await journal('e1', ended())
  assert.deepEqual(es.map(brief), [
    'submitted:user',
    'turn.started:1:initial',
    'turn.ended:1:initial:ok',
    'turn.started:2:nudge',
    'turn.ended:2:nudge:ok',
    'ended:no_changes:2'
  ])
  for (const e of es) {
    assert.deepEqual(e.actor, { kind: 'user' })
    assert.equal(e.cause.correlation, 'session:e1')
    assert.equal(e.subject.invocation, 'inv:e1:1')
    assert.equal(e.subject.session, 'e1')
  }
  assert.deepEqual(es.filter((e) => e.type.startsWith('turn')).map((e) => e.subject.turn), ['inv:e1:1/1', 'inv:e1:1/1', 'inv:e1:1/2', 'inv:e1:1/2'])
  assert.equal(D(es.at(-1)).logicalTurn, 'e1:1', 'the logical turn RPM sees, by its own id')
  assert.equal(live('e1').openInv, undefined, 'closed')
  assert.equal(live('e1').invSeq, 1)
  assert.equal(rowOf('t1', 'e1').openInv, undefined, 'and closed on disk')
  assert.equal(rowOf('t1', 'e1').invSeq, 1, 'the counter is persisted')
})

test('2: the second message is the second invocation', async () => {
  h.agent('e1', async () => (complete('e1', NO_CHANGES), {}))
  await h.turn('e1', 'PROMPT-MARKER two')
  const es = await journal('e1', ended(2))
  assert.deepEqual(es.filter((e) => e.type === 'invocation.submitted').map((e) => e.subject.invocation), ['inv:e1:1', 'inv:e1:2'])
  assert.deepEqual(es.slice(6).map(brief), ['submitted:user', 'turn.started:1:initial', 'turn.ended:1:initial:ok', 'ended:no_changes:1'])
})

// --- 3, 4, 10, 11: limits -----------------------------------------------------------
test('3: an executor cut by a limit — ended limited, a continue of the same invocation first in the queue; it finishes the invocation', async () => {
  h.started('e3', 't3', ['alpha'], { agent: 'a3' })
  h.agent('e3', async (n) => {
    if (n === 1) throw LIMIT()
    complete('e3', CHANGES)
    return {}
  })
  const s = live('e3')
  await sm.prompt('e3', 'go')
  await until(() => s.pending[0]?.continues && !s.promptRunning, 'the limit cuts the turn')
  assert.deepEqual(
    { inv: s.pending[0].inv.invocation, kind: s.pending[0].inv.kind, via: s.pending[0].inv.via, actor: s.pending[0].inv.actor },
    { inv: 'inv:e3:1', kind: 'continue', via: 'limit-continue', actor: { kind: 'user' } }
  )
  assert.equal(s.openInv?.invocation, 'inv:e3:1', 'still open: its continue waits')
  assert.equal(rowOf('t3', 'e3').openInv.invocation, 'inv:e3:1', 'and on disk')
  assert.equal(rowOf('t3', 'e3').pending[0].inv.invocation, 'inv:e3:1', 'the queue carries the tag')
  let es = await journal('e3', ended())
  assert.deepEqual(es.map(brief), [
    'submitted:user', 'turn.started:1:initial', 'turn.ended:1:initial:limited', 'continued:continue:limit-continue', 'ended:limited:1'
  ])
  const real = sm['limitHold']
  await liftHold('e3')
  await until(() => h.settled.filter((e) => e.sessionId === 'e3').length === 2, 'the continue runs')
  sm['limitHold'] = real
  es = await journal('e3', ended(2))
  assert.deepEqual(es.slice(5).map(brief), ['turn.started:2:continue', 'turn.ended:2:continue:ok', 'ended:changes:2'])
  assert.ok(es.every((e) => e.subject.invocation === 'inv:e3:1'), 'one invocation throughout')
  assert.equal(D(es.at(-1)).logicalTurn, 'e3:2')
  assert.equal(s.openInv, undefined)
})

/** A researcher (no logical turn) whose first turn the limit cuts; the hold is still on. */
async function limitedResearcher(id, task) {
  h.started(id, task, ['alpha'], { role: 'researcher', repoModes: { alpha: 'read' }, agent: `a-${id}` })
  h.agent(id, async (n) => {
    if (n === 1) throw LIMIT()
    return {}
  })
  const s = live(id)
  await sm.prompt(id, 'go')
  await until(() => s.pending[0]?.auto && !s.promptRunning, 'the limit cuts the turn')
  return s
}

test('4: a researcher cut by a limit — the continue goes to the back of the queue, same invocation', async () => {
  const s = await limitedResearcher('r4', 't4')
  assert.equal(s.pending[0].continues, undefined, 'no logical turn to carry')
  assert.deepEqual([s.pending[0].inv.invocation, s.pending[0].inv.kind, s.pending[0].inv.via], ['inv:r4:1', 'continue', 'limit-continue'])
  const real = sm['limitHold']
  await liftHold('r4')
  await until(() => h.scripts.r4.texts.length === 2 && !s.promptRunning, 'the continue runs')
  sm['limitHold'] = real
  const es = await journal('r4', ended(2))
  assert.deepEqual(es.map(brief), [
    'submitted:user', 'turn.started:1:initial', 'turn.ended:1:initial:limited', 'continued:continue:limit-continue', 'ended:limited:1',
    'turn.started:2:continue', 'turn.ended:2:continue:ok', 'ended:ok:2'
  ])
  assert.equal(D(es.at(-1)).logicalTurn, undefined, 'no logical turn for this role')
  assert.equal(s.openInv, undefined)
})

test('11: typing while an automatic continue waits drops it (user-typed) and starts a new invocation', async () => {
  const s = await limitedResearcher('r11', 't11')
  await sm.prompt('r11', 'typed meanwhile')
  assert.deepEqual(s.pending.map((p) => p.text), ['typed meanwhile'])
  assert.equal(s.pending[0].inv.invocation, 'inv:r11:2')
  assert.equal(s.openInv, undefined, 'the dropped continue left nothing open')
  let es = await journal('r11', (e) => e.filter((x) => x.type === 'invocation.submitted').length === 2 && e.some((x) => x.type === 'invocation.dropped'))
  assert.deepEqual(es.slice(5).map(brief), ['dropped:user-typed:limit-continue', 'submitted:user'])
  assert.equal(es.find((e) => e.type === 'invocation.dropped').subject.invocation, 'inv:r11:1')
  const real = sm['limitHold']
  await liftHold('r11')
  await until(() => h.scripts.r11.texts.length === 2 && !s.promptRunning, 'the typed message runs')
  sm['limitHold'] = real
  es = await journal('r11', ended(2))
  assert.deepEqual(es.slice(7).map(brief), ['turn.started:1:initial', 'turn.ended:1:initial:ok', 'ended:ok:1'])
  assert.equal(h.scripts.r11.texts[1], 'typed meanwhile', 'the continue never reached the agent')
})

test('10: a proactive run cut by a limit is not continued — ended limited, nothing open', async () => {
  h.started('p10', 't10', ['alpha'], { role: 'proactive', repoModes: { alpha: 'read' }, agent: 'a-p10' })
  h.agent('p10', async () => {
    throw LIMIT()
  })
  const s = live('p10')
  await sm.prompt('p10', 'go')
  const es = await journal('p10', ended())
  assert.deepEqual(es.map(brief), ['submitted:user', 'turn.started:1:initial', 'turn.ended:1:initial:limited', 'ended:limited:1'])
  assert.equal(s.pending.length, 0, 'no continue, as before')
  assert.equal(s.openInv, undefined)
})

// --- 5, 6: restart --------------------------------------------------------------------
/** This kernel life stops writing `task` from now on, as if the app had died. */
function die(k, task) {
  const ev = k.sessions['events']
  const persist = ev.persist
  const append = ev.appendLog
  ev.persist = (w, t, records) => (t === task ? undefined : persist(w, t, records))
  ev.appendLog = (w, t, id, records) => (t === task ? Promise.resolve() : append(w, t, id, records))
}

test('5: a restart in the middle of a turn resumes the same invocation (resume, n = turns + 1)', async () => {
  h.started('e5', 't5')
  h.agent('e5', () => new Promise(() => {})) // the app dies while the agent works
  void sm.prompt('e5', 'go')
  await until(() => rowOf('t5', 'e5')?.interrupted && rowOf('t5', 'e5').openInv?.turns === 1, 'the turn is on disk as interrupted, with its invocation')
  assert.equal(rowOf('t5', 'e5').openInv.invocation, 'inv:e5:1')
  die(kernel, 't5')

  const k2 = (await import(`${pathToFileURL(outfile).href}?boot=2`)).createKernel()
  const h2 = wire(k2)
  await k2.ready
  k2.sessions.patchContainer('e5', { status: 'running', id: 'container-e5', remoteWorkspaceFolder: '/app', repos: ['alpha'] })
  const s2 = k2.sessions['sessions'].get('e5')
  assert.equal(s2.openInv.invocation, 'inv:e5:1', 'restored')
  assert.equal(s2.invSeq, 1)
  h2.agent('e5', async () => (k2.sessions['onComplete']('e5', NO_CHANGES), {}))
  await k2.sessions.resumeInterrupted('e5')
  await until(() => h2.settled.some((e) => e.sessionId === 'e5'), 'the resumed turn settles')
  const es = await until(async () => {
    const all = await k2.ledger.read({ session: 'e5' })
    return all.some((e) => e.type === 'invocation.ended') ? all : undefined
  }, 'the journal of e5')
  assert.deepEqual(es.map(brief), [
    'submitted:user', 'turn.started:1:initial', 'continued:resume:restart-resume', 'turn.started:2:resume', 'turn.ended:2:resume:ok', 'ended:no_changes:2'
  ])
  assert.ok(es.every((e) => e.subject.invocation === 'inv:e5:1'))
  assert.match(h2.scripts.e5.texts[0], /application restarted/)
  assert.equal(k2.sessions['sessions'].get('e5').openInv, undefined)
})

test('6: a record from before step 1 (no openInv, a queued prompt with no tag) runs as a legacy invocation', async () => {
  scope('t6')
  sm.restore([
    {
      info: { id: 'e6', env: 'dev', role: 'executor', repos: ['alpha'], repoModes: { alpha: 'write' }, task: 't6', workspace: ws, title: 'e6', agent: 'a1', state: 'started', mcp: [], startPrompt: 'x' },
      acpSessionId: 'acp-e6',
      log: [],
      pending: [{ id: 'old', text: 'LEGACY-PROMPT', queuedAt: new Date().toISOString() }]
    }
  ])
  sm.patchContainer('e6', { status: 'running', id: 'container-e6', remoteWorkspaceFolder: '/app', repos: ['alpha'] })
  h.agent('e6', async () => (complete('e6', NO_CHANGES), {}))
  await sm['drainPending'](live('e6'))
  const es = await journal('e6', ended())
  assert.deepEqual(es.map(brief), ['submitted:user', 'turn.started:1:initial', 'turn.ended:1:initial:ok', 'ended:no_changes:1'])
  for (const e of es) {
    assert.equal(e.legacy, true)
    assert.deepEqual(e.actor, { kind: 'unknown' })
    assert.equal(e.cause.correlation, 'session:e6')
  }
})

// --- 7, 8, 9: processes ------------------------------------------------------------------
const RPM_LINE = { executor: 'e7', run: 3, seq: 1, from: 'rpm', to: 'executor', items: [], kind: 'handoff', text: 'RPM-TEXT findings' }
const DPM_LINE = { ws, task: 't8', repo: 'web', n: 2, seq: 5, kind: 'fix-sent', label: 'CI red → fix sent', text: 'DPM-TEXT fix the build' }

test('7: an RPM message — actor rpm, step = its key, via rpm', async () => {
  h.started('e7', 't7')
  h.agent('e7', async () => (complete('e7', CHANGES), {}))
  await sm.rpmSend('e7', { key: 'ex:3:7', text: 'RPM-TEXT findings', line: RPM_LINE })
  const es = await journal('e7', ended())
  assert.deepEqual(es.map(brief), ['submitted:rpm', 'turn.started:1:initial', 'turn.ended:1:initial:ok', 'ended:changes:1'])
  for (const e of es) {
    assert.deepEqual(e.actor, m.rpmActor('ex:3:7'))
    assert.deepEqual(e.actor, { kind: 'process', id: 'rpm', instance: 'ex#3' })
    assert.deepEqual(e.cause, { correlation: 'rpm:ex#3', step: 'ex:3:7' })
  }
})

test('8: end to end for a DPM fix — by its step key the invocation, its two turns and its outcome; and back', async () => {
  h.started('d8', 't8', ['alpha'])
  h.agent('d8', async (n) => {
    if (n === 2) complete('d8', CHANGES)
    return {}
  })
  await sm.dpmSend('d8', { key: 'web:2:5', text: 'DPM-TEXT fix the build', line: DPM_LINE })
  await until(() => h.settled.some((e) => e.sessionId === 'd8'), 'the fix settles')
  const all = await journal('d8', ended())
  const ofStep = all.filter((e) => e.cause.step === 'web:2:5')
  const invocation = [...new Set(ofStep.map((e) => e.subject.invocation))]
  assert.equal(invocation.length, 1, 'one invocation answers the step')
  const mine = all.filter((e) => e.subject.invocation === invocation[0])
  assert.deepEqual(mine.map(brief), [
    'submitted:dpm', 'turn.started:1:initial', 'turn.ended:1:initial:ok', 'turn.started:2:nudge', 'turn.ended:2:nudge:ok', 'ended:changes:2'
  ])
  assert.deepEqual(mine.filter((e) => e.type === 'turn.started').map((e) => D(e).kind), ['initial', 'nudge'])
  assert.deepEqual(mine[0].actor, { kind: 'process', id: 'dpm', instance: `${ws}/t8/web#2` })
  assert.equal(mine[0].cause.correlation, `dpm:${ws}/t8/web#2`)
  // And back: from the invocation's id to the step.
  assert.equal(all.find((e) => e.subject.invocation === invocation[0] && e.type === 'invocation.ended').cause.step, 'web:2:5')
})

test('9: a watcher\'s wake — actor watchers, step = wake:<setAt>, via wake', async () => {
  const real = sm['drainPending']
  sm['drainPending'] = async () => {} // nothing runs: what is queued is the assertion
  try {
    await kernel.watchers.create(ws, 'rel')
    const id = sm.listForTask(ws, 'rel')[0].id
    const s = live(id)
    s.info.state = 'started'
    const now = Date.now()
    s.info.watcher = { startedAt: new Date(now).toISOString(), deadlineAt: new Date(now + 8 * 60 * MIN).toISOString(), wakeups: 0 }
    const setAt = new Date(now - 12 * MIN).toISOString()
    s.info.wake = { at: new Date(now - 2 * MIN).toISOString(), setAt, note: 'look at #412' }
    sm.schedule()
    await until(() => s.pending.length, 'the wake is queued')
    assert.deepEqual(s.pending[0].inv, {
      invocation: `inv:${id}:1`, actor: m.watcherActor(ws, 'rel'), cause: { correlation: `watcher:${ws}/rel`, step: `wake:${setAt}` }, kind: 'initial', via: 'wake'
    })
    const es = await journal(id, (e) => e.some((x) => x.type === 'invocation.submitted'))
    assert.deepEqual(es.map(brief), ['submitted:wake'])
    assert.deepEqual(es[0].actor, { kind: 'process', id: 'watchers', instance: `${ws}/rel` })
    assert.deepEqual(es[0].cause, { correlation: `watcher:${ws}/rel`, step: `wake:${setAt}` })
    // Pause takes it back (uncounted): a drop with its reason. (The pass queues the wake again at once —
    // this test never switches the config's wakeups off — which is a second submission.)
    sm.holdWakes(id)
    const after = await journal(id, (e) => e.some((x) => x.type === 'invocation.dropped'))
    assert.deepEqual(after.slice(0, 2).map(brief), ['submitted:wake', 'dropped:paused:wake'])
    assert.equal(after[1].subject.invocation, es[0].subject.invocation)
  } finally {
    sm['drainPending'] = real
  }
})

test('17: the continue is cancelled while the cut turn is being written — nothing stays open', async () => {
  h.started('e17', 't17', ['alpha'], { agent: 'a17' })
  h.agent('e17', async () => {
    throw LIMIT()
  })
  const s = live('e17')
  const realPersist = sm['persistNow']
  let cancelled = false
  sm['persistNow'] = function (x) {
    // settleTurn's write: the user cancels the row meanwhile, with the turn still settling.
    if (x === s && s.promptRunning && s.pending[0]?.continues && !cancelled) {
      cancelled = true
      assert.ok(sm.cancelPending('e17', s.pending[0].id) === undefined)
    }
    return realPersist.call(this, x)
  }
  try {
    await sm.prompt('e17', 'go')
    await until(() => cancelled && !s.promptRunning, 'the cut turn settles')
  } finally {
    sm['persistNow'] = realPersist
  }
  assert.equal(s.pending.length, 0)
  assert.equal(s.openInv, undefined, 'closed once the write was done')
  const es = await journal('e17', ended())
  assert.deepEqual(es.map(brief).slice(-3), ['continued:continue:limit-continue', 'dropped:cancelled:limit-continue', 'ended:limited:1'])
})

test('18: resuming a record with no open invocation journals a legacy submit and the resume', async () => {
  scope('t18')
  sm.restore([
    {
      info: { id: 'e18', env: 'dev', role: 'executor', repos: ['alpha'], repoModes: { alpha: 'write' }, task: 't18', workspace: ws, title: 'e18', agent: 'a1', state: 'started', mcp: [], startPrompt: 'x' },
      acpSessionId: 'acp-e18',
      log: [],
      interrupted: true
    }
  ])
  sm.patchContainer('e18', { status: 'running', id: 'container-e18', remoteWorkspaceFolder: '/app', repos: ['alpha'] })
  h.agent('e18', async () => (complete('e18', NO_CHANGES), {}))
  await sm.resumeInterrupted('e18')
  const es = await journal('e18', ended())
  assert.deepEqual(es.map(brief), ['submitted:restart-resume', 'continued:resume:restart-resume', 'turn.started:1:resume', 'turn.ended:1:resume:ok', 'ended:no_changes:1'])
  assert.ok(es.every((e) => e.legacy === true && e.actor.kind === 'unknown'))
})

// --- the start prompt ---------------------------------------------------------------------
test('16: the start prompt is an invocation (via start) of whoever started the session; session.started precedes it', async () => {
  scope('t16')
  const by = { actor: m.rpmActor('ex:9:1'), cause: m.rpmCause('ex:9:1') }
  sm.restore([
    {
      info: { id: 'e16', env: 'dev', role: 'executor', repos: ['alpha'], repoModes: { alpha: 'write' }, task: 't16', workspace: ws, title: 'e16', agent: 'a1', state: 'draft', mcp: [], startPrompt: 'START-PROMPT-MARKER', started: by },
      log: []
    }
  ])
  h.agent('e16', async () => (complete('e16', NO_CHANGES), {}))
  const saved = { resolve: kernel.containers.resolveLaunch, attachMcp: sm['attachMcp'], connection: sm['connection'], skills: sm['materializeSkills'], auto: sm['applyAutoAllow'] }
  kernel.containers.resolveLaunch = async () => ({ remoteWorkspaceFolder: '/app', agent: { id: 'stub-kind' } })
  sm['attachMcp'] = async () => []
  sm['materializeSkills'] = async () => {}
  sm['applyAutoAllow'] = async () => {}
  const attached = await sm.attach(live('e16'))
  sm['connection'] = async () => ({
    ...attached,
    protocol: {
      ...attached.protocol,
      version: 1,
      capabilities: { fork: false, modes: true, clientFs: false, clientTerminal: false, resumeReplays: true },
      newSession: async () => ({ sessionId: 'acp-e16' })
    }
  })
  try {
    await sm['startSession']('e16', 'user')
  } finally {
    kernel.containers.resolveLaunch = saved.resolve
    sm['attachMcp'] = saved.attachMcp
    sm['connection'] = saved.connection
    sm['materializeSkills'] = saved.skills
    sm['applyAutoAllow'] = saved.auto
  }
  const es = await journal('e16', ended())
  assert.deepEqual(es.map(brief), ['session.started', 'submitted:start', 'turn.started:1:initial', 'turn.ended:1:initial:ok', 'ended:no_changes:1'])
  for (const e of es) {
    assert.deepEqual(e.actor, by.actor)
    assert.deepEqual(e.cause, by.cause)
  }
  assert.equal(es[0].data.role, 'executor')
  assert.equal(es[0].data.agent, 'a1')
})

// --- the journal as a whole ---------------------------------------------------------------
test('13: every event of the cases above passes the schema, and all seven types were seen', async () => {
  const all = await kernel.ledger.read({})
  assert.ok(all.length > 50)
  const bad = all.flatMap((e) => validate(schema, e).map((err) => `${e.type}: ${err}`))
  assert.deepEqual(bad, [])
  assert.deepEqual(
    [...new Set(all.map((e) => e.type))].sort(),
    ['invocation.continued', 'invocation.dropped', 'invocation.ended', 'invocation.submitted', 'session.started', 'turn.ended', 'turn.started']
  )
})

test('14: no prompt, reply or error text is in the journal', async () => {
  const markers = ['PROMPT-MARKER', 'REPLY-MARKER', 'ERR-MARKER', 'LEGACY-PROMPT', 'RPM-TEXT', 'DPM-TEXT', 'START-PROMPT-MARKER', 'typed meanwhile', 'look at #412']
  // The markers are real: they are in the sessions' own records.
  const chat = JSON.stringify(sm.snapshot('e1').entries) + JSON.stringify(sm.snapshot('e7').entries) + JSON.stringify(sm.snapshot('d8').entries)
  for (const mk of ['PROMPT-MARKER', 'REPLY-MARKER', 'RPM-TEXT', 'DPM-TEXT']) assert.ok(chat.includes(mk), `${mk} is in a chat`)
  const dir = path.join(GURT_ROOT, 'ledger')
  const raw = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n')
  assert.ok(raw.length > 1000)
  for (const mk of markers) assert.equal(raw.includes(mk), false, `${mk} is not in the journal`)
})

test('15: the accounting record of a round-trip carries its invocation, turn, kind, actor and cause', async () => {
  const mine = kernel.usage.list().filter((r) => r.sessionId === 'e1')
  assert.deepEqual(mine.map((r) => [r.invocation, r.turn, r.turnKind]), [
    ['inv:e1:1', 'inv:e1:1/1', 'initial'],
    ['inv:e1:1', 'inv:e1:1/2', 'nudge'],
    ['inv:e1:2', 'inv:e1:2/1', 'initial']
  ])
  assert.deepEqual(mine[0].actor, { kind: 'user' })
  assert.equal(mine[0].correlation, 'session:e1')
  assert.equal(mine[0].step, undefined)
  const rpm = kernel.usage.list().find((r) => r.sessionId === 'e7')
  assert.deepEqual([rpm.step, rpm.correlation], ['ex:3:7', 'rpm:ex#3'])
})

test('12: a journal that cannot be written never stops a turn; the failure is logged', async () => {
  const dir = path.join(GURT_ROOT, 'ledger')
  fs.renameSync(dir, `${dir}.aside`)
  fs.writeFileSync(dir, 'not a directory') // every append now fails
  h.agent('e1', async () => (complete('e1', NO_CHANGES), {}))
  await h.turn('e1', 'after the journal broke')
  assert.equal(h.settled.filter((e) => e.sessionId === 'e1').length, 3, 'session.settled came')
  await tick(100)
  m.flushSync()
  const log = fs.readFileSync(path.join(GURT_ROOT, 'logs', 'gurt.log'), 'utf8')
  assert.match(log, /ledger\.write\.fail/)
  assert.equal(live('e1').openInv, undefined)
  fs.rmSync(dir, { force: true })
  fs.renameSync(`${dir}.aside`, dir)
})
