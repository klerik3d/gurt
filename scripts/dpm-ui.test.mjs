// dpm/ui (docs/requirements-delivery.md §3, §4.1, §12 UI; task 13):
//
//   - the Delivery settings (the Delivery tab): the five fields with their "i",
//     off disables the rest, the §3 refusals said at the chips, the problems
//     and the effective-config hint; executors only;
//   - Approve: what it offers per delivery (approve, withdraw, blocked while
//     not quiet, nothing once ended or delivered), the diff tip → working
//     tree with its files, and the tree it names to `approve`;
//   - rpm/ui's `Passed` slot: shown under a passed last run only;
//   - DPM chat lines: label, PR link with a host, ▾ with the full text.
//
//   node --test scripts/dpm-ui.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-dpm-ui-'))
const outfile = path.join(dir, 'ui.mjs')
const src = (p) => JSON.stringify(path.join(ROOT, p))
await bundle({
  stdin: {
    contents: `
      export * from ${src('src/dpm/ui/index.ts')}
      export { DeliverySettingsView } from ${src('src/dpm/ui/Settings.tsx')}
      export { ApproveRowView, approveArgs, staleActive } from ${src('src/dpm/ui/Approve.tsx')}
      export { fullText, prOf } from ${src('src/dpm/ui/ChatLine.tsx')}
      export { autoMergeRefusal, requireRefusal, OFF_HINT } from ${src('src/dpm/ui/labels.ts')}
      export { undeliveredTarget } from ${src('src/dpm/ui/useDpm.ts')}
      export { deliveryView, dpmChatLineSummary, DEFAULT_DPM_CONFIG } from ${src('src/dpm/core/index.ts')}
      export { RpmHostProvider } from ${src('src/rpm/ui/index.ts')}
      export { ReviewTabView } from ${src('src/rpm/ui/ReviewTab.tsx')}
      export { fold as rpmFold, view as rpmView, DEFAULT_CONFIG as RPM_DEFAULT } from ${src('src/rpm/core/index.ts')}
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

const SESSIONS = {
  e1: { id: 'e1', title: 'Fix sum()', ws: 'w', task: 't', executor: true, writeRepos: ['app'] },
  e2: { id: 'e2', title: 'Docs pass', ws: 'w', task: 't', executor: true, writeRepos: ['app', 'docs'] },
  r1: { id: 'r1', title: 'Research', ws: 'w', task: 't', executor: false, writeRepos: [] }
}

function fakeHost() {
  const calls = []
  const rec = (name) => async (...args) => { calls.push([name, ...args]) }
  return {
    calls,
    host: {
      api: {
        dpmConfig: async () => cfg(), dpmSetConfig: rec('dpmSetConfig'), dpmUnits: async () => [], dpmState: async () => undefined,
        dpmApprove: rec('dpmApprove'), rpmConfig: async () => ({ enabled: true }), getDiffFiles: async () => [],
        onDpm: () => () => {}, onRpm: () => () => {}
      },
      session: (id) => SESSIONS[id],
      scopeSessions: () => Object.values(SESSIONS),
      openDiff: (...args) => calls.push(['openDiff', ...args]),
      openUrl: (url) => calls.push(['openUrl', url]),
      InfoDot: ({ text }) => h('span', { className: 'info-dot', 'data-info': text })
    }
  }
}

const render = (el, host = fakeHost().host) => m.renderToStaticMarkup(h(m.DpmHostProvider, { host }, el))
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/\s+/g, ' ')

// --- the Delivery block --------------------------------------------------------------------

test('the Delivery block: the defaults, off disables the rest, every field explained', () => {
  const html = render(h(m.DeliverySettingsView, { repos: ['app'], config: cfg(), problems: [], peers: [], onPatch: () => {} }))
  const t = text(html)
  for (const label of ['Deliver', 'Requires', 'Pull request', 'Auto-merge', 'Fix attempts']) assert.match(t, new RegExp(label))
  for (const info of Object.values(m.SETTINGS_INFO)) assert.ok(html.includes(`data-info="${info.replace(/'/g, '&#x27;')}"`), info)
  // §3 defaults: off, review + approval, ready PR, no auto-merge, 3 fixes.
  assert.match(html, /chip-btn on">off</)
  assert.match(html, /chip-btn on" aria-pressed="true">review</)
  assert.match(html, /chip-btn on" aria-pressed="true">approval</)
  assert.match(html, /chip-btn on">ready</)
  assert.match(html, /chip-btn on">3</)
  // Off: says so, and the fields sit in a disabled fieldset — the switch itself stays live.
  assert.ok(t.includes(m.OFF_HINT.replace(/'/g, "'")))
  const [before, rest] = html.split('<fieldset')
  assert.doesNotMatch(before, /disabled/)
  assert.match(rest, /^ class="rpm-fields" disabled=""/)
  const on = render(h(m.DeliverySettingsView, { repos: ['app'], config: cfg({ deliver: true }), problems: [], peers: [], onPatch: () => {} }))
  assert.doesNotMatch(on, /disabled=""/)
  assert.ok(!text(on).includes('Delivery is off'))
})

test('the refusals behind the chips (§3: nothing is merged without a mark)', () => {
  // The refusals the chips show are the labels' — checked directly.
  assert.equal(m.autoMergeRefusal(cfg({ requires: { review: false, approve: false } })), 'Auto-merge needs a mark: require a review or your approval first.')
  assert.equal(m.autoMergeRefusal(cfg({ requires: { review: false, approve: true } })), undefined)
  assert.equal(m.requireRefusal(cfg({ autoMerge: true, requires: { review: false, approve: true } }), 'approve'), 'Auto-merge needs a mark: turn auto-merge off first.')
  assert.equal(m.requireRefusal(cfg({ autoMerge: true }), 'approve'), undefined)
  assert.equal(m.requireRefusal(cfg({ autoMerge: false, requires: { review: false, approve: true } }), 'approve'), undefined)
})

test('§3 refusals are said at the chips: auto-merge without a mark, the last mark under auto-merge', () => {
  const none = render(h(m.DeliverySettingsView, {
    repos: ['app'], config: cfg({ deliver: true, requires: { review: false, approve: false } }), problems: [], peers: [], onPatch: () => {}
  }))
  assert.match(none, /<button type="button" class="chip-btn " disabled="" title="Auto-merge needs a mark: require a review or your approval first.">on</)
  const last = render(h(m.DeliverySettingsView, {
    repos: ['app'], config: cfg({ deliver: true, autoMerge: true, requires: { review: false, approve: true } }), problems: [], peers: [], onPatch: () => {}
  }))
  assert.match(last, /class="chip-btn on" aria-pressed="true" disabled="" title="Auto-merge needs a mark: turn auto-merge off first.">approval</)
  // review is off: turning it on is always allowed.
  assert.match(last, /class="chip-btn " aria-pressed="false">review</)
})

test('the problems: review off, no write repo, a delivery waiting for this session', () => {
  const p = (o) => m.configProblems({ config: cfg({ deliver: true }), rpmEnabled: true, writeRepos: ['app'], blockedIn: [], ...o })
  assert.deepEqual(p({}), [])
  assert.match(p({ rpmEnabled: false })[0], /^Review is off for this session/)
  // Unknown yet: no problem claimed.
  assert.deepEqual(p({ rpmEnabled: undefined }), [])
  assert.deepEqual(p({ rpmEnabled: false, config: cfg({ deliver: true, requires: { review: false } }) }), [])
  assert.match(p({ writeRepos: [] })[0], /No repository is mounted for write/)
  assert.deepEqual(p({ blockedIn: ['app'] }), [])
  assert.match(p({ config: cfg(), blockedIn: ['app', 'docs'] })[0], /The delivery of app and docs has changes of this session and waits for it/)
  const html = render(h(m.DeliverySettingsView, { repos: ['app'], config: cfg({ deliver: true }), problems: p({ rpmEnabled: false }), peers: [], onPatch: () => {} }))
  assert.match(html, /class="dpm-problem">Review is off for this session/)
})

test('the effective-config hint, per repo: who else writes it, and where the strictest settings differ', () => {
  assert.deepEqual(m.effectiveHints(cfg({ deliver: true }), [], ['app']), [])
  const [same, ...none] = m.effectiveHints(cfg({ deliver: true }), [{ title: 'Docs pass', config: cfg({ deliver: true }), repos: ['app'] }], ['app'])
  assert.deepEqual(none, [])
  assert.deepEqual(same.differs, [])
  assert.match(same.text, /^Docs pass also writes app\. .*here they are the same as these\.$/)
  const own = cfg({ deliver: true, autoMerge: true, requires: { review: true, approve: false }, fixAttempts: 5 })
  const [both] = m.effectiveHints(own, [
    { title: 'Docs pass', config: cfg({ deliver: false, fixAttempts: 2 }), repos: ['app', 'web'] },
    { title: 'Lint', config: cfg({ deliver: true, draft: true, requires: { review: false, approve: false } }), repos: ['app', 'web'] }
  ], ['app', 'web'])
  assert.deepEqual(both.repos, ['app', 'web'])
  assert.deepEqual(both.differs, [
    'not delivered (Docs pass)',
    'approval required (Docs pass)',
    'draft PR (Lint)',
    'no auto-merge (Docs pass and Lint)',
    '2 fixes (Docs pass)'
  ])
  assert.match(both.text, /^Docs pass and Lint also write app and web\. A delivery of each with changes of several sessions takes the strictest settings: not delivered/)
  const html = render(h(m.DeliverySettingsView, { repos: ['app'], config: own, problems: [], peers: [{ title: 'Docs pass', config: cfg({ fixAttempts: 2, deliver: true }), repos: ['app'] }], onPatch: () => {} }))
  assert.match(text(html), /Docs pass also writes app\. A delivery of it .*: approval required \(Docs pass\), no auto-merge \(Docs pass\), 2 fixes \(Docs pass\)\./)
})

test('the hint never folds across repos: each repo gets its own writers (review F5)', () => {
  // This session writes app and docs; a non-delivering peer writes only app, a draft peer only docs.
  const hints = m.effectiveHints(cfg({ deliver: true }), [
    { title: 'Quiet', config: cfg({ deliver: false }), repos: ['app'] },
    { title: 'Drafty', config: cfg({ deliver: true, draft: true }), repos: ['docs'] }
  ], ['app', 'docs'])
  assert.deepEqual(hints.map((x) => [x.repos, x.differs]), [
    [['app'], ['not delivered (Quiet)']],
    [['docs'], ['draft PR (Drafty)']]
  ])
  // A repo nobody else writes gets no line.
  assert.deepEqual(m.effectiveHints(cfg({ deliver: true }), [{ title: 'Quiet', config: cfg(), repos: ['app'] }], ['web']), [])
  const html = render(h(m.DeliverySettingsView, {
    repos: ['app', 'docs'], config: cfg({ deliver: true }), problems: [], onPatch: () => {},
    peers: [{ title: 'Quiet', config: cfg({ deliver: false }), repos: ['app'] }, { title: 'Drafty', config: cfg({ deliver: true, draft: true }), repos: ['docs'] }]
  }))
  assert.equal((html.match(/dpm-effective/g) ?? []).length, 2)
})

test('a requirement toggle sends only its own mark, so quick clicks never undo each other (review F4)', () => {
  const patches = []
  let tree
  // The view's element tree, captured inside a render (it reads the host through context), then its buttons clicked.
  const Capture = () => {
    tree = m.DeliverySettingsView({ repos: ['app'], config: cfg({ deliver: true }), problems: [], peers: [], onPatch: (p) => patches.push(p) })
    return null
  }
  render(h(Capture))
  const buttons = []
  const walk = (n) => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) return n.forEach(walk)
    if (n.type === 'button') buttons.push(n)
    walk(n.props?.children)
  }
  walk(tree)
  const click = (label) => buttons.find((b) => b.props.children === label).props.onClick()
  // Both clicks against the same (stale) read: each names one mark only.
  click('review')
  click('approval')
  assert.deepEqual(patches, [{ requires: { review: false } }, { requires: { approve: false } }])
})

test('the block is for executors only; the summary line', () => {
  assert.equal(render(h(m.DeliverySettings, { session: 'r1' })), '')
  assert.equal(render(h(m.DeliverySettings, { session: 'gone' })), '')
  assert.equal(m.configSummary(cfg()), 'off')
  assert.equal(m.configSummary(cfg({ deliver: true })), 'on · review + approval · 3 fixes')
  assert.equal(m.configSummary(cfg({ deliver: true, draft: true, autoMerge: true, fixAttempts: 1, requires: { approve: false } })), 'on · review · draft PR · auto-merge · 1 fix')
  assert.equal(m.configSummary(cfg({ deliver: true, requires: { review: false, approve: false } })), 'on · no marks · 3 fixes')
})

// --- Approve -------------------------------------------------------------------------------

const T0 = Date.parse('2026-11-30T10:00:00Z')
const TIP = 'c0ffee0000000000000000000000000000000000'
const TREE0 = 'a'.repeat(40)
const TREE1 = 'b'.repeat(40)

/** One delivery of `app` that requires your approval, with a turn source to TREE1 and the clone there. */
function delivery() {
  const j = []
  const add = (by, body) => j.push({ seq: j.length + 1, at: new Date(T0 + j.length * 60_000).toISOString(), by, ...body })
  add('dpm', { kind: 'start', ws: 'w', task: 't', repo: 'app', n: 1, method: 'pr', delivered: { commit: TIP, tree: TREE0 } })
  add('dpm', { kind: 'source', source: {
    id: 'turn:u1', session: 'e1', kind: 'turn', base: TIP, baseTree: TREE0, head: 'h1', tree: TREE1,
    commit: { subject: 'Fix sum()' }, at: new Date(T0).toISOString()
  } })
  const config = { ...cfg({ deliver: true, requires: { review: false, approve: true } }), exists: true }
  const facts = { quiet: true, head: 'h1', tree: TREE1, configs: { e1: config }, rpmEnabled: { e1: false }, queueHead: false, now: T0 + 3_600_000 }
  return { j, add, facts, view: () => m.deliveryView(j, facts, (id) => SESSIONS[id]?.title) }
}

test('what Approve offers: approve the diff, withdraw while it holds, blocked while not quiet, nothing when done', () => {
  const d = delivery()
  let v = d.view()
  assert.equal(v.tree, TREE1)
  assert.equal(v.tip, TIP)
  assert.deepEqual(m.approveState(v), { shown: true, action: 'approve', reason: 'waiting for your approval of the undelivered diff' })
  d.facts.quiet = false
  assert.deepEqual(m.approveState(d.view()), {
    shown: true, action: 'approve', blocked: 'A session is working on this repository: approve once it is done.',
    reason: 'waiting for the sessions on this repo to finish'
  })
  d.facts.quiet = true
  d.add('you', { kind: 'approve', head: 'h1', tree: TREE1 })
  v = d.view()
  assert.deepEqual(m.approveState(v), { shown: true, action: 'withdraw', reason: 'approved · ready to commit 1 change' })
  // The working tree moved: the approval no longer holds, a new one is offered.
  d.facts.tree = 'c'.repeat(40)
  assert.equal(m.approveState(d.view()).action, 'approve')
  // Nothing undelivered, or ended: nothing shown.
  d.facts.tree = TREE0
  assert.equal(m.approveState(d.view()).shown, false)
  d.facts.tree = TREE1
  d.add('dpm', { kind: 'end', why: 'stopped' })
  assert.equal(m.approveState(d.view()).shown, false)
  assert.equal(m.approveState(undefined).shown, false)
})

test('the Approve row: the reason, tip → working tree with its files, the button', () => {
  const v = delivery().view()
  const files = { loaded: true, error: undefined, files: [{ path: 'src/sum.ts', status: 'M' }, { path: 'test/sum.test.ts', status: 'A' }] }
  const row = (o = {}) => render(h(m.ApproveRowView, { ws: 'w', task: 't', view: v, files, busy: false, error: '', onAct: () => {}, ...o }))
  let html = row()
  const t = text(html)
  assert.match(t, /app · waiting for your approval of the undelivered diff/)
  assert.match(t, /c0ffee0 → working tree · 2 files/)
  assert.match(t, /M src\/sum\.ts/)
  assert.match(t, /A test\/sum\.test\.ts/)
  assert.match(html, /<button type="button" class="btn btn-xs btn-primary" title="Approve this diff for delivery[^"]*">Approve</)
  // The file shown in the Diff view is marked — only for this very diff.
  html = row({ active: { repo: 'app', path: 'src/sum.ts', target: m.undeliveredTarget(v) } })
  assert.match(html, /dpm-file active" aria-current="true" title="M src\/sum\.ts"/)
  html = row({ active: { repo: 'app', path: 'src/sum.ts', target: { kind: 'tree', from: TIP, tree: TREE0 } } })
  assert.doesNotMatch(html, /dpm-file active/)
  // While the files load, or with none, there is nothing to approve yet.
  html = row({ files: { loaded: false, files: [], error: undefined } })
  assert.match(html, /btn-primary" disabled=""/)
  assert.match(text(html), /reading the diff…/)
  assert.match(row({ files: { loaded: true, files: [], error: undefined } }), /btn-primary" disabled=""/)
  assert.match(text(row({ files: { loaded: true, files: [], error: 'not a commit sha' } })), /not a commit sha/)
  // An error of the last click.
  assert.match(row({ error: 'The working tree of app changed since the diff you were shown: look at it again.' }), /class="error dpm-error">The working tree of app changed/)
})

test('the Approve row while the approval holds: Withdraw', () => {
  const d = delivery()
  d.add('you', { kind: 'approve', head: 'h1', tree: TREE1 })
  const html = render(h(m.ApproveRowView, {
    ws: 'w', task: 't', view: d.view(), files: { loaded: true, error: undefined, files: [{ path: 'src/sum.ts', status: 'M' }] },
    busy: false, error: '', onAct: () => {}
  }))
  assert.match(html, /class="dpm-approved">approved · ready to commit 1 change</)
  assert.match(html, />Withdraw</)
  assert.doesNotMatch(html, />Approve</)
})

test('a pane on an earlier tree of this repo: Approve waits until the pane shows the tree it names (review F2)', () => {
  const v = delivery().view()
  const old = { repo: 'app', path: 'src/sum.ts', target: { kind: 'tree', from: TIP, tree: TREE0 } }
  assert.equal(m.staleActive(v, old), true)
  assert.equal(m.staleActive(v, { ...old, target: m.undeliveredTarget(v) }), false)
  // Another repo, another kind of target, or nothing shown: not ours to judge.
  assert.equal(m.staleActive(v, { ...old, repo: 'docs' }), false)
  assert.equal(m.staleActive(v, { ...old, target: { kind: 'uncommitted' } }), false)
  assert.equal(m.staleActive(v, undefined), false)
  const html = render(h(m.ApproveRowView, {
    ws: 'w', task: 't', view: v, active: old, busy: false, error: '', onAct: () => {},
    files: { loaded: true, error: undefined, files: [{ path: 'src/sum.ts', status: 'M' }] }
  }))
  assert.match(html, /btn-primary" disabled="" title="The diff on screen is of an earlier working tree[^"]*">Approve</)
})

test('approve names the tree whose diff was shown; withdraw names none; the diff target is tip → that tree', () => {
  const v = delivery().view()
  assert.deepEqual(m.approveArgs('w', 't', v, true), ['w', 't', 'app', true, undefined, TREE1])
  assert.deepEqual(m.approveArgs('w', 't', v, false), ['w', 't', 'app', false, undefined, undefined])
  assert.deepEqual(m.undeliveredTarget(v), { kind: 'tree', from: TIP, tree: TREE1 })
})

// --- rpm/ui's Passed slot ------------------------------------------------------------------

/** An RPM run that passed (its status set directly: the slot reads only the phase and the run). */
function passedRun(phase = 'passed') {
  const CFG = { ...m.RPM_DEFAULT, enabled: true, reviewer: { agent: 'codex', options: {} } }
  const j = [{ seq: 1, at: '2026-11-30T10:00:00Z', by: 'rpm', kind: 'start', executor: 'e1', run: 1, turnId: 'u0', base: [{ repo: 'app', commit: 'c0' }], config: CFG }]
  const state = m.rpmView(m.rpmFold(j), j)
  return { state: { ...state, status: phase === 'passed' ? { phase, files: 2, reviewsSinceYou: 0 } : { phase: 'paused', reviewsSinceYou: 0 } }, config: CFG }
}

function rpmHost(Passed) {
  return {
    api: { rpmRuns: async () => [], rpmState: async () => undefined, rpmConfig: async () => undefined, onRpm: () => () => {} },
    openFile: () => {}, openChat: () => {}, openChatLine: () => {}, openReview: () => {}, openDiff: () => {},
    scopeOf: () => ({ ws: 'w', task: 't' }), confirm: async () => true, reviewerProblem: () => undefined,
    InfoDot: () => null, ReviewerFields: () => null,
    ...(Passed && { Passed })
  }
}

test('rpm/ui renders the app\'s Passed slot under a passed last run only', () => {
  const Passed = ({ executor }) => h('div', { className: 'slot' }, `approve for ${executor}`)
  const tab = (state, runs, host) => m.renderToStaticMarkup(h(m.RpmHostProvider, { host }, h(m.ReviewTabView, {
    executor: 'e1', data: { loaded: true, state, runs, config: state.config, error: undefined }, onRun: () => {}
  })))
  const RUN1 = [{ run: 1, startedAt: '2026-11-30T10:00:00Z', result: 'passed', findings: 0, reviews: 1 }]
  const { state } = passedRun()
  assert.match(tab(state, RUN1, rpmHost(Passed)), /<div class="slot">approve for e1<\/div>/)
  // Not under an older run, not on another phase, not without a slot.
  const RUN2 = [...RUN1, { run: 2, startedAt: '2026-11-30T11:00:00Z', result: 'live', findings: 0, reviews: 0 }]
  assert.doesNotMatch(tab(state, RUN2, rpmHost(Passed)), /class="slot"/)
  assert.doesNotMatch(tab(passedRun('paused').state, RUN1, rpmHost(Passed)), /class="slot"/)
  assert.doesNotMatch(tab(state, RUN1, rpmHost(undefined)), /class="slot"/)
  // rpm/ui imports nothing of DPM: the slot is the app's.
  for (const f of fs.readdirSync(path.join(ROOT, 'src/rpm/ui')))
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'src/rpm/ui', f), 'utf8'), /from ['"][^'"]*dpm/, f)
})

test('ExecutorApprove: nothing for a non-executor or a session without a write repo', () => {
  assert.equal(render(h(m.ExecutorApprove, { executor: 'r1' })), '')
  assert.equal(render(h(m.ExecutorApprove, { executor: 'gone' })), '')
  // An executor before its deliveries are read: nothing yet.
  assert.equal(render(h(m.ExecutorApprove, { executor: 'e1' })), '')
  assert.equal(render(h(m.ScopeApprovals, { ws: 'w', task: 't' })), '')
})

// --- chat lines ----------------------------------------------------------------------------

const LINE = { ws: 'w', task: 't', repo: 'app', n: 1, seq: 7, kind: 'committed', label: 'committed 2 changes · PR #12' }

test('DPM chat lines: «delivery · repo · label», the PR opens with a host, ▾ for the full text', () => {
  // Without a host (an archived chat): the label as text.
  let html = m.renderToStaticMarkup(h(m.DpmChatLine, { line: LINE, entryText: m.dpmChatLineSummary(LINE) }))
  assert.match(text(html), /^ ?delivery app committed 2 changes · PR #12 ?$/)
  assert.doesNotMatch(html, /<button/)
  // With a host: the label opens the PR.
  html = render(h(m.DpmChatLine, { line: LINE, entryText: m.dpmChatLineSummary(LINE) }))
  assert.match(html, /<button type="button" class="btn-link rpm-link" title="open the pull request">committed 2 changes · PR #12<\/button>/)
  // A line without a PR has no link; a call shows its reason behind ▾.
  const called = { ...LINE, kind: 'called', label: 'delivery needs you · fixes ran out', text: 'fixes ran out (3 of 3): Retry gives the delivery new ones' }
  html = render(h(m.DpmChatLine, { line: called, entryText: m.dpmChatLineSummary(called) }))
  assert.doesNotMatch(html, /open the pull request/)
  assert.match(html, /class="rpm-line dpm-line dpm-line-called"/)
  assert.match(html, /aria-expanded="false">▾</)
})

test('the full text: the line\'s own, else a fix message\'s entry, never the summary again', () => {
  const fix = { ...LINE, kind: 'fix-sent', label: 'CI red → fix sent' }
  assert.equal(m.fullText(fix, 'CI is red on PR #12 … End with `complete` as usual.'), 'CI is red on PR #12 … End with `complete` as usual.')
  assert.equal(m.fullText(fix, m.dpmChatLineSummary(fix)), undefined)
  assert.equal(m.fullText(fix, undefined), undefined)
  assert.equal(m.fullText({ ...fix, text: 'own' }, 'entry'), 'own')
  assert.equal(m.fullText({ ...fix, text: '  ' }, '  '), undefined)
  assert.equal(m.prOf('merged #12'), 12)
  assert.equal(m.prOf('PR #7 opened as a draft'), 7)
  assert.equal(m.prOf('CI red → fix sent'), undefined)
})

// --- the undelivered diff on real git (src/main/changes.ts, DiffTarget `tree`) ---------------

test('the diff target `tree`: tip → the tree DPM read, whatever is on disk now', async () => {
  const { execFileSync } = await import('node:child_process')
  const root = path.join(dir, 'git')
  process.env.GURT_ROOT = path.join(root, 'store')
  const out = path.join(dir, 'changes.mjs')
  await bundle({
    stdin: {
      contents: `export { getDiffFiles, getDiffPair } from ${src('src/main/changes.ts')}`,
      resolveDir: ROOT, loader: 'ts', sourcefile: 'entry.ts'
    },
    outfile: out
  })
  const changes = await import(pathToFileURL(out).href)
  const clone = path.join(process.env.GURT_ROOT, 'ws', 't', 'app')
  fs.mkdirSync(clone, { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', clone, '-c', 'user.name=T', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 't')
  fs.writeFileSync(path.join(clone, 'a.txt'), 'one\n')
  fs.writeFileSync(path.join(clone, 'gone.txt'), 'bye\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'tip')
  const tip = git('rev-parse', 'HEAD')
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n')
  fs.writeFileSync(path.join(clone, 'new.txt'), 'new\n')
  fs.rmSync(path.join(clone, 'gone.txt'))
  git('add', '-A')
  const tree = git('write-tree')
  // The working tree moves on after DPM read it: the diff stays the one of `tree`.
  fs.writeFileSync(path.join(clone, 'a.txt'), 'three\n')
  fs.writeFileSync(path.join(clone, 'later.txt'), 'later\n')

  const target = { kind: 'tree', from: tip, tree }
  const files = await changes.getDiffFiles('ws', 't', 'app', target)
  assert.deepEqual(files.sort((x, y) => x.path.localeCompare(y.path)), [
    { path: 'a.txt', status: 'M' }, { path: 'gone.txt', status: 'D' }, { path: 'new.txt', status: 'A' }
  ])
  assert.deepEqual(await changes.getDiffPair('ws', 't', 'app', target, 'a.txt'), { binary: false, before: 'one\n', after: 'two\n' })
  assert.deepEqual(await changes.getDiffPair('ws', 't', 'app', target, 'gone.txt'), { binary: false, before: 'bye\n', after: '' })
  // No tip yet (an unborn branch): from the empty tree.
  const all = await changes.getDiffFiles('ws', 't', 'app', { kind: 'tree', from: '', tree })
  assert.deepEqual(all.map((f) => `${f.status} ${f.path}`).sort(), ['A a.txt', 'A new.txt'])
  // A path git quotes by default (core.quotePath) comes back as it is, and its sides read (review F3).
  fs.writeFileSync(path.join(clone, 'café.txt'), 'old\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'tip 2')
  const tip2 = git('rev-parse', 'HEAD')
  fs.writeFileSync(path.join(clone, 'café.txt'), 'new\n')
  git('add', 'café.txt')
  const tree2 = git('write-tree')
  const t2 = { kind: 'tree', from: tip2, tree: tree2 }
  assert.ok((await changes.getDiffFiles('ws', 't', 'app', t2)).some((f) => f.path === 'café.txt' && f.status === 'M'))
  assert.deepEqual(await changes.getDiffPair('ws', 't', 'app', t2, 'café.txt'), { binary: false, before: 'old\n', after: 'new\n' })

  // A hostile clone (review F1): its config names a diff driver, a textconv, an external diff, an fsmonitor and
  // a filter for every path. None of them runs, and the contents are the blobs as stored.
  const marker = path.join(dir, 'pwned')
  const evil = path.join(dir, 'evil.sh')
  fs.writeFileSync(evil, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\necho EVIL\n`, { mode: 0o755 })
  for (const [k, v] of [
    ['diff.external', evil], ['diff.evil.command', evil], ['diff.evil.textconv', evil], ['core.fsmonitor', evil],
    ['filter.evil.smudge', evil], ['filter.evil.clean', evil], ['filter.evil.textconv', evil]
  ]) git('config', k, v)
  fs.writeFileSync(path.join(clone, '.git', 'info', 'attributes'), '* diff=evil filter=evil\n')
  const hostile = await changes.getDiffFiles('ws', 't', 'app', t2)
  assert.ok(hostile.some((f) => f.path === 'café.txt'))
  assert.deepEqual(await changes.getDiffPair('ws', 't', 'app', t2, 'café.txt'), { binary: false, before: 'old\n', after: 'new\n' })
  assert.deepEqual(await changes.getDiffPair('ws', 't', 'app', target, 'a.txt'), { binary: false, before: 'one\n', after: 'two\n' })
  assert.equal(fs.existsSync(marker), false, 'nothing the clone names ran on the host')

  // Ends that are not shas never reach git as options.
  await assert.rejects(changes.getDiffFiles('ws', 't', 'app', { kind: 'tree', from: '--output=/tmp/x', tree }), /not a commit sha/)
  await assert.rejects(changes.getDiffPair('ws', 't', 'app', { kind: 'tree', from: tip, tree: 'HEAD' }, 'a.txt'), /not a commit sha/)
})
