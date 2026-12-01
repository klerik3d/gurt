// DPM task 6: the forge port over the host `gh` (docs/requirements-delivery.md §5.3, §5.4, §6, §8, §11,
// §14 T6), against a fake `gh` on PATH that answers from recorded JSON fixtures (scripts/fixtures/dpm-forge)
// and logs every call: the argv (always `--repo <owner/name>` from RepoConfig.url, never a clone's cwd), the
// PrFacts mappings, and the error classes (typed answers, retry with backoff, ForgeError).
//
//   node --test scripts/dpm-forge.test.mjs
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURES = path.join(ROOT, 'scripts', 'fixtures', 'dpm-forge')
const S = (rel) => JSON.stringify(path.join(ROOT, rel))
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-dpm-forge-'))
process.env.GURT_ROOT = GURT_ROOT
process.env.GURT_FORCE_PLAINTEXT = '1'
const outfile = path.join(os.tmpdir(), `gurt-dpm-forge-${process.pid}.mjs`)
await bundle({
  stdin: { contents: `export * from ${S('src/main/dpmPorts/index.ts')}`, resolveDir: ROOT, loader: 'ts', sourcefile: 'entry.ts' },
  outfile
})
const m = await import(pathToFileURL(outfile).href)
after(() => {
  fs.rmSync(outfile, { force: true })
  fs.rmSync(GURT_ROOT, { recursive: true, force: true })
})

// --- the fake gh ---------------------------------------------------------------------------
// It plays `script.json` in order: each step names the subcommand it expects (`expect`, e.g. "pr view") and
// what to answer (stdout, a fixture file, stderr, exit code). Every call is appended to `calls.jsonl`.
const BIN = path.join(GURT_ROOT, 'bin')
const FAKE = path.join(GURT_ROOT, 'fake')
fs.mkdirSync(BIN)
fs.mkdirSync(FAKE)
fs.writeFileSync(
  path.join(BIN, 'gh'),
  `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const dir = process.env.FAKE_GH_DIR
const argv = process.argv.slice(2)
const steps = JSON.parse(fs.readFileSync(path.join(dir, 'script.json'), 'utf8'))
const iFile = path.join(dir, 'i')
const i = fs.existsSync(iFile) ? Number(fs.readFileSync(iFile, 'utf8')) : 0
fs.writeFileSync(iFile, String(i + 1))
const bodyArg = argv.find((a) => a.startsWith('--body-file='))
const env = {}
for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_CONFIG_DIR', 'GH_HOST', 'GH_REPO', 'GH_PROMPT_DISABLED', 'GIT_CEILING_DIRECTORIES', 'GIT_DIR', 'GH_DEBUG', 'NO_COLOR'])
  if (process.env[k] !== undefined) env[k] = process.env[k]
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({
  argv, cwd: process.cwd(), cwdEntries: fs.readdirSync('.'), env,
  configEntries: env.GH_CONFIG_DIR && fs.existsSync(env.GH_CONFIG_DIR) ? fs.readdirSync(env.GH_CONFIG_DIR) : undefined,
  body: bodyArg ? fs.readFileSync(bodyArg.slice('--body-file='.length), 'utf8') : undefined
}) + '\\n')
const step = steps[i]
if (!step) { process.stderr.write('fake gh: unexpected call ' + argv.join(' ')); process.exit(99) }
const words = step.expect.split(' ')
if (argv.slice(0, words.length).join(' ') !== step.expect) {
  process.stderr.write('fake gh: expected "' + step.expect + '", got ' + argv.join(' ')); process.exit(98)
}
let out = step.stdout ?? ''
if (step.fixture) out = fs.readFileSync(path.join(${JSON.stringify(FIXTURES)}, step.fixture), 'utf8')
if (step.bigLog) { const lines = []; for (let n = 0; n < step.bigLog; n++) lines.push('build\\tRun tests\\t2026-11-20T10:00:00.0000000Z \\u001b[31mline ' + n + '\\u001b[0m'); out = lines.join('\\n') + '\\n' }
process.stdout.write(out)
if (step.stderr) process.stderr.write(step.stderr)
process.exitCode = step.code ?? 0
`,
  { mode: 0o755 }
)

const PATH = `${BIN}:${process.env.PATH}`
let slept = []
function script(steps) {
  for (const f of ['i', 'calls.jsonl']) fs.rmSync(path.join(FAKE, f), { force: true })
  fs.writeFileSync(path.join(FAKE, 'script.json'), JSON.stringify(steps))
}
const calls = () => {
  const f = path.join(FAKE, 'calls.jsonl')
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
}
beforeEach(() => {
  slept = []
  script([])
})

const ws = 'w'
const CLONE = path.join(GURT_ROOT, 'clone') // a stand-in clone dir: gh must never run there
fs.mkdirSync(CLONE)

/** An ambient (`git-host`) access over the test's env; `GIT_DIR` set to prove gh does not inherit it. */
const ambient = (over = {}) => ({
  mode: 'ambient',
  env: { ...process.env, PATH, FAKE_GH_DIR: FAKE, GIT_DIR: path.join(CLONE, '.git'), GH_REPO: 'evil/elsewhere', GH_DEBUG: 'api' },
  gitArgs: [],
  host: 'github.com',
  resolution: null,
  ...over
})
/** @param {{ url?: string, access?: any, backoffMs?: number[], updateWaitMs?: number[] }} [o] */
function port({ url = 'https://github.com/acme/app.git', access = ambient(), backoffMs = [5, 10, 20], updateWaitMs = [100, 200, 300] } = {}) {
  return m.createDpmForgePort({
    remote: async (_ws, name) => ({ repo: { name, url }, access }),
    backoffMs,
    updateWaitMs,
    sleep: async (ms) => void slept.push(ms)
  })
}
const HEAD = '1f0c3a9e5b7d2c4a6e8f0b1d3c5e7a9b2d4f6a8c'
const MERGED = '9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d'
const fixture = (f) => JSON.parse(fs.readFileSync(path.join(FIXTURES, f), 'utf8'))

/** Every call names the repo explicitly (`--repo`, or positionally / in the API path), never via cwd. */
function assertNeutral(list, slug = 'acme/app') {
  assert.ok(list.length > 0)
  for (const c of list) {
    const named =
      (c.argv.includes('--repo') && c.argv[c.argv.indexOf('--repo') + 1] === slug) ||
      (c.argv[0] === 'repo' && c.argv[2] === slug) ||
      (c.argv[0] === 'api' && c.argv.some((a) => a.startsWith(`repos/${slug}/`))) ||
      (c.argv[0] === 'api' && c.argv[1] === 'graphql' && c.argv.includes(`owner=${slug.split('/')[0]}`) && c.argv.includes(`name=${slug.split('/')[1]}`))
    assert.ok(named, `names the repo: ${c.argv.join(' ')}`)
    assert.notEqual(c.cwd, CLONE)
    assert.ok(!c.cwd.startsWith(CLONE))
    assert.deepEqual(c.cwdEntries, [], 'gh runs in an empty dir')
    assert.ok(!fs.existsSync(c.cwd), 'the dir is removed afterwards')
    assert.equal(c.env.GIT_CEILING_DIRECTORIES, path.dirname(c.cwd))
    assert.ok(!fs.existsSync(path.dirname(c.cwd)), "the call's temp root is removed afterwards")
    assert.equal(c.env.GIT_DIR, undefined, 'no inherited GIT_DIR')
    assert.equal(c.env.GH_DEBUG, undefined)
    assert.equal(c.env.GH_REPO, slug, 'an inherited GH_REPO is overridden')
    assert.equal(c.env.GH_PROMPT_DISABLED, '1')
  }
}

// --- the repo name -------------------------------------------------------------------------------

test('owner/name comes from RepoConfig.url in any of its forms; anything else is refused', () => {
  for (const url of ['https://github.com/acme/app.git', 'https://github.com/acme/app', 'git@github.com:acme/app.git', 'ssh://git@github.com/acme/app'])
    assert.deepEqual(m.forgeRepo(url), { host: 'github.com', slug: 'acme/app' }, url)
  assert.deepEqual(m.forgeRepo('https://ghe.example.com/team/svc.git'), { host: 'ghe.example.com', slug: 'team/svc' })
  for (const url of ['https://gitlab.com/group/sub/app.git', 'https://github.com/acme', '/srv/git/app.git', 'https://github.com/-x/app', 'nonsense'])
    assert.throws(() => m.forgeRepo(url), (/** @type {any} */ e) => e.name === 'ForgeError' && e.retry === undefined, url)
})

// --- view and the PrFacts mapping -----------------------------------------------------------------

const NO_IS_REQUIRED = { expect: 'api graphql', stderr: "GraphQL: Field 'isRequired' doesn't exist on type 'CheckRun'\n", code: 1 }
const rollup = (mutate = (/** @type {any[]} */ n) => n, oid = HEAD) => {
  const d = fixture('graphql-rollup-red.json')
  const commit = d.data.repository.pullRequest.commits.nodes[0].commit
  commit.oid = oid
  commit.statusCheckRollup.contexts.nodes = mutate(commit.statusCheckRollup.contexts.nodes)
  return JSON.stringify(d)
}

test('view: argv, and with required checks reported only those count', async () => {
  script([
    { expect: 'pr view', fixture: 'pr-view-red.json' },
    { expect: 'api graphql', fixture: 'graphql-rollup-red.json' }
  ])
  const facts = await port().view(ws, 'app', 12)
  const [v, g] = calls()
  assert.deepEqual(v.argv, ['pr', 'view', '12', '--repo', 'acme/app', '--json', 'state,headRefOid,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,mergeCommit'])
  assert.deepEqual(g.argv.slice(0, 10), ['api', 'graphql', '--hostname', 'github.com', '-f', 'owner=acme', '-f', 'name=app', '-F', 'n=12'])
  assert.match(g.argv[11], /^query=[\s\S]*isRequired\(pullRequestNumber: \$n\)/)
  assertNeutral(calls())
  // The failing `test` and `e2e` are not required: lint (CI) and the circleci status are, and both passed.
  assert.deepEqual(facts, { state: 'open', head: HEAD, mergeable: 'blocked', checks: 'green', failed: [], review: 'required' })
})

test('view: required is per context — another app\'s newer `build` of the same name does not count', async () => {
  script([
    { expect: 'pr view', fixture: 'pr-view-red.json' },
    { expect: 'api graphql', fixture: 'graphql-rollup-apps.json' }
  ])
  assert.equal((await port().view(ws, 'app', 12)).checks, 'green')
  // Without required flags both count, apart: ci-a's success does not hide ci-b's failure.
  const apps = fixture('graphql-rollup-apps.json')
  for (const n of apps.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.nodes) n.isRequired = false
  script([{ expect: 'pr view', fixture: 'pr-view-red.json' }, { expect: 'api graphql', stdout: JSON.stringify(apps) }])
  const both = await port().view(ws, 'app', 12)
  assert.equal(both.checks, 'red')
  assert.deepEqual(both.failed, [{ name: 'build' }])
})

test('view: no required checks reported → every check counts; failed checks carry their run', async () => {
  script([
    { expect: 'pr view', fixture: 'pr-view-red.json' },
    { expect: 'api graphql', stdout: rollup((n) => n.map((x) => ({ ...x, isRequired: false }))) }
  ])
  const facts = await port().view(ws, 'app', 12)
  assert.equal(facts.checks, 'red')
  assert.deepEqual(facts.failed, [{ name: 'test (ubuntu-latest)', run: 7001 }, { name: 'e2e', run: 7002 }])
  // A forge whose schema has no isRequired: the view's own rollup, every check counts.
  script([{ expect: 'pr view', fixture: 'pr-view-red.json' }, NO_IS_REQUIRED])
  assert.deepEqual((await port().view(ws, 'app', 12)).failed, [{ name: 'test (ubuntu-latest)', run: 7001 }, { name: 'e2e', run: 7002 }])
})

test('view: a failed required-check lookup throws instead of counting every check', async () => {
  const bad = { expect: 'api graphql', stderr: 'HTTP 502: Bad Gateway (https://api.github.com/graphql)\n', code: 1 }
  script([{ expect: 'pr view', fixture: 'pr-view-red.json' }, bad, bad, bad, bad])
  await assert.rejects(port().view(ws, 'app', 12), (/** @type {any} */ e) => e.name === 'ForgeError' && e.retry === undefined && /Bad Gateway/.test(e.tail))
  assert.deepEqual(slept, [5, 10, 20])
  script([{ expect: 'pr view', fixture: 'pr-view-red.json' }, { expect: 'api graphql', stdout: '{"data":{"repository":null}}' }])
  await assert.rejects(port().view(ws, 'app', 12), /without the head commit/)
})

test('view: a push between the view and the rollup is read again', async () => {
  const other = 'a'.repeat(40)
  script([
    { expect: 'pr view', fixture: 'pr-view-red.json' },
    { expect: 'api graphql', stdout: rollup(undefined, other) },
    { expect: 'pr view', fixture: 'pr-view-red.json' },
    { expect: 'api graphql', fixture: 'graphql-rollup-red.json' }
  ])
  assert.equal((await port().view(ws, 'app', 12)).checks, 'green')
  script([
    { expect: 'pr view', fixture: 'pr-view-red.json' },
    { expect: 'api graphql', stdout: rollup(undefined, other) },
    { expect: 'pr view', fixture: 'pr-view-red.json' },
    { expect: 'api graphql', stdout: rollup(undefined, other) }
  ])
  await assert.rejects(port().view(ws, 'app', 12), /head moved/)
})

test('view: the rollup is read page by page', async () => {
  const d = JSON.parse(rollup((n) => n.slice(0, 2)))
  d.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.pageInfo = { hasNextPage: true, endCursor: 'CUR1' }
  script([
    { expect: 'pr view', fixture: 'pr-view-red.json' },
    { expect: 'api graphql', stdout: JSON.stringify(d) },
    { expect: 'api graphql', stdout: rollup((n) => n.slice(2)) }
  ])
  assert.equal((await port().view(ws, 'app', 12)).checks, 'green')
  assert.ok(!calls()[1].argv.some((a) => a.startsWith('cursor=')))
  assert.ok(calls()[2].argv.includes('cursor=CUR1'))
})

test('view: a rerun queued beside the old failure is pending; a newer success replaces it', async () => {
  script([{ expect: 'pr view', fixture: 'pr-view-rerun.json' }, NO_IS_REQUIRED])
  const rerun = await port().view(ws, 'app', 12)
  assert.equal(rerun.checks, 'pending')
  assert.equal(rerun.mergeable, 'clean') // UNSTABLE: mergeable, a check is not green
  assert.equal(rerun.review, 'none')

  script([{ expect: 'pr view', fixture: 'pr-view-green-behind.json' }, NO_IS_REQUIRED])
  const behind = await port().view(ws, 'app', 12)
  assert.deepEqual(behind, { state: 'open', head: HEAD, mergeable: 'behind', checks: 'green', failed: [], review: 'approved' })
})

test('view: conflict, merged; closed and merged PRs and PRs without checks ask nothing more', async () => {
  script([{ expect: 'pr view', fixture: 'pr-view-conflict.json' }])
  assert.deepEqual(await port().view(ws, 'app', 12), {
    state: 'open', head: HEAD, mergeable: 'conflict', checks: 'none', failed: [], review: 'changes'
  })
  script([{ expect: 'pr view', fixture: 'pr-view-merged.json' }])
  const merged = await port().view(ws, 'app', 12)
  assert.equal(merged.state, 'merged')
  assert.equal(merged.mergeCommit, MERGED)
  assert.equal(merged.checks, 'green')
  assert.equal(calls().length, 1)
})

test('prFacts: mergeStateStatus/mergeable, review, state, StatusContext states, required contexts', () => {
  const base = fixture('pr-view-conflict.json')
  const mergeable = (mergeable, mergeStateStatus) => m.prFacts({ ...base, mergeable, mergeStateStatus }).mergeable
  assert.equal(mergeable('MERGEABLE', 'CLEAN'), 'clean')
  assert.equal(mergeable('MERGEABLE', 'HAS_HOOKS'), 'clean')
  assert.equal(mergeable('MERGEABLE', 'UNSTABLE'), 'clean')
  assert.equal(mergeable('UNKNOWN', 'CLEAN'), 'unknown')
  assert.equal(mergeable('MERGEABLE', 'BEHIND'), 'behind')
  assert.equal(mergeable('MERGEABLE', 'BLOCKED'), 'blocked')
  assert.equal(mergeable('MERGEABLE', 'DRAFT'), 'blocked')
  assert.equal(mergeable('CONFLICTING', 'BEHIND'), 'conflict')
  assert.equal(mergeable('MERGEABLE', 'DIRTY'), 'conflict')
  assert.equal(mergeable('UNKNOWN', 'UNKNOWN'), 'unknown')
  assert.equal(mergeable(null, null), 'unknown')
  assert.equal(m.prFacts({ ...base, reviewDecision: 'APPROVED' }).review, 'approved')
  assert.equal(m.prFacts({ ...base, reviewDecision: null }).review, 'none')
  assert.equal(m.prFacts({ ...base, state: 'CLOSED' }).state, 'closed')
  const status = (state) => ({ __typename: 'StatusContext', context: 'ext', state, targetUrl: 'https://ci.example/1' })
  assert.equal(m.prFacts({ ...base, statusCheckRollup: [status('PENDING')] }).checks, 'pending')
  assert.equal(m.prFacts({ ...base, statusCheckRollup: [status('EXPECTED')] }).checks, 'pending')
  assert.deepEqual(m.prFacts({ ...base, statusCheckRollup: [status('ERROR')] }).failed, [{ name: 'ext' }])
  // Pending wins over red: the failed run is rerun once its workflow has finished.
  const red = fixture('pr-view-red.json').statusCheckRollup
  const running = { ...red[1], name: 'build', status: 'IN_PROGRESS', conclusion: '' }
  const mixed = m.prFacts({ ...base, statusCheckRollup: [...red, running] })
  assert.equal(mixed.checks, 'pending')
  assert.equal(mixed.failed.length, 2)
  // Contexts replace the view's rollup; the ones marked required are the only ones that count.
  const req = (names) => red.map((c) => ({ ...c, isRequired: names.includes(c.name ?? c.context) }))
  assert.equal(m.prFacts({ ...base, statusCheckRollup: red }, req(['lint'])).checks, 'green')
  assert.equal(m.prFacts({ ...base, statusCheckRollup: [] }, req(['lint', 'e2e'])).checks, 'red')
  assert.equal(m.prFacts({ ...base, statusCheckRollup: red }, req([])).checks, 'red')
  // Garbage in the rollup is skipped, a view without state or head is refused.
  assert.equal(m.prFacts({ ...base, statusCheckRollup: [42, null] }).checks, 'none')
  assert.throws(() => m.prFacts({ state: 'OPEN' }))
})

// --- findPr, openPr, defaultBranch ---------------------------------------------------------------

test('findPr: the open PR of this head from this repo, never a fork of the same branch name', async () => {
  script([{ expect: 'pr list', fixture: 'pr-list.json' }])
  assert.deepEqual(await port().findPr(ws, 'app', 'feat/x'), { number: 17, url: 'https://github.com/acme/app/pull/17', state: 'open' })
  const [c] = calls()
  assert.deepEqual(c.argv, ['pr', 'list', '--repo', 'acme/app', '--head=feat/x', '--state', 'all', '--limit', '50', '--json', 'number,url,state,headRefName,isCrossRepository'])
  assertNeutral(calls())

  const list = fixture('pr-list.json').filter((p) => p.number !== 17)
  script([{ expect: 'pr list', stdout: JSON.stringify(list) }])
  assert.deepEqual(await port().findPr(ws, 'app', 'feat/x'), { number: 12, url: 'https://github.com/acme/app/pull/12', state: 'merged' })
  script([{ expect: 'pr list', stdout: JSON.stringify(list.filter((p) => p.isCrossRepository)) }])
  assert.equal(await port().findPr(ws, 'app', 'feat/x'), undefined)
  await assert.rejects(port().findPr(ws, 'app', '--exec=x'), /not a branch name/)
})

test('openPr: argv (head, base, title, body by file, draft) and the URL gh prints', async () => {
  script([{ expect: 'pr create', stdout: 'Warning: 1 uncommitted change\nhttps://github.com/acme/app/pull/21\n' }])
  const body = 'What changed.\n\nReviewed by gurt: 3 reviews · 2 closed / 1 rejected / 0 deferred\n'
  const pr = await port().openPr(ws, 'app', { head: 'feat/x', base: 'main', title: '-t looks like a flag', body, draft: true })
  assert.deepEqual(pr, { number: 21, url: 'https://github.com/acme/app/pull/21' })
  const [c] = calls()
  assert.deepEqual(c.argv.slice(0, 6), ['pr', 'create', '--repo', 'acme/app', '--head=feat/x', '--base=main'])
  assert.equal(c.argv[6], '--title=-t looks like a flag')
  assert.match(c.argv[7], /^--body-file=/)
  assert.equal(c.argv[8], '--draft')
  assert.equal(c.argv.length, 9)
  assert.equal(c.body, body)
  assert.ok(!fs.existsSync(c.argv[7].slice('--body-file='.length)), 'the body file is removed')
  assertNeutral(calls())

  script([{ expect: 'pr create', stdout: 'https://github.com/acme/app/pull/22\n' }])
  await port().openPr(ws, 'app', { head: 'feat/x', base: 'main', title: 't', body: '', draft: false })
  assert.ok(!calls()[0].argv.includes('--draft'))
})

test('openPr: "already exists" reuses the open PR of the head; other failures throw', async () => {
  script([
    { expect: 'pr create', stderr: 'a pull request for branch "feat/x" into branch "main" already exists:\nhttps://github.com/acme/app/pull/17\n', code: 1 },
    { expect: 'pr list', fixture: 'pr-list.json' }
  ])
  assert.deepEqual(await port().openPr(ws, 'app', { head: 'feat/x', base: 'main', title: 't', body: 'b', draft: false }), {
    number: 17,
    url: 'https://github.com/acme/app/pull/17'
  })
  script([{ expect: 'pr create', stderr: 'GraphQL: No commits between main and feat/x (createPullRequest)\n', code: 1 }])
  await assert.rejects(port().openPr(ws, 'app', { head: 'feat/x', base: 'main', title: 't', body: 'b', draft: false }), (/** @type {any} */ e) => {
    assert.equal(e.name, 'ForgeError')
    assert.equal(e.retry, undefined)
    assert.match(e.tail, /No commits between/)
    return true
  })
  assert.equal(calls().length, 1, 'a write is not retried')
  // What the argv says is not what gh said: a title about rate limits is no rate limit.
  script([{ expect: 'pr create', stderr: 'GraphQL: No commits between main and feat/x (createPullRequest)\n', code: 1 }])
  await assert.rejects(
    port().openPr(ws, 'app', { head: 'feat/x', base: 'main', title: 'Retry on API rate limit exceeded and HTTP 401', body: '', draft: false }),
    (/** @type {any} */ e) => e.retry === undefined && !/rate limit/.test(e.tail)
  )
  assert.deepEqual(slept, [])
})

test('defaultBranch: gh repo view names the repo positionally', async () => {
  script([{ expect: 'repo view', fixture: 'repo-view.json' }])
  assert.equal(await port().defaultBranch(ws, 'app'), 'main')
  assert.deepEqual(calls()[0].argv, ['repo', 'view', 'acme/app', '--json', 'defaultBranchRef'])
  assertNeutral(calls())
  script([{ expect: 'repo view', stdout: '{"defaultBranchRef":null}' }])
  await assert.rejects(port().defaultBranch(ws, 'app'), /no default branch/)
})

// --- logs, rerun ---------------------------------------------------------------------------------

test('failedLogs: ≤ 8 KB per run and ≤ maxChars in all, tails cut at a line, escapes stripped', async () => {
  script([
    { expect: 'run view', bigLog: 40_000 }, // ~2.5 MB: more than is kept of a run's output
    { expect: 'run view', bigLog: 50 },
    { expect: 'run view', stderr: 'failed to get run log: log not found\n', code: 1 },
    { expect: 'run view', bigLog: 5000 }
  ])
  const max = 24 * 1024
  const log = await port().failedLogs(ws, 'app', [7001, 7002, 7003, 7001, 7004], max)
  const cs = calls()
  assert.deepEqual(cs.map((c) => c.argv), [7001, 7002, 7003, 7004].map((r) => ['run', 'view', String(r), '--repo', 'acme/app', '--log-failed']))
  assertNeutral(cs)
  assert.ok(log.length <= max, `${log.length} ≤ ${max}`)
  assert.ok(!log.includes('\u001b'), 'no escapes')
  const parts = log.split(/(?=^--- run \d+ ---$)/m)
  assert.deepEqual(parts.map((p) => p.split('\n')[0]), ['--- run 7001 ---', '--- run 7002 ---', '--- run 7003 ---', '--- run 7004 ---'])
  for (const p of parts) assert.ok(p.length <= 8 * 1024, `${p.length} ≤ 8 KB`)
  // The tail: the run's last lines, starting at a line.
  assert.match(parts[0], /line 39999\n$/)
  assert.match(parts[0].split('\n')[1], /^build\tRun tests\t\S+ line \d+$/)
  assert.match(parts[1], /line 0\n[\s\S]*line 49\n$/)
  assert.match(parts[2], /\(no log: failed to get run log: log not found\)/)

  // An outage is not a missing log: after the read retries it throws, and no fix goes out without its log.
  slept = []
  const bad = { expect: 'run view', stderr: 'HTTP 502: Bad Gateway (https://api.github.com/repos/acme/app/actions/runs/7001/logs)\n', code: 1 }
  script([bad, bad, bad, bad])
  await assert.rejects(port().failedLogs(ws, 'app', [7001], max), (/** @type {any} */ e) => e.name === 'ForgeError' && !e.retry && /Bad Gateway/.test(e.tail))
  assert.deepEqual(slept, [5, 10, 20])
  script([{ expect: 'run view', stderr: 'HTTP 500: Internal Server Error\n', code: 1 }, { expect: 'run view', stderr: 'unknown failure\n', code: 1 }])
  await assert.rejects(port({ backoffMs: [] }).failedLogs(ws, 'app', [7001], max), /run view/)
  // Not written yet, or expired: a line each.
  script([
    { expect: 'run view', stderr: 'run 7001 is still in progress; logs will be available when it is complete\n', code: 1 },
    { expect: 'run view', stderr: 'failed to get run log: HTTP 410: Gone\n', code: 1 }
  ])
  const gone = await port().failedLogs(ws, 'app', [7001, 7002], max)
  assert.match(gone, /--- run 7001 ---\n\(no log: run 7001 is still in progress/)
  assert.match(gone, /--- run 7002 ---\n\(no log: failed to get run log: HTTP 410: Gone\)/)

  script([{ expect: 'run view', bigLog: 5000 }, { expect: 'run view', bigLog: 5000 }])
  const small = await port().failedLogs(ws, 'app', [7001, 7002], 1000)
  assert.ok(small.length <= 1000 && small.length > 900, `${small.length}`)
  script([])
  assert.equal(await port().failedLogs(ws, 'app', [7001], 10), '')
  assert.equal(calls().length, 0, 'no call for a run with no room left')
})

test('rerunFailed: gh run rerun <id> --failed', async () => {
  script([{ expect: 'run rerun', stdout: '✓ Requested rerun (failed jobs) of run 7001\n' }])
  await port().rerunFailed(ws, 'app', 7001)
  assert.deepEqual(calls()[0].argv, ['run', 'rerun', '7001', '--repo', 'acme/app', '--failed'])
  assertNeutral(calls())
  script([{ expect: 'run rerun', stderr: 'run 7001 cannot be rerun; its workflow file may be broken\n', code: 1 }])
  await assert.rejects(port().rerunFailed(ws, 'app', 7001), (/** @type {any} */ e) => e.name === 'ForgeError' && !e.retry)
  await assert.rejects(port().rerunFailed(ws, 'app', -1), /not a number/)
})

// --- update-branch, merge ------------------------------------------------------------------------

const NEW_HEAD = 'b'.repeat(40)
const headView = (head, mergeable = 'MERGEABLE') => ({ expect: 'pr view', stdout: JSON.stringify({ headRefOid: head, mergeable }) })

test('updateBranch: the API with expected_head_sha, done once the head has moved', async () => {
  script([{ expect: 'api', stdout: '{"message":"Updating pull request branch.","url":"https://github.com/acme/app/pull/12"}' }, headView(HEAD), headView(HEAD), headView(NEW_HEAD)])
  assert.equal(await port().updateBranch(ws, 'app', 12, HEAD), 'ok')
  const cs = calls()
  assert.deepEqual(cs[0].argv, ['api', '--hostname', 'github.com', '--method', 'PUT', 'repos/acme/app/pulls/12/update-branch', '-f', `expected_head_sha=${HEAD}`])
  assert.deepEqual(cs[1].argv, ['pr', 'view', '12', '--repo', 'acme/app', '--json', 'headRefOid,mergeable'])
  assert.equal(cs.length, 4)
  assert.deepEqual(slept, [100, 200])
  assertNeutral(cs)

  // Accepted, then GitHub found a conflict; or the head never moves.
  script([{ expect: 'api', stdout: '{}' }, headView(HEAD), headView(HEAD, 'CONFLICTING')])
  assert.equal(await port().updateBranch(ws, 'app', 12, HEAD), 'conflict')
  slept = []
  script([{ expect: 'api', stdout: '{}' }, headView(HEAD), headView(HEAD), headView(HEAD), headView(HEAD)])
  await assert.rejects(port().updateBranch(ws, 'app', 12, HEAD), (/** @type {any} */ e) => e.name === 'ForgeError' && !e.retry && /still 1f0c3a9e5b7d/.test(e.message))
  assert.deepEqual(slept, [100, 200, 300])
})

test('updateBranch: conflict is an answer, a moved head throws, nothing new is ok', async () => {
  script([{ expect: 'api', fixture: 'update-branch-conflict.txt', stderr: 'gh: merge conflict between base and head (HTTP 422)\n', code: 1 }])
  assert.equal(await port().updateBranch(ws, 'app', 12, HEAD), 'conflict')
  script([{ expect: 'api', stderr: "gh: expected head sha didn't match current head ref. (HTTP 422)\n", code: 1 }])
  await assert.rejects(port().updateBranch(ws, 'app', 12, HEAD), /no longer/)
  script([{ expect: 'api', stderr: 'gh: There are no new commits on the base branch. (HTTP 422)\n', code: 1 }])
  assert.equal(await port().updateBranch(ws, 'app', 12, HEAD), 'ok')
  await assert.rejects(port().updateBranch(ws, 'app', 12, 'HEAD~1'), /not a commit sha/)
})

test('updateBranch: an enterprise host is named outright, and pinned as GH_HOST', async () => {
  script([{ expect: 'api', stdout: '{}' }, headView(NEW_HEAD)])
  await port({ url: 'git@ghe.example.com:team/svc.git', access: ambient({ host: 'ghe.example.com' }) }).updateBranch(ws, 'svc', 3, HEAD)
  const [c] = calls()
  assert.deepEqual(c.argv.slice(0, 6), ['api', '--hostname', 'ghe.example.com', '--method', 'PUT', 'repos/team/svc/pulls/3/update-branch'])
  assert.equal(c.env.GH_HOST, 'ghe.example.com')
})

const mergedAnswer = { expect: 'api', stdout: JSON.stringify({ sha: MERGED, merged: true, message: 'Pull Request successfully merged' }) }
const headRef = (name = 'feat/x', cross = false) => ({ expect: 'pr view', stdout: JSON.stringify({ headRefName: name, isCrossRepository: cross }) })
const refAt = (at) => ({ expect: 'api', stdout: JSON.stringify({ ref: 'refs/heads/feat/x', object: { sha: at, type: 'commit' } }) })
const OPEN = JSON.stringify({ state: 'OPEN', mergeCommit: null })

test('merge: the REST squash merge on the pushed sha, then the head branch is deleted', async () => {
  script([mergedAnswer, headRef('feat/x#2'), refAt(HEAD), { expect: 'api', stdout: '' }])
  assert.deepEqual(await port().merge(ws, 'app', 12, HEAD), { sha: MERGED })
  const [mg, v, ref, del] = calls()
  assert.deepEqual(mg.argv, ['api', '--hostname', 'github.com', '--method', 'PUT', 'repos/acme/app/pulls/12/merge', '-f', 'merge_method=squash', '-f', `sha=${HEAD}`])
  assert.ok(!calls().some((c) => c.argv[0] === 'pr' && c.argv[1] === 'merge'), 'never gh pr merge: no forge merge queue, no auto-merge')
  assert.deepEqual(v.argv, ['pr', 'view', '12', '--repo', 'acme/app', '--json', 'headRefName,isCrossRepository'])
  assert.deepEqual(ref.argv, ['api', '--hostname', 'github.com', 'repos/acme/app/git/ref/heads/feat/x%232'])
  assert.deepEqual(del.argv, ['api', '--hostname', 'github.com', '--method', 'DELETE', 'repos/acme/app/git/refs/heads/feat/x%232'])
  assertNeutral(calls())
})

test('merge: the branch deletion never decides the answer', async () => {
  // A ruleset forbids deleting the branch (F6): merged all the same.
  script([mergedAnswer, headRef(), refAt(HEAD), { expect: 'api', stderr: 'gh: Cannot delete this protected branch (HTTP 403)\n', code: 1 }])
  assert.deepEqual(await port().merge(ws, 'app', 12, HEAD), { sha: MERGED })
  // The branch moved on since the merge, or the PR came from a fork: it stays.
  script([mergedAnswer, headRef(), refAt(NEW_HEAD)])
  assert.deepEqual(await port().merge(ws, 'app', 12, HEAD), { sha: MERGED })
  assert.equal(calls().length, 3)
  script([mergedAnswer, headRef('feat/x', true)])
  assert.deepEqual(await port().merge(ws, 'app', 12, HEAD), { sha: MERGED })
  assert.equal(calls().length, 2)
  // Even a rate limit while deleting: no retry, no throw.
  slept = []
  script([mergedAnswer, headRef(), { expect: 'api', stderr: 'gh: API rate limit exceeded (HTTP 403)\n', code: 1 }])
  assert.deepEqual(await port().merge(ws, 'app', 12, HEAD), { sha: MERGED })
  assert.deepEqual(slept, [])
})

test('merge: no-rights, refused, merged by an earlier try, and an unknown failure', async () => {
  const merge = () => port().merge(ws, 'app', 12, HEAD)
  const failed = (stderr) => ({ expect: 'api', stdout: JSON.stringify({ message: stderr }), stderr: `gh: ${stderr}\n`, code: 1 })
  for (const why of ['Resource not accessible by integration (HTTP 403)', 'Must have admin rights to Repository. (HTTP 403)', "You're not authorized to push to this branch. (HTTP 405)"]) {
    script([failed(why), { expect: 'pr view', stdout: OPEN }])
    assert.equal(await merge(), 'no-rights', why)
  }
  for (const why of [
    'Head branch was modified. Review and try the merge again. (HTTP 409)',
    'Pull Request is not mergeable (HTTP 405)',
    'Changes must be made through the merge queue (HTTP 405)',
    'Repository rule violations found\n\nAt least 1 approving review is required by reviewers with write access. (HTTP 405)'
  ]) {
    script([failed(why), { expect: 'pr view', stdout: OPEN }])
    assert.equal(await merge(), 'refused', why)
  }
  // An earlier try merged it: the merge commit from the PR, and the branch is still cleaned up.
  script([failed('Pull Request is not mergeable (HTTP 405)'), { expect: 'pr view', fixture: 'pr-view-merged.json' }, headRef(), refAt(HEAD), { expect: 'api', stdout: '' }])
  assert.deepEqual(await merge(), { sha: MERGED })
  // A 200 that did not merge.
  script([{ expect: 'api', stdout: JSON.stringify({ merged: false, message: 'Merge cancelled' }) }, { expect: 'pr view', stdout: OPEN }])
  assert.equal(await merge(), 'refused')
  script([failed("I'm a teapot (HTTP 418)"), { expect: 'pr view', stdout: OPEN }])
  await assert.rejects(merge(), (/** @type {any} */ e) => e.name === 'ForgeError' && !e.retry && /teapot/.test(e.tail))
  await assert.rejects(port().merge(ws, 'app', 12, 'main'), /not a commit sha/)
})

test('rate limits and auth hiccups are retried with backoff, then thrown with retry set', async () => {
  const rate = { expect: 'pr view', stderr: 'GraphQL: API rate limit exceeded for user ID 1.\n', code: 1 }
  script([rate, rate, { expect: 'pr view', fixture: 'pr-view-conflict.json' }])
  assert.equal((await port().view(ws, 'app', 12)).mergeable, 'conflict')
  assert.deepEqual(slept, [5, 10])

  slept = []
  script([rate, rate, rate, rate])
  await assert.rejects(port().view(ws, 'app', 12), (/** @type {any} */ e) => {
    assert.equal(e.name, 'ForgeError')
    assert.equal(e.retry, 'rate-limit')
    assert.match(e.tail, /rate limit exceeded/)
    return true
  })
  assert.deepEqual(slept, [5, 10, 20])
  assert.equal(calls().length, 4)

  // Writes too: a refused request had no effect. Secondary limits count as rate limits.
  slept = []
  const auth = { expect: 'api', stderr: 'gh: Bad credentials (HTTP 401)\n', code: 1 }
  script([auth, auth, auth, auth])
  await assert.rejects(port().merge(ws, 'app', 12, HEAD), (/** @type {any} */ e) => e.retry === 'auth')
  assert.deepEqual(slept, [5, 10, 20])
  script([{ expect: 'pr create', stderr: 'pull request create failed: GraphQL: was submitted too quickly (createPullRequest)\n', code: 1 }])
  await assert.rejects(port({ backoffMs: [] }).openPr(ws, 'app', { head: 'feat/x', base: 'main', title: 't', body: '', draft: false }), (/** @type {any} */ e) => e.retry === 'rate-limit')

  assert.equal(m.failureClass('HTTP 429: Too Many Requests'), 'rate-limit')
  assert.equal(m.failureClass('You have exceeded a secondary rate limit'), 'rate-limit')
  assert.equal(m.failureClass('To get started with GitHub CLI, please run:  gh auth login'), 'auth')
  assert.equal(m.failureClass('HTTP 502: Bad Gateway'), 'transient')
  assert.equal(m.failureClass('GraphQL: Could not resolve to a PullRequest with the number of 99.'), undefined)
})

test('transient failures: reads retry, writes do not', async () => {
  const bad = (expect) => ({ expect, stderr: 'HTTP 502: Bad Gateway (https://api.github.com/graphql)\n', code: 1 })
  script([bad('pr view'), { expect: 'pr view', fixture: 'pr-view-conflict.json' }])
  assert.equal((await port().view(ws, 'app', 12)).state, 'open')
  assert.deepEqual(slept, [5])

  slept = []
  script([bad('run rerun')])
  await assert.rejects(port().rerunFailed(ws, 'app', 7001), (/** @type {any} */ e) => e.name === 'ForgeError' && e.retry === undefined && /Bad Gateway/.test(e.tail))
  assert.deepEqual(slept, [])
  assert.equal(calls().length, 1)

  script([{ expect: 'pr view', stderr: 'GraphQL: Could not resolve to a PullRequest with the number of 99. (repository.pullRequest)\n', code: 1 }])
  await assert.rejects(port().view(ws, 'app', 99), (/** @type {any} */ e) => e.retry === undefined && /Could not resolve/.test(e.message))
  script([{ expect: 'pr view', stdout: 'not json' }])
  await assert.rejects(port().view(ws, 'app', 12), /printed no JSON/)
})

test('a managed credential reaches gh as GH_TOKEN; blocked, local and unusable accesses run nothing', async () => {
  const managed = {
    mode: 'managed',
    env: { ...process.env, PATH, FAKE_GH_DIR: FAKE },
    gitArgs: [],
    host: 'github.com',
    resolution: { entry: { id: 'c1', kind: 'git-token', label: 'bot', data: { secret: 's3cret' } } }
  }
  script([{ expect: 'repo view', fixture: 'repo-view.json' }])
  await port({ access: managed }).defaultBranch(ws, 'app')
  assert.equal(calls()[0].env.GH_TOKEN, 's3cret')
  assert.equal(calls()[0].env.GH_HOST, 'github.com')

  // GitHub Enterprise Server: gh reads GH_ENTERPRISE_TOKEN there, and the host's own logins and token
  // variables must not stand in for — or outrank — the managed token (F3).
  const hostish = {
    ...managed,
    host: 'github.corp.example',
    env: { ...managed.env, GH_ENTERPRISE_TOKEN: 'host-login', GITHUB_ENTERPRISE_TOKEN: 'host-login', GITHUB_TOKEN: 'host-token', GH_TOKEN: 'host-token', GH_CONFIG_DIR: path.join(GURT_ROOT, 'host-gh') }
  }
  script([{ expect: 'repo view', fixture: 'repo-view.json' }])
  await port({ url: 'https://github.corp.example/team/svc.git', access: hostish }).defaultBranch(ws, 'svc')
  const [e] = calls()
  assert.equal(e.env.GH_HOST, 'github.corp.example')
  assert.equal(e.env.GH_ENTERPRISE_TOKEN, 's3cret')
  assert.equal(e.env.GH_TOKEN, 's3cret')
  assert.equal(e.env.GITHUB_TOKEN, undefined)
  assert.equal(e.env.GITHUB_ENTERPRISE_TOKEN, undefined)
  assert.notEqual(e.env.GH_CONFIG_DIR, path.join(GURT_ROOT, 'host-gh'))
  assert.deepEqual(e.configEntries, [], 'an empty gh config: no stored host login')
  assert.ok(!fs.existsSync(e.env.GH_CONFIG_DIR))
  // Ambient (an explicit git-host entry) is the host's gh as it is.
  script([{ expect: 'repo view', fixture: 'repo-view.json' }])
  await port({ access: ambient({ env: { ...ambient().env, GH_CONFIG_DIR: path.join(GURT_ROOT, 'host-gh'), GH_TOKEN: 'mine' } }) }).defaultBranch(ws, 'app')
  assert.equal(calls()[0].env.GH_CONFIG_DIR, path.join(GURT_ROOT, 'host-gh'))
  assert.equal(calls()[0].env.GH_TOKEN, 'mine')

  script([])
  const refused = async (access, re) =>
    assert.rejects(port({ access }).view(ws, 'app', 1), (/** @type {any} */ e) => e.name === 'ForgeError' && !e.retry && re.test(e.message))
  await refused({ ...managed, mode: 'blocked', reason: 'no gurt credential is configured for github.com' }, /blocked: no gurt credential/)
  await refused({ ...managed, mode: 'local', host: null }, /local to gurt/)
  await refused({ ...managed, mode: 'managed', resolution: { entry: { id: 'c2', kind: 'git-host', label: 'host', data: {} } } }, /cannot serve the github API/)
  await assert.rejects(port({ url: '/srv/git/app.git' }).view(ws, 'app', 1), /does not name a forge repo/)
  assert.equal(calls().length, 0)
})

test('the default remote: RepoConfig from workspace.json, access by requireForgeAccess', async () => {
  fs.mkdirSync(path.join(GURT_ROOT, ws), { recursive: true })
  fs.writeFileSync(path.join(GURT_ROOT, ws, 'workspace.json'), JSON.stringify({ repos: [{ name: 'app', url: 'https://github.com/acme/app.git' }], envs: [] }))
  const p = m.createDpmForgePort()
  await assert.rejects(p.view(ws, 'app', 1), (/** @type {any} */ e) => e.name === 'ForgeError' && /no gurt credential is configured for github.com/.test(e.message))
  await assert.rejects(p.view(ws, 'nope', 1), /not registered/)
  assert.equal(calls().length, 0)
})

test('no gh on the host: a readable ForgeError', async () => {
  const bare = fs.mkdtempSync(path.join(GURT_ROOT, 'nogh-'))
  const hasGh = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].some((f) => fs.existsSync(f))
  if (hasGh) return // withHostPath adds these dirs: a real gh there would answer
  await assert.rejects(
    port({ access: ambient({ env: { PATH: bare, FAKE_GH_DIR: FAKE } }) }).rerunFailed(ws, 'app', 1),
    (/** @type {any} */ e) => e.name === 'ForgeError' && /not installed on the host/.test(e.message)
  )
  await assert.rejects(
    port({ access: ambient({ env: { PATH: bare, FAKE_GH_DIR: FAKE } }) }).failedLogs(ws, 'app', [1], 24 * 1024),
    (/** @type {any} */ e) => e.name === 'ForgeError' && /not installed on the host/.test(e.message)
  )
})

test('plainLog: escapes and control characters out, line ends kept', () => {
  assert.equal(m.plainLog('a\u001b[1;31mred\u001b[0m\r\nb\u001b]8;;https://x\u0007link\u001b]8;;\u0007\u0000‮!\tc\n'), 'ared\nblink!\tc\n')
})
