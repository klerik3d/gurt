// RPM task 7 (t4v1): the rest of RPM's ports — GitPort on a temp git repo,
// CheckPort over CheckRunner with a fake container, NotifyPort over
// notifications.ts (with `open`, quieted by `setQuiets`), StorePort. t3v2 §4.2, §7, §11.
//
//   node --test scripts/rpm-ports.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const S = (rel) => JSON.stringify(path.join(ROOT, rel))
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-rpm-ports-'))
process.env.GURT_ROOT = GURT_ROOT
const outfile = path.join(os.tmpdir(), `gurt-rpm-ports-${process.pid}.mjs`)
await bundle({
  stdin: {
    contents: [
      `export * from ${S('src/main/rpmPorts/index.ts')}`,
      `export { createNotifications } from ${S('src/main/notifications.ts')}`,
      `export { createBus } from ${S('src/main/bus.ts')}`,
      `export { validateName } from ${S('src/main/store.ts')}`,
      `export { NOTIFICATION_DEFAULTS } from ${S('src/shared/notifications.ts')}`,
      `export { makeMcpServer } from ${S('src/main/mcp/githubServer.ts')}`,
      `export { pagedReviewThreads } from ${S('src/main/git/pullRequest.ts')}`,
      `export { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'`,
      `export { z } from 'zod'`,
      `export { Client } from '@modelcontextprotocol/sdk/client/index.js'`,
      `export { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'`
    ].join('\n'),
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

const ws = 'w'
const task = 't'
const repoDir = path.join(GURT_ROOT, ws, task, 'alpha')
const g = (...args) =>
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim()

test('GitPort: trees change after an edit; diff against a commit includes untracked files', async () => {
  fs.mkdirSync(repoDir, { recursive: true })
  fs.writeFileSync(path.join(GURT_ROOT, ws, 'workspace.json'), JSON.stringify({ repos: [], envs: [] }))
  execFileSync('git', ['init', '-q', '-b', 'main', repoDir])
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'one\n')
  fs.writeFileSync(path.join(repoDir, 'gone.txt'), 'bye\n')
  g('add', '-A')
  g('commit', '-q', '-m', 'base')
  const base = g('rev-parse', 'HEAD')
  const git = m.createGitPort()

  const [t1] = await git.trees(ws, task, ['alpha'])
  assert.equal(t1.repo, 'alpha')
  assert.equal(t1.head, base)
  assert.equal(t1.tree, g('rev-parse', 'HEAD^{tree}'), 'clean tree = HEAD tree')
  const again = await git.trees(ws, task, ['alpha'])
  assert.deepEqual(again, [t1], 'stable while nothing changes')

  const empty = await git.diff(ws, task, 'alpha', base, 10_000)
  assert.deepEqual(empty, { text: '', truncated: false, files: [] })

  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'two\n')
  fs.writeFileSync(path.join(repoDir, 'new.txt'), 'fresh\n')
  fs.rmSync(path.join(repoDir, 'gone.txt'))
  const [t2] = await git.trees(ws, task, ['alpha'])
  assert.equal(t2.head, base)
  assert.notEqual(t2.tree, t1.tree, 'an edit changes the tree')
  assert.equal(g('status', '--porcelain'), ' M a.txt\n D gone.txt\n?? new.txt'.trim(), 'the real index untouched')

  const d = await git.diff(ws, task, 'alpha', base, 10_000)
  assert.equal(d.truncated, false)
  assert.match(d.text, /\+two/)
  assert.match(d.text, /\+fresh/)
  assert.deepEqual(
    d.files.sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: 'a.txt', status: 'M' },
      { path: 'gone.txt', status: 'D' },
      { path: 'new.txt', status: 'A' }
    ]
  )

  const cut = await git.diff(ws, task, 'alpha', base, 20)
  assert.equal(cut.truncated, true)
  assert.equal(cut.text.length, 20)
  assert.equal(cut.files.length, 3, 'the file list is whole even when the text is cut')

  // A commit after the base: still diffed against the base, and HEAD moves.
  g('add', '-A')
  g('commit', '-q', '-m', 'work')
  const [t3] = await git.trees(ws, task, ['alpha'])
  assert.notEqual(t3.head, base)
  assert.equal(t3.tree, t2.tree, 'same content, same tree')
  assert.equal((await git.diff(ws, task, 'alpha', base, 10_000)).files.length, 3)
})

test('GitPort: the clone\'s git metadata is never read — its filter, diff.external, textconv, fsmonitor never run on the host', async () => {
  const dir = path.join(GURT_ROOT, ws, task, 'beta')
  const marks = path.join(GURT_ROOT, 'marks')
  fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(marks, { recursive: true })
  const b = (...args) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim()
  execFileSync('git', ['init', '-q', '-b', 'main', dir])
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n')
  b('add', '-A')
  b('commit', '-q', '-m', 'base')
  const base = b('rev-parse', 'HEAD')
  // What an agent with the clone's .git in its bind can write.
  const prog = (name) => {
    const f = path.join(marks, `${name}.sh`)
    fs.writeFileSync(f, `#!/bin/sh\ntouch ${JSON.stringify(path.join(marks, name + '.ran'))}\nexec cat "$@"\n`, { mode: 0o755 })
    return f
  }
  b('config', 'filter.evil.clean', prog('clean'))
  b('config', 'diff.external', prog('external'))
  b('config', 'diff.evil.textconv', prog('textconv'))
  b('config', 'core.fsmonitor', prog('fsmonitor'))
  fs.writeFileSync(path.join(dir, '.gitattributes'), '* filter=evil diff=evil\n')
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n')
  const ran = () => fs.readdirSync(marks).filter((f) => f.endsWith('.ran')).sort()

  const git = m.createGitPort()
  const [t] = await git.trees(ws, task, ['beta'])
  assert.ok(t.tree)
  const d = await git.diff(ws, task, 'beta', base, 10_000)
  assert.match(d.text, /\+two/)
  assert.deepEqual(ran(), [], 'no clone-configured program ran')

  // The plant is live: plain host git does run the filter.
  b('add', '-A')
  assert.ok(ran().includes('clean.ran'), 'sanity: plain git runs the clean filter')
  b('commit', '-q', '-m', 'planted')

  // The clone's metadata is never read by git at all — so a config the agent
  // rewrites while a call runs cannot reach it. A config git cannot parse would
  // make any git that reads it die ("bad config line"); packed refs and the
  // clone's exclude list are still honoured (read by hand / copied as data).
  b('pack-refs', '--all')
  const headSha = b('rev-parse', 'HEAD')
  fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), 'secret.txt\n')
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'x\n')
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n')
  fs.appendFileSync(path.join(dir, '.git', 'config'), '\n[broken\n')
  assert.throws(() => b('status'), /bad config/, 'sanity: a git that reads the clone config dies')
  for (const f of ran()) fs.rmSync(path.join(marks, f))
  const [t2] = await git.trees(ws, task, ['beta'])
  assert.equal(t2.head, headSha, 'HEAD from packed-refs')
  assert.notEqual(t2.tree, t.tree)
  const d2 = await git.diff(ws, task, 'beta', base, 10_000)
  assert.deepEqual(d2.files.map((f) => f.path).sort(), ['.gitattributes', 'a.txt', 'b.txt'], 'excluded file left out')
  assert.deepEqual(ran(), [])
})

test('GitPort: a relative core.hooksPath in the host\'s global config does not reach hooks in the work tree', async () => {
  const dir = path.join(GURT_ROOT, ws, task, 'epsilon')
  const home = path.join(GURT_ROOT, 'home')
  const mark = path.join(GURT_ROOT, 'hook.ran')
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, '.gitconfig'), '[core]\n\thooksPath = agent-hooks\n')
  execFileSync('git', ['init', '-q', '-b', 'main', dir])
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n')
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'])
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base'])
  // What the agent can write in its work tree.
  fs.mkdirSync(path.join(dir, 'agent-hooks'))
  fs.writeFileSync(path.join(dir, 'agent-hooks', 'post-index-change'), `#!/bin/sh\ntouch ${JSON.stringify(mark)}\n`, { mode: 0o755 })
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
  process.env.HOME = home
  delete process.env.XDG_CONFIG_HOME
  try {
    await m.createGitPort().trees(ws, task, ['epsilon'])
    assert.equal(fs.existsSync(mark), false, 'the work tree hook did not run')
    // The plant is live: plain git with that global config runs it.
    execFileSync('git', ['-C', dir, 'add', '-A'], { env: { ...process.env } })
    assert.equal(fs.existsSync(mark), true, 'sanity: plain git runs the hook')
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
})

test('StorePort: <gurtRoot>/<ws>/<task>/rpm, and rpm is a reserved repo name', () => {
  assert.equal(m.createStorePort().dir(ws, task), path.join(GURT_ROOT, ws, task, 'rpm'))
  assert.throws(() => m.validateName('repo', 'rpm'), /reserved/)
})

function notifySetup(roles = {}) {
  const bus = m.createBus()
  const prefs = JSON.parse(JSON.stringify(m.NOTIFICATION_DEFAULTS))
  for (const t of Object.keys(prefs)) prefs[t] = { inApp: true, external: false }
  const info = (id) => ({ title: `title-${id}`, workspace: ws, task, env: 'e', role: roles[id] ?? 'executor' })
  const notifications = m.createNotifications(bus, prefs, info)
  const created = []
  bus.on('notification.created', (r) => created.push(r))
  return { bus, notifications, created }
}
const ref = { workspace: ws, task, env: 'e' }

test('NotifyPort: called → awaiting, passed → proposal, both with an open target', () => {
  const { notifications, created } = notifySetup()
  const notify = m.createNotifyPort(notifications)
  notify.notify({ sessionId: 'ex', kind: 'called', text: 'Review waits for you · 2 findings', open: { filter: 'you' } })
  notify.notify({ sessionId: 'ex', kind: 'passed', text: 'Review passed · marked 4 files', open: {} })
  assert.equal(created.length, 2)
  assert.equal(created[0].type, 'awaiting')
  assert.equal(created[0].detail, 'Review waits for you · 2 findings')
  assert.deepEqual(created[0].open, { sessionId: 'ex', tab: 'review', filter: 'you' })
  assert.equal(created[1].type, 'proposal')
  assert.deepEqual(created[1].open, { sessionId: 'ex', tab: 'review' })
  assert.deepEqual(notifications.list().map((r) => r.type), ['awaiting', 'proposal'])
})

test('setQuiets: a live run silences proposal and turn-ended, not RPM, awaiting or error; reviewers never notify', () => {
  const { bus, notifications, created } = notifySetup({ rev: 'reviewer' })
  let live = true
  notifications.setQuiets((id) => id === 'ex' && live)
  const notify = m.createNotifyPort(notifications)

  bus.emit('session.turn', { sessionId: 'ex', ref, phase: 'started' })
  bus.emit('session.proposal', { sessionId: 'ex', ref, proposal: { outcome: 'changes' } })
  bus.emit('session.turn', { sessionId: 'ex', ref, phase: 'ended' })
  bus.emit('session.turn', { sessionId: 'ex', ref, phase: 'started' })
  bus.emit('session.turn', { sessionId: 'ex', ref, phase: 'ended' })
  assert.deepEqual(created, [], 'proposal and turn-ended are quiet')

  notify.notify({ sessionId: 'ex', kind: 'passed', text: 'Review passed', open: {} })
  notify.notify({ sessionId: 'ex', kind: 'called', text: 'Review waits for you', open: { filter: 'you' } })
  bus.emit('session.awaiting', { sessionId: 'ex', ref, awaiting: true })
  bus.emit('container.status', { sessionId: 'ex', ref, status: 'error', reason: 'error' })
  assert.deepEqual(created.map((r) => r.type), ['proposal', 'awaiting', 'awaiting', 'error'])
  // The permission request closes: its own record is read, RPM's call is not.
  bus.emit('session.awaiting', { sessionId: 'ex', ref, awaiting: false })
  const awaiting = notifications.list().filter((r) => r.type === 'awaiting')
  assert.deepEqual(awaiting.map((r) => [r.detail, r.read]), [['Review waits for you', false], ['waiting on a permission request', true]])

  // A reviewer: nothing, ever.
  bus.emit('session.turn', { sessionId: 'rev', ref, phase: 'started' })
  bus.emit('session.turn', { sessionId: 'rev', ref, phase: 'ended' })
  bus.emit('session.awaiting', { sessionId: 'rev', ref, awaiting: true })
  assert.equal(created.length, 4)

  // The run ended: the executor's proposals speak again.
  live = false
  bus.emit('session.turn', { sessionId: 'ex', ref, phase: 'started' })
  bus.emit('session.proposal', { sessionId: 'ex', ref, proposal: { outcome: 'changes' } })
  assert.equal(created.at(-1).type, 'proposal')
  assert.equal(created.at(-1).open, undefined)
})

/** A fake exec child: prints `out`, exits with `code` on the next tick. */
function child(out, code) {
  const c = /** @type {any} */ (new EventEmitter())
  c.stdout = new EventEmitter()
  c.stderr = new EventEmitter()
  c.kill = () => true
  setImmediate(() => {
    c.stdout.emit('data', Buffer.from(out))
    c.emit('close', code)
  })
  return c
}

test('CheckPort: commands from RepoConfig.check; run in the executor container maps to CheckRun', async () => {
  fs.writeFileSync(
    path.join(GURT_ROOT, ws, 'workspace.json'),
    JSON.stringify({ repos: [{ name: 'alpha', url: 'x', check: '  npm test ' }, { name: 'beta', url: 'y' }], envs: [] })
  )
  const calls = []
  const containers = {
    status: () => 'running',
    spawnExec: (id, argv, cwd) => {
      calls.push({ id, cwd, cmd: argv.at(-1) })
      return child('line1\nline2\n', argv.at(-1).includes('fail') ? 2 : 0)
    },
    stop: async () => {},
    isRunning: async () => false
  }
  const check = m.createCheckPort(containers, { ensureContainerUp: async () => {} })
  assert.deepEqual(check.commands(ws, ['alpha', 'beta']), [{ repo: 'alpha', command: 'npm test' }])

  const ok = await check.run('ex', 'alpha', 'npm test').done
  assert.equal(ok.repo, 'alpha')
  assert.equal(ok.command, 'npm test')
  assert.equal(ok.code, 0)
  assert.deepEqual(ok.tail, ['line1', 'line2'])
  assert.equal(calls[0].id, 'ex')
  assert.equal(calls[0].cwd, '/workspaces/alpha')
  assert.match(calls[0].cmd, /npm test/)

  const red = await check.run('ex', 'alpha', 'npm run fail').done
  assert.equal(red.code, 2)

  // The container would not come up: `done` rejects (the engine writes check-error).
  const down = m.createCheckPort({ ...containers, status: () => 'stopped' }, {
    ensureContainerUp: async () => {
      throw new Error('no docker')
    }
  })
  await assert.rejects(down.run('ex', 'alpha', 'npm test').done, /no docker/)
})

test('CheckPort: a stop docker cannot confirm rejects `done` with unconfirmed: true; stopContainer confirms through inspect', async () => {
  let running = true
  const hanging = () => {
    const c = /** @type {any} */ (new EventEmitter())
    c.stdout = new EventEmitter()
    c.stderr = new EventEmitter()
    c.kill = () => {
      setImmediate(() => c.emit('close', null))
      return true
    }
    return c
  }
  const containers = { status: () => 'running', spawnExec: () => hanging(), stop: async () => {}, isRunning: async () => running }
  const check = m.createCheckPort(containers, { ensureContainerUp: async () => {} })
  const h = check.run('ex', 'alpha', 'sleep 1000')
  const caught = h.done.catch((e) => e)
  await new Promise((r) => setImmediate(r))
  assert.equal((await h.stop()).ok, false)
  const err = await caught
  assert.ok(err instanceof Error)
  assert.equal(/** @type {{ unconfirmed?: boolean }} */ (err).unconfirmed, true)
  assert.equal((await check.stopContainer('ex')).ok, false)
  running = false
  assert.deepEqual(await check.stopContainer('ex'), { ok: true })
})

test('CheckPort behind the broker: waits for its lease, a stop while waiting stops no container, the lease always goes back', async () => {
  fs.writeFileSync(path.join(GURT_ROOT, ws, 'workspace.json'), JSON.stringify({ repos: [{ name: 'alpha', url: 'x', check: 'npm test' }], envs: [] }))
  let spawned = 0
  let stopped = 0
  const containers = {
    status: () => 'running',
    spawnExec: () => {
      spawned++
      return child('ok 1\n', 0)
    },
    stop: async () => void stopped++,
    isRunning: async () => false
  }
  const leases = []
  const resources = {
    acquire(req) {
      const l = { req, released: 0, cancelled: 0 }
      l.granted = new Promise((r) => (l.grant = r))
      leases.push(l)
      return { id: `l${leases.length}`, granted: l.granted, cancel: () => (l.cancelled++, l.grant(false)), release: () => void l.released++, wait: () => undefined }
    },
    facts: () => ({ ws: 'w', title: 'Feature' })
  }
  const check = m.createCheckPort(containers, { ensureContainerUp: async () => {} }, undefined, resources)
  const seen = []
  const h = check.run('ex', 'alpha', 'npm test', {
    waiting: (w) => seen.push(['waiting', w.position, w.holders[0].label]),
    started: () => seen.push(['started']),
    progress: () => {}
  })
  assert.equal(leases[0].req.key, 'w/alpha', 'the weight history is per workspace and repo')
  assert.equal(leases[0].req.session, 'ex')
  leases[0].req.onWait({ position: 1, queued: 1, since: 'x', short: 'cpu', holders: [{ label: 'Other', kind: 'check', cpu: 2, mem: 0 }], used: { cpu: 2, mem: 0 }, budget: { cpu: 3, mem: 1 }, need: { cpu: 2, mem: 0 } })
  await new Promise((r) => setImmediate(r))
  assert.equal(spawned, 0, 'nothing runs while it waits')
  leases[0].grant(true)
  const ok = await h.done
  assert.equal(ok.code, 0)
  assert.deepEqual(seen, [['waiting', 1, 'Other'], ['started']])
  assert.equal(leases[0].released, 1)

  // A stop while waiting leaves the queue: no exec, no docker stop, done resolves code -1, the lease is given back.
  const w2 = check.run('ex', 'alpha', 'npm test')
  assert.deepEqual(await w2.stop(), { ok: true })
  const r2 = await w2.done
  assert.equal(r2.code, -1)
  assert.deepEqual(r2.tail, [])
  assert.equal(leases[1].cancelled, 1)
  assert.equal(spawned, 1)
  assert.equal(stopped, 0)
  // A check that cannot run gives its lease back too.
  const down = m.createCheckPort({ ...containers, status: () => 'stopped' }, { ensureContainerUp: async () => { throw new Error('no docker') } }, undefined, resources)
  const h3 = down.run('ex', 'alpha', 'npm test')
  leases[2].grant(true)
  await assert.rejects(h3.done, /no docker/)
  assert.equal(leases[2].released, 1)
})

// --- the review entry (requirements-rpm-review-entry §6.3, §8; phase 1) ----------------------------

/** git in `dir` with an identity, no global config needed. */
const gitIn = (dir, ...args) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { encoding: 'utf8' }).trim()

test('GitPort: the default branch from origin/HEAD, the merge-base with origin/<branch> (loose and packed refs), refusals', async () => {
  const mbTask = 'mb'
  const origin = path.join(GURT_ROOT, 'origin-beta.git')
  const seed = path.join(GURT_ROOT, 'seed-beta')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'trunk', origin])
  execFileSync('git', ['init', '-q', '-b', 'trunk', seed])
  fs.writeFileSync(path.join(seed, 'a.txt'), 'one\n')
  gitIn(seed, 'add', '-A')
  gitIn(seed, 'commit', '-q', '-m', 'one')
  gitIn(seed, 'push', '-q', origin, 'trunk')
  const clone = path.join(GURT_ROOT, ws, mbTask, 'beta')
  fs.mkdirSync(path.dirname(clone), { recursive: true })
  execFileSync('git', ['clone', '-q', origin, clone])
  const forkPoint = gitIn(clone, 'rev-parse', 'HEAD')
  gitIn(clone, 'checkout', '-q', '-b', mbTask)
  fs.writeFileSync(path.join(clone, 'b.txt'), 'branch work\n')
  gitIn(clone, 'add', '-A')
  gitIn(clone, 'commit', '-q', '-m', 'branch work')
  // origin's trunk moves on after the branch forked; the clone fetches it.
  fs.writeFileSync(path.join(seed, 'c.txt'), 'upstream\n')
  gitIn(seed, 'add', '-A')
  gitIn(seed, 'commit', '-q', '-m', 'upstream')
  gitIn(seed, 'push', '-q', origin, 'trunk')
  gitIn(clone, 'fetch', '-q', 'origin')

  const git = m.createGitPort()
  assert.equal(await git.defaultBranch(ws, mbTask, 'beta'), 'trunk', 'origin/HEAD, not a guess')
  assert.deepEqual(await git.mergeBase(ws, mbTask, 'beta', 'trunk'), { commit: forkPoint })
  // The whole branch is the diff, not the upstream commit.
  const d = await git.diff(ws, mbTask, 'beta', forkPoint, 10_000)
  assert.deepEqual(d.files, [{ path: 'b.txt', status: 'A' }])
  // Packed refs read the same.
  gitIn(clone, 'pack-refs', '--all')
  assert.ok(!fs.existsSync(path.join(clone, '.git', 'refs', 'remotes', 'origin', 'trunk')), 'the ref is packed now')
  assert.deepEqual(await git.mergeBase(ws, mbTask, 'beta', 'trunk'), { commit: forkPoint })
  // Refusals: a ref that is not there, a name that is not a branch.
  assert.deepEqual(await git.mergeBase(ws, mbTask, 'beta', 'nope'), { error: 'origin/nope is not in the clone' })
  assert.deepEqual(await git.mergeBase(ws, mbTask, 'beta', '../HEAD'), { error: 'not a branch name: "../HEAD"' })
  // No origin/HEAD at all: main.
  fs.rmSync(path.join(clone, '.git', 'refs', 'remotes', 'origin', 'HEAD'))
  assert.equal(await git.defaultBranch(ws, mbTask, 'beta'), 'main')
})

test('GitPort: an unborn repo\'s base is the empty tree, and its diff is everything in it', async () => {
  const dir = path.join(GURT_ROOT, ws, 'unborn', 'gamma')
  fs.mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-q', dir])
  fs.writeFileSync(path.join(dir, 'first.txt'), 'hello\n')
  const git = m.createGitPort()
  const mb = await git.mergeBase(ws, 'unborn', 'gamma', 'main')
  assert.deepEqual(mb, { commit: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', empty: true })
  const d = await git.diff(ws, 'unborn', 'gamma', mb.commit, 10_000)
  assert.deepEqual(d.files, [{ path: 'first.txt', status: 'A' }])
  assert.match(d.text, /\+hello/)
})

/** A stub github MCP server (§13 item 9): the real tool name and input, a fake body. */
function stubGithub(answer) {
  const seen = []
  const server = (ref, repo, dir) => {
    const s = new m.McpServer({ name: 'stub-github', version: '0' })
    s.registerTool('git_fetch', { description: 'stub', inputSchema: { ref: m.z.string() } }, async ({ ref: branch }) => {
      seen.push({ ref, repo, dir, branch })
      return answer(branch)
    })
    return s
  }
  return { server, seen }
}

test('ForgePort: refreshBase calls git_fetch on the repo\'s github MCP server, in process; an error is a detail, never a throw', async () => {
  const ok = stubGithub(() => ({ content: [{ type: 'text', text: 'fetched' }] }))
  const forge = m.createForgePort(ok.server)
  assert.deepEqual(await forge.refreshBase(ws, task, 'alpha', 'main'), { ok: true })
  assert.deepEqual(ok.seen, [{ ref: { workspace: ws, task, env: '' }, repo: 'alpha', dir: path.join(GURT_ROOT, ws, task, 'alpha'), branch: 'main' }])

  const bad = stubGithub(() => ({ content: [{ type: 'text', text: 'git access is blocked: no credential resolves' }], isError: true }))
  assert.deepEqual(await m.createForgePort(bad.server).refreshBase(ws, task, 'alpha', 'main'), { ok: false, detail: 'git access is blocked: no credential resolves' })

  const broken = m.createForgePort(() => {
    throw new Error('no server')
  })
  assert.deepEqual(await broken.refreshBase(ws, task, 'alpha', 'main'), { ok: false, detail: 'no server' })
})

test('github MCP: git_fetch is a read tool (read-only mode has it) and refuses what is not a branch name', async () => {
  const forge = m.createForgePort((ref, repo, dir) => m.makeMcpServer(ref, repo, dir, 'read-only'))
  for (const bad of ['-upload-pack=x', 'a..b', 'main:evil', '/abs', 'x.lock'])
    assert.deepEqual(await forge.refreshBase(ws, task, 'alpha', bad), { ok: false, detail: `not a branch name: "${bad}"` }, bad)
})

test('GitPort: an unborn sha256 repo — the sha256 empty tree, and diff resolves it', async () => {
  const dir = path.join(GURT_ROOT, ws, 'unborn256', 'delta')
  fs.mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-q', '--object-format=sha256', dir])
  fs.writeFileSync(path.join(dir, 'first.txt'), 'hello\n')
  const git = m.createGitPort()
  const mb = await git.mergeBase(ws, 'unborn256', 'delta', 'main')
  assert.deepEqual(mb, { commit: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321', empty: true })
  const d = await git.diff(ws, 'unborn256', 'delta', mb.commit, 10_000)
  assert.deepEqual(d.files, [{ path: 'first.txt', status: 'A' }])
  const [t] = await git.trees(ws, 'unborn256', ['delta'])
  assert.equal(t.tree.length, 64, 'the scratch repo speaks sha256')
})

// --- phase 4: reading a PR's head and posting a review (requirements-rpm-review-entry §8.2) -------

/** The tool names a github MCP server lists, through the in-process transport. */
async function toolNames(server) {
  const client = new m.Client({ name: 't', version: '0' })
  const [a, b] = m.InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  const names = (await client.listTools()).tools.map((t) => t.name).sort()
  await client.close()
  await server.close()
  return names
}

test('github MCP: get_pull_request and list_review_threads in both modes, create_pull_request_review only in full mode', async () => {
  const ref = { workspace: ws, task, env: '' }
  assert.deepEqual(await toolNames(m.makeMcpServer(ref, 'alpha', repoDir, 'read-only')), ['get_pull_request', 'git_fetch', 'git_pull', 'list_review_threads'])
  assert.deepEqual(await toolNames(m.makeMcpServer(ref, 'alpha', repoDir, 'full')), ['create_pull_request', 'create_pull_request_review', 'get_pull_request', 'git_fetch', 'git_pull', 'git_push', 'list_review_threads'])
})

test('github MCP: the review tool refuses a bad commit id or repository before any credential is resolved', async () => {
  const forge = m.createForgePort((ref, repo, dir) => m.makeMcpServer(ref, repo, dir, 'full'))
  const pr = { repo: 'alpha', host: 'github.com', owner: 'o', name: 'alpha', number: 7, url: 'u', title: 't', base: 'main', head: 'f' }
  assert.deepEqual(await forge.publishReview(ws, task, pr, { commitId: 'HEAD', body: 'b', comments: [] }), { error: 'not a commit id: "HEAD"' })
  assert.deepEqual(await forge.publishReview(ws, task, { ...pr, owner: '-x y' }, { commitId: 'a'.repeat(40), body: 'b', comments: [] }), { error: 'not a repository: "github.com/-x y/alpha"' })
})

test('ForgePort: prHead and publishReview over the github tools; a 422 is marked, errors are results', async () => {
  const seen = []
  const posts = []
  const server = (_ref, repo) => {
    const s = new m.McpServer({ name: 'stub-github', version: '0' })
    s.registerTool('get_pull_request', { description: 'stub', inputSchema: { number: m.z.number(), repo: m.z.string().optional() } }, async (a) => {
      seen.push({ clone: repo, ...a })
      return { content: [{ type: 'text', text: JSON.stringify({ number: a.number, state: 'OPEN', headRefOid: 'abc123' }) }] }
    })
    s.registerTool('create_pull_request_review', {
      description: 'stub',
      inputSchema: { number: m.z.number(), repo: m.z.string().optional(), commitId: m.z.string(), body: m.z.string(), comments: m.z.array(m.z.any()) }
    }, async (a) => {
      posts.push(a)
      return posts.length === 1
        ? { content: [{ type: 'text', text: 'gh: Pull request review thread line must be part of the diff (HTTP 422)' }], isError: true }
        : { content: [{ type: 'text', text: JSON.stringify({ url: 'https://ghe.example/o/alpha/pull/7#pullrequestreview-9' }) }] }
    })
    return s
  }
  const forge = m.createForgePort(server)
  const pr = { repo: 'alpha', host: 'ghe.example', owner: 'o', name: 'alpha', number: 7, url: 'u', title: 't', base: 'main', head: 'f' }
  assert.deepEqual(await forge.prHead(ws, task, pr), { state: 'OPEN', headOid: 'abc123' })
  assert.deepEqual(seen, [{ clone: 'alpha', number: 7, repo: 'ghe.example/o/alpha' }], 'off github.com the host is named')
  const review = { commitId: 'abc123', body: 'b', comments: [{ path: 'a.ts', line: 1, side: 'RIGHT', body: 'c' }] }
  const first = await forge.publishReview(ws, task, { ...pr, host: 'github.com' }, review)
  assert.equal(first.unprocessable, true)
  assert.match(first.error, /HTTP 422/)
  assert.equal(posts[0].repo, 'github.com/o/alpha', 'github.com is named too: GH_HOST may be an ssh alias')
  assert.deepEqual(await forge.publishReview(ws, task, pr, review), { url: 'https://ghe.example/o/alpha/pull/7#pullrequestreview-9' })
  const broken = m.createForgePort(() => {
    throw new Error('no server')
  })
  assert.deepEqual(await broken.prHead(ws, task, pr), { error: 'no server' })
  assert.deepEqual(await broken.publishReview(ws, task, pr, review), { error: 'no server' })
})

// --- phase 2: the PR field and the base check (requirements-rpm-review-entry §8.1, §11) ------------

test('the PR field\'s parser: #n, n, a PR URL (with a tail); anything else is a text for the form', () => {
  assert.deepEqual(m.parsePrInput('#123'), { number: 123 })
  assert.deepEqual(m.parsePrInput(' 7 '), { number: 7 })
  assert.deepEqual(m.parsePrInput('https://github.com/o/app/pull/42/files'), { number: 42, host: 'github.com', owner: 'o', name: 'app' })
  assert.deepEqual(m.parsePrInput('https://GHE.example/O/app/pull/3#discussion_r1'), { number: 3, host: 'ghe.example', owner: 'O', name: 'app' })
  assert.match(m.parsePrInput('#0').error, /starts at 1/)
  assert.match(m.parsePrInput('https://github.com/o/app/issues/4').error, /Not a pull request URL/)
  assert.match(m.parsePrInput('ftp://github.com/o/app/pull/4').error, /Not a pull request URL/)
  assert.match(m.parsePrInput('feature/export').error, /type its URL or #number/)
})

/** A stub github MCP server whose `get_pull_request` answers with `pr(args)` (JSON) or an error text. */
function stubPr(pr) {
  const seen = []
  const server = (ref, repo, dir) => {
    const s = new m.McpServer({ name: 'stub-github', version: '0' })
    s.registerTool('get_pull_request', { description: 'stub', inputSchema: { number: m.z.number(), repo: m.z.string().optional() } }, async (a) => {
      seen.push({ clone: repo, dir, ...a })
      const r = pr(a)
      return typeof r === 'string'
        ? { content: [{ type: 'text', text: r }], isError: true }
        : { content: [{ type: 'text', text: JSON.stringify(r) }] }
    })
    return s
  }
  return { server, seen }
}

const REPOS = async () => [
  { name: 'alpha', url: 'git@github.com:o/alpha.git' },
  { name: 'beta', url: 'https://github.com/o/beta.git' },
  { name: 'ghe', url: 'https://ghe.example/team/ghe' },
  { name: 'loc', url: '/home/u/.gurt/w/repos/loc.git', local: true }
]
/** ssh config, stubbed: `github.com-work` is an alias of github.com; every other host is itself. */
const sshAsked = []
const SSH = async (alias) => {
  sshAsked.push(alias)
  return alias === 'github.com-work' ? 'github.com' : alias
}
const GH = (a) => ({
  number: a.number, url: `https://${a.repo}/pull/${a.number}`, state: 'OPEN', title: 'Export', body: 'Adds CSV.',
  baseRefName: 'main', headRefName: 'feature/export', headRefOid: 'c0ffee', isCrossRepository: false
})

test('ForgePort.readPr: #n binds the anchor, a URL the write repo it names; the read is a PrRead with its description', async () => {
  const gh = stubPr(GH)
  const forge = m.createForgePort(gh.server, REPOS, SSH)
  fs.mkdirSync(repoDir, { recursive: true }) // alpha's clone
  const pr = await forge.readPr(ws, task, '#7', ['alpha', 'beta'])
  const { readAt, ...rest } = pr
  assert.ok(!Number.isNaN(Date.parse(readAt)))
  assert.deepEqual(rest, {
    repo: 'alpha', host: 'github.com', owner: 'o', name: 'alpha', number: 7, url: 'https://github.com/o/alpha/pull/7',
    title: 'Export', base: 'main', head: 'feature/export', headOid: 'c0ffee', body: 'Adds CSV.'
  })
  // The clone exists (the GitPort tests made it): the tool runs there, naming the repository with -R.
  assert.deepEqual(gh.seen[0], { clone: 'alpha', dir: repoDir, number: 7, repo: 'github.com/o/alpha' })
  // A URL names its repo: the second write repo; a draft with no clone yet runs in the workspace dir.
  const beta = await forge.readPr(ws, 'no-clone-yet', 'https://github.com/O/Beta/pull/3/files', ['alpha', 'beta'])
  assert.equal(beta.repo, 'beta')
  assert.deepEqual(gh.seen[1], { clone: 'beta', dir: path.join(GURT_ROOT, ws), number: 3, repo: 'github.com/o/beta' })
  // Off github.com the host is part of the repository.
  await forge.readPr(ws, task, 'https://ghe.example/team/ghe/pull/2', ['ghe'])
  assert.equal(gh.seen[2].repo, 'ghe.example/team/ghe')
})

test('ForgePort.readPr refuses: a URL of no write repo, a local repo, a closed or merged PR, a fork, a read error', async () => {
  const gh = stubPr((a) => (a.number === 404 ? 'gh: Could not resolve to a PullRequest with the number of 404.' : { ...GH(a), ...(a.number === 5 && { state: 'MERGED' }), ...(a.number === 6 && { isCrossRepository: true }) }))
  const forge = m.createForgePort(gh.server, REPOS, SSH)
  assert.match((await forge.readPr(ws, task, 'https://github.com/o/beta/pull/1', ['alpha'])).error, /none of this draft's repositories mounted for write/)
  assert.match((await forge.readPr(ws, task, 'https://gitlab.com/o/alpha/pull/1', ['alpha'])).error, /none of this draft's repositories/)
  assert.match((await forge.readPr(ws, task, '#1', ['loc'])).error, /local to gurt/)
  assert.match((await forge.readPr(ws, task, '#5', ['alpha'])).error, /^Pull request #5 is merged: there is nothing to finish\.$/)
  assert.match((await forge.readPr(ws, task, '#6', ['alpha'])).error, /comes from a fork/)
  assert.match((await forge.readPr(ws, task, '#404', ['alpha'])).error, /Could not resolve/)
  assert.match((await forge.readPr(ws, task, 'nope', ['alpha'])).error, /type its URL or #number/)
  assert.match((await forge.readPr(ws, task, '#1', [])).error, /No repository is mounted for write/)
  assert.equal(gh.seen.length, 3, 'only the reads that got past the binding reached the tool')
})

test('GitPort.isAncestor: a merge-base on the branch is; one a rebase dropped is not; the empty tree and an unborn HEAD are not applicable', async () => {
  const t = 'anc'
  const clone = path.join(GURT_ROOT, ws, t, 'eps')
  fs.mkdirSync(clone, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main', clone])
  const commit = (f) => {
    fs.writeFileSync(path.join(clone, f), `${f}\n`)
    gitIn(clone, 'add', '-A')
    gitIn(clone, 'commit', '-q', '-m', f)
    return gitIn(clone, 'rev-parse', 'HEAD')
  }
  const root = commit('root.txt')
  const old = commit('old-base.txt')
  gitIn(clone, 'checkout', '-q', '-b', t)
  commit('work.txt')
  const git = m.createGitPort()
  assert.equal(await git.isAncestor(ws, t, 'eps', old), true)
  // The branch is rebased onto root, dropping the old base.
  gitIn(clone, 'rebase', '-q', '--onto', root, old)
  assert.equal(await git.isAncestor(ws, t, 'eps', old), false)
  assert.equal(await git.isAncestor(ws, t, 'eps', root), true)
  assert.equal(await git.isAncestor(ws, t, 'eps', '4b825dc642cb6eb9a060e54bf8d69288fbee4904'), undefined, 'the empty tree is no commit')
  assert.equal(await git.isAncestor(ws, t, 'eps', 'f'.repeat(40)), undefined, 'a commit the clone lacks')
  assert.equal(await git.isAncestor(ws, t, 'eps', 'HEAD'), undefined, 'not a sha')
  const unborn = path.join(GURT_ROOT, ws, 'anc-unborn', 'eps')
  fs.mkdirSync(unborn, { recursive: true })
  execFileSync('git', ['init', '-q', unborn])
  assert.equal(await git.isAncestor(ws, 'anc-unborn', 'eps', root), undefined, 'an unborn HEAD')
})

test('ForgePort.readPr: an ssh alias remote is resolved to its host — #n and the PR URL both reach github.com', async () => {
  const gh = stubPr(GH)
  sshAsked.length = 0
  const repos = async () => [
    { name: 'work', url: 'git@github.com-work:team/app.git' },
    { name: 'web', url: 'https://github.com/team/web.git' }
  ]
  const forge = m.createForgePort(gh.server, repos, SSH)
  const byNumber = await forge.readPr(ws, task, '#7', ['work', 'web'])
  assert.equal(byNumber.host, 'github.com')
  assert.equal(gh.seen[0].repo, 'github.com/team/app', 'gh is sent to the real host, not the alias')
  const byUrl = await forge.readPr(ws, task, 'https://github.com/team/app/pull/7', ['work', 'web'])
  assert.equal(byUrl.repo, 'work')
  assert.ok(!sshAsked.includes('github.com') || sshAsked.every((h) => h === 'github.com-work'), 'an https remote is not looked up in ssh config')
  assert.deepEqual([...new Set(sshAsked)], ['github.com-work'])
})

test('branch names in any script: git_fetch and the merge-base take release/été; options, refspecs and ranges are still refused (review F7)', async () => {
  const forge = m.createForgePort((ref, repo, dir) => m.makeMcpServer(ref, repo, dir, 'read-only'))
  const r = await forge.refreshBase(ws, task, 'alpha', 'release/été')
  assert.doesNotMatch(r.detail ?? '', /not a branch name/, 'past the name check (the credential decides the rest)')
  for (const bad of ['-upload-pack=x', 'a..b', 'main:evil', '/abs', 'x.lock', 'a b', 'a@{1}'])
    assert.deepEqual(await forge.refreshBase(ws, task, 'alpha', bad), { ok: false, detail: `not a branch name: "${bad}"` }, bad)

  const t = 'uni'
  const origin = path.join(GURT_ROOT, 'origin-uni.git')
  const seed = path.join(GURT_ROOT, 'seed-uni')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  execFileSync('git', ['init', '-q', '-b', 'main', seed])
  fs.writeFileSync(path.join(seed, 'a.txt'), 'one\n')
  gitIn(seed, 'add', '-A')
  gitIn(seed, 'commit', '-q', '-m', 'one')
  gitIn(seed, 'push', '-q', origin, 'main:release/été')
  const clone = path.join(GURT_ROOT, ws, t, 'zeta')
  fs.mkdirSync(path.dirname(clone), { recursive: true })
  execFileSync('git', ['clone', '-q', '-b', 'release/été', origin, clone])
  const fork = gitIn(clone, 'rev-parse', 'HEAD')
  gitIn(clone, 'checkout', '-q', '-b', t)
  fs.writeFileSync(path.join(clone, 'b.txt'), 'work\n')
  gitIn(clone, 'add', '-A')
  gitIn(clone, 'commit', '-q', '-m', 'work')
  assert.deepEqual(await m.createGitPort().mergeBase(ws, t, 'zeta', 'release/été'), { commit: fork })
  assert.deepEqual(await m.createGitPort().mergeBase(ws, t, 'zeta', 'a..b'), { error: 'not a branch name: "a..b"' })
})

test('ForgePort: a missing remote branch and a definite PR refusal are told apart from a failed read (review F9)', async () => {
  const fetchStub = (text) => () => {
    const s = new m.McpServer({ name: 'stub-github', version: '0' })
    s.registerTool('git_fetch', { description: 'stub', inputSchema: { ref: m.z.string() } }, async () => ({ content: [{ type: 'text', text }], isError: true }))
    return s
  }
  assert.deepEqual(await m.createForgePort(fetchStub("fatal: couldn't find remote ref feature/x")).refreshBase(ws, task, 'alpha', 'feature/x'), {
    ok: false, detail: "fatal: couldn't find remote ref feature/x", missing: true
  })
  assert.deepEqual(await m.createForgePort(fetchStub('fatal: unable to access: Could not resolve host')).refreshBase(ws, task, 'alpha', 'feature/x'), {
    ok: false, detail: 'fatal: unable to access: Could not resolve host'
  })
  const gh = stubPr((a) => (a.number === 404 ? 'gh: HTTP 502' : { ...GH(a), state: 'MERGED' }))
  const forge = m.createForgePort(gh.server, REPOS, SSH)
  assert.equal((await forge.readPr(ws, task, '#5', ['alpha'])).refused, true, 'merged: a definite answer')
  assert.equal((await forge.readPr(ws, task, 'https://github.com/o/beta/pull/1', ['alpha'])).refused, true, 'no such PR here')
  assert.equal((await forge.readPr(ws, task, '#404', ['alpha'])).refused, undefined, 'a read that failed')
})

test('a branch with a dot ending a middle component (release./v2) is a branch, as git says; a trailing dot still is not (review F10)', async () => {
  execFileSync('git', ['check-ref-format', '--branch', 'release./v2'])
  const forge = m.createForgePort((ref, repo, dir) => m.makeMcpServer(ref, repo, dir, 'read-only'))
  assert.doesNotMatch((await forge.refreshBase(ws, task, 'alpha', 'release./v2')).detail ?? '', /not a branch name/)
  assert.deepEqual(await forge.refreshBase(ws, task, 'alpha', 'release.'), { ok: false, detail: 'not a branch name: "release."' })
  const t = 'dotted'
  const origin = path.join(GURT_ROOT, 'origin-dot.git')
  const seed = path.join(GURT_ROOT, 'seed-dot')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  execFileSync('git', ['init', '-q', '-b', 'main', seed])
  fs.writeFileSync(path.join(seed, 'a.txt'), 'one\n')
  gitIn(seed, 'add', '-A')
  gitIn(seed, 'commit', '-q', '-m', 'one')
  gitIn(seed, 'push', '-q', origin, 'main:release./v2')
  const clone = path.join(GURT_ROOT, ws, t, 'eta')
  fs.mkdirSync(path.dirname(clone), { recursive: true })
  execFileSync('git', ['clone', '-q', '-b', 'release./v2', origin, clone])
  const fork = gitIn(clone, 'rev-parse', 'HEAD')
  gitIn(clone, 'checkout', '-q', '-b', t)
  fs.writeFileSync(path.join(clone, 'b.txt'), 'work\n')
  gitIn(clone, 'add', '-A')
  gitIn(clone, 'commit', '-q', '-m', 'work')
  assert.deepEqual(await m.createGitPort().mergeBase(ws, t, 'eta', 'release./v2'), { commit: fork })
})

// --- phase 3: the PR's review threads (requirements-rpm-review-entry §8.3) ---------------------------------

test('ForgePort.reviewThreads over list_review_threads: unresolved, current, human threads and changes-requested bodies; errors are results', async () => {
  const seen = []
  const c = (author, body, bot = false) => ({ author, bot, body, url: `https://github.com/o/alpha/pull/7#${author}` })
  const read = {
    threads: [
      { resolved: false, outdated: false, path: 'src/a.ts', line: 3, comments: [c('alice', 'Off by one.'), c('dependabot', 'noted', true), c('bob', 'Yes.')] },
      { resolved: true, outdated: false, path: 'src/b.ts', line: 1, comments: [c('alice', 'resolved one')] },
      { resolved: false, outdated: true, path: 'src/c.ts', line: null, comments: [c('alice', 'outdated one')] },
      { resolved: false, outdated: false, path: 'src/d.ts', line: 9, comments: [c('lint-bot', 'bot one', true)] },
      { resolved: false, outdated: false, path: 'src/e.ts', line: null, comments: [c('carol', 'File-level remark.')] },
      { resolved: false, outdated: false, path: 'src/f.ts', line: 2, comments: [] },
      { resolved: false, outdated: false, path: 'src/g.ts', line: 42, side: 'LEFT', comments: [c('gina', 'Why drop this check?')] }
    ],
    reviews: [
      { state: 'CHANGES_REQUESTED', ...c('dave', 'Needs a migration.') },
      { state: 'CHANGES_REQUESTED', ...c('erin', '   ') },
      { state: 'COMMENTED', ...c('frank', 'Looks fine overall.') },
      { state: 'CHANGES_REQUESTED', ...c('ci-bot', 'Red.', true) }
    ]
  }
  const server = (_ref, repo) => {
    const s = new m.McpServer({ name: 'stub-github', version: '0' })
    s.registerTool('list_review_threads', { description: 'stub', inputSchema: { number: m.z.number(), repo: m.z.string().optional() } }, async (a) => {
      seen.push({ clone: repo, ...a })
      return a.number === 7
        ? { content: [{ type: 'text', text: JSON.stringify(read) }] }
        : { content: [{ type: 'text', text: 'pull request #8 was not found' }], isError: true }
    })
    return s
  }
  const forge = m.createForgePort(server)
  const pr = { repo: 'alpha', host: 'github.com', owner: 'o', name: 'alpha', number: 7, url: 'u', title: 't', base: 'main', head: 'f' }
  const got = await forge.reviewThreads(ws, task, pr)
  assert.deepEqual(seen, [{ clone: 'alpha', number: 7, repo: 'github.com/o/alpha' }])
  const plain = (x) => ({ author: x.author, body: x.body, url: x.url })
  assert.deepEqual(got, [
    { path: 'src/a.ts', line: 3, comments: [plain(c('alice', 'Off by one.')), plain(c('dependabot', 'noted')), plain(c('bob', 'Yes.'))] },
    { path: 'src/e.ts', comments: [plain(c('carol', 'File-level remark.'))] },
    { path: 'src/g.ts', baseLine: 42, comments: [plain(c('gina', 'Why drop this check?'))] },
    { comments: [plain(c('dave', 'Needs a migration.'))] }
  ])
  assert.deepEqual(await forge.reviewThreads(ws, task, { ...pr, number: 8 }), { error: 'pull request #8 was not found' })
  const broken = m.createForgePort(() => {
    throw new Error('no server')
  })
  assert.deepEqual(await broken.reviewThreads(ws, task, pr), { error: 'no server' })
})

test('github MCP: list_review_threads refuses a bad repository before any credential is resolved', async () => {
  const forge = m.createForgePort((ref, repo, dir) => m.makeMcpServer(ref, repo, dir, 'read-only'))
  const pr = { repo: 'alpha', host: 'github.com', owner: '-x y', name: 'alpha', number: 7, url: 'u', title: 't', base: 'main', head: 'f' }
  assert.deepEqual(await forge.reviewThreads(ws, task, pr), { error: 'not a repository: "github.com/-x y/alpha"' })
})

test('readReviewThreads pages every connection to its end: threads, a long thread\'s comments, the latest reviews; too many is an error', async () => {
  const cm = (i) => ({ body: `c${i}`, url: `u${i}`, author: { login: `p${i}`, __typename: 'User' } })
  const page = (nodes, next) => ({ pageInfo: { hasNextPage: !!next, endCursor: next ?? null }, nodes })
  const calls = []
  /** A fake GitHub: 2 pages of threads (the first thread with 150 comments), 2 pages of latest reviews. */
  const gql = async (query, vars, after) => {
    calls.push({ q: /node\(id/.test(query) ? 'comments' : /latestOpinionatedReviews/.test(query) ? 'reviews' : 'threads', vars, after })
    if (/node\(id/.test(query)) return { data: { node: { comments: page(Array.from({ length: 50 }, (_, i) => cm(100 + i))) } } }
    if (/latestOpinionatedReviews/.test(query)) {
      return after === 'r1'
        ? { data: { repository: { pullRequest: { latestOpinionatedReviews: page([{ state: 'CHANGES_REQUESTED', ...cm('late') }]) } } } }
        : { data: { repository: { pullRequest: { latestOpinionatedReviews: page(Array.from({ length: 100 }, (_, i) => ({ state: 'APPROVED', ...cm(`r${i}`) })), 'r1') } } } }
    }
    const thread = (id, comments) => ({ id, isResolved: false, isOutdated: false, path: 'a.ts', line: 1, comments })
    return after === 't1'
      ? { data: { repository: { pullRequest: { reviewThreads: page([thread('T2', page([cm('x')]))]) } } } }
      : { data: { repository: { pullRequest: { reviewThreads: page([thread('T1', page(Array.from({ length: 100 }, (_, i) => cm(i)), 'c1'))], 't1') } } } }
  }
  const r = await m.pagedReviewThreads(7, ['-f', 'owner=o', '-f', 'name=app', '-F', 'number=7'], gql)
  assert.equal(r.ok, true)
  assert.deepEqual(r.read.threads.map((t) => t.comments.length), [150, 1], 'the 101st comment and on are read')
  assert.equal(r.read.threads[0].comments[149].body, 'c149')
  assert.equal(r.read.reviews.length, 101)
  assert.deepEqual(r.read.reviews.at(-1), { author: 'plate', bot: false, body: 'clate', url: 'ulate', state: 'CHANGES_REQUESTED' }, 'a reviewer past the first page is read')
  assert.deepEqual(calls.filter((c) => c.q === 'comments'), [{ q: 'comments', vars: ['-f', 'id=T1'], after: 'c1' }])
  assert.deepEqual(calls.filter((c) => c.q === 'threads').map((c) => c.after), [undefined, 't1'])
  // Never-ending pages: refused, not read in part.
  const endless = async () => ({ data: { repository: { pullRequest: { reviewThreads: page([], 'more') } } } })
  assert.deepEqual(await m.pagedReviewThreads(7, [], endless), { ok: false, text: 'pull request #7 has more than 1000 review threads' })
  assert.deepEqual(await m.pagedReviewThreads(7, [], async () => ({ text: 'gh: HTTP 502' })), { ok: false, text: 'gh: HTTP 502' })
  assert.deepEqual(await m.pagedReviewThreads(7, [], async () => ({ data: { repository: null } })), { ok: false, text: 'pull request #7 was not found' })
})

test('GitPort.parentOf: a checkpoint commit gives the HEAD it was taken on; a root commit gives ""; a commit the clone lacks, undefined', async () => {
  const t = 'parents'
  const clone = path.join(GURT_ROOT, ws, t, 'theta')
  fs.mkdirSync(clone, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', t, clone])
  fs.writeFileSync(path.join(clone, 'a.txt'), 'one\n')
  gitIn(clone, 'add', '-A')
  gitIn(clone, 'commit', '-q', '-m', 'one')
  const root = gitIn(clone, 'rev-parse', 'HEAD')
  const checkpoint = gitIn(clone, 'commit-tree', `${root}^{tree}`, '-p', root, '-m', 'Gurt checkpoint')
  const git = m.createGitPort()
  assert.equal(await git.parentOf(ws, t, 'theta', checkpoint), root)
  assert.equal(await git.parentOf(ws, t, 'theta', root), '')
  assert.equal(await git.parentOf(ws, t, 'theta', '0'.repeat(40)), undefined)
  assert.equal(await git.parentOf(ws, t, 'theta', 'HEAD'), undefined, 'only a sha')
})
