// Host-side "push, then open a GitHub pull request" — extracted from the github
// MCP tool `create_pull_request` (mcp/githubServer.ts), with its local-repo
// refusal. No credential ever enters a container — everything here runs on the
// host under the repo's resolved access (git/env.ts).
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import nodePath from 'node:path'
import { promisify } from 'node:util'
import { hostGitAccessForRepo, type HostGitAccess } from './env'
import { providerForHost } from './providers'

const pexec = promisify(execFile)

/** Outcome of a host command: `text` is what the caller shows (stdout+stderr
 *  flattened, or the failure's), `stdout` alone is for parsing. */
export interface HostResult {
  ok: boolean
  text: string
  stdout: string
}

/**
 * gurt's main process is launched from the GUI, whose PATH often lacks the
 * Homebrew/usr-local dirs where `git`/`gh` live. Augment the resolved git env
 * so the tools resolve.
 */
export function withHostPath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const extra = ['/opt/homebrew/bin', '/usr/local/bin']
  const path = [env['PATH'], ...extra].filter(Boolean).join(':')
  return { ...env, PATH: path }
}

/** Bounds every host subprocess: `GIT_TERMINAL_PROMPT=0` stops a *prompt*, not
 *  a TCP stall against an unreachable forge — without this the MCP call (and
 *  the agent's turn behind it) would hang forever. Generous, matching the push
 *  bound in changes.ts. */
export const TOOL_TIMEOUT_MS = 120_000

/** Run a host command in the clone; never rejects. */
export async function runHost(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<HostResult> {
  try {
    const { stdout, stderr } = await pexec(cmd, args, {
      cwd,
      env: withHostPath(env),
      maxBuffer: 10 * 1024 * 1024,
      timeout: TOOL_TIMEOUT_MS,
      killSignal: 'SIGKILL'
    })
    const text = [stdout, stderr].map((s) => s.trim()).filter(Boolean).join('\n') || `${cmd} ok`
    return { ok: true, text, stdout }
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string }
    const text =
      [err.stdout, err.stderr, err.message].map((s) => s?.trim()).filter(Boolean).join('\n') ||
      'command failed'
    return { ok: false, text, stdout: err.stdout ?? '' }
  }
}

/**
 * Env for the `gh` CLI under `access`: managed → the provider's forge env
 * (e.g. GH_TOKEN/GH_HOST) on top of the git env, so the embedded push and the
 * API call use the same credential; ambient → the host env as-is (explicit
 * `git-host`). `error` set (a message) when the credential cannot serve the
 * forge API.
 */
export async function forgeCliEnv(
  access: HostGitAccess
): Promise<{ env?: NodeJS.ProcessEnv; error?: string }> {
  if (access.mode === 'ambient') return { env: access.env }
  const provider = access.host ? providerForHost(access.host) : null
  if (!provider) return { error: `no forge provider matches host "${access.host ?? '?'}"` }
  const entry = access.resolution?.entry
  const forge = entry ? await provider.forgeEnv(entry, access.host!) : null
  if (!forge) return { error: `credential "${entry?.label ?? '?'}" cannot serve the ${provider.id} API` }
  return { env: { ...access.env, ...forge } }
}

/** The access for a pull request or any other forge call, or the reason it is
 *  refused — same policy as everywhere (no silent fallback to ambient auth). */
export async function requireForgeAccess(
  ws: string,
  repo: string
): Promise<{ access: HostGitAccess } | { error: string }> {
  const access = await hostGitAccessForRepo(ws, repo)
  if (access.mode === 'blocked')
    return { error: `git access is blocked: ${access.reason ?? 'no credential resolves'}` }
  return { access }
}

/** Refused before the push, so a call does not half-succeed: a local repo's
 *  origin is a bare repo on this machine, with no forge to open a pull request
 *  on (docs/requirements-new-projects.md §4). */
export const localRepoNoPr = (repo: string): string =>
  `repo "${repo}" is local to gurt and not published to a forge yet, so there is ` +
  'nothing to open a pull request on — use git_push to push to its local origin; ' +
  'the user can publish it from Settings → Repos'

export interface PullRequestOptions {
  title: string
  body?: string | undefined
}

export type PullRequestResult =
  | { ok: true; text: string; url: string | undefined }
  | { ok: false; text: string }

/** The PR URL `gh pr create` prints: its last line that is one. */
const urlOf = (stdout: string): string | undefined =>
  stdout.split('\n').map((l) => l.trim()).filter((l) => /^https?:\/\/\S+$/.test(l)).pop()

/**
 * Push the current branch of `dir` to origin and open a pull request with the
 * `gh` CLI. `gh` infers the head from the current branch and the base from the
 * repo default.
 */
export async function openPullRequest(
  ws: string,
  repo: string,
  dir: string,
  opts: PullRequestOptions
): Promise<PullRequestResult> {
  const got = await requireForgeAccess(ws, repo)
  if ('error' in got) return { ok: false, text: got.error }
  const access = got.access
  if (access.mode === 'local') return { ok: false, text: localRepoNoPr(repo) }
  const push = await runHost(
    'git',
    ['-C', dir, ...access.gitArgs, 'push', '-u', 'origin', 'HEAD'],
    dir,
    access.env
  )
  if (!push.ok) return { ok: false, text: push.text }
  const gh = await forgeCliEnv(access)
  if (gh.error) return { ok: false, text: gh.error }
  const created = await runHost(
    'gh',
    ['pr', 'create', '--title', opts.title, '--body', opts.body ?? ''],
    dir,
    gh.env!
  )
  return created.ok
    ? { ok: true, text: created.text, url: urlOf(created.stdout) }
    : { ok: false, text: created.text }
}


// --- reading a PR and posting a review (requirements-rpm-review-entry §8) -----------------------------

/** `owner/name` or `host/owner/name`: the repo a PR call names, else the clone's own (gh reads its remote). */
export const PR_REPO = /^(?:[A-Za-z0-9.-]+\/)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** The fields `get_pull_request` returns (`gh pr view --json`). */
export const PR_FIELDS = 'number,url,state,title,body,baseRefName,headRefName,headRefOid,isCrossRepository'

export interface PrTarget {
  number: number
  /** `owner/name` or `host/owner/name`; absent = the repo of the clone `dir`. */
  repo?: string | undefined
}

/** The forge env for a PR call, or why there is none (blocked, a local repo, no forge credential). */
async function prEnv(ws: string, repo: string): Promise<{ env: NodeJS.ProcessEnv } | { error: string }> {
  const got = await requireForgeAccess(ws, repo)
  if ('error' in got) return got
  if (got.access.mode === 'local') return { error: `repo "${repo}" is local to gurt and not published to a forge yet: it has no pull requests` }
  const gh = await forgeCliEnv(got.access)
  return gh.error ? { error: gh.error } : { env: gh.env! }
}

const checkTarget = (t: PrTarget): string | undefined =>
  !Number.isInteger(t.number) || t.number < 1 ? `not a pull request number: ${t.number}`
  : t.repo !== undefined && !PR_REPO.test(t.repo) ? `not a repository: "${t.repo}"`
  : undefined

/** `gh pr view <n> [-R repo] --json …`: the PR as JSON text (`stdout`), or the failure's text. */
export async function readPullRequest(ws: string, repo: string, dir: string, t: PrTarget): Promise<HostResult> {
  const bad = checkTarget(t)
  if (bad) return { ok: false, text: bad, stdout: '' }
  const env = await prEnv(ws, repo)
  if ('error' in env) return { ok: false, text: env.error, stdout: '' }
  return runHost('gh', ['pr', 'view', String(t.number), ...(t.repo ? ['-R', t.repo] : []), '--json', PR_FIELDS], dir, env.env)
}

export interface ReviewPost extends PrTarget {
  /** The PR's head commit the comments' lines belong to. */
  commitId: string
  body: string
  comments: { path: string; line: number; side: 'RIGHT'; body: string }[]
}

/**
 * Post a GitHub review with event `COMMENT` (never approve or request changes: the user decides those on
 * GitHub, §8.2): `gh api -X POST repos/<owner>/<name>/pulls/<n>/reviews`. The JSON goes through a file
 * (`--input`), as the runner has no stdin. A line outside the PR's diff is GitHub's HTTP 422, in `text`.
 */
export async function postPullRequestReview(ws: string, repo: string, dir: string, r: ReviewPost): Promise<HostResult & { url?: string }> {
  const bad = checkTarget(r) ?? (/^[0-9a-f]{40,64}$/.test(r.commitId) ? undefined : `not a commit id: "${r.commitId}"`)
  if (bad) return { ok: false, text: bad, stdout: '' }
  const env = await prEnv(ws, repo)
  if ('error' in env) return { ok: false, text: env.error, stdout: '' }
  // host/owner/name → --hostname host and repos/owner/name; none → gh fills {owner}/{repo} from the clone.
  const parts = r.repo?.split('/') ?? []
  const host = parts.length === 3 ? parts[0] : undefined
  const path = parts.length ? `repos/${parts.slice(-2).join('/')}/pulls/${r.number}/reviews` : `repos/{owner}/{repo}/pulls/${r.number}/reviews`
  const tmp = await fs.promises.mkdtemp(nodePath.join(os.tmpdir(), 'gurt-review-'))
  const file = nodePath.join(tmp, 'review.json')
  try {
    await fs.promises.writeFile(file, JSON.stringify({ commit_id: r.commitId, body: r.body, event: 'COMMENT', comments: r.comments }), { mode: 0o600 })
    const res = await runHost('gh', ['api', '-X', 'POST', ...(host ? ['--hostname', host] : []), path, '--input', file], dir, env.env)
    if (!res.ok) return res
    let url: string | undefined
    try {
      const j = JSON.parse(res.stdout) as { html_url?: unknown }
      if (typeof j.html_url === 'string') url = j.html_url
    } catch {
      // gh printed something else: the review is posted all the same.
    }
    return { ...res, ...(url && { url }) }
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => undefined)
  }
}

// --- a PR's review threads (requirements-rpm-review-entry §8.3) ----------------------------------------

/** One review thread as `list_review_threads` returns it: every thread, resolved and outdated ones too, with
 *  each comment's author and whether that author is a bot (GraphQL `__typename` `Bot`). */
export interface ReviewThread {
  resolved: boolean
  outdated: boolean
  /** The file; null for none. */
  path: string | null
  /** The line on the PR's side; null for a file-level comment or an outdated one. */
  line: number | null
  /** The diff side the line is on: `LEFT` is the base (a deleted line), `RIGHT` the PR's head. */
  side: 'LEFT' | 'RIGHT' | null
  comments: ReviewComment[]
}

export interface ReviewComment {
  /** The login; `ghost` for a deleted account. */
  author: string
  bot: boolean
  body: string
  url: string
}

/** The latest opinionated review of each reviewer (`latestOpinionatedReviews`: approve or request changes, so a
 *  later comment-only review does not hide a change request still standing): its own body (a "changes
 *  requested" summary has no thread). */
export interface ReviewSummary extends ReviewComment {
  /** APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED, PENDING. */
  state: string
}

export interface ReviewThreadsRead {
  threads: ReviewThread[]
  reviews: ReviewSummary[]
}

/** Pages of 100 read at most per connection (threads, one thread's comments, the latest opinionated reviews): a PR with more
 *  is refused rather than read in part — a partial read would import less than the PR asks for, and say nothing. */
const MAX_PAGES = 10

const PAGE = 'pageInfo { hasNextPage endCursor }'
const AUTHOR = 'author { login __typename }'

const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        ${PAGE}
        nodes {
          id isResolved isOutdated path line diffSide
          comments(first: 100) { ${PAGE} nodes { body url ${AUTHOR} } }
        }
      }
    }
  }
}`

/** The rest of one thread's comments, past its first page. */
const COMMENTS_QUERY = `query($id: ID!, $after: String) {
  node(id: $id) { ... on PullRequestReviewThread { comments(first: 100, after: $after) { ${PAGE} nodes { body url ${AUTHOR} } } } }
}`

const REVIEWS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      latestOpinionatedReviews(first: 100, after: $after) { ${PAGE} nodes { state body url ${AUTHOR} } }
    }
  }
}`

interface GqlAuthor { login?: unknown; __typename?: unknown }
interface GqlComment { body?: unknown; url?: unknown; author?: GqlAuthor | null }
interface GqlPage<T> { pageInfo?: { hasNextPage?: unknown; endCursor?: unknown }; nodes?: T[] }
interface GqlThread { id?: unknown; isResolved?: unknown; isOutdated?: unknown; path?: unknown; line?: unknown; diffSide?: unknown; comments?: GqlPage<GqlComment> }

const comment = (c: GqlComment): ReviewComment => ({
  author: typeof c.author?.login === 'string' ? c.author.login : 'ghost',
  bot: c.author?.__typename === 'Bot',
  body: typeof c.body === 'string' ? c.body : '',
  url: typeof c.url === 'string' ? c.url : ''
})

/** The cursor of the next page, or undefined when the connection is read to its end. */
const nextCursor = (p: GqlPage<unknown> | undefined): string | undefined =>
  p?.pageInfo?.hasNextPage === true && typeof p.pageInfo.endCursor === 'string' ? p.pageInfo.endCursor : undefined

/**
 * `gh api graphql`: the PR's review threads (resolved or not, outdated or not, their path, line and every
 * comment) and each reviewer's latest opinionated review. The REST `pulls/<n>/comments` cannot tell a resolved thread from
 * an open one. Every connection is read to its end, page by page, up to `MAX_PAGES` each. Without `repo`, gh
 * fills `{owner}`/`{repo}` from the clone's remote.
 */
export async function readReviewThreads(ws: string, repo: string, dir: string, t: PrTarget): Promise<{ ok: true; read: ReviewThreadsRead } | { ok: false; text: string }> {
  const bad = checkTarget(t)
  if (bad) return { ok: false, text: bad }
  const env = await prEnv(ws, repo)
  if ('error' in env) return { ok: false, text: env.error }
  const parts = t.repo?.split('/') ?? []
  const host = parts.length === 3 ? parts[0] : undefined
  // A named repo goes as raw strings (-f: an all-digit owner stays a string); the placeholders need -F.
  const [owner, name] = parts.length ? parts.slice(-2) : ['{owner}', '{repo}']
  const field = parts.length ? '-f' : '-F'
  const prVars = [field, `owner=${owner}`, field, `name=${name}`, '-F', `number=${t.number}`]
  const gql: Gql = async (query, vars, after) => {
    const args = ['api', 'graphql', ...(host ? ['--hostname', host] : []), '-f', `query=${query}`, ...vars, ...(after ? ['-f', `after=${after}`] : [])]
    const r = await runHost('gh', args, dir, env.env)
    if (!r.ok) return { text: r.text }
    try {
      return { data: (JSON.parse(r.stdout) as { data?: unknown }).data }
    } catch {
      return { text: `gh answered something that is not JSON: ${r.text.slice(0, 200)}` }
    }
  }
  return pagedReviewThreads(t.number, prVars, gql)
}

/** One GraphQL query with its variables (gh's `-f`/`-F` pairs) and a page cursor: its `data`, or the failure. */
export type Gql = (query: string, vars: string[], after: string | undefined) => Promise<{ data: unknown } | { text: string }>

/** The reading behind `readReviewThreads`, over any `gql`: every connection to its end (tested without gh). */
export async function pagedReviewThreads(number: number, prVars: string[], gql: Gql): Promise<{ ok: true; read: ReviewThreadsRead } | { ok: false; text: string }> {
  /** Every node of one connection, page after page; `pick` finds the connection in a page's data. */
  const all = async <T>(what: string, query: string, vars: string[], pick: (data: unknown) => GqlPage<T> | undefined, first?: GqlPage<T>): Promise<T[] | { text: string }> => {
    const nodes: T[] = [...(first?.nodes ?? [])]
    let after = first ? nextCursor(first) : undefined
    if (first && !after) return nodes
    for (let page = first ? 1 : 0; page < MAX_PAGES; page++) {
      const got = await gql(query, vars, after)
      if ('text' in got) return got
      const conn = pick(got.data)
      if (!conn) return { text: `pull request #${number} was not found` }
      nodes.push(...(conn.nodes ?? []))
      after = nextCursor(conn)
      if (!after) return nodes
    }
    return { text: `pull request #${number} has more than ${MAX_PAGES * 100} ${what}` }
  }
  type PrData = { repository?: { pullRequest?: { reviewThreads?: GqlPage<GqlThread>; latestOpinionatedReviews?: GqlPage<GqlComment & { state?: unknown }> } | null } | null } | undefined

  const threads = await all('review threads', THREADS_QUERY, prVars, (d) => (d as PrData)?.repository?.pullRequest?.reviewThreads)
  if (!Array.isArray(threads)) return { ok: false, ...threads }
  const read: ReviewThreadsRead = { threads: [], reviews: [] }
  for (const n of threads) {
    // A long discussion: the comments past the first page, so a late reply is not lost.
    if (nextCursor(n.comments) && typeof n.id !== 'string') return { ok: false, text: `a review thread of pull request #${number} has more comments than can be read` }
    const comments = nextCursor(n.comments)
      ? await all(`comments in one review thread`, COMMENTS_QUERY, ['-f', `id=${String(n.id)}`], (d) => (d as { node?: { comments?: GqlPage<GqlComment> } | null } | undefined)?.node?.comments, n.comments)
      : n.comments?.nodes ?? []
    if (!Array.isArray(comments)) return { ok: false, ...comments }
    read.threads.push({
      resolved: n.isResolved === true,
      outdated: n.isOutdated === true,
      path: typeof n.path === 'string' && n.path ? n.path : null,
      line: typeof n.line === 'number' ? n.line : null,
      side: n.diffSide === 'LEFT' || n.diffSide === 'RIGHT' ? n.diffSide : null,
      comments: comments.map(comment)
    })
  }
  const reviews = await all('reviewers', REVIEWS_QUERY, prVars, (d) => (d as PrData)?.repository?.pullRequest?.latestOpinionatedReviews)
  if (!Array.isArray(reviews)) return { ok: false, ...reviews }
  for (const v of reviews) read.reviews.push({ ...comment(v), state: typeof v.state === 'string' ? v.state : '' })
  return { ok: true, read }
}
