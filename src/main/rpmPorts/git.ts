// `GitPort` (t3v2 §4.2). Why git here never reads the clone's own .git
// metadata: docs/requirements-git-access.md §12.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { GitPort } from '../../rpm/main'
import type { FileChange, RepoTree } from '../../rpm/core'
import { isolated, readRef, safeBranchName, snapshotTree } from '../git/isolated'
import { branchFor, cloneDir } from '../store'

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** The empty tree's id per object format: the base of an unborn repo (requirements-rpm-review-entry §6.3). */
const EMPTY_TREE = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321'
}

const readGitFile = (gitDir: string, f: string): Promise<string> => fs.readFile(path.join(gitDir, f), 'utf8').catch(() => '')

/** The clone was made with `--object-format=sha256` (`extensions.objectformat` in its config). */
async function isSha256(gitDir: string): Promise<boolean> {
  return /^\s*objectformat\s*=\s*sha256\s*$/im.test(await readGitFile(gitDir, 'config'))
}


const status = (code: string): FileChange['status'] =>
  code === 'R' ? 'R' : code === 'A' || code === 'C' ? 'A' : code === 'D' ? 'D' : 'M'

/** `--name-status -z`: `X NUL path NUL`, or `Rnn NUL old NUL new NUL` for a rename. */
function parseNameStatus(out: string): FileChange[] {
  const parts = out.split('\0')
  const files: FileChange[] = []
  for (let i = 0; i < parts.length; ) {
    const code = parts[i]?.[0]
    if (!code) break
    const two = code === 'R' || code === 'C'
    const p = parts[two ? i + 2 : i + 1]
    if (p) files.push({ path: p, status: status(code) })
    i += two ? 3 : 2
  }
  return files
}

export function createGitPort(): GitPort {
  return {
    branchFor,
    async trees(ws, task, repos): Promise<RepoTree[]> {
      const names = [...new Set(repos)].sort()
      return Promise.all(
        names.map(async (repo) => ({
          repo,
          ...(await isolated(cloneDir(ws, task, repo), ({ git, head }) => snapshotTree(git, head.sha)))
        }))
      )
    },

    async defaultBranch(ws, task, repo) {
      // `origin/HEAD` is a symbolic ref in its own file (never packed); the clone sets it.
      const head = (await readGitFile(path.join(cloneDir(ws, task, repo), '.git'), 'refs/remotes/origin/HEAD')).trim()
      const branch = /^ref: refs\/remotes\/origin\/(\S+)$/.exec(head)?.[1]
      return branch && safeBranchName(branch) ? branch : 'main'
    },

    async mergeBase(ws, task, repo, branch) {
      if (!safeBranchName(branch)) return { error: `not a branch name: "${branch}"` }
      return isolated(cloneDir(ws, task, repo), async ({ git: g, head, cloneGit }) => {
        if (!head.sha) {
          // Unborn: no HEAD, no merge-base. Everything in it is the change (§11).
          return { commit: (await isSha256(cloneGit)) ? EMPTY_TREE.sha256 : EMPTY_TREE.sha1, empty: true as const }
        }
        const tip = await readRef(cloneGit, `refs/remotes/origin/${branch}`)
        if (!tip) return { error: `origin/${branch} is not in the clone` }
        const commit = (await g(['merge-base', tip, head.sha], { okCodes: [0, 1] })).trim()
        return SHA.test(commit) ? { commit } : { error: `HEAD has no history in common with origin/${branch}` }
      })
    },

    async isAncestor(ws, task, repo, commit) {
      if (!SHA.test(commit)) return undefined
      return isolated(cloneDir(ws, task, repo), async ({ git: g, head }) => {
        if (!head.sha) return undefined
        // The empty tree (an unborn repo's base) is not a commit, and a commit the clone lacks is no answer.
        const type = (await g(['cat-file', '-t', commit], { okCodes: [0, 1, 128], workTree: false })).trim()
        if (type !== 'commit') return undefined
        let code: number | null = null
        await g(['merge-base', '--is-ancestor', commit, head.sha], { okCodes: [0, 1], workTree: false, exitCode: (c) => (code = c) })
        return code === 0
      })
    },

    async parentOf(ws, task, repo, commit) {
      if (!SHA.test(commit)) return undefined
      return isolated(cloneDir(ws, task, repo), async ({ git: g }) => {
        const type = (await g(['cat-file', '-t', commit], { okCodes: [0, 1, 128], workTree: false })).trim()
        if (type !== 'commit') return undefined
        const [, parent] = (await g(['rev-list', '--parents', '-n', '1', commit], { workTree: false })).trim().split(/\s+/)
        return parent ?? ''
      })
    },

    async diff(ws, task, repo, base, maxChars) {
      if (!/^[0-9a-f]{4,64}$/i.test(base)) throw new Error(`not a commit sha: "${base}"`)
      return isolated(cloneDir(ws, task, repo), async ({ git: g, head }) => {
        const { tree } = await snapshotTree(g, head.sha)
        const opts = ['--no-ext-diff', '--no-textconv', '--no-color', '-M']
        const text = await g(['diff', ...opts, base, tree])
        const names = await g(['diff', ...opts, '--name-status', '-z', base, tree])
        // TODO(rpm): a huge diff is read whole before the cut; fine for now.
        const truncated = text.length > maxChars
        return { text: truncated ? text.slice(0, maxChars) : text, truncated, files: parseNameStatus(names) }
      })
    }
  }
}
