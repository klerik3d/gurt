// dpm/core: the effective config, the fold, coverage and "what next"
// (docs/requirements-delivery.md §3, §4.2, §5, §6, §7, §10).
//
//   - effectiveConfig(): the strictest config wins (§3);
//   - coverage(): chains of turn and mark sources, an `onto` start,
//     needs-review vs uncovered, no-commit-text, blocked-by-session, the
//     latest chain preferred (§4.2);
//   - next(): deliveries written as journals — at every step boundary `next`
//     gives the step the engine takes, and its result is journaled after it.
//
//   node --test scripts/dpm-core.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(os.tmpdir(), `gurt-dpm-core-${process.pid}.mjs`)
await bundle({ entryPoints: [path.join(ROOT, 'src/dpm/core/index.ts')], outfile })
after(() => fs.rmSync(outfile, { force: true }))
const m = await import(pathToFileURL(outfile).href)

const T0 = Date.parse('2026-11-26T10:00:00Z')
const MIN = 60_000

/** A delivering session that needs a review, not an approval, and merges. */
const CFG = { deliver: true, requires: { review: true, approve: false }, draft: false, autoMerge: true, fixAttempts: 3 }
const cfg = (patch = {}) => ({ ...CFG, ...patch, requires: { ...CFG.requires, ...patch.requires }, exists: true })

// --- the effective config (§3) ------------------------------------------------------

test('effectiveConfig: deliver AND, requires OR, draft OR, autoMerge AND, fixAttempts min', () => {
  const a = { deliver: true, requires: { review: false, approve: true }, draft: false, autoMerge: true, fixAttempts: 5 }
  const b = { deliver: false, requires: { review: true, approve: false }, draft: true, autoMerge: false, fixAttempts: 2 }
  assert.deepEqual(m.effectiveConfig([a, b]), { deliver: false, requires: { review: true, approve: true }, draft: true, autoMerge: false, fixAttempts: 2 })
  assert.deepEqual(m.effectiveConfig([a]), a)
  assert.deepEqual(m.effectiveConfig([]), m.DEFAULT_DPM_CONFIG)
  // the `exists` of Facts.configs does not leak into the result, and inputs are not mutated
  const withExists = { ...a, exists: true }
  assert.deepEqual(m.effectiveConfig([withExists, a]), a)
  assert.equal(withExists.requires.review, false)
  const d = m.effectiveConfig([])
  d.requires.review = false
  assert.equal(m.DEFAULT_DPM_CONFIG.requires.review, true)
})

// --- a delivery as a journal ----------------------------------------------------------

/**
 * Drives one delivery. `run(want, result)` asserts that `next` says `want`,
 * journals the step entry the engine would write, asserts `wait step-running`,
 * then journals the step's result. `source()` records a source and moves the
 * working tree to its tree; `poll()` journals the forge's facts.
 */
/** @param {{ method?: 'pr' | 'local', configs?: Record<string, ReturnType<typeof cfg>> }} [o] */
function sim({ method = 'pr', configs = { e1: cfg() } } = {}) {
  const j = []
  let clock = T0
  const facts = { quiet: true, head: 'c0', tree: 'T0', configs, rpmEnabled: {}, queueHead: true, now: T0 }
  const add = (by, body) => {
    clock += MIN
    facts.now = clock
    j.push({ seq: j.length + 1, at: new Date(clock).toISOString(), by, ...body })
  }
  add('dpm', { kind: 'start', ws: 'w', task: 't', repo: 'app', n: 1, method, delivered: { commit: 'c0', tree: 'T0' } })
  const fold = () => m.fold(j)
  const now = () => m.next(fold(), facts)
  let sources = 0
  const s = {
    j,
    facts,
    fold,
    now,
    coverage: () => m.coverage(fold(), facts),
    wait(ms) {
      clock += ms
      facts.now = clock
    },
    expect(want, msg) {
      assert.deepEqual(now(), want, msg ?? `at seq ${j.length}`)
    },
    /**
     * A source from `session`; the working tree is now its tree (unless `move: false`).
     * @param {{ id?: string, session?: string, kind?: 'mark' | 'turn', base?: string, tree?: string, subject?: string, move?: boolean }} [o]
     */
    source({ id, session = 'e1', kind = 'mark', base, tree, subject = 'change', move = true } = {}) {
      const n = ++sources
      const baseTree = base ?? facts.tree
      const source = {
        id: id ?? (kind === 'mark' ? `mark:${session}:${n}` : `turn:u${n}`),
        session, kind, base: `b${n}`, baseTree, head: `h${n}`, tree: tree ?? `T${n}`,
        ...(subject !== undefined && { commit: { subject } }),
        at: new Date(clock).toISOString()
      }
      add('dpm', { kind: 'source', source })
      if (move) {
        facts.tree = source.tree
        facts.head = source.head
      }
      return source.id
    },
    /** The forge's facts of now: open, the pushed head, clean and green unless `p` says otherwise. */
    prFacts(p = {}) {
      return { state: 'open', head: fold().pushed?.sha ?? '', mergeable: 'clean', checks: 'green', failed: [], review: 'none', ...p }
    },
    poll(p = {}) {
      add('forge', { kind: 'poll', facts: s.prFacts(p) })
    },
    /** As the engine polls: journaled only when `pollChanged` says so. Returns whether it was. */
    observe(p = {}) {
      const facts = s.prFacts(p)
      if (!m.pollChanged(fold(), facts)) return false
      add('forge', { kind: 'poll', facts })
      return true
    },
    you(body, comment) {
      add('you', { ...body, ...(comment && { comment }) })
    },
    /** A call the engine makes on its own (after a git or forge failure). */
    engineCall(why) {
      add('dpm', { kind: 'call', why })
      s.expect({ do: 'wait', why: 'called' })
    },
    /** `next` calls you: the engine journals the call. */
    call(why) {
      s.expect({ do: 'call', why })
      add('dpm', { kind: 'call', why })
      s.expect({ do: 'wait', why: 'called' })
    },
    answer(outcome) {
      const fix = fold().openFix
      assert.ok(fix, 'a fix is open')
      add('dpm', { kind: 'answer', key: fix.key, outcome })
    },
    run(want, result = {}) {
      s.expect(want)
      const st = fold()
      const n = st.lastStep + 1
      const key = `app:1:${n}`
      const what = want.do
      add('dpm', {
        kind: 'step', step: n, what, key,
        ...(want.do === 'commit' && { chain: want.chain }),
        ...(want.do === 'fix' && { why: want.why })
      })
      s.expect({ do: 'wait', why: 'step-running' }, `step ${n} (${what}) running`)
      if (result.fail) return add('dpm', { kind: 'fail', step: n, reason: result.fail, detail: result.fail })
      switch (want.do) {
        case 'commit': {
          const chain = want.chain.map((id) => st.sources.find((x) => x.id === id))
          const commits = want.onto
            ? [{ sha: `k${n}`, tree: chain[chain.length - 1].tree, source: chain[chain.length - 1].id }]
            : chain.map((x, i) => ({ sha: `k${n}.${i + 1}`, tree: x.tree, source: x.id }))
          add('dpm', { kind: 'committed', step: n, commits, config: want.config })
          facts.head = commits[commits.length - 1].sha
          break
        }
        case 'push':
          add('dpm', { kind: 'pushed', step: n, sha: st.tip.commit })
          break
        case 'open-pr':
          add('dpm', { kind: 'pr', step: n, number: 12, url: 'https://github.com/o/app/pull/12' })
          break
        case 'rerun':
          add('dpm', { kind: 'rerun', step: n, head: st.facts.head, runs: [7] })
          break
        case 'fix':
          add('dpm', { kind: 'fix', step: n, why: want.why, to: 'e1', key, attempt: st.attempts + 1, ...(result.onto && { onto: result.onto }) })
          break
        case 'update':
          add('dpm', { kind: 'updated', step: n, sha: result.sha ?? `u${n}`, tree: result.tree ?? `U${n}` })
          facts.head = result.sha ?? `u${n}`
          facts.tree = result.tree ?? `U${n}`
          break
        case 'merge':
          add('dpm', { kind: 'merged', step: n, sha: 'M1' })
          break
        case 'reset':
          add('dpm', { kind: 'reset', step: n, commit: result.commit ?? 'M1' })
          break
      }
      return undefined
    },
    end(why) {
      s.expect({ do: 'end', why })
      add('dpm', { kind: 'end', why })
      s.expect({ do: 'wait', why: 'ended' })
    }
  }
  return s
}

/** Commit what `next` proposes, push it and open the PR. */
function shipFirst(s, chain, config = CFG) {
  s.run({ do: 'commit', chain, config })
  s.run({ do: 'push' })
  s.run({ do: 'open-pr' })
  s.expect({ do: 'wait', why: 'checks' }, 'no poll of the pushed head yet')
}

// --- coverage (§4.2) ------------------------------------------------------------------

test('coverage: busy while not quiet, nothing while the tree is tip\'s', () => {
  const s = sim()
  assert.deepEqual(s.coverage(), { ok: false, why: 'nothing' })
  s.source({ tree: 'T1' })
  s.facts.quiet = false
  assert.deepEqual(s.coverage(), { ok: false, why: 'busy' })
  s.expect({ do: 'wait', why: 'busy' })
  s.facts.quiet = true
  assert.deepEqual(s.coverage(), { ok: true, chain: ['mark:e1:1'], config: CFG })
})

test('coverage: a turn/mark mix counts when no session requires review, else only marks', () => {
  const noReview = { e1: cfg({ requires: { review: false } }), e2: cfg({ requires: { review: false } }) }
  const s = sim({ configs: noReview })
  s.source({ kind: 'turn', session: 'e1', tree: 'T1' })
  s.source({ kind: 'mark', session: 'e2', tree: 'T2' })
  const relaxed = { ...CFG, requires: { review: false, approve: false } }
  assert.deepEqual(s.coverage(), { ok: true, chain: ['turn:u1', 'mark:e2:2'], config: relaxed })

  // e2 now requires review: the mixed chain does not stand, and no chain of marks reaches T2.
  s.facts.configs = { e1: noReview.e1, e2: cfg() }
  assert.deepEqual(s.coverage(), { ok: false, why: 'needs-review' })
  s.expect({ do: 'wait', why: 'needs-review' })

  // A mark over e1's change lands later (RPM re-enabled), and e2's mark is
  // earlier than it in the journal: a chain keeps journal order, so still no chain…
  s.source({ kind: 'mark', session: 'e1', base: 'T0', tree: 'T1', move: false })
  assert.deepEqual(s.coverage(), { ok: false, why: 'needs-review' })
  // …until e2's change is marked again after it.
  s.source({ kind: 'mark', session: 'e2', base: 'T1', tree: 'T2', move: false })
  assert.deepEqual(s.coverage(), { ok: true, chain: ['mark:e1:3', 'mark:e2:4'], config: CFG })
})

test('coverage: needs-review when only turn sources reach the tree, uncovered when nothing does', () => {
  const s = sim()
  s.source({ kind: 'turn', tree: 'T1' })
  assert.deepEqual(s.coverage(), { ok: false, why: 'needs-review' })
  // someone edits outside a session: no chain at all
  s.facts.tree = 'Tx'
  assert.deepEqual(s.coverage(), { ok: false, why: 'uncovered' })
  s.call('uncovered')
  // a new source clears the call
  s.source({ base: 'T0', tree: 'Tx' })
  s.run({ do: 'commit', chain: ['mark:e1:2'], config: CFG })
})

test('coverage: a broken link is uncovered, trees are compared and not commits', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  s.source({ base: 'T9', tree: 'T2' }) // based on a tree no source left
  assert.deepEqual(s.coverage(), { ok: false, why: 'uncovered' })
  s.source({ base: 'T1', tree: 'T2', move: false }) // the same content, another source
  assert.deepEqual(s.coverage(), { ok: true, chain: ['mark:e1:1', 'mark:e1:3'], config: CFG })
})

test('coverage: no-commit-text, and the call it gives', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  s.source({ tree: 'T2', subject: '  ' })
  assert.deepEqual(s.coverage(), { ok: false, why: 'no-commit-text' })
  s.call('no-commit-text')
  s.source({ base: 'T1', tree: 'T2', subject: 'second', move: false })
  s.run({ do: 'commit', chain: ['mark:e1:1', 'mark:e1:3'], config: CFG })
})

test('coverage: blocked-by-session names the sessions that do not deliver', () => {
  const s = sim({ configs: { e1: cfg(), e2: cfg({ deliver: false }) } })
  s.source({ session: 'e1', tree: 'T1' })
  s.source({ session: 'e2', tree: 'T2' })
  s.source({ session: 'gone', tree: 'T3' }) // no config known: the defaults, which do not deliver
  // the defaults require approval too, which is checked first (§4.2 4 before 5)
  assert.deepEqual(s.coverage(), { ok: false, why: 'needs-approval' })
  s.you({ kind: 'approve', head: 'h3', tree: 'T3' })
  assert.deepEqual(s.coverage(), { ok: false, why: 'blocked-by-session', sessions: ['e2', 'gone'] })
  s.expect({ do: 'wait', why: 'blocked-by-session' })
})

test('coverage: needs-approval until the approval\'s tree is the working tree; a new tree drops it', () => {
  const s = sim({ configs: { e1: cfg({ requires: { approve: true } }) } })
  const config = { ...CFG, requires: { review: true, approve: true } }
  s.source({ tree: 'T1' })
  s.expect({ do: 'wait', why: 'needs-approval' })
  s.you({ kind: 'approve', head: 'h1', tree: 'T1' })
  assert.deepEqual(s.coverage(), { ok: true, chain: ['mark:e1:1'], config })
  s.you({ kind: 'unapprove' })
  assert.deepEqual(s.coverage(), { ok: false, why: 'needs-approval' })
  s.you({ kind: 'approve', head: 'h1', tree: 'T1' })
  // the tree moves on (a source of another tree): the approval is gone, and it does not come back
  s.source({ base: 'T1', tree: 'T2' })
  assert.equal(s.fold().approval, undefined)
  s.facts.tree = 'T1'
  assert.deepEqual(s.coverage(), { ok: false, why: 'needs-approval' })
  // a later source of the approved tree keeps an approval
  s.facts.tree = 'T2'
  s.you({ kind: 'approve', head: 'h2', tree: 'T2' })
  s.source({ base: 'T1', tree: 'T2', move: false })
  assert.deepEqual(s.fold().approval, { head: 'h2', tree: 'T2' })
  s.run({ do: 'commit', chain: ['mark:e1:1', 'mark:e1:3'], config })
})

test('coverage: the chain with the latest sources wins, committed sources are not used again', () => {
  const s = sim()
  s.source({ tree: 'T1' }) // 1: T0 → T1
  s.source({ tree: 'T2' }) // 2: T1 → T2
  s.source({ base: 'T0', tree: 'T2', move: false }) // 3: T0 → T2, later
  s.source({ base: 'T1', tree: 'T2', move: false }) // 4: T1 → T2, latest
  // ends at the latest source of T2 (4), then the latest T1 before it (1)
  assert.deepEqual(s.coverage(), { ok: true, chain: ['mark:e1:1', 'mark:e1:4'], config: CFG })
  // the latest end leads nowhere: back off to an earlier one
  s.source({ base: 'T9', tree: 'T2', move: false }) // 5
  assert.deepEqual(s.coverage(), { ok: true, chain: ['mark:e1:1', 'mark:e1:4'], config: CFG })
  s.run({ do: 'commit', chain: ['mark:e1:1', 'mark:e1:4'], config: CFG })
  assert.deepEqual(s.fold().used, ['mark:e1:1', 'mark:e1:4'])
  assert.deepEqual(s.fold().tip, { commit: 'k1.2', tree: 'T2' })
  // back to T1 and forward to T3: source 1 (→T1) is used, so T1 → T3 must start from a T2 → T1 source
  s.source({ base: 'T2', tree: 'T1' }) // 6
  s.source({ base: 'T1', tree: 'T3' }) // 7
  assert.deepEqual(s.coverage(), { ok: true, chain: ['mark:e1:6', 'mark:e1:7'], config: CFG })
})

test('coverage: the review rule is judged per chain — an older valid turn chain wins over a newer invalid one', () => {
  const s = sim({ configs: { e1: cfg({ requires: { review: false } }), e2: cfg({ requires: { review: false } }) } })
  s.source({ id: 'mark:a', kind: 'mark', session: 'e1', tree: 'T1', move: false }) // an old mark to T1
  s.source({ id: 'turn:b', kind: 'turn', session: 'e1', base: 'T0', tree: 'T1', move: false }) // e1 needs no review
  s.source({ id: 'turn:c', kind: 'turn', session: 'e2', base: 'T0', tree: 'T1' }) // the latest, from e2
  const relaxed = { ...CFG, requires: { review: false, approve: false } }
  assert.deepEqual(s.coverage(), { ok: true, chain: ['turn:c'], config: relaxed })
  // e2 now requires review: its turn cannot stand, e1's newer turn wins over the older mark
  s.facts.configs = { ...s.facts.configs, e2: cfg() }
  assert.deepEqual(s.coverage(), { ok: true, chain: ['turn:b'], config: relaxed })
  // a session requiring review joins later in the chain: the turn part cannot stand with it
  s.source({ id: 'mark:d', kind: 'mark', session: 'e2', base: 'T1', tree: 'T2' })
  assert.deepEqual(s.coverage(), { ok: true, chain: ['mark:a', 'mark:d'], config: CFG })
})

test('coverage: a chain may start at onto, and says so', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'])
  s.poll({ mergeable: 'conflict', checks: 'none' })
  s.run({ do: 'fix', why: 'conflict' }, { onto: { commit: 'o1', tree: 'O1' } })
  assert.deepEqual(s.fold().onto, { commit: 'o1', tree: 'O1' })
  s.answer('changes')
  // RPM reviewed the full PR diff: the mark's base is onto
  s.source({ base: 'O1', tree: 'T2' })
  assert.deepEqual(s.coverage(), { ok: true, chain: ['mark:e1:2'], config: CFG, onto: { commit: 'o1', tree: 'O1' } })
})

// --- next: deliveries -----------------------------------------------------------------

test('next · happy PR path: source → commit → push → PR → checks → queue → merge → reset → end', () => {
  const s = sim()
  s.expect({ do: 'wait', why: 'nothing' })
  s.source({ tree: 'T1' })
  s.source({ tree: 'T2' })
  shipFirst(s, ['mark:e1:1', 'mark:e1:2'])
  const st = s.fold()
  assert.deepEqual(st.commits.map((c) => [c.sha, c.tree, c.source, c.step]), [['k1.1', 'T1', 'mark:e1:1', 1], ['k1.2', 'T2', 'mark:e1:2', 1]])
  assert.deepEqual(st.pushed?.sha, 'k1.2')
  assert.deepEqual(st.pr, { number: 12, url: 'https://github.com/o/app/pull/12' })
  assert.deepEqual(st.config, CFG)
  s.poll({ checks: 'pending', mergeable: 'unknown' })
  s.expect({ do: 'wait', why: 'checks' })
  s.poll({ checks: 'green', mergeable: 'unknown' })
  s.expect({ do: 'wait', why: 'checks' }, 'mergeability not known yet')
  s.poll({ checks: 'green', mergeable: 'clean' })
  s.facts.queueHead = false
  s.expect({ do: 'wait', why: 'queue' })
  s.facts.queueHead = true
  s.run({ do: 'merge' })
  s.run({ do: 'reset' })
  assert.equal(s.fold().reset, 'M1')
  s.end('merged')
})

test('next · without autoMerge a ready PR waits ready; blocked waits blocked; changes requested calls', () => {
  const s = sim({ configs: { e1: cfg({ autoMerge: false }) } })
  const config = { ...CFG, autoMerge: false }
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'], config)
  s.poll({ checks: 'none' })
  s.expect({ do: 'wait', why: 'ready' }, 'no checks at all count as green')
  s.poll({ mergeable: 'behind' })
  s.expect({ do: 'wait', why: 'ready' })
  s.poll({ mergeable: 'blocked', review: 'required' })
  s.expect({ do: 'wait', why: 'blocked' })
  s.poll({ review: 'changes' })
  s.call('changes-requested')
})

test('next · red → fix(ci) at once (no blind rerun, §16 R1) → new source → commit → push (same PR)', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'])
  s.poll({ checks: 'red', failed: [{ name: 'test', run: 7 }] })
  s.run({ do: 'fix', why: 'ci' })
  assert.equal(s.fold().attempts, 1)
  s.expect({ do: 'wait', why: 'busy' }, 'the fix is open')
  // the fix turn runs: the tree moves, the delivery still waits for the answer
  s.facts.tree = 'T2'
  s.facts.quiet = false
  s.expect({ do: 'wait', why: 'busy' })
  s.answer('changes')
  s.expect({ do: 'wait', why: 'busy' }, 'RPM reviews: not quiet')
  s.facts.quiet = true
  s.source({ base: 'T1', tree: 'T2', subject: 'fix the test' })
  s.run({ do: 'commit', chain: ['mark:e1:2'], config: CFG })
  s.run({ do: 'push' })
  assert.equal(s.fold().facts, undefined, 'the old head\'s poll is dropped at the push')
  s.expect({ do: 'wait', why: 'checks' }, 'same PR: no open-pr')
  s.poll({ checks: 'red', failed: [{ name: 'test', run: 8 }] })
  s.run({ do: 'fix', why: 'ci' }) // red again: another fix, never a rerun
})

test('next · a rerun you asked for that fails the same way: change-only polling still records it, and the fix follows', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'])
  const red = { checks: 'red', failed: [{ name: 'test', run: 7 }] }
  assert.equal(s.observe(red), true)
  assert.equal(s.observe(red), false, 'unchanged facts are not journaled')
  // §16 R1: the one rerun — your Retry after a ci fix the session answered without changes
  s.run({ do: 'fix', why: 'ci' })
  s.answer('no_changes')
  s.call('fix-no-change')
  s.you({ kind: 'command', cmd: 'retry' })
  assert.equal(s.fold().rerunFor, 'k1.1')
  s.run({ do: 'rerun' })
  assert.deepEqual(s.fold().reruns, { 'k1.1': [7] })
  assert.equal(s.fold().rerunFor, undefined)
  // the red poll that asked for the rerun is not its result: wait for a poll after it
  s.expect({ do: 'wait', why: 'checks' }, 'no fix before the rerun is observed')
  // the rerun went pending and red again between two polls: the poll reads the same as before it
  assert.equal(s.observe(red), true, 'the first poll after a rerun is always journaled')
  s.run({ do: 'fix', why: 'ci' })
  assert.equal(s.observe(red), false)
})

test('pollChanged: field by field, failures in order', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'])
  const base = { checks: 'red', failed: [{ name: 'a', run: 1 }, { name: 'b', run: 2 }] }
  assert.equal(m.pollChanged(s.fold(), s.prFacts(base)), true, 'no facts since the push')
  s.poll(base)
  const st = s.fold()
  assert.equal(m.pollChanged(st, s.prFacts(base)), false)
  assert.equal(m.pollChanged(st, s.prFacts({ ...base, failed: [{ name: 'b', run: 2 }, { name: 'a', run: 1 }] })), true)
  assert.equal(m.pollChanged(st, s.prFacts({ ...base, failed: [{ name: 'a', run: 3 }, { name: 'b', run: 2 }] })), true)
  assert.equal(m.pollChanged(st, s.prFacts({ ...base, mergeable: 'behind' })), true)
  assert.equal(m.pollChanged(st, s.prFacts({ ...base, review: 'changes' })), true)
  assert.equal(m.pollChanged(st, s.prFacts({ ...base, mergeCommit: 'X' })), true)
})

test('next · conflict → fix(conflict) → mark from onto → one merge commit → push', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'])
  s.poll({ mergeable: 'conflict', checks: 'none' })
  s.run({ do: 'fix', why: 'conflict' }, { onto: { commit: 'o1', tree: 'O1' } })
  s.expect({ do: 'wait', why: 'busy' })
  s.answer('changes')
  s.facts.tree = 'T3'
  s.expect({ do: 'call', why: 'uncovered' }, 'no mark yet and quiet: nothing covers the tree')
  // the mark arrives (run over onto → tree); its middle sources are folded into one merge commit
  s.source({ base: 'O1', tree: 'T2' })
  s.source({ base: 'T2', tree: 'T3' })
  const onto = { commit: 'o1', tree: 'O1' }
  s.run({ do: 'commit', chain: ['mark:e1:2', 'mark:e1:3'], config: CFG, onto })
  const st = s.fold()
  assert.deepEqual(st.tip, { commit: 'k5', tree: 'T3' })
  assert.equal(st.onto, undefined, 'a commit consumes onto')
  assert.deepEqual(st.used, ['mark:e1:1', 'mark:e1:2', 'mark:e1:3'])
  s.run({ do: 'push' })
  s.poll({ mergeable: 'clean' })
  s.run({ do: 'merge' })
})

test('next · behind, not at the head of the queue → wait queue; at the head → update → checks again', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'])
  s.poll({ mergeable: 'behind' })
  s.facts.queueHead = false
  s.expect({ do: 'wait', why: 'queue' })
  s.facts.queueHead = true
  s.run({ do: 'update' }, { sha: 'u4', tree: 'U4' })
  const st = s.fold()
  assert.deepEqual(st.tip, { commit: 'u4', tree: 'U4' })
  assert.equal(st.pushed?.sha, 'u4', 'the forge moved the PR head: no push of ours, no external')
  assert.equal(st.facts, undefined)
  s.expect({ do: 'wait', why: 'checks' })
  s.poll({ head: 'u4', checks: 'pending' })
  s.expect({ do: 'wait', why: 'checks' })
  s.poll({ head: 'u4' })
  s.run({ do: 'merge' })
})

test('next · update-branch answers conflict → fix(conflict)', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'])
  s.poll({ mergeable: 'behind' })
  s.run({ do: 'update' }, { fail: 'conflict' })
  assert.equal(s.fold().updateConflict, true)
  s.run({ do: 'fix', why: 'conflict' }, { onto: { commit: 'o1', tree: 'O1' } })
  assert.equal(s.fold().updateConflict, false)
})

test('next · merged outside DPM → reset → end merged', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'])
  s.poll({ state: 'merged', mergeCommit: 'X1' })
  s.run({ do: 'reset' }, { commit: 'X1' })
  s.end('merged')
})

test('next · closed on the forge → end closed', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'])
  s.poll({ state: 'closed' })
  s.end('closed')
})

test('next · head moved → call external; retry → forced push', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'])
  s.poll({ head: 'someone' })
  s.call('external')
  s.you({ kind: 'command', cmd: 'retry' })
  assert.equal(s.fold().force, true)
  s.run({ do: 'push' })
  assert.equal(s.fold().force, false)
  s.expect({ do: 'wait', why: 'checks' })
})

test('next · retry on a rejected first push forces it; adopt of the pushed commit still pushes once', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  s.run({ do: 'commit', chain: ['mark:e1:1'], config: CFG })
  s.run({ do: 'push' }, { fail: 'git' }) // non-fast-forward: the branch already exists elsewhere
  s.engineCall('external')
  s.you({ kind: 'command', cmd: 'retry' })
  assert.equal(s.fold().force, true)
  s.run({ do: 'push' })
  assert.equal(s.fold().force, false)
  s.run({ do: 'open-pr' })
  s.poll({ checks: 'none' })
  s.run({ do: 'merge' })
  // (a new journal) adopt the very commit already pushed: force is not left hanging
  const t = sim()
  t.source({ tree: 'T1' })
  shipFirst(t, ['mark:e1:1'])
  t.poll({ checks: 'pending' })
  t.you({ kind: 'command', cmd: 'adopt', adopt: { commit: 'k1.1', tree: 'T1' } })
  t.run({ do: 'push' })
  assert.equal(t.fold().force, false)
  t.expect({ do: 'wait', why: 'checks' })
  // the same tree as tip: nothing unreviewed came in, the queue still merges
  assert.equal(t.fold().unmarked, false)
  t.poll()
  t.run({ do: 'merge' })
  // the local method never forces
  const l = sim({ method: 'local' })
  l.you({ kind: 'command', cmd: 'adopt', adopt: { commit: 'hand1', tree: 'H1' } })
  assert.equal(l.fold().force, false)
})

test('next · fix-limit: fixes count per delivery; retry gives a new budget', () => {
  const s = sim({ configs: { e1: cfg({ fixAttempts: 1 }) } })
  const config = { ...CFG, fixAttempts: 1 }
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'], config)
  s.poll({ checks: 'red' })
  s.run({ do: 'fix', why: 'ci' })
  s.answer('changes')
  s.source({ base: 'T1', tree: 'T2' })
  s.run({ do: 'commit', chain: ['mark:e1:2'], config })
  s.run({ do: 'push' })
  s.poll({ checks: 'red' })
  s.call('fix-limit')
  s.you({ kind: 'command', cmd: 'retry' })
  assert.equal(s.fold().attempts, 0)
  s.run({ do: 'fix', why: 'ci' })
  // a conflict at the limit calls too
  s.answer('changes')
  s.source({ base: 'T2', tree: 'T3' })
  s.run({ do: 'commit', chain: ['mark:e1:3'], config })
  s.run({ do: 'push' })
  s.poll({ mergeable: 'conflict' })
  s.call('fix-limit')
})

test('next · fix-no-change: called until a source or your command', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'])
  s.poll({ checks: 'red' })
  s.run({ do: 'fix', why: 'ci' })
  s.answer('no_changes')
  assert.equal(s.fold().fixes[0].answer, 'no_changes')
  s.call('fix-no-change')
  // you change it yourself in the session: the source answers the call
  s.source({ base: 'T1', tree: 'T2' })
  assert.equal(s.fold().called, undefined)
  s.run({ do: 'commit', chain: ['mark:e1:2'], config: CFG })

  // or: the answer is blocked, and your command lets the rules go on
  const t = sim()
  t.source({ tree: 'T1' })
  shipFirst(t, ['mark:e1:1'])
  t.poll({ checks: 'red' })
  t.run({ do: 'fix', why: 'ci' })
  t.answer('blocked')
  t.call('fix-no-change')
  t.you({ kind: 'command', cmd: 'resume' })
  t.run({ do: 'fix', why: 'ci' })
})

test('§16 R1: a rerun you asked for that the forge refuses goes to you once, never into another rerun', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'])
  s.poll({ checks: 'red', failed: [{ name: 'test', run: 7 }] })
  s.run({ do: 'fix', why: 'ci' })
  s.answer('no_changes')
  s.call('fix-no-change')
  s.you({ kind: 'command', cmd: 'retry' })
  s.run({ do: 'rerun' }, { fail: 'forge' })
  assert.equal(s.fold().rerunFor, 'k1.1', 'a backoff retry of the rerun may still come')
  s.engineCall('forge-failed')
  assert.equal(s.fold().rerunFor, undefined, 'the call ends it')
  // you reran it on the forge and Resume: red again is a fix, not a rerun
  s.you({ kind: 'command', cmd: 'resume' })
  s.run({ do: 'fix', why: 'ci' })
})

test('§16 R2: a new source answers forge-failed, git-failed and ci-timeout; not external', () => {
  for (const why of ['forge-failed', 'git-failed', 'ci-timeout']) {
    const s = sim()
    s.source({ tree: 'T1' })
    shipFirst(s, ['mark:e1:1'])
    s.engineCall(why)
    s.facts.tree = 'T2'
    s.source({ base: 'T1', tree: 'T2' })
    assert.equal(s.fold().called, undefined, why)
    s.run({ do: 'commit', chain: ['mark:e1:2'], config: CFG })
  }
  const s = sim()
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'])
  s.engineCall('external')
  s.source({ base: 'T1', tree: 'T2' })
  assert.equal(s.fold().called?.why, 'external')
})

test('§16 R5: Merge lets a ready delivery through the queue; new content takes it back; a clean adopt stays marked', () => {
  const s = sim({ configs: { e1: cfg({ autoMerge: false }) } })
  const config = { ...CFG, autoMerge: false }
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'], config)
  s.poll({ checks: 'green', mergeable: 'clean' })
  s.expect({ do: 'wait', why: 'ready' })
  s.you({ kind: 'command', cmd: 'merge' })
  assert.equal(s.fold().mergeAsked, true)
  s.facts.queueHead = false
  s.expect({ do: 'wait', why: 'queue' })
  s.facts.queueHead = true
  s.expect({ do: 'merge' })

  // an adopt of tip merged with the default branch only (Update from main) is not unmarked
  const t = sim()
  t.source({ tree: 'T1' })
  shipFirst(t, ['mark:e1:1'])
  t.you({ kind: 'command', cmd: 'adopt', adopt: { commit: 'h2', tree: 'TM' }, clean: true })
  assert.equal(t.fold().unmarked, false)
  const u = sim()
  u.source({ tree: 'T1' })
  shipFirst(u, ['mark:e1:1'])
  u.you({ kind: 'command', cmd: 'adopt', adopt: { commit: 'h2', tree: 'TX' } })
  assert.equal(u.fold().unmarked, true)
})

test('next · ci-timeout: pending 2 h after the last push calls; retry restarts the clock', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'])
  s.poll({ checks: 'pending' })
  s.wait(m.CI_TIMEOUT_MS - 10 * MIN)
  s.expect({ do: 'wait', why: 'checks' })
  s.wait(10 * MIN)
  s.call('ci-timeout')
  s.you({ kind: 'command', cmd: 'retry' })
  s.expect({ do: 'wait', why: 'checks' })
  s.wait(m.CI_TIMEOUT_MS + MIN)
  s.expect({ do: 'call', why: 'ci-timeout' })
})

test('next · paused / called / resume, and step-running', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  s.you({ kind: 'command', cmd: 'pause' })
  s.expect({ do: 'wait', why: 'paused' })
  s.you({ kind: 'command', cmd: 'resume' })
  s.run({ do: 'commit', chain: ['mark:e1:1'], config: CFG })
  s.run({ do: 'push' }, { fail: 'git' })
  s.expect({ do: 'push' }, 'a failed step is decided again; the engine calls you for git failures')
  s.engineCall('git-failed')
  // any command of yours clears the call (here: pause, then resume)
  s.you({ kind: 'command', cmd: 'pause' })
  s.expect({ do: 'wait', why: 'paused' })
  s.you({ kind: 'command', cmd: 'resume' })
  s.run({ do: 'push' })
  // a step that failed for a reason of its own is decided again
  s.run({ do: 'open-pr' }, { fail: 'interrupted' })
  s.run({ do: 'open-pr' })
  s.you({ kind: 'command', cmd: 'stop' })
  s.j.push({ seq: s.j.length + 1, at: new Date(s.facts.now).toISOString(), by: 'dpm', kind: 'end', why: 'stopped' })
  s.expect({ do: 'wait', why: 'ended' })
})

test('next · adopt: your history becomes delivered and is pushed with force', () => {
  const s = sim()
  s.facts.tree = 'H1'
  s.facts.head = 'hand1'
  s.call('uncovered')
  s.you({ kind: 'command', cmd: 'adopt', adopt: { commit: 'hand1', tree: 'H1' } })
  const st = s.fold()
  assert.deepEqual([st.delivered, st.tip, st.adopted, st.force], [{ commit: 'hand1', tree: 'H1' }, { commit: 'hand1', tree: 'H1' }, true, true])
  s.run({ do: 'push' })
  s.run({ do: 'open-pr' })
  s.poll()
  s.expect({ do: 'wait', why: 'ready' }, 'adopted content has no mark: never merged by the queue')
})

test('next · adopt of an unreviewed tree under an autoMerge snapshot: ready, not merge — for the rest of the delivery', () => {
  const s = sim()
  s.source({ tree: 'T1' })
  shipFirst(s, ['mark:e1:1'])
  assert.equal(s.fold().config?.autoMerge, true)
  // a manual commit (tree T2) while the PR is open, adopted
  s.facts.tree = 'T2'
  s.facts.head = 'hand2'
  s.call('uncovered')
  s.you({ kind: 'command', cmd: 'adopt', adopt: { commit: 'hand2', tree: 'T2' } })
  assert.equal(s.fold().unmarked, true)
  s.run({ do: 'push' })
  s.poll()
  s.expect({ do: 'wait', why: 'ready' })
  s.poll({ mergeable: 'behind' })
  s.expect({ do: 'wait', why: 'ready' }, 'no update either: it is not in the queue')
  // a reviewed commit on top covers only its own diff: still no auto-merge
  s.source({ base: 'T2', tree: 'T3' })
  s.run({ do: 'commit', chain: ['mark:e1:2'], config: CFG })
  s.run({ do: 'push' })
  s.poll()
  s.expect({ do: 'wait', why: 'ready' })
  // merged by you on the forge: the delivery still ends
  s.poll({ state: 'merged', mergeCommit: 'X1' })
  s.run({ do: 'reset' }, { commit: 'X1' })
  s.end('merged')
})

test('next · local path: commit → ready; autoMerge → queue → update when behind → merge → reset → end', () => {
  const ready = sim({ method: 'local', configs: { e1: cfg({ autoMerge: false }) } })
  ready.source({ tree: 'T1' })
  ready.run({ do: 'commit', chain: ['mark:e1:1'], config: { ...CFG, autoMerge: false } })
  ready.expect({ do: 'wait', why: 'ready' }, 'no push, no PR')
  ready.facts.local = { behind: false, merged: true } // you merged with "Merge into main"
  ready.run({ do: 'reset' }, { commit: 'k1.1' })
  ready.end('merged')

  const s = sim({ method: 'local' })
  s.facts.local = { behind: false, merged: true }
  s.expect({ do: 'wait', why: 'nothing' }, 'an empty delivery is not merged')
  s.facts.local = { behind: true, merged: false }
  s.source({ tree: 'T1' })
  s.run({ do: 'commit', chain: ['mark:e1:1'], config: CFG })
  s.facts.queueHead = false
  s.expect({ do: 'wait', why: 'queue' })
  s.facts.queueHead = true
  s.run({ do: 'update' }, { sha: 'u3', tree: 'U3' })
  s.facts.local = { behind: false, merged: false }
  s.run({ do: 'merge' })
  s.run({ do: 'reset' }, { commit: 'u3' })
  s.end('merged')

  // a mergeTree conflict on the update → fix(conflict)
  const c = sim({ method: 'local' })
  c.facts.local = { behind: true, merged: false }
  c.source({ tree: 'T1' })
  c.run({ do: 'commit', chain: ['mark:e1:1'], config: CFG })
  c.run({ do: 'update' }, { fail: 'conflict' })
  c.run({ do: 'fix', why: 'conflict' }, { onto: { commit: 'o1', tree: 'O1' } })

  // adopted history in a local delivery is not merged by the queue either
  const a = sim({ method: 'local' })
  a.facts.local = { behind: false, merged: false }
  a.facts.tree = 'H1'
  a.call('uncovered')
  a.you({ kind: 'command', cmd: 'adopt', adopt: { commit: 'hand1', tree: 'H1' } })
  a.expect({ do: 'wait', why: 'ready' })
})

test('fold: a journal begins with start; an answer for an unknown key changes nothing', () => {
  assert.throws(() => m.fold([]), /begins with a start/)
  const s = sim()
  s.j.push({ seq: 2, at: new Date(T0).toISOString(), by: 'dpm', kind: 'answer', key: 'nope', outcome: 'no_changes' })
  assert.equal(s.fold().noChange, undefined)
  assert.deepEqual(s.fold().fixes, [])
})
