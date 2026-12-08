// `ForgePort` (requirements-rpm-review-entry §8): RPM's reads of (and, later,
// writes to) the forge, as the host's own client of the github MCP server.
// The server is built for the repo's clone and connected through the SDK's
// in-process transport: no HTTP, token or proxy in between, and the same
// tools, credential path and refusals an agent gets. `full` mode, because this
// is the host acting on the user's click, not an agent's selection.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { PrRef } from '../../rpm/core'
import type { ForgePort } from '../../rpm/main'
import type { EnvRef } from '../../shared/types'
import { makeMcpServer } from '../mcp/githubServer'
import { cloneDir } from '../store'

/** The github MCP server for one clone. Injectable: tests pass a stub server with fake tool bodies. */
export type ForgeServer = (ref: EnvRef, repo: string, dir: string) => McpServer

const githubServer: ForgeServer = (ref, repo, dir) => makeMcpServer(ref, repo, dir, 'full')

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function createForgePort(server: ForgeServer = githubServer): ForgePort {
  /** One tool call on a fresh server and client; the text of its result, and whether it is an error. */
  async function call(ws: string, task: string, repo: string, name: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
    // The env is not read by the github tools (they resolve the repo's credential by workspace and repo).
    const s = server({ workspace: ws, task, env: '' }, repo, cloneDir(ws, task, repo))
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

  /** `host/owner/name`, or `owner/name` on github.com: the PR's repository for the tools' `repo`. */
  const target = (pr: PrRef): string => `${pr.host && pr.host !== 'github.com' ? `${pr.host}/` : ''}${pr.owner}/${pr.name}`

  return {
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
        return r.ok ? { ok: true } : { ok: false, detail: r.text || 'git fetch failed' }
      } catch (err) {
        return { ok: false, detail: errText(err) }
      }
    }
  }
}
