// Task mode switching and real host-git actions, using only temporary local repos.
// npm run build && xvfb-run -a node scripts/smoke-diff-mode.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const scratch = fs.mkdtempSync(path.join(process.env.SCRATCH ?? os.tmpdir(), 'gurt-diff-'))
const root = path.join(scratch, 'store')
const taskDir = path.join(root, 'demo', 'navigation')
const seed = path.join(scratch, 'seed')
const origin = path.join(scratch, 'origin.git')
const clone = path.join(taskDir, 'frontend')
const git = (dir, ...args) => execFileSync('git', [
  '-C', dir, '-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.test', ...args
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
fs.mkdirSync(path.join(seed, 'src'), { recursive: true })
fs.mkdirSync(taskDir, { recursive: true })
git(seed, 'init', '-b', 'main')
const unchanged = Array.from({ length: 100 }, (_, line) => `export const unchanged${line} = ${line}\n`).join('')
fs.writeFileSync(path.join(seed, 'src', 'app.ts'), 'export const mode = "sessions"\n' + unchanged)
fs.writeFileSync(path.join(seed, 'README.md'), '# Demo\n')
fs.writeFileSync(path.join(seed, 'unchanged.txt'), 'keep\n')
git(seed, 'add', '-A')
git(seed, 'commit', '-m', 'initial')
git(scratch, 'clone', '--bare', seed, origin)
git(scratch, 'clone', origin, clone)
git(clone, 'checkout', '-b', 'navigation')
git(scratch, 'clone', origin, path.join(taskDir, 'backend'))
git(path.join(taskDir, 'backend'), 'checkout', '-b', 'navigation')
fs.writeFileSync(path.join(clone, 'src', 'app.ts'), 'export const mode = "diff"\nexport const comments = false\n' + unchanged)
fs.writeFileSync(path.join(clone, 'src', 'new.ts'), 'export const added = true\n')
fs.unlinkSync(path.join(clone, 'README.md'))
fs.writeFileSync(path.join(clone, 'asset.bin'), Buffer.from([0, 1, 2, 0, 3]))
fs.writeFileSync(path.join(root, 'demo', 'workspace.json'), JSON.stringify({
  repos: [{ name: 'frontend', url: origin }, { name: 'backend', url: origin }],
  envs: [{ name: 'dev', image: 'unused' }]
}))
fs.writeFileSync(path.join(taskDir, 'task.json'), '{}')
fs.writeFileSync(path.join(taskDir, 'sessions.json'), JSON.stringify([{ info: {
  id: 'draft-session', workspace: 'demo', task: 'navigation', env: 'dev',
  repos: ['frontend'], title: 'Build navigation', state: 'draft'
}, proposal: { version: 1, outcome: 'changes', at: '2026-01-01T00:00:00.000Z',
  commit: { subject: 'First turn', body: 'Initial implementation.' } } }]))

// Advance main after cloning: entering Diff must fetch and show the behind count.
git(seed, 'remote', 'add', 'origin', origin)
fs.writeFileSync(path.join(seed, 'upstream.txt'), 'new upstream\n')
git(seed, 'add', '-A')
git(seed, 'commit', '-m', 'advance main')
git(seed, 'push', 'origin', 'main')

const require = createRequire(path.join(appDir, 'package.json'))
const { _electron } = require('playwright-core')
const env = {
  ...process.env, GURT_ROOT: root, GURT_WELCOME: 'never',
  GIT_AUTHOR_NAME: 'Smoke', GIT_AUTHOR_EMAIL: 'smoke@example.test',
  GIT_COMMITTER_NAME: 'Smoke', GIT_COMMITTER_EMAIL: 'smoke@example.test'
}
delete env.ELECTRON_RUN_AS_NODE

// Compare rendered values so mode-specific CSS cannot quietly diverge again.
const rowAppearance = (locator) => locator.evaluate((el) => {
  const style = getComputedStyle(el)
  const label = el.querySelector('.file-tree-name')
  const labelStyle = getComputedStyle(label)
  const chevron = el.querySelector('.file-tree-chevron')
  const icon = el.querySelector(':scope > svg')
  const glyph = chevron.querySelector('svg')
  const rect = el.getBoundingClientRect()
  return {
    indent: parseFloat(style.paddingLeft),
    appearance: {
      height: rect.height, padding: [style.paddingTop, style.paddingRight, style.paddingBottom],
      gap: style.columnGap, margin: [style.marginTop, style.marginBottom],
      font: [style.fontFamily, style.fontSize, style.fontWeight, style.lineHeight],
      labelFont: [labelStyle.fontFamily, labelStyle.fontSize, labelStyle.fontWeight, labelStyle.lineHeight],
      color: style.color, labelColor: labelStyle.color, background: style.backgroundColor,
      shadow: style.boxShadow, border: [style.borderLeftWidth, style.borderLeftColor],
      labelOffset: label.getBoundingClientRect().left - rect.left - parseFloat(style.paddingLeft),
      icon: [icon.getBoundingClientRect().width, icon.getBoundingClientRect().height, getComputedStyle(icon).color, getComputedStyle(icon).strokeWidth],
      chevron: [chevron.getBoundingClientRect().width, glyph?.getBoundingClientRect().width ?? null, glyph?.getBoundingClientRect().height ?? null]
    }
  }
})
const headerAppearance = (page) => page.locator('.sidebar:visible').evaluate((sidebar) => {
  const el = sidebar.querySelector('.sb-head')
  const style = getComputedStyle(el)
  const label = el.querySelector('.sb-ws')
  // Mode-specific actions sit on the filter line, so the header itself is identical.
  const button = sidebar.querySelector('.sb-filter-row button[title^="Refresh"]')
  const icon = button.querySelector('svg')
  return {
    gap: style.columnGap, padding: [style.paddingLeft, style.paddingRight], height: el.getBoundingClientRect().height,
    actions: [...el.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') ?? b.title.replace(/ ·.*/, '')),
    labelPadding: [getComputedStyle(label).paddingLeft, getComputedStyle(label).paddingRight],
    button: [button.getBoundingClientRect().width, button.getBoundingClientRect().height],
    icon: [icon.getBoundingClientRect().width, icon.getBoundingClientRect().height]
  }
})
// Keep layout preferences from earlier launches out of this fixture.
const app = await _electron.launch({
  executablePath: require('electron'),
  args: [appDir, '--no-sandbox', `--user-data-dir=${path.join(scratch, 'electron-profile')}`],
  env
})
const errors = []
try {
  const page = await app.firstWindow()
  // Deliver the same snapshot event the host sends after an agent's complete.
  const propose = async (subject, at, repos = ['frontend']) => {
    const snap = await page.evaluate(() => window.gurt.sessionSnapshot('draft-session'))
    await app.evaluate(({ BrowserWindow }, { snap, subject, at, repos }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('session-changed', {
        ...snap, info: { ...snap.info, repos },
        proposal: { version: 1, outcome: 'changes', at, commit: { subject, body: 'Turn details.' } }
      })
    }, { snap, subject, at, repos })
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  }
  const expectMessage = (text) => page.waitForFunction((text) =>
    document.querySelector('.commit-message')?.value === text, text)

  page.on('pageerror', (e) => errors.push(e.message))
  // Accordion mode (the default) folds every scope until one is active: open it.
  await page.locator('.sb-task-name').click()
  await page.waitForSelector('.sb-session')
  await page.locator('.sb-session').click()
  await page.keyboard.press('Meta+3')
  await page.waitForSelector('.diff-repo-row')
  assert.equal(await page.locator('.sb-session').count(), 0, 'Command+3 opens diff mode and hides sessions')
  assert.equal(await page.locator('.sidebar .sb-head').count(), 1, 'one task header')
  assert.equal(await page.locator('.sidebar:visible .sb-filter-row .diff-layout').count(), 1, 'layout control is on the filter line')
  assert.equal(await page.locator('.sidebar:visible .sb-filter-row button[title="Refresh changes"]').count(), 1, 'refresh is on the filter line')
  assert.equal(await page.locator('.sb-task-name').innerText(), 'navigation', 'same task remains')
  assert.equal(await page.locator('.diff-repo-row').count(), 2, 'clean repos remain visible')
  assert.equal(await page.locator('.diff-file-row').count(), 0, 'repos start collapsed')
  const backend = page.locator('.diff-repo').filter({ has: page.locator('.diff-repo-name', { hasText: 'backend' }) })
  await backend.locator('.diff-repo-row').click()
  assert.equal(await backend.locator('.diff-change-group').count(), 0, 'clean repos have no Uncommitted group')
  assert.equal(await page.locator('.git-commit-panel').count(), 0, 'clean repos have no commit footer')
  const frontend = page.locator('.diff-repo').filter({ has: page.locator('.diff-repo-name', { hasText: 'frontend' }) })
  await page.waitForFunction(() => document.querySelector('.diff-behind.behind')?.textContent === '↓1')
  assert.equal(await frontend.locator('.diff-counts').textContent(), '+2−2')
  await frontend.locator('.diff-repo-row').click()
  assert.equal(await frontend.locator('.diff-change-group').count(), 1)
  await page.locator('.git-commit-panel').waitFor()
  await expectMessage('First turn\n\nInitial implementation.')
  await propose('Second turn', '2026-01-02T00:00:00.000Z')
  await expectMessage('Second turn\n\nTurn details.')
  await backend.locator('.diff-repo-row').click()
  await frontend.locator('.diff-repo-row').click()
  await page.keyboard.press('ArrowRight')
  await propose('Third turn', '2026-01-03T00:00:00.000Z')
  await expectMessage('Third turn\n\nTurn details.')
  await propose('Other repository', '2026-01-04T00:00:00.000Z', ['backend'])
  assert.equal(await page.locator('.commit-message').inputValue(), 'Third turn\n\nTurn details.')
  await page.locator('.git-commit-panel textarea').fill('Draft preserved across repositories')
  await propose('Keep manual edits', '2026-01-05T00:00:00.000Z')
  assert.equal(await page.locator('.commit-message').inputValue(), 'Draft preserved across repositories')
  await backend.locator('.diff-repo-row').click()
  assert.equal(await page.locator('.git-commit-panel').count(), 0)
  await frontend.locator('.diff-change-group').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Open in Terminal', exact: true }).waitFor()
  await page.getByRole('menuitem', { name: 'Commit changes…', exact: true }).click()
  assert.equal(await page.locator('.git-commit-panel textarea').inputValue(), 'Draft preserved across repositories')
  assert.equal(await page.locator('.git-commit-panel textarea').evaluate((el) => document.activeElement === el), true)
  await frontend.locator('.diff-change-group').click({ button: 'right' })
  await page.keyboard.press('Escape')
  await page.locator('.sidebar .sb-tree').focus()
  await page.keyboard.press('Shift+F10')
  await page.getByRole('menuitem', { name: 'Open in Terminal', exact: true }).waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await frontend.locator('button[title="src/app.ts"]').count(), 0, 'files start inside collapsed groups')
  await frontend.locator('.diff-change-group').click()
  assert.equal(await frontend.locator('.diff-file-row:not(.diff-change-group)').count(), 4)
  await frontend.locator('button[title="src/app.ts"]').click()
  await page.waitForSelector('.code-diff-split .cm-changedLine')
  assert.equal(await page.locator('.code-diff .cm-editor').count(), 2, 'split uses two CodeMirror editors')
  assert.match(await page.locator('.code-diff').innerText(), /sessions/)
  assert.match(await page.locator('.code-diff').innerText(), /comments = false/)
  assert.equal(await page.locator('.modal, .split-add, .review-foot').count(), 0, 'inline diff has no review UI')

  // The tree keeps the caret and its arrow keys walk repos and files too.
  assert.equal(await page.evaluate(() => document.activeElement?.className), 'sb-tree', 'a row click leaves focus on the tree')
  await page.locator('.code-diff .cm-collapsedLines').first().click()
  await page.waitForFunction(() => {
    const scroller = document.querySelector('.code-diff .cm-mergeView')
    return scroller && scroller.scrollHeight > scroller.clientHeight
  })
  await page.locator('.code-diff .cm-mergeView').evaluate((el) => { el.scrollTop = el.scrollHeight })
  await page.waitForFunction(() => document.querySelector('.code-diff')?.textContent?.includes('unchanged99'))
  await frontend.locator('button[title="src/app.ts"]').click()
  await page.keyboard.press('ArrowDown')
  assert.equal(await frontend.locator('button[title="src/new.ts"]').getAttribute('aria-pressed'), 'true', 'ArrowDown selects the next file')
  await page.keyboard.press('ArrowUp')
  assert.equal(await frontend.locator('button[title="src/app.ts"]').getAttribute('aria-pressed'), 'true', 'ArrowUp selects the previous file')
  await page.keyboard.press('ArrowLeft')
  assert.equal(await frontend.locator('.diff-change-group.cursor').count(), 1, 'ArrowLeft walks out to the group')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  assert.equal(await frontend.locator('.diff-repo-row.cursor').count(), 1, 'ArrowLeft walks out to the repo')
  await page.keyboard.press('ArrowLeft')
  assert.equal(await frontend.locator('.diff-file-row').count(), 0, 'ArrowLeft on an open repo collapses it')
  await page.keyboard.press('ArrowRight')
  assert.equal(await frontend.locator('.diff-file-row').count(), 1, 'ArrowRight expands the repo')
  await page.keyboard.press('ArrowRight')
  assert.equal(await frontend.locator('.diff-file-row.cursor').count(), 1, 'ArrowRight steps into the files')
  await page.keyboard.press('ArrowRight')
  await frontend.locator('button[title="src/app.ts"]').click()

  await page.getByRole('button', { name: 'File tree', exact: true }).click()
  assert.equal(await frontend.locator('.diff-folder').innerText(), 'src')
  assert.equal(await frontend.locator('button[title="unchanged.txt"]').count(), 0)
  assert.equal(await frontend.locator('button[title="src/app.ts"]').getAttribute('aria-pressed'), 'true')
  await frontend.locator('.diff-folder').click()
  assert.equal(await frontend.locator('button[title="src/app.ts"]').count(), 0, 'folders collapse')
  await frontend.locator('.diff-folder').click()
  await frontend.locator('button[title="src/app.ts"]').click()
  await page.mouse.move(0, 0)
  const gitRows = {
    repo: await rowAppearance(frontend.locator('.diff-repo-row')),
    group: await rowAppearance(frontend.locator('.diff-change-group')),
    folder: await rowAppearance(frontend.locator('.diff-folder')),
    file: await rowAppearance(frontend.locator('button[title="src/app.ts"]'))
  }
  const gitHeader = await headerAppearance(page)
  const gitPitch = (await frontend.locator('button[title="src/app.ts"]').boundingBox()).y - (await frontend.locator('.diff-folder').boundingBox()).y
  await page.locator('.sidebar:visible .sb-tree').evaluate((el) => el.blur())
  const gitUnfocused = await rowAppearance(frontend.locator('button[title="src/app.ts"]'))
  await page.getByRole('button', { name: 'Files', exact: true }).click()
  const filesTree = page.getByRole('tree', { name: 'Scope files' })
  const fileRow = (title) => filesTree.locator(`button[title="${title}"]`)
  await fileRow('frontend').click()
  await fileRow('frontend/src').click()
  await fileRow('frontend/src/app.ts').click()
  await page.locator('.files-pane .cm-content').waitFor()
  await filesTree.focus()
  await page.mouse.move(0, 0)
  const fileRows = {
    repo: await rowAppearance(fileRow('frontend')),
    folder: await rowAppearance(fileRow('frontend/src')),
    file: await rowAppearance(fileRow('frontend/src/app.ts'))
  }
  for (const kind of ['repo', 'folder', 'file'])
    assert.deepEqual(gitRows[kind].appearance, fileRows[kind].appearance, `${kind}: Git and Files share fonts, sizes, spacing, colors and focus styling`)
  assert.deepEqual(gitRows.group.appearance, fileRows.folder.appearance, 'Git change groups use the same container row appearance')
  assert.deepEqual(gitHeader, await headerAppearance(page), 'headers use the same padding and action sizes')
  assert.equal(gitRows.repo.indent, fileRows.repo.indent, 'repositories align in both modes')
  const indentStep = fileRows.folder.indent - fileRows.repo.indent
  assert.equal(gitRows.group.indent - gitRows.repo.indent, indentStep)
  assert.equal(gitRows.folder.indent - gitRows.group.indent, indentStep)
  assert.equal(gitRows.file.indent - gitRows.folder.indent, fileRows.file.indent - fileRows.folder.indent)
  const filePitch = (await fileRow('frontend/src/app.ts').boundingBox()).y - (await fileRow('frontend/src').boundingBox()).y
  assert.equal(gitPitch, filePitch, 'vertical spacing matches')
  await filesTree.evaluate((el) => el.blur())
  assert.deepEqual(gitUnfocused.appearance, (await rowAppearance(fileRow('frontend/src/app.ts'))).appearance, 'selection also matches when the tree loses focus')
  await page.getByRole('button', { name: 'Diff', exact: true }).click()
  await page.getByRole('button', { name: 'Unified', exact: true }).click()
  await page.waitForSelector('.code-diff-unified .cm-deletedChunk')
  assert.equal(await page.locator('.code-diff .cm-editor').count(), 1, 'unified uses one CodeMirror editor')
  assert.equal(await page.locator('.code-diff .cm-chunkButtons').count(), 0, 'read-only diff has no merge controls')
  assert.match(await page.locator('.code-diff').innerText(), /sessions/)
  assert.match(await page.locator('.code-diff').innerText(), /comments = false/)
  const content = page.locator('.code-diff .cm-content')
  assert.equal(await content.getAttribute('contenteditable'), 'false')
  const original = await content.innerText()
  // The center of the unified content can land on a deleted-line widget.
  // Focus the read-only editor itself for keyboard editing/search checks.
  await content.focus()
  await page.keyboard.type('should not edit')
  assert.equal(await content.innerText(), original, 'typing cannot modify the comparison')
  await page.keyboard.press('Control+f')
  const search = page.locator('.code-diff .cm-search input[name="search"]')
  await search.fill('comments')
  await search.press('Enter')
  await page.waitForSelector('.code-diff .cm-searchMatch')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Split', exact: true }).click()
  await page.screenshot({ path: path.join(scratch, 'diff-tree.png') })

  await frontend.locator('button[title="asset.bin"]').click()
  await page.getByText('Binary file — no text diff', { exact: true }).waitFor()
  await frontend.locator('button[title="README.md"]').click()
  await page.waitForSelector('.code-diff .cm-merge-a .cm-changedLine')
  await frontend.locator('button[title="src/new.ts"]').click()
  await page.waitForSelector('.code-diff .cm-merge-b .cm-changedLine')

  // Switching back retains the selected session; switching again retains the layout.
  await page.locator('button[title^="Agents"]').click()
  assert.equal(await page.locator('.sb-session.selected').innerText(), 'Build navigation')
  await page.keyboard.press('Control+3')
  assert.equal(await page.getByRole('button', { name: 'File tree', exact: true }).getAttribute('aria-pressed'), 'true')
  await frontend.locator('.diff-repo-row').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Commit changes…', exact: true }).click()
  await page.locator('.commit-message').fill('Add diff mode')
  await page.locator('.git-commit-panel summary').click()
  await page.locator('.git-commit-panel').getByLabel('--signoff', { exact: true }).check()
  await page.locator('.git-commit-panel').getByRole('button', { name: 'Commit', exact: true }).click()
  await page.waitForFunction(() => [...document.querySelectorAll('.diff-repo')].some((r) =>
    r.querySelector('.diff-repo-name')?.textContent === 'frontend' &&
    r.getAttribute('aria-busy') === 'false' && r.querySelector('.diff-counts')?.textContent === '+0−0'))
  assert.equal(git(clone, 'log', '-1', '--format=%s'), 'Add diff mode')
  assert.equal(git(clone, 'status', '--porcelain'), '')
  assert.match(git(clone, 'log', '-1', '--format=%B'), /Signed-off-by: Smoke/)
  assert.equal(await frontend.locator('.diff-change-group[title="Uncommitted"]').count(), 0)
  assert.equal(await page.locator('.git-commit-panel').count(), 0, 'commit footer disappears after commit')
  await frontend.locator('.diff-change-group[title="Add diff mode"]').click()
  await frontend.locator('button[title="src/app.ts"]').click()
  await page.waitForSelector('.code-diff-split .cm-changedLine')
  assert.match(await page.locator('.diff-pane .diff-scope').innerText(), /Commit /)
  assert.match(await page.locator('.code-diff').innerText(), /sessions/)
  assert.match(await page.locator('.code-diff').innerText(), /comments = false/)
  await frontend.locator('.diff-repo-row').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Push changes…', exact: true }).click()
  await page.locator('.modal').getByRole('button', { name: 'Push', exact: true }).click()
  await frontend.locator('.diff-repo-dot.delivered').waitFor()
  assert.equal(git(origin, 'rev-parse', 'navigation'), git(clone, 'rev-parse', 'HEAD'))

  await frontend.locator('.diff-repo-row').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Merge pull from main', exact: true }).click()
  await page.waitForFunction(() => [...document.querySelectorAll('.diff-repo')].some((r) =>
    r.querySelector('.diff-repo-name')?.textContent === 'frontend' &&
    r.getAttribute('aria-busy') === 'false' && r.querySelector('.diff-behind')?.textContent === '↓0'))
  assert.equal(fs.readFileSync(path.join(clone, 'upstream.txt'), 'utf8'), 'new upstream\n')
  // A published branch can be rebased and pushed with a lease from a clean tree.
  fs.writeFileSync(path.join(seed, 'upstream-again.txt'), 'advance again\n')
  git(seed, 'add', '-A')
  git(seed, 'commit', '-m', 'advance main again')
  git(seed, 'push', 'origin', 'main')
  await frontend.locator('.diff-repo-row').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rebase onto main', exact: true }).click()
  await page.waitForFunction(() => [...document.querySelectorAll('.diff-repo')].some((r) =>
    r.querySelector('.diff-repo-name')?.textContent === 'frontend' &&
    r.getAttribute('aria-busy') === 'false' && r.querySelector('.tag')?.textContent === 'local'))
  assert.equal(await page.locator('.git-commit-panel').count(), 0)
  await frontend.locator('.diff-repo-row').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Push changes…', exact: true }).click()
  await page.locator('.modal').getByLabel('--force-with-lease', { exact: true }).check()
  await page.locator('.modal').getByRole('button', { name: 'Push', exact: true }).click()
  await page.locator('.modal').waitFor({ state: 'detached' })
  assert.equal(git(origin, 'rev-parse', 'navigation'), git(clone, 'rev-parse', 'HEAD'))

  fs.writeFileSync(path.join(clone, 'last.txt'), 'commit and push\n')
  await page.getByRole('button', { name: 'Refresh changes', exact: true }).click()
  await frontend.locator('.diff-change-group[title="Uncommitted"]').waitFor()
  await expectMessage('')
  await propose('Commit and push together', '2026-01-06T00:00:00.000Z')
  await expectMessage('Commit and push together\n\nTurn details.')
  await backend.locator('.diff-repo-row').click()
  await frontend.locator('.diff-repo-row').click()
  await expectMessage('Commit and push together\n\nTurn details.')
  await page.locator('.git-commit-panel').getByRole('button', { name: 'Commit & Push', exact: true }).click()
  await page.locator('.git-commit-panel').waitFor({ state: 'detached' })
  assert.equal(git(origin, 'rev-parse', 'navigation'), git(clone, 'rev-parse', 'HEAD'))
  assert.equal(git(clone, 'log', '-1', '--format=%s'), 'Commit and push together')

  // Failed commits retain the draft. A later push failure must clearly say
  // the commit was created and allow a push retry from the clean repository.
  fs.writeFileSync(path.join(clone, 'retry.txt'), 'retry workflow\n')
  const hook = path.join(clone, '.git', 'hooks', 'pre-commit')
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  await page.getByRole('button', { name: 'Refresh changes', exact: true }).click()
  await page.locator('.git-commit-panel').waitFor()
  await page.locator('.git-commit-panel textarea').fill('Retain this draft on failure')
  const beforeFailure = git(clone, 'rev-parse', 'HEAD')
  await page.locator('.git-commit-panel').getByRole('button', { name: 'Commit', exact: true }).click()
  await page.locator('.toast-popup').waitFor()
  await page.waitForFunction(() => document.querySelector('.git-commit-panel')?.getAttribute('aria-busy') === 'false')
  assert.equal(await page.locator('.git-commit-panel textarea').inputValue(), 'Retain this draft on failure')
  assert.equal(git(clone, 'rev-parse', 'HEAD'), beforeFailure)
  await page.locator('.toast-popup button[aria-label="Dismiss"]').click()
  fs.unlinkSync(hook)
  git(clone, 'remote', 'set-url', 'origin', path.join(scratch, 'missing.git'))
  await page.locator('.git-commit-panel').getByRole('button', { name: 'Commit & Push', exact: true }).click()
  await page.locator('.toast-popup').getByText(/Commit created; push failed:/).waitFor()
  await page.locator('.git-commit-panel').waitFor({ state: 'detached' })
  assert.equal(git(clone, 'log', '-1', '--format=%s'), 'Retain this draft on failure')
  assert.equal(git(clone, 'status', '--porcelain'), '')
  git(clone, 'remote', 'set-url', 'origin', origin)
  await page.locator('.toast-popup button[aria-label="Dismiss"]').click()
  await frontend.locator('.diff-repo-row').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Push changes…', exact: true }).click()
  await page.locator('.modal').getByRole('button', { name: 'Push', exact: true }).click()
  await page.locator('.modal').waitFor({ state: 'detached' })
  assert.equal(git(origin, 'rev-parse', 'navigation'), git(clone, 'rev-parse', 'HEAD'))

  // Scope overview only contains scope/session controls; git actions live here.
  await page.locator('button[title^="Agents"]').click()
  await page.locator('.sb-task-name').click()
  await page.locator('.task-pane').waitFor()
  assert.equal(await page.locator('.task-pane').getByText('CHANGES', { exact: true }).count(), 0)
  // The scope-name click above also collapses its row.
  assert.equal(await page.locator('.sb-task').getAttribute('aria-expanded'), 'false')
  // Manual folding survives both mode switches and Sidebar unmounts, including hotkeys.
  for (const destination of ['Diff', 'Dashboard']) {
    for (const viaKeyboard of [false, true]) {
      await page.locator(`.activitybar button[title^="${destination}"]`).click()
      if (viaKeyboard) await page.keyboard.press('Control+2')
      else await page.locator('button[title^="Agents"]').click()
      await page.waitForFunction(() => document.querySelector('.sb-task')?.getAttribute('aria-expanded') === 'false')
      assert.equal(await page.locator('.sb-session').count(), 0, `${destination} return preserves collapsed scope`)
    }
  }
  await page.locator('.sb-task .sb-chev').click()
  await page.locator('.activitybar button[title^="Dashboard"]').click()
  await page.locator('button[title^="Agents"]').click()
  await page.waitForSelector('.sb-session')
  assert.deepEqual(errors, [], 'no renderer exceptions')
  console.log(`PASS diff mode: list/tree, inline diff, session restore, commit/push/update. Screenshot: ${scratch}/diff-tree.png`)
} catch (e) {
  const page = await app.firstWindow()
  await page.screenshot({ path: path.join(scratch, 'failure.png') }).catch(() => {})
  console.error(`UI smoke artifacts: ${scratch}`)
  throw e
} finally {
  await app.close()
}
