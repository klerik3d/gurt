// The operator role in the real UI (docs/requirements-session-operator.md
// §12 item 9, the docker-free half): the role is selectable on a draft's
// Config tab, picking it clears and disables the repository picker, the env
// defaults to the base image (or the workspace's `defaultEnv`),
// Run is not blocked on a repository, and the role round-trips through
// `sessions.json` and a reload.
//
// The other half of item 9 — the session actually reaching `started` with no
// clone — needs a Docker daemon and is recorded in that document's §12 item
// 10 as not verifiable in this environment. The `applyHeld` confirmation is
// phase 2 and lands with it.
//
//   npm run build && node scripts/smoke-operator.mjs
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const SCRATCH = process.env.SCRATCH ?? '/tmp/gurt-smoke-operator'
const GURT_ROOT = path.join(SCRATCH, 'gurt-root')
const SHOT_DIR = path.join(SCRATCH, 'shots')
fs.rmSync(GURT_ROOT, { recursive: true, force: true })
fs.mkdirSync(SHOT_DIR, { recursive: true })

const ws = 'w'
const task = 't'
fs.mkdirSync(path.join(GURT_ROOT, ws, task), { recursive: true })
fs.writeFileSync(
  path.join(GURT_ROOT, ws, 'workspace.json'),
  JSON.stringify({
    repos: [{ name: 'alpha', url: 'https://github.com/o/alpha.git' }],
    envs: [{ name: 'dev', image: 'x', repo: 'alpha' }],
    // Seeded into the bare draft by the Config tab, so the only thing that
    // could gate Run below is the repository — which is the assertion.
    defaultAgent: 'a1'
  })
)
fs.writeFileSync(
  path.join(GURT_ROOT, 'agents.json'),
  JSON.stringify({ a1: { kind: 'claude-code', label: 'claude' } })
)
fs.writeFileSync(path.join(GURT_ROOT, ws, task, 'task.json'), JSON.stringify({}))

const require = createRequire(path.join(APP_DIR, 'package.json'))
const { _electron } = require('playwright-core')
const electronPath = require('electron')

// The welcome popup opens over the main pane on a store with no sessions
// (docs/requirements-first-run.md §2.1) and its backdrop would swallow this
// smoke's first clicks. `never` is the same escape hatch a user has.
const env = { ...process.env, GURT_ROOT, GURT_WELCOME: 'never', DISPLAY: process.env.DISPLAY ?? ':99' }
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL

// Isolate persisted UI state from other smoke fixtures and the user's app.
const electronProfile = fs.mkdtempSync(path.join(path.dirname(GURT_ROOT), 'electron-profile-'))
const app = await _electron.launch({
  executablePath: electronPath,
  args: [APP_DIR, '--no-sandbox', `--user-data-dir=${electronProfile}`],
  env,
  timeout: 30000
})

const page = await app.firstWindow()
page.on('console', (m) => {
  if (m.type() === 'error') console.log('[console.error]', m.text())
})
page.on('pageerror', (e) => console.log('[pageerror]', e.message))

const shot = (name) => page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`) })
const row = (label) =>
  `.ns-body .seclabel-row:has(.seclabel:text-is("${label}")) + .pick-wrap .pick-row`
const ROLE_ROW = row('ROLE')
const untilRole = (role) =>
  page.waitForSelector(`${ROLE_ROW} .pick-value:text-is("${role}")`, { timeout: 5000 })
const pickRole = async (role) => {
  await page.click(ROLE_ROW)
  await page.click(`.ns-body .pick-menu .menu-item:has-text("${role}")`)
  await page.waitForSelector('.ns-body .pick-menu', { state: 'detached', timeout: 5000 })
  await untilRole(role)
}
/** The Config tab folds its settings under the presets while one of them
 *  matches (PresetPanel.tsx): open them to reach the fields inside. */
const unfoldSettings = async () => {
  const fold = page.locator('.ns-body .preset-fold .subfold[aria-expanded="false"]')
  if (await fold.count()) await fold.first().click()
}
const openConfig = async () => {
  await page.click('.tab-btn:has-text("Config")')
  await page.waitForSelector('.ns-body', { timeout: 5000 })
  await unfoldSettings()
}
const envValue = async () =>
  (await page.locator(`${row('ENVIRONMENT')} .pick-value`).innerText()).trim()

const sessionsFile = path.join(GURT_ROOT, ws, task, 'sessions.json')
async function persisted(pred, label) {
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(sessionsFile)) {
      const records = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'))
      if (records.length && pred(records[0])) return records[0]
    }
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`sessions.json never showed: ${label}`)
}

try {
  await page.waitForSelector('.sidebar', { timeout: 15000 })
  await page.waitForSelector('.sb-task', { timeout: 10000 })
  // The row's actions live behind its right-click menu.
  await page.click('.sb-task', { button: 'right' })
  await page.waitForSelector('.ctx-menu', { timeout: 5000 })
  await page.click('.ctx-menu .menu-item:has-text("New session")')
  await page.waitForSelector('.session-pane .tab-bar', { timeout: 10000 })
  await openConfig()

  // --- the operator role is selectable ---
  await pickRole('operator')
  await shot('01-operator')
  console.log('operator: selectable in the role picker OK')

  // --- the repository picker stays offered: an operator may hold repos, it
  // just needs none (docs/requirements-repo-mounts.md §4) ---
  const repoRow = `.ns-body .seclabel-row:has(.seclabel:text-is("REPOSITORIES")) + .pick-wrap .pick-row`
  await page.waitForSelector(repoRow, { timeout: 5000 })
  assert.equal(await page.locator(repoRow).isDisabled(), false, 'the picker is live for an operator')
  assert.equal(await page.locator('.ns-body .repo-mode-row').count(), 0, 'and holds nothing yet')
  console.log('operator: repo picker offered, empty OK')

  // --- a fresh draft sits on the base image env; the role pick left it alone ---
  assert.equal(await envValue(), 'base', 'env is the base image')
  console.log('operator: base env default OK')

  // --- zero repos persisted; Run not blocked on a repository ---
  const rec = await persisted(
    (r) => r.info.role === 'operator' && r.info.env === 'base',
    'the operator draft'
  )
  assert.deepEqual(rec.info.repos, [], 'zero repos on disk — none picked, none needed')
  await page.click('.tab-btn:has-text("Chat")')
  await page.fill('.draft-prompt', 'why does my env not build?')
  // The draft pane's one launch button ("Run", which goes through the queue).
  const runBtn = page.locator('.draft-body .btn-primary')
  // Run must not be disabled for want of a repository (a repo-less start is
  // this role's normal path); actually clicking it would need Docker.
  assert.equal(await runBtn.isDisabled(), false, 'Run is not blocked on a repository')
  await shot('02-run-enabled')
  console.log('operator: Run enabled with zero repos OK')

  // --- the role survives a reload ---
  await page.reload()
  await page.waitForSelector('.sb-session', { timeout: 15000 })
  await page.click('.sb-session >> nth=0')
  await openConfig()
  await untilRole('operator')
  assert.equal(await envValue(), 'base', 'env comes back too')
  await shot('03-reloaded')
  console.log('operator: reload OK')

  console.log('SMOKE PASS')
} catch (e) {
  console.error('SMOKE FAIL')
  console.error(e)
  process.exitCode = 1
  await shot('99-failure')
} finally {
  await app.close()
}
