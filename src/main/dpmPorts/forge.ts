// DPM's `ForgePort` (docs/requirements-delivery.md §5.3, §5.4, §6, §8, §11) over the host's `gh`.
//
// The rules, each enforced here:
//   - the repo is named from `RepoConfig.url` (`canonicalRepoId`), never from a clone: every command that
//     takes `--repo` gets `--repo <owner/name>`; `gh repo view` names it positionally and `gh api` in its path.
//     `GH_HOST` and `GH_REPO` are pinned to the same identity, so an inherited one cannot redirect a call;
//   - `gh` runs in a fresh empty directory, with git's repository discovery stopped there, so nothing of a
//     clone (cwd, remotes, config) is ever read;
//   - the credential is the repo's resolved access (`requireForgeAccess` → `forgeCliEnv`), the token only in
//     the env of that one child. A managed access gets nothing of the host's gh: no inherited token variable
//     and an empty `GH_CONFIG_DIR`, so a host login can neither stand in for the token nor outrank it;
//   - rate limits and auth hiccups are retried here with backoff, then thrown as `ForgeError { retry }` so the
//     engine keeps backing off without calling you (§11). A transient network or 5xx failure is retried here
//     for reads only: a write may have happened, and its step's recovery probe decides (§12);
//   - CI logs are untrusted text: control sequences stripped and the size capped (§5.4, §8). The session
//     manager PII-masks them on the way to the agent (§11).
import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import type { ForgeError, ForgePort } from '../../dpm/main'
import { CI_LOG_RUN_MAX_CHARS, type PrFacts } from '../../dpm/core'
import { canonicalRepoId } from '../../shared/repoId'
import { getWorkspace } from '../store'
import { forgeCliEnv, requireForgeAccess, TOOL_TIMEOUT_MS, withHostPath, type HostResult } from '../git/pullRequest'
import { safeRefName } from '../git/isolated'
import type { DpmRemote } from './git'

/** Waits before the retries of a rate-limited or auth-refused call (and of a read that met a transient failure). */
const BACKOFF_MS = [2_000, 10_000, 30_000]
/** GitHub's update-branch answers 202 and writes the merge commit later. */
const UPDATE_WAIT_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000]
/** The tail of an output a `ForgeError` carries. */
const TAIL_CHARS = 800
/** What is kept of one run's raw `--log-failed` output before it is cleaned and cut to its per-run cap. */
const LOG_KEEP_BYTES = 256 * 1024

/** `gh pr view --json` (§5.3). */
const VIEW_FIELDS = 'state,headRefOid,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,mergeCommit'

export interface DpmForgeDeps {
  /** Default: the workspace's `RepoConfig` and the access `requireForgeAccess` resolves. */
  remote?: (ws: string, repo: string) => Promise<DpmRemote>
  /** The waits before each retry (default 2 s, 10 s, 30 s); its length is the number of retries. */
  backoffMs?: number[]
  /** `updateBranch`: the waits between looks at the PR head after GitHub accepted the update (default ~1 min). */
  updateWaitMs?: number[]
  sleep?: (ms: number) => Promise<void>
}

/** §11: what every forge call throws. */
export class DpmForgeError extends Error implements ForgeError {
  readonly tail: string
  readonly retry?: 'auth' | 'rate-limit'
  constructor(message: string, tail: string, retry?: 'auth' | 'rate-limit') {
    super(message)
    this.name = 'ForgeError'
    this.tail = tail
    if (retry) this.retry = retry
  }
}

// --- the repo, the env, the call ---------------------------------------------------------

/** The forge's name for the repo: `owner/name` from `RepoConfig.url`, and its host. */
export function forgeRepo(url: string): { host: string; slug: string } {
  const id = canonicalRepoId(url)
  const parts = id?.path.split('/') ?? []
  const ok = (s: string | undefined): s is string => !!s && /^[A-Za-z0-9_.-]+$/.test(s) && !s.startsWith('-') && s !== '.' && s !== '..'
  if (!id || parts.length !== 2 || !ok(parts[0]) || !ok(parts[1]) || !/^[a-z0-9.-]+$/.test(id.host))
    throw new DpmForgeError(`repo URL "${url}" does not name a forge repo <owner>/<name>`, '')
  return { host: id.host, slug: `${parts[0]}/${parts[1]}` }
}

async function defaultRemote(ws: string, name: string): Promise<DpmRemote> {
  const repo = (await getWorkspace(ws)).repos.find((r) => r.name === name)
  if (!repo) throw new Error(`repo "${name}" is not registered in "${ws}"`)
  const got = await requireForgeAccess(ws, name)
  if ('error' in got) throw new Error(got.error)
  return { repo, access: got.access }
}

/** The repo's state for every forge call of one port method. */
interface Ctx {
  host: string
  slug: string
  env: NodeJS.ProcessEnv
  /** A gurt-managed credential: the host's gh config and token variables are kept out. */
  managed: boolean
}

/** Token variables gh reads before its config (go-gh `auth.TokenForHost`). */
const TOKEN_VARS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']

/** Repository-locating git variables a `gh` must not inherit (it runs git for some commands). */
const GIT_LOCATORS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']

/** The env of one gh call. `root` holds its empty `cwd` (and `config`, the managed `GH_CONFIG_DIR`). */
function ghEnv(c: Ctx, root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...c.env }
  for (const k of [...GIT_LOCATORS, 'GH_DEBUG', 'DEBUG', 'GH_FORCE_TTY', 'GH_BROWSER', 'BROWSER', 'GH_CONFIG_DIR']) delete env[k]
  if (c.managed) env['GH_CONFIG_DIR'] = path.join(root, 'config')
  else if (c.env['GH_CONFIG_DIR'] !== undefined) env['GH_CONFIG_DIR'] = c.env['GH_CONFIG_DIR']
  return {
    ...env,
    GH_HOST: c.host,
    GH_REPO: c.slug,
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_SPINNER_DISABLED: '1',
    GH_PAGER: '',
    PAGER: 'cat',
    NO_COLOR: '1',
    CLICOLOR: '0',
    // git, when gh runs it, finds no repository: discovery stops at gh's own empty cwd.
    GIT_CEILING_DIRECTORIES: root,
    GIT_TERMINAL_PROMPT: '0'
  }
}

type Failure = 'rate-limit' | 'auth' | 'transient'

const RATE_LIMIT = /rate limit|secondary rate|abuse detection|HTTP 429|submitted too quickly|too many requests/i
const AUTH = /HTTP 401|bad credentials|requires authentication|authentication required|gh auth login|not logged in|token (has )?expired|could not authenticate|invalid token/i
const TRANSIENT =
  /HTTP 50[0234]|bad gateway|service unavailable|gateway time-?out|i\/o timeout|timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|connection reset|could not resolve host|error connecting to|TLS handshake|unexpected EOF|SIGKILL|something went wrong/i

/** The class of a failed call: what may be retried. */
export function failureClass(text: string): Failure | undefined {
  if (RATE_LIMIT.test(text)) return 'rate-limit'
  if (AUTH.test(text)) return 'auth'
  if (TRANSIENT.test(text)) return 'transient'
  return undefined
}

const tailOf = (text: string): string => {
  const t = text.trim()
  return t.length <= TAIL_CHARS ? t : t.slice(t.length - TAIL_CHARS)
}

const firstLine = (text: string): string =>
  text
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean) ?? 'failed'

const notFound = (text: string): string =>
  /ENOENT/.test(text) && /\bgh\b/.test(text) ? 'the GitHub CLI `gh` is not installed on the host (not on PATH)' : firstLine(text)

/** What is kept of a JSON answer: beyond it the JSON is cut and refused. */
const STDOUT_MAX_BYTES = 10 * 1024 * 1024

/**
 * `gh` in a fresh empty dir; only the end of stdout (`keepBytes`) and of stderr is kept. Never rejects.
 * Not `runHost`: its failure text starts with `Command failed: gh <argv>`, and the argv (a PR title, the
 * GraphQL query) would then be classified as if gh had said it — "rate limit" in a title is not a rate limit.
 */
async function runGh(args: string[], env: NodeJS.ProcessEnv, cwd: string, keepBytes = STDOUT_MAX_BYTES): Promise<HostResult> {
  return new Promise((resolve) => {
    const out: Buffer[] = []
    let outLen = 0
    const err: Buffer[] = []
    let errLen = 0
    const keep = (bufs: Buffer[], len: number, chunk: Buffer, max: number): number => {
      bufs.push(chunk)
      len += chunk.length
      while (len - (bufs[0]?.length ?? 0) >= max && bufs.length > 1) len -= bufs.shift()!.length
      return len
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('gh', args, { cwd, env: withHostPath(env), stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ ok: false, text: e instanceof Error ? e.message : String(e), stdout: '' })
      return
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), TOOL_TIMEOUT_MS)
    child.stdout!.on('data', (c: Buffer) => (outLen = keep(out, outLen, c, keepBytes)))
    child.stderr!.on('data', (c: Buffer) => (errLen = keep(err, errLen, c, 16 * 1024)))
    let settled = false
    const done = (ok: boolean, why: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const stdout = Buffer.concat(out).toString('utf8')
      const stderr = Buffer.concat(err).toString('utf8')
      resolve({ ok, stdout, text: [stdout.slice(-2000), stderr, ok ? '' : why].map((s) => s.trim()).filter(Boolean).join('\n') || 'gh ok' })
    }
    child.on('error', (e) => done(false, e.message))
    child.on('close', (code, signal) => done(code === 0, signal ? `gh killed by ${signal}` : `gh exited with ${code}`))
  })
}

// --- PrFacts (§10) -------------------------------------------------------------------------

const CHECK = z.looseObject({
  __typename: z.string().optional().catch(undefined),
  name: z.string().optional().catch(undefined),
  context: z.string().optional().catch(undefined),
  workflowName: z.string().nullish().catch(undefined),
  status: z.string().nullish().catch(undefined),
  conclusion: z.string().nullish().catch(undefined),
  state: z.string().nullish().catch(undefined),
  detailsUrl: z.string().nullish().catch(undefined),
  targetUrl: z.string().nullish().catch(undefined),
  startedAt: z.string().nullish().catch(undefined),
  completedAt: z.string().nullish().catch(undefined),
  // Only from the GraphQL rollup (`checkContexts`): the app behind a check run, its workflow run, and whether
  // branch protection requires this very context.
  app: z.string().nullish().catch(undefined),
  runId: z.number().nullish().catch(undefined),
  isRequired: z.boolean().nullish().catch(undefined)
})
type Check = z.infer<typeof CHECK>

const VIEW = z.looseObject({
  state: z.string(),
  headRefOid: z.string(),
  mergeable: z.string().nullish().catch(undefined),
  mergeStateStatus: z.string().nullish().catch(undefined),
  reviewDecision: z.string().nullish().catch(undefined),
  statusCheckRollup: z.array(z.unknown()).nullish().catch(undefined),
  mergeCommit: z.looseObject({ oid: z.string().optional().catch(undefined) }).nullish().catch(undefined)
})
type View = z.infer<typeof VIEW>

type Verdict = 'pass' | 'fail' | 'pending'

const checkName = (c: Check): string => c.name ?? c.context ?? '?'
const isStatus = (c: Check): boolean => c.__typename === 'StatusContext' || (c.context !== undefined && c.name === undefined)
/** Which check this is, across reruns: kind, app, workflow and name. Two apps' checks of one name stay apart. */
const checkKey = (c: Check): string =>
  [isStatus(c) ? 's' : 'c', c.app ?? '', isStatus(c) ? '' : (c.workflowName ?? ''), checkName(c)].join('\n')

function verdict(c: Check): Verdict {
  if (isStatus(c)) {
    const s = (c.state ?? '').toUpperCase()
    if (s === 'SUCCESS') return 'pass'
    if (s === 'FAILURE' || s === 'ERROR') return 'fail'
    return 'pending' // PENDING, EXPECTED
  }
  if ((c.status ?? '').toUpperCase() !== 'COMPLETED') return 'pending' // QUEUED, IN_PROGRESS, WAITING, REQUESTED, PENDING
  const k = (c.conclusion ?? '').toUpperCase()
  if (k === 'SUCCESS' || k === 'NEUTRAL' || k === 'SKIPPED') return 'pass'
  if (!k) return 'pending'
  return 'fail' // FAILURE, TIMED_OUT, CANCELLED, ACTION_REQUIRED, STARTUP_FAILURE, STALE
}

/** The workflow run of an Actions check, from its URL (`…/actions/runs/<id>/job/<job>`). */
function runOf(c: Check): number | undefined {
  if (c.runId && Number.isSafeInteger(c.runId) && c.runId > 0) return c.runId
  const m = /\/actions\/runs\/(\d+)(?:[/?#]|$)/.exec(c.detailsUrl ?? c.targetUrl ?? '')
  const n = m ? Number(m[1]) : NaN
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

/** One entry per check: a rerun adds a newer check of the same name — a pending one wins, else the latest. */
function latestChecks(checks: Check[]): Check[] {
  const by = new Map<string, Check>()
  const when = (c: Check): string => c.completedAt ?? c.startedAt ?? ''
  for (const c of checks) {
    const key = checkKey(c)
    const had = by.get(key)
    if (!had) by.set(key, c)
    else if (verdict(had) === 'pending' && verdict(c) !== 'pending') continue
    else if (verdict(c) === 'pending' || when(c) >= when(had)) by.set(key, c)
  }
  return [...by.values()]
}

function mergeableOf(v: View): PrFacts['mergeable'] {
  const m = (v.mergeable ?? '').toUpperCase()
  const s = (v.mergeStateStatus ?? '').toUpperCase()
  if (m === 'CONFLICTING' || s === 'DIRTY') return 'conflict'
  switch (s) {
    case 'BEHIND':
      return 'behind'
    // UNSTABLE: mergeable, a check that is not required is not green; HAS_HOOKS: mergeable with pre-receive hooks.
    case 'CLEAN':
    case 'UNSTABLE':
    case 'HAS_HOOKS':
      return m === 'UNKNOWN' ? 'unknown' : 'clean'
    // BLOCKED: a required review or check is missing; DRAFT: a draft PR cannot be merged.
    case 'BLOCKED':
    case 'DRAFT':
      return 'blocked'
    default:
      return 'unknown'
  }
}

function reviewOf(v: View): PrFacts['review'] {
  switch ((v.reviewDecision ?? '').toUpperCase()) {
    case 'APPROVED':
      return 'approved'
    case 'CHANGES_REQUESTED':
      return 'changes'
    case 'REVIEW_REQUIRED':
      return 'required'
    default:
      return 'none'
  }
}

/**
 * `gh pr view --json …` → `PrFacts`. `contexts`: the head's rollup as `checkContexts` read it, with
 * `isRequired` per context — it replaces the view's rollup. When the forge marks any context required, only
 * those count; otherwise every check does (§5.3). Pending wins over red: the failed runs are rerun or read
 * only once their workflow has finished.
 */
export function prFacts(raw: unknown, contexts?: unknown[]): PrFacts {
  const v = VIEW.parse(raw)
  const all = latestChecks(
    (contexts ?? v.statusCheckRollup ?? []).flatMap((c) => {
      const p = CHECK.safeParse(c)
      return p.success ? [p.data] : []
    })
  )
  const counted = all.some((c) => c.isRequired === true) ? all.filter((c) => c.isRequired === true) : all
  const verdicts = counted.map(verdict)
  const checks: PrFacts['checks'] = !verdicts.length
    ? 'none'
    : verdicts.includes('pending')
      ? 'pending'
      : verdicts.includes('fail')
        ? 'red'
        : 'green'
  const failed = counted
    .filter((c) => verdict(c) === 'fail')
    .map((c) => {
      const run = runOf(c)
      return run !== undefined ? { name: checkName(c), run } : { name: checkName(c) }
    })
  const state = v.state.toUpperCase() === 'MERGED' ? 'merged' : v.state.toUpperCase() === 'CLOSED' ? 'closed' : 'open'
  const facts: PrFacts = { state, head: v.headRefOid, mergeable: mergeableOf(v), checks, failed, review: reviewOf(v) }
  if (v.mergeCommit?.oid) facts.mergeCommit = v.mergeCommit.oid
  return facts
}

// --- logs ----------------------------------------------------------------------------------

/** Untrusted CI text, made plain: no escape sequences or control characters, `\n` line ends. */
export function plainLog(text: string): string {
  return (
    text
      .replace(/\r\n?/g, '\n')
      // CSI and OSC sequences, then any other escape.
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b./g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0b-\x1f\x7f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, '')
  )
}

/** The end of `text`, at most `max` chars, cut at a line start when cut. */
function logTail(text: string, max: number): string {
  if (max <= 0) return ''
  if (text.length <= max) return text
  const end = text.slice(text.length - max)
  const nl = end.indexOf('\n')
  return nl >= 0 && nl < end.length - 1 ? end.slice(nl + 1) : end
}

// --- the required checks (§5.3) -------------------------------------------------------------

/** The head commit's rollup with `isRequired` per context. `gh pr view --json` has no `isRequired`, and
 *  matching `gh pr checks --required` back by name would merge two apps' checks of one name. */
const ROLLUP_QUERY = `query($owner: String!, $name: String!, $n: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $n) { commits(last: 1) { nodes { commit { oid
    statusCheckRollup { contexts(first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        __typename
        ... on CheckRun { name status conclusion detailsUrl startedAt completedAt isRequired(pullRequestNumber: $n)
          checkSuite { app { slug } workflowRun { databaseId workflow { name } } } }
        ... on StatusContext { context state targetUrl createdAt isRequired(pullRequestNumber: $n) }
      } } } } } } } }
}`

const ROLLUP = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        commits: z.object({
          nodes: z.array(
            z.object({
              commit: z.object({
                oid: z.string(),
                statusCheckRollup: z
                  .object({
                    contexts: z.object({
                      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
                      nodes: z.array(z.unknown())
                    })
                  })
                  .nullish()
              })
            })
          )
        })
      })
    })
  })
})

const NODE = z.looseObject({
  __typename: z.string().optional().catch(undefined),
  createdAt: z.string().nullish().catch(undefined),
  checkSuite: z
    .looseObject({
      app: z.looseObject({ slug: z.string().nullish().catch(undefined) }).nullish().catch(undefined),
      workflowRun: z
        .looseObject({
          databaseId: z.number().nullish().catch(undefined),
          workflow: z.looseObject({ name: z.string().nullish().catch(undefined) }).nullish().catch(undefined)
        })
        .nullish()
        .catch(undefined)
    })
    .nullish()
    .catch(undefined)
})

/** A GraphQL context node in the flat shape of `gh pr view`'s rollup, plus `app`, `runId`, `isRequired`. */
function flatContext(node: unknown): unknown {
  const n = NODE.safeParse(node)
  if (!n.success) return node
  const { checkSuite, createdAt, ...rest } = n.data
  if (rest.__typename === 'StatusContext') return { ...rest, startedAt: createdAt }
  return {
    ...rest,
    app: checkSuite?.app?.slug ?? undefined,
    runId: checkSuite?.workflowRun?.databaseId ?? undefined,
    workflowName: checkSuite?.workflowRun?.workflow?.name ?? undefined
  }
}

/** A forge (or an older GitHub Enterprise) whose schema has no `isRequired`: it does not report required checks. */
const NO_IS_REQUIRED = /Field 'isRequired' doesn't exist/i

/** Pages read of one rollup at most (100 contexts each). */
const ROLLUP_PAGES = 10

// --- the port ------------------------------------------------------------------------------

const JSON_OUT = (stdout: string, what: string): unknown => {
  try {
    return JSON.parse(stdout)
  } catch {
    throw new DpmForgeError(`${what}: gh printed no JSON`, tailOf(stdout))
  }
}

function positive(n: number, what: string): string {
  if (!Number.isSafeInteger(n) || n <= 0) throw new DpmForgeError(`${what}: not a number: ${n}`, '')
  return String(n)
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/i
function sha(s: string, what: string): string {
  if (!SHA.test(s)) throw new DpmForgeError(`${what}: not a commit sha: "${s}"`, '')
  return s
}

function branch(name: string, what: string): string {
  if (!name || name.startsWith('-') || !safeRefName(`refs/heads/${name}`))
    throw new DpmForgeError(`${what}: not a branch name: "${name}"`, '')
  return name
}

const NO_RIGHTS =
  /does not have (the correct )?permissions?|not have permission|must have (admin|write|push|maintain)|not authorized|resource not accessible|permission denied|HTTP 403/i
const MERGE_REFUSED =
  /graphql|merge queue|not mergeable|head branch was modified|base branch was modified|merge conflict|required status|approving review|review is required|still a draft|repository rule|protected branch|already merged|HTTP 40[59]|HTTP 422/i

/** `gh run view --log-failed` saying the log is not there (gone, or not written yet) — not that the forge failed. */
const LOG_UNAVAILABLE =
  /log not found|logs? (has|have) expired|logs? (is|are) no longer available|still in progress|logs will be available when it is complete|HTTP 404|HTTP 410/i

const PR_URL = /^(https?:\/\/\S+\/pull\/(\d+))\/?$/

export function createDpmForgePort(deps: DpmForgeDeps = {}): ForgePort {
  const remoteOf = deps.remote ?? defaultRemote
  const backoff = deps.backoffMs ?? BACKOFF_MS
  const updateWait = deps.updateWaitMs ?? UPDATE_WAIT_MS
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))

  const ctx = async (ws: string, repo: string, what: string): Promise<Ctx> => {
    let r: DpmRemote
    try {
      r = await remoteOf(ws, repo)
    } catch (e) {
      throw new DpmForgeError(`${what}: ${e instanceof Error ? e.message : String(e)}`, '')
    }
    const { access } = r
    if (access.mode === 'blocked') throw new DpmForgeError(`${what}: git access is blocked: ${access.reason ?? 'no credential resolves'}`, '')
    if (access.mode === 'local') throw new DpmForgeError(`${what}: repo "${repo}" is local to gurt, with no forge`, '')
    const { host, slug } = forgeRepo(r.repo.url)
    const managed = access.mode === 'managed'
    // Managed: only the provider's token (GH_TOKEN, and GH_ENTERPRISE_TOKEN for an Enterprise Server host).
    const base = { ...access.env }
    if (managed) for (const k of TOKEN_VARS) delete base[k]
    const gh = await forgeCliEnv({ ...access, env: base })
    if (gh.error || !gh.env) throw new DpmForgeError(`${what}: ${gh.error ?? 'no forge env'}`, '')
    return { host, slug, env: gh.env, managed }
  }

  /**
   * One `gh` call with the retries of §11: a rate limit or an auth refusal is retried after each backoff and
   * then thrown with `retry` set; `read` calls also retry a transient failure. Any other failure is returned
   * for the caller to read (`ok: false`).
   */
  const call = async (
    c: Ctx,
    args: string[],
    o: { what: string; read: boolean; keepBytes?: number; noRetry?: boolean }
  ): Promise<HostResult> => {
    for (let i = 0; ; i++) {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gurt-dpm-gh-'))
      let r: HostResult
      try {
        const cwd = path.join(root, 'cwd')
        await fs.mkdir(cwd)
        if (c.managed) await fs.mkdir(path.join(root, 'config'), { mode: 0o700 })
        r = await runGh(args, ghEnv(c, root), cwd, o.keepBytes)
      } finally {
        await fs.rm(root, { recursive: true, force: true })
      }
      if (r.ok) return r
      const cls = failureClass(r.text)
      const again = cls === 'rate-limit' || cls === 'auth' || (o.read && cls === 'transient')
      if (again && !o.noRetry && i < backoff.length) {
        await sleep(backoff[i]!)
        continue
      }
      if (cls === 'rate-limit' || cls === 'auth')
        throw new DpmForgeError(`${o.what}: ${cls === 'auth' ? 'the forge refused the credential' : 'rate limited by the forge'}`, tailOf(r.text), cls)
      return r
    }
  }
  const fail = (r: HostResult, what: string): never => {
    throw new DpmForgeError(`${what}: ${notFound(r.text)}`, tailOf(r.text))
  }
  const must = (r: HostResult, what: string): string => (r.ok ? r.stdout : fail(r, what))
  const repoArg = (c: Ctx): string[] => ['--repo', c.slug]

  /** The head's rollup with `isRequired` (see `ROLLUP_QUERY`), or undefined when the forge reports no
   *  required checks at all. Any other failure throws: guessing would count the wrong checks. */
  const checkContexts = async (c: Ctx, n: string): Promise<{ oid: string; contexts: unknown[] } | undefined> => {
    const [owner, name] = c.slug.split('/') as [string, string]
    const contexts: unknown[] = []
    let oid = ''
    let cursor: string | undefined
    for (let page = 0; page < ROLLUP_PAGES; page++) {
      const args = ['api', 'graphql', '--hostname', c.host, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `n=${n}`]
      if (cursor) args.push('-f', `cursor=${cursor}`)
      args.push('-f', `query=${ROLLUP_QUERY}`)
      const r = await call(c, args, { what: 'check rollup', read: true })
      if (!r.ok && NO_IS_REQUIRED.test(r.text)) return undefined
      const parsed = ROLLUP.safeParse(JSON_OUT(must(r, 'check rollup'), 'check rollup'))
      if (!parsed.success) throw new DpmForgeError('check rollup: the forge answered without the head commit', tailOf(r.stdout))
      const commit = parsed.data.data.repository.pullRequest.commits.nodes[0]?.commit
      if (!commit) throw new DpmForgeError('check rollup: the PR has no head commit', tailOf(r.stdout))
      if (oid && commit.oid !== oid) throw new DpmForgeError('check rollup: the PR head moved while its checks were read', '')
      oid = commit.oid
      const ctxs = commit.statusCheckRollup?.contexts
      if (!ctxs) break
      contexts.push(...ctxs.nodes.map(flatContext))
      if (!ctxs.pageInfo.hasNextPage || !ctxs.pageInfo.endCursor) break
      cursor = ctxs.pageInfo.endCursor
    }
    return { oid, contexts }
  }

  const view = async (c: Ctx, n: string, fields: string): Promise<unknown> =>
    JSON_OUT(must(await call(c, ['pr', 'view', n, ...repoArg(c), '--json', fields], { what: 'pr view', read: true }), 'pr view'), 'pr view')

  /** §6 `--delete-branch`, after the merge and apart from it: best effort, never the merge's answer. Only this
   *  repo's head branch, and only while it still is the merged sha. */
  const deleteBranch = async (c: Ctx, num: string, mergedHead: string): Promise<void> => {
    try {
      const pr = z
        .looseObject({ headRefName: z.string(), isCrossRepository: z.boolean().optional() })
        .safeParse(await view(c, num, 'headRefName,isCrossRepository'))
      if (!pr.success || pr.data.isCrossRepository) return
      const ref = branch(pr.data.headRefName, 'delete-branch').split('/').map(encodeURIComponent).join('/')
      const got = await call(c, ['api', '--hostname', c.host, `repos/${c.slug}/git/ref/heads/${ref}`], { what: 'branch', read: true, noRetry: true })
      const at = z.looseObject({ object: z.looseObject({ sha: z.string() }) }).safeParse(got.ok ? JSON.parse(got.stdout) : null)
      if (!at.success || at.data.object.sha !== mergedHead) return
      await call(c, ['api', '--hostname', c.host, '--method', 'DELETE', `repos/${c.slug}/git/refs/heads/${ref}`], {
        what: 'delete-branch',
        read: false,
        noRetry: true
      })
    } catch {
      // The branch stays: the merge is what counts.
    }
  }

  const findPr: ForgePort['findPr'] = async (ws, repo, head) => {
    const c = await ctx(ws, repo, 'findPr')
    const h = branch(head, 'findPr')
    const r = await call(
      c,
      ['pr', 'list', ...repoArg(c), `--head=${h}`, '--state', 'all', '--limit', '50', '--json', 'number,url,state,headRefName,isCrossRepository'],
      { what: 'pr list', read: true }
    )
    const list = z
      .array(z.looseObject({ number: z.number(), url: z.string(), state: z.string(), headRefName: z.string(), isCrossRepository: z.boolean().optional() }))
      .parse(JSON_OUT(must(r, 'pr list'), 'pr list'))
      // `--head` matches the branch name only: a fork's PR from a branch of the same name is not ours.
      .filter((p) => p.headRefName === h && p.isCrossRepository !== true)
    const pick = list.find((p) => p.state.toUpperCase() === 'OPEN') ?? list[0]
    if (!pick) return undefined
    const st = pick.state.toUpperCase()
    return { number: pick.number, url: pick.url, state: st === 'MERGED' ? 'merged' : st === 'CLOSED' ? 'closed' : 'open' }
  }

  return {
    async defaultBranch(ws, repo) {
      const c = await ctx(ws, repo, 'defaultBranch')
      // `gh repo view` has no `--repo`: the repo is its argument.
      const out = must(await call(c, ['repo', 'view', c.slug, '--json', 'defaultBranchRef'], { what: 'repo view', read: true }), 'repo view')
      const name = z.object({ defaultBranchRef: z.object({ name: z.string() }).nullish() }).parse(JSON_OUT(out, 'repo view')).defaultBranchRef?.name
      if (!name) throw new DpmForgeError(`defaultBranch: ${c.slug} has no default branch (empty repo)`, tailOf(out))
      return branch(name, 'defaultBranch')
    },

    findPr,

    async openPr(ws, repo, p) {
      const c = await ctx(ws, repo, 'openPr')
      const args = ['pr', 'create', ...repoArg(c), `--head=${branch(p.head, 'openPr')}`, `--base=${branch(p.base, 'openPr')}`]
      // The body goes by file: no argv size limit, and it is not on the process list.
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gurt-dpm-pr-'))
      let r: HostResult
      try {
        const bodyFile = path.join(dir, 'body.md')
        await fs.writeFile(bodyFile, p.body, { mode: 0o600 })
        args.push(`--title=${p.title}`, `--body-file=${bodyFile}`)
        if (p.draft) args.push('--draft')
        // A write: a transient failure is not retried here (the open-pr probe, `findPr`, decides on recovery).
        r = await call(c, args, { what: 'pr create', read: false })
      } finally {
        await fs.rm(dir, { recursive: true, force: true })
      }
      if (!r.ok && /already exists/i.test(r.text)) {
        // Ours from an earlier try whose answer was lost, or one opened by hand: an open PR with this head is reused.
        const had = await findPr(ws, repo, p.head)
        if (had?.state === 'open') return { number: had.number, url: had.url }
      }
      const out = must(r, 'pr create')
      for (const line of out.split('\n').map((l) => l.trim()).reverse()) {
        const m = PR_URL.exec(line)
        if (m) return { number: Number(m[2]), url: m[1]! }
      }
      throw new DpmForgeError('pr create: gh printed no pull request URL', tailOf(out))
    },

    async view(ws, repo, n) {
      const c = await ctx(ws, repo, 'view')
      const num = positive(n, 'view')
      // Two reads: the view, then the required flags of the head's checks. A push between them is read again.
      for (let i = 0; i < 2; i++) {
        const raw = await view(c, num, VIEW_FIELDS)
        const parsed = VIEW.safeParse(raw)
        if (!parsed.success) throw new DpmForgeError('pr view: the forge answered without state or head', tailOf(JSON.stringify(raw)))
        const open = parsed.data.state.toUpperCase() === 'OPEN'
        if (!open || !parsed.data.statusCheckRollup?.length) return prFacts(parsed.data)
        const rollup = await checkContexts(c, num)
        if (!rollup) return prFacts(parsed.data)
        if (rollup.oid === parsed.data.headRefOid) return prFacts(parsed.data, rollup.contexts)
      }
      throw new DpmForgeError('view: the PR head moved while its checks were read', '')
    },

    async failedLogs(ws, repo, runs, maxChars) {
      const c = await ctx(ws, repo, 'failedLogs')
      const parts: string[] = []
      let left = Math.max(0, Math.floor(maxChars))
      // ≤ CI_LOG_RUN_MAX_CHARS per run and ≤ maxChars in all, headers and line ends included (§5.4).
      for (const run of [...new Set(runs)]) {
        const id = positive(run, 'failedLogs')
        const head = `--- run ${id} ---\n`
        const room = Math.min(CI_LOG_RUN_MAX_CHARS, left) - head.length - 1
        if (room <= 0) break
        const r = await call(c, ['run', 'view', id, ...repoArg(c), '--log-failed'], { what: 'run view', read: true, keepBytes: LOG_KEEP_BYTES })
        // A run whose log does not exist (expired, deleted, still running) costs a line, not the fix. Any other
        // failure — an outage after the read retries, no gh — throws (§11): a fix without its log is a wasted attempt.
        if (!r.ok && !LOG_UNAVAILABLE.test(r.text)) fail(r, 'run view')
        const body = r.ok ? logTail(plainLog(r.stdout).trim(), room) : `(no log: ${plainLog(firstLine(r.text))})`.slice(0, room)
        const part = `${head}${body}\n`
        parts.push(part)
        left -= part.length
      }
      return parts.join('')
    },

    async rerunFailed(ws, repo, run) {
      const c = await ctx(ws, repo, 'rerunFailed')
      must(await call(c, ['run', 'rerun', positive(run, 'rerunFailed'), ...repoArg(c), '--failed'], { what: 'run rerun', read: false }), 'run rerun')
    },

    async updateBranch(ws, repo, n, expectedHead) {
      const c = await ctx(ws, repo, 'updateBranch')
      const num = positive(n, 'updateBranch')
      const old = sha(expectedHead, 'updateBranch')
      // `gh api` has no `--repo`: the repo is in the path, the host given outright.
      const r = await call(
        c,
        ['api', '--hostname', c.host, '--method', 'PUT', `repos/${c.slug}/pulls/${num}/update-branch`, '-f', `expected_head_sha=${old}`],
        { what: 'update-branch', read: false }
      )
      if (!r.ok) {
        if (/merge conflict/i.test(r.text)) return 'conflict'
        // Not behind any more: nothing to bring in, and the next poll judges it.
        if (/no new commits/i.test(r.text)) return 'ok'
        // A moved head throws: answering 'ok' would let the engine adopt someone else's push as its update.
        if (/expected head sha|head sha didn.?t match/i.test(r.text))
          throw new DpmForgeError(`update-branch: the PR head is no longer ${old.slice(0, 12)}`, tailOf(r.text))
        return fail(r, 'update-branch')
      }
      // 202: GitHub merges the base in later. Done only once the head has moved — the engine fetches the branch
      // next (§5.4), and the old head would make the update look like someone else's push.
      for (const ms of [0, ...updateWait]) {
        if (ms) await sleep(ms)
        const now = z
          .looseObject({ headRefOid: z.string(), mergeable: z.string().nullish().catch(undefined) })
          .safeParse(await view(c, num, 'headRefOid,mergeable'))
        if (!now.success) continue
        if (now.data.headRefOid !== old) return 'ok'
        if ((now.data.mergeable ?? '').toUpperCase() === 'CONFLICTING') return 'conflict'
      }
      throw new DpmForgeError(`update-branch: accepted, but the PR head is still ${old.slice(0, 12)}`, '')
    },

    async merge(ws, repo, n, head) {
      const c = await ctx(ws, repo, 'merge')
      const num = positive(n, 'merge')
      const pushed = sha(head, 'merge')
      // The REST merge, not `gh pr merge`: gh hands a PR to the forge's own merge queue, or turns on auto-merge,
      // when the branch asks for that — side effects §13 leaves out, and that would merge without DPM. The REST
      // call only merges now, and only `sha` (gh's --match-head-commit). Its answer carries the merge commit.
      const r = await call(
        c,
        ['api', '--hostname', c.host, '--method', 'PUT', `repos/${c.slug}/pulls/${num}/merge`, '-f', 'merge_method=squash', '-f', `sha=${pushed}`],
        { what: 'merge', read: false }
      )
      let merged: string | undefined
      if (r.ok) {
        const ans = z.looseObject({ merged: z.boolean().optional(), sha: z.string().optional() }).safeParse(JSON_OUT(r.stdout, 'merge'))
        if (ans.success && ans.data.merged !== false && ans.data.sha && SHA.test(ans.data.sha)) merged = ans.data.sha
      }
      if (!merged) {
        // An earlier try merged it, or the answer was unreadable: the PR's own state decides.
        const after = z
          .looseObject({ state: z.string(), mergeCommit: z.looseObject({ oid: z.string().optional() }).nullish() })
          .safeParse(await view(c, num, 'state,mergeCommit'))
        if (after.success && after.data.state.toUpperCase() === 'MERGED' && after.data.mergeCommit?.oid) merged = after.data.mergeCommit.oid
      }
      if (merged) {
        await deleteBranch(c, num, pushed)
        return { sha: merged }
      }
      if (r.ok) return 'refused'
      if (NO_RIGHTS.test(r.text)) return 'no-rights'
      // Head moved, not mergeable, rules, the forge's merge queue required: poll and decide again.
      if (MERGE_REFUSED.test(r.text)) return 'refused'
      return fail(r, 'merge')
    }
  }
}
