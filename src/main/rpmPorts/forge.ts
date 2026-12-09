// `ForgePort` (requirements-rpm-review-entry §8): RPM's reads of (and, later,
// writes to) the forge, as the host's own client of the github MCP server.
// The server is built for the repo's clone and connected through the SDK's
// in-process transport: no HTTP, token or proxy in between, and the same
// tools, credential path and refusals an agent gets. `full` mode, because this
// is the host acting on the user's click, not an agent's selection.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ImportedThread, PrRead, PrRef } from '../../rpm/core'
import type { ForgePort } from '../../rpm/main'
import { canonicalRepoId } from '../../shared/repoId'
import type { EnvRef, RepoConfig } from '../../shared/types'
import { makeMcpServer } from '../mcp/githubServer'
import { cloneDir, getWorkspace, wsDir } from '../store'

/** The github MCP server for one clone. Injectable: tests pass a stub server with fake tool bodies. */
export type ForgeServer = (ref: EnvRef, repo: string, dir: string) => McpServer

const githubServer: ForgeServer = (ref, repo, dir) => makeMcpServer(ref, repo, dir, 'full')

/** A workspace's repos as configured now: their URLs name the PRs' repositories. Injectable for tests. */
export type ForgeRepos = (ws: string) => Promise<Pick<RepoConfig, 'name' | 'url' | 'local'>[]>

const workspaceRepos: ForgeRepos = async (ws) => (await getWorkspace(ws)).repos

/** The host an ssh remote's host name stands for (an `~/.ssh/config` alias such as `github.com-work`).
 *  Injectable for tests. Never rejects: the alias itself when it cannot be told. */
export type SshHost = (alias: string) => Promise<string>

/** `ssh -G <alias>`: what ssh would connect to, from the user's ssh config; nothing is connected. */
const sshHostName: SshHost = (alias) =>
  new Promise((resolve) => {
    if (!/^[A-Za-z0-9][\w.-]*$/.test(alias)) return resolve(alias)
    execFile('ssh', ['-G', alias], { timeout: 5_000 }, (err, stdout) => {
      const name = err ? undefined : /^hostname\s+(\S+)\s*$/m.exec(String(stdout))?.[1]
      resolve(name ? name.toLowerCase() : alias)
    })
  })

/** An ssh remote (`git@host:path`, `ssh://…`): its host may be an alias. An http(s) URL names its host. */
const isSsh = (url: string): boolean => !/^https?:\/\//i.test(url.trim())

/** What the PR field holds (requirements-rpm-review-entry §8.1): a number of the anchor repo's PRs, or a URL. */
export type PrInput = { number: number } | { number: number; host: string; owner: string; name: string }

/** Parse `#123`, `123` or `https://<host>/<owner>/<name>/pull/<n>[/…]`; an error text for anything else. */
export function parsePrInput(input: string): PrInput | { error: string } {
  const s = input.trim()
  const num = /^#?(\d{1,9})$/.exec(s)
  if (num) return Number(num[1]) > 0 ? { number: Number(num[1]) } : { error: 'A pull request number starts at 1.' }
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return { error: 'Not a pull request: type its URL or #number.' }
  }
  const m = /^\/([^/]+)\/([^/]+)\/pull\/(\d{1,9})(?:\/.*)?$/.exec(u.pathname)
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !m?.[1] || !m[2] || !m[3] || Number(m[3]) < 1) {
    return { error: 'Not a pull request URL: it reads https://<host>/<owner>/<name>/pull/<number>.' }
  }
  return { number: Number(m[3]), host: u.hostname.toLowerCase(), owner: decodeURIComponent(m[1]), name: decodeURIComponent(m[2]) }
}

/** `get_pull_request`'s JSON, as `gh pr view --json` names the fields. */
interface GhPr {
  number?: unknown
  url?: unknown
  state?: unknown
  title?: unknown
  body?: unknown
  baseRefName?: unknown
  headRefName?: unknown
  headRefOid?: unknown
  isCrossRepository?: unknown
}

/** `list_review_threads`' JSON (`ReviewThreadsRead`, git/pullRequest.ts), read defensively. */
interface ThreadsJson {
  threads?: { resolved?: unknown; outdated?: unknown; path?: unknown; line?: unknown; side?: unknown; comments?: CommentJson[] }[]
  reviews?: (CommentJson & { state?: unknown })[]
}
interface CommentJson { author?: unknown; bot?: unknown; body?: unknown; url?: unknown }

const plain = (c: CommentJson): { author: string; body: string; url: string } => ({
  author: typeof c.author === 'string' ? c.author : 'ghost',
  body: typeof c.body === 'string' ? c.body : '',
  url: typeof c.url === 'string' ? c.url : ''
})

/**
 * What an import takes (requirements-rpm-review-entry §8.3): threads not resolved, not outdated, whose first
 * comment is a human's; and each human reviewer's latest opinionated review that requested changes, with a body — that
 * summary has no thread, so it comes as one with no file. A bot's replies in a human's thread stay.
 */
export function keptThreads(j: ThreadsJson): ImportedThread[] {
  const out: ImportedThread[] = []
  for (const t of j.threads ?? []) {
    const first = t.comments?.[0]
    if (t.resolved === true || t.outdated === true || !first || first.bot === true) continue
    const path = typeof t.path === 'string' && t.path ? t.path : undefined
    const line = path && typeof t.line === 'number' ? t.line : undefined
    // A comment on a deleted line (LEFT, the base side): its number is no line of the head, where the executor
    // works and where an inline publish would land — it is kept as `baseLine`, for the words only.
    const base = t.side === 'LEFT'
    out.push({
      ...(path && { path }),
      ...(line !== undefined && (base ? { baseLine: line } : { line })),
      comments: (t.comments ?? []).map(plain)
    })
  }
  for (const r of j.reviews ?? []) {
    if (r.state !== 'CHANGES_REQUESTED' || r.bot === true || typeof r.body !== 'string' || !r.body.trim()) continue
    out.push({ comments: [plain(r)] })
  }
  return out
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function createForgePort(server: ForgeServer = githubServer, reposOf: ForgeRepos = workspaceRepos, sshHost: SshHost = sshHostName): ForgePort {
  /** One tool call on a fresh server and client; the text of its result, and whether it is an error. `dir`:
   *  where the tools run, the clone by default. */
  async function call(ws: string, task: string, repo: string, name: string, args: Record<string, unknown>, dir = cloneDir(ws, task, repo)): Promise<{ ok: boolean; text: string }> {
    // The env is not read by the github tools (they resolve the repo's credential by workspace and repo).
    const s = server({ workspace: ws, task, env: '' }, repo, dir)
    const client = new Client({ name: 'gurt-rpm', version: '0.1.0' })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    try {
      await s.connect(serverSide)
      await client.connect(clientSide)
      const r = await client.callTool({ name, arguments: args })
      const content = Array.isArray(r.content) ? (r.content as { type: string; text?: string }[]) : []
      const text = content.flatMap((c) => (c.type === 'text' && c.text ? [c.text] : [])).join('\n')
      return { ok: r.isError !== true, text }
    } finally {
      await client.close().catch(() => undefined)
      await s.close().catch(() => undefined)
    }
  }

  /** `host/owner/name`: the PR's repository for the tools' `repo`. The host is always named, github.com too: the
   *  repo's credential may set `GH_HOST` to its remote's host, which is an ssh alias for an aliased remote. */
  const target = (pr: Pick<PrRef, 'host' | 'owner' | 'name'>): string => `${pr.host || 'github.com'}/${pr.owner}/${pr.name}`

  /** Which write repo the input names, and that repo's forge identity; or why none. */
  async function bind(ws: string, input: PrInput, repos: string[]): Promise<{ repo: string; host: string; owner: string; name: string } | { error: string }> {
    const configured = await reposOf(ws)
    type Id = { cfg?: Pick<RepoConfig, 'name' | 'url' | 'local'>; host?: string; parts?: string[] }
    // The forge host behind each write repo: an ssh alias (`git@github.com-work:o/app`) is resolved, so both
    // a URL matches it and gh is sent to the real host.
    const ids = new Map<string, Id>(
      await Promise.all(
        repos.map(async (repo): Promise<[string, Id]> => {
          const cfg = configured.find((r) => r.name === repo)
          const id = cfg && !cfg.local ? canonicalRepoId(cfg.url) : null
          const host = id ? (isSsh(cfg!.url) ? await sshHost(id.host) : id.host) : undefined
          return [repo, { ...(cfg && { cfg }), ...(id && host && { host, parts: id.path.split('/') }) }]
        })
      )
    )
    const idOf = (repo: string): Id => ids.get(repo) ?? {}
    let repo: string | undefined
    if ('host' in input) {
      const want = `${input.owner}/${input.name}`.toLowerCase()
      repo = repos.find((r) => {
        const id = idOf(r)
        return id.host === input.host && id.parts?.join('/').toLowerCase() === want
      })
      if (!repo) return { error: `${input.host}/${input.owner}/${input.name} is none of this draft's repositories mounted for write.` }
    } else {
      // `#123`: the anchor, the first write repo (§11, multi-repo).
      repo = repos[0]
      if (!repo) return { error: 'No repository is mounted for write: there is no pull request to name.' }
    }
    const id = idOf(repo)
    if (id.cfg?.local) return { error: `Repository "${repo}" is local to gurt and not published to a forge yet: it has no pull requests.` }
    if (!id.host || id.parts?.length !== 2 || !id.parts[0] || !id.parts[1]) return { error: `The forge repository of "${repo}" cannot be told from its URL.` }
    return { repo, host: id.host, owner: id.parts[0], name: id.parts[1] }
  }

  return {
    async readPr(ws, task, input, repos) {
      try {
        const parsed = parsePrInput(input)
        if ('error' in parsed) return { ...parsed, refused: true }
        const at = await bind(ws, parsed, repos)
        if ('error' in at) return { ...at, refused: true }
        const n = parsed.number
        // A draft may have no clone yet: the tool then runs in the workspace dir, with `-R` naming the repository.
        const clone = cloneDir(ws, task, at.repo)
        const dir = fs.existsSync(clone) ? clone : wsDir(ws)
        const r = await call(ws, task, at.repo, 'get_pull_request', { number: n, repo: target(at) }, dir)
        if (!r.ok) return { error: r.text || `Pull request #${n} could not be read.` }
        const j = JSON.parse(r.text) as GhPr
        const str = (v: unknown): v is string => typeof v === 'string'
        if (!str(j.state) || !str(j.title) || !str(j.baseRefName) || !str(j.headRefName) || !str(j.url)) {
          return { error: `Pull request #${n}: the read has no state, title, url or branch names.` }
        }
        if (j.state !== 'OPEN') return { error: `Pull request #${n} is ${j.state.toLowerCase()}: there is nothing to finish.`, refused: true }
        if (j.isCrossRepository === true) {
          return { error: `Pull request #${n} comes from a fork: its branch is not on origin, so a scope cannot continue it.`, refused: true }
        }
        const pr: PrRead = {
          repo: at.repo,
          host: at.host,
          owner: at.owner,
          name: at.name,
          number: n,
          url: j.url,
          title: j.title,
          base: j.baseRefName,
          head: j.headRefName,
          ...(str(j.headRefOid) && j.headRefOid && { headOid: j.headRefOid }),
          body: str(j.body) ? j.body : '',
          readAt: new Date().toISOString()
        }
        return pr
      } catch (err) {
        return { error: errText(err) }
      }
    },
    async prHead(ws, task, pr) {
      try {
        const r = await call(ws, task, pr.repo, 'get_pull_request', { number: pr.number, repo: target(pr) })
        if (!r.ok) return { error: r.text || 'reading the pull request failed' }
        const j = JSON.parse(r.text) as { state?: unknown; headRefOid?: unknown }
        if (typeof j.state !== 'string' || typeof j.headRefOid !== 'string') return { error: 'the pull request read has no state or head commit' }
        return { state: j.state, headOid: j.headRefOid }
      } catch (err) {
        return { error: errText(err) }
      }
    },
    async reviewThreads(ws, task, pr) {
      try {
        const r = await call(ws, task, pr.repo, 'list_review_threads', { number: pr.number, repo: target(pr) })
        if (!r.ok) return { error: r.text || 'reading the review threads failed' }
        return keptThreads(JSON.parse(r.text) as ThreadsJson)
      } catch (err) {
        return { error: errText(err) }
      }
    },
    async publishReview(ws, task, pr, review) {
      try {
        const r = await call(ws, task, pr.repo, 'create_pull_request_review', { number: pr.number, repo: target(pr), ...review })
        // GitHub refuses a comment on a line outside the PR's diff with HTTP 422 (§8.2).
        if (!r.ok) return { error: r.text || 'posting the review failed', ...(/\b422\b/.test(r.text) && { unprocessable: true as const }) }
        let url: string | undefined
        try {
          const j = JSON.parse(r.text) as { url?: unknown }
          if (typeof j.url === 'string') url = j.url
        } catch {
          // Posted all the same; no link to show.
        }
        return url ? { url } : {}
      } catch (err) {
        return { error: errText(err) }
      }
    },
    async refreshBase(ws, task, repo, branch) {
      try {
        const r = await call(ws, task, repo, 'git_fetch', { ref: branch })
        if (r.ok) return { ok: true }
        // git's words when origin has no such branch, as opposed to a fetch that never got an answer.
        const missing = /couldn't find remote ref|could not find remote ref/i.test(r.text)
        return { ok: false, detail: r.text || 'git fetch failed', ...(missing && { missing: true as const }) }
      } catch (err) {
        return { ok: false, detail: errText(err) }
      }
    }
  }
}
