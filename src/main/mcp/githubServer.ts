import type { Server } from 'node:http'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { EnvRef, McpMode } from '../../shared/types'
import type { HostGitAccess } from '../git/env'
import { openPullRequest, postPullRequestReview, readPullRequest, readReviewThreads, requireForgeAccess, runHost } from '../git/pullRequest'
import { safeBranchName } from '../git/isolated'
import { buildStatelessMcpHttpServer } from './httpEndpoint'

/** A tool result the SDK understands. */
type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

const errorResult = (text: string): ToolResult => ({
  content: [{ type: 'text', text }],
  isError: true
})

/** Run a host command in the clone and flatten stdout+stderr into a tool result
 *  (the shared runner lives in git/pullRequest.ts: the review loop's delivery
 *  runs the same code). */
async function runTool(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<ToolResult> {
  const r = await runHost(cmd, args, cwd, env)
  return { content: [{ type: 'text', text: r.text }], ...(r.ok ? {} : { isError: true }) }
}

/**
 * Resolve the git access for this env's repo at call time, refusing blocked
 * resolutions. Same policy as everywhere in the app: these tools run with the
 * repo's gurt-managed credential, or with ambient host auth only when an
 * explicit `git-host` credential says so — never as a silent fallback.
 */
async function requireGitAccess(ref: EnvRef, repo: string): Promise<HostGitAccess | ToolResult> {
  const got = await requireForgeAccess(ref.workspace, repo)
  return 'error' in got ? errorResult(got.error) : got.access
}

const isToolResult = (v: HostGitAccess | ToolResult): v is ToolResult => 'content' in v

/**
 * Server-level guidance the client surfaces to the model. It steers the agent
 * to these tools for anything touching `origin`, because the container has no
 * git credentials — a shell `git pull`/`git push`/`gh` would fail — while these
 * tools run on the host with the repo's configured credential. Delivered
 * through MCP init, so nothing is written into the clone or shown to the user.
 */
function serverInstructions(mode: McpMode): string {
  const remoteOps =
    mode === 'full'
      ? 'fetching, pulling, pushing, opening and reviewing pull requests'
      : 'fetching and pulling from origin, and reading pull requests'
  const writeNote =
    mode === 'full'
      ? ''
      : ' This session is read-only: there is no push/PR tool, so do not attempt to publish changes.'
  return (
    `Use these tools for any git operation against origin (${remoteOps}). ` +
    'Do NOT run git or gh in the shell for remote operations: this container never ' +
    'holds credentials for origin and has no way to obtain them, so shell ' +
    '`git pull`/`git push`/`gh pr create` cannot succeed — and `gh` is not installed. ' +
    'These tools are the only authenticated path to origin; they run on the host, on ' +
    'the same clone, with the credential configured for this repo. Shell git is still ' +
    'fine for everything local: status, diff, add, commit, branch, log.' +
    writeNote
  )
}


/**
 * Build the MCP server for one clone; write tools are only registered in full mode. Exported for the host's
 * own in-process client (`rpmPorts/forge.ts`, requirements-rpm-review-entry §8): RPM reads the forge
 * through the same tools, with the same credential path, as an agent does.
 */
export function makeMcpServer(ref: EnvRef, repo: string, dir: string, mode: McpMode): McpServer {
  const server = new McpServer(
    { name: 'gurt-github', version: '0.1.0' },
    { instructions: serverInstructions(mode) }
  )

  const gitTool = async (args: string[]): Promise<ToolResult> => {
    const access = await requireGitAccess(ref, repo)
    if (isToolResult(access)) return access
    return runTool('git', ['-C', dir, ...access.gitArgs, ...args], dir, access.env)
  }

  server.registerTool(
    'git_pull',
    {
      description:
        'Fast-forward pull the current branch from origin. Use this instead of a ' +
        'shell `git pull`, which has no credentials here and will fail.'
    },
    () => gitTool(['pull', '--ff-only'])
  )

  server.registerTool(
    'git_fetch',
    {
      description:
        'Fetch one branch of origin into its remote-tracking ref (origin/<branch>), without ' +
        'touching the working tree. Use this instead of a shell `git fetch`, which has no ' +
        'credentials here and will fail.',
      inputSchema: {
        ref: z.string().describe('The branch on origin to fetch, e.g. "main"')
      }
    },
    ({ ref: branch }) => {
      // Any branch git takes (a PR's base may be `release/été`), never one that reads as an option or a refspec.
      if (!safeBranchName(branch)) return errorResult(`not a branch name: "${branch}"`)
      return gitTool(['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`])
    }
  )

  const prRepo = z
    .string()
    .optional()
    .describe('The repository, "owner/name" or "host/owner/name"; omitted = this clone\'s origin')

  server.registerTool(
    'get_pull_request',
    {
      description:
        'Read a pull request: number, url, state, title, body (its description), base and head ' +
        'branch names, head commit, and whether it comes from a fork. Returns JSON.',
      inputSchema: {
        number: z.number().int().positive().describe('The pull request number'),
        repo: prRepo
      }
    },
    async ({ number, repo: target }) => {
      const r = await readPullRequest(ref.workspace, repo, dir, { number, repo: target })
      return r.ok ? { content: [{ type: 'text', text: r.stdout.trim() || r.text }] } : errorResult(r.text)
    }
  )

  server.registerTool(
    'list_review_threads',
    {
      description:
        'Read the review threads of a pull request: whether each is resolved or outdated, its file, ' +
        'line and diff side (LEFT = a deleted line of the base), and its comments (author, whether ' +
        'the author is a bot, text, url); plus each reviewer\'s latest approval or change request ' +
        '(state and body). Returns JSON.',
      inputSchema: {
        number: z.number().int().positive().describe('The pull request number'),
        repo: prRepo
      }
    },
    async ({ number, repo: target }) => {
      const r = await readReviewThreads(ref.workspace, repo, dir, { number, repo: target })
      return r.ok ? { content: [{ type: 'text', text: JSON.stringify(r.read) }] } : errorResult(r.text)
    }
  )

  if (mode === 'full') {
    server.registerTool(
      'create_pull_request_review',
      {
        description:
          'Post a review on a pull request with event COMMENT (it neither approves nor requests ' +
          'changes): a body, and comments on lines of the pull request\'s diff at a commit. Returns ' +
          'JSON with the review\'s url. A comment on a line outside the diff fails with HTTP 422.',
        inputSchema: {
          number: z.number().int().positive().describe('The pull request number'),
          repo: prRepo,
          commitId: z.string().describe('The commit the comments\' lines belong to: the PR\'s head'),
          body: z.string().describe('The review body (markdown)'),
          comments: z
            .array(
              z.object({
                path: z.string().describe('File path in the repository'),
                line: z.number().int().positive().describe('Line on the new side of the diff'),
                side: z.literal('RIGHT').default('RIGHT'),
                body: z.string().describe('The comment (markdown)')
              })
            )
            .default([])
        }
      },
      async ({ number, repo: target, commitId, body, comments }) => {
        const r = await postPullRequestReview(ref.workspace, repo, dir, { number, repo: target, commitId, body, comments })
        return r.ok ? { content: [{ type: 'text', text: JSON.stringify({ url: r.url ?? null }) }] } : errorResult(r.text)
      }
    )
    server.registerTool(
      'git_push',
      {
        description:
          'Push the current branch to origin, setting upstream. Use this instead of ' +
          'a shell `git push`, which has no credentials here and will fail.'
      },
      () => gitTool(['push', '-u', 'origin', 'HEAD'])
    )
    server.registerTool(
      'create_pull_request',
      {
        description:
          'Push the current branch to origin and open a GitHub pull request with the ' +
          'gh CLI. Use this instead of a shell `git push` + `gh pr create` — this ' +
          'container has no credentials for origin and no gh at all.',
        inputSchema: {
          title: z.string().describe('Pull request title'),
          body: z.string().optional().describe('Pull request body (markdown)')
        }
      },
      async ({ title, body }) => {
        // Push, then `gh pr create`; a local repo is refused before the push
        // (git/pullRequest.ts) — the review loop's delivery calls the same function.
        const r = await openPullRequest(ref.workspace, repo, dir, { title, body })
        return r.ok ? { content: [{ type: 'text', text: r.text }] } : errorResult(r.text)
      }
    )
  }

  return server
}

/**
 * An http.Server exposing the github MCP for `ref`'s clone at `/mcp/<token>`.
 * Stateless: a fresh MCP server + transport per POST, so no per-session
 * bookkeeping; credentials resolve per tool call, so store edits apply live.
 * The token guards the endpoint, which must bind a container-reachable interface.
 */
export function buildGithubHttpServer(
  ref: EnvRef,
  repo: string,
  dir: string,
  mode: McpMode,
  token: string
): Server {
  return buildStatelessMcpHttpServer(token, 'github', () => makeMcpServer(ref, repo, dir, mode))
}
