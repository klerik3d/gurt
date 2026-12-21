// DPM's `GitPort` (docs/requirements-delivery.md §8, §11): unattended host git writes to a clone the agent
// writes. The rules, each enforced here:
//   - every git runs in a throwaway git dir (`git/isolated.ts`): no clone config, hooks, fsmonitor or filters
//     of the clone's; the clone is `GIT_WORK_TREE` only when a call needs the working tree;
//   - git writes nothing into the clone: new objects (commits, fetched packs, work-tree snapshots), refs
//     (`refs/heads/<branch>`, `refs/remotes/origin/<default>`) and the index are published by `publish`, whose
//     writes are anchored inside the clone (lock file + rename for refs and index). HEAD is read by hand;
//   - the working tree is written by `fastForward` only, under the engine's hold and only while it is the
//     old commit's tree: not by git's checkout, which writes by path (a running agent process could redirect
//     it out of the clone, T5 deviations), but by `publish`, anchored like the refs (T10). The new files are
//     checked out into the scratch dir first (host filters only), then installed one relative name at a time;
//   - the remote URL comes from `RepoConfig`, the credential from `hostGitAccess`, the default branch from
//     `ls-remote --symref <url> HEAD` — never from the clone's remotes;
//   - push and merge go by sha.
// Holds and quiet are the engine's (§9): the writes here assume the caller holds the clone.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { GitPort } from '../../dpm/main'
import type { CommitTree } from '../../dpm/core'
import type { RepoConfig } from '../../shared/types'
import { branchFor, cloneDir, getWorkspace } from '../store'
import { listCredentials } from '../credentials'
import { hostGitAccess, type HostGitAccess } from '../git/env'
import {
  isolated,
  publish,
  readRef,
  safeRefName,
  safeWorkPath,
  snapshotTree,
  type Git,
  type Isolated
} from '../git/isolated'

/** Local git work (hashing a work tree, commit-tree, read-tree). */
const LOCAL_MS = 120_000
/** A fetch or push to the remote. */
const NET_MS = 180_000

const COMMITISH = /^[0-9a-f]{4,64}$/i

/** Paths per `checkout-index` call (argv stays short). */
const CHECKOUT_BATCH = 200

/** What the remote calls need: the URL from `RepoConfig` and the resolved access. */
export interface DpmRemote {
  repo: RepoConfig
  access: HostGitAccess
}

export interface DpmGitDeps {
  /** Default: the workspace's `RepoConfig` and `hostGitAccess` over the stored credentials. */
  remote?: (ws: string, repo: string) => Promise<DpmRemote>
}

async function defaultRemote(ws: string, name: string): Promise<DpmRemote> {
  const repo = (await getWorkspace(ws)).repos.find((r) => r.name === name)
  if (!repo) throw new Error(`repo "${name}" is not registered in "${ws}"`)
  return { repo, access: await hostGitAccess(repo, await listCredentials()) }
}

const branchRef = (ws: string, task: string): string => `refs/heads/${branchFor(ws, task)}`

function commitish(sha: string, what: string): string {
  if (!COMMITISH.test(sha)) throw new Error(`${what}: not a commit sha: "${sha}"`)
  return sha
}

/** §5.1: HEAD must be `ref: refs/heads/<branch>` before DPM moves that ref. */
function requireBranch(iso: Isolated, ws: string, task: string): void {
  const want = branchRef(ws, task)
  if (iso.head.ref !== want)
    throw new Error(`HEAD is ${iso.head.ref ? `on ${iso.head.ref}` : 'detached'}, not on ${want}: wrong branch`)
}

async function commitOf(git: Git, rev: string): Promise<string> {
  const sha = (await git(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { okCodes: [0, 1], workTree: false })).trim()
  if (!sha) throw new Error(`${rev} is not a commit in the clone's object store`)
  return sha
}

async function treeOfCommit(git: Git, commit: string): Promise<string> {
  const tree = (await git(['rev-parse', '--verify', '--quiet', `${commit}^{tree}`], { okCodes: [0, 1], workTree: false })).trim()
  if (!tree) throw new Error(`${commit} is not a commit in the clone's object store`)
  return tree
}

/** The empty tree's id in this object format (written into the store, as git does on `write-tree`). */
async function emptyTree(git: Git): Promise<string> {
  await git(['read-tree', '--empty'], { workTree: false })
  return (await git(['write-tree'], { workTree: false })).trim()
}

/**
 * §8 fast-forward of the working tree from tree `from` to tree `to` (T10): the changed paths of
 * `diff-tree`, the new files checked out into the scratch dir (`checkout-index --prefix`, host config only),
 * then installed by `publish` — anchored, one relative name at a time, never through a `.git` component.
 * Leaves the throwaway index at `to`. Submodules are refused.
 */
async function writeWorkTree(iso: Isolated, from: string, to: string): Promise<void> {
  const { git } = iso
  const raw = await git(['diff-tree', '-r', '-z', '--no-renames', '--raw', from, to], { workTree: false, timeoutMs: LOCAL_MS })
  const parts = raw.split('\0')
  const deletes: string[] = []
  const writes: string[] = []
  /** Paths the old tree did not track: nothing of the session's there may be overwritten. */
  const fresh = new Set<string>()
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const head = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([ADMT])$/.exec(parts[i] ?? '')
    const p = parts[i + 1] ?? ''
    if (!head) throw new Error(`diff-tree: unexpected line ${JSON.stringify(parts[i])}`)
    if (!safeWorkPath(p)) throw new Error(`the update names a path gurt does not write: ${JSON.stringify(p)}`)
    const [, oldMode, newMode, status] = head
    if (oldMode === '160000' || newMode === '160000') throw new Error(`the update changes the submodule ${p}: not supported`)
    if (status === 'D') deletes.push(p)
    else writes.push(p)
    if (status === 'A') fresh.add(p)
    // A file that becomes a dir (or a dir a file) shows as a delete plus an add: the delete runs first.
  }
  const prefix = path.join(iso.scratch, 'checkout') + path.sep
  if (writes.length) {
    await git(['read-tree', to], { workTree: false })
    for (let i = 0; i < writes.length; i += CHECKOUT_BATCH) {
      await git(['checkout-index', '-f', `--prefix=${prefix}`, '--', ...writes.slice(i, i + CHECKOUT_BATCH)], { workTree: true, timeoutMs: LOCAL_MS })
    }
  }
  await publish(iso, { work: { deletes, writes: writes.map((p) => ({ path: p, src: prefix + p, ...(fresh.has(p) && { fresh: true }) })) } })
}

async function isAncestor(git: Git, a: string, b: string): Promise<boolean> {
  let code: number | null = null
  await git(['merge-base', '--is-ancestor', a, b], { okCodes: [0, 1], workTree: false, exitCode: (c) => (code = c) })
  return code === 0
}

/** An identity for commit-tree: the access's (managed: the token owner), else the host's own config, else
 *  gurt's. Never the clone's. */
async function identityArgs(git: Git): Promise<string[]> {
  const get = async (key: string): Promise<string> =>
    (await git(['config', '--get', key], { okCodes: [0, 1], workTree: false })).trim()
  const out: string[] = []
  if (!(await get('user.name'))) out.push('-c', 'user.name=gurt')
  if (!(await get('user.email'))) out.push('-c', 'user.email=gurt@localhost')
  return out
}

/** The remote's default branch: `ls-remote --symref <url> HEAD`. */
async function remoteDefault(git: Git, url: string): Promise<string> {
  const out = await git(['ls-remote', '--symref', '--', url, 'HEAD'], { workTree: false, timeoutMs: NET_MS })
  const ref = /^ref: (refs\/heads\/\S+)\tHEAD$/m.exec(out)?.[1]
  if (!ref || !safeRefName(ref)) throw new Error(`${url} does not name a default branch (no HEAD symref)`)
  return ref.slice('refs/heads/'.length)
}

/** One ref's sha on the remote, undefined when it does not exist. */
async function remoteRef(git: Git, url: string, ref: string): Promise<string | undefined> {
  const out = await git(['ls-remote', '--refs', '--', url, ref], { workTree: false, timeoutMs: NET_MS })
  for (const line of out.split('\n')) {
    const [sha, name] = line.split('\t')
    if (name === ref && sha) return sha
  }
  return undefined
}

/** Fetch `ref` from `url` into the clone's object store; the clone's refs do not move. The throwaway dir gets
 *  the clone's HEAD and `haves` as negotiation tips (read by hand, used only when they are commits), so a
 *  fetch brings only what is missing. */
async function fetchInto(iso: Isolated, url: string, ref: string, haves: string[]): Promise<CommitTree> {
  const { git } = iso
  let i = 0
  for (const sha of new Set([iso.head.sha, ...haves].filter(Boolean))) {
    const ok = (await git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], { okCodes: [0, 1], workTree: false })).trim()
    if (ok) await git(['update-ref', `refs/have/${i++}`, ok], { workTree: false })
  }
  await git(['fetch', '--no-tags', '--no-recurse-submodules', '--', url, `+${ref}:refs/gurt/fetched`], {
    workTree: false,
    timeoutMs: NET_MS
  })
  const commit = await commitOf(git, 'refs/gurt/fetched')
  return { commit, tree: await treeOfCommit(git, commit) }
}

/** Push `src:dst` without force (or with a lease). `[rejected]` (non-fast-forward, stale lease) → 'rejected';
 *  anything else that fails throws, `[remote rejected]` included. */
async function pushRef(git: Git, url: string, refspec: string, lease?: string): Promise<'ok' | 'rejected'> {
  const lines: string[] = []
  const dst = refspec.slice(refspec.indexOf(':') + 1)
  const args = ['push', '--porcelain', '--no-verify', '--no-recurse-submodules']
  if (lease) args.push(`--force-with-lease=${dst}:${commitish(lease, 'lease')}`)
  try {
    await git([...args, '--', url, refspec], { workTree: false, timeoutMs: NET_MS, sink: (l) => lines.push(l) })
    return 'ok'
  } catch (e) {
    const mine = lines.find((l) => l.startsWith('!') && l.includes(`:${dst}\t`))
    if (mine && /\t\[rejected\]/.test(mine)) return 'rejected'
    throw e
  }
}

export function createDpmGitPort(deps: DpmGitDeps = {}): GitPort {
  const remoteOf = deps.remote ?? defaultRemote
  /** For the calls that reach the remote: refuses a blocked access with its reason. */
  const remote = async (ws: string, repo: string): Promise<DpmRemote> => {
    const r = await remoteOf(ws, repo)
    if (r.access.mode === 'blocked') throw new Error(r.access.reason ?? `repo "${repo}": host git access is blocked`)
    return r
  }
  /** git over the clone (§8); what it writes stays in the throwaway dir until `publish`. */
  const onClone = <T>(ws: string, task: string, repo: string, fn: (iso: Isolated) => Promise<T>, access?: HostGitAccess): Promise<T> =>
    isolated(cloneDir(ws, task, repo), fn, { workTree: false, ...(access ? { access } : {}) })
  const withTree = { workTree: true, timeoutMs: LOCAL_MS }
  /** The work tree's tree, leaving the throwaway index equal to it (with stat data). */
  const snapshot = async (iso: Isolated, head: string): Promise<string> => {
    const g: Git = (args, call) => iso.git(args, { ...withTree, ...call })
    return (await snapshotTree(g, head)).tree
  }

  return {
    branchFor,
    async method(ws, repo) {
      let access: HostGitAccess
      try {
        ;({ access } = await remoteOf(ws, repo))
      } catch (e) {
        return { blocked: e instanceof Error ? e.message : String(e) }
      }
      if (access.mode === 'local') return { method: 'local' }
      if (access.mode === 'blocked') return { blocked: access.reason ?? 'host git access is blocked' }
      return { method: 'pr' }
    },

    tree(ws, task, repo) {
      return onClone(ws, task, repo, async (iso) => {
        const { head, tree } = await snapshotTree((a, c) => iso.git(a, { ...withTree, ...c }), iso.head.sha)
        // The tree's objects into the clone's store: a turn source recorded now can be committed later.
        await publish(iso, { objects: true })
        return { head, tree, branchRef: iso.head.ref }
      })
    },

    treeOf(ws, task, repo, commit) {
      return onClone(ws, task, repo, ({ git }) => treeOfCommit(git, commitish(commit, 'treeOf')))
    },

    mergeBase(ws, task, repo, a, b) {
      return onClone(ws, task, repo, async ({ git }) => {
        const out = await git(['merge-base', commitish(a, 'mergeBase'), commitish(b, 'mergeBase')], { okCodes: [0, 1] })
        return out.trim() || undefined
      })
    },

    async firstParents(ws, task, repo, sha, count) {
      if (!Number.isInteger(count) || count < 1 || count > 1000) throw new Error(`firstParents: count ${count} is not 1..1000`)
      return onClone(ws, task, repo, async ({ git }) => {
        // rev-list, not log: no pretty/signature config of the host's can change the output.
        const out = await git(
          ['rev-list', '--first-parent', `--max-count=${count}`, '--format=%T %P', `${await commitOf(git, commitish(sha, 'firstParents'))}`, '--'],
          { workTree: false }
        )
        const commits: { sha: string; tree: string; parents: string[]; message: string }[] = []
        let at: string | undefined
        for (const line of out.split('\n')) {
          const head = /^commit ([0-9a-f]+)$/.exec(line)
          if (head) at = head[1]
          else if (at && line.trim()) {
            const [tree = '', ...parents] = line.trim().split(' ')
            commits.push({ sha: at, tree, parents, message: '' })
            at = undefined
          }
        }
        // The message as stored: the raw object after its headers (no pretty format, no encoding of the host's).
        for (const c of commits) {
          const raw = await git(['cat-file', 'commit', c.sha], { workTree: false })
          const at = raw.indexOf('\n\n')
          c.message = at < 0 ? '' : raw.slice(at + 2)
        }
        return commits
      })
    },

    async commitTrees(ws, task, repo, c) {
      const last = c.commits[c.commits.length - 1]
      if (!last) throw new Error('commitTrees: no commits')
      if (last.tree !== c.expectTree) throw new Error(`commitTrees: the last tree ${last.tree} is not the expected ${c.expectTree}`)
      const { access } = await remoteOf(ws, repo)
      return onClone(
        ws,
        task,
        repo,
        async (iso) => {
          const { git } = iso
          requireBranch(iso, ws, task)
          // The tree check first: it also writes the working tree's objects (the last tree) into the store.
          if ((await snapshot(iso, iso.head.sha)) !== c.expectTree) return 'tree-moved'
          for (const [i, k] of c.commits.entries()) {
            const type = (await git(['cat-file', '-t', commitish(k.tree, 'tree')], { okCodes: [0, 1, 128] })).trim()
            if (type !== 'tree')
              throw new Error(`tree ${k.tree} (commit ${i + 1} of ${c.commits.length}) is not in the clone's object store`)
          }
          let prev = c.parent ? await commitOf(git, commitish(c.parent, 'parent')) : ''
          const who = await identityArgs(git)
          const msg = path.join(iso.scratch, 'message')
          const shas: string[] = []
          for (const k of c.commits) {
            const parents = [prev, k.extraParent ? await commitOf(git, commitish(k.extraParent, 'extraParent')) : '']
              .filter(Boolean)
              .flatMap((p) => ['-p', p])
            await fs.writeFile(msg, k.message)
            prev = (await git([...who, 'commit-tree', k.tree, ...parents, '-F', msg], { timeoutMs: LOCAL_MS })).trim()
            shas.push(prev)
          }
          // Again, right before the ref moves: the window is only the commit-trees above.
          if ((await snapshot(iso, iso.head.sha)) !== c.expectTree) return 'tree-moved'
          await publish(iso, { objects: true, index: true, refs: [{ ref: branchRef(ws, task), sha: prev }] })
          return shas
        },
        access
      )
    },

    async push(ws, task, repo, sha, lease) {
      const { repo: cfg, access } = await remote(ws, repo)
      return onClone(ws, task, repo, ({ git }) => pushRef(git, cfg.url, `${commitish(sha, 'push')}:${branchRef(ws, task)}`, lease), access)
    },

    async remoteHead(ws, task, repo) {
      const { repo: cfg, access } = await remote(ws, repo)
      return onClone(ws, task, repo, ({ git }) => remoteRef(git, cfg.url, branchRef(ws, task)), access)
    },

    async fetchDefault(ws, task, repo) {
      const { repo: cfg, access } = await remote(ws, repo)
      return onClone(
        ws,
        task,
        repo,
        async (iso) => {
          const def = await remoteDefault(iso.git, cfg.url)
          const tracking = `refs/remotes/origin/${def}`
          if (!safeRefName(tracking)) throw new Error(`not a branch name: "${def}"`)
          const got = await fetchInto(iso, cfg.url, `refs/heads/${def}`, [await readRef(iso.cloneGit, tracking)])
          await publish(iso, { objects: true, refs: [{ ref: tracking, sha: got.commit }] })
          return { ...got, branch: def }
        },
        access
      )
    },

    async fetchBranch(ws, task, repo) {
      const { repo: cfg, access } = await remote(ws, repo)
      return onClone(
        ws,
        task,
        repo,
        async (iso) => {
          if (!(await remoteRef(iso.git, cfg.url, branchRef(ws, task)))) return undefined
          const got = await fetchInto(iso, cfg.url, branchRef(ws, task), [])
          await publish(iso, { objects: true })
          return got
        },
        access
      )
    },

    fastForward(ws, task, repo, to) {
      return onClone(ws, task, repo, async (iso) => {
        const { git } = iso
        requireBranch(iso, ws, task)
        const target = await commitOf(git, commitish(to, 'fastForward'))
        const old = iso.head.sha ? await commitOf(git, iso.head.sha) : ''
        if (old && !(await isAncestor(git, old, target))) throw new Error(`${target} is not a fast-forward of ${old}`)
        const oldTree = old ? await treeOfCommit(git, old) : await emptyTree(git)
        const newTree = await treeOfCommit(git, target)
        // The work tree as each commit would record it: from the old commit's index (what it holds now), and from
        // the target's (a path the target tracks counts even when ignored, e.g. a force-added template).
        const now = await snapshot(iso, old)
        if (now !== newTree && (await snapshot(iso, target)) !== newTree) {
          if (now !== oldTree) return 'tree-moved'
          // The work tree is the old commit's: bring the new one in (anchored), then look again. A change made
          // meanwhile (a process left running in the session) leaves the ref where it was: tree-moved.
          await writeWorkTree(iso, oldTree, newTree)
          if ((await snapshot(iso, target)) !== newTree) return 'tree-moved'
        }
        // The working tree is the target's now (or already was: brought in from inside the clone, or a step
        // repeated after a crash): the index (the snapshot's, with stat data) and the ref, anchored.
        await publish(iso, { index: true, refs: [{ ref: branchRef(ws, task), sha: target }] })
        return 'ok'
      })
    },

    resetSoft(ws, task, repo, to, base) {
      return onClone(ws, task, repo, async (iso) => {
        const { git } = iso
        requireBranch(iso, ws, task)
        const target = await commitOf(git, commitish(to, 'resetSoft'))
        const targetTree = await treeOfCommit(git, target)
        const headTree = iso.head.sha ? await treeOfCommit(git, iso.head.sha) : await emptyTree(git)
        if (headTree === targetTree) {
          // The index is the commit's tree; changes not yet committed stay in the work tree, unstaged.
          await git(['read-tree', target])
          await git(['update-index', '-q', '--refresh'], { ...withTree, okCodes: [0, 1] })
          await publish(iso, { index: true, refs: [{ ref: branchRef(ws, task), sha: target }] })
          return 'ok'
        }
        // §16 R4, R8: merged with other content than the clone's HEAD. Carry the clone's own changes (the work
        // tree against the merged PR head) onto the merge, three-way, so a newer default branch in the merge is
        // kept, not undone by the clone's older files. Anything that does not fit leaves the work tree as it is.
        const from = await snapshot(iso, iso.head.sha)
        let tree = from
        let carried = false
        const b = base ? (await git(['rev-parse', '--verify', '--quiet', `${commitish(base, 'resetSoft')}^{commit}`], { okCodes: [0, 1], workTree: false })).trim() : ''
        const version = /(\d+)\.(\d+)/.exec(await git(['version'], { workTree: false }))
        const mergeBaseOk = version !== null && (Number(version[1]) > 2 || (Number(version[1]) === 2 && Number(version[2]) >= 40))
        if (b && mergeBaseOk) {
          const mine = (await git([...(await identityArgs(git)), 'commit-tree', from, '-p', b, '-m', 'gurt: the clone after the merge'], { workTree: false })).trim()
          let code: number | null = null
          const out = await git(['merge-tree', '--write-tree', '--no-messages', `--merge-base=${b}`, target, mine], {
            okCodes: [0, 1],
            timeoutMs: LOCAL_MS,
            exitCode: (c) => (code = c)
          })
          const merged = out.split('\n')[0]?.trim() ?? ''
          if (code === 0 && COMMITISH.test(merged)) {
            if (merged !== from) await writeWorkTree(iso, from, merged)
            tree = merged
            carried = true
          }
        }
        await git(['read-tree', target])
        await git(['update-index', '-q', '--refresh'], { ...withTree, okCodes: [0, 1] })
        await publish(iso, { objects: true, index: true, refs: [{ ref: branchRef(ws, task), sha: target }] })
        return tree === targetTree ? 'ok' : { from, tree, carried }
      })
    },

    async commitTree(ws, task, repo, c) {
      if (!c.parents.length) throw new Error('commitTree: no parents')
      const { access } = await remoteOf(ws, repo)
      return onClone(
        ws,
        task,
        repo,
        async (iso) => {
          const { git } = iso
          const type = (await git(['cat-file', '-t', commitish(c.tree, 'tree')], { okCodes: [0, 1, 128], workTree: false })).trim()
          if (type !== 'tree') throw new Error(`tree ${c.tree} is not in the clone's object store`)
          const parents: string[] = []
          for (const p of c.parents) parents.push('-p', await commitOf(git, commitish(p, 'parent')))
          const msg = path.join(iso.scratch, 'message')
          await fs.writeFile(msg, c.message)
          const sha = (await git([...(await identityArgs(git)), 'commit-tree', c.tree, ...parents, '-F', msg], { workTree: false, timeoutMs: LOCAL_MS })).trim()
          await publish(iso, { objects: true })
          return sha
        },
        access
      )
    },

    async localMerge(ws, task, repo, sha) {
      const { repo: cfg, access } = await remote(ws, repo)
      if (access.mode !== 'local') throw new Error(`repo "${repo}" has a forge: it is merged by a pull request`)
      return onClone(
        ws,
        task,
        repo,
        async (iso) => {
          const def = await remoteDefault(iso.git, cfg.url)
          const tip = await commitOf(iso.git, commitish(sha, 'localMerge'))
          if ((await pushRef(iso.git, cfg.url, `${tip}:refs/heads/${def}`)) === 'ok') return 'ok'
          // Refused as not a fast-forward: already merged (the default contains it), or behind.
          const got = await fetchInto(iso, cfg.url, `refs/heads/${def}`, [])
          return (await isAncestor(iso.git, tip, got.commit)) ? 'ok' : 'behind'
        },
        access
      )
    },

    mergeTree(ws, task, repo, onto, ours) {
      return onClone(ws, task, repo, async (iso) => {
        const { git } = iso
        if (ours === undefined) {
          requireBranch(iso, ws, task)
          if (!iso.head.sha) throw new Error('mergeTree: the branch has no commit')
        }
        const mine = ours === undefined ? iso.head.sha : await commitOf(git, commitish(ours, 'mergeTree'))
        const version = /(\d+)\.(\d+)/.exec(await git(['version'], { workTree: false }))
        if (!version || Number(version[1]) < 2 || (Number(version[1]) === 2 && Number(version[2]) < 38)) return 'unsupported'
        const other = await commitOf(git, commitish(onto, 'mergeTree'))
        let code: number | null = null
        const out = await git(['merge-tree', '--write-tree', '--no-messages', mine, other], {
          okCodes: [0, 1],
          timeoutMs: LOCAL_MS,
          exitCode: (c) => (code = c)
        })
        if (code === 1) return 'conflict'
        const tree = out.split('\n')[0]?.trim() ?? ''
        if (!COMMITISH.test(tree)) throw new Error(`git merge-tree gave no tree: "${tree}"`)
        await publish(iso, { objects: true })
        return { tree }
      })
    },

    async defaultContains(ws, task, repo, sha) {
      const { repo: cfg, access } = await remote(ws, repo)
      return onClone(
        ws,
        task,
        repo,
        async (iso) => {
          const def = await remoteDefault(iso.git, cfg.url)
          const tip = await commitOf(iso.git, commitish(sha, 'defaultContains'))
          const head = await remoteRef(iso.git, cfg.url, `refs/heads/${def}`)
          if (!head) return false
          if (head === tip) return true
          const got = await fetchInto(iso, cfg.url, `refs/heads/${def}`, [await readRef(iso.cloneGit, `refs/remotes/origin/${def}`)])
          return isAncestor(iso.git, tip, got.commit)
        },
        access
      )
    }
  }
}
