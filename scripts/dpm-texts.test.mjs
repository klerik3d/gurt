// dpm/core: the views and status lines, the texts DPM writes, the chat lines
// (docs/requirements-delivery.md §5.1, §5.3, §5.4, §12; task 4).
//
//   - snapshots of every text and chat line along one delivery (mark → commit
//     → PR → red → rerun → fix(ci) → conflict → fix(conflict) → merge commit →
//     merged); the snapshot file is rewritten with UPDATE_SNAPSHOTS=1;
//   - what agents get: the facts and `complete`, no attempts or limits, no
//     remote URL or credential; the log tail capped and fenced;
//   - commit messages, the PR title/body and its RPM facts line;
//   - the status line for every wait reason, coverage in words, the views.
//
//   node --test scripts/dpm-texts.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SNAP = path.join(ROOT, 'scripts/snapshots/dpm-texts.snap.txt')
const outfile = path.join(os.tmpdir(), `gurt-dpm-texts-${process.pid}.mjs`)
await bundle({ entryPoints: [path.join(ROOT, 'src/dpm/core/index.ts')], outfile })
after(() => fs.rmSync(outfile, { force: true }))
const m = await import(pathToFileURL(outfile).href)

const T0 = Date.parse('2026-11-26T10:00:00Z')
const MIN = 60_000
const PR_URL = 'https://github.com/o/app/pull/12'

const CFG = { deliver: true, requires: { review: true, approve: false }, draft: false, autoMerge: true, fixAttempts: 3 }
const cfg = (patch = {}) => ({ ...CFG, ...patch, requires: { ...CFG.requires, ...patch.requires }, exists: true })
const NAMES = { e1: 'Fix sum()', e2: 'Docs pass' }
const names = (id) => NAMES[id]

/**
 * A journal and the facts of now; `add(by, body)` returns the entry.
 * @param {{ method?: 'pr' | 'local', configs?: Record<string, ReturnType<typeof cfg>> }} [o]
 */
function journal({ method = 'pr', configs = { e1: cfg() } } = {}) {
  const j = []
  let clock = T0
  const facts = { quiet: true, head: 'c0', tree: 'T0', configs, rpmEnabled: { e1: true, e2: true }, queueHead: true, now: T0 }
  const add = (by, body) => {
    clock += MIN
    facts.now = clock
    j.push({ seq: j.length + 1, at: new Date(clock).toISOString(), by, ...body })
    return j[j.length - 1]
  }
  add('dpm', { kind: 'start', ws: 'w', task: 'fix-sum', repo: 'app', n: 1, method, delivered: { commit: 'c0', tree: 'T0' } })
  const source = (id, o = {}) => {
    const src = {
      id, session: 'e1', kind: 'mark', base: 'c0', baseTree: facts.tree, head: `h-${id}`, tree: `T-${id}`,
      commit: { subject: 'Fix sum()', body: 'It subtracted.' }, at: new Date(clock).toISOString(), ...o
    }
    add('dpm', { kind: 'source', source: src })
    facts.tree = src.tree
    return src
  }
  return {
    j, facts, add, source,
    fold: () => m.fold(j),
    next: () => m.next(m.fold(j), facts),
    view: () => m.deliveryView(j, facts, names),
    text: () => m.deliveryView(j, facts, names).status.text
  }
}

const prFacts = (p = {}) => ({ state: 'open', head: 'k2', mergeable: 'clean', checks: 'green', failed: [], review: 'none', ...p })

const LOG = [
  'npm test',
  '  FAIL src/sum.test.ts',
  '    ● sum › adds negatives',
  '      expected -3, got 1',
  '      ```js',
  '      sum(-1, -2)',
  '      ```'
].join('\n')

/** No limits, attempt counts or credentials in what an agent reads. */
function agentSafe(text, what) {
  assert.doesNotMatch(text, /attempt|limit|budget|fixAttempts/i, `${what}: no attempt counts or limits`)
  assert.doesNotMatch(text, /x-access-token|ghp_|github_pat_|password|token=/i, `${what}: no credentials`)
  assert.doesNotMatch(text, /\.git\b|git@/, `${what}: no remote URL`)
  assert.match(text, /`complete`/, `${what}: ends with complete`)
}

test('one delivery: snapshots of every text and chat line', () => {
  const u = journal()
  const snap = []
  const section = (title, body) => snap.push(`=== ${title} ===\n${body}\n`)
  const line = (l) => (l ? section(`chat line · seq ${l.seq} · ${m.dpmChatLineSummary(l)}`, JSON.stringify(l, null, 2)) : undefined)
  const status = (label) => section(`status · ${label}`, u.text())

  status('started')
  const s1 = u.source('mark:e1:1', {
    pr: { title: 'Fix sum() for negatives', body: 'sum() subtracted its arguments.\n\nCloses #3.' },
    review: { reviews: 2, closed: 2, rejected: 1, deferred: 0 }
  })
  const s2 = u.source('mark:e1:2', { baseTree: s1.tree, commit: { subject: 'Test negative sums' }, review: { reviews: 1, closed: 1, rejected: 0, deferred: 1 } })
  status('eligible')
  assert.deepEqual(u.next(), { do: 'commit', chain: [s1.id, s2.id], config: CFG })

  const chain = [s1, s2]
  section('commitMessages', m.commitMessages(chain).join('\n---\n'))
  u.add('dpm', { kind: 'step', step: 1, what: 'commit', key: 'app:1:1', chain: chain.map((s) => s.id) })
  status('committing')
  let e = u.add('dpm', { kind: 'committed', step: 1, commits: [{ sha: 'k1', tree: s1.tree, source: s1.id }, { sha: 'k2', tree: s2.tree, source: s2.id }], config: CFG })
  line(m.dpmChatLines.committed(u.fold(), e))
  status('committed')
  u.add('dpm', { kind: 'step', step: 2, what: 'push', key: 'app:1:2' })
  u.add('dpm', { kind: 'pushed', step: 2, sha: 'k2' })
  status('pushed')

  const pr = m.prTexts(u.fold())
  section('prTexts · title', pr.title)
  section('prTexts · body', pr.body)
  u.add('dpm', { kind: 'step', step: 3, what: 'open-pr', key: 'app:1:3' })
  e = u.add('dpm', { kind: 'pr', step: 3, number: 12, url: PR_URL })
  line(m.dpmChatLines.prOpened(u.fold(), e))
  status('PR opened, no poll yet')

  u.add('forge', { kind: 'poll', facts: prFacts({ checks: 'pending', mergeable: 'unknown' }) })
  status('checks pending')
  u.add('forge', { kind: 'poll', facts: prFacts({ checks: 'red', failed: [{ name: 'test (ubuntu)', run: 7 }, { name: 'lint', run: 7 }] }) })
  status('red')
  u.add('dpm', { kind: 'step', step: 4, what: 'rerun', key: 'app:1:4' })
  status('rerunning')
  u.add('dpm', { kind: 'rerun', step: 4, head: 'k2', runs: [7] })
  u.add('forge', { kind: 'poll', facts: prFacts({ checks: 'red', failed: [{ name: 'test (ubuntu)', run: 8 }] }) })
  status('still red')
  section('view · checks', u.view().checks)

  const ci = m.fixCiMessage(u.fold(), LOG)
  section('fixCiMessage', ci)
  u.add('dpm', { kind: 'step', step: 5, what: 'fix', key: 'app:1:5', why: 'ci' })
  status('sending the CI fix')
  e = u.add('dpm', { kind: 'fix', step: 5, why: 'ci', to: 'e1', key: 'app:1:5', attempt: 1 })
  line(m.dpmChatLines.fixSent(u.fold(), e, ci))
  status('fix open')
  u.add('dpm', { kind: 'answer', key: 'app:1:5', outcome: 'changes' })
  const s3 = u.source('mark:e1:3', { baseTree: s2.tree, commit: { subject: 'Handle negative zero' } })
  u.add('dpm', { kind: 'step', step: 6, what: 'commit', key: 'app:1:6', chain: [s3.id] })
  e = u.add('dpm', { kind: 'committed', step: 6, commits: [{ sha: 'k3', tree: s3.tree, source: s3.id }], config: CFG })
  line(m.dpmChatLines.committed(u.fold(), e))
  u.add('dpm', { kind: 'step', step: 7, what: 'push', key: 'app:1:7' })
  u.add('dpm', { kind: 'pushed', step: 7, sha: 'k3' })

  // conflict → fix(conflict) → a merge commit
  u.add('forge', { kind: 'poll', facts: prFacts({ head: 'k3', mergeable: 'conflict' }) })
  status('conflict')
  const onto = { commit: 'd0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3', tree: 'TD' }
  const cm = m.fixConflictMessage(u.fold(), onto, 'main')
  section('fixConflictMessage', cm)
  u.add('dpm', { kind: 'step', step: 8, what: 'fix', key: 'app:1:8', why: 'conflict' })
  e = u.add('dpm', { kind: 'fix', step: 8, why: 'conflict', to: 'e1', key: 'app:1:8', attempt: 2, onto })
  line(m.dpmChatLines.fixSent(u.fold(), e, cm))
  u.add('dpm', { kind: 'answer', key: 'app:1:8', outcome: 'changes' })
  const s4 = u.source('mark:e1:4', { baseTree: 'TD', commit: { subject: 'Merge main', body: 'Kept both checks.' } })
  const s5 = u.source('mark:e1:5', { baseTree: s4.tree, commit: { subject: 'Rename after merge' } })
  status('merge commit eligible')
  section('commitMessages · merge', m.commitMessages([s4, s5], true).join('\n---\n'))

  // the brief of a drafted executor, for the same conflict
  section('draftTitle', m.draftTitle(u.fold(), 'conflict'))
  const brief = m.draftBrief(u.fold(), ['Fix sum(): it subtracts.', '  ', 'Also cover negatives.'], cm)
  section('draftBrief', brief)

  // a call and the end
  e = u.add('dpm', { kind: 'call', why: 'no-merge-rights', detail: 'gh: 403 Must have admin rights' })
  line(m.dpmChatLines.called(u.fold(), e))
  status('called')
  u.add('you', { kind: 'command', cmd: 'retry' })
  e = u.add('dpm', { kind: 'end', why: 'merged' })
  line(m.dpmChatLines.ended(u.fold(), e))
  status('ended')

  for (const [what, text] of [['fixCiMessage', ci], ['fixConflictMessage', cm], ['draftBrief', brief]]) agentSafe(text, what)
  assert.match(ci, /test \(ubuntu\) \(run 8\)/, 'what failed')
  assert.match(ci, /````\n[\s\S]*```js[\s\S]*\n````/, 'the tail keeps its fences inside a longer one')
  assert.match(cm, /Merge `origin\/main` \(`d0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3`\) into your branch/)
  assert.match(cm, /keep the change's intent/)
  assert.doesNotMatch(cm, /do not commit/, 'merging makes a commit: only push and fetch are not the agent\'s')
  assert.match(cm, /do not push or fetch/)
  assert.match(brief, /Fix sum\(\): it subtracts\.\n\n---\n\nAlso cover negatives\./)
  assert.ok(brief.endsWith(cm), 'the brief ends with the fix message')

  const got = snap.join('\n')
  if (process.env.UPDATE_SNAPSHOTS || !fs.existsSync(SNAP)) {
    fs.mkdirSync(path.dirname(SNAP), { recursive: true })
    fs.writeFileSync(SNAP, got)
  }
  assert.equal(got, fs.readFileSync(SNAP, 'utf8'), 'texts differ from the snapshot (UPDATE_SNAPSHOTS=1 to accept)')
})

test('commit messages: subject, blank line, body', () => {
  assert.equal(m.commitMessage({ subject: 'Fix sum()' }), 'Fix sum()')
  assert.equal(m.commitMessage({ subject: '  Fix\nsum()  ', body: '\r\nLine 1\r\nLine 2\r\n\r\n' }), 'Fix sum()\n\nLine 1\nLine 2')
  assert.equal(m.commitMessage({ subject: 'Fix', body: '   ' }), 'Fix')
  const src = (id, subject, body) => ({ id, session: 'e1', kind: 'mark', base: 'b', baseTree: 'x', head: 'h', tree: 't', at: 'a', ...(subject !== undefined && { commit: { subject, ...(body && { body }) } }) })
  assert.deepEqual(m.commitMessages([src('a', 'One', 'Body one'), src('b', 'Two')]), ['One\n\nBody one', 'Two'])
  assert.deepEqual(m.commitMessages([src('a', 'One'), src('b', 'Merge main', 'Resolved.')], true), ['One\n\n- Merge main'])
  assert.deepEqual(m.commitMessages([src('a', 'Merge main', 'Resolved.'), src('b', 'Two'), src('c', 'Three')], true), ['Merge main\n\nResolved.\n\n- Two\n- Three'])
  assert.deepEqual(m.commitMessages([src('a', 'Only')], true), ['Only'])
  assert.throws(() => m.commitMessages([src('a', undefined)]), /no commit subject/)
  assert.throws(() => m.commitMessages([src('a', '  ')]), /no commit subject/)
})

test('PR texts: s₁ of the first chain, the RPM facts line when the chain has a mark', () => {
  // commit text when s₁ has no PR text; a turn chain has no facts line
  let u = journal()
  const t1 = u.source('turn:u1', { kind: 'turn', commit: { subject: 'Fix sum()', body: 'Body.' } })
  u.add('dpm', { kind: 'committed', step: 1, commits: [{ sha: 'k1', tree: t1.tree, source: t1.id }], config: CFG })
  assert.deepEqual(m.prTexts(u.fold()), { title: 'Fix sum()', body: 'Body.' })

  // PR text wins; the body is the PR body only (not the commit body); facts summed over the chain's marks
  u = journal()
  const a = u.source('mark:e1:1', { pr: { title: '  PR title  ' }, review: { reviews: 1, closed: 0, rejected: 0, deferred: 0 } })
  const b = u.source('mark:e1:2', { baseTree: a.tree, review: { reviews: 2, closed: 3, rejected: 1, deferred: 2 } })
  u.add('dpm', { kind: 'committed', step: 1, commits: [{ sha: 'k1', tree: a.tree, source: a.id }, { sha: 'k2', tree: b.tree, source: b.id }], config: CFG })
  // a later commit step does not change the PR text
  const c = u.source('mark:e1:3', { baseTree: b.tree, pr: { title: 'Other' }, review: { reviews: 9, closed: 9, rejected: 9, deferred: 9 } })
  u.add('dpm', { kind: 'committed', step: 2, commits: [{ sha: 'k3', tree: c.tree, source: c.id }], config: CFG })
  assert.deepEqual(m.prTexts(u.fold()), { title: 'PR title', body: 'Reviewed by gurt: 3 reviews · 3 closed / 1 rejected / 2 deferred' })
  assert.equal(m.reviewFactsLine([{ kind: 'mark', review: { reviews: 1, closed: 1, rejected: 0, deferred: 0 } }]), 'Reviewed by gurt: 1 review · 1 closed / 0 rejected / 0 deferred')
  assert.equal(m.reviewFactsLine([{ kind: 'turn' }]), undefined)

  // adopted history pushed before any commit of DPM's: the task name
  u = journal()
  u.add('you', { kind: 'command', cmd: 'adopt', adopt: { commit: 'a1', tree: 'TA' } })
  assert.deepEqual(m.prTexts(u.fold()), { title: 'fix-sum', body: '' })
})

test('fix(ci): no log, a long log cut to its end', () => {
  const u = journal()
  const s1 = u.source('mark:e1:1')
  u.add('dpm', { kind: 'committed', step: 1, commits: [{ sha: 'k1', tree: s1.tree, source: s1.id }], config: CFG })
  u.add('dpm', { kind: 'pushed', step: 2, sha: 'k1' })
  u.add('dpm', { kind: 'pr', step: 3, number: 12, url: PR_URL })
  u.add('forge', { kind: 'poll', facts: prFacts({ head: 'k1', checks: 'red', failed: [] }) })
  const empty = m.fixCiMessage(u.fold(), '  \n')
  assert.match(empty, /The forge gave no log/)
  assert.match(empty, /the forge named no failed check/)
  agentSafe(empty, 'fixCiMessage without a log')

  const lines = Array.from({ length: 4000 }, (_, i) => `line ${i} ${'x'.repeat(20)}`)
  const long = m.fixCiMessage(u.fold(), lines.join('\n'))
  assert.match(long, /cut to its last part/)
  assert.match(long, /line 3999 x+\n```/, 'the end is kept')
  assert.doesNotMatch(long, /line 0 x/, 'the start is dropped')
  assert.match(long, /\n```\nline \d+ x/, 'cut at a line start')
  assert.ok(long.length < m.CI_LOG_MAX_CHARS + 2000)
})

test('fix(conflict) for a local repo: no PR, no push', () => {
  const u = journal({ method: 'local' })
  const cm = m.fixConflictMessage(u.fold(), { commit: 'o1', tree: 'TO' }, 'trunk')
  agentSafe(cm, 'local fixConflictMessage')
  assert.match(cm, /^gurt delivery: the branch `fix-sum` in app \(\/workspaces\/app\) conflicts with `trunk`\./)
  assert.match(cm, /Merge `origin\/trunk` \(`o1`\)/)
  assert.doesNotMatch(cm, /PR/)
  assert.equal(m.draftTitle(u.fold(), 'ci'), 'Fix CI · app')
})

test('status lines: every wait reason, in words', () => {
  // nothing / busy / needs-approval / blocked-by-session / needs-review (RPM off) / uncovered
  let u = journal({ configs: { e1: cfg({ requires: { approve: true } }), e2: cfg({ deliver: false }) } })
  assert.equal(u.text(), 'nothing to deliver yet')
  assert.equal(u.view().coverage, undefined)
  const s1 = u.source('mark:e1:1')
  u.facts.quiet = false
  assert.equal(u.text(), 'waiting for the sessions on this repo to finish')
  assert.equal(u.view().canApprove, false, 'not quiet')
  u.facts.quiet = true
  assert.equal(u.text(), 'waiting for your approval of the undelivered diff')
  let v = u.view()
  assert.equal(v.coverageText, v.status.text)
  assert.deepEqual([v.undelivered, v.canApprove, v.approvalHolds, v.tip], [true, true, false, 'c0'])
  u.add('you', { kind: 'approve', head: 'h', tree: s1.tree })
  v = u.view()
  assert.deepEqual([v.canApprove, v.approvalHolds], [false, true])
  assert.equal(v.status.text, 'about to commit 1 change')

  u = journal({ configs: { e1: cfg(), e2: cfg({ deliver: false }) } })
  const a = u.source('mark:e1:1')
  u.source('mark:e2:1', { session: 'e2', baseTree: a.tree })
  assert.equal(u.text(), 'Docs pass does not deliver: turn Deliver on, or redo the change in a delivering session')

  u = journal()
  u.facts.rpmEnabled.e1 = false
  u.source('turn:u1', { kind: 'turn' })
  assert.equal(u.text(), 'waiting for a review, but review is off for Fix sum(): turn it on, or drop "requires review"')
  u.facts.rpmEnabled.e1 = true
  assert.equal(u.text(), 'waiting for a review: the changes have no passed review yet')

  u = journal()
  u.facts.tree = 'T-by-hand'
  assert.equal(u.next().do, 'call')
  assert.match(u.text(), /^needs you: the working tree has changes no session made/)
  u.add('dpm', { kind: 'call', why: 'uncovered' })
  assert.match(u.text(), /^needs you: the working tree has changes no session made/)
  u.add('you', { kind: 'command', cmd: 'pause' })
  assert.equal(u.text(), 'paused by you')
  u.add('you', { kind: 'command', cmd: 'stop' })
  u.add('dpm', { kind: 'end', why: 'stopped' })
  v = u.view()
  assert.deepEqual([v.status.text, v.coverage, v.canApprove], ['stopped by you', undefined, false])

  // ready without autoMerge, queue, blocked, unmarked; a fix open in a draft
  /** @param {Record<string, ReturnType<typeof cfg>>} configs @param {'pr' | 'local'} [method] */
  const shipped = (configs, method = 'pr') => {
    const x = journal({ configs, method })
    const s = x.source('mark:e1:1')
    x.add('dpm', { kind: 'committed', step: 1, commits: [{ sha: 'k2', tree: s.tree, source: s.id }], config: configs.e1 })
    if (method === 'pr') {
      x.add('dpm', { kind: 'pushed', step: 2, sha: 'k2' })
      x.add('dpm', { kind: 'pr', step: 3, number: 12, url: PR_URL })
    }
    return x
  }
  u = shipped({ e1: cfg({ autoMerge: false }) })
  assert.equal(u.text(), 'waiting for the checks of PR #12')
  assert.equal(u.view().checks, 'checks not read yet')
  u.add('forge', { kind: 'poll', facts: prFacts() })
  assert.equal(u.text(), 'ready · auto-merge is off for this delivery: Merge here, or merge PR #12 on the forge')
  u.add('forge', { kind: 'poll', facts: prFacts({ mergeable: 'blocked', checks: 'none' }) })
  assert.equal(u.text(), 'PR #12 is blocked on the forge: a review is required there')
  assert.equal(u.view().checks, 'no checks')

  u = shipped({ e1: cfg() })
  u.add('forge', { kind: 'poll', facts: prFacts() })
  u.facts.queueHead = false
  assert.equal(u.text(), 'ready · waiting in the merge queue')
  u.facts.queueHead = true
  assert.equal(u.text(), 'merging PR #12')
  u.add('dpm', { kind: 'step', step: 4, what: 'merge', key: 'app:1:4' })
  assert.equal(u.text(), 'merging PR #12…')
  u.add('dpm', { kind: 'merged', step: 4, sha: 'M1' })
  assert.equal(u.text(), 'merged → resetting the clone to the merge')
  u.add('dpm', { kind: 'reset', step: 5, commit: 'M1' })
  assert.equal(u.text(), 'merged · PR #12')

  u = shipped({ e1: cfg() })
  u.add('forge', { kind: 'poll', facts: prFacts({ mergeable: 'conflict' }) })
  u.add('dpm', { kind: 'fix', step: 4, why: 'conflict', to: 'd9', drafted: true, key: 'app:1:4', attempt: 1, onto: { commit: 'o1', tree: 'TO' } })
  assert.equal(u.text(), 'waiting for the conflict fix in the drafted session d9')
  u.add('dpm', { kind: 'call', why: 'session-gone' })
  assert.equal(u.text(), 'needs you: the session that should fix it is gone — start the drafted session with the fix')

  u = shipped({ e1: cfg({ fixAttempts: 1 }) })
  u.add('forge', { kind: 'poll', facts: prFacts({ mergeable: 'conflict' }) })
  u.add('dpm', { kind: 'fix', step: 4, why: 'conflict', to: 'e1', key: 'app:1:4', attempt: 1 })
  assert.equal(u.text(), 'waiting for the conflict fix in Fix sum()')
  u.add('dpm', { kind: 'answer', key: 'app:1:4', outcome: 'changes' })
  assert.equal(u.text(), 'needs you: fixes ran out (1 of 1) — Retry gives new attempts, or fix it in a session yourself')

  // local: ready (you merge with Merge into main); adopted history is never merged by the queue
  u = shipped({ e1: cfg({ autoMerge: false }) }, 'local')
  assert.equal(u.text(), 'ready · auto-merge is off for this delivery: Merge here, or Merge into main')
  assert.equal(u.view().checks, undefined)
  u = journal({ configs: { e1: cfg() } })
  u.add('you', { kind: 'command', cmd: 'adopt', adopt: { commit: 'a1', tree: 'TA' } })
  u.facts.tree = 'TA'
  assert.equal(u.text(), 'about to push (over the remote branch, with a lease)')
  u.add('dpm', { kind: 'pushed', step: 1, sha: 'a1' })
  u.add('dpm', { kind: 'pr', step: 2, number: 12, url: PR_URL })
  u.add('forge', { kind: 'poll', facts: prFacts({ head: 'a1' }) })
  assert.equal(u.text(), 'ready · the adopted history has no review mark, so gurt does not merge it by itself: Merge here, or merge PR #12 on the forge (you vouch for it)')
})

test('every CallReason and WaitReason has words; statusText covers every Next', () => {
  const u = journal()
  const st = u.fold()
  const calls = ['uncovered', 'no-commit-text', 'wrong-branch', 'fix-limit', 'fix-no-change', 'external', 'ci-timeout',
    'changes-requested', 'no-merge-rights', 'session-gone', 'git-failed', 'forge-failed']
  for (const why of calls) {
    assert.ok(m.callText(why, st).length > 5, why)
    const l = m.dpmChatLines.called(st, { seq: 9, at: 'x', by: 'dpm', kind: 'call', why })
    assert.match(l.label, /^delivery needs you · \S/, why)
  }
  const nexts = [
    { do: 'commit', chain: ['a', 'b'], config: CFG, onto: { commit: 'o', tree: 'O' } }, { do: 'push' }, { do: 'open-pr' },
    { do: 'rerun' }, { do: 'fix', why: 'ci' }, { do: 'fix', why: 'conflict' }, { do: 'update' }, { do: 'merge' },
    { do: 'reset' }, { do: 'call', why: 'external' }, { do: 'end', why: 'closed' },
    ...['ended', 'paused', 'called', 'step-running', 'busy', 'nothing', 'needs-review', 'needs-approval',
      'blocked-by-session', 'checks', 'queue', 'ready', 'blocked'].map((why) => ({ do: 'wait', why }))
  ]
  for (const n of nexts) {
    const t = m.statusText(n, st, u.facts)
    assert.ok(typeof t === 'string' && t.length > 3 && !t.includes('undefined'), JSON.stringify(n))
  }
  assert.equal(m.statusText(nexts[0], st, u.facts), 'about to commit 2 changes as a merge commit')
  assert.equal(m.statusText({ do: 'end', why: 'closed' }, st, u.facts), 'the PR closed without a merge')
})

test('chat lines: labels and heads', () => {
  const u = journal({ configs: { e1: cfg({ draft: true }) } })
  const s1 = u.source('mark:e1:1')
  const s2 = u.source('mark:e1:2', { baseTree: s1.tree })
  let e = u.add('dpm', { kind: 'committed', step: 1, commits: [{ sha: 'k1', tree: s1.tree, source: s1.id }, { sha: 'k2', tree: s2.tree, source: s2.id }], config: cfg({ draft: true }) })
  const c = m.dpmChatLines.committed(u.fold(), e)
  assert.deepEqual(c, { ws: 'w', task: 'fix-sum', repo: 'app', n: 1, seq: e.seq, kind: 'committed', label: 'committed 2 changes' })
  assert.equal(m.dpmChatLineSummary(c), 'app · committed 2 changes')
  e = u.add('dpm', { kind: 'pr', step: 3, number: 12, url: PR_URL })
  assert.equal(m.dpmChatLines.prOpened(u.fold(), e).label, 'PR #12 opened as a draft')
  const s3 = u.source('mark:e1:3', { baseTree: s2.tree })
  e = u.add('dpm', { kind: 'committed', step: 4, commits: [{ sha: 'k3', tree: s3.tree, source: s3.id }], config: CFG })
  assert.equal(m.dpmChatLines.committed(u.fold(), e).label, 'committed 1 change · PR #12')
  e = u.add('dpm', { kind: 'fix', step: 5, why: 'ci', to: 'd2', drafted: true, key: 'app:1:5', attempt: 1 })
  const f = m.dpmChatLines.fixSent(u.fold(), e, 'the message')
  assert.deepEqual([f.kind, f.label, f.text], ['fix-sent', 'CI red → fix drafted in a new session', 'the message'])
  e = u.add('dpm', { kind: 'call', why: 'external', detail: 'head is f00' })
  const cl = m.dpmChatLines.called(u.fold(), e)
  assert.deepEqual([cl.label, cl.text], [
    'delivery needs you · branch changed outside gurt',
    "PR #12's branch has a commit gurt did not push (the Changes panel's Push, the forge, another clone): head is f00 — Retry pushes gurt's tip over it; Adopt takes the clone's history instead. Do not push again by hand"
  ])
  for (const why of ['stopped', 'scope-deleted', 'archived']) assert.equal(m.dpmChatLines.ended(u.fold(), { seq: 99, at: 'x', by: 'dpm', kind: 'end', why }), undefined)
  assert.equal(m.dpmChatLines.ended(u.fold(), { seq: 99, at: 'x', by: 'forge', kind: 'end', why: 'closed' }).label, 'PR #12 closed without a merge')
  const local = journal({ method: 'local' })
  assert.equal(m.dpmChatLines.ended(local.fold(), { seq: 9, at: 'x', by: 'dpm', kind: 'end', why: 'merged' }).label, 'merged')
})

test('views: unit and queue', () => {
  const u = journal()
  const s1 = u.source('mark:e1:1')
  u.add('dpm', { kind: 'committed', step: 1, commits: [{ sha: 'k1', tree: s1.tree, source: s1.id }], config: CFG })
  u.add('dpm', { kind: 'pushed', step: 2, sha: 'k1' })
  u.add('dpm', { kind: 'pr', step: 3, number: 12, url: PR_URL })
  u.add('forge', { kind: 'poll', facts: prFacts({ head: 'k1', checks: 'red', failed: [{ name: 'build' }, { name: 'test' }] }) })
  const v = u.view()
  assert.equal(v.journal.length, u.j.length)
  assert.notEqual(v.journal, u.j, 'a copy')
  assert.deepEqual(v.pr, { number: 12, url: PR_URL })
  assert.equal(v.tip, 'k1')
  assert.equal(v.checks, 'checks red: build, test')
  assert.deepEqual(v.status, { next: { do: 'fix', why: 'ci' }, text: 'CI red → sending a fix to the executor' })

  const unit = m.unitView(v)
  assert.deepEqual(unit, { ws: 'w', task: 'fix-sum', repo: 'app', method: 'pr', n: 1, open: true, status: v.status, pr: { number: 12, url: PR_URL }, checks: 'checks red: build, test' })
  const closed = { ...unit, task: 'old', open: false }
  const other = { ...unit, ws: 'w2' }
  const q = m.queueView('w', { web: { order: ['b#1'], paused: true }, app: { order: ['fix-sum#1', 'a/b#c#2'], paused: false } }, [unit, closed, other])
  assert.deepEqual(q, {
    ws: 'w',
    repos: [{ repo: 'app', paused: false, order: ['fix-sum#1', 'a/b#c#2'] }, { repo: 'web', paused: true, order: ['b#1'] }],
    open: [unit]
  })
})
