// RPM check under the resource broker, docker-free (docs/requirements-docker-resources.md):
// a fake docker host (scripts/lib/fake-docker-host.mjs) with 4 CPUs, two executors
// whose review opens at boot and runs its check, and one agent container that is
// "hot". The second check waits for the first one's lease; the hot agent is
// throttled while it waits and given its own limit back afterwards; a restart
// leaves no throttle behind. Screenshots of the Review tab and the chat go to
// $SCRATCH/shots.
//
//   npm run build && SCRATCH=/tmp/gurt-smoke node scripts/smoke-rpm-check.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { installFakeDockerHost } from './lib/fake-docker-host.mjs'

const appDir = fileURLToPath(new URL('..', import.meta.url))
fs.mkdirSync(process.env.SCRATCH ?? os.tmpdir(), { recursive: true })
const scratch = fs.mkdtempSync(path.join(process.env.SCRATCH ?? os.tmpdir(), 'gurt-rpm-check-'))
const shots = path.join(process.env.SCRATCH ?? scratch, 'shots')
fs.mkdirSync(shots, { recursive: true })
const root = path.join(scratch, 'store')
const GiB = 1024 ** 3
const git = (dir, ...args) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()

// --- the store: one workspace, one repo with a check, two scopes with an executor each ---------
const seed = path.join(scratch, 'seed')
const origin = path.join(scratch, 'api.git')
fs.mkdirSync(seed, { recursive: true })
git(seed, 'init', '-b', 'main')
fs.writeFileSync(path.join(seed, 'index.js'), 'export const n = 1\n')
git(seed, 'add', '-A')
git(seed, 'commit', '-m', 'initial')
git(scratch, 'clone', '--bare', seed, origin)
// A test run with output over ~25 s: what the live tail shows.
const CHECK = 'for i in $(seq 1 25); do echo "ok $i - suite $i passes"; sleep 1; done; echo "# tests 25"; echo "# pass 25"'
fs.mkdirSync(path.join(root, 'demo'), { recursive: true })
fs.writeFileSync(
  path.join(root, 'demo', 'workspace.json'),
  JSON.stringify({ repos: [{ name: 'api', url: origin, check: CHECK }], envs: [{ name: 'dev', image: 'unused' }] })
)
const executors = [
  { id: 'ex-login', task: 'login', title: 'Fix the login form', cid: 'c0ffee000001' },
  { id: 'ex-search', task: 'search', title: 'Speed up search', cid: 'c0ffee000002' }
]
const agent = { id: 'ag-hot', task: 'search', title: 'Port the build to esbuild', cid: 'c0ffee000003' }
const container = (cid) => ({ status: 'running', id: cid, remoteWorkspaceFolder: '/workspaces/api', user: 'node', repos: ['api'] })
for (const e of executors) {
  const taskDir = path.join(root, 'demo', e.task)
  fs.mkdirSync(taskDir, { recursive: true })
  fs.writeFileSync(path.join(taskDir, 'task.json'), '{}')
  const clone = path.join(taskDir, 'api')
  git(scratch, 'clone', origin, clone)
  git(clone, 'checkout', '-b', e.task)
  fs.writeFileSync(path.join(clone, 'index.js'), `export const n = 2 // ${e.task}\n`)
  const rpm = path.join(taskDir, 'rpm', e.id)
  fs.mkdirSync(rpm, { recursive: true })
  fs.writeFileSync(
    path.join(rpm, 'config.json'),
    JSON.stringify({ enabled: true, reviewer: { agent: 'nobody', options: {} }, threshold: 'major', attempts: 2, reviews: 3, afterReview: 'continue' })
  )
  fs.writeFileSync(path.join(rpm, 'entry.json'), JSON.stringify({ id: `entry-${e.id}`, start: 'review' }))
}
const persisted = (s, extra = {}) => ({
  info: {
    id: s.id, workspace: 'demo', task: s.task, env: 'dev', repos: ['api'], title: s.title, state: 'started',
    container: container(s.cid), ...extra
  },
  log: []
})
fs.writeFileSync(
  path.join(root, 'demo', 'login', 'sessions.json'),
  JSON.stringify([persisted(executors[0], { role: 'executor', repoModes: { api: 'write' }, startPrompt: 'Review the login fix' })])
)
fs.writeFileSync(
  path.join(root, 'demo', 'search', 'sessions.json'),
  JSON.stringify([
    persisted(executors[1], { role: 'executor', repoModes: { api: 'write' }, startPrompt: 'Review the search change' }),
    persisted(agent, { role: 'researcher', repoModes: { api: 'read' } })
  ])
)

// --- the fake docker host: 4 CPUs, the hot agent at 3.5 cores and originally `--cpus 3` ----------
const host = installFakeDockerHost(scratch, {
  ncpu: 4,
  memTotal: 8 * GiB,
  checkCpu: 180,
  checkMem: 1.5 * GiB,
  containers: [
    ...executors.map((e) => ({ id: e.cid, session: e.id, running: true, cpu: 3, mem: 300 * 1024 ** 2, mounts: { '/workspaces/api': path.join(root, 'demo', e.task, 'api') } })),
    { id: agent.cid, session: agent.id, running: true, nanoCpus: 3e9, cpu: 350, mem: 900 * 1024 ** 2, mounts: {} }
  ]
})

const require = createRequire(path.join(appDir, 'package.json'))
const { _electron } = require('playwright-core')
const env = { ...process.env, ...host.env(), GURT_ROOT: root, GURT_WELCOME: 'never', GURT_RESOURCES_TICK_MS: '1500' }
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL
const launch = () =>
  _electron.launch({ executablePath: require('electron'), args: [appDir, '--no-sandbox', `--user-data-dir=${path.join(scratch, 'profile')}`], env })
const shot = (page, name) => page.screenshot({ path: path.join(shots, `${name}.png`) })
const until = async (what, fn, ms = 60_000) => {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 250))
  }
}
const hot = () => host.state().containers.find((c) => c.id === agent.cid)

const open = async (page, title, tab) => {
  const row = page.getByText(title, { exact: true }).first()
  if (!(await row.isVisible())) {
    const task = [...executors, agent].find((s) => s.title === title).task
    await page.locator('.sidebar').getByText(task, { exact: true }).first().click()
  }
  await row.click()
  if (tab) await page.locator('.tab-btn', { hasText: tab }).first().click()
}

const phase = (page, id) => page.evaluate((id) => window.gurt.rpmState(id).then((s) => s && s.status), id)
const nano = () => hot().nanoCpus

let app = await launch()
try {
  const page = await app.firstWindow()
  page.on('pageerror', (e) => console.error('pageerror', e.message))
  await page.setViewportSize({ width: 1400, height: 860 })

  // 1. Both runs open at boot and start their check; the machine (3 cores of budget, a hot agent) has
  //    room for one: the other waits for the first one's lease.
  const [first, second] = await until('one check running, one waiting', async () => {
    const st = await Promise.all(executors.map((e) => phase(page, e.id)))
    const run = st.findIndex((x) => x?.check?.state === 'running')
    const wait = st.findIndex((x) => x?.check?.state === 'waiting' && x.check.wait)
    return run >= 0 && wait >= 0 ? [executors[run], executors[wait]] : undefined
  })
  const waiting = (await phase(page, second.id)).check
  assert.equal(waiting.wait.position, 1)
  assert.ok(waiting.wait.holders.some((h) => h.label === first.title && h.kind === 'check'), 'the wait names the check that holds the machine')
  await open(page, second.title, 'Review')
  await page.getByText('Check waits for resources').waitFor()
  await page.getByText('waiting for resources').first().waitFor()
  await page.waitForTimeout(1200)
  await shot(page, '1-review-tab-waiting')
  await open(page, second.title, 'Chat')
  await page.locator('.rpm-check').getByText('waiting for resources').waitFor()
  await shot(page, '2-chat-waiting')

  // 2. While a check waits, the hot agent is throttled to 1 core; its own limit (3 cores) is on disk.
  await until('the hot agent throttled', () => nano() === 1e9, 30_000)
  const record = JSON.parse(fs.readFileSync(path.join(root, 'resource-throttle.json'), 'utf8'))
  assert.equal(record[0].original, 3e9)
  assert.equal(record[0].session, agent.id)

  // 3. The running check: its command, its clock, its output so far — in the Review tab and the chat.
  await open(page, first.title, 'Review')
  await page.locator('.rpm-check-tail').getByText(/ok \d+ - suite/).first().waitFor()
  await page.waitForTimeout(3000)
  await shot(page, '3-review-tab-running')
  await open(page, first.title, 'Chat')
  await page.locator('.rpm-check .rpm-check-tail').waitFor()
  await shot(page, '4-chat-running')

  // 4. The first check ends; the second starts on the lease it gave back. The wait is not a run: the
  //    result records how long it waited, and no red check was counted.
  await until('the second check running', async () => (await phase(page, second.id))?.check?.state === 'running', 90_000)
  await until('both checks done', async () => {
    const st = await Promise.all(executors.map((e) => phase(page, e.id)))
    return st.every((x) => x && x.phase !== 'check')
  }, 120_000)
  const journal = await page.evaluate((id) => window.gurt.rpmState(id).then((s) => s.journal), second.id)
  const check = journal.find((e) => e.kind === 'check')
  assert.equal(check.ok, true)
  assert.ok(check.runs[0].waitedMs >= 1000, 'the wait is recorded with the run')
  assert.ok(check.runs[0].ms < 60_000, 'the timeout clock started when the command did')
  await open(page, second.title, 'Chat')
  await page.locator('.rpm-check').getByText('passed').waitFor()
  await page.locator('.rpm-check').getByRole('button', { name: /output/ }).click()
  await shot(page, '5-chat-done')
  await open(page, second.title, 'Review')
  await page.getByRole('button', { name: /check passed/ }).click()
  await page.locator('.rpm-output').waitFor()
  await shot(page, '6-review-tab-done')

  // 5. The agent calms down: after the calm samples its own limit comes back.
  host.patch((s) => (s.containers.find((c) => c.id === agent.cid).cpu = 20))
  await until('the agent limit given back', () => nano() === 3e9, 30_000)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'resource-throttle.json'), 'utf8')), [])

  // 6. Peaks of both checks are in the history: the next check of api asks for what it took.
  const history = JSON.parse(fs.readFileSync(path.join(root, 'resource-history.json'), 'utf8'))
  assert.ok(history['demo/api']?.peaks.length >= 1)

  // 7. Settings → Docker: the broker's summary.
  await page.evaluate(() => window.gurt.resourceSnapshot()).then((s) => assert.ok(s.budget && s.budget.cpu === 3))

  // 8. The agent heats up again with a check waiting… and gurt dies while it is throttled.
  host.patch((s) => (s.containers.find((c) => c.id === agent.cid).cpu = 350))
  await page.evaluate((id) => window.gurt.rpmCommand(id, 'rerun-check'), executors[0].id).catch(() => {})
  await until('throttled again', () => nano() === 1e9, 30_000)
  await page.click('.ab-item[title^="Settings"]')
  await page.locator('.set-nav-item', { hasText: /^Docker$/ }).click()
  await page.getByText('Machine resources').scrollIntoViewIfNeeded()
  await page.getByText(/throttled: Port the build to esbuild/).waitFor({ timeout: 10_000 })
  await shot(page, '7-settings-resources')
} finally {
  app.process().kill('SIGKILL')
  await app.close().catch(() => {})
}
assert.equal(nano(), 1e9, 'the crash left the limit behind')
assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'resource-throttle.json'), 'utf8')).length, 1)
host.patch((s) => (s.containers.find((c) => c.id === agent.cid).cpu = 20))

// 9. The next start gives back what the crash left throttled, before anything else.
app = await launch()
try {
  const page = await app.firstWindow()
  await page.setViewportSize({ width: 1400, height: 860 })
  await until('the leftover limit given back at start', () => nano() === 3e9, 30_000)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'resource-throttle.json'), 'utf8')), [])
} finally {
  await app.close().catch(() => {})
}
const updates = host.calls().filter((c) => c.args[0] === 'update').map((c) => c.args.slice(1, 3).join(' '))
console.log('docker update calls:', updates.join(' | '))
console.log('ok — shots in', shots)
