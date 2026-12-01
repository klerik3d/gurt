// `GitPort` (t3v2 §4.2). Why git here never reads the clone's own .git
// metadata: docs/requirements-git-access.md §12.
import type { GitPort } from '../../rpm/main'
import type { FileChange, RepoTree } from '../../rpm/core'
import { isolated, snapshotTree } from '../git/isolated'
import { cloneDir } from '../store'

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
    async trees(ws, task, repos): Promise<RepoTree[]> {
      const names = [...new Set(repos)].sort()
      return Promise.all(
        names.map(async (repo) => ({
          repo,
          ...(await isolated(cloneDir(ws, task, repo), ({ git, head }) => snapshotTree(git, head.sha)))
        }))
      )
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
