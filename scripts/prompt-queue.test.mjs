// The composer's prompt queue: what happens to a message sent to a session that
// cannot run it yet (src/main/sessions/turns.ts, `drainPending`).
//
// The composer no longer refuses those sends — it accepts them and shows what
// is waiting, so the queue is now the thing that must not lose a message. Two
// waits put a prompt there, and only the second is reachable without an agent:
//
//   1. a turn already running — the drain loop takes the next one when it ends;
//   2. the session's clone is somebody else's. A started session whose
//      container was stopped (the queue handoff does exactly that) cannot
//      attach while another session is on the working tree, so its prompt waits
//      for the repo instead of failing against it.
//
// What is asserted here is (2) plus the two ways out of the queue, because both
// are how a queued message avoids being silently eaten: `clearPending` (Esc)
// and `cancelPending` (a row's own cancel) hand the prompt back to the caller,
// which is what lets the composer put the text where it was typed.
//
// Sessions are restored from disk already `started`: that is the one way to
// reach `prompt()` with no docker and no agent, and it is a real state (it is
// how every session comes back after a restart).
//
//   node scripts/prompt-queue.test.mjs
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

// store.ts reads GURT_ROOT at module load — set it before the import.
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-prompt-queue-'))
process.env.GURT_ROOT = GURT_ROOT

// The file's premise is "no docker, no agent", so make it true on every host —
// and not only for speed: the kernel's boot reconcile lists every container
// labelled `gurt.session` (not just this test's), removes the ones its own index
// does not know and sweeps foreign proxies and networks. Against a real daemon
// that destroys the containers of a Gurt running on the same machine. A stub
// that answers "daemon unreachable" makes the reconcile skip itself, the same on
// every machine; it must be in place before the kernel is created.
const stubBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-prompt-queue-bin-'))
fs.writeFileSync(
  path.join(stubBin, 'docker'),
  '#!/bin/sh\necho "Cannot connect to the Docker daemon (test stub)" >&2\nexit 1\n',
  { mode: 0o755 }
)
process.env.PATH = `${stubBin}${path.delimiter}${process.env.PATH ?? ''}`

const outfile = path.join(os.tmpdir(), `gurt-prompt-queue-${process.pid}.mjs`)
await bundle({
  stdin: {
    contents: `export { createKernel } from ${S('src/main/kernel.ts')}`,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  outfile
})
const { createKernel } = await import(pathToFileURL(outfile).href)

after(() => {
  fs.rmSync(outfile, { force: true })
  fs.rmSync(stubBin, { recursive: true, force: true })
  fs.rmSync(GURT_ROOT, { recursive: true, force: true })
})

const ws = 'w'
const task = 't'
fs.mkdirSync(path.join(GURT_ROOT, ws, task), { recursive: true })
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
// Every user prompt first snapshots the session's writable clones (rewind
// checkpoints, docs/requirements-session-log.md), and a missing clone fails the
// turn before the agent is asked anything. The tests below that drive
// `runPrompt` through a stubbed `attach` need that turn to get as far as the
// agent, so each repo gets an empty clone.
for (const repo of ['alpha', 'beta'])
  execFileSync('git', ['init', '-q', path.join(GURT_ROOT, ws, task, repo)], { stdio: 'ignore' })
fs.writeFileSync(path.join(GURT_ROOT, ws, task, 'task.json'), JSON.stringify({}))
fs.writeFileSync(path.join(GURT_ROOT, ws, 'agents.json'), JSON.stringify({}))

const started = (id, title, repo = 'alpha') => ({
  info: {
    id,
    env: 'dev',
    role: 'executor',
    repos: [repo],
    task,
    workspace: ws,
    title,
    agent: 'a1',
    state: 'started',
    mcp: [],
    startPrompt: 'go'
  },
  acpSessionId: `acp-${id}`
})
fs.writeFileSync(
  path.join(GURT_ROOT, ws, task, 'sessions.json'),
  JSON.stringify([
    started('sa', 'A'),
    started('sb', 'B'),
    // A second pair on their own clone, untouched by every test below: the
    // handoff trigger is asserted against sessions whose state no earlier test
    // can have moved.
    started('sc', 'C', 'beta'),
    started('sd', 'D', 'beta')
  ])
)

const kernel = createKernel()
// The boot reconcile drops every container record docker does not confirm, so
// the holder below is staged after it (see session-repo-gate.test.mjs).
await kernel.ready
kernel.sessions.patchContainer('sa', {
  status: 'running',
  id: 'container-a',
  remoteWorkspaceFolder: '/app',
  repos: ['alpha']
})

// Queueing a prompt is itself a queue-handoff trigger, so every prompt in this
// file now asks the container manager to stop the holder — stub it before the
// first one, or the tests reach for a daemon that may or may not be there.
// Recording only: a stub that also freed the clone would move the very queue
// these tests are watching.
const stops = []
kernel.containers.stop = async (id, reason) => {
  stops.push({ id, reason })
}

test('a prompt to a session whose clone is held waits instead of failing', async () => {
  await kernel.sessions.prompt('sb', 'rebase onto main')
  const snap = kernel.sessions.snapshot('sb')
  assert.equal(snap.busy, false, 'no turn was started')
  assert.deepEqual(
    snap.pending.map((p) => p.text),
    ['rebase onto main'],
    'the message is in the queue, not lost and not run'
  )
  assert.match(
    snap.pendingBlocked ?? '',
    /session "A" has "alpha"/,
    'the pane is told which session it is waiting for, by name'
  )
  // Nothing was written to the timeline: a wait is not an error.
  assert.equal(
    (kernel.sessions.snapshot('sb').entries ?? []).filter((e) => /error/.test(e.text ?? '')).length,
    0,
    'waiting for a repo never surfaces as a failed turn'
  )
})

test('the queue handoff frees a waiting prompt, not just a queued draft', () => {
  assert.deepEqual(
    kernel.sessions.holdersBlockingQueue(),
    ['sa'],
    'the idle holder is reaped for B, which has a prompt on that clone'
  )
})

test('a second prompt queues behind the first, in order', async () => {
  await kernel.sessions.prompt('sb', 'and push it')
  assert.deepEqual(
    kernel.sessions.snapshot('sb').pending.map((p) => p.text),
    ['rebase onto main', 'and push it'],
    'oldest first'
  )
})

test('one prompt can be taken back out of the queue, by id', async () => {
  const [, second] = kernel.sessions.snapshot('sb').pending
  const gone = kernel.sessions.cancelPending('sb', second.id)
  assert.equal(gone.text, 'and push it', 'the cancelled prompt is handed back, not just dropped')
  assert.deepEqual(
    kernel.sessions.snapshot('sb').pending.map((p) => p.text),
    ['rebase onto main'],
    'and only that one leaves'
  )
  assert.equal(
    kernel.sessions.cancelPending('sb', second.id),
    undefined,
    'cancelling it twice is a no-op, not a mistake with the neighbour'
  )
})

test('stopping hands the whole queue back with its context', async () => {
  await kernel.sessions.prompt('sb', 'also update the docs', [{ name: 'r.md', path: 'r.md' }])
  const dropped = kernel.sessions.clearPending('sb')
  assert.deepEqual(
    dropped.map((p) => p.text),
    ['rebase onto main', 'also update the docs'],
    'everything comes back, in order, so the composer can restore it'
  )
  assert.deepEqual(dropped[1].context, [{ name: 'r.md', path: 'r.md' }], 'chips ride along')
  assert.equal(kernel.sessions.snapshot('sb').pending, undefined, 'and the queue is empty')
  assert.equal(kernel.sessions.snapshot('sb').pendingBlocked, undefined, 'with nothing left to explain')
})

test('a released clone lets the queue move again', async () => {
  await kernel.sessions.prompt('sb', 'go on then')
  assert.equal(kernel.sessions.snapshot('sb').pending.length, 1, 'queued while A holds alpha')
  // A goes away; the scheduler's pass is what drains prompts that were waiting
  // on a repo. With no docker the turn cannot actually run — what is asserted
  // is that the prompt *left the queue*, i.e. that the drain reached it.
  kernel.sessions.patchContainer('sa', undefined)
  kernel.sessions.schedule()
  for (let i = 0; i < 100 && kernel.sessions.snapshot('sb').pending; i++)
    await new Promise((r) => setTimeout(r, 25))
  assert.equal(
    kernel.sessions.snapshot('sb').pending,
    undefined,
    'freeing the repo takes the prompt out of the queue and runs it'
  )
  // Leaving the queue is only where B's turn begins: it goes on to attach, fail
  // and settle. Wait for the drain that runs it to finish, so none of that lands
  // in a later test — the nudge tests below swap `attach` and `persistNow` on
  // this same manager, and a turn of B's reaching those stubs on a slow machine
  // moves their counters.
  const sb = kernel.sessions.sessions.get('sb')
  for (let i = 0; i < 200 && (sb.draining || sb.busy || sb.promptRunning); i++)
    await new Promise((r) => setTimeout(r, 25))
  assert.equal(sb.draining || sb.busy || !!sb.promptRunning, false, "B's turn has finished")
})

// The queue only ever moves when a container comes down, and the holder's own
// turn ended before this message was typed — so queueing it has to be a trigger
// of its own. Without one the prompt waits out the ten-minute grace period.
//
// C and D are used here and nowhere else: the assertion is about what queueing
// a prompt does, and reusing B would make it about whatever B's last turn left
// behind (with a real docker on the machine, a turn that is still running).
test('queueing a prompt reaps the idle holder that is blocking it', async () => {
  kernel.sessions.patchContainer('sc', {
    status: 'running',
    id: 'container-c',
    remoteWorkspaceFolder: '/app',
    repos: ['beta']
  })
  // Acceptance now includes a durable write. The queue must trigger handoff
  // by the time that acceptance promise resolves, without another scheduler tick.
  const before = stops.length
  await kernel.sessions.prompt('sd', 'one more thing')
  assert.deepEqual(
    stops.slice(before),
    [{ id: 'sc', reason: 'queue' }],
    'the message waiting on beta stops the idle session sitting on it, at once'
  )
})

// Between a turn that skipped `complete` and its nudge turn, `busy` is false —
// but the session is about to run again. Reaping it there kills the nudge
// turn's adapter a few seconds in. C is the holder and D still waits on beta.
test('a session awaiting its nudge is not reaped; once the nudge ends it is', () => {
  const c = kernel.sessions.sessions.get('sc')
  assert.deepEqual(kernel.sessions.holdersBlockingQueue(), ['sc'], 'idle holder is listed (regression)')
  const before = stops.length
  c.nudgePending = true
  assert.deepEqual(kernel.sessions.holdersBlockingQueue(), [], 'not listed in the nudge window')
  assert.equal(kernel.sessions.isSessionIdle('sc'), false, 'nor idle')
  // The first turn's non-final end, as sendTurn emits it: no stop.
  kernel.bus.emit('session.turn', { sessionId: 'sc', ref: c.ref, phase: 'ended', final: false })
  assert.equal(stops.length, before, 'no stop requested before the nudge turn has finished')
  // The nudge turn's own (final) end: sendTurn clears the flag, then emits.
  c.nudgePending = false
  kernel.bus.emit('session.turn', { sessionId: 'sc', ref: c.ref, phase: 'ended', final: true })
  assert.deepEqual(stops.slice(before), [{ id: 'sc', reason: 'queue' }], 'handed off promptly after it')
})

// The real lifecycle: runPrompt → first turn (no `complete`) → nudge turn, with
// the first turn's persist held open — the gap where `busy` is already false.
for (const completes of [false, true]) {
  test(`no stop between a turn and its nudge; handoff after the nudge (${completes ? 'with' : 'without'} complete)`, async () => {
    const c = kernel.sessions.sessions.get('sc')
    const sess = kernel.sessions
    const origPersist = sess.persistNow
    const origAttach = sess.attach
    const seen = []
    let calls = 0
    let release
    let held
    // Both stubs act for C alone: any other session's call goes to the real
    // method, so it can neither count as one of C's requests nor be the
    // persist that is held.
    sess.attach = async (s) => s !== c ? origAttach.call(sess, s) : ({
      protocol: {
        prompt: async () => {
          calls++
          seen.push(`request${calls}`)
          if (calls === 2 && completes) c.turnComplete = true
          if (calls === 2) assert.equal(c.busy, true)
          return { stopReason: 'end_turn' }
        }
      }
    })
    sess.persistNow = async (s) => {
      if (s !== c) return origPersist.call(sess, s)
      if (calls === 1 && !held) {
        held = new Promise((r) => (release = r))
        await held // first turn's finally: busy already false here
      }
    }
    const before = stops.length
    try {
      const run = sess.runPrompt(c, 'go')
      while (!held) await new Promise((r) => setTimeout(r, 5))
      assert.equal(c.busy, false)
      assert.deepEqual(sess.holdersBlockingQueue(), [], 'not listed while the first turn persists')
      assert.equal(sess.isSessionIdle('sc'), false)
      kernel.bus.emit('session.promptQueued', { sessionId: 'sd' })
      kernel.bus.emit('session.state', { sessionId: 'sd', state: 'queued' })
      assert.equal(stops.length, before, 'a competing queue event requests no stop')
      release()
      await run
      assert.equal(calls, 2, 'the nudge turn ran')
      assert.equal(c.nudgePending, false)
      assert.deepEqual(sess.holdersBlockingQueue(), ['sc'], 'listed again once the nudge is done')
      assert.deepEqual(stops.slice(before), [{ id: 'sc', reason: 'queue' }], 'handoff after the nudge turn')
    } finally {
      sess.persistNow = origPersist
      sess.attach = origAttach
      c.turnComplete = false
      c.info.incomplete = undefined
    }
  })
}

// A rewind's preface is owed until the agent takes a prompt in. An ACP v2
// prompt cancelled before insertion (held by gurt, or -32800) reports
// `inserted: false`: the preface stays for the next prompt.
test('a prompt cancelled before the agent took it in keeps the rewind preface', async () => {
  const c = kernel.sessions.sessions.get('sc')
  const sess = kernel.sessions
  const origAttach = sess.attach
  const sent = []
  const ends = [{ stopReason: 'cancelled', inserted: false }, { stopReason: 'end_turn' }]
  sess.attach = async (s) => s !== c ? origAttach.call(sess, s) : ({
    protocol: {
      prompt: async (_id, blocks, submission) => {
        sent.push({ blocks, submission })
        return ends.shift()
      }
    }
  })
  c.preface = 'the kept conversation'
  try {
    await sess.sendTurn(c, 'first', 'user', false)
    assert.equal(c.preface, 'the kept conversation', 'not taken in: still owed')
    await sess.sendTurn(c, 'second', 'user', false)
    assert.equal(c.preface, undefined, 'taken in with the next prompt')
    assert.equal(sent[1].blocks[0].text, 'the kept conversation')
    assert.ok(sent[0].submission.idempotencyKey && sent[0].submission.idempotencyKey !== sent[1].submission.idempotencyKey,
      'each submission has its own key')
  } finally {
    sess.attach = origAttach
    c.preface = undefined
    c.turnComplete = false
    c.info.incomplete = undefined
  }
})
