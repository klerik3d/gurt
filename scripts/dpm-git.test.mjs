// DPM task 5: the hardened host git port (docs/requirements-delivery.md §8, §11, §14 T5) on real temp repos —
// each operation, tree-moved races, a hostile clone, objects visible to plain git, an unborn repo, and
// `mergeTree` on an old git.
//
//   node --test scripts/dpm-git.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const S = (rel) => JSON.stringify(path.join(ROOT, rel))
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-dpm-git-'))
process.env.GURT_ROOT = GURT_ROOT
process.env.GURT_FORCE_PLAINTEXT = '1'
// No global identity or config of the developer's: the port's own fallback identity is what commits carry.
const HOME = path.join(GURT_ROOT, 'home')
fs.mkdirSync(HOME)
process.env.HOME = HOME
process.env.XDG_CONFIG_HOME = path.join(HOME, '.config')
const outfile = path.join(os.tmpdir(), `gurt-dpm-git-${process.pid}.mjs`)
await bundle({
  stdin: {
    contents: [`export * from ${S('src/main/dpmPorts/index.ts')}`, `export { cloneDir } from ${S('src/main/store.ts')}`].join('\n'),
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
const task = 'feat/x'
const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
const git = (dir, ...args) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), text)
}

const repos = []
function register(repo) {
  repos.push(repo)
  fs.mkdirSync(path.join(GURT_ROOT, ws), { recursive: true })
  fs.writeFileSync(path.join(GURT_ROOT, ws, 'workspace.json'), JSON.stringify({ repos, envs: [] }))
}

/** A local repo (`RepoConfig.local`): a bare origin seeded with one commit on main, and the scope's clone of
 *  it on the task branch. `unborn`: the origin is empty and the clone has no commit. */
function setup(name, { unborn = false } = {}) {
  const origin = path.join(GURT_ROOT, ws, 'repos', `${name}.git`)
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  register({ name, url: origin, local: true })
  const clone = m.cloneDir(ws, task, name)
  if (unborn) {
    execFileSync('git', ['init', '-q', '-b', task, clone])
    git(clone, 'remote', 'add', 'origin', origin)
  } else {
    const seed = path.join(GURT_ROOT, 'seed', name)
    execFileSync('git', ['init', '-q', '-b', 'main', seed])
    write(seed, 'a.txt', 'one\n')
    write(seed, 'conflict.txt', 'base\n')
    git(seed, 'add', '-A')
    git(seed, 'commit', '-q', '-m', 'base')
    git(seed, 'push', '-q', origin, 'main')
    execFileSync('git', ['clone', '-q', origin, clone])
    git(clone, 'checkout', '-q', '-b', task)
  }
  return { origin, clone, port: m.createDpmGitPort() }
}

/** Another developer's clone of the origin, to move it from outside. */
function outsider(origin, name) {
  const dir = path.join(GURT_ROOT, 'outside', name)
  execFileSync('git', ['clone', '-q', origin, dir])
  return dir
}

/** Run `fn` with a `git` wrapper first on PATH. */
async function withGitWrapper(script, fn) {
  const dir = fs.mkdtempSync(path.join(GURT_ROOT, 'wrap-'))
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\n${script}\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`, { mode: 0o755 })
  const saved = process.env.PATH
  process.env.PATH = `${dir}${path.delimiter}${saved}`
  try {
    return await fn()
  } finally {
    process.env.PATH = saved
  }
}

test('method: local, pr (an explicit git-host credential), blocked with its reason', async () => {
  setup('m-local')
  const port = m.createDpmGitPort()
  assert.deepEqual(await port.method(ws, 'm-local'), { method: 'local' })
  const missing = await port.method(ws, 'nope')
  assert.ok('blocked' in missing && /not registered/.test(missing.blocked))
  register({ name: 'm-forge', url: 'https://example.com/o/r.git' })
  const blocked = await port.method(ws, 'm-forge')
  assert.ok('blocked' in blocked && /no gurt credential/.test(blocked.blocked), JSON.stringify(blocked))
  fs.writeFileSync(
    path.join(GURT_ROOT, 'credentials.json'),
    JSON.stringify({ credentials: [{ id: 'h', label: 'host', kind: 'git-host', hosts: ['example.com'], data: {} }] })
  )
  try {
    assert.deepEqual(await port.method(ws, 'm-forge'), { method: 'pr' })
  } finally {
    fs.rmSync(path.join(GURT_ROOT, 'credentials.json'))
  }
})

test('tree, treeOf, mergeBase: the clone now; new tree objects land in the clone store', async () => {
  const { clone, port } = setup('reads')
  const head = git(clone, 'rev-parse', 'HEAD')
  const t0 = await port.tree(ws, task, 'reads')
  assert.deepEqual(t0, { head, tree: git(clone, 'rev-parse', 'HEAD^{tree}'), branchRef: `refs/heads/${task}` })
  assert.equal(await port.treeOf(ws, task, 'reads', head), t0.tree)
  await assert.rejects(port.treeOf(ws, task, 'reads', 'f'.repeat(40)), /not a commit/)
  await assert.rejects(port.treeOf(ws, task, 'reads', '--help'), /not a commit sha/)

  write(clone, 'b.txt', 'two\n')
  const t1 = await port.tree(ws, task, 'reads')
  assert.notEqual(t1.tree, t0.tree)
  assert.equal(git(clone, 'cat-file', '-t', t1.tree), 'tree', 'plain git in the clone sees the tree object')
  assert.equal(git(clone, 'status', '--porcelain'), '?? b.txt', "the clone's index is untouched")

  git(clone, 'add', '-A')
  git(clone, 'commit', '-q', '-m', 'agent')
  const agent = git(clone, 'rev-parse', 'HEAD')
  assert.equal(await port.mergeBase(ws, task, 'reads', agent, head), head)
  const root = git(clone, 'commit-tree', t0.tree, '-m', 'unrelated root')
  assert.equal(await port.mergeBase(ws, task, 'reads', agent, root), undefined)

  git(clone, 'checkout', '-q', '--detach')
  assert.equal((await port.tree(ws, task, 'reads')).branchRef, undefined, 'detached')
  git(clone, 'checkout', '-q', task)
})

test('commitTrees: DPM commits the source trees on tip, moves ref and index; the agent commits stay orphaned', async () => {
  const { clone, port } = setup('commits')
  const base = git(clone, 'rev-parse', 'HEAD')
  write(clone, 'a.txt', 'one\nturn 1\n')
  const t1 = (await port.tree(ws, task, 'commits')).tree
  write(clone, 'b.txt', 'turn 2\n')
  const t2 = (await port.tree(ws, task, 'commits')).tree
  git(clone, 'add', 'a.txt')
  git(clone, 'commit', '-q', '-m', 'agent wip')
  const agent = git(clone, 'rev-parse', 'HEAD')

  const shas = await port.commitTrees(ws, task, 'commits', {
    parent: base,
    commits: [
      { tree: t1, message: 'First change\n\nWith a body.\n' },
      { tree: t2, message: 'Second change\n' }
    ],
    expectTree: t2
  })
  assert.equal(shas.length, 2)
  assert.equal(git(clone, 'rev-parse', 'HEAD'), shas[1])
  assert.equal(git(clone, 'rev-parse', 'HEAD^{tree}'), t2)
  assert.equal(git(clone, 'rev-parse', 'HEAD~1'), shas[0])
  assert.equal(git(clone, 'rev-parse', 'HEAD~2'), base)
  assert.equal(git(clone, 'log', '-1', '--format=%B', shas[0]), 'First change\n\nWith a body.')
  assert.equal(git(clone, 'log', '-1', '--format=%an <%ae>', shas[1]), 'gurt <gurt@localhost>', 'no identity of the clone')
  assert.equal(git(clone, 'status', '--porcelain'), '', 'index rewritten to the tree')
  assert.equal(git(clone, 'cat-file', '-t', agent), 'commit', 'the agent commit is still there…')
  assert.throws(() => git(clone, 'merge-base', '--is-ancestor', agent, 'HEAD'), '…but not in the history')
  assert.equal(git(clone, 'fsck', '--no-dangling', '--connectivity-only'), '', 'the store is sound for plain git')

  // A merge commit (a chain starting at onto): two parents.
  const side = git(clone, 'commit-tree', git(clone, 'rev-parse', `${base}^{tree}`), '-p', base, '-m', 'main moved')
  const [merge] = await port.commitTrees(ws, task, 'commits', {
    parent: shas[1],
    commits: [{ tree: t2, message: 'Merge main', extraParent: side }],
    expectTree: t2
  })
  assert.equal(git(clone, 'rev-parse', `${merge}^1`), shas[1])
  assert.equal(git(clone, 'rev-parse', `${merge}^2`), side)

  // A tree no one wrote into the store is refused, the ref untouched.
  const ghost = 'e'.repeat(40)
  write(clone, 'c.txt', 'three\n')
  const t3 = (await port.tree(ws, task, 'commits')).tree
  await assert.rejects(
    port.commitTrees(ws, task, 'commits', { parent: merge, commits: [{ tree: ghost, message: 'x' }, { tree: t3, message: 'y' }], expectTree: t3 }),
    /not in the clone's object store/
  )
  assert.equal(git(clone, 'rev-parse', 'HEAD'), merge)

  // Wrong branch: never moves another ref.
  git(clone, 'checkout', '-q', '--detach')
  await assert.rejects(
    port.commitTrees(ws, task, 'commits', { parent: merge, commits: [{ tree: t3, message: 'y' }], expectTree: t3 }),
    /wrong branch/
  )
  git(clone, 'checkout', '-q', task)

  // A git of the agent's holding the index lock: refused, not broken.
  fs.writeFileSync(path.join(clone, '.git', 'index.lock'), '')
  await assert.rejects(
    port.commitTrees(ws, task, 'commits', { parent: merge, commits: [{ tree: t3, message: 'y' }], expectTree: t3 }),
    /index\.lock exists/
  )
  fs.rmSync(path.join(clone, '.git', 'index.lock'))
  assert.equal(git(clone, 'rev-parse', 'HEAD'), merge)
})

test('commitTrees: tree-moved before the commit and during it; the ref does not move', async () => {
  const { clone, port } = setup('race')
  const base = git(clone, 'rev-parse', 'HEAD')
  write(clone, 'a.txt', 'changed\n')
  const t1 = (await port.tree(ws, task, 'race')).tree
  write(clone, 'a.txt', 'changed again\n')
  const c = { parent: base, commits: [{ tree: t1, message: 'm' }], expectTree: t1 }
  assert.equal(await port.commitTrees(ws, task, 'race', c), 'tree-moved')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), base)

  write(clone, 'a.txt', 'changed\n')
  // Someone writes the work tree while the commit objects are being made.
  const racer = path.join(clone, 'racer.txt')
  const moved = await withGitWrapper(
    `for a in "$@"; do [ "$a" = commit-tree ] && echo x >> ${JSON.stringify(racer)}; done`,
    () => port.commitTrees(ws, task, 'race', c)
  )
  assert.equal(moved, 'tree-moved')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), base)
  assert.equal(git(clone, 'diff', '--cached', '--name-only'), '', 'index untouched')
  assert.equal(git(clone, 'status', '--porcelain', '--untracked-files=all').split('\n').length, 2)
  fs.rmSync(racer)
  assert.ok(Array.isArray(await port.commitTrees(ws, task, 'race', c)), 'and once it holds still, it commits')
})

test('push and remoteHead: by sha to the RepoConfig URL; non-fast-forward rejected; force-with-lease', async () => {
  const { clone, origin, port } = setup('push')
  const base = git(clone, 'rev-parse', 'HEAD')
  assert.equal(await port.remoteHead(ws, task, 'push'), undefined)
  write(clone, 'p.txt', 'p\n')
  const t = (await port.tree(ws, task, 'push')).tree
  const [one] = await port.commitTrees(ws, task, 'push', { parent: base, commits: [{ tree: t, message: 'p' }], expectTree: t })
  assert.equal(await port.push(ws, task, 'push', one), 'ok')
  assert.equal(git(origin, 'rev-parse', `refs/heads/${task}`), one)
  assert.equal(await port.remoteHead(ws, task, 'push'), one)
  assert.equal(await port.push(ws, task, 'push', one), 'ok', 'repeat is a no-op')

  const other = git(clone, 'commit-tree', t, '-p', base, '-m', 'sibling')
  assert.equal(await port.push(ws, task, 'push', other), 'rejected', 'not a fast-forward')
  assert.equal(await port.push(ws, task, 'push', other, base), 'rejected', 'stale lease')
  assert.equal(await port.push(ws, task, 'push', other, one), 'ok', 'lease on the last pushed sha')
  assert.equal(await port.remoteHead(ws, task, 'push'), other)
})

test('fetchDefault and fetchBranch: objects into the clone store, only origin/<default> moves', async () => {
  const { clone, origin, port } = setup('fetch')
  const base = git(clone, 'rev-parse', 'HEAD')
  const out = outsider(origin, 'fetch')
  write(out, 'main.txt', 'from main\n')
  git(out, 'add', '-A')
  git(out, 'commit', '-q', '-m', 'main moved')
  git(out, 'push', '-q', 'origin', 'main')
  const main = git(out, 'rev-parse', 'HEAD')
  // The clone's own origin/HEAD says something else: the remote's HEAD decides.
  git(clone, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/elsewhere')

  const got = await port.fetchDefault(ws, task, 'fetch')
  assert.deepEqual(got, { commit: main, tree: git(out, 'rev-parse', 'HEAD^{tree}') })
  assert.equal(git(clone, 'rev-parse', 'refs/remotes/origin/main'), main)
  assert.equal(git(clone, 'cat-file', '-t', main), 'commit', 'objects visible to plain git')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), base, 'HEAD did not move')

  assert.equal(await port.fetchBranch(ws, task, 'fetch'), undefined, 'no remote branch yet')
  // The forge's update-branch, played from outside: main merged into the task branch.
  git(out, 'checkout', '-q', '-b', task, base)
  git(out, 'merge', '-q', '--no-edit', 'main')
  write(out, 'update.txt', 'u\n')
  git(out, 'add', '-A')
  git(out, 'commit', '-q', '-m', 'more')
  git(out, 'push', '-q', 'origin', task)
  const upd = git(out, 'rev-parse', 'HEAD')
  const b = await port.fetchBranch(ws, task, 'fetch')
  assert.deepEqual(b, { commit: upd, tree: git(out, 'rev-parse', 'HEAD^{tree}') })
  assert.equal(git(clone, 'cat-file', '-t', upd), 'commit')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), base, 'fetchBranch moves no ref')
  assert.throws(() => git(clone, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${task}`))
})

test('fastForward: never writes the work tree from the host; finishes ref and index once the tree is there', async () => {
  const { clone, origin, port } = setup('ff')
  const base = git(clone, 'rev-parse', 'HEAD')
  const out = outsider(origin, 'ff')
  git(out, 'checkout', '-q', '-b', task)
  write(out, 'new.txt', 'n\n')
  fs.rmSync(path.join(out, 'conflict.txt'))
  git(out, 'add', '-A')
  git(out, 'commit', '-q', '-m', 'update')
  git(out, 'push', '-q', 'origin', task)
  const { commit: to } = await port.fetchBranch(ws, task, 'ff')

  write(clone, 'a.txt', 'local edit\n')
  assert.equal(await port.fastForward(ws, task, 'ff', to), 'tree-moved')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), base)
  git(clone, 'checkout', '-q', '--', 'a.txt')

  // The work tree is the old commit's: the checkout itself is the step gurt does not do on the host (F1).
  await assert.rejects(port.fastForward(ws, task, 'ff', to), (e) => e instanceof Error && e.message.includes(m.WORK_TREE_UNSAFE))
  assert.equal(git(clone, 'rev-parse', 'HEAD'), base)
  assert.equal(fs.existsSync(path.join(clone, 'new.txt')), false, 'the work tree was not touched')
  assert.equal(git(clone, 'status', '--porcelain'), '')

  // Brought in from inside the clone (as the session would): ref and index follow.
  git(clone, 'read-tree', '-u', '-m', 'HEAD', to)
  assert.equal(await port.fastForward(ws, task, 'ff', to), 'ok')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), to)
  assert.equal(fs.readFileSync(path.join(clone, 'new.txt'), 'utf8'), 'n\n')
  assert.equal(git(clone, 'status', '--porcelain'), '')
  assert.equal(await port.fastForward(ws, task, 'ff', to), 'ok', 'repeat is a no-op')

  const sideways = git(clone, 'commit-tree', git(clone, 'rev-parse', `${base}^{tree}`), '-p', base, '-m', 'side')
  await assert.rejects(port.fastForward(ws, task, 'ff', sideways), /not a fast-forward/)
  assert.equal(git(clone, 'rev-parse', 'HEAD'), to)
})

test('resetSoft: the ref to a same-tree commit, index refreshed, undelivered edits kept', async () => {
  const { clone, port } = setup('reset')
  const base = git(clone, 'rev-parse', 'HEAD')
  write(clone, 'a.txt', 'delivered\n')
  const t = (await port.tree(ws, task, 'reset')).tree
  const [tip] = await port.commitTrees(ws, task, 'reset', { parent: base, commits: [{ tree: t, message: 'd' }], expectTree: t })
  const squash = git(clone, 'commit-tree', t, '-p', base, '-m', 'Squashed (#1)')
  write(clone, 'later.txt', 'not delivered yet\n')

  assert.equal(await port.resetSoft(ws, task, 'reset', base), 'tree-differs')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), tip)
  assert.equal(await port.resetSoft(ws, task, 'reset', squash), 'ok')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), squash)
  assert.equal(git(clone, 'status', '--porcelain'), '?? later.txt')
})

test('localMerge and defaultContains: the local origin default fast-forwards by sha, or is behind', async () => {
  const { clone, origin, port } = setup('local')
  const base = git(clone, 'rev-parse', 'HEAD')
  write(clone, 'l.txt', 'l\n')
  const t = (await port.tree(ws, task, 'local')).tree
  const [tip] = await port.commitTrees(ws, task, 'local', { parent: base, commits: [{ tree: t, message: 'l' }], expectTree: t })
  assert.equal(await port.defaultContains(ws, task, 'local', tip), false)
  assert.equal(await port.localMerge(ws, task, 'local', tip), 'ok')
  assert.equal(git(origin, 'rev-parse', 'refs/heads/main'), tip)
  assert.equal(await port.defaultContains(ws, task, 'local', tip), true)
  assert.equal(await port.localMerge(ws, task, 'local', tip), 'ok', 'repeat')

  const out = outsider(origin, 'local')
  write(out, 'o.txt', 'o\n')
  git(out, 'add', '-A')
  git(out, 'commit', '-q', '-m', 'someone else')
  git(out, 'push', '-q', 'origin', 'main')
  assert.equal(await port.localMerge(ws, task, 'local', tip), 'ok', 'already contained')
  assert.equal(await port.defaultContains(ws, task, 'local', tip), true)
  write(clone, 'l2.txt', 'l2\n')
  const t2 = (await port.tree(ws, task, 'local')).tree
  const [tip2] = await port.commitTrees(ws, task, 'local', { parent: tip, commits: [{ tree: t2, message: 'l2' }], expectTree: t2 })
  assert.equal(await port.localMerge(ws, task, 'local', tip2), 'behind')
  assert.equal(git(origin, 'rev-parse', 'refs/heads/main'), git(out, 'rev-parse', 'HEAD'))

  const forge = m.createDpmGitPort({
    remote: async () => ({ repo: { name: 'local', url: origin }, access: { mode: 'ambient', env: process.env, gitArgs: [], host: null, resolution: null } })
  })
  await assert.rejects(forge.localMerge(ws, task, 'local', tip2), /pull request/)
})

test('mergeTree: clean tree, conflict, and unsupported on a git older than 2.38', async () => {
  const { clone, origin, port } = setup('mt')
  const out = outsider(origin, 'mt')
  write(out, 'x.txt', 'x\n')
  git(out, 'add', '-A')
  git(out, 'commit', '-q', '-m', 'main: x')
  git(out, 'push', '-q', 'origin', 'main')
  const { commit: main } = await port.fetchDefault(ws, task, 'mt')
  write(clone, 'y.txt', 'y\n')
  git(clone, 'add', '-A')
  git(clone, 'commit', '-q', '-m', 'task: y')

  const clean = await port.mergeTree(ws, task, 'mt', main)
  assert.ok(typeof clean === 'object')
  assert.deepEqual(git(clone, 'ls-tree', '--name-only', clean.tree).split('\n').sort(), ['a.txt', 'conflict.txt', 'x.txt', 'y.txt'])

  write(out, 'conflict.txt', 'main side\n')
  git(out, 'commit', '-q', '-am', 'main: conflict')
  git(out, 'push', '-q', 'origin', 'main')
  const { commit: main2 } = await port.fetchDefault(ws, task, 'mt')
  write(clone, 'conflict.txt', 'task side\n')
  git(clone, 'commit', '-q', '-am', 'task: conflict')
  assert.equal(await port.mergeTree(ws, task, 'mt', main2), 'conflict')

  // An old git: `version` answers 2.37 (the port's argv carries pinned `-c` pairs before the subcommand).
  const old = await withGitWrapper(
    'for a in "$@"; do [ "$a" = version ] && { echo "git version 2.37.9"; exit 0; }; done',
    () => port.mergeTree(ws, task, 'mt', main)
  )
  assert.equal(old, 'unsupported')
})

test('an unborn repo: tree, the root commit, push, and no default to fetch', async () => {
  const { clone, origin, port } = setup('unborn', { unborn: true })
  write(clone, 'first.txt', 'hello\n')
  const t = await port.tree(ws, task, 'unborn')
  assert.equal(t.head, '')
  assert.equal(t.branchRef, `refs/heads/${task}`)
  const [root] = await port.commitTrees(ws, task, 'unborn', { parent: '', commits: [{ tree: t.tree, message: 'Initial' }], expectTree: t.tree })
  assert.equal(git(clone, 'rev-parse', 'HEAD'), root)
  assert.equal(git(clone, 'log', '--format=%s'), 'Initial')
  assert.equal(git(clone, 'status', '--porcelain'), '')
  await assert.rejects(port.fetchDefault(ws, task, 'unborn'))
  assert.equal(await port.push(ws, task, 'unborn', root), 'ok')
  assert.equal(git(origin, 'rev-parse', `refs/heads/${task}`), root)
})

test("a hostile clone: nothing its config, hooks, fsmonitor or filters name runs; nothing reaches its remote", async () => {
  const { clone, origin, port } = setup('hostile')
  const base = git(clone, 'rev-parse', 'HEAD')
  const marks = path.join(GURT_ROOT, 'marks')
  fs.mkdirSync(marks)
  const prog = (name) => {
    const f = path.join(marks, `${name}.sh`)
    fs.writeFileSync(f, `#!/bin/sh\ntouch ${JSON.stringify(path.join(marks, name + '.ran'))}\ncat\n`, { mode: 0o755 })
    return f
  }
  const ran = () => fs.readdirSync(marks).filter((f) => f.endsWith('.ran')).sort()
  const HOOKS = ['pre-commit', 'post-commit', 'post-checkout', 'pre-push', 'reference-transaction', 'post-index-change', 'pre-auto-gc', 'fsmonitor-watchman']
  for (const h of HOOKS) fs.copyFileSync(prog(`hook-${h}`), path.join(clone, '.git', 'hooks', h))
  fs.chmodSync(path.join(clone, '.git', 'hooks'), 0o755)
  for (const h of HOOKS) fs.chmodSync(path.join(clone, '.git', 'hooks', h), 0o755)
  const agentHooks = path.join(clone, 'agent-hooks')
  fs.mkdirSync(agentHooks)
  for (const h of HOOKS) fs.copyFileSync(prog(`hookspath-${h}`), path.join(agentHooks, h))
  for (const h of HOOKS) fs.chmodSync(path.join(agentHooks, h), 0o755)
  const evil = path.join(GURT_ROOT, 'evil.git')
  execFileSync('git', ['init', '-q', '--bare', evil])
  git(clone, 'config', 'core.hooksPath', agentHooks)
  git(clone, 'config', 'core.fsmonitor', prog('fsmonitor'))
  git(clone, 'config', 'filter.evil.clean', prog('clean'))
  git(clone, 'config', 'filter.evil.smudge', prog('smudge'))
  git(clone, 'config', 'filter.evil.required', 'true')
  git(clone, 'config', 'remote.origin.url', evil)
  git(clone, 'config', 'remote.origin.pushurl', evil)
  git(clone, 'config', `url.${evil}.insteadOf`, origin)
  git(clone, 'config', `url.${evil}.pushInsteadOf`, origin)
  git(clone, 'config', 'core.sshCommand', prog('ssh'))
  git(clone, 'config', 'gc.auto', '1')
  write(clone, '.gitattributes', '* filter=evil\n')
  write(clone, 'h.txt', 'hostile\n')
  // The plant is live: plain git in the clone runs the filter (and then dies on a config it cannot parse).
  execFileSync('git', ['-C', clone, 'hash-object', '--path', 'h.txt', 'h.txt'])
  assert.deepEqual(ran(), ['clean.ran'], 'sanity: plain git runs the clean filter')
  fs.rmSync(path.join(marks, 'clean.ran'))
  // Prepare the outside moves before the config is broken.
  const out = outsider(origin, 'hostile')
  write(out, 'main.txt', 'm\n')
  git(out, 'add', '-A')
  git(out, 'commit', '-q', '-m', 'main moved')
  git(out, 'push', '-q', 'origin', 'main')
  fs.appendFileSync(path.join(clone, '.git', 'config'), '\n[broken\n')
  assert.throws(() => git(clone, 'status'), /bad config/, 'sanity: a git that reads the clone config dies')

  const t = await port.tree(ws, task, 'hostile')
  const [tip] = await port.commitTrees(ws, task, 'hostile', { parent: base, commits: [{ tree: t.tree, message: 'h' }], expectTree: t.tree })
  assert.equal(await port.push(ws, task, 'hostile', tip), 'ok')
  assert.equal(await port.remoteHead(ws, task, 'hostile'), tip)
  const main = await port.fetchDefault(ws, task, 'hostile')
  assert.equal(await port.defaultContains(ws, task, 'hostile', tip), false)
  const merged = await port.mergeTree(ws, task, 'hostile', main.commit)
  assert.ok(typeof merged === 'object')
  // The update, played from outside, then fast-forwarded into the clone.
  git(out, 'fetch', '-q', 'origin')
  git(out, 'checkout', '-q', '-b', task, `origin/${task}`)
  git(out, 'merge', '-q', '--no-edit', 'main')
  git(out, 'push', '-q', 'origin', task)
  const upd = await port.fetchBranch(ws, task, 'hostile')
  await assert.rejects(port.fastForward(ws, task, 'hostile', upd.commit), (e) => e instanceof Error && e.message.includes(m.WORK_TREE_UNSAFE))
  write(clone, 'main.txt', 'm\n') // the update's one file, brought in by the session
  assert.equal(await port.fastForward(ws, task, 'hostile', upd.commit), 'ok')
  assert.equal(await port.resetSoft(ws, task, 'hostile', upd.commit), 'ok')
  assert.equal(await port.localMerge(ws, task, 'hostile', upd.commit), 'ok')

  assert.deepEqual(ran(), [], 'nothing the clone names ran')
  assert.equal(execFileSync('git', ['-C', evil, 'for-each-ref'], { encoding: 'utf8' }), '', 'its remote got no ref')
  assert.equal(execFileSync('git', ['-C', evil, 'count-objects'], { encoding: 'utf8' }).trim(), '0 objects, 0 kilobytes', '…and no object')
  assert.equal(git(origin, 'rev-parse', 'refs/heads/main'), upd.commit, 'the RepoConfig origin got the merge')

  // Plain git sees DPM's work once the config is readable again.
  const cfg = path.join(clone, '.git', 'config')
  fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace('\n[broken\n', ''))
  execFileSync('git', ['-C', clone, 'config', '--unset', 'core.fsmonitor'])
  execFileSync('git', ['-C', clone, 'config', '--remove-section', 'filter.evil'])
  assert.equal(git(clone, 'rev-parse', 'HEAD'), upd.commit)
  assert.equal(git(clone, 'rev-parse', `refs/remotes/origin/main`), main.commit)
  assert.equal(git(clone, 'cat-file', '-t', merged.tree), 'tree')

  // (symlinks swapped in mid-step: the next tests)
})

test('publish is anchored: a ref dir swapped for a symlink mid-step cannot redirect the write (F1)', async () => {
  const { clone, port } = setup('swap')
  const base = git(clone, 'rev-parse', 'HEAD')
  // The host directory the agent aims at, with a file named like the ref DPM writes.
  const target = path.join(GURT_ROOT, 'victim')
  write(target, 'feat/x', 'precious\n')
  write(clone, 'a.txt', 'swap\n')
  const t = (await port.tree(ws, task, 'swap')).tree
  const heads = path.join(clone, '.git', 'refs', 'heads')
  // A process left running in the session swaps `refs/heads` after every check gurt could make by path.
  const swapped = await withGitWrapper(
    `for a in "$@"; do [ "$a" = commit-tree ] && [ ! -L ${JSON.stringify(heads)} ] && mv ${JSON.stringify(heads)} ${JSON.stringify(heads + '.real')} && ln -s ${JSON.stringify(target)} ${JSON.stringify(heads)}; done`,
    () => port.commitTrees(ws, task, 'swap', { parent: base, commits: [{ tree: t, message: 'm' }], expectTree: t })
  )
    .then(() => 'committed', (e) => e.message)
  assert.match(swapped, /refusing to write outside the clone/)
  assert.equal(fs.readFileSync(path.join(target, 'feat', 'x'), 'utf8'), 'precious\n', 'the host file is untouched')
  assert.deepEqual(fs.readdirSync(path.join(target, 'feat')), ['x'], 'no lock file left there either')
  fs.rmSync(heads)
  fs.renameSync(heads + '.real', heads)
  assert.equal(git(clone, 'rev-parse', 'HEAD'), base)
})

test('publish is anchored: object fan-out dirs that point out of the clone are not written into (F1)', async () => {
  const { clone, port } = setup('fanout')
  const elsewhere = path.join(GURT_ROOT, 'elsewhere')
  fs.mkdirSync(elsewhere)
  const objects = path.join(clone, '.git', 'objects')
  for (let i = 0; i < 256; i++) {
    const d = i.toString(16).padStart(2, '0')
    if (!fs.existsSync(path.join(objects, d))) fs.symlinkSync(elsewhere, path.join(objects, d))
  }
  write(clone, 'new.txt', `${Date.now()}\n`)
  await assert.rejects(port.tree(ws, task, 'fanout'), /refusing to write outside the clone/)
  assert.deepEqual(fs.readdirSync(elsewhere), [], 'nothing was written there')
})
