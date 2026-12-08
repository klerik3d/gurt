// Host git over a clone the agent writes, without reading the clone's git metadata
// (docs/requirements-git-access.md §12; DPM: docs/requirements-delivery.md §8).
//
// Every call runs against a throwaway git dir (`init --bare --template=`): its own config, no hooks,
// `core.hooksPath` pinned to an empty dir, no inherited `GIT_*`. The clone is the work tree only when a call
// asks for it. The clone's object store is attached read-only (`objects/info/alternates`): whatever git
// writes lands in the scratch dir.
//
// git never writes into the clone's `.git`. When DPM must (§8: new objects, refs, the index), `publish` does
// it from a child process that enters each directory by `chdir`, proves with `realpath('.')` that it is still
// inside the clone, and then works only with names relative to that directory. Such a write is anchored to
// the directory it checked: an agent process that swaps a path component for a symlink while it runs can
// make the step fail, but not move the write out of the clone. A check of the path followed by a write by
// path could not promise that (T5 review F1). The working tree is written the same way (DPM's update,
// T10): each file a temp file plus `rename` of a relative name, each removal an `unlink`/`rmdir` of one,
// never a path component named `.git`.
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { run } from '../provision'

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

export interface Head {
  /** HEAD's commit; '' — unborn or unreadable. */
  sha: string
  /** HEAD's symbolic ref (`refs/heads/x`); undefined when detached or unreadable. */
  ref: string | undefined
}

/** HEAD read from the clone's files, without running git on them: `.git/HEAD`, then the loose ref, then
 *  `packed-refs`. TODO(rpm): a reftable clone reads as unborn. */
export async function readHead(gitDir: string): Promise<Head> {
  const head = (await readGitFile(gitDir, 'HEAD')).trim()
  if (SHA.test(head)) return { sha: head, ref: undefined }
  const ref = /^ref: (refs\/[^\s]+)$/.exec(head)?.[1]
  if (!ref || !safeRefName(ref)) return { sha: '', ref: undefined }
  return { sha: await readRef(gitDir, ref), ref }
}

/** A ref's sha read by hand (loose file, then `packed-refs`); '' when absent. */
export async function readRef(gitDir: string, ref: string): Promise<string> {
  if (!safeRefName(ref)) return ''
  const loose = (await readGitFile(gitDir, ref)).trim()
  if (SHA.test(loose)) return loose
  for (const line of (await readGitFile(gitDir, 'packed-refs')).split('\n')) {
    const [sha, name] = line.trim().split(' ')
    if (name === ref && sha && SHA.test(sha)) return sha
  }
  return ''
}

const readGitFile = (gitDir: string, f: string): Promise<string> =>
  fs.readFile(path.join(gitDir, f), 'utf8').catch(() => '')

/** A branch name as it may sit under `refs/heads/` — any script (`release/été` too), but nothing that reads as an
 *  option (`-…`), a refspec (`:`), a range (`..`) or a path escape: git's own rules (`check-ref-format
 *  --branch`) in spirit, through {@link safeRefName}. */
export function safeBranchName(branch: string): boolean {
  return !!branch && !branch.startsWith('-') && !branch.includes('..') && safeRefName(`refs/heads/${branch}`)
}

/** A ref name we are willing to turn into a path under `.git`: `refs/…`, no empty, `.`/`..` or `.lock`
 *  components, none of git's forbidden characters. `check-ref-format` is stricter; this is the path guard. */
export function safeRefName(ref: string): boolean {
  if (!ref.startsWith('refs/') || ref.endsWith('/')) return false
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(ref) || ref.includes('@{')) return false
  // git forbids a dot only at the end of the whole name (`release./v2` is a branch). On Windows a component's
  // trailing dot is dropped from the path, so `release.` would read `release`: refused there, as before.
  if (ref.endsWith('.')) return false
  const win = process.platform === 'win32'
  return ref
    .split('/')
    .every((c) => c !== '' && c !== '.' && c !== '..' && !c.startsWith('.') && !c.endsWith('.lock') && !(win && c.endsWith('.')))
}

export interface GitCall {
  /** Exit codes to treat as success (default [0]). */
  okCodes?: number[]
  timeoutMs?: number
  /** Run over the clone as `GIT_WORK_TREE`; default: the session's `workTree`. */
  workTree?: boolean
  /** Told the exit code (with `okCodes`, to tell them apart). */
  exitCode?: (code: number | null) => void
  /** Every output line (stdout and stderr), e.g. to judge a rejected push. */
  sink?: (line: string) => void
}

export type Git = (args: string[], call?: GitCall) => Promise<string>

export interface IsolatedOpts {
  /** Default for each call: the clone is the work tree. Default true. */
  workTree?: boolean
  /** The repo's host access (`hostGitAccess`): its `-c` args and env, for calls that reach a remote. Its
   *  `GIT_*` variables are dropped except the transport ones it sets (`GIT_SSH_COMMAND`, …). */
  access?: { gitArgs: string[]; env: NodeJS.ProcessEnv }
}

export interface Isolated {
  git: Git
  head: Head
  /** The clone (the work tree). */
  clone: string
  /** The clone's `.git` directory: read by hand, never written by git. */
  cloneGit: string
  /** The throwaway git dir; its `objects` holds what git wrote. */
  gitDir: string
  /** The throwaway dir's index (`GIT_INDEX_FILE`). */
  index: string
  /** A private scratch directory, deleted afterwards. */
  scratch: string
}

/** `GIT_*` variables an access may carry: transport and prompting, nothing that relocates a repository. */
const ACCESS_GIT_VARS = new Set(['GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_SSH_VARIANT', 'GIT_ASKPASS'])

/** Pinned on every call, after the access's args so they win. */
const pins = (hooks: string): string[] =>
  [
    'core.fsmonitor=false',
    `core.hooksPath=${hooks}`,
    // Never maintain the store: refs here are the throwaway dir's, so a gc would prune the clone's objects.
    'gc.auto=0',
    'maintenance.auto=false',
    'fetch.writeCommitGraph=false',
    // Advertising the alternate's refs would run `git --git-dir=<clone>/.git for-each-ref`: a git that reads
    // the clone's config. Our own negotiation tips are refs of the throwaway dir.
    'core.alternateRefsCommand=true',
    // An index we may install into the clone must be one plain file any git reads.
    'core.splitIndex=false',
    'core.untrackedCache=false',
    'index.skipHash=false'
  ].flatMap((p) => ['-c', p])

/** Run `fn` with git bound to a throwaway git dir over the clone. */
export async function isolated<T>(clone: string, fn: (iso: Isolated) => Promise<T>, opts: IsolatedOpts = {}): Promise<T> {
  const cloneGit = path.join(clone, '.git')
  // TODO(rpm): a `.git` file (linked worktree, submodule) is not followed.
  const st = await fs.lstat(cloneGit)
  if (!st.isDirectory()) throw new Error(`${clone}: .git is not a directory`)
  const head = await readHead(cloneGit)
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'gurt-git-'))
  try {
    const gitDir = path.join(scratch, 'git')
    const hooks = path.join(scratch, 'no-hooks')
    const work = path.join(scratch, 'cwd')
    await fs.mkdir(hooks)
    await fs.mkdir(work)
    const plain: NodeJS.ProcessEnv = {}
    for (const [k, v] of Object.entries(opts.access?.env ?? process.env))
      if (!k.startsWith('GIT_') || (opts.access && ACCESS_GIT_VARS.has(k))) plain[k] = v
    plain['GIT_TERMINAL_PROMPT'] = '0'
    const index = path.join(gitDir, 'index')
    const base: NodeJS.ProcessEnv = { ...plain, GIT_DIR: gitDir, GIT_INDEX_FILE: index }
    const pinned = [...(opts.access?.gitArgs ?? []), ...pins(hooks)]
    const git: Git = (args, call = {}) => {
      const tree = call.workTree ?? opts.workTree ?? true
      // Without a work tree git would take its cwd as one (GIT_DIR set, core.bare false): run bare, elsewhere.
      const env = tree ? { ...base, GIT_WORK_TREE: clone } : base
      return run('git', [...pinned, ...(tree ? [] : ['-c', 'core.bare=true']), ...args], call.sink ?? (() => {}), {
        cwd: tree ? clone : work,
        env,
        ...(call.okCodes ? { okCodes: call.okCodes } : {}),
        ...(call.timeoutMs ? { timeoutMs: call.timeoutMs } : {}),
        ...(call.exitCode ? { exitCode: call.exitCode } : {})
      })
    }
    const config = await readGitFile(cloneGit, 'config')
    const sha256 = head.sha.length === 64 || /^\s*objectformat\s*=\s*sha256\s*$/im.test(config)
    const format = sha256 ? ['--object-format=sha256'] : []
    await run('git', ['init', '-q', '--bare', '--template=', ...format, gitDir], () => {}, { env: plain, cwd: work })
    await git(['config', 'core.bare', 'false'], { workTree: false })
    await fs.mkdir(path.join(gitDir, 'info'), { recursive: true })
    await fs.writeFile(path.join(gitDir, 'objects', 'info', 'alternates'), path.join(cloneGit, 'objects') + '\n')
    await fs.copyFile(path.join(cloneGit, 'info', 'exclude'), path.join(gitDir, 'info', 'exclude')).catch(() => {})
    return await fn({ git, head, clone, cloneGit, gitDir, index, scratch })
  } finally {
    await fs.rm(scratch, { recursive: true, force: true })
  }
}

/** HEAD and the working tree's tree id, as a commit (`add -A`) would record it. Leaves the throwaway index
 *  holding exactly that tree, with the work tree's stat data. */
export async function snapshotTree(git: Git, head: string): Promise<{ head: string; tree: string }> {
  const commit = head ? (await git(['rev-parse', '--verify', '--quiet', `${head}^{commit}`], { okCodes: [0, 1] })).trim() : ''
  await git(commit ? ['read-tree', commit] : ['read-tree', '--empty'])
  await git(['add', '-A'])
  return { head: commit, tree: (await git(['write-tree'])).trim() }
}

// --- writing into the clone's .git (DPM, §8) --------------------------------------------------------

/** True when the clone keeps its refs in a reftable, which `publish` cannot write. */
export async function isReftable(cloneGit: string): Promise<boolean> {
  if (await fs.lstat(path.join(cloneGit, 'reftable')).then(() => true, () => false)) return true
  return /^\s*refstorage\s*=\s*reftable\s*$/im.test(await readGitFile(cloneGit, 'config'))
}

/** A tracked path we are willing to write into a work tree: relative, `/`-separated, no empty, `.` or `..`
 *  component, and no component git would take for its own dir (`.git`, any case, trailing dots/spaces and
 *  ignorable code points dropped — git's `verify_path` with protectHFS/NTFS in spirit). */
export function safeWorkPath(p: string): boolean {
  if (!p || p.startsWith('/') || p.includes('\0')) return false
  return p.split('/').every((c) => {
    if (c === '' || c === '.' || c === '..') return false
    const k = c.toLowerCase().replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '').replace(/[. ]+$/, '')
    return k !== '.git' && k !== 'git~1'
  })
}

export interface Publish {
  /** Copy the objects git wrote into the throwaway store into the clone's store (absent ones only). */
  objects?: boolean
  /** Change the work tree, after the objects and before the index: `deletes` (tracked files removed, then
   *  their emptied parent dirs), then `writes` (each the file, symlink or executable at `src`, a path of ours,
   *  installed at `path`). `fresh`: the path was not tracked before — nothing may be there (an ignored or
   *  untracked file of the session's is never overwritten: every fresh path is checked before anything is
   *  written, and installed with `link`/`symlink`, which fail rather than replace). Paths must pass
   *  `safeWorkPath`. */
  work?: { deletes: string[]; writes: { path: string; src: string; fresh?: boolean }[] }
  // (A fresh path that was a tracked dir — its files among `deletes` — passes the check when the dir holds only
  // those files: anything else in it is refused before the deletes run, T10 review F14.)
  /** Install the throwaway index as the clone's `.git/index`. */
  index?: boolean
  /** Point these refs at these shas with loose ref files (a loose ref shadows a packed one). */
  refs?: { ref: string; sha: string }[]
}

interface Manifest {
  clone: string
  objects: { dir: string[]; files: { name: string; src: string }[] }[]
  work: {
    deletes: { dir: string[]; name: string }[]
    rmdirs: { dir: string[]; name: string }[]
    writes: { dir: string[]; name: string; src: string; fresh: boolean; wasDir: boolean }[]
  }
  index?: string
  refs: { dir: string[]; name: string; sha: string }[]
}

/** The anchored writer, run as a child Node (see the header). Objects: a temp file, then `link` (an object
 *  that is already there is kept, as git does). Index and refs: git's lock protocol, `<name>.lock` created
 *  exclusively, then `rename`. An existing lock is someone else's write: refused, never broken. */
const PUBLISHER = String.raw`'use strict'
const fs = require('fs'), path = require('path'), C = fs.constants
const m = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const root = fs.realpathSync.native(m.clone)
const NOFOLLOW = C.O_NOFOLLOW || 0
function inside() {
  const here = fs.realpathSync.native('.')
  if (here !== root && !here.startsWith(root + path.sep)) throw new Error('refusing to write outside the clone: ' + here)
}
function enter(parts, create) {
  process.chdir(root)
  inside()
  for (const p of parts) {
    if (create) try { fs.mkdirSync(p) } catch (e) { if (e.code !== 'EEXIST') throw e }
    process.chdir(p)
    inside()
  }
}
function exists(name) {
  try { fs.lstatSync(name); return true } catch (e) { if (e.code === 'ENOENT') return false; throw e }
}
function createIfAbsent(name, src) {
  if (exists(name)) return
  const tmp = 'tmp_gurt_' + process.pid + '_' + Math.random().toString(36).slice(2)
  const fd = fs.openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | NOFOLLOW, 0o444)
  try { fs.writeFileSync(fd, fs.readFileSync(src)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  try { fs.linkSync(tmp, name) } catch (e) {
    if (e.code !== 'EEXIST') { if (!exists(name)) fs.renameSync(tmp, name) }
  }
  try { fs.unlinkSync(tmp) } catch {}
}
function replaceLocked(name, data) {
  const lock = name + '.lock'
  let fd
  try { fd = fs.openSync(lock, C.O_WRONLY | C.O_CREAT | C.O_EXCL | NOFOLLOW, 0o644) } catch (e) {
    if (e.code === 'EEXIST') throw new Error(path.join(fs.realpathSync.native('.'), lock) + ' exists: another git is writing it')
    throw e
  }
  try {
    fs.writeFileSync(fd, data)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(lock, name)
  } catch (e) {
    if (fd !== undefined) fs.closeSync(fd)
    try { fs.unlinkSync(lock) } catch {}
    throw e
  }
}
const IGNORABLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g
function workName(n) {
  const k = String(n).toLowerCase().replace(IGNORABLE, '').replace(/[. ]+$/, '')
  if (!n || n === '.' || n === '..' || n.includes('/') || n.includes('\0') || k === '.git' || k === 'git~1') throw new Error('refusing the work-tree name ' + JSON.stringify(n))
}
function enterWork(parts, create) {
  for (const p of parts) workName(p)
  enter(parts, create)
}
function gone(e) { return e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') }
function notFile(name) {
  return new Error(path.join(fs.realpathSync.native('.'), name) + ' is a directory, not the tracked file')
}
function removeFile(name) {
  let st
  try { st = fs.lstatSync(name) } catch (e) { if (gone(e)) return; throw e }
  if (st.isDirectory()) throw notFile(name)
  fs.unlinkSync(name)
}
function untracked(name) {
  return new Error(path.join(fs.realpathSync.native('.'), name) + ' exists but is not tracked: the update would overwrite it')
}
const deleted = new Set(m.work.deletes.map((d) => [...d.dir, d.name].join('/')))
const emptied = new Set(m.work.rmdirs.map((d) => [...d.dir, d.name].join('/')))
// A dir the update replaces with a file: everything in it (symlinks not followed) is a tracked file the deletes
// remove, or a dir the rmdirs remove (a parent of such files) holding only such entries — anything else (an
// ignored or untracked file, an empty dir of the session's: T10 review F15) would keep the dir, and the install
// fail halfway.
function onlyDeleted(parts) {
  enterWork(parts, false)
  const here = fs.readdirSync('.').map((n) => ({ n, dir: fs.lstatSync(n).isDirectory() }))
  for (const { n, dir } of here) {
    const p = [...parts, n].join('/')
    if (deleted.has(p)) continue
    enterWork(parts, false)
    if (!dir || !emptied.has(p)) throw untracked(n)
    onlyDeleted([...parts, n])
  }
}
function install(name, src, fresh) {
  const st = fs.lstatSync(src)
  if (fresh && st.isSymbolicLink()) {
    try { fs.symlinkSync(fs.readlinkSync(src), name) } catch (e) { if (e.code === 'EEXIST') throw untracked(name); throw e }
    return
  }
  const tmp = '.tmp_gurt_' + process.pid + '_' + Math.random().toString(36).slice(2)
  if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(src), tmp)
  else {
    const fd = fs.openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | NOFOLLOW, st.mode & 0o111 ? 0o755 : 0o644)
    try { fs.writeFileSync(fd, fs.readFileSync(src)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  }
  try {
    // A fresh path: link, which fails on anything there (never replaces it); a tracked one: rename over it.
    if (fresh) {
      try { fs.linkSync(tmp, name) } catch (e) { if (e.code === 'EEXIST') throw untracked(name); throw e }
      fs.unlinkSync(tmp)
    } else fs.renameSync(tmp, name)
  } catch (e) { try { fs.unlinkSync(tmp) } catch {} throw e }
}
try {
  for (const o of m.objects) {
    enter(['.git', 'objects', ...o.dir], true)
    for (const f of o.files) createIfAbsent(f.name, f.src)
  }
  // Before anything is written, every write and delete is checked against the work tree as it is, so a refusal
  // leaves it untouched: no fresh path may exist (an ignored or untracked file of the session's) — a tracked dir
  // that becomes a file only when it holds nothing but the tracked files the deletes remove (T10 review F14) —
  // and no tracked file to replace or delete may have become a directory.
  for (const w of m.work.writes) {
    workName(w.name)
    try { enterWork(w.dir, false) } catch (e) { if (gone(e)) continue; throw e }
    let st
    try { st = fs.lstatSync(w.name) } catch (e) { if (gone(e)) continue; throw e }
    if (w.wasDir && st.isDirectory()) onlyDeleted([...w.dir, w.name])
    else if (w.fresh) throw untracked(w.name)
    else if (st.isDirectory()) throw notFile(w.name)
  }
  for (const d of m.work.deletes) {
    workName(d.name)
    try { enterWork(d.dir, false) } catch (e) { if (gone(e)) continue; throw e }
    let st
    try { st = fs.lstatSync(d.name) } catch (e) { if (gone(e)) continue; throw e }
    if (st.isDirectory()) throw notFile(d.name)
  }
  for (const d of m.work.deletes) {
    workName(d.name)
    try { enterWork(d.dir, false) } catch (e) { if (gone(e)) continue; throw e }
    removeFile(d.name)
  }
  for (const d of m.work.rmdirs) {
    workName(d.name)
    try { enterWork(d.dir, false); fs.rmdirSync(d.name) } catch (e) { if (!gone(e) && e.code !== 'ENOTEMPTY' && e.code !== 'EEXIST') throw e }
  }
  for (const w of m.work.writes) {
    workName(w.name)
    enterWork(w.dir, true)
    install(w.name, w.src, w.fresh)
  }
  if (m.index) { enter(['.git'], false); replaceLocked('index', fs.readFileSync(m.index)) }
  for (const r of m.refs) { enter(['.git', ...r.dir], true); replaceLocked(r.name, r.sha + '\n') }
} catch (e) {
  process.stderr.write(String(e && e.message || e) + '\n')
  process.exit(1)
}
`

const PACK_ORDER = ['.pack', '.rev', '.bitmap', '.idx'] // `.idx` last: git sees a pack once its index exists

/** What git wrote into the throwaway store: loose objects by fan-out dir, then packs. */
async function newObjects(gitDir: string): Promise<Manifest['objects']> {
  const root = path.join(gitDir, 'objects')
  const out: Manifest['objects'] = []
  for (const d of await fs.readdir(root, { withFileTypes: true })) {
    if (!d.isDirectory() || !/^[0-9a-f]{2}$/.test(d.name)) continue
    const files = (await fs.readdir(path.join(root, d.name), { withFileTypes: true }))
      .filter((f) => f.isFile() && /^[0-9a-f]{38}(?:[0-9a-f]{24})?$/.test(f.name))
      .map((f) => ({ name: f.name, src: path.join(root, d.name, f.name) }))
    if (files.length) out.push({ dir: [d.name], files })
  }
  const packDir = path.join(root, 'pack')
  const packs = (await fs.readdir(packDir).catch(() => [] as string[]))
    .filter((f) => /^pack-[0-9a-f]+\.[a-z]+$/.test(f) && PACK_ORDER.includes(path.extname(f)))
    .sort((a, b) => PACK_ORDER.indexOf(path.extname(a)) - PACK_ORDER.indexOf(path.extname(b)))
    .map((f) => ({ name: f, src: path.join(packDir, f) }))
  if (packs.length) out.push({ dir: ['pack'], files: packs })
  return out
}

/** Write into the clone's `.git`, anchored (see the header): objects first, then the index, then the refs. */
export async function publish(iso: Isolated, w: Publish): Promise<void> {
  if (process.platform === 'win32')
    // Relative paths resolve against the cwd's path string there, not its handle: no anchoring to be had.
    throw new Error('writing into a clone is not supported on Windows yet')
  const refs = w.refs ?? []
  for (const r of refs) {
    if (!safeRefName(r.ref)) throw new Error(`not a ref name: "${r.ref}"`)
    if (!SHA.test(r.sha)) throw new Error(`not a sha: "${r.sha}"`)
  }
  if (refs.length && (await isReftable(iso.cloneGit))) throw new Error('reftable clones are not supported')
  const split = (p: string): { dir: string[]; name: string } => {
    if (!safeWorkPath(p)) throw new Error(`not a work-tree path gurt writes: ${JSON.stringify(p)}`)
    const parts = p.split('/')
    return { dir: parts.slice(0, -1), name: parts[parts.length - 1] as string }
  }
  const deletes = (w.work?.deletes ?? []).map(split)
  // The dirs the deletes may empty, deepest first: a git tree has no empty dir, so one left empty goes.
  const dirs = new Set<string>()
  for (const d of deletes) for (let i = d.dir.length; i > 0; i--) dirs.add(d.dir.slice(0, i).join('/'))
  const rmdirs = [...dirs].sort((a, b) => b.split('/').length - a.split('/').length || (a < b ? -1 : 1)).map(split)
  const work: Manifest['work'] = {
    deletes,
    rmdirs,
    writes: (w.work?.writes ?? []).map((x) => ({
      ...split(x.path),
      src: x.src,
      fresh: x.fresh === true,
      wasDir: (w.work?.deletes ?? []).some((d) => d.startsWith(x.path + '/'))
    }))
  }
  const manifest: Manifest = {
    clone: iso.clone,
    objects: w.objects ? await newObjects(iso.gitDir) : [],
    work,
    ...(w.index ? { index: iso.index } : {}),
    refs: refs.map((r) => {
      const parts = r.ref.split('/')
      return { dir: parts.slice(0, -1), name: parts[parts.length - 1] as string, sha: r.sha }
    })
  }
  if (!manifest.objects.length && !work.deletes.length && !work.writes.length && !manifest.index && !manifest.refs.length) return
  const script = path.join(iso.scratch, 'publish.cjs')
  const file = path.join(iso.scratch, 'publish.json')
  await fs.writeFile(script, PUBLISHER)
  await fs.writeFile(file, JSON.stringify(manifest))
  // Electron runs as plain Node here; nothing of the host's NODE_* reaches it.
  const env: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE: '1' }
  if (process.env['PATH']) env['PATH'] = process.env['PATH']
  await run(process.execPath, [script, file], () => {}, { cwd: iso.scratch, env, timeoutMs: 120_000 })
}
