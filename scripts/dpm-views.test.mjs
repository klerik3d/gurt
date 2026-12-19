// dpm/ui — the Delivery views (docs/requirements-delivery.md §12 UI; task 14):
//
//   - the status mark of a delivery (the app's dot grammar) and the scope's
//     badge in the sidebar row: the most urgent open delivery wins;
//   - the commands a delivery offers, mirroring `Dpm.command`'s refusals;
//   - the journal timeline in words, one line per entry kind;
//   - the merge queue per repo: items in order with their delivery, the
//     other open deliveries, move and pause;
//   - the task pane's card: status, PR link, checks, commands, Approve, the
//     journal; and `units` naming the scope of now (a renamed scope).
//
//   node --test scripts/dpm-views.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-dpm-views-'))
const outfile = path.join(dir, 'views.mjs')
const src = (p) => JSON.stringify(path.join(ROOT, p))
await bundle({
  stdin: {
    contents: `
      export * from ${src('src/dpm/ui/index.ts')}
      export { DeliveryCardView, RepoQueueView, SelectedDeliveryView, cardKey, commandArgs, moveArgs } from ${src('src/dpm/ui/DeliveryViews.tsx')}
      export { entryTone, entryTime, parseItem } from ${src('src/dpm/ui/deliveryLabels.ts')}
      export { waitingCount } from ${src('src/dpm/ui/DeliveryTab.tsx')}
      export { planConfig } from ${src('src/dpm/ui/useDpm.ts')}
      export { failedRead } from ${src('src/dpm/ui/useDpm.ts')}
      export { deliveryView, unitView, queueView, DEFAULT_DPM_CONFIG } from ${src('src/dpm/core/index.ts')}
      export { createElement } from 'react'
      export { renderToStaticMarkup } from 'react-dom/server'
    `,
    resolveDir: ROOT,
    loader: 'tsx'
  },
  jsx: 'automatic',
  banner: { js: "import { createRequire as __gurtRequire } from 'node:module'; const require = __gurtRequire(import.meta.url);" },
  outfile
})
const m = await import(pathToFileURL(outfile).href)
after(() => fs.rmSync(dir, { force: true, recursive: true }))
const h = m.createElement

const DEF = m.DEFAULT_DPM_CONFIG
const cfg = (patch = {}) => ({ ...DEF, ...patch, requires: { ...DEF.requires, ...patch.requires } })
const T0 = Date.parse('2026-12-01T10:00:00Z')
const TIP = 'c0ffee0'.padEnd(40, '0')
const TREE0 = 'a'.repeat(40)
const TREE1 = 'b'.repeat(40)
const SHA1 = '1'.repeat(40)

const SESSIONS = { e1: { id: 'e1', title: 'Fix sum()', ws: 'w', task: 't', executor: true, writeRepos: ['app'] } }

function fakeHost() {
  const calls = []
  const rec = (name) => async (...args) => { calls.push([name, ...args]) }
  return {
    calls,
    host: {
      api: {
        dpmConfig: async () => cfg(), dpmSetConfig: rec('dpmSetConfig'), dpmUnits: async () => [], dpmState: async () => undefined,
        dpmApprove: rec('dpmApprove'), rpmConfig: async () => ({ enabled: true }), getDiffFiles: async () => [],
        dpmCommand: rec('dpmCommand'), dpmQueue: async () => ({ ws: 'w', repos: [], open: [] }),
        dpmQueueMove: rec('dpmQueueMove'), dpmQueuePause: rec('dpmQueuePause'),
        onDpm: () => () => {}, onRpm: () => () => {}
      },
      session: (id) => SESSIONS[id],
      scopeSessions: () => Object.values(SESSIONS),
      openDiff: (...args) => calls.push(['openDiff', ...args]),
      openUrl: (url) => calls.push(['openUrl', url]),
      openScope: (...args) => calls.push(['openScope', ...args]),
      repoMethod: () => 'pr',
      confirm: async () => true,
      InfoDot: ({ text }) => h('span', { className: 'info-dot', 'data-info': text })
    }
  }
}

const render = (el, host = fakeHost().host) => m.renderToStaticMarkup(h(m.DpmHostProvider, { host }, el))
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/\s+/g, ' ')

/** A delivery of `app` in scope `task`: a turn source to TREE1, approval required. */
function delivery(task = 't', o = {}) {
  const j = []
  const add = (by, body) => j.push({ seq: j.length + 1, at: new Date(T0 + j.length * 60_000).toISOString(), by, ...body })
  add('dpm', { kind: 'start', ws: 'w', task, repo: o.repo ?? 'app', n: o.n ?? 1, method: o.method ?? 'pr', delivered: { commit: TIP, tree: TREE0 } })
  add('dpm', { kind: 'source', source: {
    id: `turn:${task}`, session: 'e1', kind: 'turn', base: TIP, baseTree: TREE0, head: 'h1', tree: TREE1,
    commit: { subject: 'Fix sum()' }, at: new Date(T0).toISOString()
  } })
  const config = { ...cfg({ deliver: true, autoMerge: true, requires: { review: false, approve: true } }), exists: true }
  const facts = { quiet: true, head: 'h1', tree: TREE1, configs: { e1: config }, rpmEnabled: { e1: false }, queueHead: false, now: T0 + 3_600_000 }
  return { j, add, facts, view: () => m.deliveryView(j, facts, (id) => SESSIONS[id]?.title) }
}

/** The same delivery carried through commit, push and PR to green checks. */
function prDelivery(task = 't', o = {}) {
  const d = delivery(task, o)
  d.add('you', { kind: 'approve', head: 'h1', tree: TREE1 })
  d.add('dpm', { kind: 'step', step: 1, what: 'commit', key: 'app:1:1', chain: [`turn:${task}`] })
  d.add('dpm', { kind: 'committed', step: 1, commits: [{ sha: SHA1, tree: TREE1, source: `turn:${task}` }], config: cfg({ deliver: true, autoMerge: true, requires: { review: false, approve: true } }) })
  if ((o.method ?? 'pr') === 'pr') {
    d.add('dpm', { kind: 'step', step: 2, what: 'push', key: 'app:1:2' })
    d.add('dpm', { kind: 'pushed', step: 2, sha: SHA1 })
    d.add('dpm', { kind: 'step', step: 3, what: 'open-pr', key: 'app:1:3' })
    d.add('dpm', { kind: 'pr', step: 3, number: 12, url: 'https://github.com/o/app/pull/12' })
    d.add('forge', { kind: 'poll', facts: { state: 'open', head: SHA1, mergeable: 'clean', checks: 'green', failed: [], review: 'none' } })
  }
  d.facts.head = SHA1
  return d
}

// --- status marks and the scope's tone --------------------------------------------------

test('the status mark: yellow when it wants you, red when a step failed, blue while waiting on others, green while it works', () => {
  const d = delivery()
  const mark = () => { const v = d.view(); return m.statusMark(v.status, { method: v.state.method, pr: v.pr, ended: v.state.ended, called: v.state.called }) }
  assert.deepEqual(mark(), { tone: 'yellow', short: 'approve', pulse: false, hollow: false })
  d.facts.quiet = false
  // busy: the agent is in a turn — the delivery goes on by itself after it, so blue, not green.
  assert.deepEqual(mark(), { tone: 'accent', short: 'agent working', pulse: false, hollow: false })
  d.facts.quiet = true
  d.add('you', { kind: 'command', cmd: 'pause' })
  assert.deepEqual(mark(), { tone: 'faint', short: 'paused', pulse: false, hollow: true })
  d.add('you', { kind: 'command', cmd: 'resume' })
  d.add('dpm', { kind: 'call', why: 'git-failed', detail: 'boom' })
  assert.deepEqual(mark(), { tone: 'red', short: 'needs you', pulse: false, hollow: false })
  d.add('you', { kind: 'command', cmd: 'retry' })
  d.add('dpm', { kind: 'call', why: 'uncovered' })
  assert.equal(mark().tone, 'yellow')
  d.add('dpm', { kind: 'end', why: 'stopped' })
  assert.deepEqual(mark(), { tone: 'faint', short: 'stopped', pulse: false, hollow: true })

  const p = prDelivery()
  const pmark = () => { const v = p.view(); return m.statusMark(v.status, { method: 'pr', pr: v.pr, ended: v.state.ended, called: v.state.called }) }
  // Green, clean, auto-merge, not the queue's head: waiting its turn.
  assert.deepEqual(pmark(), { tone: 'accent', short: 'queued', pulse: false, hollow: false })
  p.facts.queueHead = true
  assert.equal(pmark().short, 'delivering') // merge
  p.add('dpm', { kind: 'step', step: 4, what: 'merge', key: 'app:1:4' })
  assert.deepEqual(pmark(), { tone: 'green', short: 'delivering', pulse: true, hollow: false })
  p.add('dpm', { kind: 'merged', step: 4, sha: '2'.repeat(40) })
  p.add('dpm', { kind: 'step', step: 5, what: 'reset', key: 'app:1:5' })
  p.add('dpm', { kind: 'reset', step: 5, commit: '2'.repeat(40) })
  p.add('dpm', { kind: 'end', why: 'merged' })
  assert.deepEqual(pmark(), { tone: 'green', short: 'merged', pulse: false, hollow: true })
})

test('without auto-merge a ready PR waits for you: «PR #12 ready», yellow', () => {
  const p = prDelivery()
  p.facts.configs.e1 = { ...cfg({ deliver: true, requires: { review: false, approve: true } }), exists: true }
  p.j.splice(4, 1, { ...p.j[4], config: cfg({ deliver: true, requires: { review: false, approve: true } }) })
  const v = p.view()
  assert.equal(v.status.next.why, 'ready')
  assert.deepEqual(m.statusMark(v.status, { method: 'pr', pr: v.pr }), { tone: 'yellow', short: 'PR #12 ready', pulse: false, hollow: false })
  const l = delivery('t', { method: 'local' })
  l.add('you', { kind: 'approve', head: 'h1', tree: TREE1 })
  l.add('dpm', { kind: 'step', step: 1, what: 'commit', key: 'app:1:1', chain: ['turn:t'] })
  l.add('dpm', { kind: 'committed', step: 1, commits: [{ sha: SHA1, tree: TREE1, source: 'turn:t' }], config: cfg({ deliver: true, requires: { review: false, approve: true } }) })
  l.facts.head = SHA1
  const lv = l.view()
  assert.equal(m.statusMark(lv.status, { method: 'local' }).short, 'ready')
})

test('the scope row reads a unit by its mark: the most urgent first, then by repo', () => {
  const units = [
    m.unitView(prDelivery('t').view()),
    m.unitView(delivery('t', { repo: 'docs' }).view())
  ]
  assert.deepEqual(units.map((u) => m.unitTone(u)), ['accent', 'yellow'])
  assert.deepEqual(m.byUrgency(units).map((u) => u.repo), ['docs', 'app'])
})

// --- the plan ----------------------------------------------------------------------------

const plan = (stages) => stages.map((s) => `${s.id}:${s.state}${s.tone ? `/${s.tone}` : ''}${s.note ? `(${s.note})` : ''}`).join(' ')

test('the plan before any delivery: every stage the settings call for, standing at the change', () => {
  assert.equal(plan(m.deliveryPlan(cfg(), 'pr')), 'change:now/faint(waiting) review:next approve:next commit:next push:next pr:next checks:next merge:next')
  const stages = m.deliveryPlan(cfg({ requires: { review: false, approve: true }, autoMerge: true, draft: true }), 'pr')
  assert.deepEqual(stages.map((s) => s.label), ['Change', 'Approval', 'Commit', 'Push', 'Draft PR', 'CI', 'Merge'])
  // Auto-merge off: the last stage is yours.
  assert.equal(m.deliveryPlan(cfg(), 'pr').at(-1).label, 'You merge')
  // A local repo has no push, PR or CI.
  assert.deepEqual(m.deliveryPlan(cfg({ requires: { review: false, approve: false } }), 'local').map((s) => s.id), ['change', 'commit', 'merge'])
})

test('the plan of a delivery: done behind it, now where it stands in its status colour, next ahead', () => {
  const d = delivery()
  const c = cfg({ requires: { review: false, approve: true }, autoMerge: true })
  assert.equal(plan(m.deliveryPlan(c, 'pr', d.view())), 'change:done approve:now/yellow commit:next push:next pr:next checks:next merge:next')
  d.facts.quiet = false
  assert.equal(plan(m.deliveryPlan(c, 'pr', d.view())), 'change:now/accent approve:next commit:next push:next pr:next checks:next merge:next')
  d.facts.quiet = true

  const p = prDelivery()
  // Green, auto-merge, not the queue's head: waiting in the queue at the merge.
  assert.equal(plan(m.deliveryPlan(c, 'pr', p.view())), 'change:done approve:done commit:done(1) push:done pr:done(#12) checks:done(green) merge:now/accent')
  // A new change after the PR opened: the loop goes back to the change; the PR stays done.
  p.facts.tree = 'c'.repeat(40)
  p.facts.quiet = false
  assert.equal(plan(m.deliveryPlan(c, 'pr', p.view())), 'change:now/accent approve:next commit:next(1) push:next pr:done(#12) checks:next(green) merge:next')
  p.facts.tree = TREE1
  p.facts.quiet = true
  // A failed push calls you at the push, red.
  p.add('dpm', { kind: 'step', step: 4, what: 'push', key: 'app:1:4' })
  p.add('dpm', { kind: 'fail', step: 4, reason: 'git', detail: 'denied' })
  p.add('dpm', { kind: 'call', why: 'git-failed', detail: 'denied' })
  assert.match(plan(m.deliveryPlan(c, 'pr', p.view())), / push:now\/red /)
  p.add('you', { kind: 'command', cmd: 'retry' })
  // Merged: every stage done, nothing now.
  p.add('dpm', { kind: 'step', step: 5, what: 'merge', key: 'app:1:5' })
  p.add('dpm', { kind: 'merged', step: 5, sha: '2'.repeat(40) })
  p.add('dpm', { kind: 'step', step: 6, what: 'reset', key: 'app:1:6' })
  p.add('dpm', { kind: 'reset', step: 6, commit: '2'.repeat(40) })
  p.add('dpm', { kind: 'end', why: 'merged' })
  assert.ok(m.deliveryPlan(c, 'pr', p.view()).every((s) => s.state === 'done'))
})

test('a paused delivery stands where Resume goes on: at its gate, never past an approval it has not had (review F2)', () => {
  const c = cfg({ requires: { review: false, approve: true } })
  const d = delivery()
  d.add('you', { kind: 'command', cmd: 'pause' })
  assert.equal(plan(m.deliveryPlan(c, 'pr', d.view())), 'change:done approve:now/faint commit:next push:next pr:next checks:next merge:next')
  // Review required and not had: paused at the review, the approval ahead.
  d.facts.configs.e1 = { ...cfg({ deliver: true, requires: { review: true, approve: true } }), exists: true }
  assert.equal(plan(m.deliveryPlan(cfg(), 'pr', d.view())), 'change:done review:now/faint approve:next commit:next push:next pr:next checks:next merge:next')
  // A later round of uncommitted changes after the PR opened: at its gate too, the PR still done.
  const p = prDelivery()
  p.add('dpm', { kind: 'source', source: {
    id: 'turn:t2', session: 'e1', kind: 'turn', base: SHA1, baseTree: TREE1, head: 'h2', tree: 'c'.repeat(40),
    commit: { subject: 'Fix sum() again' }, at: new Date(T0).toISOString()
  } })
  p.facts.tree = 'c'.repeat(40)
  p.add('you', { kind: 'command', cmd: 'pause' })
  assert.equal(plan(m.deliveryPlan(cfg({ requires: { review: false, approve: true } }), 'pr', p.view())), 'change:done approve:now/faint commit:next(1) push:next pr:done(#12) checks:next(green) merge:next')
  // Nothing undelivered: the first step not taken for tip.
  const q = prDelivery()
  q.add('you', { kind: 'command', cmd: 'pause' })
  assert.match(plan(m.deliveryPlan(cfg({ requires: { review: false, approve: true } }), 'pr', q.view())), / merge:now\/faint$/)
})

test('a later change passes the gates of now, not the last commit\'s: a newly required approval shows (review F3)', () => {
  // Committed and opened with approval only; then review is required too, and the executor changes the tree again.
  const p = prDelivery()
  p.facts.configs.e1 = { ...cfg({ deliver: true, autoMerge: true, requires: { review: true, approve: true } }), exists: true }
  p.add('dpm', { kind: 'source', source: {
    id: 'turn:t3', session: 'e1', kind: 'turn', base: SHA1, baseTree: TREE1, head: 'h3', tree: 'd'.repeat(40),
    commit: { subject: 'More' }, at: new Date(T0).toISOString()
  } })
  p.facts.tree = 'd'.repeat(40)
  const v = p.view()
  assert.equal(v.status.next.why, 'needs-review')
  const committed = v.state.config
  assert.equal(committed.requires.review, false)
  // From the settings of now:
  assert.equal(plan(m.deliveryPlan(committed, 'pr', v, { review: true, approve: true })),
    'change:done review:now/accent approve:next commit:next(1) push:next pr:done(#12) checks:next(green) merge:next')
  // Without them, coverage's reason still puts the gate in the plan.
  assert.match(plan(m.deliveryPlan(committed, 'pr', v)), /^change:done review:now\/accent approve:next commit:next/)
  // Once nothing is undelivered, the committed gates rule again.
  p.facts.tree = TREE1
  assert.equal(plan(m.deliveryPlan(committed, 'pr', p.view(), { review: true, approve: true })),
    'change:done approve:done commit:done(1) push:done pr:done(#12) checks:done(green) merge:now/accent')
})

test('a stopped delivery shows only what it got through', () => {
  const d = delivery()
  d.add('dpm', { kind: 'end', why: 'stopped' })
  assert.equal(plan(m.deliveryPlan(cfg(), 'pr', d.view())), 'change:done review:next approve:next commit:next push:next pr:next checks:next merge:next')
})

test('the plan settings: the strictest of the writers that deliver, of all writers when none does, else the defaults', () => {
  assert.deepEqual(m.planConfig([]), DEF)
  const on = cfg({ deliver: true, requires: { review: false, approve: false } })
  const off = cfg({ deliver: false, requires: { review: true, approve: true } })
  assert.deepEqual(m.planConfig([on, off]).requires, { review: false, approve: false })
  assert.deepEqual(m.planConfig([off]).requires, { review: true, approve: true })
})

test('the Delivery tab badge counts the deliveries that wait for you; red wins its colour', () => {
  assert.deepEqual(m.waitingCount([delivery().view(), prDelivery('t', { repo: 'docs' }).view()]), { n: 1, tone: 'yellow' })
  const d = delivery()
  d.add('dpm', { kind: 'call', why: 'forge-failed' })
  assert.deepEqual(m.waitingCount([d.view(), delivery('t', { repo: 'docs' }).view()]), { n: 2, tone: 'red' })
  assert.deepEqual(m.waitingCount([]), { n: 0, tone: undefined })
})

// --- the commands --------------------------------------------------------------------------

test('the commands mirror Dpm.command: Pause or Resume, Retry when called, Adopt not while a step runs, Stop', () => {
  const d = delivery()
  const cmds = () => m.commandsFor(d.view().state).map((c) => `${c.cmd}${c.disabled ? '(disabled)' : ''}`)
  assert.deepEqual(cmds(), ['pause', 'adopt', 'stop'])
  d.add('you', { kind: 'command', cmd: 'pause' })
  assert.deepEqual(cmds(), ['resume', 'adopt', 'stop'])
  d.add('you', { kind: 'command', cmd: 'resume' })
  d.add('dpm', { kind: 'call', why: 'external', remote: SHA1 })
  assert.deepEqual(cmds(), ['resume', 'retry', 'adopt', 'stop'])
  assert.match(m.commandsFor(d.view().state).find((c) => c.cmd === 'retry').title, /^Push over the branch/)
  d.add('you', { kind: 'command', cmd: 'retry' })
  d.add('dpm', { kind: 'step', step: 1, what: 'commit', key: 'app:1:1', chain: ['turn:t'] })
  assert.deepEqual(cmds(), ['pause', 'adopt(disabled)', 'stop'])
  // Stop and Adopt ask first; the others do not.
  const all = m.commandsFor(d.view().state)
  assert.match(all.find((c) => c.cmd === 'stop').confirm, /^Stop delivery 1 of app\?/)
  assert.match(all.find((c) => c.cmd === 'adopt').confirm, /never merged by the queue/)
  assert.equal(all.find((c) => c.cmd === 'pause').confirm, undefined)
  // §16 R7: Adopt only when the clone's HEAD is not tip.
  assert.equal(m.commandsFor(d.view().state, d.view().state.tip.commit).some((c) => c.cmd === 'adopt'), false)
  d.add('dpm', { kind: 'end', why: 'stopped' })
  assert.deepEqual(cmds(), [])
})

// --- the journal timeline ---------------------------------------------------------------------

test('the journal in words: every entry kind, names for sessions, the comment after', () => {
  const names = (id) => SESSIONS[id]?.title ?? id
  const e = (body, extra = {}) => m.entryText({ seq: 1, at: new Date(T0).toISOString(), by: 'dpm', ...extra, ...body }, names)
  const lines = [
    e({ kind: 'start', ws: 'w', task: 't', repo: 'app', n: 2, method: 'local', delivered: { commit: TIP, tree: TREE0 } }),
    e({ kind: 'source', source: { id: 'mark:e1:3', session: 'e1', kind: 'mark', base: TIP, baseTree: TREE0, head: 'h', tree: TREE1, commit: { subject: 'Add x' }, at: '' } }),
    e({ kind: 'source', source: { id: 'turn:u', session: 'gone', kind: 'turn', base: TIP, baseTree: TREE0, head: 'h', tree: TREE1, at: '' } }),
    e({ kind: 'approve', head: 'h', tree: TREE1 }),
    e({ kind: 'unapprove' }, { comment: 'the working tree changed' }),
    e({ kind: 'step', step: 3, what: 'fix', key: 'k', why: 'conflict' }),
    e({ kind: 'step', step: 1, what: 'commit', key: 'k', chain: ['a', 'b'] }),
    e({ kind: 'committed', step: 1, commits: [{ sha: SHA1, tree: TREE1, source: 'a' }], config: cfg() }),
    e({ kind: 'pushed', step: 2, sha: SHA1 }),
    e({ kind: 'pr', step: 3, number: 12, url: 'u' }),
    e({ kind: 'poll', facts: { state: 'open', head: SHA1, mergeable: 'behind', checks: 'red', failed: [{ name: 'build' }, { name: 'test' }], review: 'required' } }),
    e({ kind: 'poll', facts: { state: 'merged', head: SHA1, mergeable: 'unknown', checks: 'green', failed: [], review: 'none', mergeCommit: '2'.repeat(40) } }),
    e({ kind: 'rerun', step: 4, head: SHA1, runs: [7, 8] }),
    e({ kind: 'fix', step: 5, why: 'ci', to: 'e1', key: 'k', attempt: 2 }),
    e({ kind: 'fix', step: 5, why: 'conflict', to: 'd9', drafted: true, key: 'k', attempt: 1 }),
    e({ kind: 'answer', key: 'k', outcome: 'changes' }),
    e({ kind: 'updated', step: 6, sha: SHA1, tree: TREE1 }),
    e({ kind: 'merged', step: 7, sha: SHA1 }),
    e({ kind: 'reset', step: 8, commit: SHA1 }),
    e({ kind: 'fail', step: 2, reason: 'git', detail: 'rejected' }),
    e({ kind: 'call', why: 'fix-limit', detail: '3 of 3' }),
    e({ kind: 'command', cmd: 'pause' }),
    e({ kind: 'command', cmd: 'adopt', adopt: { commit: SHA1, tree: TREE1 } }),
    e({ kind: 'end', why: 'merged' })
  ]
  assert.deepEqual(lines, [
    'delivery 2 opened from c0ffee0 (local repo)',
    'reviewed change of Fix sum(): Add x',
    'change of gone (no commit text)',
    'approved the tree bbbbbbb',
    'approval withdrawn · the working tree changed',
    'step 3: fix (conflict)',
    'step 1: commit 2 changes',
    'committed 1 change → 1111111',
    'pushed 1111111',
    'opened PR #12',
    'PR: checks red (build, test) · behind · review required',
    'PR merged as 2222222',
    'reran the failed jobs of 2 runs',
    'CI fix sent to Fix sum() (attempt 2)',
    'conflict fix drafted as d9 (attempt 1)',
    'fix answered: changes',
    'updated from the default branch → 1111111',
    'merged as 1111111',
    'clone reset to 1111111',
    'step 2 failed (git): rejected',
    'needs you: fixes ran out: 3 of 3 — Retry gives new attempts, or fix it in a session yourself',
    'pause',
    'adopt 1111111',
    'ended: merged'
  ])
  assert.equal(m.entryTone({ kind: 'call', why: 'forge-failed' }), 'red')
  assert.equal(m.entryTone({ kind: 'call', why: 'uncovered' }), 'yellow')
  assert.equal(m.entryTone({ kind: 'fail', reason: 'not-quiet' }), undefined)
  assert.equal(m.entryTone({ kind: 'fail', reason: 'forge' }), 'red')
  assert.equal(m.entryTone({ kind: 'end', why: 'merged' }), 'green')
  const now = new Date(2026, 11, 1, 15, 0)
  assert.equal(m.entryTime(new Date(2026, 11, 1, 9, 5).toISOString(), now), '09:05')
  assert.equal(m.entryTime(new Date(2026, 10, 30, 23, 59).toISOString(), now), '2026-11-30 23:59')
  assert.equal(m.entryTime('nonsense', now), '')
})

// --- the task pane's card -----------------------------------------------------------------------

test('the card: status line, PR link, checks, commands, and the journal behind its toggle', () => {
  const { host, calls } = fakeHost()
  const v = prDelivery().view()
  const card = (o = {}) => render(h(m.DeliveryCardView, { ws: 'w', task: 't', view: v, busy: false, error: '', onCommand: () => {}, ...o }), host)
  const html = card()
  const t = text(html)
  assert.match(t, /app #1 ready · waiting in the merge queue/)
  assert.match(html, /<button type="button" class="btn-link rpm-link mono" title="https:\/\/github.com\/o\/app\/pull\/12">PR #12<\/button>/)
  assert.match(html, /<span class="green">checks green<\/span>/)
  assert.match(t, /1 commit · auto-merge/)
  for (const label of ['Pause', 'Stop']) assert.match(html, new RegExp(`>${label}</button>`))
  assert.doesNotMatch(html, />Retry</)
  // §16 R7: the clone's HEAD is tip — Adopt would do nothing, so it is not offered.
  assert.doesNotMatch(html, />Adopt</)
  // Nothing undelivered: no Approve row; the journal folded.
  assert.doesNotMatch(html, /dpm-approve/)
  assert.match(html, /aria-expanded="false">▾ journal · 10 entries</)
  assert.doesNotMatch(html, /dpm-journal-entry/)
  // Busy: every command disabled; an error is shown.
  assert.equal((card({ busy: true }).match(/class="btn btn-xs[^"]*" disabled=""/g) ?? []).length, 2)
  assert.match(card({ error: 'The delivery is already paused.' }), /class="error dpm-error">The delivery is already paused\.</)
  assert.equal(calls.length, 0)
})

test('the card with something to approve carries the Approve row; a local repo says it has no PR', () => {
  const d = delivery('t', { method: 'local' })
  const html = render(h(m.DeliveryCardView, { ws: 'w', task: 't', view: d.view(), busy: false, error: '', onCommand: () => {} }))
  assert.match(html, /<span class="tag mono">local<\/span>/)
  assert.match(text(html), /no PR: a gurt-local repo/)
  assert.match(html, /class="dpm-approve" data-repo="app"/)
  assert.match(html, /dot dot-yellow/)
})

test('the card in the Delivery mode names its scope, which opens the scope', () => {
  const html = render(h(m.DeliveryCardView, { ws: 'w', task: 't', view: prDelivery().view(), showScope: true, busy: false, error: '', onCommand: () => {} }))
  assert.match(html, /<button type="button" class="btn-link dpm-scope" title="Open the scope">t<\/button>/)
})

// --- the merge queue ----------------------------------------------------------------------------

test('the queues per repo: items in order with their delivery, stale items, the other open deliveries', () => {
  const a = m.unitView(prDelivery('a').view())
  const b = m.unitView(prDelivery('b#2').view())
  const c = m.unitView(delivery('c').view())
  const docs = m.unitView(delivery('d', { repo: 'docs' }).view())
  const q = m.queueView('w', { app: { order: ['b#2#1', 'a#1', 'gone#3'], paused: true } }, [a, b, c, docs])
  const repos = m.repoQueues(q)
  assert.deepEqual(repos.map((r) => r.repo), ['app', 'docs'])
  const [app, d] = repos
  assert.equal(app.paused, true)
  assert.deepEqual(app.queued.map((x) => [x.item, x.task, x.n, x.unit?.task]), [['b#2#1', 'b#2', 1, 'b#2'], ['a#1', 'a', 1, 'a'], ['gone#3', 'gone', 3, undefined]])
  assert.deepEqual(app.others.map((u) => u.task), ['c'])
  assert.deepEqual([d.paused, d.queued, d.others.map((u) => u.task)], [false, [], ['d']])
  assert.deepEqual(m.repoQueues(undefined), [])
  assert.deepEqual(m.parseItem('x#y#4'), { task: 'x#y', n: 4 })
  assert.equal(m.parseItem('#4'), undefined)
  assert.equal(m.parseItem('t#0'), undefined)
  assert.equal(m.parseItem('t'), undefined)
})

test('a repo\'s queue: move up/down at the ends disabled, pause or resume, the selected delivery marked', () => {
  const a = m.unitView(prDelivery('a').view())
  const b = m.unitView(prDelivery('b').view())
  const [app] = m.repoQueues(m.queueView('w', { app: { order: ['a#1', 'b#1'], paused: false } }, [a, b]))
  const moves = []
  const pauses = []
  let tree
  const Capture = () => {
    tree = m.RepoQueueView({ ws: 'w', queue: app, busy: false, selected: { ws: 'w', task: 'b', repo: 'app' }, onSelect: () => {}, onMove: (...x) => moves.push(x), onPause: (p) => pauses.push(p) })
    return null
  }
  render(h(Capture))
  const html = render(h(m.RepoQueueView, { ws: 'w', queue: app, busy: false, selected: { ws: 'w', task: 'b', repo: 'app' }, onSelect: () => {}, onMove: () => {}, onPause: () => {} }))
  assert.match(html, /<button type="button" class="btn btn-xs" disabled="" title="Move up" aria-label="Move a#1 up">↑<\/button>/)
  assert.match(html, /<button type="button" class="btn btn-xs" title="Move down" aria-label="Move a#1 down">↓<\/button>/)
  assert.match(html, /<button type="button" class="btn btn-xs" title="Move up" aria-label="Move b#1 up">↑<\/button>/)
  assert.match(html, /disabled="" title="Move down" aria-label="Move b#1 down"/)
  assert.match(html, /class="btn-link dpm-scope active" aria-current="true">b</)
  assert.match(html, />Pause queue</)
  assert.match(text(html), /1\. .*a #1 PR #12 ready · waiting in the merge queue/)
  // Click: b up to 0; pause.
  const buttons = []
  const walk = (n) => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) return n.forEach(walk)
    if (n.type === 'button') buttons.push(n)
    walk(n.props?.children)
  }
  walk(tree)
  buttons.find((x) => x.props['aria-label'] === 'Move b#1 up').props.onClick()
  buttons.find((x) => x.props.children === 'Pause queue').props.onClick()
  assert.deepEqual(moves, [['b#1', -1]])
  assert.deepEqual(pauses, [true])
  const paused = render(h(m.RepoQueueView, { ws: 'w', queue: { ...app, paused: true }, busy: false, selected: null, onSelect: () => {}, onMove: () => {}, onPause: () => {} }))
  assert.match(paused, />Resume queue</)
  assert.match(text(paused), /merge queue paused/)
  const empty = render(h(m.RepoQueueView, { ws: 'w', queue: { repo: 'docs', paused: false, queued: [], others: [] }, busy: false, selected: null, onSelect: () => {}, onMove: () => {}, onPause: () => {} }))
  assert.doesNotMatch(text(empty), /the queue is empty/)
})

// --- review of T14 ----------------------------------------------------------------------------------

test('F1 · a command names the delivery it was chosen for', () => {
  const v = prDelivery('t', { n: 3 }).view()
  assert.deepEqual(m.commandArgs('w', 't', v, 'stop'), ['w', 't', 'app', 'stop', undefined, 3])
})

test('F2 · the selection belongs to its workspace: the same scope and repo elsewhere is not selected', () => {
  const sel = { ws: 'A', task: 'fix-login', repo: 'app' }
  assert.equal(m.selectionIn(sel, 'A'), sel)
  assert.equal(m.selectionIn(sel, 'B'), null)
  assert.equal(m.selectionIn(null, 'A'), null)
  assert.equal(m.selectionIn(sel, null), null)
  // A queue row of workspace B with the same scope and repo is not marked.
  const u = m.unitView(prDelivery('fix-login').view())
  const [app] = m.repoQueues(m.queueView('w', { app: { order: ['fix-login#1'], paused: false } }, [u]))
  const html = (ws) => render(h(m.RepoQueueView, { ws, queue: app, busy: false, selected: sel, onSelect: () => {}, onMove: () => {}, onPause: () => {} }))
  assert.doesNotMatch(html('B'), /dpm-scope active/)
  assert.match(html('A'), /dpm-scope active/)
})

test('the Delivery views list only repos with something in them: a queued item or an open delivery', () => {
  assert.deepEqual(m.busyRepoQueues(m.queueView('w', {}, [])), [])
  assert.deepEqual(m.busyRepoQueues(undefined), [])
  const u = m.unitView(prDelivery('fix-login').view())
  const q = m.queueView('w', { docs: { order: [], paused: false }, site: { order: [], paused: true } }, [u])
  assert.deepEqual(m.busyRepoQueues(q).map((r) => r.repo), ['app'], 'an empty queue is left out, paused or not')
})

test('F6 · an arrow asks main for a relative move; main resolves it in its own write (dpm-main)', () => {
  const r = { repo: 'app', queued: ['A#1', 'B#1', 'C#1'].map((item) => ({ item })) }
  assert.deepEqual(m.moveArgs('w', r, 'B#1', 1), ['w', 'app', 'B#1', 2, 1])
  assert.deepEqual(m.moveArgs('w', r, 'A#1', -1), ['w', 'app', 'A#1', 0, -1])
})

test('F9 · a failed read keeps its own key\'s value, never the previous key\'s', () => {
  const a = { key: 'queue:A', loaded: true, value: { ws: 'A' }, error: undefined }
  assert.deepEqual(m.failedRead(a, 'queue:B', undefined, 'boom'), { key: 'queue:B', loaded: true, value: undefined, error: 'boom' })
  assert.deepEqual(m.failedRead(a, 'queue:A', undefined, 'boom'), { key: 'queue:A', loaded: true, value: { ws: 'A' }, error: 'boom' })
})

test('F7 · a stale queue item is not selectable, and never marked beside the open delivery', () => {
  const open2 = m.unitView(delivery('t', { n: 2 }).view())
  const [app] = m.repoQueues(m.queueView('w', { app: { order: ['t#1'], paused: false } }, [open2]))
  assert.equal(app.queued[0].unit, undefined)
  assert.deepEqual(app.others.map((u) => u.n), [2])
  const html = render(h(m.RepoQueueView, { ws: 'w', queue: app, busy: false, selected: { ws: 'w', task: 't', repo: 'app' }, onSelect: () => {}, onMove: () => {}, onPause: () => {} }))
  assert.match(html, /<span class="dim dpm-scope">t<\/span><span class="faint mono">#1<\/span>/)
  assert.equal((html.match(/aria-current="true"/g) ?? []).length, 1)
  assert.match(html, /aria-current="true">t<\/button><span class="faint mono">#2</)
})

test('F10 · a card is keyed by its delivery: another selection, or the next delivery, is a new card', () => {
  const a = prDelivery('a').view()
  const b = prDelivery('b').view()
  const a2 = prDelivery('a', { n: 2 }).view()
  const keys = [m.cardKey('w', 'a', a), m.cardKey('w', 'b', b), m.cardKey('w', 'a', a2), m.cardKey('v', 'a', a)]
  assert.equal(new Set(keys).size, 4)
  assert.equal(m.cardKey('w', 'a', a), m.cardKey('w', 'a', prDelivery('a').view()))
})

test('F11 · the selected delivery: its card, or why there is none', () => {
  const sel = { ws: 'w', task: 't', repo: 'app' }
  const show = (o) => text(render(h(m.SelectedDeliveryView, { ws: 'w', selected: sel, loaded: true, view: undefined, error: undefined, ...o })))
  assert.match(show({ error: 'no such scope' }), /t · app: no such scope/)
  assert.match(show({}), /t · app: no delivery to show/)
  assert.match(show({ loaded: false }), /Reading the delivery of t · app…/)
  assert.match(show({ view: prDelivery().view() }), /ready · waiting in the merge queue/)
})

test('F12 · Adopt says what follows: a push with a lease for a PR, no push for a gurt-local repo', () => {
  const adopt = (method) => m.commandsFor(delivery('t', { method }).view().state).find((c) => c.cmd === 'adopt').confirm
  assert.match(adopt('pr'), /is pushed as it is, over the remote branch with a lease\. .*merge it on the forge\.$/)
  assert.match(adopt('local'), /Nothing is pushed: a gurt-local repo has no remote branch\. .*Merge into main\.$/)
  assert.doesNotMatch(adopt('local'), /pushed as it is/)
})
