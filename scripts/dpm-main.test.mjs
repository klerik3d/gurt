// dpm/main without the engine (docs/requirements-delivery.md §12, §14 T8): the
// journals, configs and queues on disk, and the API's entries and refusals,
// over fake ports.
//
//   - disk: a delivery survives a re-read (a new createDpm on the same dirs); a
//     torn last line is dropped and cut, the next append lands on a clean line;
//     a complete last entry without its newline is kept; a broken middle line
//     ends the delivery; files and names that are not DPM's are skipped;
//   - config/setConfig: the defaults, durable per session, the §3 refusals;
//     the config lifetime (copied with a session, kept while an open delivery
//     has a source from it, dropped after);
//   - approve/unapprove: quiet (sessions and RPM), something undelivered, the
//     tree from the git port, no second approval of one tree;
//   - commands: pause/resume/retry/stop/adopt and their refusals;
//   - units/state/queue from the fold; queueMove/queuePause durable;
//     stepRunning; onChange;
//   - the scope's lifecycle (T12): endScope, forget, renameRefusal.
//
//   node --test scripts/dpm-main.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(os.tmpdir(), `gurt-dpm-main-${process.pid}.mjs`)
const entry = path.join(os.tmpdir(), `gurt-dpm-main-entry-${process.pid}.ts`)
const S = (p) => JSON.stringify(path.join(ROOT, p))
fs.writeFileSync(
  entry,
  `export * from ${S('src/dpm/main/index.ts')}\n` +
    `export { DEFAULT_DPM_CONFIG } from ${S('src/dpm/core/index.ts')}\n` +
    `export { parseQueueItem, checkSegment, sanitizeQueue, readQueue } from ${S('src/dpm/main/disk.ts')}\n`
)
await bundle({ entryPoints: [entry], outfile })
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-dpm-main-'))
after(() => {
  fs.rmSync(outfile, { force: true })
  fs.rmSync(entry, { force: true })
  fs.rmSync(tmp, { recursive: true, force: true })
})
const m = await import(pathToFileURL(outfile).href)

const T0 = Date.parse('2026-11-27T10:00:00Z')
const at = (i) => new Date(T0 + i * 60_000).toISOString()
const clock = { now: () => T0 + 3_600_000, after: () => () => {} }

/**
 * Fake ports. Sessions e1, e2 (executors writing app), d1 (a draft executor),
 * r1 (a reviewer); everything the engine would use is a no-op here.
 */
function ports(root) {
  const facts = {
    e1: { id: 'e1', ws: 'w', task: 't', title: 'Exec one', role: 'executor', writeRepos: ['app'], state: 'started' },
    e2: { id: 'e2', ws: 'w', task: 't', title: 'Exec two', role: 'executor', writeRepos: ['app'], state: 'started' },
    d1: { id: 'd1', ws: 'w', task: 't', title: 'Draft', role: 'executor', writeRepos: ['app'], state: 'draft' },
    r1: { id: 'r1', ws: 'w', task: 't', title: 'review', role: 'reviewer', writeRepos: [], state: 'started' },
    o1: { id: 'o1', ws: 'w', task: 'other', title: 'Other', role: 'executor', writeRepos: ['app'], state: 'started' }
  }
  const subs = { deleted: [], copied: [] }
  const p = {
    facts,
    subs,
    quiet: true,
    live: new Set(),
    rpmOn: new Set(),
    clone: { head: 'h1', tree: 'T1', branchRef: 'refs/heads/t' },
    trees: { c0: 'T0', h1: 'T1', h9: 'T9' },
    gitReads: 0,
    rpm: {
      marks: () => [],
      onChange: () => () => {},
      enabled: (id) => p.rpmOn.has(id),
      live: (id) => p.live.has(id),
      setBaseOverride: async () => {}
    },
    sessions: {
      info: (id) => facts[id],
      list: () => Object.keys(facts),
      writers: (ws, task, repo) => Object.values(facts).filter((f) => f.ws === ws && f.task === task && f.role === 'executor' && f.writeRepos.includes(repo)).map((f) => f.id),
      onSettled: () => () => {},
      lastSettled: () => undefined,
      onDeleted: (fn) => (subs.deleted.push(fn), () => subs.deleted.splice(subs.deleted.indexOf(fn), 1)),
      onCopied: (fn) => (subs.copied.push(fn), () => subs.copied.splice(subs.copied.indexOf(fn), 1)),
      proposal: () => undefined,
      checkpointBefore: () => undefined,
      userPrompts: () => [],
      quiet: () => p.quiet,
      onQuiet: () => () => {},
      hold: () => true,
      release: () => {},
      send: async () => {},
      sent: () => 'unknown',
      draftExecutor: async () => 'x',
      chatLine: () => {}
    },
    git: {
      branchFor: (_ws, task) => task,
      method: async () => ({ method: 'pr' }),
      tree: async () => (p.gitReads++, { ...p.clone }),
      treeOf: async (_ws, _task, _repo, c) => p.trees[c] ?? assert.fail(`no tree for ${c}`),
      // The engine's effects (T9) never finish here: a step it takes stays running, visibly.
      commitTrees: () => new Promise(() => {}),
      push: () => new Promise(() => {})
    },
    forge: {},
    notify: { notify: () => {} },
    store: { dir: (ws, task) => path.join(root, ws, task, 'dpm'), wsDir: (ws) => path.join(root, ws) }
  }
  return p
}

const source = (id, session, baseTree, tree, extra = {}) => ({
  kind: 'source',
  source: { id, session, kind: 'turn', base: `b-${baseTree}`, baseTree, head: `h-${tree}`, tree, commit: { subject: `change ${id}` }, at: at(1), ...extra }
})

/** Delivery n of (w, t, repo) on disk, from bodies [by, body].
 *  @param {string} root @param {[string, Record<string, unknown>][]} bodies @param {{ task?: string, repo?: string, n?: number }} [o] */
function seed(root, bodies, { task = 't', repo = 'app', n = 1 } = {}) {
  /** @type {[string, Record<string, unknown>][]} */
  const all = [['dpm', { kind: 'start', ws: 'w', task, repo, n, method: 'pr', delivered: { commit: 'c0', tree: 'T0' } }], ...bodies]
  const lines = all.map(([by, b], i) => JSON.stringify({ seq: i + 1, at: at(i), by, ...b }) + '\n')
  const dir = path.join(root, 'w', task, 'dpm', 'units', repo)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${n}.jsonl`)
  fs.writeFileSync(file, lines.join(''))
  return file
}

/** @param {string} name @param {[string, Record<string, unknown>][]} [bodies] */
async function fresh(name, bodies = [['dpm', source('turn:e1:1', 'e1', 'T0', 'T1')]]) {
  const root = path.join(tmp, name)
  const file = seed(root, bodies)
  const p = ports(root)
  const warnings = []
  const dpm = m.createDpm(p, { clock, warn: (w) => warnings.push(w) })
  await dpm.load()
  return { root, file, p, dpm, warnings, again: async () => { const d = m.createDpm(p, { clock, warn: (w) => warnings.push(w) }); await d.load(); return d } }
}

const settle = () => new Promise((r) => setTimeout(r, 20))
/** Wait until `cond()` holds (an async effect of a subscription has landed), up to a generous deadline: a fixed
 *  delay is a race when `node --test` runs every file at once on a busy machine. */
async function until(cond, deadlineMs = 30_000) {
  const end = Date.now() + deadlineMs
  while (!cond()) {
    if (Date.now() >= end) return
    await settle()
  }
}
const lines = (file) => fs.readFileSync(file, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l))

// --- disk ---------------------------------------------------------------------------------

test('a delivery survives a re-read; a torn last line is cut and the next append is clean', async () => {
  const { file, dpm, again, warnings } = await fresh('reread')
  const changes = []
  dpm.onChange((e) => changes.push(e))
  await dpm.command('w', 't', 'app', 'pause', '  hold on  ')
  // The entry, and the engine's read of the clone at the boundary (T9: it reads even while paused).
  assert.ok(changes.length >= 1)
  assert.ok(changes.every((c) => c.ws === 'w' && c.task === 't' && c.repo === 'app'))
  const s = dpm.state('w', 't', 'app')
  assert.equal(s.state.paused, true)
  assert.deepEqual(s.journal.at(-1), { seq: 3, at: new Date(clock.now()).toISOString(), by: 'you', kind: 'command', cmd: 'pause', comment: 'hold on' })
  assert.equal(s.status.next.why, 'paused')

  fs.appendFileSync(file, '{"seq":4,"at":"x","by":"you","kind":"comm')
  const d2 = await again()
  assert.deepEqual(d2.state('w', 't', 'app').journal, s.journal)
  assert.match(warnings.join('\n'), /dropped a torn last line/)
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').length, 4) // three lines and the final ''
  await d2.command('w', 't', 'app', 'resume')
  const after = lines(file)
  assert.equal(after.length, 4)
  assert.deepEqual(after.map((e) => e.seq), [1, 2, 3, 4])
  assert.equal(after[3].cmd, 'resume')

  // A broken last full line is torn too.
  fs.appendFileSync(file, '{oops\n')
  const d3 = await again()
  assert.equal(d3.state('w', 't', 'app').journal.length, 4)
  assert.equal(lines(file).length, 4)
})

test('a complete last entry without its newline is kept; a broken middle line ends the delivery', async () => {
  const { file, again } = await fresh('middle')
  const text = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, text + JSON.stringify({ seq: 3, at: at(3), by: 'you', kind: 'command', cmd: 'pause' }))
  const d = await again()
  assert.equal(d.state('w', 't', 'app').state.paused, true)
  assert.ok(fs.readFileSync(file, 'utf8').endsWith('}\n'))

  const ls = fs.readFileSync(file, 'utf8').trimEnd().split('\n')
  fs.writeFileSync(file, [ls[0], '{oops', ...ls.slice(1)].join('\n') + '\n')
  const d2 = await again()
  const v = d2.state('w', 't', 'app')
  assert.equal(v.state.ended, 'stopped')
  assert.match(v.journal.at(-1).comment, /broken at line 2/)
  assert.equal(v.journal.length, 2)
  await assert.rejects(d2.command('w', 't', 'app', 'pause'), /is over/)
  // The file is left as it was: the end is in memory only.
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 4)
})

test('files that are not DPM journals are skipped; names are one path segment', async () => {
  const { root, again, warnings } = await fresh('skip')
  const units = path.join(root, 'w', 't', 'dpm', 'units')
  fs.writeFileSync(path.join(units, 'app', 'notes.txt'), 'x')
  fs.writeFileSync(path.join(units, 'app', '0.jsonl'), 'x')
  fs.mkdirSync(path.join(units, 'lib'))
  fs.writeFileSync(path.join(units, 'lib', '1.jsonl'), JSON.stringify({ seq: 1, at: at(0), by: 'dpm', kind: 'source', source: {} }) + '\n')
  const d = await again()
  assert.deepEqual(d.units('w', 't').map((u) => u.repo), ['app'])
  assert.match(warnings.join('\n'), /no start entry, skipped/)
  assert.throws(() => d.state('w', 't', '../t'), /not a valid repo name/)
  await assert.rejects(d.approve('w', 't', 'a/b', true), /not a valid repo name/)
  assert.throws(() => m.checkSegment('session', '..'), /not a valid session name/)
  // Names from IPC become paths: nothing outside the store.
  await assert.rejects(d.queuePause('..', 'app', true), /not a valid workspace name/)
  await assert.rejects(d.queueMove('w/..', 'app', 't#1', 0), /not a valid workspace name/)
  assert.throws(() => d.units('w', '..'), /not a valid scope name/)
  assert.throws(() => d.stepRunning('w', 'a\\b'), /not a valid scope name/)
  assert.throws(() => d.queue('.'), /not a valid workspace name/)
  assert.equal(d.units('w', 'a/b').length, 0) // a scope name may contain '/'
  assert.ok(!fs.existsSync(path.join(root, 'dpm-queue.json')))
  assert.equal(d.state('w', 't', 'nope'), undefined)
})

// --- config -------------------------------------------------------------------------------

test('config: the defaults, durable per session, re-read; a draft too', async () => {
  const { root, dpm, again } = await fresh('config')
  assert.deepEqual(dpm.config('e1'), m.DEFAULT_DPM_CONFIG)
  assert.deepEqual(dpm.config('nobody'), m.DEFAULT_DPM_CONFIG)
  await dpm.setConfig('d1', { deliver: true, fixAttempts: 2, requires: { review: false } })
  const want = { ...m.DEFAULT_DPM_CONFIG, deliver: true, fixAttempts: 2, requires: { review: false, approve: true } }
  assert.deepEqual(dpm.config('d1'), want)
  const file = path.join(root, 'w', 't', 'dpm', 'sessions', 'd1.json')
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), want)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['d1.json']) // no temp file left
  const d = await again()
  assert.deepEqual(d.config('d1'), want)

  // §3: requires.review with RPM off is allowed (the unit then waits with needs-review).
  await dpm.setConfig('e1', { deliver: true, requires: { review: true, approve: false } })
  assert.equal(dpm.config('e1').requires.review, true)
})

test('config: the §3 refusals and bad patches', async () => {
  const { dpm, root, again, warnings } = await fresh('config-refusals')
  await assert.rejects(dpm.setConfig('e1', { autoMerge: true, requires: { review: false, approve: false } }), /Auto-merge needs a mark/)
  await dpm.setConfig('e1', { autoMerge: true, requires: { review: false, approve: true } })
  await assert.rejects(dpm.setConfig('e1', { requires: { approve: false } }), /Auto-merge needs a mark/)
  assert.deepEqual(dpm.config('e1').requires, { review: false, approve: true })
  await dpm.setConfig('e1', { autoMerge: false })
  await dpm.setConfig('e1', { requires: { approve: false } })
  await assert.rejects(dpm.setConfig('e1', { autoMerge: true }), /Auto-merge needs a mark/)

  await assert.rejects(dpm.setConfig('e1', { fixAttempts: 0 }), /fixAttempts must be 1..5/)
  await assert.rejects(dpm.setConfig('e1', { fixAttempts: 2.5 }), /fixAttempts must be 1..5/)
  await assert.rejects(dpm.setConfig('e1', { deliver: 'yes' }), /deliver must be true or false/)
  await assert.rejects(dpm.setConfig('e1', { requires: { reviewed: true } }), /Unknown requires field/)
  await assert.rejects(dpm.setConfig('e1', { bogus: 1 }), /Unknown config field: bogus/)
  await assert.rejects(dpm.setConfig('e1', null), /not an object/)
  await assert.rejects(dpm.setConfig('r1', { deliver: true }), /executor sessions only/)
  await assert.rejects(dpm.setConfig('ghost', { deliver: true }), /No such session/)

  // An unreadable file counts as the defaults; a field with a bad value falls back alone.
  const dir = path.join(root, 'w', 't', 'dpm', 'sessions')
  fs.writeFileSync(path.join(dir, 'e2.json'), '{not json')
  fs.writeFileSync(path.join(dir, 'd1.json'), JSON.stringify({ deliver: true, fixAttempts: 9, requires: { review: 'x' } }))
  const d = await again()
  assert.deepEqual(d.config('e2'), m.DEFAULT_DPM_CONFIG)
  assert.deepEqual(d.config('d1'), { ...m.DEFAULT_DPM_CONFIG, deliver: true })
  assert.match(warnings.join('\n'), /e2\.json: unreadable config/)
})

test('config lifetime: copied with its session; kept while an open delivery has a source from it', async () => {
  const { root, p, dpm, again } = await fresh('lifetime', [['dpm', source('turn:e1:1', 'e1', 'T0', 'T1')]])
  dpm.start()
  dpm.start() // once
  assert.equal(p.subs.copied.length, 1)
  await dpm.setConfig('e1', { deliver: true })
  await dpm.setConfig('e2', { draft: true })
  const dir = path.join(root, 'w', 't', 'dpm', 'sessions')

  // Duplicate / Recreate / a fix draft: the copy gets the config.
  p.facts.c1 = { ...p.facts.e1, id: 'c1', state: 'draft' }
  p.subs.copied[0]('e1', 'c1')
  p.subs.copied[0]('d1', 'c2') // d1 has no config: nothing to copy
  await until(() => fs.existsSync(path.join(dir, 'c1.json')))
  await settle()
  assert.deepEqual(dpm.config('c1'), dpm.config('e1'))
  assert.ok(!fs.existsSync(path.join(dir, 'c2.json')))

  // e2 has no source: its config goes with it. e1 has one in the open delivery: it stays.
  delete p.facts.e2
  delete p.facts.e1
  for (const fn of p.subs.deleted) fn('e2')
  for (const fn of p.subs.deleted) fn('e1')
  await until(() => !fs.existsSync(path.join(dir, 'e2.json')))
  await settle()
  assert.ok(!fs.existsSync(path.join(dir, 'e2.json')))
  assert.ok(fs.existsSync(path.join(dir, 'e1.json')))
  assert.equal(dpm.config('e1').deliver, true)
  const d = await again()
  assert.equal(d.config('e1').deliver, true) // found in its scope though the session is gone

  // The delivery ends: nothing needs e1's config any more.
  await dpm.command('w', 't', 'app', 'stop')
  assert.ok(!fs.existsSync(path.join(dir, 'e1.json')))
  assert.deepEqual(dpm.config('e1'), m.DEFAULT_DPM_CONFIG)

  dpm.stop()
  assert.equal(p.subs.copied.length, 0)
  assert.equal(p.subs.deleted.length, 0)
})

test('setConfig tells the scope even with no delivery yet: the other writers fold it into their hint (T13, F7)', async () => {
  const { dpm } = await fresh('config-event')
  const changes = []
  dpm.onChange((e) => changes.push(`${e.ws}/${e.task}/${e.repo}`))
  // o1 writes app in scope `other`, which has no delivery at all.
  assert.deepEqual(dpm.units('w', 'other'), [])
  await dpm.setConfig('o1', { draft: true })
  assert.deepEqual(changes, ['w/other/app'])
  // A refused patch tells nobody.
  await assert.rejects(dpm.setConfig('o1', { autoMerge: true, requires: { review: false, approve: false } }), /Auto-merge needs a mark/)
  assert.deepEqual(changes, ['w/other/app'])
})

// --- approve ------------------------------------------------------------------------------

test('approve: quiet, something undelivered, the tree from git; unapprove', async () => {
  const { p, dpm, file } = await fresh('approve')
  await dpm.setConfig('e1', { deliver: true, requires: { review: false, approve: true } })

  p.quiet = false
  await assert.rejects(dpm.approve('w', 't', 'app', true), /A session is working on app/)
  p.quiet = true
  p.live.add('e2') // an RPM run of a writer is live
  await assert.rejects(dpm.approve('w', 't', 'app', true), /A session is working on app/)
  p.live.clear()
  p.clone = { head: 'c0', tree: 'T0', branchRef: 'refs/heads/t' }
  await assert.rejects(dpm.approve('w', 't', 'app', true), /Nothing undelivered in app/)
  await assert.rejects(dpm.approve('w', 't', 'app', false), /no approval of app to withdraw/)
  await assert.rejects(dpm.approve('w', 't', 'app', 'yes'), /true or false/)

  p.clone = { head: 'h1', tree: 'T1', branchRef: 'refs/heads/t' }
  // The views use the tree DPM last read (T0 above), not the clone of now.
  let v = dpm.state('w', 't', 'app')
  assert.equal(v.undelivered, false)
  assert.equal(v.canApprove, false)
  await dpm.approve('w', 't', 'app', true, 'looks good')
  v = dpm.state('w', 't', 'app')
  assert.equal(v.undelivered, true)
  assert.deepEqual(v.state.approval, { head: 'h1', tree: 'T1' })
  assert.equal(v.approvalHolds, true)
  assert.equal(v.canApprove, false)
  assert.deepEqual(lines(file)[2], { seq: 3, at: new Date(clock.now()).toISOString(), by: 'you', kind: 'approve', head: 'h1', tree: 'T1', comment: 'looks good' })
  // Your entry is a boundary (T9): the engine took the commit step at once.
  assert.deepEqual(lines(file)[3], { seq: 4, at: new Date(clock.now()).toISOString(), by: 'dpm', kind: 'step', step: 1, what: 'commit', key: 'app:1:1', chain: ['turn:e1:1'], head: 'h1', config: dpm.config('e1') })
  assert.deepEqual(v.status.next, { do: 'wait', why: 'step-running' })
  await assert.rejects(dpm.approve('w', 't', 'app', true), /already approved/)

  // A session starts while git reads the tree: refused.
  const tree = p.git.tree
  p.git.tree = async (...a) => { p.quiet = false; return tree(...a) }
  await dpm.approve('w', 't', 'app', false)
  await assert.rejects(dpm.approve('w', 't', 'app', true), /A session is working on app/)
  p.git.tree = tree
  p.quiet = true
  assert.equal(dpm.state('w', 't', 'app').state.approval, undefined)
  assert.equal(lines(file).at(-1).kind, 'unapprove')

  // No delivery yet / ended.
  await assert.rejects(dpm.approve('w', 't', 'lib', true), /no delivery of lib yet/)
  await dpm.command('w', 't', 'app', 'stop')
  await assert.rejects(dpm.approve('w', 't', 'app', true), /last delivery of app is over/)
})

test('approve names the tree you were shown (T13): a change since is refused, and the view shows the new one', async () => {
  const { p, dpm } = await fresh('approve-tree')
  await dpm.setConfig('e1', { deliver: true, requires: { review: false, approve: true } })
  p.quiet = true
  p.clone = { head: 'h1', tree: 'T1', branchRef: 'refs/heads/t' }
  // The diff on screen was of T0 (the tree DPM had read): the working tree moved since, so nothing is approved.
  await assert.rejects(dpm.approve('w', 't', 'app', true, undefined, 'T0'), /changed since the diff you were shown/)
  let v = dpm.state('w', 't', 'app')
  assert.equal(v.state.approval, undefined)
  // The read is kept: the view (and the Approve diff, tip → `tree`) now shows T1.
  assert.equal(v.tree, 'T1')
  assert.equal(v.undelivered, true)
  await assert.rejects(dpm.approve('w', 't', 'app', true, undefined, ''), /tree must be/)
  await dpm.approve('w', 't', 'app', true, undefined, 'T1')
  v = dpm.state('w', 't', 'app')
  assert.deepEqual(v.state.approval, { head: 'h1', tree: 'T1' })
  // Withdrawing names no tree.
  await dpm.approve('w', 't', 'app', false)
})

// --- commands -----------------------------------------------------------------------------

test('commands: pause, resume, retry, stop and their refusals', async () => {
  const { dpm, file } = await fresh('commands', [
    ['dpm', source('turn:e1:1', 'e1', 'T0', 'T1')],
    ['dpm', { kind: 'call', why: 'uncovered' }]
  ])
  await assert.rejects(dpm.command('w', 't', 'app', 'rewind'), /Unknown command: rewind/)
  await dpm.command('w', 't', 'app', 'retry')
  assert.equal(dpm.state('w', 't', 'app').state.called, undefined)
  await assert.rejects(dpm.command('w', 't', 'app', 'retry'), /Nothing to retry/)
  await assert.rejects(dpm.command('w', 't', 'app', 'resume'), /neither paused nor waiting/)
  await dpm.command('w', 't', 'app', 'pause')
  await assert.rejects(dpm.command('w', 't', 'app', 'pause'), /already paused/)
  await dpm.command('w', 't', 'app', 'resume')
  // The delivery the command was chosen for (T14, review F1): another number is refused and writes nothing.
  const before = lines(file).length
  await assert.rejects(dpm.command('w', 't', 'app', 'stop', undefined, 2), /Delivery 2 of app is over; delivery 1 is open now/)
  await assert.rejects(dpm.command('w', 't', 'app', 'stop', undefined, 0), /n must be the number of a delivery/)
  assert.equal(lines(file).length, before)
  assert.equal(dpm.state('w', 't', 'app').state.ended, undefined)
  await dpm.command('w', 't', 'app', 'stop', 'not this one', 1)
  const tail = lines(file).slice(-2)
  assert.deepEqual(tail.map((e) => [e.by, e.kind, e.cmd ?? e.why]), [['you', 'command', 'stop'], ['dpm', 'end', 'stopped']])
  assert.equal(tail[0].comment, 'not this one')
  assert.equal(dpm.state('w', 't', 'app').status.text, 'stopped by you')
  assert.equal(dpm.units('w', 't')[0].open, false)
  await assert.rejects(dpm.command('w', 't', 'app', 'resume'), /is over/)
})

test('stop with a step running: the engine interrupts it and ends the delivery; stepRunning', async () => {
  const { dpm, file } = await fresh('stop-step', [
    ['dpm', source('turn:e1:1', 'e1', 'T0', 'T1')],
    ['dpm', { kind: 'step', step: 1, what: 'commit', key: 'app:1:1', chain: ['turn:e1:1'] }]
  ])
  assert.equal(dpm.stepRunning('w', 't'), true)
  assert.equal(dpm.stepRunning('w', 'other'), false)
  await dpm.command('w', 't', 'app', 'stop')
  assert.deepEqual(lines(file).slice(-3).map((e) => [e.by, e.kind, e.cmd ?? e.reason ?? e.why]), [['you', 'command', 'stop'], ['dpm', 'fail', 'interrupted'], ['dpm', 'end', 'stopped']])
  assert.equal(dpm.state('w', 't', 'app').state.ended, 'stopped')
  assert.equal(dpm.stepRunning('w', 't'), false)
})

test('the scope goes (T12): endScope ends its open deliveries, cuts a running step, leaves the queue; forget; rename refusal', async () => {
  const { root, file, dpm } = await fresh('end-scope', [
    ['dpm', source('turn:e1:1', 'e1', 'T0', 'T1')],
    ['dpm', { kind: 'step', step: 1, what: 'commit', key: 'app:1:1', chain: ['turn:e1:1'] }]
  ])
  // An ended delivery stays as it was; a stopped one not carried out ends `stopped`.
  seed(root, [['dpm', source('turn:e1:7', 'e1', 'T0', 'T1')], ['dpm', { kind: 'end', why: 'merged' }]], { repo: 'lib' })
  seed(root, [['dpm', source('turn:e1:8', 'e1', 'T0', 'T1')], ['you', { kind: 'command', cmd: 'stop' }]], { repo: 'web' })
  seed(root, [['dpm', source('turn:o1:1', 'o1', 'T0', 'T1')]], { task: 'other' })
  const qfile = path.join(root, 'w', 'dpm-queue.json')
  fs.writeFileSync(qfile, JSON.stringify({ app: { order: ['other#1', 't#1'], paused: true } }))
  const d = m.createDpm(ports(root), { clock, warn: () => {} })
  await d.load()
  assert.match(d.renameRefusal('w', 't'), /A delivery of app is open in this scope/)
  assert.match(d.renameRefusal('w', 'other'), /A delivery of app/)
  assert.equal(d.renameRefusal('w', 'quiet'), undefined)
  await assert.rejects(d.endScope('w', 't', 'gone'), /Unknown end/)
  await assert.rejects(d.endScope('w', '..', 'archived'), /not a valid scope name/)

  await d.endScope('w', 't', 'scope-deleted')
  assert.deepEqual(lines(file).slice(-2).map((e) => [e.kind, e.reason ?? e.why, e.detail]), [['fail', 'interrupted', 'the scope was deleted'], ['end', 'scope-deleted', undefined]])
  assert.equal(d.state('w', 't', 'app').state.ended, 'scope-deleted')
  assert.equal(d.state('w', 't', 'lib').state.ended, 'merged')
  assert.equal(d.state('w', 't', 'web').state.ended, 'stopped')
  assert.equal(d.stepRunning('w', 't'), false)
  assert.equal(d.renameRefusal('w', 't'), undefined)
  assert.deepEqual(JSON.parse(fs.readFileSync(qfile, 'utf8')).app.order, ['other#1'])

  // The files moved away (an archive, a rename): forgotten, the scope reads as what is on disk now.
  fs.rmSync(path.join(root, 'w', 't'), { recursive: true, force: true })
  assert.equal(d.units('w', 't').length, 3, 'still in memory until forgotten')
  d.forget('w', 't')
  assert.deepEqual(d.units('w', 't'), [])
  // The whole workspace: its queue is read again too.
  fs.writeFileSync(qfile, JSON.stringify({ lib: { order: [], paused: true } }))
  d.forget('w')
  assert.deepEqual(d.queue('w').repos, [{ repo: 'lib', paused: true, order: [] }])
  // Archived: the end says so.
  const a = await fresh('end-scope-archived')
  await a.dpm.endScope('w', 't', 'archived')
  assert.deepEqual(lines(a.file).slice(-1).map((e) => [e.kind, e.why]), [['end', 'archived']])
  void dpm
})

test('adopt: HEAD and its tree become delivered; the refusals', async () => {
  const { p, dpm } = await fresh('adopt')
  p.clone = { head: 'h9', tree: 'T9', branchRef: 'refs/heads/main' }
  await assert.rejects(dpm.command('w', 't', 'app', 'adopt'), /not on its branch t/)
  p.clone = { head: 'c0', tree: 'T1', branchRef: 'refs/heads/t' }
  await assert.rejects(dpm.command('w', 't', 'app', 'adopt'), /tip already/)
  p.clone = { head: '', tree: 'T1', branchRef: 'refs/heads/t' }
  await assert.rejects(dpm.command('w', 't', 'app', 'adopt'), /no commit to adopt/)
  p.quiet = false
  await assert.rejects(dpm.command('w', 't', 'app', 'adopt'), /A session is working/)
  p.quiet = true

  // HEAD's own tree (T9), not the working tree's (T1).
  p.clone = { head: 'h9', tree: 'T1', branchRef: 'refs/heads/t' }
  await dpm.command('w', 't', 'app', 'adopt', 'my commits')
  const v = dpm.state('w', 't', 'app')
  assert.deepEqual(v.journal.find((e) => e.cmd === 'adopt').adopt, { commit: 'h9', tree: 'T9' })
  assert.deepEqual(v.state.delivered, { commit: 'h9', tree: 'T9' })
  assert.equal(v.state.unmarked, true)
  assert.equal(v.tip, 'h9')
  // Your entry is a boundary (T9): the engine took the push step at once.
  assert.deepEqual([v.journal.at(-1).kind, v.journal.at(-1).what], ['step', 'push'])
  assert.deepEqual(v.status.next, { do: 'wait', why: 'step-running' })
})

// --- reads, the queue -------------------------------------------------------------------------

test('units, state of an earlier delivery, queue, queueMove, queuePause', async () => {
  const { root, again, warnings } = await fresh('queue')
  seed(root, [['dpm', { kind: 'end', why: 'merged' }]], { n: 2 })
  seed(root, [['dpm', source('turn:e1:9', 'e1', 'T0', 'T1')]], { n: 3 })
  seed(root, [['dpm', source('turn:o1:1', 'o1', 'T0', 'T1')]], { task: 'other' })
  seed(root, [['dpm', source('turn:x:1', 'gone', 'T0', 'T1')]], { task: 'orphan#2' })
  const d = await again()
  assert.deepEqual(d.units('w', 't').map((u) => [u.repo, u.n, u.open]), [['app', 3, true]])
  assert.equal(d.state('w', 't', 'app', 2).state.ended, 'merged')
  assert.equal(d.state('w', 't', 'app', 9), undefined)
  assert.equal(d.state('w', 't', 'app').state.n, 3)

  const qfile = path.join(root, 'w', 'dpm-queue.json')
  assert.deepEqual(d.queue('w').repos, [])
  // Only the scopes DPM knows of: sessions' scopes and, once queued, the queue's.
  assert.deepEqual(d.queue('w').open.map((u) => u.task), ['other', 't'])
  await assert.rejects(d.queueMove('w', 'app', 't#3', 0), /not in the queue of app/)

  fs.writeFileSync(qfile, JSON.stringify({ app: { order: ['t#3', 'other#1', 'orphan#2#1', 'bad', 't#3'], paused: false }, lib: 7 }))
  const d2 = await again()
  const changes = []
  d2.onChange((e) => changes.push(`${e.task}/${e.repo}`))
  assert.deepEqual(d2.queue('w').repos, [{ repo: 'app', paused: false, order: ['t#3', 'other#1', 'orphan#2#1'] }])
  assert.deepEqual(d2.queue('w').open.map((u) => u.task), ['orphan#2', 'other', 't'])

  // A move and a pause reach every unit whose place may change. Paused first: the head of a running queue is decided
  // at once (T11), and these deliveries are not ready, so they would leave it.
  await d2.queuePause('w', 'app', true)
  assert.deepEqual([...new Set(changes)].sort(), ['orphan#2/app', 'other/app', 't/app'])
  changes.length = 0
  await assert.rejects(d2.queueMove('w', 'app', 'other#1', 3), /outside the queue of app \(0..2\)/)
  await assert.rejects(d2.queueMove('w', 'app', 'other#1', 1.5), /whole number/)
  await d2.queueMove('w', 'app', 'other#1', 0)
  assert.deepEqual(JSON.parse(fs.readFileSync(qfile, 'utf8')).app.order, ['other#1', 't#3', 'orphan#2#1'])
  assert.deepEqual(JSON.parse(fs.readFileSync(qfile, 'utf8')).lib, undefined)
  assert.deepEqual([...new Set(changes)].sort(), ['orphan#2/app', 'other/app', 't/app'])
  // Relative moves (T14, review F6): `by` places from where the item is in the queue being written; `to` is ignored.
  // So an arrow's one-place move never skips a place, whatever left the queue since it was drawn.
  const order = () => JSON.parse(fs.readFileSync(qfile, 'utf8')).app.order
  await d2.queueMove('w', 'app', 't#3', 0, 1)
  assert.deepEqual(order(), ['other#1', 'orphan#2#1', 't#3'])
  await d2.queueMove('w', 'app', 't#3', 0, 1) // past the end: stays
  assert.deepEqual(order(), ['other#1', 'orphan#2#1', 't#3'])
  await d2.queueMove('w', 'app', 't#3', 2, -1)
  assert.deepEqual(order(), ['other#1', 't#3', 'orphan#2#1'])
  await assert.rejects(d2.queueMove('w', 'app', 't#3', 0, 0), /by must be a whole number of places, not 0/)
  await assert.rejects(d2.queueMove('w', 'app', 'gone#1', 0, 1), /not in the queue of app/)
  await d2.queuePause('w', 'app', true) // no change, no write
  await d2.queuePause('w', 'lib', true)
  assert.deepEqual(JSON.parse(fs.readFileSync(qfile, 'utf8')), {
    app: { order: ['other#1', 't#3', 'orphan#2#1'], paused: true },
    lib: { order: [], paused: true }
  })
  await assert.rejects(d2.queuePause('w', 'app', 'no'), /true or false/)
  const d3 = await again()
  assert.deepEqual(d3.queue('w').repos.map((r) => [r.repo, r.paused, r.order.length]), [['app', true, 3], ['lib', true, 0]])
  // Resumed (T11): its head is decided — not ready (nothing committed), it leaves the queue; each new head in turn.
  await d3.queuePause('w', 'app', false)
  for (let i = 0; i < 50 && JSON.parse(fs.readFileSync(qfile, 'utf8')).app.order.length; i++) await settle()
  assert.deepEqual(JSON.parse(fs.readFileSync(qfile, 'utf8')).app, { order: [], paused: false })

  fs.writeFileSync(qfile, '{oops')
  assert.deepEqual({ ...m.readQueue(path.join(root, 'w'), (w) => warnings.push(w)) }, {})
  assert.match(warnings.at(-1), /unreadable queue/)
})

test('the queue keeps repos named __proto__ or constructor as own keys (review F1)', async () => {
  const root = path.join(tmp, 'proto')
  seed(root, [['dpm', source('turn:e1:1', 'e1', 'T0', 'T1')]], { repo: 'constructor' })
  const qfile = path.join(root, 'w', 'dpm-queue.json')
  fs.mkdirSync(path.dirname(qfile), { recursive: true })
  fs.writeFileSync(qfile, '{"__proto__": {"order": ["t#1"], "paused": true}, "app": {"order": [], "paused": false}}')
  const p = ports(root)
  const d = m.createDpm(p, { clock, warn: () => {} })
  await d.load()
  assert.deepEqual(d.queue('w').repos, [{ repo: '__proto__', paused: true, order: ['t#1'] }, { repo: 'app', paused: false, order: [] }])
  // A repo with no queue entry is not mistaken for an inherited member.
  assert.deepEqual(d.state('w', 't', 'constructor').status.next, { do: 'wait', why: 'nothing' })
  assert.equal(d.units('w', 't')[0].repo, 'constructor')
  await assert.rejects(d.queueMove('w', 'constructor', 't#1', 0), /not in the queue of constructor/)
  await assert.rejects(d.queueMove('w', 'toString', 't#1', 0), /not in the queue of toString/)
  await d.queuePause('w', 'constructor', true)
  await d.queuePause('w', 'app', true)
  const onDisk = JSON.parse(fs.readFileSync(qfile, 'utf8'))
  assert.ok(Object.hasOwn(onDisk, '__proto__'))
  assert.deepEqual(onDisk.__proto__, { order: ['t#1'], paused: true })
  assert.deepEqual(onDisk.constructor, { order: [], paused: true })
  assert.deepEqual(onDisk.app, { order: [], paused: true })
  const d2 = m.createDpm(p, { clock, warn: () => {} })
  assert.deepEqual(d2.queue('w').repos.map((r) => [r.repo, r.paused, r.order]), [['__proto__', true, ['t#1']], ['app', true, []], ['constructor', true, []]])
  assert.equal(Object.getPrototypeOf(m.sanitizeQueue(JSON.parse('{"__proto__": {"order": [], "paused": false}}'))), null)
})

test('queue items split at the last #', () => {
  assert.deepEqual(m.parseQueueItem('fix#12#3'), { task: 'fix#12', n: 3 })
  assert.deepEqual(m.parseQueueItem('a/b#1'), { task: 'a/b', n: 1 })
  for (const bad of ['#1', 't#', 't#0', 't#01', 't#x', 't', 5]) assert.equal(m.parseQueueItem(bad), undefined, String(bad))
  assert.deepEqual({ ...m.sanitizeQueue([1]) }, {})
  assert.deepEqual({ ...m.sanitizeQueue({ a: { order: ['t#1'], paused: 'yes' } }) }, { a: { order: ['t#1'], paused: false } })
})

test('the facts for the views: configs, RPM, names, the queue head', async () => {
  const { dpm, root, again } = await fresh('facts', [
    ['dpm', source('turn:e1:1', 'e1', 'T0', 'T1')],
    ['dpm', { kind: 'step', step: 1, what: 'commit', key: 'app:1:1', chain: ['turn:e1:1'] }],
    ['dpm', { kind: 'committed', step: 1, commits: [{ sha: 'k1', tree: 'T1', source: 'turn:e1:1' }], config: { ...m.DEFAULT_DPM_CONFIG, deliver: true, autoMerge: true } }],
    ['dpm', { kind: 'step', step: 2, what: 'push', key: 'app:1:2' }],
    ['dpm', { kind: 'pushed', step: 2, sha: 'k1' }],
    ['dpm', { kind: 'step', step: 3, what: 'open-pr', key: 'app:1:3' }],
    ['dpm', { kind: 'pr', step: 3, number: 12, url: 'https://github.com/o/app/pull/12' }],
    ['forge', { kind: 'poll', facts: { state: 'open', head: 'k1', mergeable: 'clean', checks: 'green', failed: [], review: 'none' } }]
  ])
  // Before any read of the clone the views take tip's tree: nothing undelivered.
  let v = dpm.state('w', 't', 'app')
  assert.equal(v.undelivered, false)
  assert.deepEqual(v.status.next, { do: 'wait', why: 'queue' })
  assert.deepEqual(dpm.units('w', 't')[0].pr, { number: 12, url: 'https://github.com/o/app/pull/12' })
  assert.equal(dpm.units('w', 't')[0].checks, 'checks green')

  fs.writeFileSync(path.join(root, 'w', 'dpm-queue.json'), JSON.stringify({ app: { order: ['t#1'], paused: false } }))
  const d = await again()
  assert.deepEqual(d.state('w', 't', 'app').status.next, { do: 'merge' })
  await d.queuePause('w', 'app', true)
  assert.deepEqual(d.state('w', 't', 'app').status.next, { do: 'wait', why: 'queue' })
})
