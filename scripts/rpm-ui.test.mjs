// rpm/ui: the Review tab (t4v1 task 11; t2v3 A, B; t3v2 §3.2, §3.3).
//
//   - before the first run the tab is the settings (A): every field with its
//     text behind the "i", the reviewer through the app's ReviewerFields;
//   - on a run that calls you (run в of t1v6 §7): the status line and its
//     buttons, the run picker, the quick filters with counts and "waiting for
//     you" on, the table, the folds, the badge;
//   - the status line of t2v3 B for every phase; filters and column sort.
//
//   node scripts/rpm-ui.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-rpm-ui-'))
const outfile = path.join(dir, 'ui.mjs')
const src = (p) => JSON.stringify(path.join(ROOT, p))
await bundle({
  stdin: {
    contents: `
      export * from ${src('src/rpm/ui/index.ts')}
      export { ReviewTabView } from ${src('src/rpm/ui/ReviewTab.tsx')}
      export { entryLine, inFilter, publishLine, sortFindings, startedAs, STATUS_BUTTON } from ${src('src/rpm/ui/labels.ts')}
      export { saveProblem, settleReviewEntry, trackStore } from ${src('src/rpm/ui/Entry.tsx')}
      export { fold, view, DEFAULT_CONFIG, findingsMarkdown } from ${src('src/rpm/core/index.ts')}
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
after(() => fs.rmSync(dir, { recursive: true, force: true }))
const h = m.createElement

const CFG = { ...m.DEFAULT_CONFIG, enabled: true, reviewer: { agent: 'codex', options: { model: 'sol-6.1' } } }

function fakeHost() {
  const calls = []
  const rec = (name) => async (...args) => { calls.push([name, ...args]) }
  return {
    calls,
    host: {
      api: {
        rpmRuns: async () => [], rpmState: async () => undefined, rpmConfig: async () => CFG,
        rpmSetConfig: rec('rpmSetConfig'), rpmVerdict: rec('rpmVerdict'), rpmSeverity: rec('rpmSeverity'),
        rpmNote: rec('rpmNote'), rpmCommand: rec('rpmCommand'), onRpm: () => () => {}
      },
      openFile: () => {}, openChat: () => {}, confirm: async () => true,
      reviewerProblem: (agent) => (agent === 'pi' ? "Pi does not receive gurt's tools" : agent ? undefined : 'Pick a reviewer client first.'),
      InfoDot: ({ text }) => h('span', { className: 'info-dot', 'data-info': text }),
      ReviewerFields: ({ value, info, problem }) => h('div', { className: 'reviewer-fields', 'data-info': info, 'data-problem': problem ?? '' }, `reviewer ${value.agent}`)
    }
  }
}

const render = (el, host = fakeHost().host) => m.renderToStaticMarkup(h(m.RpmHostProvider, { host }, el))
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ')

/** Run в of t1v6 §7 up to the call: F1 can't (yours), F2 fixed (the reviewer's). */
function runV() {
  const j = []
  const push = (by, body) => j.push({ seq: j.length + 1, at: `2026-11-24T10:${String(j.length).padStart(2, '0')}:00Z`, by, ...body })
  const green = (step, tree) => ({ kind: 'check', step, tree, ok: true, runs: [{ repo: 'app', command: 'npm test', code: 0, ms: 9, tail: ['ok'] }] })
  push('rpm', { kind: 'start', executor: 'e1', run: 1, turnId: 'u0', base: [{ repo: 'app', commit: 'c0' }], config: CFG })
  push('rpm', { kind: 'step', step: 1, what: 'check', rule: '2', tree: 'T0', key: 'e1:1:1' })
  push('check', green(1, 'T0'))
  push('rpm', { kind: 'step', step: 2, what: 'review', rule: '6', tree: 'T0', full: true, items: [], key: 'e1:1:2' })
  push('reviewer', { kind: 'review', step: 2, tree: 'T0', full: true, verify: [], findings: [
    { id: 'F1', severity: 'major', file: 'app/src/store.ts', line: 17, claim: 'Two saves in a row race', scenario: 'save twice within 50 ms' },
    { id: 'F2', severity: 'major', claim: 'No test for the fix', scenario: 'revert keeps the suite green' }
  ] })
  push('rpm', { kind: 'step', step: 3, what: 'executor', rule: '9', tree: 'T0', items: ['F1', 'F2'], key: 'e1:1:3' })
  push('executor', { kind: 'turn', step: 3, turnId: 't3', origin: 'rpm', tree: 'T1', outcome: 'changes', replies: [
    { id: 'F1', act: 'cant', comment: 'Needs a schema migration.' },
    { id: 'F2', act: 'fixed', comment: 'Done.' }
  ] })
  push('rpm', { kind: 'step', step: 4, what: 'check', rule: '2', tree: 'T1', key: 'e1:1:4' })
  push('check', green(4, 'T1'))
  push('rpm', { kind: 'call', why: 'findings' })
  return m.view(m.fold(j), j)
}

const RUNS = [
  { run: 1, startedAt: '2026-11-24T10:00:00Z', result: 'live', findings: 2, reviews: 1 }
]

test('before the first run the tab is the settings of t2v3 A', () => {
  const html = render(h(m.ReviewTabView, {
    executor: 'e1',
    data: { loaded: true, state: undefined, runs: [], config: { ...m.DEFAULT_CONFIG }, error: undefined },
    onRun: () => {}
  }))
  const t = text(html)
  for (const label of ['Review', 'Threshold', 'Attempts', 'Reviews']) assert.match(t, new RegExp(label))
  // off is on by default; major, 2, 3 are the defaults.
  assert.match(html, /chip-btn on">off</)
  assert.match(html, /chip-btn on">major</)
  assert.match(html, /chip-btn on">2</)
  assert.match(html, /chip-btn on">3</)
  // The reviewer is the app's two-step picker; the explanations sit behind the "i".
  assert.match(html, /class="reviewer-fields"/)
  assert.match(html, /data-info="After each executor turn that changes code/)
  assert.match(html, /data-info="The client the reviewer runs on/)
  assert.match(html, /data-info="How many fixes of one finding/)
  assert.doesNotMatch(html, /class="dot/)
})

test('off: the switch says so and every other setting is disabled', () => {
  const html = render(h(m.ReviewTabView, {
    executor: 'e1',
    data: { loaded: true, state: undefined, runs: [], config: { ...CFG, enabled: false }, error: undefined },
    onRun: () => {}
  }))
  assert.match(text(html), /Review is off/)
  // The switch stays live; what it governs sits in disabled fieldsets.
  const [before, reviewer, rest] = html.split('<fieldset')
  assert.match(before, /chip-btn on">off</)
  assert.match(reviewer, /^ class="rpm-fields" disabled=""/)
  assert.match(reviewer, /class="reviewer-fields"/)
  assert.match(rest, /^ class="rpm-fields" disabled=""/)
  assert.match(rest, /chip-btn on">major</)
  // No reviewer at all is a problem too: the picker stays open for the first pick.
  const none = render(h(m.ReviewTabView, {
    executor: 'e1',
    data: { loaded: true, state: undefined, runs: [], config: { ...m.DEFAULT_CONFIG }, error: undefined },
    onRun: () => {}
  }))
  assert.match(none.split('<fieldset')[1], /^ class="rpm-fields">/)
  // Off with a reviewer that refuses "on": the reviewer stays pickable — it is
  // the only way to turn the review on — the rest stays off.
  const stuck = render(h(m.ReviewTabView, {
    executor: 'e1',
    data: { loaded: true, state: undefined, runs: [], config: { ...m.DEFAULT_CONFIG, reviewer: { agent: 'pi', options: {} } }, error: undefined },
    onRun: () => {}
  }))
  const [, rev, others] = stuck.split('<fieldset')
  assert.match(rev, /^ class="rpm-fields">/)
  assert.match(rev, /data-problem="Pi does not receive/)
  assert.match(others, /^ class="rpm-fields" disabled=""/)
  const on = render(h(m.ReviewTabView, {
    executor: 'e1',
    data: { loaded: true, state: undefined, runs: [], config: CFG, error: undefined },
    onRun: () => {}
  }))
  assert.doesNotMatch(on, /disabled=""/)
  assert.doesNotMatch(text(on), /Review is off/)
})

test('review cannot be turned on without a reviewer that can submit a review', () => {
  const settings = (reviewer) => render(h(m.ReviewTabView, {
    executor: 'e1',
    data: { loaded: true, state: undefined, runs: [], config: { ...m.DEFAULT_CONFIG, reviewer }, error: undefined },
    onRun: () => {}
  }))
  // A client without gurt's tools (Pi): "on" is disabled and the field says why.
  let html = settings({ agent: 'pi', options: {} })
  assert.match(html, /<button type="button" class="chip-btn " disabled="" title="Pi does not receive gurt&#x27;s tools">on</)
  assert.match(html, /data-problem="Pi does not receive gurt&#x27;s tools"/)
  // None chosen yet: the same.
  assert.match(settings({ agent: '', options: {} }), /disabled="" title="Pick a reviewer client first.">on</)
  // A usable one: "on" can be pressed.
  html = settings({ agent: 'codex', options: {} })
  assert.match(html, /<button type="button" class="chip-btn ">on</)
  assert.match(html, /data-problem=""/)
})

test('a run that calls you: status, run picker, filters with counts, table, folds, badge', () => {
  const state = runV()
  assert.equal(state.status.phase, 'called')
  const html = render(h(m.ReviewTabView, {
    executor: 'e1',
    data: { loaded: true, state, runs: RUNS, config: CFG, error: undefined },
    onRun: () => {}
  }))
  const t = text(html)
  assert.match(t, /Waiting for you · 1 finding/)
  assert.match(t, /run 1 ▾/)
  assert.match(t, /reviews 1 of 3/)
  assert.match(t, /check passed/)
  // Waiting for findings: Stop only (t2v3 B).
  assert.match(html, />Stop</)
  assert.doesNotMatch(html, />Pause<|>Continue</)
  // Quick filters with counts; "waiting for you" stands by itself.
  assert.match(html, /chip-btn on">waiting for you<span class="rpm-n">1</)
  assert.match(html, />reviewer<span class="rpm-n">1</)
  assert.match(html, />all<span class="rpm-n">2</)
  // The table shows what waits for you: F1 with where, claim, state, tries.
  assert.match(t, /F1/)
  assert.match(t, /app\/src\/store\.ts:17/)
  assert.match(t, /Two saves in a row race/)
  assert.match(t, /can't/)
  assert.match(t, /0\/2/)
  assert.doesNotMatch(t, /No test for the fix/)
  assert.match(html, /class="sorted"[^>]*>severity ▾/)
  // History and Settings fold under the table.
  assert.match(t, /History .*entries/)
  assert.match(t, /Settings sol-6\.1 · major · 2 · 3/)
  assert.equal(m.badgeCount(state), 1)
})

test('the badge counts only a live call', () => {
  const state = runV()
  assert.equal(m.badgeCount(undefined), 0)
  assert.equal(m.badgeCount({ ...state, live: false }), 0)
  assert.equal(m.badgeCount({ ...state, status: { ...state.status, phase: 'paused' } }), 0)
})

test('the status line of t2v3 B, phase by phase', () => {
  const base = { live: true, config: CFG, findings: [], journal: [] }
  const line = (status) => m.statusLine({ ...base, status: { reviewsSinceYou: 0, ...status } })
  assert.deepEqual(line({ phase: 'review', review: 2, full: false, items: 3, session: 'r' }), { text: 'Reviewer R2 is checking 3 findings', buttons: ['pause', 'stop'] })
  assert.equal(line({ phase: 'executor', items: 2 }).text, 'Executor is fixing 2 findings')
  assert.equal(line({ phase: 'fix-check', try: 2, of: 3 }).text, 'Executor is fixing the check · try 2 of 3')
  assert.equal(line({ phase: 'check', repos: ['api', 'web'] }).text, 'Running check · api, web')
  assert.deepEqual(line({ phase: 'check', repos: ['api'] }).buttons, ['skip-check', 'pause', 'stop'])
  assert.equal(line({ phase: 'review', review: 2, full: false, items: 3, session: 'r', waitingPlan: '2026-11-24T15:40:00' }).text, 'Reviewer R2 waits for its plan limit · 15:40')
  const red = line({ phase: 'called', why: 'check-red', items: [] })
  assert.equal(red.text, 'Stopped · check failed 3 times in a row')
  assert.equal(red.output, true)
  assert.deepEqual(red.buttons, ['continue', 'skip-check', 'stop'])
  assert.equal(m.STATUS_BUTTON['skip-check'].cmd, 'skip-check')
  assert.deepEqual(line({ phase: 'called', why: 'budget', items: [], reviewsSinceYou: 3 }), { text: 'Waiting for you · 3 reviews without you', buttons: ['continue', 'stop'] })
  assert.deepEqual(line({ phase: 'passed', files: 4 }), { text: 'Passed', marked: 4, buttons: [] })
  assert.deepEqual(line({ phase: 'paused' }).buttons, ['resume', 'stop'])
  // Continue sends `resume`, which rpm/main accepts on a called run (rpm-engine.test.mjs, "Continue on a call").
  assert.equal(m.STATUS_BUTTON.continue.cmd, 'resume')
  assert.equal(m.STATUS_BUTTON.continue.label, 'Continue')
})

test('filters and column sort', () => {
  const state = runV()
  const ids = (xs) => xs.map((f) => f.id)
  assert.deepEqual(ids(state.findings.filter((f) => m.inFilter(f, 'you'))), ['F1'])
  assert.deepEqual(ids(state.findings.filter((f) => m.inFilter(f, 'reviewer'))), ['F2'])
  assert.deepEqual(ids(state.findings.filter((f) => m.inFilter(f, 'final'))), [])
  const nit = { ...state.findings[1], id: 'F3', severity: 'nit', tracked: false }
  const all = [nit, ...state.findings]
  assert.deepEqual(ids(m.sortFindings(all, 'severity', true)), ['F1', 'F2', 'F3'])
  assert.deepEqual(ids(m.sortFindings(all, 'severity', false)), ['F3', 'F1', 'F2'])
  assert.deepEqual(ids(m.sortFindings(all, 'id', true)), ['F3', 'F2', 'F1'])
  // "state": yours first.
  assert.deepEqual(ids(m.sortFindings(state.findings, 'state', true)), ['F1', 'F2'])
})

test('History: a review and a turn name the client, model and effort they ran on; a reviewer pick names its options', () => {
  const name = (id) => ({ codex: 'Codex', claude: 'Claude' })[id] ?? id
  const review = { seq: 5, at: 'x', by: 'reviewer', kind: 'review', step: 2, tree: 't', full: true, findings: [], verify: [], ran: { agent: 'codex', model: 'gpt-x', effort: 'high' } }
  assert.equal(m.entryLine(review, 1, name), 'R1 · Codex · gpt-x · high')
  const turn = { seq: 6, at: 'x', by: 'executor', kind: 'turn', step: 3, turnId: 'e1:2', origin: 'rpm', tree: 't', outcome: 'changes', replies: [], ran: { agent: 'claude', model: 'Opus' } }
  assert.equal(m.entryLine(turn, 1, name), 'executor changes · Claude · Opus')
  // An older journal has no `ran`: the line is as before.
  assert.equal(m.entryLine({ ...turn, ran: undefined }, 1, name), 'executor changes')
  const config = { seq: 7, at: 'x', by: 'you', kind: 'config', patch: { reviewer: { agent: 'codex', options: { model: 'gpt-x', effort: 'low' } }, reviews: 5 } }
  assert.equal(m.entryLine(config, 1, name), 'settings · reviewer Codex · gpt-x · low, reviews 5')
})

test('the Start switch (fix / review): shown for an executor with a write repo and review on; review gates Run on the reviewer', () => {
  const problem = fakeHost().host.reviewerProblem
  const review = { id: 'n1', start: 'review' }
  assert.deepEqual(m.reviewEntry({ writes: true, config: CFG, entry: review, reviewerProblem: problem }), { shown: true, review: true, problem: undefined, afterReview: 'continue' })
  assert.deepEqual(m.reviewEntry({ writes: true, config: CFG, entry: undefined, reviewerProblem: problem }), { shown: true, review: false, problem: undefined, afterReview: undefined }, 'no file = fix')
  assert.deepEqual(
    m.reviewEntry({ writes: true, config: { ...CFG, reviewer: { agent: 'pi', options: {} } }, entry: review, reviewerProblem: problem }),
    { shown: true, review: true, problem: "Pi does not receive gurt's tools", afterReview: 'continue' },
    'the run opens at once: a reviewer that cannot review blocks Run'
  )
  assert.equal(m.reviewEntry({ writes: true, config: { ...CFG, reviewer: { agent: 'pi', options: {} } }, entry: undefined, reviewerProblem: problem }).problem, undefined, 'fix: no new gate')
  // Off, or no write repo: no switch, and the stored choice does not apply.
  assert.deepEqual(m.reviewEntry({ writes: true, config: { ...CFG, enabled: false }, entry: review, reviewerProblem: problem }), { shown: false, review: false, problem: undefined, afterReview: undefined })
  assert.deepEqual(m.reviewEntry({ writes: false, config: CFG, entry: review, reviewerProblem: problem }), { shown: false, review: false, problem: undefined, afterReview: undefined })

  const html = render(h(m.EntrySwitch, { entry: { shown: true, review: true, problem: undefined }, onPick: () => {} }))
  assert.match(html, /class="seclabel">Start</)
  assert.match(html, /chip-btn ">fix<\/button><button type="button" class="chip-btn on">review</)
  assert.match(html, /data-info="Fix: the first message is the executor&#x27;s task/)
  const fix = render(h(m.EntrySwitch, { entry: { shown: true, review: false, problem: undefined }, onPick: () => {} }))
  assert.match(fix, /chip-btn on">fix</)
  const blocked = render(h(m.EntrySwitch, { entry: { shown: true, review: true, problem: 'Pick a reviewer client first.' }, onPick: () => {} }))
  assert.match(text(blocked), /Pick a reviewer client first\./)
  assert.equal(render(h(m.EntrySwitch, { entry: { shown: false, review: false, problem: undefined }, onPick: () => {} })), '')
  assert.equal(m.GOAL_PLACEHOLDER, 'Goal for the review — what the change must do')
})

test('the chat line of a review entry: what it is against, the goal behind ▾', () => {
  const line = { executor: 'e1', run: 1, seq: 1, from: 'rpm', to: 'you', items: [], kind: 'start', more: 'review started — against origin/main @ abc1234', text: 'Export to CSV.' }
  const html = render(h(m.RpmChatLine, { line }))
  assert.match(html, /rpm-line-who">review started — against origin\/main @ abc1234</)
  assert.match(html, /rpm-line-more/)
  assert.doesNotMatch(html, /→/, 'no actor arrow: it is RPM\'s own line')
})

// --- phase 4: the hold (requirements-rpm-review-entry §9) ------------------------------------------

/** A review-entry run on a PR, held after R1 with one finding for the executor. */
/** @param {{ pr?: boolean, publish?: Record<string, unknown>[] }} [o] */
function heldState({ pr = true, publish = undefined } = {}) {
  const HOLD = { ...CFG, afterReview: 'hold' }
  const j = []
  const push = (by, body) => j.push({ seq: j.length + 1, at: `2026-12-08T10:${String(j.length).padStart(2, '0')}:00Z`, by, ...body })
  push('rpm', { kind: 'start', executor: 'e1', run: 1, origin: 'manual', goal: 'Export', base: [{ repo: 'app', commit: 'c0', from: 'default-branch', ref: 'origin/main' }], config: HOLD,
    ...(pr && { pr: { repo: 'app', host: 'github.com', owner: 'o', name: 'app', number: 7, url: 'https://github.com/o/app/pull/7', title: 'Export', base: 'main', head: 'feature/export' } }) })
  push('rpm', { kind: 'step', step: 1, what: 'review', rule: '6', tree: 'T0', full: true, items: [], key: 'e1:1:1' })
  push('reviewer', { kind: 'review', step: 1, tree: 'T0', full: true, verify: [], findings: [{ id: 'F1', severity: 'major', file: 'app/a.ts', line: 2, claim: 'Off by one', scenario: 'n = 0' }] })
  push('rpm', { kind: 'call', why: 'review-held' })
  if (publish) for (const e of publish) push(e.by, e)
  return m.view(m.fold(j), j)
}

test('the hold: status line, Copy as markdown, Publish to PR only with a PR, Continue and Stop', () => {
  const base = { live: true, config: CFG, findings: [], journal: [] }
  const line = (status) => m.statusLine({ ...base, status: { reviewsSinceYou: 0, ...status } })
  assert.deepEqual(line({ phase: 'called', why: 'review-held', items: ['F1', 'F2'], review: 2 }), { text: 'Review R2 ready · 2 findings for the executor', held: true, buttons: ['continue', 'stop'] })
  assert.equal(line({ phase: 'called', why: 'review-held', items: [], review: 1 }).text, 'Review R1 clean')
  assert.equal(line({ phase: 'called', why: 'review-held', items: [], review: 1, lastCheck: { ok: false } }).output, true, 'a red check is part of what the hold shows')

  const state = heldState()
  const html = render(h(m.ReviewTabView, { executor: 'e1', data: { loaded: true, state, runs: RUNS, config: state.config, error: undefined }, onRun: () => {} }))
  const t = text(html)
  assert.match(t, /Review R1 ready · 1 finding for the executor/)
  assert.match(html, />Copy as markdown</)
  assert.match(html, />Publish to PR…</)
  assert.match(html, />Continue</)
  assert.match(html, />Stop</)
  assert.match(html, /chip-btn on">executor<span class="rpm-n">1</, 'the tab opens on what the hold holds')
  assert.match(t, /Settings sol-6\.1 · major · 2 · 3 · hold/)

  const noPr = heldState({ pr: false })
  const plain = render(h(m.ReviewTabView, { executor: 'e1', data: { loaded: true, state: noPr, runs: RUNS, config: noPr.config, error: undefined }, onRun: () => {} }))
  assert.match(plain, />Copy as markdown</)
  assert.doesNotMatch(plain, /Publish to PR/)
})

test('the hold: a publish shows pending, then its link or error; the unknown result says to look first', () => {
  const pending = heldState({ publish: [{ by: 'you', kind: 'publish', key: 'k', pr: 'https://github.com/o/app/pull/7', findings: [] }] })
  const html = render(h(m.ReviewTabView, { executor: 'e1', data: { loaded: true, state: pending, runs: RUNS, config: pending.config, error: undefined }, onRun: () => {} }))
  assert.match(html, /disabled="">Publish to PR…</)
  assert.match(text(html), /publishing…/)
  assert.equal(m.publishLine({ pending: false, findings: 1, url: 'https://x/r', inline: 1, inBody: 0 }), 'published · https://x/r')
  assert.equal(m.publishLine({ pending: false, findings: 1, error: 'HTTP 403' }), 'publish failed · HTTP 403')
  assert.match(m.publishLine({ pending: false, findings: 1, unknown: true }), /check the PR before publishing again/)
  const e = (body) => m.entryLine({ seq: 1, at: 'x', by: 'rpm', ...body })
  assert.equal(e({ kind: 'call', why: 'review-held' }), 'held after the review')
  assert.equal(e({ kind: 'publish', key: 'k', pr: 'u', findings: ['F1', 'F3'] }), 'publish to the PR · F1 F3')
  assert.equal(e({ kind: 'published', key: 'k', inline: 1, inBody: 2, url: 'https://x/r' }), 'published · 1 inline, 2 in the body · https://x/r')
})

test('the Start switch with review: the After review chips write afterReview', () => {
  const html = render(h(m.EntrySwitch, { entry: { shown: true, review: true, problem: undefined, afterReview: 'hold' }, onPick: () => {}, onAfter: () => {} }))
  assert.match(html, /class="seclabel">After review</)
  assert.match(html, /chip-btn ">go on<\/button><button type="button" class="chip-btn on">hold</)
  const fix = render(h(m.EntrySwitch, { entry: { shown: true, review: false, problem: undefined, afterReview: undefined }, onPick: () => {}, onAfter: () => {} }))
  assert.doesNotMatch(fix, /After review/)
})

// --- phase 2: the PR field, re-base, the entry point (requirements-rpm-review-entry §9) ----------------

test('the PR field: shown with review only, as typed; not read here, so it adds nothing to the Run gate', () => {
  const problem = fakeHost().host.reviewerProblem
  const gate = (entry) => m.reviewEntry({ writes: true, config: CFG, entry, reviewerProblem: problem })
  const ok = gate({ id: 'n1', start: 'review', pr: '#7' })
  assert.equal(ok.problem, undefined)
  assert.equal(ok.pr, '#7')
  assert.equal(gate({ id: 'n1', start: 'fix', pr: '#7' }).pr, undefined, 'fix: no PR')
  const html = render(h(m.EntrySwitch, { entry: ok, onPick: () => {}, onPr: () => {}, prText: '#8' }))
  assert.match(html, /class="seclabel">Pull request</)
  assert.match(html, /value="#8"/, 'what this pane typed')
  assert.match(render(h(m.EntrySwitch, { entry: ok, onPick: () => {}, onPr: () => {} })), /value="#7"/, 'else main\'s')
  assert.doesNotMatch(render(h(m.EntrySwitch, { entry: { ...ok, review: false }, onPick: () => {}, onPr: () => {} })), /Pull request/, 'only with review')
})

test('base-moved: Re-base and Stop; the re-base and the entry point in words', () => {
  const base = { live: true, config: CFG, findings: [], journal: [] }
  assert.deepEqual(m.statusLine({ ...base, status: { reviewsSinceYou: 0, phase: 'called', why: 'base-moved', items: [] } }), {
    text: "Waiting for you · the base is no longer in the branch's history",
    buttons: ['rebase', 'stop']
  })
  assert.deepEqual(m.STATUS_BUTTON.rebase, { label: 'Re-base', cmd: 'rebase' })
  const e = (body) => m.entryLine({ seq: 1, at: 'x', by: 'you', ...body })
  assert.equal(e({ kind: 'base', base: [{ repo: 'app', commit: 'abcdef0123', from: 'pr-base', ref: 'origin/main' }] }), 're-based · against origin/main @ abcdef0')
  assert.equal(e({ kind: 'call', why: 'base-moved' }), 'you are called · base-moved')

  const held = heldState()
  assert.equal(m.startedAs(held.journal), 'Started as a review of feature/export against origin/main · PR #7')
  assert.equal(m.startedAs(heldState({ pr: false }).journal), 'Started as a review against origin/main')
  assert.equal(m.startedAs(runV().journal), undefined, 'a turn entry')
  const html = render(h(m.ReviewTabView, { executor: 'e1', data: { loaded: true, state: held, runs: RUNS, config: held.config, error: undefined }, onRun: () => {} }))
  assert.match(text(html), /Started as a review of feature\/export against origin\/main · PR #7 · Export/)
})

const settle = () => new Promise((r) => setImmediate(r))

test('the form\'s writes are waited for, in order, also those of a pane that is gone: Duplicate right after a pick (review F12, F19)', async () => {
  const deferred = () => {
    let ok
    const p = new Promise((r) => (ok = r))
    return { p, ok }
  }
  assert.equal(await m.settleReviewEntry('gone'), undefined, 'nothing sent: nothing to wait for')
  const first = deferred()
  const second = deferred()
  m.trackStore('gone', 'pr', first.p) // the leave's flush: #8
  m.trackStore('gone', 'start', second.p)
  let settled = false
  const s = m.settleReviewEntry('gone').then(() => (settled = true))
  await settle()
  assert.equal(settled, false)
  second.ok()
  await settle()
  assert.equal(settled, false, 'every store sent before, in order')
  first.ok()
  await s
  assert.equal(settled, true)
  let again = false
  await m.settleReviewEntry('gone').then(() => (again = true))
  assert.equal(again, true, 'landed stores are not waited for again')
})

test('a refused write is not taken as saved: Run and Duplicate fail with why until that choice is written again (review F1)', async () => {
  assert.equal(m.saveProblem('d1'), undefined)
  await m.trackStore('d1', 'pr', Promise.reject(new Error('The pull request is a URL or #number.')))
  assert.equal(m.saveProblem('d1'), 'The review choice was not saved (The pull request is a URL or #number.): change it again.')
  await assert.rejects(m.settleReviewEntry('d1'), /was not saved \(The pull request is a URL or #number\.\)/)
  // Another choice written does not make it moot; the same one written again does.
  await m.trackStore('d1', 'start', Promise.resolve())
  await assert.rejects(m.settleReviewEntry('d1'), /not saved/)
  await m.trackStore('d1', 'pr', Promise.resolve())
  assert.equal(m.saveProblem('d1'), undefined)
  assert.equal(await m.settleReviewEntry('d1'), undefined)
  // A Run waiting for a pick that is then refused fails too, instead of starting the choice main still holds.
  let refuse
  void m.trackStore('d2', 'start', new Promise((_, r) => (refuse = r)))
  const run = m.settleReviewEntry('d2')
  refuse(new Error('EIO: i/o error'))
  await assert.rejects(run, /EIO: i\/o error/)
})

test('while Run is under way nothing in the switch can change what it starts (review F15)', () => {
  const entry = m.reviewEntry({ writes: true, config: CFG, entry: { id: 'n1', start: 'review', pr: '#7' }, reviewerProblem: () => undefined })
  const html = render(h(m.EntrySwitch, { entry, onPick: () => {}, onAfter: () => {}, onPr: () => {}, disabled: true }))
  assert.equal((html.match(/disabled=""/g) ?? []).length, 5, 'fix, review, go on, hold, and the PR field')
})

test('an imported PR comment, expanded: the comment itself and its provenance both show (phase 3)', () => {
  const pr = { repo: 'app', host: 'github.com', owner: 'o', name: 'app', number: 7, url: 'https://github.com/o/app/pull/7', title: 'Export', base: 'main', head: 'feature/export' }
  const j = [
    { seq: 1, at: '2026-12-09T10:00:00Z', by: 'rpm', kind: 'start', executor: 'e1', run: 1, origin: 'manual', goal: 'g', pr, base: [{ repo: 'app', commit: 'mb0', from: 'pr-base', ref: 'origin/main' }], config: CFG },
    { seq: 2, at: '2026-12-09T10:00:01Z', by: 'rpm', kind: 'import', source: { pr: pr.url, fetchedAt: 'x' }, findings: [{
      id: 'F1', severity: 'major', file: 'app/src/export.ts', line: 3,
      claim: 'Please fix the export',
      scenario: 'Please fix the export\nSteps: export an empty table\nExpected: a header row',
      origin: { url: 'https://github.com/o/app/pull/7#discussion_r1', author: 'alice', replies: ['@bob: +1'] }
    }] }
  ]
  const state = m.view(m.fold(j), j)
  const html = render(h(m.ReviewTabView, {
    executor: 'e1',
    data: { loaded: true, state, runs: RUNS, config: state.config, error: undefined },
    onRun: () => {},
    focus: { finding: 'F1' }
  }))
  assert.match(html, /Steps: export an empty table\nExpected: a header row/, 'the reproduction steps are readable')
  assert.match(html, /from PR #7 review by @alice: https:\/\/github\.com\/o\/app\/pull\/7#discussion_r1\nReplies:\n@bob: \+1/)
  assert.match(html, /class="rpm-hist-text"/)
})
