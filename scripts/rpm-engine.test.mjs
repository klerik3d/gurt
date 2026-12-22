// The RPM engine (t4v1 task 9; t3v2 §6, §8.2, §10.2, §12) end to end on fake
// ports: a fake executor and fake reviewers answer through RPM's own model
// tools (`rpm.tools.call`), a fake check runner, a fake git whose tree changes
// when the executor edits.
//
//   - runs а–ж of t1v6 §7 from the first executor turn to the mark or the call;
//   - stop in the middle of a check;
//   - a restart in the middle of a review → a new review with a new session;
//   - a restart with a settled turn RPM did not record → replayed from lastSettled.
//
//   node scripts/rpm-engine.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(os.tmpdir(), `gurt-rpm-engine-${process.pid}.mjs`)
const entry = path.join(os.tmpdir(), `gurt-rpm-engine-entry-${process.pid}.ts`)
const S = (p) => JSON.stringify(path.join(ROOT, p))
fs.writeFileSync(entry, `export * from ${S('src/rpm/main/index.ts')}\nexport { DEFAULT_CONFIG } from ${S('src/rpm/core/index.ts')}\n`)
await bundle({ entryPoints: [entry], outfile })
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-rpm-engine-'))
after(() => {
  fs.rmSync(outfile, { force: true })
  fs.rmSync(entry, { force: true })
  fs.rmSync(tmp, { recursive: true, force: true })
})
const m = await import(pathToFileURL(outfile).href)

const CFG = { enabled: true, reviewer: { agent: 'codex', options: {} } }
const later = () => new Promise((r) => setImmediate(r))
/** What the broker says to a check that waits (docs/requirements-docker-resources.md). */
const WAIT = {
  position: 1,
  queued: 1,
  short: 'cpu',
  holders: [{ label: 'Other feature', kind: 'check', cpu: 2, mem: 0 }],
  used: { cpu: 2, mem: 0 },
  budget: { cpu: 3, mem: 8e9 },
  need: { cpu: 2, mem: 0 }
}

/**
 * A fake app around RPM. `executor` and `reviewer` are scripts: one answer per
 * host message / per reviewer, in order.
 *   executor answer: { edit?, replies?: [id, act][], outcome? } | 'hang'
 *   reviewer answer: { findings?: [severity, claim][], verify?: [id, accept][] } | 'hang' | 'fail'
 *   check: one exit code per check run, or 'hang' (until stopped); green when the script runs out.
 */
function world(name, { executor = [], reviewer = [], check = [], checks = [{ repo: 'app', command: 'npm test' }] } = {}) {
  const w = {
    root: path.join(tmp, name),
    facts: { e1: { id: 'e1', ws: 'w', task: 't', title: 'Feature', role: 'executor', agent: 'claude', writeRepos: ['app'], state: 'started' } },
    tree: 0,
    checks,
    executor: [...executor],
    reviewer: [...reviewer],
    check: [...check],
    calls: [],
    errors: [],
    notes: [],
    lines: [],
    patches: [],
    sentKeys: new Map(),
    last: {},
    listeners: { settled: new Set(), deleted: new Set(), copied: new Set(), entry: new Set() },
    // The review entry's git and forge (requirements-rpm-review-entry §6.3).
    mergeBase: /** @type {{ commit?: string, empty?: true, error?: string } | ((repo: string, branch: string) => { commit?: string, empty?: true, error?: string })} */ ({ commit: 'ba5e00' }),
    refresh: /** @type {{ ok: boolean, detail?: string, missing?: true } | ((repo: string, branch: string) => { ok: boolean, detail?: string, missing?: true })} */ ({ ok: true }),
    emptyDiff: false,
    ancestor: /** @type {(repo: string, commit: string) => boolean | undefined} */ (() => true),
    prHead: /** @type {{ state: string, headOid: string } | { error: string }} */ ({ state: 'OPEN', headOid: 'c0ffee' }),
    /** The PR field's read (phase 2): a result, or a function of the input (it may return a promise). */
    readPr: /** @type {any} */ ({ error: 'no pull request here' }),
    posts: /** @type {unknown[]} */ ([]),
    /** The PR's review threads to import (phase 3): a result, or a function of the PR. */
    threads: /** @type {any} */ ([]),
    ticks: new Set(),
    turns: 0,
    reviewers: 0,
    pending: undefined,
    rpm: undefined
  }
  const log = (op, x) => w.calls.push({ op, ...x })
  const on = (set) => (fn) => {
    set.add(fn)
    return () => set.delete(fn)
  }
  w.settle = (t) => {
    w.last[t.sessionId] = t
    for (const fn of w.listeners.settled) fn(t)
  }
  const tool = (id, name, input) => {
    try {
      return [{ name, payload: w.rpm.tools.call(id, name, input).payload }]
    } catch (e) {
      w.errors.push(`${name}: ${e.message}`)
      return []
    }
  }
  w.answerExecutor = (id, key, a) => {
    if (a.edit) w.tree++
    const tools = a.replies?.length ? tool(id, 'reply_findings', { replies: a.replies.map(([fid, act]) => ({ id: fid, act, comment: `${act} ${fid}` })) }) : []
    w.settle({ sessionId: id, turnId: `${id}:${++w.turns}`, origin: 'rpm', key, outcome: a.outcome ?? (a.edit ? 'changes' : 'no_changes'), tools })
  }
  w.ports = {
    sessions: {
      info: (id) => w.facts[id],
      ranOn: (id) => w.facts[id] && { agent: w.facts[id].agent, model: `model of ${id}`, ...(id === 'e1' && { effort: 'high' }) },
      list: () => Object.keys(w.facts),
      userPrompts: () => ['Add the feature.'],
      checkpointBefore: () => [{ repo: 'app', commit: 'c0ffee' }],
      onSettled: on(w.listeners.settled),
      lastSettled: (id) => w.last[id],
      onDeleted: on(w.listeners.deleted),
      onCopied: on(w.listeners.copied),
      onEntry: on(w.listeners.entry),
      async send(id, msg) {
        log('send', { id, key: msg.key, kind: msg.line.kind, text: msg.text })
        w.lines.push({ id, line: msg.line })
        if (w.sentKeys.has(msg.key)) return
        w.sentKeys.set(msg.key, 'taken')
        const a = w.executor.shift() ?? { replies: [] }
        await later()
        if (a === 'hang') w.pending = () => w.answerExecutor(id, msg.key, { edit: true, replies: [['F1', 'fixed']] })
        else w.answerExecutor(id, msg.key, a)
      },
      sent: (id, key) => w.sentKeys.get(key) ?? 'unknown',
      cancelTurn: async (id) => log('cancelTurn', { id }),
      async createReviewer(r) {
        const id = `r${++w.reviewers}`
        log('createReviewer', { id, key: r.key, title: r.title, prompt: r.prompt })
        w.lines.push({ id, line: r.line })
        w.facts[id] = { id, ws: 'w', task: 't', title: r.title, role: 'reviewer', agent: r.agent, writeRepos: [], state: 'started', reviewerOf: { executor: r.executor, key: r.key } }
        const a = w.reviewer.shift() ?? {}
        setImmediate(() => {
          if (a === 'hang') return
          const tools =
            a === 'fail'
              ? []
              : tool(id, 'submit_review', {
                  findings: (a.findings ?? []).map(([severity, claim]) => ({ severity, file: 'app/src/a.ts', line: 1, claim, scenario: `when ${claim}` })),
                  verify: (a.verify ?? []).map(([fid, accept]) => ({ id: fid, accept, comment: accept ? 'ok' : 'not yet' }))
                })
          w.settle({ sessionId: id, turnId: `${id}:1`, origin: 'rpm', key: r.key, outcome: tools.length ? 'no_changes' : 'incomplete', tools })
        })
        return id
      },
      stopContainer: async (id) => log('stopContainer', { id }),
      hold: (id) => log('hold', { id }),
      release: (id) => log('release', { id }),
      keepAlive: (id, on) => log('keepAlive', { id, on }),
      chatLine(id, line) {
        w.lines.push({ id, line })
        return w.lines.length
      },
      patchChatLine(id, entryId, line) {
        const l = w.lines[entryId - 1]
        if (l && l.id === id) l.line = line
        w.patches.push({ id, entryId, state: line.check?.state })
      },
      // Entry id = position in w.lines + 1, as chatLine returns it.
      chatRefs: (id) => w.lines.flatMap((l, i) => (l.id === id ? [{ executor: l.line.executor, run: l.line.run, seq: l.line.seq, items: l.line.items.map((x) => x.id), entryId: i + 1 }] : []))
    },
    git: {
      branchFor: (_ws, task) => task,
      trees: async (_ws, _task, repos) => repos.map((repo) => ({ repo, head: 'c0ffee', tree: `tree${w.tree}` })),
      defaultBranch: async () => 'main',
      async mergeBase(_ws, _task, repo, branch) {
        log('mergeBase', { repo, branch })
        return typeof w.mergeBase === 'function' ? w.mergeBase(repo, branch) : w.mergeBase
      },
      // A review entry's base still in the branch's history (§11); `w.ancestor` answers per commit.
      async isAncestor(_ws, _task, repo, commit) {
        log('isAncestor', { repo, commit })
        return w.ancestor(repo, commit)
      },
      async diff(_ws, _task, _repo, base, maxChars) {
        log('diff', { base, maxChars })
        if (w.emptyDiff) return { text: '', truncated: false, files: [] }
        if (w.editDuringDiff && maxChars === 0) {
          w.editDuringDiff = false
          w.tree++ // someone edits in the Files view while the mark is being built
        }
        return { text: '+ change', truncated: false, files: [{ path: 'src/a.ts', status: 'M' }] }
      }
    },
    check: {
      run(executor, repo, command, watch) {
        log('check', { repo, command })
        const code = w.check.shift() ?? 0
        let stop
        const done = new Promise((resolve, reject) => {
          if (code === 'wait') {
            // Behind the resource broker: the lease is not granted yet (docs/requirements-docker-resources.md).
            let waiting = true
            setImmediate(() => watch?.waiting?.({ ...WAIT, since: new Date().toISOString() }))
            w.waitAgain = (patch) => watch?.waiting?.({ ...WAIT, since: new Date().toISOString(), ...patch })
            stop = async () => {
              if (!waiting) {
                log('check.stop', {})
                resolve({ repo, command, code: -1, ms: 1, tail: [] })
                return { ok: true }
              }
              waiting = false
              log('check.cancel', {})
              resolve({ repo, command, code: -1, ms: 0, tail: [] })
              return { ok: true }
            }
            w.grantCheck = (finish = true) => {
              waiting = false
              watch?.started?.(Date.now())
              watch?.progress?.(['ok 1 - suite'])
              if (finish) setImmediate(() => resolve({ repo, command, code: 0, ms: 1, tail: ['ok 1 - suite'], waitedMs: 5000 }))
            }
            return
          }
          stop = async () => {
            log('check.stop', {})
            if (w.stopFails) {
              // The real port: done rejects and stop reports no confirmation (§7).
              reject(new Error('docker inspect: still running'))
              return { ok: false, detail: 'docker inspect: still running' }
            }
            resolve({ repo, command, code: -1, ms: 1, tail: ['stopped'] })
            return { ok: true }
          }
          w.finishCheck = () => resolve({ repo, command, code: 0, ms: 1, tail: [] })
          if (code === 'timeout-unconfirmed') {
            // CheckRunner's `unconfirmed` after a timeout, as the adapter rejects it.
            setImmediate(() => reject(Object.assign(new Error('timed out; the container is still running after docker stop'), { unconfirmed: true })))
          } else if (code !== 'hang') setImmediate(() => resolve({ repo, command, code, ms: 1, tail: code ? ['1 test failed'] : [] }))
        })
        return { done, stop: () => stop() }
      },
      commands: () => w.checks,
      async stopContainer(id) {
        log('check.stopContainer', { id })
        return w.stopFails ? { ok: false, detail: 'docker inspect: still running' } : { ok: true }
      }
    },
    notify: { notify: (n) => w.notes.push(n) },
    forge: {
      async readPr(_ws, _task, input, repos) {
        log('readPr', { input, repos })
        return typeof w.readPr === 'function' ? w.readPr(input, repos) : w.readPr
      },
      async refreshBase(_ws, _task, repo, branch) {
        log('refreshBase', { repo, branch })
        return typeof w.refresh === 'function' ? w.refresh(repo, branch) : w.refresh
      },
      // Importing the PR's review comments (requirements-rpm-review-entry §8.3, phase 3).
      async reviewThreads(_ws, _task, pr) {
        log('reviewThreads', { number: pr.number, repo: pr.repo })
        return typeof w.threads === 'function' ? w.threads(pr) : w.threads
      },
      // Publishing (requirements-rpm-review-entry §8.2, phase 4).
      async prHead(_ws, _task, pr) {
        log('prHead', { number: pr.number })
        return w.prHead
      },
      async publishReview(_ws, _task, pr, review) {
        log('publishReview', { number: pr.number, review })
        const r = w.posts.shift() ?? { url: 'https://github.com/o/app/pull/7#pullrequestreview-1' }
        return r === 'hang' ? new Promise(() => {}) : r
      }
    },
    store: { dir: (ws, task) => path.join(w.root, ws, task, 'rpm') }
  }
  w.clock = {
    now: () => Date.now() + (w.offset ?? 0),
    every(_ms, fn) {
      w.ticks.add(fn)
      return () => w.ticks.delete(fn)
    }
  }
  /** A fresh RPM over the same disk: load → recover → start, as the kernel does. */
  w.boot = async () => {
    w.rpm = m.createRpm(w.ports, { clock: w.clock })
    await w.rpm.load()
    await w.rpm.recover()
    w.rpm.start()
    return w.rpm
  }
  /** The user's own turn with changes (starts a run, §6.1). */
  w.userTurn = () => {
    w.tree++
    w.settle({ sessionId: 'e1', turnId: `e1:${++w.turns}`, origin: 'user', outcome: 'changes', tools: [] })
  }
  w.state = () => w.rpm.state('e1')
  w.kinds = () => w.state().journal.map((e) => (e.kind === 'step' ? `step:${e.what}` : e.kind))
  w.until = async (pred, what) => {
    for (let i = 0; i < 2000; i++) {
      const s = w.rpm && w.state()
      if (s && pred(s)) return s
      await new Promise((r) => setTimeout(r, 2))
    }
    assert.fail(`timed out waiting for ${what}; journal: ${w.rpm && w.state() ? w.kinds().join(' ') : '(none)'}`)
  }
  w.phase = (s) => s.status.phase
  /** Wait until RPM rests: passed, ended, called, or paused with no step running. */
  w.rest = (what = 'rest') => w.until((s) => ['passed', 'ended', 'called', 'paused'].includes(s.status.phase), what)
  w.finding = (id) => w.state().findings.find((f) => f.id === id)
  w.ops = (op) => w.calls.filter((c) => c.op === op)
  return w
}

async function started(w) {
  await w.boot()
  await w.rpm.setConfig('e1', CFG)
  w.userTurn()
}

test('run а · clean: check ✓ → R1: 2 nits below threshold → the executor gets them once → mark', async () => {
  const w = world('a', { reviewer: [{ findings: [['nit', 'naming'], ['nit', 'typo']] }] })
  await started(w)
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.deepEqual(w.kinds(), ['start', 'step:check', 'check', 'step:review', 'review', 'step:executor', 'turn', 'mark'])
  assert.deepEqual(s.journal.find((e) => e.kind === 'step' && e.what === 'executor').items, ['F1', 'F2'])
  assert.equal(s.journal[1].key, 'e1:1:1')
  assert.equal(s.journal[0].base[0].commit, 'c0ffee')
  assert.deepEqual(s.mark.findings, { closed: 0, rejected: 0, deferred: 0, below: 2 })
  assert.deepEqual(w.notes, [{ sessionId: 'e1', kind: 'passed', text: 'Review passed · marked 1 file', open: {} }])
  assert.deepEqual(w.ops('hold'), [{ op: 'hold', id: 'e1' }])
  assert.ok(w.ops('release').length >= 1)
  assert.equal(w.ops('createReviewer')[0].title, 'review R1 — Feature')
  assert.ok(w.ops('stopContainer').some((c) => c.id === 'r1'), 'the reviewer container stops after its turn')
  // Chat lines: the reviewer's start line, its result, the nits handed to the executor, the mark in the executor's chat.
  // The check is a line of its own in the executor's chat, patched until it ends (docs/requirements-docker-resources.md).
  assert.deepEqual(w.lines.map((l) => `${l.id}:${l.line.from}>${l.line.to}:${l.line.kind}`), ['e1:check>gurt:check', 'r1:executor>reviewer:handoff', 'r1:reviewer>gurt:handoff', 'e1:reviewer>executor:handoff', 'e1:rpm>you:passed'])
  assert.equal(w.lines[3].line.more, '+2 below threshold')
  assert.deepEqual(w.errors, [])
  assert.equal(w.rpm.owns('e1'), false)
})

test('each review and executor turn records the client, model and effort it ran on', async () => {
  const w = world('ran', {
    reviewer: [{ findings: [['major', 'one']] }, { verify: [['F1', true]] }],
    executor: [{ edit: true, replies: [['F1', 'fixed']] }]
  })
  await started(w)
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  const reviews = s.journal.filter((e) => e.kind === 'review')
  assert.deepEqual(reviews.map((e) => e.ran), [{ agent: 'codex', model: 'model of r1' }, { agent: 'codex', model: 'model of r2' }])
  const turns = s.journal.filter((e) => e.kind === 'turn')
  assert.deepEqual(turns.map((e) => e.ran), [{ agent: 'claude', model: 'model of e1', effort: 'high' }])
})

test('run б · a fix accepted on the second try', async () => {
  const w = world('b', {
    reviewer: [{ findings: [['major', 'one'], ['major', 'two']] }, { verify: [['F1', true], ['F2', false]] }, { verify: [['F2', true]] }],
    executor: [{ edit: true, replies: [['F1', 'fixed'], ['F2', 'fixed']] }, { edit: true, replies: [['F2', 'fixed']] }]
  })
  await started(w)
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.deepEqual(w.kinds(), [
    'start', 'step:check', 'check', 'step:review', 'review',
    'step:executor', 'turn', 'step:check', 'check', 'step:review', 'review',
    'step:executor', 'turn', 'step:check', 'check', 'step:review', 'review', 'mark'
  ])
  assert.equal(w.finding('F1').state, 'closed')
  assert.equal(w.finding('F2').state, 'closed')
  assert.equal(w.finding('F2').attempts, 1)
  // The host messages: the second one carries only F2.
  const sends = w.ops('send')
  assert.equal(sends.length, 2)
  assert.match(sends[0].text, /F1[\s\S]*F2/)
  assert.doesNotMatch(sends[1].text, /^F1 ·/m)
  assert.equal(s.journal.find((e) => e.kind === 'turn').step, 3)
  // `executor → reviewer F1 fixed F2 fixed` in the executor's chat.
  assert.ok(w.lines.some((l) => l.id === 'e1' && l.line.from === 'executor' && l.line.to === 'reviewer' && l.line.items.length === 2))
  assert.deepEqual(w.errors, [])
})

test('run в · "can\'t" calls you at once; F2 waits; defer → documented → R2 → mark', async () => {
  const w = world('v', {
    reviewer: [{ findings: [['major', 'one'], ['major', 'two']] }, { verify: [['F1', true], ['F2', true]] }],
    executor: [{ edit: true, replies: [['F1', 'cant'], ['F2', 'fixed']] }, { edit: true, replies: [['F1', 'documented']] }]
  })
  await started(w)
  let s = await w.rest()
  assert.equal(w.phase(s), 'called')
  assert.equal(s.status.why, 'findings')
  assert.deepEqual(s.status.items, ['F1'])
  assert.equal(w.notes[0].kind, 'called')
  assert.equal(w.notes[0].text, 'Review waits for you · 1 finding')
  assert.deepEqual(w.notes[0].open, { filter: 'you', finding: 'F1' })
  assert.ok(w.lines.some((l) => l.id === 'e1' && l.line.to === 'you' && l.line.items[0]?.id === 'F1'))
  // The history links each move to its message: R1's review in r1's chat, the executor's turn in e1's.
  const [created, cant] = s.findings.find((f) => f.id === 'F1').history
  const at = (ref) => w.lines[ref.entryId - 1]
  assert.equal(created.chat.sessionId, 'r1')
  assert.equal(at(created.chat).line.from, 'reviewer')
  assert.equal(at(created.chat).line.seq, created.seq)
  assert.equal(cant.chat.sessionId, 'e1')
  assert.equal(at(cant.chat).line.from, 'executor')
  assert.equal(at(cant.chat).line.seq, cant.seq)
  // One turn, two lines with its seq: F1 (can't) opens the line to you, F2 (fixed) the line to the reviewer.
  assert.equal(at(cant.chat).line.to, 'you')
  assert.deepEqual(at(cant.chat).line.items.map((x) => x.id), ['F1'])
  const fixed = s.findings.find((f) => f.id === 'F2').history.find((x) => x.by === 'executor')
  assert.equal(fixed.seq, cant.seq)
  assert.equal(at(fixed.chat).line.to, 'reviewer')
  assert.deepEqual(at(fixed.chat).line.items.map((x) => x.id), ['F2'])

  await w.rpm.verdict('e1', 'F1', 'defer', 'in docs/todo.md')
  s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.equal(w.finding('F1').state, 'deferred')
  assert.equal(w.finding('F2').state, 'closed')
  assert.deepEqual(w.ops('send')[1].text.includes('docs/todo.md'), true)
  assert.deepEqual(w.errors, [])
})

test('run г · dispute: verify-only review says no → call → reject → mark', async () => {
  const w = world('g', {
    reviewer: [{ findings: [['major', 'one']] }, { verify: [['F1', false]] }],
    executor: [{ replies: [['F1', 'contested']] }]
  })
  await started(w)
  let s = await w.rest()
  assert.equal(w.phase(s), 'called')
  const reviews = s.journal.filter((e) => e.kind === 'step' && e.what === 'review')
  assert.equal(reviews[1].full, false, 'the code did not change: R2 only verifies')
  assert.equal(s.journal.filter((e) => e.kind === 'step' && e.what === 'check').length, 1, 'same tree: no second check')
  assert.equal(w.finding('F1').state, 'disputed')
  await w.rpm.verdict('e1', 'F1', 'reject', 'out of scope')
  s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.deepEqual(w.errors, [])
})

test('run д · the check will not go green: 3 red → stop (3б) → new command → check ✓ → R1 → mark', async () => {
  const w = world('d', {
    check: [1, 1, 1],
    executor: [{ edit: true }, { edit: true }],
    reviewer: [{}]
  })
  await started(w)
  let s = await w.rest()
  assert.equal(w.phase(s), 'called')
  assert.equal(s.status.why, 'check-red')
  assert.equal(w.ops('check').length, 3)
  const fix = s.journal.filter((e) => e.kind === 'step' && e.what === 'executor')
  assert.deepEqual(fix.map((e) => e.rule), ['3в', '3в'])
  assert.ok(w.lines.filter((l) => l.line.kind === 'check-red').length === 2)
  assert.match(w.ops('send')[0].text, /1 test failed/)
  assert.equal(w.notes[0].text, 'Review waits for you · check failed 3 times')

  // A new command in Settings → Repos: the poll notices and runs it on the same tree.
  w.checks = [{ repo: 'app', command: 'npm run test:unit' }]
  for (const fn of w.ticks) fn()
  await w.until((x) => x.status.phase === 'passed', 'passed after the new command')
  assert.equal(w.ops('check').at(-1).command, 'npm run test:unit')
  assert.deepEqual(w.errors, [])
})

test('run д · or: red check, the executor leaves the code → stop (3а)', async () => {
  const w = world('d2', { check: [1], executor: [{}] })
  await started(w)
  const s = await w.rest()
  assert.equal(s.status.why, 'check-unchanged')
  assert.equal(w.ops('check').length, 1)
})

test('run е · calibration: F1 → minor, the executor gets only F2', async () => {
  const w = world('e', {
    reviewer: ['hang'],
    executor: [{ edit: true, replies: [['F2', 'fixed']] }]
  })
  await started(w)
  await w.until((s) => s.status.phase === 'review' && s.status.session === 'r1', 'R1 running')
  // Pause during R1 so the severity lands before the executor's step.
  await w.rpm.command('e1', 'pause')
  w.settle({
    sessionId: 'r1', turnId: 'r1:1', origin: 'rpm', key: 'e1:1:2', outcome: 'no_changes',
    tools: [{ name: 'submit_review', payload: w.rpm.tools.call('r1', 'submit_review', {
      findings: [{ severity: 'blocker', claim: 'one', scenario: 'x' }, { severity: 'major', claim: 'two', scenario: 'y' }], verify: []
    }).payload }]
  })
  let s = await w.until((x) => x.findings.length === 2, 'R1 recorded')
  assert.equal(w.phase(s), 'paused')
  await w.rpm.severity('e1', 'F1', 'minor', 'это стиль')
  w.reviewer.push({ verify: [['F2', true]] })
  await w.rpm.command('e1', 'resume')
  s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  const step = s.journal.find((e) => e.kind === 'step' && e.what === 'executor')
  assert.deepEqual(step.items, ['F1', 'F2'])
  assert.equal(w.finding('F1').state, 'open')
  assert.equal(s.mark.findings.below, 1)
  assert.deepEqual(w.errors, [])
})

test('run ж · something new every round → budget → F3 to minor → mark', async () => {
  const w = world('zh', {
    reviewer: [{ findings: [['major', 'one']] }, { verify: [['F1', true]], findings: [['major', 'two']] }, { verify: [['F2', true]], findings: [['major', 'three']] }],
    executor: [{ edit: true, replies: [['F1', 'fixed']] }, { edit: true, replies: [['F2', 'fixed']] }]
  })
  await started(w)
  let s = await w.rest()
  assert.equal(w.phase(s), 'called')
  assert.equal(s.status.why, 'budget')
  assert.equal(w.notes[0].text, 'Review waits for you · 3 reviews without you')
  assert.ok(w.lines.some((l) => l.line.from === 'rpm' && l.line.to === 'you' && /3 reviews/.test(l.line.more ?? '')))
  await w.rpm.severity('e1', 'F3', 'minor')
  s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.deepEqual(w.errors, [])
})

test('Continue on a call (resume while not paused): budget → go on; reviewer failed → a new review', async () => {
  const w = world('continue', {
    reviewer: [{ findings: [['major', 'one']] }, { verify: [['F1', true]], findings: [['major', 'two']] }, { verify: [['F2', true]], findings: [['major', 'three']] }, 'fail', { verify: [['F3', true]] }],
    executor: [{ edit: true, replies: [['F1', 'fixed']] }, { edit: true, replies: [['F2', 'fixed']] }, { edit: true, replies: [['F3', 'fixed']] }]
  })
  await started(w)
  let s = await w.rest()
  assert.equal(s.status.why, 'budget')
  assert.equal(s.config.reviews, 3)
  // The Review tab's Continue: the run is called, not paused.
  await w.rpm.command('e1', 'resume')
  s = await w.rest()
  assert.equal(w.phase(s), 'called')
  assert.equal(s.status.why, 'reviewer-failed')
  await w.rpm.command('e1', 'resume')
  s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.equal(w.ops('createReviewer').length, 5)
  // Neither paused nor called: nothing to resume.
  await assert.rejects(w.rpm.command('e1', 'resume'), /The run is over/)
})

test('stop in the middle of a check: the check is stopped, end stopped, clones released', async () => {
  // Two repos: stopping the first check must not start the second one.
  const w = world('stop', { check: ['hang', 0], checks: [{ repo: 'app', command: 'npm test' }, { repo: 'web', command: 'npm test' }] })
  w.facts.e1.writeRepos = ['app', 'web']
  await started(w)
  await w.until((s) => s.status.phase === 'check' && w.ops('check').length === 1, 'check running')
  await w.rpm.command('e1', 'stop')
  const s = await w.rest()
  assert.deepEqual(s.status.phase === 'ended' && s.status.why, 'stopped')
  assert.equal(w.ops('check.stop').length, 1)
  await later()
  assert.equal(w.state().journal.filter((e) => e.kind === 'check').length, 0, 'the stopped check is not recorded')
  assert.equal(w.ops('check').length, 1, 'the second repo\'s check never starts')
  assert.ok(w.ops('release').length >= 1)
  assert.equal(w.ops('keepAlive').at(-1).on, false)
  // The next executor turn with changes opens run 2.
  w.userTurn()
  await w.until((x) => x.run === 2, 'run 2')
})

test('skip check while it runs: the check is stopped, recorded skipped, the review goes on; changed code is checked again', async () => {
  const w = world('skip-running', { check: ['hang'], executor: [{ edit: true, replies: [['F1', 'fixed']] }], reviewer: [{ findings: [['major', 'a']] }, { verify: [['F1', true]] }] })
  await started(w)
  await w.until((s) => s.status.phase === 'check' && w.ops('check').length === 1, 'check running')
  await w.rpm.command('e1', 'skip-check')
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.equal(w.ops('check.stop').length, 1)
  const checks = s.journal.filter((e) => e.kind === 'check')
  assert.equal(checks[0].skipped, true)
  assert.equal(checks[0].ok, true)
  assert.equal(checks.length, 2, 'the fixed code is checked again')
  assert.equal(checks[1].skipped, undefined)
  assert.equal(w.ops('check').length, 2)
  // Not a check any more: nothing to skip.
  await assert.rejects(w.rpm.command('e1', 'skip-check'), /The run is over/)
})

// --- the check behind the resource broker (docs/requirements-docker-resources.md) -------------------------

const checkLine = (w) => w.lines.find((l) => l.line.kind === 'check')?.line

test('a waiting check: the status and its chat line say so; it runs when granted, the line ends passed; waiting is no run', async () => {
  const w = world('wait', { check: ['wait'], reviewer: [{}] })
  await started(w)
  let s = await w.until((x) => x.status.phase === 'check' && x.status.check?.state === 'waiting' && x.status.check.wait, 'waiting')
  assert.equal(s.status.check.wait.holders[0].label, 'Other feature')
  assert.deepEqual(s.status.check.commands, [{ repo: 'app', command: 'npm test' }])
  assert.equal(checkLine(w).check.state, 'waiting')
  assert.ok(checkLine(w).check.wait, 'the line was patched with the wait')
  assert.equal(s.journal.filter((e) => e.kind === 'check' || e.kind === 'fail').length, 0, 'waiting writes nothing')
  w.grantCheck(false)
  s = await w.until((x) => x.status.check?.state === 'running', 'running')
  assert.equal(s.status.check.current.command, 'npm test')
  assert.deepEqual(s.status.check.tail, ['ok 1 - suite'])
  assert.equal(checkLine(w).check.state, 'running')
  assert.deepEqual(checkLine(w).check.tail, ['ok 1 - suite'])
})

test('F4 · a wait whose numbers change refreshes its chat line too, at most every 15 s; the Review status at once', async () => {
  const w = world('wait-figures', { check: ['wait'] })
  await started(w)
  await w.until((x) => x.status.check?.state === 'waiting' && x.status.check.wait, 'waiting')
  const patches = () => w.patches.filter((p) => p.state === 'waiting').length
  const before = patches()
  // The same place and holders, other numbers (an agent throttled from 3 cores to 1): the status shows them…
  w.waitAgain({ used: { cpu: 1, mem: 0 }, holders: [{ label: 'Other feature', kind: 'check', cpu: 1, mem: 0 }] })
  assert.equal(w.state().status.check.wait.used.cpu, 1)
  // …the chat line not yet (it was patched a moment ago)…
  assert.equal(patches(), before)
  assert.equal(checkLine(w).check.wait.used.cpu, 2)
  // …but once 15 s have passed it is.
  w.offset = 20_000
  w.waitAgain({ used: { cpu: 1, mem: 0 }, holders: [{ label: 'Other feature', kind: 'check', cpu: 1, mem: 0 }] })
  assert.equal(patches(), before + 1)
  assert.equal(checkLine(w).check.wait.used.cpu, 1)
  // Unchanged numbers patch nothing, however long it waits.
  w.offset = 60_000
  w.waitAgain({ used: { cpu: 1, mem: 0 }, holders: [{ label: 'Other feature', kind: 'check', cpu: 1, mem: 0 }] })
  assert.equal(patches(), before + 1)
  await w.rpm.command('e1', 'stop')
})

test('a waiting check that is granted ends passed: the run records how long it waited; the line shows the result', async () => {
  const w = world('wait-pass', { check: ['wait'], reviewer: [{}] })
  await started(w)
  await w.until((x) => x.status.check?.state === 'waiting' && x.status.check.wait, 'waiting')
  w.grantCheck()
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  const check = s.journal.find((e) => e.kind === 'check')
  assert.equal(check.ok, true)
  assert.equal(check.runs[0].waitedMs, 5000)
  assert.equal(checkLine(w).check.state, 'passed')
  assert.equal(checkLine(w).check.runs[0].code, 0)
  assert.equal(checkLine(w).check.wait, undefined)
})

test('skip while a check waits: the wait is cancelled, no container is stopped, the check is recorded skipped', async () => {
  const w = world('wait-skip', { check: ['wait'], reviewer: [{}] })
  await started(w)
  await w.until((x) => x.status.check?.state === 'waiting', 'waiting')
  await w.rpm.command('e1', 'skip-check')
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.equal(w.ops('check.cancel').length, 1)
  assert.equal(w.ops('check.stop').length, 0)
  assert.equal(w.ops('check.stopContainer').length, 0)
  assert.equal(s.journal.find((e) => e.kind === 'check').skipped, true)
  assert.equal(checkLine(w).check.state, 'skipped')
})

test('stop while a check waits: the wait is cancelled, the run ends stopped, the line says so', async () => {
  const w = world('wait-stop', { check: ['wait'] })
  await started(w)
  await w.until((x) => x.status.check?.state === 'waiting', 'waiting')
  await w.rpm.command('e1', 'stop')
  const s = await w.rest()
  assert.equal(s.status.phase === 'ended' && s.status.why, 'stopped')
  assert.equal(w.ops('check.cancel').length, 1)
  assert.equal(w.ops('check.stop').length, 0)
  assert.equal(checkLine(w).check.state, 'stopped')
  assert.equal(checkLine(w).check.detail, 'you stopped the review')
})

test('pause while a check waits: it leaves the queue, the step is interrupted (no red, no attempt); resume checks again', async () => {
  const w = world('wait-pause', { check: ['wait', 0], reviewer: [{}] })
  await started(w)
  await w.until((x) => x.status.check?.state === 'waiting', 'waiting')
  await w.rpm.command('e1', 'pause')
  let s = await w.rest()
  assert.equal(s.status.phase, 'paused')
  assert.equal(w.ops('check.cancel').length, 1)
  const fail = s.journal.find((e) => e.kind === 'fail')
  assert.equal(fail.reason, 'interrupted')
  assert.equal(s.journal.filter((e) => e.kind === 'check').length, 0)
  assert.equal(s.status.lastCheck, undefined, 'nothing counts as a red check')
  assert.equal(checkLine(w).check.state, 'stopped')
  await w.rpm.command('e1', 'resume')
  s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.equal(w.ops('check').length, 2, 'checked again after resume')
})

test('pause while a check runs: the check goes on (only a waiting one leaves the queue)', async () => {
  const w = world('run-pause', { check: ['wait'], reviewer: [{}] })
  await started(w)
  await w.until((x) => x.status.check?.state === 'waiting', 'waiting')
  w.grantCheck(false)
  await w.until((x) => x.status.check?.state === 'running', 'running')
  await w.rpm.command('e1', 'pause')
  await later()
  assert.equal(w.ops('check.cancel').length + w.ops('check.stop').length, 0)
  assert.equal(w.state().status.phase, 'check')
})

test('a restart during a check: its chat line (written by the previous app) ends with the restart', async () => {
  const w = world('wait-restart', { check: ['hang'] })
  await started(w)
  await w.until((x) => x.status.phase === 'check' && w.ops('check').length === 1, 'check running')
  const line = checkLine(w)
  assert.equal(line.check.state, 'waiting')
  w.rpm.stop()
  await w.boot()
  await w.until(() => checkLine(w).check.state === 'stopped', 'line ended')
  assert.equal(checkLine(w).check.detail, 'gurt restarted during the check')
})

test('skip check on a red check that called you: no more checks on this tree, the review starts', async () => {
  const w = world('skip-red', { check: [1, 1, 1], executor: [{ edit: true }, { edit: true }], reviewer: [{}] })
  await started(w)
  let s = await w.rest()
  assert.equal(s.status.why, 'check-red')
  await w.rpm.command('e1', 'skip-check')
  s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.equal(w.ops('check').length, 3)
  assert.equal(w.ops('createReviewer').length, 1)
  assert.equal(s.status.lastCheck.skipped, true)
})

test('F1 · skip check whose stop is not confirmed at first: you are called, the skip stays asked for, written once confirmed — no new check', async () => {
  const w = world('skip-unconfirmed', { check: ['hang'], reviewer: [{}] })
  await started(w)
  await w.until((s) => s.status.phase === 'check' && w.ops('check').length === 1, 'check running')
  w.stopFails = true
  await w.rpm.command('e1', 'skip-check')
  let s = await w.rest()
  assert.equal(s.status.why, 'check-error')
  assert.equal(s.journal.filter((e) => e.kind === 'check').length, 0)
  w.stopFails = false
  for (const tick of w.ticks) tick() // the poll retries the pending skip
  s = await w.until((x) => x.status.phase === 'passed', 'passed')
  assert.equal(w.ops('check').length, 1, 'the check never runs again on this tree')
  assert.equal(s.journal.filter((e) => e.kind === 'check' && e.skipped).length, 1)
})

test('F3 · stop after a pending skip: the skip is dropped, no review starts once the container is confirmed down', async () => {
  const w = world('skip-then-stop', { check: ['hang'], reviewer: [{}] })
  await started(w)
  await w.until((s) => s.status.phase === 'check' && w.ops('check').length === 1, 'check running')
  w.stopFails = true
  await w.rpm.command('e1', 'skip-check')
  await w.rest()
  await w.rpm.command('e1', 'stop')
  let s = await w.rest()
  assert.equal(s.status.why, 'check-error')
  w.stopFails = false
  for (const tick of w.ticks) tick()
  await new Promise((r) => setTimeout(r, 30))
  s = w.state()
  assert.equal(w.ops('createReviewer').length, 0, 'no review after your stop')
  assert.equal(s.journal.filter((e) => e.kind === 'check' && e.skipped).length, 0)
  // Stop again now that the container is down: the run ends.
  await w.rpm.command('e1', 'stop')
  s = await w.rest()
  assert.deepEqual(s.status.phase === 'ended' && s.status.why, 'stopped')
})

test('F4 · a skip is written and decided on one snapshot of git: a failing second read does not strand the run', async () => {
  const w = world('skip-one-read', { check: ['hang'], reviewer: [{}] })
  await started(w)
  await w.until((s) => s.status.phase === 'check' && w.ops('check').length === 1, 'check running')
  const trees = w.ports.git.trees
  let reads = 0
  // The first read after the skip works, the next one fails once (index.lock held for a moment).
  w.ports.git.trees = async (...a) => {
    if (++reads === 2) throw new Error('git: index.lock')
    return trees(...a)
  }
  await w.rpm.command('e1', 'skip-check')
  await w.until(() => w.ops('createReviewer').length === 1, 'the review starts')
  w.ports.git.trees = trees
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.equal(s.journal.filter((e) => e.kind === 'check' && e.skipped).length, 1)
  assert.equal(w.ops('check').length, 1)
})

test('F2 · skip check whose tree cannot be read: the step is closed, the skip is written once git works', async () => {
  const w = world('skip-git', { check: ['hang'], reviewer: [{}], checks: [{ repo: 'app', command: 'npm test' }, { repo: 'web', command: 'npm test' }] })
  w.facts.e1.writeRepos = ['app', 'web']
  await started(w)
  await w.until((s) => s.status.phase === 'check' && w.ops('check').length === 1, 'check running')
  const trees = w.ports.git.trees
  w.ports.git.trees = async () => { throw new Error('git: index.lock') }
  await w.rpm.command('e1', 'skip-check')
  await new Promise((r) => setTimeout(r, 20))
  let s = w.state()
  assert.equal(s.status.phase !== 'check', true, 'no running check is left behind')
  assert.equal(w.ops('check').length, 1, "the second repo's check never starts")
  w.ports.git.trees = trees
  for (const tick of w.ticks) tick()
  s = await w.until((x) => x.status.phase === 'passed', 'passed')
  assert.equal(s.journal.filter((e) => e.kind === 'check' && e.skipped).length, 1)
  assert.equal(w.ops('check').length, 1)
})

test('skip check is refused when no check runs or failed', async () => {
  const w = world('skip-refused', { reviewer: ['hang'] })
  await started(w)
  await w.until((s) => s.status.phase === 'review', 'review running')
  await assert.rejects(w.rpm.command('e1', 'skip-check'), /no running or failed check/)
})

test('restart in the middle of a review: the reviewer stops, fail interrupted, a new review with a new session', async () => {
  const w = world('restart-review', { reviewer: ['hang', {}] })
  await started(w)
  await w.until((s) => s.status.phase === 'review' && s.status.session === 'r1', 'R1 running')
  w.rpm.stop()
  await w.boot()
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.ok(w.ops('stopContainer').some((c) => c.id === 'r1'))
  const fail = s.journal.find((e) => e.kind === 'fail')
  assert.equal(fail.reason, 'interrupted')
  const reviews = s.journal.filter((e) => e.kind === 'step' && e.what === 'review')
  assert.equal(reviews.length, 2)
  assert.notEqual(reviews[0].key, reviews[1].key)
  assert.deepEqual(w.ops('createReviewer').map((c) => c.id), ['r1', 'r2'])
  assert.ok(w.ops('hold').length >= 2, 'load holds the live run again')
})

test('restart with a settled turn RPM did not record: replayed from lastSettled', async () => {
  const w = world('restart-turn', {
    reviewer: [{ findings: [['major', 'one']] }, { verify: [['F1', true]] }],
    executor: ['hang']
  })
  await started(w)
  await w.until((s) => s.status.phase === 'executor' && w.pending, 'executor step sent')
  w.rpm.stop() // RPM goes down…
  w.pending() // …and the turn settles while nobody listens: only lastSettled has it.
  const settled = w.last.e1
  await w.boot()
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  const turn = s.journal.find((e) => e.kind === 'turn' && e.origin === 'rpm')
  assert.equal(turn.turnId, settled.turnId)
  assert.equal(s.journal.find((e) => e.kind === 'step' && e.key === settled.key).step, turn.step)
  assert.equal(w.ops('send').length, 1, 'the message is not sent again')
})

test('disabling review on a live run ends it at the next boundary, not mid-step', async () => {
  const w = world('user', { reviewer: [{ findings: [['major', 'one']] }], executor: ['hang'] })
  await started(w)
  await w.until((s) => s.status.phase === 'executor' && w.pending, 'executor step sent')
  await w.rpm.setConfig('e1', { enabled: false })
  assert.equal(w.state().live, true, 'a running step is not interrupted')
  w.pending()
  const s = await w.rest()
  assert.deepEqual(s.status.phase === 'ended' && s.status.why, 'disabled')
})

test('stop while the reviewer prompt is being prepared: no reviewer is created after the end', async () => {
  const w = world('stop-review')
  let release
  const gate = new Promise((r) => (release = r))
  const diff = w.ports.git.diff
  w.ports.git.diff = async (...a) => (await gate, diff(...a))
  await started(w)
  await w.until((s) => s.status.phase === 'review', 'review step written')
  await w.rpm.command('e1', 'stop')
  release()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(w.state().status.phase, 'ended')
  assert.equal(w.ops('createReviewer').length, 0)
})

test('restart during a check whose container will not stop: check-error, you are called', async () => {
  const w = world('restart-check', { check: ['hang'] })
  await started(w)
  await w.until((s) => s.status.phase === 'check' && w.ops('check').length === 1, 'check running')
  w.rpm.stop()
  w.stopFails = true // docker stop "succeeds", but inspect still sees it running
  await w.boot()
  let s = await w.rest()
  assert.equal(s.status.phase, 'called')
  assert.equal(s.status.why, 'check-error')
  assert.ok(w.ops('check.stopContainer').length >= 1, 'recovery stops through the confirming check stop')
  // Your entry does not start a check while the old one is unconfirmed.
  await w.rpm.note('e1', 'try again')
  s = await w.rest()
  assert.equal(s.status.phase, 'called')
  assert.equal(w.ops('check').length, 1)
  s = w.state()
  assert.equal(s.journal.find((e) => e.kind === 'fail').reason, 'check-error')
  assert.equal(w.ops('check').length, 1, 'no new check without a confirmed stop')
})

test('restart during a rerun-review asked for while paused: the rerun is still asked for', async () => {
  const w = world('restart-rerun', { reviewer: [{ findings: [['major', 'one']] }, 'hang', { verify: [['F1', true]] }], executor: ['hang'] })
  await started(w)
  await w.until((s) => s.status.phase === 'executor' && w.pending, 'executor step sent')
  await w.rpm.command('e1', 'pause')
  w.pending()
  await w.until((s) => s.journal.some((e) => e.kind === 'turn'), 'turn recorded')
  await w.rpm.command('e1', 'rerun-review')
  await w.until((s) => s.status.phase === 'review' && s.status.session === 'r2', 'rerun review running')
  w.rpm.stop()
  await w.boot()
  const s = await w.until((x) => x.journal.filter((e) => e.kind === 'review').length === 2, 'the rerun ran again')
  const steps = s.journal.filter((e) => e.kind === 'step' && e.what === 'review')
  assert.deepEqual(steps.map((e) => e.rule), ['6', 'rerun', 'rerun'])
  assert.equal(s.journal.find((e) => e.kind === 'fail').reason, 'interrupted')
  assert.equal(w.finding('F1').state, 'closed')
})

test('stop whose check is not confirmed stopped: fail check-error, you are called, the clones stay held', async () => {
  const w = world('stop-unconfirmed', { check: ['hang'] })
  await started(w)
  await w.until((s) => s.status.phase === 'check' && w.ops('check').length === 1, 'check running')
  w.stopFails = true
  await w.rpm.command('e1', 'stop')
  let s = await w.rest()
  assert.equal(s.status.phase, 'called')
  assert.equal(s.status.why, 'check-error')
  assert.equal(w.ops('release').length, 0, 'the clones stay held')
  assert.equal(w.notes.at(-1).text, 'Review waits for you · check could not run')
  assert.equal(s.journal.filter((e) => e.kind === 'fail').length, 1)
  // A second stop while the container still cannot be confirmed down: still called, clones still held, no new check.
  await w.rpm.command('e1', 'stop')
  s = await w.rest()
  assert.equal(s.status.phase, 'called')
  assert.equal(w.ops('release').length, 0)
  // Once docker confirms the container is down, stop ends the run and releases the clones.
  w.stopFails = false
  await w.rpm.command('e1', 'stop')
  s = await w.rest()
  assert.deepEqual(s.status.phase === 'ended' && s.status.why, 'stopped')
  assert.equal(w.ops('release').length, 1)
  assert.equal(w.ops('check').length, 1, 'no check ever started on top of the unconfirmed one')
})

test('stop racing a green check result: the result does not start the next step', async () => {
  const w = world('stop-race', { check: ['hang'] })
  await started(w)
  await w.until((s) => s.status.phase === 'check' && w.ops('check').length === 1, 'check running')
  const p = w.rpm.command('e1', 'stop')
  w.finishCheck() // the result is queued while the stop entry is being written
  await p
  await new Promise((r) => setTimeout(r, 20))
  const s = w.state()
  assert.deepEqual(s.status.phase === 'ended' && s.status.why, 'stopped')
  assert.equal(s.journal.filter((e) => e.kind === 'step').length, 1)
  assert.equal(w.ops('createReviewer').length, 0)
})

test('restart after a stop was journaled but not carried out: the run is stopped on recovery', async () => {
  const w = world('stop-crash', { check: ['hang'] })
  await started(w)
  await w.until((s) => s.status.phase === 'check' && w.ops('check').length === 1, 'check running')
  w.rpm.stop()
  // The crash: `command stop` is on disk, `end` is not.
  const file = path.join(w.root, 'w', 't', 'rpm', 'e1', 'runs', '1.jsonl')
  const seq = w.state().journal.at(-1).seq + 1
  fs.appendFileSync(file, JSON.stringify({ seq, at: new Date().toISOString(), by: 'you', kind: 'command', cmd: 'stop' }) + '\n')
  await w.boot()
  const s = await w.rest()
  assert.deepEqual(s.status.phase === 'ended' && s.status.why, 'stopped')
  assert.ok(w.ops('check.stopContainer').some((c) => c.id === 'e1'), 'the check is stopped through the container, with confirmation')
  assert.equal(w.ops('check').length, 1)
})

test('recover listens before it launches effects: a new review settles before start()', async () => {
  const w = world('recover-listen', { reviewer: ['hang', {}] })
  await started(w)
  await w.until((s) => s.status.phase === 'review' && s.status.session === 'r1', 'R1 running')
  w.rpm.stop()
  w.rpm = m.createRpm(w.ports, { clock: w.clock })
  await w.rpm.load()
  await w.rpm.recover() // no start(): the kernel calls it only after recover returns
  const s = await w.rest()
  assert.equal(s.status.phase, 'passed')
})

test('a late RPM turn with changes after stop does not open a new run', async () => {
  const w = world('stop-late', { reviewer: [{ findings: [['major', 'one']] }], executor: ['hang'] })
  await started(w)
  await w.until((s) => s.status.phase === 'executor' && w.pending, 'executor step sent')
  await w.rpm.command('e1', 'stop')
  assert.equal(w.ops('cancelTurn').length, 1)
  w.pending() // the cancelled turn still settles with changes, origin rpm, the old step's key
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(w.rpm.runs('e1').length, 1)
  assert.deepEqual(w.state().status.phase === 'ended' && w.state().status.why, 'stopped')
  // Your own next turn with changes does open run 2.
  w.userTurn()
  await w.until((x) => x.run === 2, 'run 2')
})

test('the tree changes while the mark is being built: no mark on a stale tree, check and review again', async () => {
  const w = world('mark-race', { reviewer: [{}, {}] })
  // The first `mark` attempt (its diff) meets an edit: it must go back to the boundary.
  w.editDuringDiff = true
  await started(w)
  const s = await w.rest()
  assert.equal(s.status.phase, 'passed')
  assert.equal(s.journal.filter((e) => e.kind === 'review').length, 2, 'the new tree is checked and reviewed before the mark')
  const tree = s.mark.tree
  assert.equal(s.journal.filter((e) => e.kind === 'check').at(-1).tree, tree)
  assert.equal(s.journal.filter((e) => e.kind === 'review').at(-1).tree, tree)
})

test('a copied executor inherits the config and announces it (rpmOverview re-reads on the event)', async () => {
  const w = world('copied')
  await w.boot()
  await w.rpm.setConfig('e1', CFG)
  w.facts.e2 = { ...w.facts.e1, id: 'e2' }
  const events = []
  const off = w.rpm.onChange((e) => events.push(e))
  for (const fn of w.listeners.copied) fn('e1', 'e2')
  for (let i = 0; i < 500 && !events.length; i++) await new Promise((r) => setTimeout(r, 2))
  off()
  assert.deepEqual(events, [{ executor: 'e2', run: 0 }])
  assert.equal(w.rpm.config('e2').enabled, true)
  assert.deepEqual(w.rpm.overview().find((b) => b.executor === 'e2'), { executor: 'e2', enabled: true, live: false })
})

test('a check that timed out and could not be confirmed stopped: clones held until a confirmed stop', async () => {
  const w = world('timeout-unconfirmed', { check: ['timeout-unconfirmed'] })
  w.stopFails = true
  await started(w)
  let s = await w.rest()
  assert.equal(s.status.phase, 'called')
  assert.equal(s.status.why, 'check-error')
  assert.match(s.journal.find((e) => e.kind === 'fail').detail, /not confirmed stopped/)
  // Your entry does not start another check on top of it; Stop does not let the clones go.
  await w.rpm.note('e1', 'again')
  await w.rpm.command('e1', 'stop')
  s = await w.rest()
  assert.equal(s.status.phase, 'called')
  assert.equal(w.ops('release').length, 0)
  assert.equal(w.ops('check').length, 1)
  // Docker confirms the container is down: Stop ends the run and releases.
  w.stopFails = false
  await w.rpm.command('e1', 'stop')
  s = await w.rest()
  assert.deepEqual(s.status.phase === 'ended' && s.status.why, 'stopped')
  assert.equal(w.ops('release').length, 1)
})

// --- DPM's base override (docs/requirements-delivery.md §5.4, §14 T7) ------------------------------------

/** Poll until `fn` returns truthy (RPM's handling of a settle is asynchronous). */
async function eventually(fn, what) {
  for (let i = 0; i < 1000; i++) {
    const v = fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.fail(`timed out waiting for ${what}`)
}

/** A DPM message's turn with changes (origin 'dpm', its key). */
const dpmTurn = (w, key) => {
  w.tree++
  w.settle({ sessionId: 'e1', turnId: `e1:${++w.turns}`, origin: 'dpm', key, outcome: 'changes', tools: [] })
}
const overridesOf = (w) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(w.root, 'w', 't', 'rpm', 'e1', 'base-overrides.json'), 'utf8'))
  } catch {
    return undefined
  }
}

test('base override: a dpm turn with changes opens a run like yours, from the override; then it is spent', async () => {
  const w = world('override', { reviewer: [{}] })
  await w.boot()
  await w.rpm.setConfig('e1', CFG)
  await w.rpm.setBaseOverride('e1', 'app:1:4', [{ repo: 'app', commit: 'onto1' }])
  assert.deepEqual(overridesOf(w), { 'app:1:4': [{ repo: 'app', commit: 'onto1' }] }, 'durable in the RPM journal dir')
  dpmTurn(w, 'app:1:4')
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.deepEqual(s.journal[0].base, [{ repo: 'app', commit: 'onto1' }], 'the full PR diff, not the checkpoint')
  assert.deepEqual(overridesOf(w), {}, 'spent by its turn')
  // The next turn of yours starts from the usual base again.
  w.userTurn()
  await w.until((x) => x.run === 2, 'run 2')
  assert.equal(w.state().journal[0].base[0].commit, 'c0ffee')
})

test('base override: another key does not use it; a dpm turn without one uses the checkpoint; it survives a restart', async () => {
  const w = world('override-keys', { reviewer: [{}, {}] })
  await w.boot()
  await w.rpm.setConfig('e1', CFG)
  await w.rpm.setBaseOverride('e1', 'app:1:9', [{ repo: 'app', commit: 'onto9' }])
  dpmTurn(w, 'app:1:8')
  let s = await w.rest()
  assert.equal(s.journal[0].base[0].commit, 'c0ffee', 'a dpm turn without an override: the checkpoint, like yours')
  assert.deepEqual(overridesOf(w), { 'app:1:9': [{ repo: 'app', commit: 'onto9' }] }, 'kept for its own key')
  w.rpm.stop()
  await w.boot() // a restart between setBaseOverride and the turn
  dpmTurn(w, 'app:1:9')
  s = await w.until((x) => x.run === 2 && ['passed', 'called', 'ended'].includes(x.status.phase), 'run 2 rests')
  assert.equal(s.journal[0].base[0].commit, 'onto9')
  assert.deepEqual(overridesOf(w), {})
})

test('base override: a dpm turn without changes, or with RPM off, opens nothing and spends it', async () => {
  const w = world('override-nochange')
  await w.boot()
  await w.rpm.setConfig('e1', CFG)
  await w.rpm.setBaseOverride('e1', 'k1', [{ repo: 'app', commit: 'x' }])
  w.settle({ sessionId: 'e1', turnId: `e1:${++w.turns}`, origin: 'dpm', key: 'k1', outcome: 'no_changes', tools: [] })
  await w.rpm.setBaseOverride('e1', 'k2', [{ repo: 'app', commit: 'y' }])
  // A limited turn is no boundary: its continue carries the key, so the override stays.
  w.settle({ sessionId: 'e1', turnId: `e1:${++w.turns}`, origin: 'dpm', key: 'k2', outcome: 'limited', tools: [] })
  await eventually(() => !overridesOf(w)?.k1, 'k1 spent')
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(overridesOf(w), { k2: [{ repo: 'app', commit: 'y' }] })
  assert.equal(w.rpm.runs('e1').length, 0)
  await w.rpm.setConfig('e1', { enabled: false })
  dpmTurn(w, 'k2')
  await eventually(() => overridesOf(w) && !overridesOf(w).k2, 'k2 spent')
  assert.equal(w.rpm.runs('e1').length, 0, 'RPM off: no run')
  assert.deepEqual(overridesOf(w), {})
})

test('base override: a dpm turn inside a live run is not journaled as yours; refusals', async () => {
  const w = world('override-live', { reviewer: [{ findings: [['major', 'one']] }, { verify: [['F1', true]] }], executor: ['hang'] })
  await started(w)
  await w.until((s) => s.status.phase === 'executor' && w.pending, 'executor step sent')
  const before = w.state().journal.length
  dpmTurn(w, 'app:1:5')
  const handled = w.last.e1.turnId
  await eventually(() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(w.root, 'w', 't', 'rpm', 'e1', 'dpm-turn.json'), 'utf8')).turnId === handled
    } catch {
      return false
    }
  }, 'RPM handled the fix')
  assert.equal(w.state().journal.length, before, 'no turn entry')
  w.pending()
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  await assert.rejects(w.rpm.setBaseOverride('e1', '', [{ repo: 'app', commit: 'x' }]), /message key/)
  await assert.rejects(w.rpm.setBaseOverride('e1', 'k', []), /non-empty/)
  await assert.rejects(w.rpm.setBaseOverride('e1', 'k', [{ repo: 'app' }]), /non-empty/)
  await assert.rejects(w.rpm.setBaseOverride('nobody', 'k', [{ repo: 'app', commit: 'x' }]), /no such session/)
})

test('F11 · a DPM fix that settled while RPM was down is replayed on recovery, from its override, once', async () => {
  const w = world('override-replay', { reviewer: [{}] })
  await w.boot()
  await w.rpm.setConfig('e1', CFG)
  await w.rpm.setBaseOverride('e1', 'app:2:4', [{ repo: 'app', commit: 'onto2' }])
  w.rpm.stop() // the app goes down…
  dpmTurn(w, 'app:2:4') // …and the fix settles: only lastSettled has it
  assert.equal(w.rpm.runs('e1').length, 0)
  await w.boot()
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.equal(s.journal[0].turnId, w.last.e1.turnId)
  assert.deepEqual(s.journal[0].base, [{ repo: 'app', commit: 'onto2' }], 'from the override')
  assert.deepEqual(overridesOf(w), {})
  w.rpm.stop()
  await w.boot()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(w.rpm.runs('e1').length, 1, 'not replayed twice')
})

test('F11 · a DPM turn RPM already handled is not replayed: one that opened nothing, one inside a live run', async () => {
  const w = world('dpm-seen', { reviewer: [{ findings: [['major', 'one']] }, { verify: [['F1', true]] }], executor: ['hang'] })
  await w.boot()
  // RPM off: the fix opens nothing, and a later restart with RPM on does not open a run for it.
  const seenOf = () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(w.root, 'w', 't', 'rpm', 'e1', 'dpm-turn.json'), 'utf8')).turnId
    } catch {
      return undefined
    }
  }
  dpmTurn(w, 'app:3:1')
  await eventually(() => seenOf() === w.last.e1.turnId, 'the first fix handled')
  await w.rpm.setConfig('e1', CFG)
  w.rpm.stop()
  await w.boot()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(w.rpm.runs('e1').length, 0)
  // A fix inside a live run, then the run ends: no replay after a restart.
  w.userTurn()
  await w.until((s) => s.status.phase === 'executor' && w.pending, 'executor step sent')
  dpmTurn(w, 'app:3:2')
  const inLive = w.last.e1
  await eventually(() => seenOf() === inLive.turnId, 'handled inside the live run')
  w.pending()
  await w.rest()
  assert.equal(w.rpm.runs('e1').length, 1)
  w.last.e1 = inLive // as if it were the session's last settled turn at the restart
  w.rpm.stop()
  await w.boot()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(w.rpm.runs('e1').length, 1, 'no run replayed for it after the run ended')
})

// --- catch-up: the review switched on after the turn (Run) ------------------------------------------

test('catch-up · review switched on after the turn: nothing starts on the switch; Run opens the run the turn would have opened', async () => {
  const w = world('catchup', { reviewer: [{}] })
  const asked = []
  w.ports.sessions.firstCheckpointAfter = (id, after) => {
    asked.push([id, after])
    return [{ repo: 'app', commit: 'first0' }]
  }
  await w.boot()
  w.userTurn() // review off: no run
  await later()
  assert.equal(w.rpm.state('e1'), undefined)
  assert.equal(w.rpm.catchUpPending('e1'), false, 'off: nothing to catch up')

  await w.rpm.setConfig('e1', CFG)
  await later()
  assert.equal(w.rpm.state('e1'), undefined, 'the switch starts nothing: the settings come first')
  assert.equal(w.rpm.catchUpPending('e1'), true)

  await w.rpm.catchUp('e1')
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  // The same run a live turn opens (run а's journal without findings), from the first unreviewed turn.
  assert.deepEqual(w.kinds(), ['start', 'step:check', 'check', 'step:review', 'review', 'mark'])
  assert.equal(s.journal[0].turnId, 'e1:1')
  assert.equal(s.journal[0].base[0].commit, 'first0')
  assert.deepEqual(asked, [['e1', undefined]], 'no earlier run: from the session’s first turn')
  assert.equal(w.rpm.catchUpPending('e1'), false, 'the run took the turn')
  await assert.rejects(w.rpm.catchUp('e1'), /Nothing to review/)
  assert.deepEqual(w.errors, [])
})

test('catch-up · a turn the review took live, a turn without changes and a turn of RPM are never offered', async () => {
  const w = world('catchup-none', { reviewer: [{}] })
  await started(w) // on before the turn: the live run takes it
  await w.rest()
  assert.equal(w.rpm.catchUpPending('e1'), false)
  w.settle({ sessionId: 'e1', turnId: `e1:${++w.turns}`, origin: 'user', outcome: 'no_changes', tools: [] })
  await later()
  assert.equal(w.rpm.catchUpPending('e1'), false, 'no changes: a live turn opens no run either')
  w.settle({ sessionId: 'e1', turnId: `e1:${++w.turns}`, origin: 'rpm', key: 'x', outcome: 'changes', tools: [] })
  await later()
  assert.equal(w.rpm.catchUpPending('e1'), false, 'a late RPM turn opens nothing')
})

test('catch-up · after an earlier run, Run reviews from the first turn after that run', async () => {
  const w = world('catchup-after', { reviewer: [{}, {}] })
  const asked = []
  w.ports.sessions.firstCheckpointAfter = (id, after) => {
    asked.push(after)
    return [{ repo: 'app', commit: 'since1' }]
  }
  await started(w)
  await w.rest() // run 1 on e1:1 (from the session's first turn: no mark before it)
  await w.rpm.setConfig('e1', { enabled: false })
  w.userTurn() // e1:2 while off
  await later()
  await w.rpm.setConfig('e1', { enabled: true })
  assert.equal(w.rpm.catchUpPending('e1'), true)
  await w.rpm.catchUp('e1')
  const s = await w.until((x) => x.run === 2 && x.status.phase === 'passed', 'run 2 passed')
  assert.equal(s.journal[0].turnId, 'e1:2')
  assert.equal(s.journal[0].base[0].commit, 'since1')
  assert.deepEqual(asked, [undefined, 'e1:1'], 'run 1 from the first turn; Run from the turn after run 1')
})

test('catch-up · a later turn without changes does not hide the unreviewed change (review F1)', async () => {
  const w = world('catchup-question', { reviewer: [{}] })
  let changed
  w.ports.sessions.lastChanged = () => changed
  await w.boot()
  w.userTurn() // e1:1, the code, review off
  changed = w.last.e1
  w.settle({ sessionId: 'e1', turnId: `e1:${++w.turns}`, origin: 'user', outcome: 'no_changes', tools: [] }) // a question
  await later()
  await w.rpm.setConfig('e1', CFG)
  assert.equal(w.rpm.catchUpPending('e1'), true, 'the change before the question still waits')
  await w.rpm.catchUp('e1')
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.equal(s.journal[0].turnId, 'e1:1')
})

// --- the turn entry's base: every change of the session since its last mark (requirements-delivery.md §17) --------

/** Checkpoints per turn, each taken on the HEAD of `heads[turn]` (default `h0`), as the session manager keeps them. */
function checkpointed(w, heads = {}) {
  const cp = (n) => [{ repo: 'app', commit: `cp${n}` }]
  const seq = (turnId) => Number(turnId.split(':')[1])
  w.ports.sessions.checkpointBefore = (_id, turnId) => cp(seq(turnId))
  w.ports.sessions.firstCheckpointAfter = (_id, after) => (seq(after ?? 'e1:0') < w.turns ? cp(seq(after ?? 'e1:0') + 1) : undefined)
  w.ports.git.parentOf = async (_ws, _task, _repo, c) => heads[Number(c.slice(2))] ?? 'h0'
}

test('§17 · turns that edited files without reporting changes: the run opened by a later turn reviews them too', async () => {
  const w = world('base-unreported', { reviewer: [{}, {}] })
  checkpointed(w)
  await w.boot()
  await w.rpm.setConfig('e1', CFG)
  // The field case: turns 1 and 2 edit the clone but end blocked / without `complete` — no run opens on them.
  for (const outcome of ['blocked', 'incomplete']) {
    w.tree++
    w.settle({ sessionId: 'e1', turnId: `e1:${++w.turns}`, origin: 'user', outcome, tools: [] })
  }
  await later()
  assert.equal(w.rpm.state('e1'), undefined, 'no run on a turn that did not report changes')
  w.userTurn() // e1:3 reports changes
  let s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.equal(s.journal[0].turnId, 'e1:3')
  assert.deepEqual(s.journal[0].base, [{ repo: 'app', commit: 'cp1', from: 'checkpoint' }], 'from before turn 1, not before turn 3')
  // After that mark, a cancelled turn with edits and a turn with changes: the next run starts after the mark.
  w.tree++
  w.settle({ sessionId: 'e1', turnId: `e1:${++w.turns}`, origin: 'user', outcome: 'cancelled', tools: [] })
  w.userTurn() // e1:5
  s = await w.until((x) => x.run === 2 && x.status.phase === 'passed', 'run 2 passed')
  assert.deepEqual(s.journal[0].base, [{ repo: 'app', commit: 'cp4', from: 'checkpoint' }], 'from the first turn after run 1')
  assert.deepEqual(w.errors, [])
})

test('§17 · not past another writer: with a second executor writing the repo, a live turn\'s run starts at its own checkpoint (review F1)', async () => {
  const w = world('base-other-writer', { reviewer: [{}] })
  checkpointed(w)
  w.facts.e2 = { id: 'e2', ws: 'w', task: 't', title: 'Helper', role: 'executor', agent: 'claude', writeRepos: ['app'], state: 'started' }
  await w.boot()
  await w.rpm.setConfig('e1', CFG)
  w.tree++
  w.settle({ sessionId: 'e1', turnId: `e1:${++w.turns}`, origin: 'user', outcome: 'no_changes', tools: [] })
  w.tree++ // e2 edits the shared clone in between, Deliver off
  w.userTurn() // e1:2
  const s = await w.rest()
  assert.deepEqual(s.journal[0].base, [{ repo: 'app', commit: 'cp2', from: 'checkpoint' }], 'e2’s change is not reviewed under e1')
  // A draft writer has run nothing: e1 reaches back again.
  w.facts.e2.state = 'draft'
  w.tree++
  w.settle({ sessionId: 'e1', turnId: `e1:${++w.turns}`, origin: 'user', outcome: 'blocked', tools: [] })
  w.userTurn() // e1:4
  const s2 = await w.until((x) => x.run === 2 && x.status.phase === 'passed', 'run 2 passed')
  assert.deepEqual(s2.journal[0].base, [{ repo: 'app', commit: 'cp3', from: 'checkpoint' }])
})

test('§17 · not past a commit: an earlier checkpoint on another HEAD (a delivery, an adopt) is not reached back to', async () => {
  const w = world('base-head-moved', { reviewer: [{}] })
  checkpointed(w, { 2: 'h1' }) // a commit between turn 1 and turn 2 (DPM delivered turn 1's change)
  await w.boot()
  await w.rpm.setConfig('e1', { enabled: false })
  w.userTurn() // e1:1, review off: delivered without one
  await later()
  await w.rpm.setConfig('e1', CFG)
  w.userTurn() // e1:2, on h1
  const s = await w.rest()
  assert.deepEqual(s.journal[0].base, [{ repo: 'app', commit: 'cp2', from: 'checkpoint' }], 'its own checkpoint, as before')
})

// --- the review entry (requirements-rpm-review-entry, phase 1) ---------------------------------

const GOAL = 'Export to CSV; must handle 1M rows.'

/** A draft executor picks *review*, then starts: the manager asks `entryOf` and emits the entry event. */
async function reviewEntry(w, { goal = GOAL, fire = true } = {}) {
  w.facts.e1 = { ...w.facts.e1, state: 'draft', startPrompt: goal }
  await w.boot()
  await w.rpm.setConfig('e1', CFG)
  await w.rpm.setEntry('e1', { start: 'review' })
  w.facts.e1.state = 'started'
  assert.equal(w.rpm.entryOf('e1'), w.rpm.entry('e1').id, 'the start skips the first message')
  if (fire) for (const fn of w.listeners.entry) fn('e1')
}
/** Poll for a condition that needs no run (an entry consumed, a copy written). */
async function poll(fn, what) {
  for (let i = 0; i < 2000; i++) {
    const v = fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 2))
  }
  assert.fail(`timed out waiting for ${what}`)
}
const entryLines = (w) => w.lines.filter((l) => l.id === 'e1' && l.line.kind === 'start').map((l) => l.line)

test('review entry, no check: run 1 opens with no turn, a full review first; the goal is the task, in the first executor message only', async () => {
  const w = world('entry-open', {
    checks: [],
    reviewer: [{ findings: [['major', 'one'], ['major', 'two']] }, { verify: [['F1', true], ['F2', false]] }, { verify: [['F2', true]] }],
    executor: [{ edit: true, replies: [['F1', 'fixed'], ['F2', 'fixed']] }, { edit: true, replies: [['F2', 'fixed']] }]
  })
  await reviewEntry(w)
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.deepEqual(w.kinds().slice(0, 3), ['start', 'step:review', 'review'], 'no turn, no check: straight to a full review')
  const start = s.journal[0]
  assert.equal(start.origin, 'manual')
  assert.equal(start.turnId, undefined)
  assert.equal(start.goal, GOAL)
  assert.equal(start.entry, w.rpm.entry('e1').id)
  assert.deepEqual(start.base, [{ repo: 'app', commit: 'ba5e00', from: 'default-branch', ref: 'origin/main' }])
  assert.equal(s.journal[1].full, true)
  // The base ref was refreshed first, then the merge-base taken; the diff is against it, not HEAD.
  assert.deepEqual(w.ops('refreshBase'), [{ op: 'refreshBase', repo: 'app', branch: 'main' }])
  assert.deepEqual(w.ops('mergeBase'), [{ op: 'mergeBase', repo: 'app', branch: 'main' }])
  assert.ok(w.ops('diff').every((d) => d.base === 'ba5e00'))
  // The reviewer's task is the goal, first.
  const prompt = w.ops('createReviewer')[0].prompt
  assert.match(prompt, new RegExp(`## Task\\n\\n${GOAL.replace(/[.]/g, '\\.')}`))
  // The executor's first RPM message carries the goal and the base; its second does not.
  const sends = w.ops('send')
  assert.equal(sends.length, 2)
  assert.match(sends[0].text, /^The task \(from the user\):\n\nExport to CSV/)
  assert.match(sends[0].text, /The branch's changes against `origin\/main` are under review; you continue on `t`\./)
  assert.match(sends[0].text, /gurt review: work on these findings\./)
  assert.doesNotMatch(sends[1].text, /Export to CSV|The task \(from the user\)/)
  // The entry is spent; the chat says what the review is against, with the goal behind ▾.
  assert.ok(w.rpm.entry('e1').consumed)
  assert.equal(w.rpm.entryOf('e1'), undefined)
  assert.deepEqual(entryLines(w).map((l) => [l.run, l.seq, l.more, l.text]), [[1, 1, 'review started — against origin/main @ ba5e00', GOAL]])
  assert.deepEqual(w.ops('hold'), [{ op: 'hold', id: 'e1' }])
  assert.deepEqual(w.errors, [])
})

test('review entry with a red check: the executor fixes it first, and that message carries the goal', async () => {
  const w = world('entry-red', {
    check: [1],
    reviewer: [{ findings: [['major', 'one']] }, { verify: [['F1', true]] }],
    executor: [{ edit: true }, { edit: true, replies: [['F1', 'fixed']] }]
  })
  await reviewEntry(w)
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.deepEqual(w.kinds().slice(0, 5), ['start', 'step:check', 'check', 'step:executor', 'turn'])
  const [first, second] = w.ops('send')
  assert.equal(first.kind, 'check-red')
  assert.match(first.text, /^The task \(from the user\):\n\nExport to CSV[\s\S]*the check failed/)
  assert.equal(second.kind, 'handoff')
  assert.doesNotMatch(second.text, /Export to CSV/)
})

test('review entry: a user turn before the first RPM executor step does not suppress the goal', async () => {
  const w = world('entry-user-turn', {
    check: ['hang'],
    reviewer: [{ findings: [['major', 'one']] }, { verify: [['F1', true]] }],
    executor: [{ edit: true, replies: [['F1', 'fixed']] }]
  })
  await reviewEntry(w)
  await w.until((s) => s.status.phase === 'check', 'the first check runs')
  w.userTurn() // you ask the executor something while the first check runs
  await w.until((s) => s.journal.some((e) => e.kind === 'turn' && e.origin === 'user'), 'your turn is recorded')
  w.finishCheck()
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  const sends = w.ops('send')
  assert.match(sends[0].text, /^The task \(from the user\):\n\nExport to CSV/)
})

test('review entry with an empty diff: no run, a line with the goal, the entry consumed', async () => {
  const w = world('entry-empty', { checks: [] })
  w.emptyDiff = true
  await reviewEntry(w)
  await poll(() => w.rpm.entry('e1').consumed, 'the entry is consumed')
  assert.deepEqual(w.rpm.runs('e1'), [])
  assert.deepEqual(entryLines(w).map((l) => [l.run, l.more, l.text]), [[0, 'Nothing to review: `t` has no changes against `origin/main`.', GOAL]])
  assert.deepEqual(w.ops('hold'), [])
})

test('review entry on an unborn repo: the base is the empty tree, everything in it is reviewed', async () => {
  const w = world('entry-unborn', { checks: [], reviewer: [{}] })
  w.mergeBase = { commit: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', empty: true }
  await reviewEntry(w)
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.deepEqual(s.journal[0].base, [{ repo: 'app', commit: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', from: 'empty' }])
  assert.equal(entryLines(w)[0].more, 'review started — against nothing (no commit yet)')
})

test('review entry with RPM turned off after Run: the start still skips the goal; RPM refuses with a line, nothing runs', async () => {
  // Run pressed with *review*; the session waits in the queue (or is starting) when review is turned off.
  const w = world('entry-off', { checks: [] })
  await reviewEntry(w, { fire: false })
  await w.rpm.setConfig('e1', { enabled: false })
  assert.equal(w.rpm.entryOf('e1'), w.rpm.entry('e1').id, 'the goal never becomes a task')
  for (const fn of w.listeners.entry) fn('e1')
  await poll(() => w.rpm.entry('e1').consumed, 'the entry is consumed')
  assert.deepEqual(w.rpm.runs('e1'), [])
  assert.match(entryLines(w)[0].more, /^Review is off, so the goal was not acted on/)
  assert.equal(entryLines(w)[0].text, GOAL)
  assert.deepEqual(w.ops('send'), [])
})

test('review turned off on the draft: the hidden choice goes back to fix, so the first message is a task again', async () => {
  const w = world('entry-off-draft')
  w.facts.e1 = { ...w.facts.e1, state: 'draft', startPrompt: GOAL }
  await w.boot()
  await w.rpm.setConfig('e1', CFG)
  await w.rpm.setEntry('e1', { start: 'review' })
  const id = w.rpm.entry('e1').id
  await w.rpm.setConfig('e1', { enabled: false })
  assert.deepEqual(w.rpm.entry('e1'), { id, start: 'fix' })
  w.facts.e1.state = 'started'
  assert.equal(w.rpm.entryOf('e1'), undefined)
})

test('review entry with no base: refused with the reason; a ref not refreshed is only noted', async () => {
  const w = world('entry-no-base', { checks: [] })
  w.mergeBase = { error: 'origin/main is not in the clone' }
  w.refresh = { ok: false, detail: 'network down' }
  await reviewEntry(w)
  await poll(() => w.rpm.entry('e1').consumed, 'the entry is consumed')
  assert.deepEqual(w.rpm.runs('e1'), [])
  assert.equal(entryLines(w)[0].more, 'No base to review against: origin/main is not in the clone')

  const v = world('entry-not-refreshed', { checks: [], reviewer: [{}] })
  v.refresh = { ok: false, detail: 'network down' }
  await reviewEntry(v)
  assert.equal(v.phase(await v.rest()), 'passed')
  assert.equal(entryLines(v)[0].text, `${GOAL}\n\norigin/main not refreshed: network down`)
})

test('recovery: a started review entry whose event was lost opens once; a run whose entry was not marked consumed opens nothing more', async () => {
  // Row 1: the session started, the event never handled (a crash right after the start).
  const w = world('entry-recover', { checks: [], reviewer: [{}] })
  await reviewEntry(w, { fire: false })
  w.rpm.stop()
  await w.boot()
  assert.equal(w.phase(await w.rest()), 'passed')
  assert.equal(w.rpm.runs('e1').length, 1)
  assert.ok(w.rpm.entry('e1').consumed)
  await w.boot()
  assert.equal(w.rpm.runs('e1').length, 1, 'a second boot opens nothing')

  // Row 2: `start` written, `entry.json` not marked consumed yet.
  const file = path.join(w.root, 'w', 't', 'rpm', 'e1', 'entry.json')
  const entry = JSON.parse(fs.readFileSync(file, 'utf8'))
  delete entry.consumed
  fs.writeFileSync(file, JSON.stringify(entry))
  w.rpm.stop()
  await w.boot()
  await poll(() => w.rpm.entry('e1').consumed, 'consumed on recovery')
  assert.equal(w.rpm.runs('e1').length, 1)
  assert.equal(entryLines(w).length, 1, 'no second start line')
  assert.equal(w.ops('createReviewer').length, 1)
})

test('a later turn-entry run carries the goal of the review entry before its own task', async () => {
  const w = world('entry-later', { checks: [], reviewer: [{}, {}] })
  await reviewEntry(w)
  assert.equal(w.phase(await w.rest()), 'passed')
  w.userTurn()
  await w.until((s) => s.run === 2 && s.status.phase === 'passed', 'run 2 passes')
  const s2 = w.state()
  assert.equal(s2.journal[0].origin, 'turn')
  assert.deepEqual(s2.journal[0].base, [{ repo: 'app', commit: 'c0ffee', from: 'checkpoint' }])
  const prompt = w.ops('createReviewer')[1].prompt
  assert.match(prompt, /## Task\n\nExport to CSV; must handle 1M rows\.\n\n---\n\nAdd the feature\./)
})

test('the entry choice: only a draft executor sets it; Duplicate carries it as a fresh one', async () => {
  const w = world('entry-choice')
  w.facts.e1 = { ...w.facts.e1, state: 'draft' }
  await w.boot()
  assert.equal(w.rpm.entry('e1'), undefined, 'no file = fix')
  await w.rpm.setEntry('e1', { start: 'review' })
  const first = w.rpm.entry('e1')
  assert.equal(first.start, 'review')
  await assert.rejects(w.rpm.setEntry('e1', { start: 'nope' }), /start must be "fix" or "review"/)
  w.facts.e2 = { ...w.facts.e1, id: 'e2' }
  for (const fn of w.listeners.copied) fn('e1', 'e2')
  await poll(() => w.rpm.entry('e2'), 'the copy has an entry')
  assert.equal(w.rpm.entry('e2').start, 'review')
  assert.notEqual(w.rpm.entry('e2').id, first.id)
  assert.equal(w.rpm.entry('e2').consumed, undefined)
  w.facts.e1.state = 'started'
  await assert.rejects(w.rpm.setEntry('e1', { start: 'fix' }), /on the draft/)
  w.facts.r9 = { ...w.facts.e1, id: 'r9', role: 'reviewer' }
  await assert.rejects(w.rpm.setEntry('r9', { start: 'fix' }), /Only an executor/)
  assert.equal(w.rpm.entryOf('r9'), undefined)
})

// --- hold after review and publishing (requirements-rpm-review-entry, phase 4) ------------------

const PR = { repo: 'app', host: 'github.com', owner: 'o', name: 'app', number: 7, url: 'https://github.com/o/app/pull/7', title: 'Export', base: 'main', head: 'feature/export' }

/** A review entry with hold, held after R1; with `pr`, the start carries it (phase 2 writes it; here the
 *  journal is given it on disk, and RPM boots again over it). */
async function held(w, { pr = true } = {}) {
  w.facts.e1 = { ...w.facts.e1, state: 'draft', startPrompt: GOAL }
  await w.boot()
  await w.rpm.setConfig('e1', { ...CFG, afterReview: 'hold' })
  await w.rpm.setEntry('e1', { start: 'review' })
  w.facts.e1.state = 'started'
  for (const fn of w.listeners.entry) fn('e1')
  const s = await w.rest()
  assert.equal(s.status.phase === 'called' && s.status.why, 'review-held')
  if (pr) {
    const file = path.join(w.root, 'w', 't', 'rpm', 'e1', 'runs', '1.jsonl')
    const lines = fs.readFileSync(file, 'utf8').split('\n')
    lines[0] = JSON.stringify({ ...JSON.parse(lines[0]), pr: PR })
    fs.writeFileSync(file, lines.join('\n'))
    w.rpm.stop()
    await w.boot()
  }
  return w.rest()
}

test('hold: R1 holds with a notification on the executor filter; verdicts do not lift it, Continue sends the findings on', async () => {
  const w = world('hold-continue', { checks: [], reviewer: [{ findings: [['major', 'one']] }, { verify: [['F1', true]] }], executor: [{ edit: true, replies: [['F1', 'fixed']] }] })
  await held(w, { pr: false })
  assert.deepEqual(w.notes.at(-1), { sessionId: 'e1', kind: 'called', text: 'Review waits for you · R1: 1 finding', reason: 'review-held', open: { filter: 'executor' } })
  assert.deepEqual(w.ops('send'), [], 'nothing went to the executor')
  await w.rpm.verdict('e1', 'F1', 'must', 'needed')
  await w.rpm.note('e1', 'mind the tests')
  await later()
  assert.equal(w.state().status.why, 'review-held')
  await w.rpm.command('e1', 'resume')
  // R2 (verify) holds again; Continue then marks.
  let s = await w.until((x) => x.status.phase === 'called' && x.status.review === 2, 'the hold after R2')
  assert.equal(s.status.items.length, 0)
  assert.equal(w.notes.at(-1).text, 'Review waits for you · R2: clean')
  await w.rpm.command('e1', 'resume')
  s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.match(w.ops('send')[0].text, /^The task \(from the user\):/)
  assert.deepEqual(w.errors, [])
})

test('publish: refused with no PR; inline on the PR head; the result journaled, the hold kept', async () => {
  const w = world('publish-inline', { checks: [], reviewer: [{ findings: [['major', 'one'], ['minor', 'two']] }] })
  await held(w, { pr: false })
  await assert.rejects(w.rpm.publish('e1', 1), /no pull request/)
  assert.ok(!w.kinds().includes('publish'), 'a refusal journals nothing')

  const v = world('publish-inline-pr', { checks: [], reviewer: [{ findings: [['major', 'one'], ['minor', 'two']] }] })
  await held(v)
  assert.deepEqual(v.state().pr, PR)
  await v.rpm.verdict('e1', 'F1', 'must')
  v.emptyDiff = true // nothing edited on top of the PR's head
  await v.rpm.publish('e1', 1)
  const posts = v.ops('publishReview')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].review.commitId, 'c0ffee')
  assert.deepEqual(posts[0].review.comments.map((c) => [c.path, c.line]), [['src/a.ts', 1]], 'only the must finding, inline, without the repo prefix')
  const j = v.state().journal
  const pub = j.find((e) => e.kind === 'publish')
  assert.equal(pub.by, 'you')
  assert.deepEqual(pub.findings, ['F1'])
  const res = j.find((e) => e.kind === 'published')
  assert.equal(res.key, pub.key)
  assert.equal(res.inline, 1)
  assert.equal(res.inBody, 0)
  assert.match(res.url, /pullrequestreview-1/)
  assert.ok(pub.seq < res.seq, 'the intent before the result')
  assert.equal(v.state().status.why, 'review-held', 'a publish is no answer')
  assert.deepEqual(v.state().publish, { pending: false, findings: 1, url: res.url, inline: 1, inBody: 0 })
  // `open` widens the set; a second publish is allowed.
  await v.rpm.publish('e1', 1, { findings: 'open' })
  assert.deepEqual(v.state().journal.filter((e) => e.kind === 'publish').at(-1).findings, ['F1', 'F2'])
  await assert.rejects(v.rpm.publish('e1', 2), /live run/)
  assert.deepEqual(v.errors, [])
})

test('publish: a local tree goes into the body; a 422 retries once in the body; a closed PR is a failed result', async () => {
  const w = world('publish-local', { checks: [], reviewer: [{ findings: [['major', 'one']] }] })
  await held(w)
  await w.rpm.verdict('e1', 'F1', 'must')
  // The diff on top of HEAD is not empty: edits not pushed.
  await w.rpm.publish('e1', 1)
  let post = w.ops('publishReview').at(-1).review
  assert.deepEqual(post.comments, [])
  assert.match(post.body, /\(local, not pushed\)/)

  w.emptyDiff = true
  w.posts.push({ error: 'gh: Unprocessable Entity (HTTP 422)', unprocessable: true })
  await w.rpm.publish('e1', 1)
  const two = w.ops('publishReview').slice(-2).map((c) => c.review)
  assert.equal(two[0].comments.length, 1)
  assert.equal(two[1].comments.length, 0)
  assert.doesNotMatch(two[1].body, /not pushed/)
  let res = w.state().journal.filter((e) => e.kind === 'published').at(-1)
  assert.deepEqual([res.inline, res.inBody, res.error], [0, 1, undefined])

  w.prHead = { state: 'MERGED', headOid: 'c0ffee' }
  const before = w.ops('publishReview').length
  await w.rpm.publish('e1', 1)
  res = w.state().journal.filter((e) => e.kind === 'published').at(-1)
  assert.match(res.error, /merged/)
  assert.equal(w.ops('publishReview').length, before, 'nothing posted to a merged PR')
})

test('publish cut by a restart: never posted again, the result is unknown, and a new publish is allowed after', async () => {
  const w = world('publish-crash', { checks: [], reviewer: [{ findings: [['major', 'one']] }] })
  await held(w)
  await w.rpm.verdict('e1', 'F1', 'must')
  w.posts.push('hang')
  void w.rpm.publish('e1', 1)
  await w.until((s) => s.publish?.pending, 'the publish pending')
  await poll(() => w.ops('publishReview').length === 1, 'the post under way')
  await assert.rejects(w.rpm.publish('e1', 1), /earlier publish has no result/)
  w.rpm.stop()
  await w.boot()
  const s = await w.rest()
  const res = s.journal.filter((e) => e.kind === 'published')
  assert.equal(res.length, 1)
  assert.equal(res[0].unknown, true)
  assert.match(res[0].comment, /check the PR before publishing again/)
  assert.equal(w.ops('publishReview').length, 1, 'not re-posted on its own')
  assert.equal(s.status.why, 'review-held')
  await w.boot()
  assert.equal(w.state().journal.filter((e) => e.kind === 'published').length, 1, 'a second boot writes nothing more')
  await w.rpm.publish('e1', 1)
  assert.equal(w.ops('publishReview').length, 2)
})

test('afterReview is a setting: checked, and switching to continue lifts the hold', async () => {
  const w = world('hold-switch', { checks: [], reviewer: [{ findings: [['major', 'one']] }, { verify: [['F1', true]] }], executor: [{ edit: true, replies: [['F1', 'fixed']] }] })
  await held(w, { pr: false })
  await assert.rejects(w.rpm.setConfig('e1', { afterReview: 'later' }), /afterReview must be/)
  await w.rpm.setConfig('e1', { afterReview: 'continue' })
  assert.equal(w.phase(await w.until((s) => s.status.phase === 'passed', 'the mark')), 'passed')
  assert.equal(w.ops('send').length, 1)
})

// --- the PR field (requirements-rpm-review-entry, phase 2) ----------------------------------------

/** The Review tab, bundled for real: what the app renders for a state the engine produced. */
const uiFile = path.join(tmp, 'ui.mjs')
await bundle({
  stdin: {
    contents: [
      `export { ReviewTabView } from ${S('src/rpm/ui/ReviewTab.tsx')}`,
      `export { RpmHostProvider } from ${S('src/rpm/ui/host.tsx')}`,
      `export { createElement } from 'react'`,
      `export { renderToStaticMarkup } from 'react-dom/server'`
    ].join('\n'),
    resolveDir: ROOT,
    loader: 'tsx'
  },
  jsx: 'automatic',
  banner: { js: "import { createRequire as __gurtRequire } from 'node:module'; const require = __gurtRequire(import.meta.url);" },
  outfile: uiFile
})
const ui = await import(pathToFileURL(uiFile).href)
/** The Review tab's markup for this state, with a host that does nothing. */
function renderTab(state) {
  const h = ui.createElement
  const host = {
    api: { rpmRuns: async () => [], rpmState: async () => undefined, rpmConfig: async () => state.config, onRpm: () => () => {} },
    openFile: () => {}, openChat: () => {}, confirm: async () => true, reviewerProblem: () => undefined,
    InfoDot: () => null, ReviewerFields: () => null
  }
  const runs = [{ run: state.run, startedAt: '', result: 'live', findings: state.findings.length, reviews: 1 }]
  return ui.renderToStaticMarkup(h(ui.RpmHostProvider, { host }, h(ui.ReviewTabView, { executor: 'e1', data: { loaded: true, state, runs, config: state.config, error: undefined }, onRun: () => {} })))
}

/** The PR as the start reads it: the ref, its description, when it was read. */
const READ = { ...PR, headOid: 'c0ffee', body: 'Adds CSV export.\nStreams rows.', readAt: '2026-12-08T10:00:00Z' }
const PR_BLOCK = "---\nPull request #7: Export (o/app, main ← feature/export)\nThe PR's description, as its author wrote it:\nAdds CSV export.\nStreams rows."

/**
 * A draft executor in the scope named after the PR's head picks *review*, types the PR field, then starts.
 * @param {any} w
 * @param {{ goal?: string, pr?: string, read?: any, task?: string, config?: Record<string, unknown>, fire?: boolean }} [o]
 */
async function prEntry(w, { goal = GOAL, pr = '#7', read = READ, task = 'feature/export', config = {}, fire = true } = {}) {
  w.facts.e1 = { ...w.facts.e1, task, state: 'draft', startPrompt: goal }
  w.readPr = read
  await w.boot()
  await w.rpm.setConfig('e1', { ...CFG, ...config })
  await w.rpm.setEntry('e1', { start: 'review', pr })
  w.facts.e1.state = 'started'
  if (fire) for (const fn of w.listeners.entry) fn('e1')
}

test('PR review entry: the PR base is the diff base, its title and description join the goal, the PR is in start; held, Publish appears and posts to it', async () => {
  const w = world('pr-open', { checks: [], reviewer: [{ findings: [['major', 'one']] }] })
  await prEntry(w, { config: { afterReview: 'hold' } })
  assert.deepEqual(w.rpm.entry('e1').pr, '#7', 'the draft keeps the text only')
  const s = await w.rest()
  assert.equal(s.status.why, 'review-held')
  const start = s.journal[0]
  assert.deepEqual(start.pr, { ...PR, headOid: 'c0ffee' }, 'the ref only: the description lives in the goal')
  assert.equal(start.goal, `${GOAL}\n\n${PR_BLOCK}`)
  assert.deepEqual(start.base, [{ repo: 'app', commit: 'ba5e00', from: 'pr-base', ref: 'origin/main' }])
  assert.deepEqual(w.ops('readPr').map((c) => c.input), ['#7'], 'read once, at the start')
  // The head is fetched to check the clone continues it (§11), then the PR's base for the merge-base.
  assert.deepEqual(w.ops('refreshBase').map((c) => c.branch), ['feature/export', 'main'])
  assert.deepEqual(w.ops('isAncestor').map((c) => c.commit), ['c0ffee', 'ba5e00'], 'the PR head at the start, then the base before R1')
  assert.deepEqual(w.ops('mergeBase'), [{ op: 'mergeBase', repo: 'app', branch: 'main' }])
  const prompt = w.ops('createReviewer')[0].prompt
  assert.match(prompt, /## Task\n\nExport to CSV; must handle 1M rows\.\n\n---\nPull request #7/)
  assert.match(prompt, /## Changes\n\nChanges on `feature\/export` against `origin\/main` \(merge-base `ba5e00`\)\.\n/)
  assert.equal(entryLines(w)[0].more, 'review started — against origin/main @ ba5e00 · PR #7')
  // Phase 4's publish, now on the PR the field named: the Publish button shows, and posts to #7.
  assert.deepEqual(s.pr, start.pr)
  const html = renderTab(s)
  assert.match(html, />Publish to PR…</)
  assert.match(html, /Started as a review of feature\/export against origin\/main · PR #7/)
  await w.rpm.verdict('e1', 'F1', 'must')
  w.emptyDiff = true
  await w.rpm.publish('e1', 1)
  assert.deepEqual(w.ops('prHead'), [{ op: 'prHead', number: 7 }])
  assert.equal(w.ops('publishReview')[0].number, 7)
  assert.match(w.state().journal.find((e) => e.kind === 'publish').pr, /pull\/7$/)
  assert.deepEqual(w.errors, [])
})

test('PR review entry: an empty goal is the PR block alone', async () => {
  const w = world('pr-empty-goal', { checks: [], reviewer: [{}] })
  w.ports.git.branchFor = () => 'feature/export'
  await prEntry(w, { goal: '', task: 'short-name' })
  const s = await w.rest()
  assert.equal(s.journal[0].goal, PR_BLOCK)
  assert.equal(entryLines(w)[0].text, PR_BLOCK)
})

test('PR review entry: refused when the PR cannot be read or reviewed, or the scope is not its head branch', async () => {
  const w = world('pr-wrong-scope', { checks: [] })
  await prEntry(w, { task: 't' })
  await poll(() => w.rpm.entry('e1').consumed, 'the entry is consumed')
  assert.deepEqual(w.rpm.runs('e1'), [])
  assert.match(entryLines(w)[0].more, /^The scope branch "t" is not the PR's head branch "feature\/export"/)
  assert.equal(entryLines(w)[0].text, GOAL)

  for (const [name, error] of [
    ['pr-merged', 'Pull request #7 is merged: there is nothing to finish.'],
    ['pr-offline', 'gh: could not resolve host github.com']
  ]) {
    const v = world(name, { checks: [] })
    await prEntry(v, { read: { error } })
    await poll(() => v.rpm.entry('e1').consumed, 'the entry is consumed')
    assert.deepEqual(v.rpm.runs('e1'), [])
    assert.equal(entryLines(v)[0].more, `The pull request "#7" cannot be reviewed: ${error}`)
    assert.deepEqual(v.ops('send'), [], 'the goal never runs as a task')
  }

  const u = world('pr-not-writable', { checks: [] })
  await prEntry(u, { read: { ...READ, repo: 'lib', name: 'lib' } })
  await poll(() => u.rpm.entry('e1').consumed, 'the entry is consumed')
  assert.match(entryLines(u)[0].more, /repository "lib" is not mounted for write/)
})

test('PR review entry in a multi-repo scope: the PR\'s repo diffs against the PR base, the others against their default branch', async () => {
  const w = world('pr-multi', { checks: [], reviewer: [{}] })
  w.facts.e1.writeRepos = ['app', 'lib']
  w.mergeBase = (repo) => ({ commit: repo === 'lib' ? 'ba5e11' : 'ba5e00' })
  const read = { ...READ, repo: 'lib', name: 'lib', base: 'develop', url: 'https://github.com/o/lib/pull/7' }
  await prEntry(w, { pr: 'https://github.com/o/lib/pull/7', read })
  const s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  assert.deepEqual(w.ops('readPr')[0].repos, ['app', 'lib'])
  assert.deepEqual(s.journal[0].base, [
    { repo: 'app', commit: 'ba5e00', from: 'default-branch', ref: 'origin/main' },
    { repo: 'lib', commit: 'ba5e11', from: 'pr-base', ref: 'origin/develop' }
  ])
  assert.deepEqual(w.ops('mergeBase').map((c) => [c.repo, c.branch]), [['app', 'main'], ['lib', 'develop']])
  const prompt = w.ops('createReviewer')[0].prompt
  assert.match(prompt, /app: Changes on `feature\/export` against `origin\/main` \(merge-base `ba5e00`\)\.\nlib: Changes on `feature\/export` against `origin\/develop` \(merge-base `ba5e11`\)\./)
})

test('the PR field: stored as typed, not read on the draft; the Start switch keeps it; Duplicate carries it; checked', async () => {
  const w = world('pr-field', { checks: [] })
  w.facts.e1 = { ...w.facts.e1, state: 'draft' }
  await w.boot()
  await w.rpm.setEntry('e1', { pr: ' #7 ' })
  assert.deepEqual(w.rpm.entry('e1'), { id: w.rpm.entry('e1').id, start: 'review', pr: '#7' }, 'a PR field means review')
  assert.deepEqual(w.ops('readPr'), [], 'not read on the draft')
  await w.rpm.setEntry('e1', { start: 'fix' })
  await w.rpm.setEntry('e1', { start: 'review' })
  assert.equal(w.rpm.entry('e1').pr, '#7')
  await w.rpm.setEntry('e1', { pr: '#8' })
  w.facts.e2 = { ...w.facts.e1, id: 'e2' }
  for (const fn of w.listeners.copied) fn('e1', 'e2')
  assert.equal(w.rpm.entry('e2').pr, '#8', 'the copy has it as the event returns')
  await w.rpm.setEntry('e1', { pr: '' })
  assert.deepEqual(Object.keys(w.rpm.entry('e1')).sort(), ['id', 'start'])
  await assert.rejects(w.rpm.setEntry('e1', {}), /start must be/)
  await assert.rejects(w.rpm.setEntry('e1', { pr: 7 }), /URL or #number/)
  w.facts.e1.state = 'started'
  await assert.rejects(w.rpm.setEntry('e1', { pr: '#7' }), /on the draft/)
})

test('base-moved: a rebase that dropped the base calls you before the review; Continue calls again; Re-base recomputes it and the next review is full', async () => {
  const w = world('base-moved', {
    checks: [],
    reviewer: [{ findings: [['major', 'one']] }, { verify: [['F1', true]] }],
    executor: ['hang']
  })
  let moved = false
  w.ancestor = (_repo, commit) => !(moved && commit === 'ba5e00')
  await reviewEntry(w)
  await w.until((s) => s.journal.some((e) => e.kind === 'step' && e.what === 'executor'), 'R1 goes to the executor')
  // The executor's branch is rebased while it works: the merge-base taken at the start is gone.
  moved = true
  w.pending()
  let s = await w.rest()
  assert.deepEqual([s.status.phase, s.status.why], ['called', 'base-moved'])
  assert.equal(w.ops('createReviewer').length, 1, 'no review on a base that is gone')
  assert.equal(w.notes.at(-1).text, "Review waits for you · the base left the branch's history — re-base or stop")
  const line = w.lines.filter((l) => l.id === 'e1').at(-1).line
  assert.equal(line.more, "the base is no longer in the branch's history — re-base or stop")
  await w.rpm.command('e1', 'resume')
  s = await w.until((x) => x.journal.filter((e) => e.kind === 'call').length === 2, 'called again')
  assert.equal(s.status.why, 'base-moved')
  // Re-base: the ref refreshed, a new merge-base, journaled as your `base` entry; the review after it is full.
  w.mergeBase = { commit: 'ba5e01' }
  await w.rpm.command('e1', 'rebase')
  s = await w.rest()
  assert.equal(w.phase(s), 'passed')
  const base = s.journal.find((e) => e.kind === 'base')
  assert.equal(base.by, 'you')
  assert.deepEqual(base.base, [{ repo: 'app', commit: 'ba5e01', from: 'default-branch', ref: 'origin/main' }])
  assert.ok(!s.journal.some((e) => e.kind === 'command' && e.cmd === 'rebase'), 'journaled as the bases, not as a command')
  const after = s.journal.filter((e) => e.seq > base.seq && e.kind === 'step' && e.what === 'review')
  assert.equal(after[0].full, true)
  assert.ok(w.ops('diff').at(-1).base === 'ba5e01', 'the diff is against the new base')
  assert.equal(w.ops('refreshBase').length, 2)
  assert.match(w.lines.filter((l) => l.id === 'e1' && l.line.kind === 'start').at(-1).line.more, /^re-based — against origin\/main @ ba5e01/)
  assert.deepEqual(w.errors, [])
})

test('base-moved is never called for an unborn repo\'s empty-tree base, nor for a turn entry; Re-base is refused there and while a step runs', async () => {
  const w = world('base-unborn', { checks: [], reviewer: [{}] })
  w.mergeBase = { commit: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', empty: true }
  w.ancestor = () => false
  await reviewEntry(w)
  assert.equal(w.phase(await w.rest()), 'passed')
  assert.deepEqual(w.ops('isAncestor'), [], 'the empty tree is not asked about')

  const v = world('base-turn', { reviewer: [{}] })
  v.ancestor = () => false
  await started(v)
  assert.equal(v.phase(await v.rest()), 'passed')
  assert.deepEqual(v.ops('isAncestor'), [], 'a checkpoint is no ancestor of HEAD by nature')

  const t = world('base-turn-rebase', { check: ['hang'] })
  await started(t)
  await t.until((s) => s.status.phase === 'check', 'the check runs')
  await assert.rejects(t.rpm.command('e1', 'rebase'), /Re-base is for a run that reviews a branch/)

  const u = world('base-step', { check: ['hang'] })
  await reviewEntry(u)
  await u.until((s) => s.status.phase === 'check', 'the check runs')
  await assert.rejects(u.rpm.command('e1', 'rebase'), /A step is running/)
  assert.ok(!u.kinds().includes('base'))
})

test('PR review entry: refused when the clone\'s branch does not contain the PR\'s head (other commits, or behind it)', async () => {
  const w = world('pr-not-continued', { checks: [] })
  w.ancestor = (_repo, commit) => commit !== 'c0ffee'
  await prEntry(w)
  await poll(() => w.rpm.entry('e1').consumed, 'the entry is consumed')
  assert.deepEqual(w.rpm.runs('e1'), [])
  assert.deepEqual(w.ops('refreshBase').map((c) => [c.repo, c.branch]), [['app', 'feature/export']], 'the head is fetched before it is looked for')
  assert.match(entryLines(w)[0].more, /^`feature\/export` in app does not contain the PR's head c0ffee: this clone does not continue the PR/)
  assert.deepEqual(w.ops('createReviewer'), [])

  const v = world('pr-not-fetched', { checks: [] })
  v.ancestor = () => undefined // the commit is not in the clone
  v.refresh = { ok: false, detail: 'network down' }
  await prEntry(v)
  await poll(() => v.rpm.entry('e1').consumed, 'the entry is consumed')
  assert.match(entryLines(v)[0].more, /c0ffee \(origin\/feature\/export not refreshed: network down\): this clone does not continue/)
})

test('re-base during a hold keeps what was reviewed: a clean clone at the PR head still publishes inline (review F8)', async () => {
  const w = world('rebase-publish', { checks: [], reviewer: [{ findings: [['major', 'one']] }] })
  await held(w)
  await w.rpm.command('e1', 'rebase')
  assert.equal(w.state().status.why, 'review-held', 'the hold stands')
  await w.rpm.verdict('e1', 'F1', 'must')
  w.emptyDiff = true
  await w.rpm.publish('e1', 1)
  const post = w.ops('publishReview').at(-1).review
  assert.equal(post.comments.length, 1, 'inline: the reviewed tree is still the PR head')
  assert.doesNotMatch(post.body, /not pushed/)
})

test('PR review entry: a head branch origin no longer has is refused; offline with the head in the clone, it opens', async () => {
  const v = world('pr-head-gone', { checks: [] })
  await prEntry(v, { fire: false })
  v.refresh = (_repo, branch) => (branch === 'feature/export' ? { ok: false, detail: "fatal: couldn't find remote ref feature/export", missing: true } : { ok: true })
  for (const fn of v.listeners.entry) fn('e1')
  await poll(() => v.rpm.entry('e1').consumed, 'the entry is consumed')
  assert.deepEqual(v.rpm.runs('e1'), [])
  assert.match(entryLines(v)[0].more, /^`feature\/export` is not on origin \(app\): the pull request's branch is gone/)

  const u = world('pr-fetch-offline', { checks: [], reviewer: [{}] })
  await prEntry(u, { fire: false })
  u.refresh = { ok: false, detail: 'network down' }
  for (const fn of u.listeners.entry) fn('e1')
  assert.equal(u.phase(await u.rest()), 'passed')
})

test('a copied review draft has its config and entry, on disk and in entryOf, by the time the copy event returns (review F14)', async () => {
  const w = world('copy-sync', { checks: [] })
  w.facts.e1 = { ...w.facts.e1, state: 'draft', startPrompt: GOAL }
  w.readPr = READ
  await w.boot()
  await w.rpm.setConfig('e1', { ...CFG, afterReview: 'hold' })
  await w.rpm.setEntry('e1', { start: 'review', pr: '#7' })
  // Duplicate, then the copy is started at once: no await between the event and its start.
  w.facts.e2 = { ...w.facts.e1, id: 'e2' }
  for (const fn of w.listeners.copied) fn('e1', 'e2')
  w.facts.e2.state = 'started'
  const id = w.rpm.entryOf('e2')
  assert.ok(id, 'the start skips the goal: it is a review entry')
  assert.notEqual(id, w.rpm.entry('e1').id, 'a fresh entry id')
  assert.equal(w.rpm.config('e2').afterReview, 'hold')
  const dir = path.join(w.root, 'w', 't', 'rpm', 'e2')
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'entry.json'), 'utf8'))
  assert.deepEqual([onDisk.id, onDisk.start, onDisk.pr], [id, 'review', '#7'])
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).afterReview, 'hold')
  // A restart right after still has it: recovery finds the started copy's review entry and handles it (here it
  // refuses: this world's scope `t` is not the PR's head branch — the goal still never runs as a task).
  w.rpm.stop()
  await w.boot()
  assert.equal(w.rpm.entry('e2').id, id)
  await poll(() => w.rpm.entry('e2').consumed, 'the copy\'s review entry handled on recovery')
  assert.deepEqual(w.ops('send').filter((c) => c.id === 'e2'), [])
})

test('a copy whose RPM settings could not be written is recorded for the session manager, and what was written goes', async () => {
  const w = world('copy-problem', { checks: [] })
  w.facts.e1 = { ...w.facts.e1, task: 't', state: 'draft', startPrompt: GOAL }
  await w.boot()
  await w.rpm.setConfig('e1', CFG)
  await w.rpm.setEntry('e1', { start: 'review', pr: '#7' })
  w.facts.e2 = { ...w.facts.e1, id: 'e2', task: 'blocked' }
  fs.mkdirSync(path.join(w.root, 'w', 'blocked'), { recursive: true })
  fs.writeFileSync(path.join(w.root, 'w', 'blocked', 'rpm'), 'a file where the rpm directory goes')
  for (const fn of w.listeners.copied) fn('e1', 'e2')
  assert.ok(w.rpm.copyProblem('e2'), 'the failed copy is recorded')
  assert.equal(w.rpm.copyProblem('e1'), undefined)
  w.facts.e3 = { ...w.facts.e1, id: 'e3' }
  for (const fn of w.listeners.copied) fn('e1', 'e3')
  assert.equal(w.rpm.copyProblem('e3'), undefined, 'a copy that landed')
  // Made again once the disk lets it (DPM's retry): no longer a failed copy.
  fs.rmSync(path.join(w.root, 'w', 'blocked', 'rpm'))
  for (const fn of w.listeners.copied) fn('e1', 'e2')
  assert.equal(w.rpm.copyProblem('e2'), undefined, 'a retry that landed clears the mark')
  assert.equal(w.rpm.entry('e2')?.start, w.rpm.entry('e1')?.start, 'with the source\'s entry')
})

// --- PR review comments as findings (requirements-rpm-review-entry, phase 3) ----------------------------

const THREADS = [
  {
    path: 'src/export.ts',
    line: 12,
    comments: [
      { author: 'alice', body: 'This loads every row into memory.\nWith 1M rows it runs out of heap.', url: 'https://github.com/o/app/pull/7#discussion_r1' },
      { author: 'bob', body: 'Agreed.', url: 'https://github.com/o/app/pull/7#discussion_r2' }
    ]
  },
  { comments: [{ author: 'carol', body: 'Add a test for the empty export.', url: 'https://github.com/o/app/pull/7#pullrequestreview-3' }] }
]

test('PR review entry, phase 3: the open review threads are F1…Fk in state must, right after start; the reviewer sees and does not re-raise them; all go to the executor', async () => {
  const w = world('pr-import', { checks: [], reviewer: [{ findings: [['major', 'its own']] }] })
  w.threads = THREADS
  await prEntry(w, { config: { afterReview: 'hold', threshold: 'blocker' } })
  const s = await w.rest()
  assert.equal(s.status.why, 'review-held')
  assert.deepEqual(w.ops('reviewThreads'), [{ op: 'reviewThreads', number: 7, repo: 'app' }], 'read once, at the start')
  const imp = s.journal[1]
  assert.equal(imp.kind, 'import')
  assert.equal(imp.by, 'rpm')
  assert.deepEqual(imp.source.pr, 'https://github.com/o/app/pull/7')
  assert.deepEqual(imp.findings.map((f) => [f.id, f.file, f.line, f.claim, f.origin.author]), [
    ['F1', 'app/src/export.ts', 12, 'This loads every row into memory.', 'alice'],
    ['F2', undefined, undefined, 'Add a test for the empty export.', 'carol']
  ])
  // must, tracked below the threshold (blocker), and the review's own finding numbers on.
  assert.deepEqual(s.findings.map((f) => [f.id, f.state, f.severity, f.tracked]), [
    ['F1', 'must', 'major', true],
    ['F2', 'must', 'major', true],
    ['F3', 'open', 'major', false]
  ])
  assert.deepEqual(s.status.items, ['F1', 'F2', 'F3'], 'the hold lists them with the review\'s own')
  // The reviewer's prompt (masked at its session's seam like any prompt) lists them as the user's must.
  const prompt = w.ops('createReviewer')[0].prompt
  assert.match(prompt, /F1 · major · app\/src\/export\.ts:12 — open — the user requires a fix/)
  assert.match(prompt, /imported from the PR review: the user requires a fix — "from PR #7 review by @alice/)
  assert.match(prompt, /Do not raise them again/)
  // The start line says what came in.
  assert.match(entryLines(w)[0].text, /2 review comments of PR #7 imported as F1–F2: the user requires a fix \(must, major\)\.$/)
  // Severity is editable by hand; Continue sends all three to the executor, the PR's discussion with them.
  await w.rpm.severity('e1', 'F2', 'minor')
  assert.equal(w.state().findings[1].severity, 'minor')
  w.executor.push('hang')
  await w.rpm.command('e1', 'resume')
  await poll(() => w.ops('send').length === 1, 'the executor gets the findings')
  const text = w.ops('send')[0].text
  assert.match(text, /^The task \(from the user\):/)
  assert.match(text, /F1 · major · app\/src\/export\.ts:12/)
  assert.match(text, /From the PR review: "from PR #7 review by @alice: https:\/\/github\.com\/o\/app\/pull\/7#discussion_r1\\nReplies:\\n@bob: Agreed\."/)
  assert.match(text, /F3 · major/)
  assert.deepEqual(w.errors, [])
})

test('PR review entry, phase 3: a failed read or too many threads open the run without them, and say so', async () => {
  /** @type {{ name: string, threads: unknown, why: string | undefined }[]} */
  const cases = [
    { name: 'pr-import-fail', threads: { error: 'gh: could not resolve host github.com' }, why: 'PR comments were not imported: gh: could not resolve host github.com' },
    {
      name: 'pr-import-cap',
      threads: Array.from({ length: 51 }, (_, i) => ({ path: 'a.ts', line: i + 1, comments: [{ author: 'x', body: `c${i}`, url: `u${i}` }] })),
      why: 'PR #7 has 51 open review comments, more than 50: none were imported.'
    },
    { name: 'pr-import-none', threads: [], why: undefined }
  ]
  for (const { name, threads, why } of cases) {
    const w = world(name, { checks: [], reviewer: [{}] })
    w.threads = threads
    await prEntry(w)
    const s = await w.rest()
    assert.equal(w.phase(s), 'passed', name)
    const imp = s.journal[1]
    assert.equal(imp.kind, 'import', name)
    assert.deepEqual(imp.findings, [], name)
    assert.equal(imp.comment, why, name)
    if (why) assert.ok(entryLines(w)[0].text.endsWith(why), `${name}: the start line says it`)
    else assert.equal(entryLines(w)[0].text, `${GOAL}\n\n${PR_BLOCK}`, 'no comments: the start line is the goal')
    assert.deepEqual(s.findings, [], name)
  }
  // No PR: nothing read, nothing imported.
  const v = world('import-no-pr', { checks: [], reviewer: [{}] })
  await reviewEntry(v)
  const s = await v.rest()
  assert.deepEqual(v.ops('reviewThreads'), [])
  assert.ok(!s.journal.some((e) => e.kind === 'import'))
})

test('recovery, phase 3: a start with a PR but no import (a crash in between) imports nothing late, says so once, and goes on', async () => {
  const w = world('pr-import-crash', { checks: [], reviewer: [{}, {}] })
  w.threads = THREADS
  await prEntry(w, { config: { afterReview: 'hold' } })
  await w.rest()
  w.rpm.stop()
  // The crash: only `start` is on disk.
  const file = path.join(w.root, 'w', 'feature/export', 'rpm', 'e1', 'runs', '1.jsonl')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n')[0] + '\n')
  w.lines.length = 0
  await w.boot()
  const s = await w.rest()
  const imp = s.journal[1]
  assert.equal(imp.kind, 'import')
  assert.deepEqual(imp.findings, [])
  assert.equal(imp.comment, 'PR comments were not imported: gurt restarted before they were.')
  assert.equal(s.journal[2].kind, 'step', 'then the first step')
  assert.equal(w.ops('reviewThreads').length, 1, 'never read again')
  assert.equal(w.lines.filter((l) => l.line.more === imp.comment).length, 1)
  await w.boot()
  assert.equal(w.state().journal.filter((e) => e.kind === 'import').length, 1, 'a second boot writes nothing more')
  assert.equal(w.lines.filter((l) => l.line.more === imp.comment).length, 1)
})
