// Agent events (docs/requirements-agent-events.md §8, §9), an orchestrator
// (role `watcher`) woken by events, headless (§12 item 4): a burst, a turn, a
// pause and a hold each give one wake; a pending `wake_me` survives; a wakeup or
// a fired watch plus events give one wake, counted once; the deadline's final
// wake lists events; Esc and Dismiss move the position; a restart between queue
// and take re-delivers once; a typed message carries pending events in ONE turn;
// 31 events list 30 and take 31; a whole day on one `wake_me(1440)`; the
// timeline entry carries the events; the orchestrator's `create_session`.
//
// Time: events are aged by hand (their `at` moved into the past), and instants
// are set relative to now, as scripts/watchers.test.mjs does.
//
//   node scripts/watcher-events.test.mjs
import { test, after } from 'node:test'
import { bundle } from './lib/bundle.mjs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-watcher-events-'))
process.env.GURT_ROOT = GURT_ROOT
const outfile = path.join(os.tmpdir(), `gurt-watcher-events-${process.pid}.mjs`)
const S = (rel) => JSON.stringify(path.join(ROOT, rel))

await bundle({
  stdin: {
    contents:
      `export { createKernel } from ${S('src/main/kernel.ts')}\n` +
      `export { SUBSCRIBER_MAX_DELAY_MINUTES } from ${S('src/shared/agentEvents.ts')}`,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  outfile
})
const m = await import(pathToFileURL(outfile).href)

after(() => {
  fs.rmSync(outfile, { force: true })
  fs.rmSync(GURT_ROOT, { recursive: true, force: true })
})

const MIN = 60_000
const ws = 'w'
fs.mkdirSync(path.join(GURT_ROOT, ws), { recursive: true })
fs.writeFileSync(
  path.join(GURT_ROOT, ws, 'workspace.json'),
  JSON.stringify({
    repos: [{ name: 'alpha', url: 'https://github.com/o/alpha.git' }],
    envs: [{ name: 'dev', image: 'x', repo: 'alpha' }],
    defaultAgent: 'a1',
    eventTopics: [
      { id: 'slack-dm', label: 'Slack DM', description: 'A direct message to the user.' },
      { id: 'slack-mention', label: 'Slack mention', description: 'An @-mention of the user.' }
    ]
  })
)
fs.writeFileSync(path.join(GURT_ROOT, ws, 'agents.json'), JSON.stringify({}))

const kernel = m.createKernel()
await kernel.ready
kernel.proactive.stop()
const sm = kernel.sessions
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))
/** Until a queued wake's own write has landed: the drain delivers it only then
 *  (§5.1). Waited for, not guessed with a fixed tick: on a loaded CI runner the
 *  write can take longer than any short sleep. */
async function landed(live) {
  for (let i = 0; i < 500 && live.wakeWriting; i++) await tick(10)
  assert.equal(live.wakeWriting, undefined, "the wake's write never landed")
}
/** Until `n` turns have run (a prompt drains in the background). */
async function turns(r, n) {
  for (let i = 0; i < 500 && r.ran.length < n; i++) await tick(10)
}
const info = (id) => sm.sessionInfo(id)
const queued = (id) => sm['sessions'].get(id).pending
const position = (id) => info(id).watcher.events?.position
const realDrain = Object.getPrototypeOf(sm).drainPending
// Nothing runs unless a test swaps the real drain back in.
sm['drainPending'] = async () => {}

let n = 0
/** An orchestrator subscribed to `subscriptions`, staged as started at the log's head. */
async function stage(patch = {}, subscriptions = ['slack-dm']) {
  const name = `orch-${++n}`
  await kernel.watchers.create(ws, name, { subscriptions })
  const id = sm.listForTask(ws, name)[0].id
  const live = sm['sessions'].get(id)
  live.info.state = 'started'
  const now = Date.now()
  live.info.watcher = {
    startedAt: new Date(now).toISOString(),
    deadlineAt: new Date(now + 8 * 3_600_000).toISOString(),
    wakeups: 0,
    events: { position: kernel.events.head(ws) },
    ...patch
  }
  return { id, live, name }
}

/** Emit `k` events; each is then made `agoMs` old (the 30 s coalescing). */
async function burst(k, topic = 'slack-dm', agoMs = MIN) {
  const ids = []
  for (let i = 0; i < k; i++) {
    const r = await kernel.events.emit(ws, { topic, from: { kind: 'gurt' }, text: `${topic} #${i}` })
    ids.push(r.id)
  }
  for (const e of kernel.events.list(ws)) if (ids.includes(e.id)) e.at = new Date(Date.now() - agoMs).toISOString()
  return ids
}

/** The real drain, with a turn that only records what it was given — for
 *  `only` (a test's own session); other staged sessions' turns are dropped. */
function running(only) {
  const ran = []
  sm['drainPending'] = realDrain.bind(sm)
  sm['runPrompt'] = async (s, text) => {
    if (s.info.id === only) ran.push({ id: s.info.id, text, taken: s.takenEvents })
    s.takenEvents = undefined
  }
  return {
    ran,
    stop() {
      sm['drainPending'] = async () => {}
      delete sm['runPrompt']
    }
  }
}

test('a watcher created with subscriptions defaults maxDelayMinutes to 1440; others keep 240', async () => {
  await kernel.watchers.create(ws, 'plain')
  const views = kernel.watchers.views(ws)
  assert.equal(views.find((v) => v.name === 'plain').config.maxDelayMinutes, 240)
  await kernel.watchers.create(ws, 'subbed', { subscriptions: ['slack-dm', 'pr.merged'] })
  const v = kernel.watchers.views(ws).find((x) => x.name === 'subbed')
  assert.equal(v.config.maxDelayMinutes, m.SUBSCRIBER_MAX_DELAY_MINUTES)
  assert.deepEqual(v.config.subscriptions, ['slack-dm', 'pr.merged'])
  // A draft that gains its first subscriptions takes the default too.
  await kernel.watchers.update(ws, 'plain', { subscriptions: ['slack-mention'] })
  assert.equal(kernel.watchers.views(ws).find((x) => x.name === 'plain').config.maxDelayMinutes, 1440)
  await assert.rejects(() => kernel.watchers.create(ws, 'bad', { subscriptions: ['nope'] }), /no event topic "nope"/)
  await assert.rejects(() => kernel.watchers.update(ws, 'plain', { subscriptions: ['Not An Id'] }), /not a topic id/)
})

test('a burst coalesces: nothing before 30 s, then ONE event wake; the wakeup stays pending', async () => {
  const { id, live } = await stage()
  const wake = { at: new Date(Date.now() + 120 * MIN).toISOString(), setAt: new Date().toISOString(), note: 'end of day' }
  live.info.wake = wake
  await burst(3, 'slack-dm', 0)
  sm.schedule()
  assert.equal(queued(id).length, 0, 'inside the 30 s nothing is queued')
  for (const e of kernel.events.list(ws)) e.at = new Date(Date.now() - MIN).toISOString()
  sm.schedule()
  sm.schedule()
  assert.equal(queued(id).length, 1, 'one wake for the burst, never two')
  const o = queued(id)[0].origin
  assert.equal(o.events.only, true)
  assert.match(queued(id)[0].text, /^📨 3 events since .* — wakeup 1\/50\./)
  assert.deepEqual(info(id).wake, wake, 'a pending wake_me survives an event wake')
  assert.equal(info(id).watcher.wakeups, 0, 'counted when taken')
  await tick()
})

test('a turn, a pause and a plan hold each hold events back; afterwards ONE wake carries them all', async () => {
  const { id, live, name } = await stage({}, ['slack-mention'])
  live.busy = true
  await burst(2, 'slack-mention')
  sm.schedule()
  assert.equal(queued(id).length, 0, 'a turn is running')
  await burst(1, 'slack-mention')
  live.busy = false
  sm.schedule()
  assert.equal(queued(id).length, 1, 'after the turn: one wake')
  await landed(live)
  const r = running(id)
  try {
    await sm['drainPending'](live)
    assert.equal(r.ran.length, 1)
    assert.equal(r.ran[0].taken.entry.total, 3, 'everything pending when taken rides it')
  } finally {
    r.stop()
  }
  assert.equal(info(id).watcher.wakeups, 1)

  await kernel.watchers.update(ws, name, { wakeups: false })
  await burst(2, 'slack-mention')
  sm.schedule()
  assert.equal(queued(id).length, 0, 'paused: no unattended turn')
  await kernel.watchers.update(ws, name, { wakeups: true })
  assert.equal(queued(id).length, 1, 'resumed: one wake for what came while paused')
  live.pending = []

  live.info.limitedUntil = new Date(Date.now() + 60 * MIN).toISOString()
  sm.schedule()
  assert.equal(queued(id).length, 0, 'a plan hold: the wake waits')
  live.info.limitedUntil = undefined
  sm.schedule()
  assert.equal(queued(id).length, 1, 'the hold lifted: one wake')
  live.pending = []
  await tick()
})

test('a wakeup or a fired watch due with events gives ONE wake, counted once', async () => {
  const a = await stage({}, ['slack-dm'])
  a.live.info.wake = { at: new Date(Date.now() - MIN).toISOString(), setAt: new Date(Date.now() - 30 * MIN).toISOString(), note: 'look' }
  await burst(2, 'slack-dm', 5_000) // inside their 30 s: they ride the wakeup anyway
  sm.schedule()
  assert.equal(queued(a.id).length, 1)
  const o = queued(a.id)[0].origin
  assert.ok(o.at && o.events && !o.events.only, 'the wakeup is the wake; it carries the events')
  assert.match(queued(a.id)[0].text, /Wakeup 1\/50/)
  await landed(a.live)
  const r = running(a.id)
  try {
    await sm['drainPending'](a.live)
    assert.equal(r.ran.length, 1, 'one turn')
    assert.equal(r.ran[0].taken.standalone, false, 'the block follows the wake text')
    assert.match(r.ran[0].taken.block, /they ride this turn/)
  } finally {
    r.stop()
  }
  assert.equal(info(a.id).watcher.wakeups, 1, 'counted once')

  const b = await stage({}, ['slack-mention'])
  const at = new Date(Date.now() - MIN).toISOString()
  b.live.info.watcher = {
    ...info(b.id).watcher,
    watch: { command: 'true', everySeconds: 60, wakeWhen: 'exit0', timeoutAt: new Date(Date.now() + 60 * MIN).toISOString(), setAt: at, polls: 3, failedInARow: 0, fired: { at, reason: 'condition', out: 'ok' } }
  }
  await burst(1, 'slack-mention')
  sm.schedule()
  assert.equal(queued(b.id).length, 1)
  assert.match(queued(b.id)[0].text, /Watch fired/)
  assert.ok(queued(b.id)[0].origin.events, 'the watch wake carries the events')
  b.live.pending = []
  await tick()
})

test("the deadline's final wake lists the pending events", async () => {
  const { id, live } = await stage({ deadlineAt: new Date(Date.now() - MIN).toISOString() }, ['slack-dm'])
  await burst(2, 'slack-dm')
  sm.schedule()
  assert.equal(queued(id).length, 1)
  assert.equal(queued(id)[0].origin.final, 'deadline')
  assert.ok(queued(id)[0].origin.events)
  await landed(live)
  const r = running(id)
  try {
    await sm['drainPending'](live)
    assert.match(r.ran[0].text, /The deadline .* has come/)
    assert.equal(r.ran[0].taken.entry.total, 2, 'the events ride the final wake')
  } finally {
    r.stop()
  }
  assert.equal(info(id).watcher.final, 'deadline')
  assert.equal(info(id).watcher.wakeups, 0, 'uncounted')
})

test('Esc withdraws a queued event wake and moves the position to its upTo; Dismiss does it with nothing queued', async () => {
  const { id, live } = await stage({}, ['slack-dm'])
  const ids = await burst(2, 'slack-dm')
  sm.schedule()
  assert.equal(queued(id).length, 1)
  sm.clearPending(id)
  assert.equal(queued(id).length, 0)
  assert.equal(position(id), ids.at(-1), 'Esc moved the position past them')
  assert.equal(info(id).watcher.end, undefined)

  const more = await burst(2, 'slack-dm', 5_000)
  sm.schedule()
  assert.equal(queued(id).length, 0, 'still inside the 30 s')
  kernel.watchers.dismissEvents(ws, info(id).task)
  assert.equal(position(id), more.at(-1), 'Dismiss: every pending event set aside')
  for (const e of kernel.events.list(ws)) e.at = new Date(Date.now() - MIN).toISOString()
  sm.schedule()
  assert.equal(queued(id).length, 0, 'nothing pending: no wake')

  const last = await burst(1, 'slack-dm')
  sm.schedule()
  assert.equal(queued(id).length, 1)
  sm.cancelWake(id)
  assert.equal(position(id), last.at(-1), 'the row\'s Cancel does the same')
  void live
})

test('a restart between queue and take re-delivers once: the position moves only in the take', async () => {
  const { id, live, name } = await stage({}, ['slack-dm'])
  const before = position(id)
  const ids = await burst(2, 'slack-dm')
  sm.schedule()
  await landed(live)
  const file = path.join(GURT_ROOT, ws, name, 'sessions.json')
  const onDisk = () => JSON.parse(fs.readFileSync(file, 'utf8')).find((r) => r.info.id === id)
  assert.equal(onDisk().info.watcher.events.position, before, 'queued: the position is unmoved on disk')
  assert.ok(onDisk().pending.some((p) => p.origin?.events?.upTo === ids.at(-1)), 'the queued wake is on disk: a restart drains it')
  const r = running(id)
  try {
    await sm['drainPending'](live)
    assert.equal(r.ran.length, 1)
    assert.equal(position(id), ids.at(-1), 'taken: moved in the take')
    // The take's write is the turn's first persist; the stubbed turn does none.
    await sm['persistNow'](live)
    assert.equal(onDisk().info.watcher.events.position, ids.at(-1))
    // Nothing left to deliver a second time.
    live.pending.push({ id: 'pt', text: 'anything new?' })
    await sm['drainPending'](live)
    assert.equal(r.ran.length, 2)
    assert.equal(r.ran[1].taken, undefined, 'no event twice')
  } finally {
    r.stop()
  }
})

test('a typed message with events pending: ONE turn, position moved, wakeups unchanged', async () => {
  const { id, live } = await stage({}, ['slack-dm'])
  const ids = await burst(2, 'slack-dm')
  sm.schedule()
  assert.equal(queued(id).length, 1, 'an event wake is queued')
  await landed(live)
  const r = running(id)
  try {
    await sm.prompt(id, 'what is new?')
    await turns(r, 1)
    assert.equal(r.ran.length, 1, 'one turn: the typed message replaced the event wake')
    assert.equal(r.ran[0].text, 'what is new?', 'the typed text is the prompt')
    assert.equal(r.ran[0].taken.standalone, false)
    assert.match(r.ran[0].taken.block, /^📨 2 events since .* — they ride this turn\./)
    assert.equal(position(id), ids.at(-1))
    assert.equal(info(id).watcher.wakeups, 0, 'a typed turn does not count')
    assert.equal(queued(id).length, 0, 'no event turn follows')
    // Events inside their 30 s ride it too.
    const fresh = await burst(1, 'slack-dm', 0)
    await sm.prompt(id, 'and now?')
    await turns(r, 2)
    assert.equal(r.ran.length, 2)
    assert.equal(r.ran[1].taken.entry.upTo, fresh[0])
  } finally {
    r.stop()
  }
  void live
})

test('overflow: 31 events list 30 and take 31', async () => {
  const { id, live } = await stage({}, ['slack-mention'])
  const ids = await burst(31, 'slack-mention')
  sm.schedule()
  await landed(live)
  const r = running(id)
  try {
    await sm['drainPending'](live)
    const t = r.ran[0].taken
    assert.equal(t.standalone, true, 'an event wake: the block is the prompt')
    assert.equal(r.ran[0].text, t.block)
    assert.equal(t.entry.events.length, 30)
    assert.equal(t.entry.total, 31)
    assert.match(t.block, /1 more not listed/)
    assert.equal(position(id), ids.at(-1))
  } finally {
    r.stop()
  }
})

test('the timeline entry of the turn carries the events; the agent gets the block after the text', async () => {
  const { id, live } = await stage({}, ['slack-dm'])
  live.info.wake = { at: new Date(Date.now() + 120 * MIN).toISOString(), setAt: new Date().toISOString(), note: 'n' }
  live.acpSessionId = 'acp-1'
  await burst(2, 'slack-dm')
  let blocks
  // Only this session's turn is captured: leftovers of other staged sessions drain too.
  sm['attach'] = async () => ({ protocol: { prompt: async (acp, b) => { if (acp === 'acp-1') blocks = b; return { stopReason: 'end_turn' } } } })
  sm['drainPending'] = realDrain.bind(sm)
  try {
    await sm.prompt(id, 'status?')
    for (let i = 0; i < 50 && !blocks; i++) await tick()
    await tick(50)
  } finally {
    delete sm['attach']
    sm['drainPending'] = async () => {}
  }
  assert.ok(blocks, 'the turn went out')
  const texts = blocks.filter((b) => b.type === 'text').map((b) => b.text)
  assert.ok(texts.includes('status?'))
  assert.match(texts.at(-1), /^📨 2 events/, 'the block follows the typed text')
  const entry = [...live.entries].reverse().find((e) => e.kind === 'user')
  assert.equal(entry.text, 'status?', 'the entry shows what was typed')
  assert.equal(entry.events.total, 2)
  assert.deepEqual(entry.events.events.map((e) => e.topic), ['slack-dm', 'slack-dm'])
})

test('wakeNow is never used for events', async () => {
  const { id } = await stage({}, ['slack-dm'])
  let calls = 0
  const orig = sm.wakeNow
  sm.wakeNow = (...a) => (calls++, orig.apply(sm, a))
  try {
    await burst(3, 'slack-dm')
    sm.schedule()
    assert.equal(queued(id).length, 1)
  } finally {
    sm.wakeNow = orig
  }
  assert.equal(calls, 0)
  queued(id).length = 0
})

test('a whole day: wake_me(1440) clamps to a 10 h deadline; there, ONE final wake', async () => {
  await kernel.watchers.create(ws, 'day', { subscriptions: ['slack-dm'] })
  await kernel.watchers.update(ws, 'day', { maxHours: 10 })
  const id = sm.listForTask(ws, 'day')[0].id
  const live = sm['sessions'].get(id)
  live.info.state = 'started'
  const deadlineAt = new Date(Date.now() + 10 * 3_600_000).toISOString()
  live.info.watcher = { startedAt: new Date().toISOString(), deadlineAt, wakeups: 0, events: { position: kernel.events.head(ws) } }
  const r = await kernel.watchers.hooksFor(ws, 'day', id).wakeMe({ in_minutes: 1440, note: 'the end of the day' })
  assert.equal(r.wake_at, deadlineAt, 'clamped to the deadline, not to 1440 minutes')
  // Events during the day leave it pending.
  await burst(1, 'slack-dm')
  sm.schedule()
  assert.ok(info(id).wake, 'an event wake does not consume the wakeup')
  live.pending = []
  kernel.watchers.dismissEvents(ws, 'day')
  // The deadline comes: the wakeup and the deadline are due together.
  const past = new Date(Date.now() - MIN).toISOString()
  live.info.watcher = { ...info(id).watcher, deadlineAt: past }
  live.info.wake = { ...info(id).wake, at: past }
  sm.schedule()
  sm.schedule()
  assert.equal(queued(id).length, 1, 'one final wake')
  assert.equal(queued(id)[0].origin.final, 'deadline')
  assert.equal(info(id).wake, undefined, 'the deadline wins')
  live.pending = []
})

test('read_events: within the subscriptions, never moving the position', async () => {
  const { id, name } = await stage({}, ['slack-mention'])
  const ids = await burst(3, 'slack-mention')
  await burst(1, 'slack-dm')
  const hooks = kernel.watchers.hooksFor(ws, name, id)
  const before = position(id)
  const r = await hooks.readEvents({ since: before })
  assert.deepEqual(r.events.map((e) => e.id), ids)
  assert.ok(r.events.every((e) => e.topic === 'slack-mention'))
  assert.match(r.note, /DATA/)
  assert.equal(position(id), before, 'reading moves nothing')
  assert.deepEqual((await hooks.readEvents({ since: before, limit: 2 })).more, 1)
  await assert.rejects(() => hooks.readEvents({ topics: ['slack-dm'] }), /not among your subscriptions/)
})

test('Start and Re-arm put the position at the head: no backlog', async () => {
  await kernel.watchers.create(ws, 'fresh', { subscriptions: ['slack-dm'] })
  await burst(2, 'slack-dm')
  const id = sm.listForTask(ws, 'fresh')[0].id
  sm['enqueue'] = () => {}
  try {
    await kernel.watchers.start(ws, 'fresh')
  } finally {
    delete sm['enqueue']
  }
  assert.equal(position(id), kernel.events.head(ws), 'Start: at the head')
  const live = sm['sessions'].get(id)
  live.info.state = 'started'
  sm.endWatcher(id, { outcome: 'success', summary: 's', at: new Date().toISOString(), by: 'agent' })
  await burst(2, 'slack-dm')
  await kernel.watchers.rearm(ws, 'fresh')
  assert.equal(position(id), kernel.events.head(ws), 'Re-arm: nothing from while it was finished')
  assert.equal(sm.pendingEvents(id).length, 0)
})

test("the orchestrator's create_session: inert drafts cross-task; refuses its own scope, other roles, watcher and proactive scopes", async () => {
  const { id } = await stage()
  const r = await sm.createAgentDraft(id, { role: 'researcher', repos: [], prompt: 'dig into the outage', task: 'outage-notes' })
  assert.equal(info(r.sessionId).task, 'outage-notes', 'a missing task is created')
  assert.equal(info(r.sessionId).state, 'draft', 'inert: it waits for the user')
  const ex = await sm.createAgentDraft(id, { role: 'executor', repos: ['alpha'], repoModes: { alpha: 'write' }, prompt: 'fix it', task: 'fix-login' })
  assert.equal(info(ex.sessionId).role, 'executor')
  assert.equal(info(ex.sessionId).state, 'draft')
  await assert.rejects(() => sm.createAgentDraft(id, { role: 'researcher', repos: [], prompt: 'x' }), /your own scope holds only you/)
  for (const role of ['operator', 'watcher', 'proactive', 'inspector'])
    await assert.rejects(() => sm.createAgentDraft(id, { role, repos: [], prompt: 'x', task: 'elsewhere' }), /may only draft: executor, researcher/, role)
  await assert.rejects(() => sm.createAgentDraft(id, { role: 'researcher', repos: [], prompt: 'x', task: 'plain' }), /an orchestrator's scope/)
  await kernel.proactive.create(ws, 'prod')
  await assert.rejects(() => sm.createAgentDraft(id, { role: 'researcher', repos: [], prompt: 'x', task: 'prod' }), /a proactive agent's scope/)
})
