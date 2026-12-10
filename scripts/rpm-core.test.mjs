// rpm/core: the finding machine, the fold and "what next" (t3v2 §2.2, t1v6 §1–4, §7).
//
//   - move(): the transition table of t1v6 §2, by exhaustive sweep
//     (state × actor × act × attempts × back) against a table restated here;
//   - fold(): ignored moves, verdicts at once, counters since your last entry,
//     F-numbering;
//   - next(): runs а–ж of t1v6 §7 written as journals — at every step boundary
//     `next` gives the step of the run.
//
//   node scripts/rpm-core.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(os.tmpdir(), `gurt-rpm-core-${process.pid}.mjs`)
await bundle({ entryPoints: [path.join(ROOT, 'src/rpm/core/index.ts')], outfile })
after(() => fs.rmSync(outfile, { force: true }))
const m = await import(pathToFileURL(outfile).href)

// --- move: the table, by sweep ---------------------------------------------------

const STATES = ['open', 'must', 'defer', 'fixed', 'contested', 'documented', 'disputed', 'cant', 'closed', 'rejected', 'deferred']
const ACTORS = ['you', 'rpm', 'executor', 'reviewer', 'check']
const ACTS = ['fixed', 'contested', 'cant', 'documented', { verify: true }, { verify: false }, { verdict: 'must' }, { verdict: 'reject' }, { verdict: 'defer' }]
const N = 2

/** t1v6 §2, restated: the finding after the move, or 'not-allowed'. */
function expected(f, by, act) {
  const refuse = (to) => (f.attempts + 1 >= N ? { ...f, state: 'disputed', attempts: f.attempts + 1 } : { ...f, state: to, attempts: f.attempts + 1 })
  if (by === 'executor' && typeof act === 'string') {
    const allowed = { open: ['fixed', 'contested', 'cant'], must: ['fixed', 'cant'], defer: ['documented'] }[f.state] ?? []
    return allowed.includes(act) ? { ...f, state: act } : 'not-allowed'
  }
  if (by === 'reviewer' && typeof act === 'object' && 'verify' in act) {
    if (f.state === 'fixed') return act.verify ? { ...f, state: 'closed' } : refuse(f.back)
    if (f.state === 'contested') return { ...f, state: act.verify ? 'rejected' : 'disputed' }
    if (f.state === 'documented') return act.verify ? { ...f, state: 'deferred' } : refuse('defer')
    return 'not-allowed'
  }
  if (by === 'you' && typeof act === 'object' && 'verdict' in act) {
    if (act.verdict === 'must') return { ...f, state: 'must', back: 'must', attempts: 0 }
    if (act.verdict === 'reject') return { ...f, state: 'rejected', attempts: 0 }
    return { ...f, state: 'defer', attempts: 0 }
  }
  return 'not-allowed'
}

test('move: the transition table, state × actor × act × attempts × back', () => {
  let allowed = 0
  let cases = 0
  for (const state of STATES)
    for (const by of ACTORS)
      for (const act of ACTS)
        for (const attempts of [0, N - 1])
          for (const back of ['open', 'must']) {
            const f = { id: 'F1', severity: 'major', claim: 'c', scenario: 's', state, back, attempts, raisedIn: 1 }
            const want = expected(f, by, act)
            assert.deepEqual(m.move(f, by, act, { attempts: N }), want, `${state} × ${by} × ${JSON.stringify(act)} × attempts ${attempts} × back ${back}`)
            cases++
            if (want !== 'not-allowed') allowed++
          }
  assert.equal(cases, 11 * 5 * 9 * 2 * 2)
  // executor 6 + reviewer 3×2 + you 11×3, each × 4 (attempts × back)
  assert.equal(allowed, (6 + 6 + 33) * 4)
})

test('move: the N-th refusal goes to dispute, your verdict zeroes attempts', () => {
  const f = { id: 'F1', severity: 'major', claim: 'c', scenario: 's', state: 'fixed', back: 'must', attempts: 0, raisedIn: 1 }
  const once = m.move(f, 'reviewer', { verify: false }, { attempts: 3 })
  assert.deepEqual([once.state, once.attempts], ['must', 1])
  const twice = m.move({ ...once, state: 'fixed' }, 'reviewer', { verify: false }, { attempts: 3 })
  const third = m.move({ ...twice, state: 'fixed' }, 'reviewer', { verify: false }, { attempts: 3 })
  assert.deepEqual([third.state, third.attempts], ['disputed', 3])
  const v = m.move(third, 'you', { verdict: 'must' }, { attempts: 3 })
  assert.deepEqual([v.state, v.attempts], ['must', 0])
})

// --- a run as a journal ------------------------------------------------------------

const CFG = { ...m.DEFAULT_CONFIG, enabled: true, reviewer: { agent: 'codex', options: {} } }
const APP = [{ repo: 'app', command: 'npm test' }]
const nit = (claim) => ({ severity: 'nit', claim, scenario: 'x' })
const major = (claim) => ({ severity: 'major', claim, scenario: 'x' })
const blocker = (claim) => ({ severity: 'blocker', claim, scenario: 'x' })

/**
 * Drives one run: `step(want, result)` asserts that `next` says `want`, writes
 * the step entry that would follow, asserts `wait step-running`, then writes
 * the result. The tree changes when a result says `change`.
 */
function sim({ checks = APP, config = CFG, start = /** @type {Record<string, unknown>} */ ({ turnId: 'u0' }), base = /** @type {Record<string, unknown>[]} */ ([{ repo: 'app', commit: 'c0' }]) } = {}) {
  const j = []
  let tree = 'T0'
  let trees = 0
  let checksNow = checks
  const push = (by, body, comment) => j.push({ seq: j.length + 1, at: `t${j.length + 1}`, by, ...(comment ? { comment } : {}), ...body })
  push('rpm', { kind: 'start', executor: 'e1', run: 1, ...start, base, config })
  const fold = () => m.fold(j)
  const now = () => m.next(fold(), { tree, checks: checksNow })
  const change = () => (tree = `T${++trees}`)
  const s = {
    j,
    fold,
    get tree() { return tree },
    setChecks(c) { checksNow = c },
    change,
    expect(want, msg) { assert.deepEqual(now(), want, msg ?? `at seq ${j.length}`) },
    step(want, result = {}) {
      s.expect(want)
      const run = fold()
      const n = run.lastStep + 1
      const key = `e1:1:${n}`
      const what = want.do === 'fix-check' ? 'executor' : want.do
      const rule = result.rule ?? { check: '2', 'fix-check': '3в', review: '6', executor: '9' }[want.do]
      push('rpm', {
        kind: 'step', step: n, what, rule, tree, key,
        ...(want.do === 'review' ? { full: want.full, items: want.verify, session: `r${n}` } : {}),
        ...(want.do === 'executor' ? { items: want.items } : {})
      })
      s.expect({ do: 'wait', why: 'step-running' }, `step ${n} running`)
      if (result.during) result.during()
      if (what === 'check') {
        if (result.change) change()
        push('check', { kind: 'check', step: n, tree, ok: result.ok ?? true, runs: checksNow.map((c) => ({ ...c, code: result.ok === false ? 1 : 0, ms: 1, tail: [] })) })
      } else if (what === 'review') {
        const first = fold().findings.length + 1
        assert.equal(m.nextFindingId(fold()), `F${first}`)
        const findings = (result.findings ?? []).map((f, i) => ({ ...f, id: `F${first + i}` }))
        const verify = Object.entries(result.verify ?? {}).map(([fid, accept]) => ({ id: fid, accept, comment: accept ? 'yes' : 'no' }))
        push('reviewer', { kind: 'review', step: n, tree, full: want.full, findings, verify })
      } else {
        if (result.change) change()
        const replies = Object.entries(result.replies ?? {}).map(([fid, act]) => ({ id: fid, act, comment: act }))
        push('executor', { kind: 'turn', step: n, turnId: `t${n}`, origin: 'rpm', tree, outcome: result.outcome ?? (result.change ? 'changes' : 'no_changes'), replies })
      }
    },
    call(why) {
      s.expect({ do: 'call', why })
      push('rpm', { kind: 'call', why })
      s.expect({ do: 'wait', why: 'called' }, `called (${why})`)
    },
    you(body, comment) { push('you', body, comment) },
    userTurn(replies = {}, { change: c = true } = {}) {
      if (c) change()
      push('executor', { kind: 'turn', turnId: `u${j.length}`, origin: 'user', tree, outcome: c ? 'changes' : 'no_changes', replies: Object.entries(replies).map(([id, act]) => ({ id, act, comment: act })) })
    },
    mark() {
      s.expect({ do: 'mark' })
      push('rpm', { kind: 'mark', mark: { executor: 'e1', run: 1, at: 'x', tree, repos: [], reviews: fold().reviews, findings: { closed: 0, rejected: 0, deferred: 0, below: 0 } } })
      assert.equal(fold().ended, 'passed')
    }
  }
  return s
}

const stateOf = (s, id) => s.fold().findings.find((f) => f.id === id)?.state

// --- runs а–ж (t1v6 §7) ----------------------------------------------------------------

test('run а · clean: check ✓ → R1: 2 nits below threshold → the executor gets them once → mark (7)', () => {
  // The executor leaves them: not idle (nothing tracked was asked), the run marks.
  const s = sim()
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [nit('a'), nit('b')] })
  s.step({ do: 'executor', items: ['F1', 'F2'] })
  s.mark()
  assert.deepEqual(s.fold().findings.map((f) => [f.id, f.state]), [['F1', 'open'], ['F2', 'open']])

  // The executor fixes one and contests the other: the change is checked and
  // reviewed; the refused fix goes back to open but is not sent again.
  const t = sim()
  t.step({ do: 'check' })
  t.step({ do: 'review', full: true, verify: [] }, { findings: [nit('a'), nit('b')] })
  t.step({ do: 'executor', items: ['F1', 'F2'] }, { replies: { F1: 'fixed', F2: 'contested' }, change: true })
  t.step({ do: 'check' })
  t.step({ do: 'review', full: true, verify: ['F1', 'F2'] }, { verify: { F1: false, F2: true } })
  t.mark()
  assert.deepEqual(t.fold().findings.map((f) => [f.id, f.state]), [['F1', 'open'], ['F2', 'rejected']])
})

test('run б · a fix accepted on the second try', () => {
  const s = sim()
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a'), major('b')] })
  s.step({ do: 'executor', items: ['F1', 'F2'] }, { replies: { F1: 'fixed', F2: 'fixed' }, change: true })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: ['F1', 'F2'] }, { verify: { F1: true, F2: false } })
  assert.deepEqual(s.fold().findings.find((f) => f.id === 'F2'), { ...s.fold().findings[1], state: 'open', attempts: 1 })
  s.step({ do: 'executor', items: ['F2'] }, { replies: { F2: 'fixed' }, change: true })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: ['F2'] }, { verify: { F2: true } })
  s.mark()
})

test('run в · "can\'t" calls you at once; F2 waits', () => {
  const s = sim()
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a'), major('b')] })
  s.step({ do: 'executor', items: ['F1', 'F2'] }, { replies: { F1: 'cant', F2: 'fixed' }, change: true })
  s.step({ do: 'check' })
  s.call('findings')
  s.you({ kind: 'verdict', id: 'F1', to: 'defer' }, 'в docs/todo.md')
  assert.equal(stateOf(s, 'F1'), 'defer')
  s.step({ do: 'executor', items: ['F1'] }, { replies: { F1: 'documented' }, change: true })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: ['F1', 'F2'] }, { verify: { F1: true, F2: true } })
  assert.deepEqual([stateOf(s, 'F1'), stateOf(s, 'F2')], ['deferred', 'closed'])
  s.mark()
})

test('run в · with a red check between your verdict and F1 reaching the executor: F2 still waits', () => {
  const s = sim()
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a'), major('b')] })
  s.step({ do: 'executor', items: ['F1', 'F2'] }, { replies: { F1: 'cant', F2: 'fixed' }, change: true })
  s.step({ do: 'check' })
  s.call('findings')
  s.you({ kind: 'verdict', id: 'F1', to: 'defer' }, 'в docs/todo.md')
  s.setChecks([{ repo: 'app', command: 'npm run ci' }])
  s.step({ do: 'check' }, { ok: false })
  s.step({ do: 'fix-check' }, { change: true })
  assert.deepEqual(s.fold().fresh, ['F1'])
  s.step({ do: 'check' })
  s.step({ do: 'executor', items: ['F1'] }, { replies: { F1: 'documented' }, change: true })
  assert.deepEqual(s.fold().fresh, [])
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: ['F1', 'F2'] }, { verify: { F1: true, F2: true } })
  s.mark()
})

test('run г · dispute: verify-only review says no → call (4) → reject → mark (7)', () => {
  const s = sim()
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a')] })
  s.step({ do: 'executor', items: ['F1'] }, { replies: { F1: 'contested' } }) // code the same: no check
  s.step({ do: 'review', full: false, verify: ['F1'] }, { verify: { F1: false } })
  assert.equal(stateOf(s, 'F1'), 'disputed')
  s.call('findings')
  s.you({ kind: 'verdict', id: 'F1', to: 'reject' })
  s.mark()
})

test('run д · the check will not go green: 3 red → stop (3б) → new command → check ✓ (2) → R1', () => {
  const s = sim()
  s.step({ do: 'check' }, { ok: false })
  s.step({ do: 'fix-check' }, { change: true })
  s.step({ do: 'check' }, { ok: false })
  s.step({ do: 'fix-check' }, { change: true })
  s.step({ do: 'check' }, { ok: false })
  s.call('check-red')
  s.setChecks([{ repo: 'app', command: 'npm run test:unit' }])
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] })
})

test('run д · or: red check, the executor leaves the code → stop (3а)', () => {
  const s = sim()
  s.step({ do: 'check' }, { ok: false })
  s.step({ do: 'fix-check' })
  s.call('check-unchanged')
  // your comment: counters start again, the executor gets another try
  s.you({ kind: 'note', text: 'look at the snapshot' })
  s.step({ do: 'fix-check' }, { change: true })
  s.step({ do: 'check' })
})

test('run е · calibration: F1 → minor still goes to the executor, left undone it does not hold the mark', () => {
  const s = sim()
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [blocker('a'), major('b')] })
  s.you({ kind: 'severity', id: 'F1', to: 'minor' }, 'это стиль')
  s.step({ do: 'executor', items: ['F1', 'F2'] }, { replies: { F2: 'fixed' }, change: true })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: ['F2'] }, { verify: { F2: true } })
  s.mark()
  assert.equal(stateOf(s, 'F1'), 'open')
})

test('run ж · something new every round → budget (8) → you decide', () => {
  const round = () => {
    const s = sim()
    s.step({ do: 'check' })
    s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a')] })
    s.step({ do: 'executor', items: ['F1'] }, { replies: { F1: 'fixed' }, change: true })
    s.step({ do: 'check' })
    s.step({ do: 'review', full: true, verify: ['F1'] }, { verify: { F1: true }, findings: [major('b')] })
    s.step({ do: 'executor', items: ['F2'] }, { replies: { F2: 'fixed' }, change: true })
    s.step({ do: 'check' })
    s.step({ do: 'review', full: true, verify: ['F2'] }, { verify: { F2: true }, findings: [major('c')] })
    s.call('budget')
    return s
  }
  const minor = round()
  minor.you({ kind: 'severity', id: 'F3', to: 'minor' })
  minor.step({ do: 'executor', items: ['F3'] })
  minor.mark()

  const defer = round()
  defer.you({ kind: 'verdict', id: 'F3', to: 'defer' })
  defer.step({ do: 'executor', items: ['F3'] }, { replies: { F3: 'documented' }, change: true })

  const resume = round()
  resume.you({ kind: 'command', cmd: 'resume' })
  resume.step({ do: 'executor', items: ['F3'] }, { replies: { F3: 'fixed' }, change: true })
})

test('run ж · a settings change is not an answer; only a larger budget lifts the budget call', () => {
  const s = sim()
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a')] })
  s.step({ do: 'executor', items: ['F1'] }, { replies: { F1: 'fixed' }, change: true })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: ['F1'] }, { verify: { F1: true }, findings: [major('b')] })
  s.step({ do: 'executor', items: ['F2'] }, { replies: { F2: 'fixed' }, change: true })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: ['F2'] }, { verify: { F2: true }, findings: [major('c')] })
  s.call('budget')
  // Another reviewer model: still waiting, the counters stay.
  s.you({ kind: 'config', patch: { reviewer: { agent: 'codex', options: { model: 'gpt-x' } } } })
  s.expect({ do: 'wait', why: 'called' })
  assert.equal(s.fold().sinceYou.reviews, 3)
  assert.equal(s.fold().lastYou, 0)
  // The same budget, or a smaller one: still waiting.
  s.you({ kind: 'config', patch: { reviews: 3 } })
  s.expect({ do: 'wait', why: 'called' })
  // A larger budget: the run goes on for the reviews it adds (3 made, 5 allowed).
  s.you({ kind: 'config', patch: { reviews: 5 } })
  s.step({ do: 'executor', items: ['F3'] }, { replies: { F3: 'fixed' }, change: true })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: ['F3'] }, { verify: { F3: true }, findings: [major('d')] })
  s.step({ do: 'executor', items: ['F4'] }, { replies: { F4: 'fixed' }, change: true })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: ['F4'] }, { verify: { F4: true }, findings: [major('e')] })
  s.call('budget')
})

test('fold: a settings change leaves a failed step\'s call standing', () => {
  const s = sim()
  s.step({ do: 'check' })
  const n = s.fold().lastStep + 1
  s.j.push({ seq: s.j.length + 1, at: 'x', by: 'rpm', kind: 'step', step: n, what: 'review', rule: '6', tree: s.tree, key: `e1:1:${n}`, full: true, items: [] })
  s.j.push({ seq: s.j.length + 1, at: 'x', by: 'rpm', kind: 'fail', step: n, reason: 'reviewer-failed', detail: 'x' })
  s.call('reviewer-failed')
  s.you({ kind: 'config', patch: { reviewer: { agent: 'claude', options: {} } } })
  s.expect({ do: 'wait', why: 'called' })
  s.you({ kind: 'command', cmd: 'resume' })
  s.step({ do: 'review', full: true, verify: [] })
})

// --- fold details -------------------------------------------------------------------------

test('fold: a move not allowed is kept, marked ignored, and changes nothing', () => {
  const s = sim()
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a'), major('b')] })
  s.you({ kind: 'verdict', id: 'F1', to: 'reject' })
  const verdictSeq = s.j.length
  s.step({ do: 'executor', items: ['F2'] }, { replies: { F1: 'fixed', F2: 'fixed' }, change: true })
  const run = s.fold()
  assert.deepEqual([stateOf(s, 'F1'), stateOf(s, 'F2')], ['rejected', 'fixed'])
  assert.deepEqual(run.ignored, [s.j.length])
  assert.deepEqual(run.ignoredMoves, [{ seq: s.j.length, id: 'F1' }])
  assert.deepEqual(run.decided, ['F1'])
  assert.ok(verdictSeq < s.j.length)
})

test('fold: your verdict applies at once, even mid-step; next waits for the boundary', () => {
  const s = sim()
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [nit('a'), major('b')] })
  s.step({ do: 'executor', items: ['F1', 'F2'] }, {
    during: () => {
      s.you({ kind: 'verdict', id: 'F1', to: 'must' })
      assert.equal(stateOf(s, 'F1'), 'must')
      s.expect({ do: 'wait', why: 'step-running' })
    },
    replies: { F2: 'fixed' },
    change: true
  })
  // F1 is a nit but has your verdict: tracked. It was not stuck with you, so
  // it does not jump the review: rule 6 first reviews the changed code and
  // verifies F2, then the executor gets F1.
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: ['F2'] }, { verify: { F2: true } })
  s.step({ do: 'executor', items: ['F1'] }, { replies: { F1: 'fixed' }, change: true })
})

test('fold: a turn you start counts as your entry — it lifts `called` and resets the counters', () => {
  const s = sim()
  s.step({ do: 'check' }, { ok: false })
  s.step({ do: 'fix-check' }, { change: true })
  s.step({ do: 'check' }, { ok: false })
  s.step({ do: 'fix-check' }, { change: true })
  s.step({ do: 'check' }, { ok: false })
  s.call('check-red')
  assert.equal(s.fold().sinceYou.redChecks, 3)
  s.userTurn()
  const run = s.fold()
  assert.equal(run.called, undefined)
  assert.deepEqual(run.sinceYou, { reviews: 0, redChecks: 0 })
  assert.equal(run.lastYou, s.j.length)
  s.step({ do: 'check' })
})

test('fold: F-numbers go in order across reviews; notes wait for the next executor step', () => {
  const s = sim({ checks: [] })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a'), nit('b')] })
  s.you({ kind: 'note', text: 'mind the tests' })
  assert.deepEqual(s.fold().pendingNotes, ['mind the tests'])
  s.step({ do: 'executor', items: ['F1', 'F2'] }, { replies: { F1: 'fixed' }, change: true })
  assert.deepEqual(s.fold().pendingNotes, [])
  s.step({ do: 'review', full: true, verify: ['F1'] }, { verify: { F1: true }, findings: [major('c')] })
  assert.deepEqual(s.fold().findings.map((f) => [f.id, f.raisedIn]), [['F1', 1], ['F2', 1], ['F3', 2]])
})

test('threshold: below-threshold findings go to the executor and get verified, but only tracked ones drive the loop', () => {
  // The executor fixes the major and the nit; the reviewer refuses the nit's fix: back to open, the run marks anyway.
  const a = sim()
  a.step({ do: 'check' })
  a.step({ do: 'review', full: true, verify: [] }, { findings: [major('a'), nit('b')] })
  a.step({ do: 'executor', items: ['F1', 'F2'] }, { replies: { F1: 'fixed', F2: 'fixed' }, change: true })
  a.step({ do: 'check' })
  a.step({ do: 'review', full: true, verify: ['F1', 'F2'] }, { verify: { F1: true, F2: false } })
  a.mark()
  assert.deepEqual([stateOf(a, 'F1'), stateOf(a, 'F2')], ['closed', 'open'])

  // "can't" on a nit does not call you; a contested nit alone does not start a review.
  const b = sim()
  b.step({ do: 'check' })
  b.step({ do: 'review', full: true, verify: [] }, { findings: [major('a'), nit('b'), nit('c')] })
  b.step({ do: 'executor', items: ['F1', 'F2', 'F3'] }, { replies: { F1: 'fixed', F2: 'cant', F3: 'contested' }, change: true })
  b.step({ do: 'check' })
  b.step({ do: 'review', full: true, verify: ['F1', 'F3'] }, { verify: { F1: true, F3: false } })
  b.mark()
  assert.deepEqual([stateOf(b, 'F2'), stateOf(b, 'F3')], ['cant', 'disputed'])

  // The last major closes and the review raises a new minor: the executor gets it once, then the run marks.
  const n = sim()
  n.step({ do: 'check' })
  n.step({ do: 'review', full: true, verify: [] }, { findings: [major('a')] })
  n.step({ do: 'executor', items: ['F1'] }, { replies: { F1: 'fixed' }, change: true })
  n.step({ do: 'check' })
  n.step({ do: 'review', full: true, verify: ['F1'] }, { verify: { F1: true }, findings: [nit('b')] })
  n.step({ do: 'executor', items: ['F2'] }, { replies: { F2: 'cant' } })
  n.mark()

  // The budget is spent on the review that raised the nits: they still reach
  // the executor; the review of its change raises another nit beyond the
  // budget — that one is not handed over, the run marks.
  const o = sim({ config: { ...CFG, reviews: 1 } })
  o.step({ do: 'check' })
  o.step({ do: 'review', full: true, verify: [] }, { findings: [nit('a'), nit('b')] })
  o.step({ do: 'executor', items: ['F1', 'F2'] }, { replies: { F1: 'fixed' }, change: true })
  o.step({ do: 'check' })
  o.step({ do: 'review', full: true, verify: ['F1'] }, { verify: { F1: true }, findings: [nit('c')] })
  o.mark()
  assert.deepEqual(o.fold().findings.map((f) => f.state), ['closed', 'open', 'open'])

  // A failed or blocked turn on a step of nits only calls nobody.
  for (const outcome of ['blocked', 'failed']) {
    const p = sim()
    p.step({ do: 'check' })
    p.step({ do: 'review', full: true, verify: [] }, { findings: [nit('a')] })
    p.step({ do: 'executor', items: ['F1'] }, { outcome })
    assert.equal(p.fold().failed, undefined, outcome)
    p.mark()
  }
  // …while the same turn that leaves a tracked finding unanswered still calls you.
  const q = sim()
  q.step({ do: 'check' })
  q.step({ do: 'review', full: true, verify: [] }, { findings: [major('a'), nit('b')] })
  q.step({ do: 'executor', items: ['F1', 'F2'] }, { replies: { F2: 'fixed' }, outcome: 'blocked', change: true })
  q.call('executor-blocked')

  // The major answered, the nit "can't", the turn blocked: the fix goes to check and review.
  const r = sim()
  r.step({ do: 'check' })
  r.step({ do: 'review', full: true, verify: [] }, { findings: [major('a'), nit('b')] })
  r.step({ do: 'executor', items: ['F1', 'F2'] }, { replies: { F1: 'fixed', F2: 'cant' }, outcome: 'blocked', change: true })
  r.step({ do: 'check' })
  r.step({ do: 'review', full: true, verify: ['F1'] }, { verify: { F1: true } })
  r.mark()

  // A fix-check step carries nothing: blocked there still calls you.
  const u = sim()
  u.step({ do: 'check' }, { ok: false })
  u.step({ do: 'fix-check' }, { outcome: 'blocked' })
  u.call('executor-blocked')

  // Only nits answered, the code the same: the executor is asked again for the major alone.
  const c = sim()
  c.step({ do: 'check' })
  c.step({ do: 'review', full: true, verify: [] }, { findings: [major('a'), nit('b')] })
  c.step({ do: 'executor', items: ['F1', 'F2'] }, { replies: { F2: 'contested' } })
  c.step({ do: 'executor', items: ['F1'] })
  c.call('idle-executor')
})

// --- next details ---------------------------------------------------------------------------

test('next: pause, rerun, failures, idle executor', () => {
  const s = sim()
  s.step({ do: 'check' })
  s.you({ kind: 'command', cmd: 'pause' })
  s.expect({ do: 'wait', why: 'paused' })
  // a rerun asked for while paused runs at this boundary; the run stays paused after it
  s.you({ kind: 'command', cmd: 'rerun-check' })
  s.step({ do: 'check' }, { rule: 'rerun' })
  s.expect({ do: 'wait', why: 'paused' })
  s.you({ kind: 'command', cmd: 'resume' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a')] })
  // idle executor: no reply, code the same (5)
  s.step({ do: 'executor', items: ['F1'] })
  s.call('idle-executor')
  s.you({ kind: 'command', cmd: 'rerun-review' })
  s.step({ do: 'review', full: true, verify: [] }, { rule: 'rerun' })
  // a failed RPM turn calls you; your entry re-decides
  s.step({ do: 'executor', items: ['F1'] }, { outcome: 'failed' })
  s.call('executor-failed')
  s.you({ kind: 'command', cmd: 'resume' })
  s.step({ do: 'executor', items: ['F1'] }, { replies: { F1: 'fixed' }, change: true })
  s.expect({ do: 'check' })
})

test('next: an ordinary partial fix that changed the tree → check, then a full review (6) before the executor again', () => {
  const s = sim()
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a'), major('b')] })
  s.step({ do: 'executor', items: ['F1', 'F2'] }, { replies: { F1: 'fixed' }, change: true })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: ['F1'] }, { verify: { F1: true } })
  s.step({ do: 'executor', items: ['F2'] }, { replies: { F2: 'fixed' }, change: true })
})

test('next: a rerun review asked for while paused runs at this boundary', () => {
  const s = sim({ checks: [] })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a')] })
  s.you({ kind: 'command', cmd: 'pause' })
  s.you({ kind: 'command', cmd: 'rerun-review' })
  s.step({ do: 'review', full: true, verify: [] }, { rule: 'rerun' })
  s.expect({ do: 'wait', why: 'paused' })
})

test('next: no check configured → no check steps', () => {
  const s = sim({ checks: [] })
  s.step({ do: 'review', full: true, verify: [] })
  s.mark()
})

test('next: a changed check command runs the check on the same tree (2)', () => {
  const s = sim()
  s.step({ do: 'check' })
  s.setChecks([{ repo: 'app', command: 'npm run ci' }])
  s.expect({ do: 'check' })
})

test('a step key names its run, read from the end', () => {
  assert.equal(m.stepKey('e1', 3, 7), 'e1:3:7')
  assert.equal(m.runOfStepKey(m.stepKey('e1', 3, 7)), 3)
  assert.equal(m.runOfStepKey('odd:id:12:4'), 12, 'an executor id with a colon')
  assert.equal(m.runOfStepKey('rv-1'), undefined, 'not a step key')
})

// --- the review entry (requirements-rpm-review-entry, phase 1) -------------------------------------

const MANUAL = { origin: 'manual', goal: 'Export to CSV; must handle 1M rows.', entry: 'n1' }
const DEFAULT_BASE = [{ repo: 'app', commit: 'mb0', from: 'default-branch', ref: 'origin/main' }]

test('fold: a manual start carries the goal, no turn, and is not briefed until an RPM executor step', () => {
  const s = sim({ start: MANUAL, base: DEFAULT_BASE })
  let run = s.fold()
  assert.equal(run.goal, MANUAL.goal)
  assert.equal(run.manual, true)
  assert.deepEqual(run.base, DEFAULT_BASE)
  assert.equal(run.briefed, undefined)
  assert.equal(run.lastTurn, undefined)
  // next: no check yet → check (2); green → a full review (6): no review yet, so the code "changed".
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a')] })
  // Your own turn does not brief the executor: it never got the goal.
  s.userTurn({}, { change: false })
  assert.equal(s.fold().briefed, undefined)
  s.step({ do: 'executor', items: ['F1'] }, { replies: { F1: 'fixed' }, change: true })
  run = s.fold()
  assert.equal(run.briefed, true, 'the first RPM executor step took the goal along')
})

test('fold: a manual start with no check goes straight to a full review; a red check goes to the executor (3в), which briefs too', () => {
  const s = sim({ start: MANUAL, base: DEFAULT_BASE, checks: [] })
  s.expect({ do: 'review', full: true, verify: [] })

  const r = sim({ start: MANUAL, base: DEFAULT_BASE })
  r.step({ do: 'check' }, { ok: false })
  r.step({ do: 'fix-check' }, { change: true })
  assert.equal(r.fold().briefed, true)
})

test('fold: a journal written before the review entry (turnId, no origin, bare bases) folds as before', () => {
  const s = sim()
  const run = s.fold()
  assert.equal(run.goal, undefined)
  assert.equal(run.manual, undefined)
  assert.equal(run.briefed, undefined)
  assert.deepEqual(run.base, [{ repo: 'app', commit: 'c0' }])
  assert.ok(!('goal' in run) && !('manual' in run), 'no new keys on an old journal')
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] })
  s.mark()
})

// --- phase 4: hold after review (requirements-rpm-review-entry §5.3) ------------------------------

const HOLD = { ...CFG, afterReview: 'hold' }

test('hold: every review holds once, findings or clean; Continue sends them on, and a clean one marks', () => {
  const s = sim({ config: HOLD })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a')] })
  s.call('review-held')
  assert.equal(s.fold().heldAt, 1)
  s.you({ kind: 'command', cmd: 'resume' })
  s.step({ do: 'executor', items: ['F1'] }, { replies: { F1: 'fixed' }, change: true })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: ['F1'] }, { verify: { F1: true } })
  // A clean review holds too, once.
  s.call('review-held')
  assert.equal(s.fold().heldAt, 2)
  s.you({ kind: 'command', cmd: 'resume' })
  s.mark()
})

test('hold: not lifted by a verdict, a severity, a note or a user turn; lifted by resume, stop and the switch to continue', () => {
  const held = () => {
    const s = sim({ config: HOLD })
    s.step({ do: 'check' })
    s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a'), major('b')] })
    s.call('review-held')
    return s
  }
  const s = held()
  s.you({ kind: 'verdict', id: 'F1', to: 'must' })
  s.you({ kind: 'severity', id: 'F2', to: 'minor' })
  s.you({ kind: 'note', text: 'look at the tests too' })
  s.userTurn({}, { change: false })
  s.you({ kind: 'config', patch: { reviews: 5 } })
  assert.equal(s.fold().called, 'review-held')
  assert.equal(s.fold().lastYou, s.j.length - 1, 'your entries still count as yours (the counters reset)')
  s.expect({ do: 'wait', why: 'called' })
  s.you({ kind: 'command', cmd: 'resume' })
  s.step({ do: 'executor', items: ['F1', 'F2'] }, { replies: { F1: 'fixed', F2: 'fixed' }, change: true })

  const t = held()
  t.you({ kind: 'command', cmd: 'stop' })
  assert.equal(t.fold().called, undefined)

  const u = held()
  u.you({ kind: 'config', patch: { afterReview: 'continue' } })
  assert.equal(u.fold().called, undefined)
  u.step({ do: 'executor', items: ['F1', 'F2'] }, { replies: { F1: 'fixed', F2: 'fixed' }, change: true })
})

test('hold: a review that leaves something with you calls for that first, then holds', () => {
  const s = sim({ config: HOLD })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a')] })
  s.call('review-held')
  s.you({ kind: 'command', cmd: 'resume' })
  s.step({ do: 'executor', items: ['F1'] }, { replies: { F1: 'contested' }, change: false })
  s.step({ do: 'review', full: false, verify: ['F1'] }, { verify: { F1: false } })
  s.call('findings')
  s.you({ kind: 'verdict', id: 'F1', to: 'reject' })
  s.call('review-held')
})

test('hold: switched on mid-run, it holds the reviews to come, not the one the run went on from', () => {
  const s = sim()
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a')] })
  s.you({ kind: 'config', patch: { afterReview: 'hold' } })
  assert.equal(s.fold().heldAt, 1)
  s.step({ do: 'executor', items: ['F1'] }, { replies: { F1: 'fixed' }, change: true })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: ['F1'] }, { verify: { F1: true } })
  s.call('review-held')
})

test('hold on a review entry with a red check: the first review comes first, then Continue fixes the check (3в)', () => {
  const s = sim({ start: MANUAL, base: DEFAULT_BASE, config: HOLD })
  s.step({ do: 'check' }, { ok: false })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a')] })
  s.call('review-held')
  s.you({ kind: 'command', cmd: 'resume' })
  s.step({ do: 'fix-check' }, { change: true })
  // A turn entry with hold keeps rule 3 as it is.
  const t = sim({ config: HOLD })
  t.step({ do: 'check' }, { ok: false })
  t.step({ do: 'fix-check' }, { change: true })
})

test('hold: the status lists what waits for the executor, and names the review', () => {
  const s = sim({ config: HOLD })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a'), nit('b')] })
  s.call('review-held')
  const st = m.view(s.fold(), s.j).status
  assert.equal(st.phase, 'called')
  assert.equal(st.why, 'review-held')
  assert.deepEqual(st.items, ['F1', 'F2'], 'below the threshold too: Continue sends all of it')
  assert.equal(st.review, 1)
  assert.equal(m.heldText(s.fold()), 'R1: 2 findings')
  const line = m.chatLines.call(s.fold(), s.j.at(-1))
  assert.equal(line.more, 'held · 2 findings')
  assert.equal(line.from, 'reviewer')
  assert.equal(line.review, 1)
})

test('publish / published: neither lifts a call nor changes a finding; a publish without a result is pending', () => {
  const s = sim({ config: HOLD })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a')] })
  s.call('review-held')
  s.you({ kind: 'publish', key: 'k1', pr: 'https://github.com/o/app/pull/7', findings: ['F1'] })
  let run = s.fold()
  assert.equal(run.called, 'review-held')
  assert.deepEqual(run.publishing, ['k1'])
  assert.deepEqual(m.view(run, s.j).publish, { pending: true, findings: 1 })
  s.j.push({ seq: s.j.length + 1, at: 'x', by: 'rpm', kind: 'published', key: 'k1', url: 'https://github.com/o/app/pull/7#r1', inline: 1, inBody: 0 })
  run = s.fold()
  assert.equal(run.publishing, undefined)
  assert.equal(stateOf(s, 'F1'), 'open')
  assert.deepEqual(m.view(run, s.j).publish, { pending: false, findings: 1, url: 'https://github.com/o/app/pull/7#r1', inline: 1, inBody: 0 })
})

// --- phase 4: markdown and the published review --------------------------------------------------

function heldRun() {
  const s = sim({ config: HOLD })
  s.step({ do: 'check' })
  s.step({ do: 'review', full: true, verify: [] }, {
    findings: [
      { severity: 'major', file: 'app/src/store.ts', line: 17, claim: 'Two saves race', scenario: 'save twice within 50 ms' },
      { severity: 'major', claim: 'No test for the fix', scenario: 'revert keeps the suite green' },
      { severity: 'minor', file: 'lib/x.ts', line: 3, claim: 'Other repo', scenario: 'call x()' },
      nit('a nit')
    ]
  })
  s.call('review-held')
  s.you({ kind: 'verdict', id: 'F1', to: 'must' }, 'This one blocks the release.')
  s.you({ kind: 'verdict', id: 'F3', to: 'must' })
  s.you({ kind: 'verdict', id: 'F4', to: 'reject' })
  return s
}

test('findingsMarkdown: the open findings with where, state, scenario and the latest comments; all on request', () => {
  const s = heldRun()
  const state = m.view(s.fold(), s.j)
  assert.equal(m.findingsMarkdown(state), [
    '# Review findings · run 1 · R1',
    '',
    '## F1 · major — Two saves race',
    '',
    '`app/src/store.ts:17` · state: must',
    '',
    'Scenario: save twice within 50 ms',
    '',
    'User: This one blocks the release.',
    '',
    '## F2 · major — No test for the fix',
    '',
    'state: open',
    '',
    'Scenario: revert keeps the suite green',
    '',
    '## F3 · minor — Other repo',
    '',
    '`lib/x.ts:3` · state: must',
    '',
    'Scenario: call x()',
    ''
  ].join('\n'))
  assert.match(m.findingsMarkdown(state, { findings: 'all' }), /## F4 · nit — a nit\n\nstate: rejected\n/)
  const clean = { ...state, findings: [] }
  assert.match(m.findingsMarkdown(clean), /No findings are open\.\n$/)
})

test('publishText: must by default; inline only for the PR repo\'s lines on the PR head; local and body put all in the body', () => {
  const s = heldRun()
  const run = s.fold()
  assert.deepEqual(m.publishable(run), ['F1', 'F3'])
  assert.deepEqual(m.publishable(run, 'open'), ['F1', 'F2', 'F3'])
  const pr = { repo: 'app' }
  const inline = m.publishText(run, ['F1', 'F2', 'F3'], pr, 'inline')
  assert.deepEqual(inline.comments.map((c) => [c.path, c.line, c.side]), [['src/store.ts', 17, 'RIGHT']])
  assert.match(inline.comments[0].body, /^\*\*F1 · major — Two saves race\*\*\n\nScenario: save twice within 50 ms\n\nUser: This one blocks the release\.$/)
  assert.match(inline.body, /^\*\*Review by gurt\*\* · R1 — 3 findings 1 inline, on the lines they are about\./)
  assert.match(inline.body, /### F2 · major — No test for the fix/)
  assert.match(inline.body, /### F3 · minor — Other repo\n\n`lib\/x\.ts:3`\n/)
  assert.doesNotMatch(inline.body, /### F1/)
  const local = m.publishText(run, ['F1'], pr, 'local')
  assert.deepEqual(local.comments, [])
  assert.match(local.body, /`app\/src\/store\.ts:17` \(local, not pushed\)/)
  assert.match(local.body, /local and not pushed/)
  const body = m.publishText(run, ['F1'], pr, 'body')
  assert.deepEqual(body.comments, [])
  assert.doesNotMatch(body.body, /not pushed/)
  assert.match(m.publishText(run, [], pr, 'inline').body, /no findings are open/)
})

// --- phase 2: re-base (requirements-rpm-review-entry §11) ------------------------------------------

/** An entry the sim has no verb for (the engine's `base-moved` call, your `base`). */
const add = (s, by, body) => s.j.push({ seq: s.j.length + 1, at: `t${s.j.length + 1}`, by, ...body })
const NEW_BASE = [{ repo: 'app', commit: 'mb1', from: 'default-branch', ref: 'origin/main' }]

test('fold: a re-base replaces the bases and lifts a base-moved call; the next review is full on the same tree, its number kept', () => {
  const s = sim({ start: MANUAL, base: DEFAULT_BASE, checks: [] })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a')] })
  s.step({ do: 'executor', items: ['F1'] }, { replies: { F1: 'fixed' }, change: true })
  add(s, 'rpm', { kind: 'call', why: 'base-moved' })
  assert.equal(s.fold().called, 'base-moved')
  s.expect({ do: 'wait', why: 'called' })
  add(s, 'you', { kind: 'base', base: NEW_BASE })
  const run = s.fold()
  assert.deepEqual(run.base, NEW_BASE)
  assert.equal(run.called, undefined, 'your entry answers the call')
  assert.deepEqual(run.lastReview, { tree: 'T0', n: 1, stale: true }, 'the tree it saw is kept (publishing reads it)')
  s.step({ do: 'review', full: true, verify: ['F1'] }, { verify: { F1: true } })
  assert.equal(s.fold().lastReview.n, 2)
  s.mark()
})

test('fold: a re-base during a hold does not lift it; after Continue the review is full and holds again', () => {
  const s = sim({ start: MANUAL, base: DEFAULT_BASE, checks: [], config: HOLD })
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('a')] })
  s.call('review-held')
  add(s, 'you', { kind: 'base', base: NEW_BASE })
  assert.equal(s.fold().called, 'review-held')
  s.expect({ do: 'wait', why: 'called' })
  s.you({ kind: 'command', cmd: 'resume' })
  s.step({ do: 'review', full: true, verify: [] })
  s.call('review-held')
  assert.equal(s.fold().heldAt, 2)
})

// --- phase 3: PR review comments as findings (requirements-rpm-review-entry §4.4, §8.3) -------------------

const PR_REF = { repo: 'app', host: 'github.com', owner: 'o', name: 'app', number: 7, url: 'https://github.com/o/app/pull/7', title: 'Export', base: 'main', head: 'feature/export' }
const THREADS = [
  {
    path: 'src/export.ts',
    line: 12,
    comments: [
      { author: 'alice', body: 'This loads every row into memory.\nWith 1M rows the process runs out of heap.', url: 'https://github.com/o/app/pull/7#discussion_r1' },
      { author: 'bob', body: 'Agreed, stream it.', url: 'https://github.com/o/app/pull/7#discussion_r2' }
    ]
  },
  { comments: [{ author: 'carol', body: 'Please add a test for the empty export.', url: 'https://github.com/o/app/pull/7#pullrequestreview-3' }] }
]

test('importedFindings: one finding per thread — file in the PR repo, the first line as claim, the text as scenario, major; none past the cap', () => {
  const fs_ = m.importedFindings(THREADS, PR_REF)
  assert.deepEqual(fs_, [
    {
      id: 'F1', severity: 'major', file: 'app/src/export.ts', line: 12,
      claim: 'This loads every row into memory.',
      scenario: 'This loads every row into memory.\nWith 1M rows the process runs out of heap.',
      origin: { url: 'https://github.com/o/app/pull/7#discussion_r1', author: 'alice', replies: ['@bob: Agreed, stream it.'] }
    },
    {
      id: 'F2', severity: 'major',
      claim: 'Please add a test for the empty export.', scenario: 'Please add a test for the empty export.',
      origin: { url: 'https://github.com/o/app/pull/7#pullrequestreview-3', author: 'carol' }
    }
  ])
  assert.equal(m.importComment(7, fs_[0]), 'from PR #7 review by @alice: https://github.com/o/app/pull/7#discussion_r1\nReplies:\n@bob: Agreed, stream it.')
  // The cap (§8.3): 50 are taken, 51 are none at all.
  const many = (n) => Array.from({ length: n }, (_, i) => ({ path: 'a.ts', line: i + 1, comments: [{ author: 'x', body: `c${i}`, url: `u${i}` }] }))
  assert.equal(m.importedFindings(many(m.IMPORT_MAX), PR_REF).length, 50)
  assert.equal(m.importedFindings(many(m.IMPORT_MAX + 1), PR_REF), undefined)
  // Long texts stay within submit_review's limits; an empty comment still makes a finding with words.
  const long = m.importedFindings([{ comments: [{ author: 'x', body: 'y'.repeat(5000), url: 'u' }] }], PR_REF)[0]
  assert.equal(long.claim.length, 4000)
  assert.equal(long.scenario.length, 4000)
  assert.equal(m.importedFindings([{ comments: [{ author: 'x', body: '  ', url: 'u' }] }], PR_REF)[0].claim, '(a review comment with no text)')
})

/** A manual run with a PR whose `import` follows its `start`. */
function importSim(opts = {}) {
  const s = sim({ start: { ...MANUAL, pr: PR_REF }, base: DEFAULT_BASE, checks: [], ...opts })
  add(s, 'rpm', { kind: 'import', source: { pr: PR_REF.url, fetchedAt: 't' }, findings: m.importedFindings(THREADS, PR_REF) })
  return s
}

test('fold: imported findings are must, decided, tracked below the threshold, R0; the import is not your entry', () => {
  // Threshold blocker: a major finding is below it, but an imported one is tracked like your `must` verdict.
  const s = importSim({ config: { ...CFG, threshold: 'blocker' } })
  const run = s.fold()
  assert.deepEqual(run.findings.map((f) => [f.id, f.state, f.back, f.attempts, f.raisedIn, f.severity]), [
    ['F1', 'must', 'must', 0, 0, 'major'],
    ['F2', 'must', 'must', 0, 0, 'major']
  ])
  assert.deepEqual(run.decided, ['F1', 'F2'])
  assert.ok(run.findings.every((f) => m.tracked(run, f)))
  assert.equal(run.lastYou, 0, 'written by rpm: no answer of yours')
  assert.deepEqual(run.history.F1, [{ seq: 2, at: 't2', by: 'rpm', to: 'must', comment: m.importComment(7, m.importedFindings(THREADS, PR_REF)[0]) }])
  // Editable by hand as usual.
  s.you({ kind: 'severity', id: 'F2', to: 'minor' })
  assert.equal(s.fold().findings[1].severity, 'minor')
  assert.ok(m.tracked(s.fold(), s.fold().findings[1]), 'still tracked: decided')
})

test('next: imported findings wait for the first full review, which numbers on (F3) and does not re-raise them; then all go to the executor', () => {
  const s = importSim()
  // §5.1: the review is still owed — rule 6 before rule 9.
  const run = s.fold()
  const prompt = m.reviewerPrompt(run, { task: [MANUAL.goal], diffs: [], check: 'not-configured', verify: [], full: true })
  assert.match(prompt, /## Findings so far\n\nEarlier reviews of this task raised these\. Do not raise them again; the user's decisions stand\./)
  assert.match(prompt, /F1 · major · app\/src\/export\.ts:12 — open — the user requires a fix\n {2}> This loads every row into memory\.\n/)
  assert.match(prompt, / {2}- imported from the PR review: the user requires a fix — "from PR #7 review by @alice: https:\/\/github\.com\/o\/app\/pull\/7#discussion_r1\\nReplies:\\n@bob: Agreed, stream it\."/)
  assert.match(prompt, /F2 · major — open — the user requires a fix/)
  s.step({ do: 'review', full: true, verify: [] }, { findings: [major('new one')] })
  assert.deepEqual(s.fold().findings.map((f) => f.id), ['F1', 'F2', 'F3'])
  s.step({ do: 'executor', items: ['F1', 'F2', 'F3'] }, { replies: { F1: 'fixed', F2: 'cant', F3: 'fixed' }, change: true })
  // `must` allows fixed and cant only, as after your verdict.
  assert.deepEqual(s.fold().findings.map((f) => f.state), ['fixed', 'cant', 'fixed'])
  const msg = m.executorMessage(importSim().fold(), ['F1', 'F2'], [])
  assert.match(msg, /F1 · major · app\/src\/export\.ts:12\n {2}> This loads every row into memory\.\n {2}Scenario: This loads every row into memory\.\nWith 1M rows/)
  assert.match(msg, / {2}The user requires a fix\. Allowed replies: fixed, cant\.\n {2}From the PR review: "from PR #7 review by @alice/)
})

test('fold: an import with no findings (a failed read, the cap, a restart) changes nothing but the journal', () => {
  const s = sim({ start: { ...MANUAL, pr: PR_REF }, base: DEFAULT_BASE, checks: [] })
  add(s, 'rpm', { kind: 'import', source: { pr: PR_REF.url, fetchedAt: 't' }, findings: [], comment: 'PR comments were not imported: gh: offline' })
  const run = s.fold()
  assert.deepEqual(run.findings, [])
  assert.deepEqual(run.decided, [])
  s.step({ do: 'review', full: true, verify: [] })
  s.mark()
})

test('importedFindings: a deleted line gets no head line, its words say where it was; replies are bounded per finding and per import', () => {
  const [del] = m.importedFindings([{ path: 'src/a.ts', baseLine: 42, comments: [{ author: 'gina', body: 'Why drop this check?', url: 'u' }] }], PR_REF)
  assert.equal(del.file, 'app/src/a.ts')
  assert.equal(del.line, undefined, 'line 42 of the base is no line of the head')
  assert.equal(del.claim, 'Why drop this check?')
  assert.equal(del.scenario, '(On line 42 of the base, a line this PR deletes.)\nWhy drop this check?')
  // 20 threads × 40 replies of ~2000 characters: each finding keeps what fits its budget, the import stops at its own.
  const reply = (i) => ({ author: 'r', body: 'x'.repeat(1990) + i, url: `r${i}` })
  const threads = Array.from({ length: 20 }, (_, t) => ({ path: 'a.ts', line: t + 1, comments: [{ author: 'o', body: `thread ${t}`, url: `https://x/${t}` }, ...Array.from({ length: 40 }, (_, i) => reply(i))] }))
  const got = m.importedFindings(threads, PR_REF)
  const size = (f) => (f.origin.replies ?? []).reduce((n, r) => n + r.length, 0)
  assert.ok(got.every((f) => size(f) <= m.REPLIES_PER_FINDING + 100))
  assert.ok(got.reduce((n, f) => n + size(f), 0) <= m.REPLIES_TOTAL + 20 * 100)
  assert.equal(got[0].origin.replies.at(-1), '(38 more replies on GitHub: https://x/0)')
  assert.equal(got[19].origin.replies.join('\n'), '(40 more replies on GitHub: https://x/19)', 'the import budget spent: only the count')
})

