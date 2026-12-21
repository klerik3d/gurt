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
    contents: [`export { push as manualPush } from ${S('src/main/changes.ts')}`, `export * from ${S('src/main/dpmPorts/index.ts')}`, `export { cloneDir } from ${S('src/main/store.ts')}`].join('\n'),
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

  // firstParents (the commit probe, T9): newest first, along first parents only, with trees and parents.
  const fp = await port.firstParents(ws, task, 'commits', merge, 3)
  assert.deepEqual(fp, [
    { sha: merge, tree: t2, parents: [shas[1], side], message: 'Merge main' },
    { sha: shas[1], tree: t2, parents: [shas[0]], message: 'Second change\n' },
    { sha: shas[0], tree: t1, parents: [base], message: 'First change\n\nWith a body.\n' }
  ])
  const root = await port.firstParents(ws, task, 'commits', base, 5)
  assert.deepEqual(root, [{ sha: base, tree: git(clone, 'rev-parse', `${base}^{tree}`), parents: [], message: 'base\n' }], 'stops at the root')
  await assert.rejects(port.firstParents(ws, task, 'commits', '--all', 1), /not a commit sha/)
  await assert.rejects(port.firstParents(ws, task, 'commits', 'e'.repeat(40), 1), /not a commit/)
  await assert.rejects(port.firstParents(ws, task, 'commits', merge, 0), /not 1\.\.1000/)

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
  assert.deepEqual(got, { commit: main, tree: git(out, 'rev-parse', 'HEAD^{tree}'), branch: 'main' })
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

test('fastForward: the work tree from the old commit to the new one, anchored; ref and index follow', async () => {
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

  // The work tree is the old commit's: the host brings the new one in (T10), one anchored name at a time.
  fs.appendFileSync(path.join(clone, '.git', 'info', 'exclude'), 'ignored/\n')
  write(clone, 'ignored/keep.txt', 'untracked\n') // ignored, not tracked: left alone
  assert.equal(await port.fastForward(ws, task, 'ff', to), 'ok')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), to)
  assert.equal(fs.readFileSync(path.join(clone, 'new.txt'), 'utf8'), 'n\n')
  assert.equal(fs.existsSync(path.join(clone, 'conflict.txt')), false, 'a deleted file goes')
  assert.equal(fs.readFileSync(path.join(clone, 'ignored', 'keep.txt'), 'utf8'), 'untracked\n')
  fs.rmSync(path.join(clone, 'ignored'), { recursive: true })
  assert.equal(git(clone, 'status', '--porcelain'), '')
  assert.equal(await port.fastForward(ws, task, 'ff', to), 'ok', 'repeat is a no-op')

  const sideways = git(clone, 'commit-tree', git(clone, 'rev-parse', `${base}^{tree}`), '-p', base, '-m', 'side')
  await assert.rejects(port.fastForward(ws, task, 'ff', sideways), /not a fast-forward/)
  assert.equal(git(clone, 'rev-parse', 'HEAD'), to)
})

test('fastForward: modes, symlinks, a file that becomes a dir and back, emptied dirs removed', async () => {
  const { clone, origin, port } = setup('ffkinds')
  const base = git(clone, 'rev-parse', 'HEAD')
  const out = outsider(origin, 'ffkinds')
  git(out, 'checkout', '-q', '-b', task)
  write(out, 'gone/deep/x.txt', 'x\n')
  write(out, 'd', 'a file first\n')
  git(out, 'add', '-A')
  git(out, 'commit', '-q', '-m', 'one')
  git(out, 'push', '-q', 'origin', task)
  const one = (await port.fetchBranch(ws, task, 'ffkinds')).commit
  assert.equal(await port.fastForward(ws, task, 'ffkinds', one), 'ok')
  assert.equal(fs.readFileSync(path.join(clone, 'gone', 'deep', 'x.txt'), 'utf8'), 'x\n')

  fs.rmSync(path.join(out, 'gone', 'deep'), { recursive: true })
  write(out, 'gone2/sub/y.txt', 'y\n')
  fs.rmSync(path.join(out, 'gone'), { recursive: true })
  fs.rmSync(path.join(out, 'd'))
  write(out, 'd/inner.txt', 'now a dir\n')
  write(out, 'bin/run.sh', '#!/bin/sh\necho hi\n')
  fs.chmodSync(path.join(out, 'bin', 'run.sh'), 0o755)
  fs.symlinkSync('a.txt', path.join(out, 'link'))
  git(out, 'add', '-A')
  git(out, 'commit', '-q', '-m', 'two')
  git(out, 'push', '-q', 'origin', task)
  const two = (await port.fetchBranch(ws, task, 'ffkinds')).commit
  assert.equal(await port.fastForward(ws, task, 'ffkinds', two), 'ok')
  assert.equal(fs.existsSync(path.join(clone, 'gone')), false, 'emptied dirs removed')
  assert.equal(fs.readFileSync(path.join(clone, 'gone2', 'sub', 'y.txt'), 'utf8'), 'y\n')
  assert.equal(fs.readFileSync(path.join(clone, 'd', 'inner.txt'), 'utf8'), 'now a dir\n')
  assert.ok(fs.statSync(path.join(clone, 'bin', 'run.sh')).mode & 0o100, 'executable')
  assert.equal(fs.readlinkSync(path.join(clone, 'link')), 'a.txt')
  assert.equal(git(clone, 'status', '--porcelain'), '')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), two)
  assert.notEqual(base, two)
})

test('fastForward: a dir that becomes a file; it never overwrites an ignored file the update starts tracking (F8)', async () => {
  const { clone, origin, port } = setup('ffignored')
  const out = outsider(origin, 'ffignored')
  git(out, 'checkout', '-q', '-b', task)
  write(out, '.gitignore', '.env\n')
  write(out, 'cfg/a.txt', 'a\n')
  git(out, 'add', '-A')
  git(out, 'commit', '-q', '-m', 'ignore .env')
  git(out, 'push', '-q', 'origin', task)
  const one = (await port.fetchBranch(ws, task, 'ffignored')).commit
  assert.equal(await port.fastForward(ws, task, 'ffignored', one), 'ok')
  write(clone, '.env', 'SECRET=mine\n') // the session's private, ignored file

  // The update force-adds a template at that path, and turns the dir `cfg` into a file.
  write(out, '.env', 'SECRET=change-me\n')
  git(out, 'add', '-f', '.env')
  fs.rmSync(path.join(out, 'cfg'), { recursive: true })
  write(out, 'cfg', 'a file now\n')
  write(out, 'other.txt', 'o\n')
  git(out, 'add', '-A')
  git(out, 'commit', '-q', '-m', 'template')
  git(out, 'push', '-q', 'origin', task)
  const two = (await port.fetchBranch(ws, task, 'ffignored')).commit
  await assert.rejects(port.fastForward(ws, task, 'ffignored', two), /\.env exists but is not tracked: the update would overwrite it/)
  assert.equal(fs.readFileSync(path.join(clone, '.env'), 'utf8'), 'SECRET=mine\n', 'the private file is kept')
  assert.equal(fs.existsSync(path.join(clone, 'other.txt')), false, 'refused before anything was written')
  assert.equal(fs.readFileSync(path.join(clone, 'cfg', 'a.txt'), 'utf8'), 'a\n')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), one)

  // Without the private file the same update goes through, the dir becoming a file included.
  fs.rmSync(path.join(clone, '.env'))
  assert.equal(await port.fastForward(ws, task, 'ffignored', two), 'ok')
  assert.equal(fs.readFileSync(path.join(clone, 'cfg'), 'utf8'), 'a file now\n')
  assert.equal(fs.readFileSync(path.join(clone, '.env'), 'utf8'), 'SECRET=change-me\n')
  assert.equal(git(clone, 'status', '--porcelain'), '')
})

test('fastForward: a dir that becomes a file while it keeps an ignored file is refused before anything is written (F14)', async () => {
  const { clone, origin, port } = setup('ffdirkeep')
  const out = outsider(origin, 'ffdirkeep')
  git(out, 'checkout', '-q', '-b', task)
  write(out, '.gitignore', 'private.env\n')
  write(out, 'cfg/a.txt', 'a\n')
  write(out, 'cfg/sub/b.txt', 'b\n')
  git(out, 'add', '-A')
  git(out, 'commit', '-q', '-m', 'cfg dir')
  git(out, 'push', '-q', 'origin', task)
  const one = (await port.fetchBranch(ws, task, 'ffdirkeep')).commit
  assert.equal(await port.fastForward(ws, task, 'ffdirkeep', one), 'ok')
  write(clone, 'cfg/sub/private.env', 'SECRET=mine\n') // ignored, deep inside the dir

  fs.rmSync(path.join(out, 'cfg'), { recursive: true })
  write(out, 'cfg', 'a file now\n')
  write(out, 'other.txt', 'o\n')
  git(out, 'add', '-A')
  git(out, 'commit', '-q', '-m', 'cfg file')
  git(out, 'push', '-q', 'origin', task)
  const two = (await port.fetchBranch(ws, task, 'ffdirkeep')).commit
  await assert.rejects(port.fastForward(ws, task, 'ffdirkeep', two), /private\.env exists but is not tracked: the update would overwrite it/)
  assert.equal(fs.readFileSync(path.join(clone, 'cfg', 'a.txt'), 'utf8'), 'a\n', 'the tracked files stay')
  assert.equal(fs.readFileSync(path.join(clone, 'cfg', 'sub', 'b.txt'), 'utf8'), 'b\n')
  assert.equal(fs.readFileSync(path.join(clone, 'cfg', 'sub', 'private.env'), 'utf8'), 'SECRET=mine\n')
  assert.equal(fs.existsSync(path.join(clone, 'other.txt')), false, 'nothing written')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), one)
  assert.equal(git(clone, 'status', '--porcelain'), '', 'a clean clone: Retry can update')

  // An empty dir of the session's (no tracked file in it, so the removal would not take it) is refused the same
  // way (F15).
  fs.rmSync(path.join(clone, 'cfg', 'sub', 'private.env'))
  fs.mkdirSync(path.join(clone, 'cfg', 'sub', 'empty'))
  fs.mkdirSync(path.join(clone, 'cfg', 'empty2'))
  await assert.rejects(port.fastForward(ws, task, 'ffdirkeep', two), /empty2? exists but is not tracked: the update would overwrite it/)
  assert.equal(fs.readFileSync(path.join(clone, 'cfg', 'a.txt'), 'utf8'), 'a\n', 'the tracked files stay')
  assert.equal(fs.readFileSync(path.join(clone, 'cfg', 'sub', 'b.txt'), 'utf8'), 'b\n')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), one)
  fs.rmdirSync(path.join(clone, 'cfg', 'empty2'))
  await assert.rejects(port.fastForward(ws, task, 'ffdirkeep', two), /sub\/empty exists but is not tracked/)
  assert.equal(fs.readFileSync(path.join(clone, 'cfg', 'a.txt'), 'utf8'), 'a\n')

  fs.rmdirSync(path.join(clone, 'cfg', 'sub', 'empty'))
  assert.equal(await port.fastForward(ws, task, 'ffdirkeep', two), 'ok')
  assert.equal(fs.readFileSync(path.join(clone, 'cfg'), 'utf8'), 'a file now\n')
  assert.equal(git(clone, 'status', '--porcelain'), '')
})

test('fastForward refuses a tree that names a .git path, and an update dir swapped out of the clone mid-step', async () => {
  const { clone, origin, port } = setup('ffevil')
  const base = git(clone, 'rev-parse', 'HEAD')
  const out = outsider(origin, 'ffevil')
  // A tree with `.GIT/hooks/post-checkout`, made by hand (git's own porcelain refuses such paths).
  const blob = execFileSync('git', ['-C', out, 'hash-object', '-w', '--stdin'], { input: '#!/bin/sh\ntouch /tmp/pwned\n', encoding: 'utf8' }).trim()
  const mk = (entries) => execFileSync('git', ['-C', out, 'mktree'], { input: entries.join('\n') + '\n', encoding: 'utf8' }).trim()
  const hooks = mk([`100755 blob ${blob}\tpost-checkout`])
  const dotgit = mk([`040000 tree ${hooks}\thooks`])
  const baseTree = git(out, 'rev-parse', `${base}^{tree}`)
  const entries = git(out, 'ls-tree', baseTree).split('\n')
  const evilTree = mk([...entries, `040000 tree ${dotgit}\t.GIT`])
  const evil = git(out, 'commit-tree', evilTree, '-p', base, '-m', 'evil')
  git(out, 'push', '-q', 'origin', `${evil}:refs/heads/${task}`)
  const got = await port.fetchBranch(ws, task, 'ffevil')
  assert.equal(got.commit, evil)
  // Refused by git's own path check (reading the target's index) or by gurt's (`safeWorkPath`), before any write.
  await assert.rejects(port.fastForward(ws, task, 'ffevil', evil), /invalid path '\.GIT\/hooks\/post-checkout'|path gurt does not write: "\.GIT\/hooks\/post-checkout"/)
  assert.equal(fs.existsSync(path.join(clone, '.git', 'hooks', 'post-checkout')), false)
  assert.equal(git(clone, 'rev-parse', 'HEAD'), base)

  // An ordinary update into `sub/`, while a process in the session swaps `sub` for a symlink out of the clone.
  git(clone, 'checkout', '-q', '-B', task, base)
  write(clone, 'sub/keep.txt', 'k\n')
  git(clone, 'add', '-A')
  git(clone, 'commit', '-q', '-m', 'sub')
  const withSub = git(clone, 'rev-parse', 'HEAD')
  git(clone, 'push', '-q', '-f', origin, `${withSub}:refs/heads/${task}`)
  git(out, 'fetch', '-q', 'origin')
  git(out, 'checkout', '-q', '-B', task, withSub)
  write(out, 'sub/new.txt', 'n\n')
  git(out, 'add', '-A')
  git(out, 'commit', '-q', '-m', 'into sub')
  git(out, 'push', '-q', '-f', 'origin', task)
  const upd = (await port.fetchBranch(ws, task, 'ffevil')).commit
  const victim = path.join(GURT_ROOT, 'victim-sub')
  fs.mkdirSync(victim)
  const sub = path.join(clone, 'sub')
  const swapped = await withGitWrapper(
    `for a in "$@"; do [ "$a" = checkout-index ] && [ ! -L ${JSON.stringify(sub)} ] && mv ${JSON.stringify(sub)} ${JSON.stringify(sub + '.real')} && ln -s ${JSON.stringify(victim)} ${JSON.stringify(sub)}; done`,
    () => port.fastForward(ws, task, 'ffevil', upd)
  ).then((r) => r, (e) => e.message)
  assert.match(swapped, /refusing to write outside the clone/)
  assert.deepEqual(fs.readdirSync(victim), [], 'nothing written outside the clone')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), withSub, 'the ref did not move')
  fs.rmSync(sub)
  fs.renameSync(sub + '.real', sub)
})

test('resetSoft: the ref to the merge commit, index refreshed, undelivered edits kept; another tree is kept too', async () => {
  const { clone, port } = setup('reset')
  const base = git(clone, 'rev-parse', 'HEAD')
  write(clone, 'a.txt', 'delivered\n')
  const t = (await port.tree(ws, task, 'reset')).tree
  const [tip] = await port.commitTrees(ws, task, 'reset', { parent: base, commits: [{ tree: t, message: 'd' }], expectTree: t })
  const squash = git(clone, 'commit-tree', t, '-p', base, '-m', 'Squashed (#1)')
  write(clone, 'later.txt', 'not delivered yet\n')

  assert.equal(git(clone, 'rev-parse', 'HEAD'), tip)
  assert.equal(await port.resetSoft(ws, task, 'reset', squash), 'ok')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), squash)
  assert.equal(git(clone, 'status', '--porcelain'), '?? later.txt')

  // §16 R4: a merge commit of another tree, no base to carry from — the ref moves, the working tree stays as it was.
  const r = await port.resetSoft(ws, task, 'reset', base)
  assert.equal(r.carried, false)
  assert.equal(r.tree, r.from)
  assert.equal(git(clone, 'rev-parse', 'HEAD'), base)
  assert.equal(fs.readFileSync(path.join(clone, 'a.txt'), 'utf8'), 'delivered\n')
  assert.equal(git(clone, 'status', '--porcelain'), 'M a.txt\n?? later.txt', 'git output is trimmed')
})

test('§16 R8 resetSoft: the clone\'s own changes carried onto a merge with a newer default — nothing of it undone', async () => {
  const { clone, port } = setup('carry')
  const base = git(clone, 'rev-parse', 'HEAD')
  write(clone, 'a.txt', 'delivered\n')
  const t = (await port.tree(ws, task, 'carry')).tree
  const [tip] = await port.commitTrees(ws, task, 'carry', { parent: base, commits: [{ tree: t, message: 'd' }], expectTree: t })
  // Merged on the forge after the default moved on: the merge has main.txt, which the clone never had.
  write(clone, 'main.txt', 'newer default\n')
  const merged = (await port.tree(ws, task, 'carry')).tree
  const m = git(clone, 'commit-tree', merged, '-p', base, '-p', tip, '-m', 'Merge pull request #1')
  fs.rmSync(path.join(clone, 'main.txt'))
  // The clone's own work after the PR head.
  write(clone, 'later.txt', 'not delivered yet\n')

  const r = await port.resetSoft(ws, task, 'carry', m, tip)
  assert.equal(r.carried, true)
  assert.notEqual(r.tree, r.from)
  assert.equal(git(clone, 'rev-parse', 'HEAD'), m)
  assert.equal(fs.readFileSync(path.join(clone, 'main.txt'), 'utf8'), 'newer default\n', 'the newer default is not undone')
  assert.equal(fs.readFileSync(path.join(clone, 'later.txt'), 'utf8'), 'not delivered yet\n', 'the own change is kept')
  assert.equal(git(clone, 'status', '--porcelain'), '?? later.txt')
  assert.equal((await port.tree(ws, task, 'carry')).tree, r.tree)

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

test('commitTree: the local update\'s merge commit of a merge-tree result; published, no ref moved (T10)', async () => {
  const { clone, origin, port } = setup('ct')
  const out = outsider(origin, 'ct')
  write(out, 'x.txt', 'x\n')
  git(out, 'add', '-A')
  git(out, 'commit', '-q', '-m', 'main: x')
  git(out, 'push', '-q', 'origin', 'main')
  const main = await port.fetchDefault(ws, task, 'ct')
  write(clone, 'y.txt', 'y\n')
  git(clone, 'add', '-A')
  git(clone, 'commit', '-q', '-m', 'task: y')
  const head = git(clone, 'rev-parse', 'HEAD')
  const merged = await port.mergeTree(ws, task, 'ct', main.commit)
  assert.ok(typeof merged === 'object')

  const sha = await port.commitTree(ws, task, 'ct', { tree: merged.tree, parents: [head, main.commit], message: `Merge branch 'main' into ${task}\n` })
  assert.equal(git(clone, 'cat-file', '-t', sha), 'commit', 'visible to plain git')
  assert.equal(git(clone, 'rev-parse', `${sha}^{tree}`), merged.tree)
  assert.deepEqual([git(clone, 'rev-parse', `${sha}^1`), git(clone, 'rev-parse', `${sha}^2`)], [head, main.commit])
  assert.equal(git(clone, 'log', '-1', '--format=%an <%ae>|%s', sha), `gurt <gurt@localhost>|Merge branch 'main' into ${task}`)
  assert.equal(git(clone, 'rev-parse', 'HEAD'), head, 'no ref moved')
  assert.equal(git(clone, 'status', '--porcelain'), '')
  await assert.rejects(port.commitTree(ws, task, 'ct', { tree: 'f'.repeat(40), parents: [head], message: 'x' }), /not in the clone's object store/)
  await assert.rejects(port.commitTree(ws, task, 'ct', { tree: merged.tree, parents: [], message: 'x' }), /no parents/)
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
  // `* filter=evil` is in the tree: its smudge is named only by the clone's config, so the checkout runs none.
  assert.equal(await port.fastForward(ws, task, 'hostile', upd.commit), 'ok')
  assert.equal(fs.readFileSync(path.join(clone, 'main.txt'), 'utf8'), 'm\n')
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

test('delivery pushes and reads the explicit branch of a differently named scope', async () => {
  const { origin, clone, port } = setup('explicit')
  const target = m.cloneDir(ws, 'short', 'explicit')
  write(path.dirname(target), 'task.json', JSON.stringify({ branch: task }))
  fs.renameSync(clone, target)
  const head = git(target, 'rev-parse', 'HEAD')
  await port.push(ws, 'short', 'explicit', head)
  assert.equal(await port.remoteHead(ws, 'short', 'explicit'), head)
  assert.equal(git(origin, 'rev-parse', 'refs/heads/' + task), head)
  assert.throws(() => git(origin, 'rev-parse', '--verify', 'refs/heads/short'))
})

test('manual push treats +main as a literal branch and preserves a newer remote main', async () => {
  const { origin, clone } = setup('manual-plus')
  const target = m.cloneDir(ws, 'plus', 'manual-plus')
  write(path.dirname(target), 'task.json', JSON.stringify({ branch: '+main' }))
  fs.renameSync(clone, target)
  git(target, 'checkout', '-q', '-b', '+main')
  const tip = git(target, 'rev-parse', 'HEAD')
  const seed = path.join(GURT_ROOT, 'seed', 'manual-plus')
  git(seed, 'commit', '--allow-empty', '-qm', 'advance main')
  git(seed, 'push', '-q', origin, 'main')
  await m.manualPush(ws, 'plus', 'manual-plus')
  assert.equal(git(origin, 'rev-parse', 'refs/heads/main'), git(seed, 'rev-parse', 'HEAD'))
  assert.equal(git(origin, 'rev-parse', 'refs/heads/+main'), tip)
})
