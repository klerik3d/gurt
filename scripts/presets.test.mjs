// Settings presets (src/shared/presets.ts): named sets of values for a draft's
// chat config, an executor's review settings and its delivery settings, kept
// in workspace.json and offered as chips over the folded settings.
//
//   1. Values are cut to the fields each kind knows; a hand-edited file that
//      does not parse loses the entry, not the workspace.
//   2. A preset matches when every field it names holds — picks are sets, the
//      network is a value, a reviewer's options the preset left alone are free.
//   3. The store saves (a taken name is replaced in place), renames (never onto
//      another's name) and deletes; "Default" is the built-in's and no one else's.
//   4. The tree carries them to the renderer.
//   5. The panel: the matching chip is on and the settings start folded with
//      their summary; nothing matching starts them open with "Save as preset…".
//
//   node --test scripts/presets.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const S = (rel) => JSON.stringify(path.join(ROOT, rel))

// store.ts reads GURT_ROOT at module load — set it before the import.
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-presets-'))
process.env.GURT_ROOT = GURT_ROOT
const outfile = path.join(GURT_ROOT, '..', `gurt-presets-${process.pid}.mjs`)

await bundle({
  stdin: {
    contents: `
      export * from ${S('src/shared/presets.ts')}
      export { savePreset, renamePreset, deletePreset, getWorkspace, buildTree } from ${S('src/main/store.ts')}
      export { PresetPanel } from ${S('src/renderer/src/components/PresetPanel.tsx')}
      export { createElement } from 'react'
      export { renderToStaticMarkup } from 'react-dom/server'
    `,
    resolveDir: ROOT,
    loader: 'tsx',
    sourcefile: 'entry.tsx'
  },
  external: ['electron'],
  jsx: 'automatic',
  banner: { js: "import { createRequire as __gurtRequire } from 'node:module'; const require = __gurtRequire(import.meta.url);" },
  outfile
})
const m = await import(pathToFileURL(outfile).href)

after(() => {
  fs.rmSync(GURT_ROOT, { recursive: true, force: true })
  fs.rmSync(outfile, { force: true })
})

const ws = 'w'
const workspaceFile = path.join(GURT_ROOT, ws, 'workspace.json')
fs.mkdirSync(path.join(GURT_ROOT, ws), { recursive: true })
fs.writeFileSync(workspaceFile, JSON.stringify({ repos: [], envs: [] }))

// --- 1. sanitizing ---------------------------------------------------------------------

test('chat values keep the known fields only — never env or repos', () => {
  const v = m.sanitizePresetValues('chat', {
    role: 'researcher',
    agent: 'claude',
    env: 'dev',
    repos: ['alpha'],
    configValues: { model: 'opus', fast: true, junk: 3 },
    autoAllow: false,
    network: { internal: true, extra: 1 },
    mcp: [{ id: 'gurt', mode: 'read-only' }, { id: 'x', mode: 'root' }],
    skills: [{ name: 'review' }, 'bare'],
    acpVersion: 3
  })
  assert.deepEqual(v, {
    role: 'researcher',
    agent: 'claude',
    configValues: { model: 'opus', fast: true },
    autoAllow: false,
    network: { internal: true },
    mcp: [{ id: 'gurt', mode: 'read-only' }],
    skills: [{ name: 'review' }]
  })
  assert.deepEqual(m.sanitizePresetValues('chat', { role: 'god' }), {}, 'an unknown role is dropped')
  for (const role of ['proactive', 'watcher', 'reviewer'])
    assert.deepEqual(m.sanitizePresetValues('chat', { role }), {}, `${role} is gurt's, not a draft's to pick`)
})

test('review and delivery values keep what their settings accept', () => {
  assert.deepEqual(
    m.sanitizePresetValues('review', { enabled: true, threshold: 'huge', attempts: 9, reviews: 5, afterReview: 'hold', reviewer: { agent: 'codex' } }),
    { enabled: true, reviews: 5, afterReview: 'hold', reviewer: { agent: 'codex', options: {} } }
  )
  assert.deepEqual(
    m.sanitizePresetValues('delivery', { deliver: true, requires: { review: false, approve: false }, autoMerge: true, fixAttempts: 2 }),
    { deliver: true, requires: { review: false, approve: false }, fixAttempts: 2 },
    'auto-merge without a mark is refused on apply, so it is not kept'
  )
})

test('a hand-edited presets block loses what does not parse, and a second entry under a taken name', () => {
  const p = m.sanitizeWorkspacePresets({
    chat: [{ name: ' Fast ', values: { autoAllow: true } }, { name: 'fast', values: {} }, { name: '', values: {} }, { name: 'default', values: {} }, 'x'],
    review: 'nope',
    other: [{ name: 'a', values: {} }]
  })
  assert.deepEqual(p, { chat: [{ name: 'Fast', values: { autoAllow: true } }] })
  assert.equal(m.sanitizeWorkspacePresets({ chat: [] }), undefined)
})

test('names: trimmed, at most 40 characters, never the built-in', () => {
  assert.equal(m.presetNameProblem('Fast'), undefined)
  assert.match(m.presetNameProblem('  '), /name/)
  assert.match(m.presetNameProblem('DEFAULT'), /built-in/)
  assert.match(m.presetNameProblem('x'.repeat(41)), /40/)
})

// --- 2. matching -----------------------------------------------------------------------

test('a chat preset matches field by field the way each field means it', () => {
  const current = {
    role: 'executor',
    agent: 'claude',
    configValues: { model: 'opus', effort: 'high' },
    autoAllow: true,
    network: { internal: true },
    mcp: [{ id: 'a', mode: 'full' }, { id: 'gurt', mode: 'read-only' }],
    skills: [{ name: 'x' }, { name: 'y' }]
  }
  const preset = {
    ...current,
    configValues: { effort: 'high', model: 'opus' },
    mcp: [{ id: 'gurt', mode: 'read-only' }, { id: 'a', mode: 'full' }],
    skills: [{ name: 'y' }, { name: 'x' }],
    acpVersion: 1
  }
  assert.equal(m.presetMatches('chat', preset, current), true, 'order of picks and keys does not matter; acpVersion 1 is absent')
  assert.equal(m.presetMatches('chat', { ...preset, mcp: [{ id: 'gurt', mode: 'full' }, { id: 'a', mode: 'full' }] }, current), false, 'a mode counts')
  assert.equal(m.presetMatches('chat', { ...preset, configValues: { model: 'opus' } }, current), false, 'option picks are the whole set')
  assert.equal(m.presetMatches('chat', { ...preset, network: { internal: false } }, current), false)
  assert.equal(m.presetMatches('chat', { autoAllow: true }, current), true, 'a field the preset does not name is free')
  assert.equal(
    m.presetMatches('chat', { network: { internal: true } }, { ...current, network: { internal: true, policy: { allow: [] } } }),
    true,
    'an emptied allow list is no policy'
  )
  assert.equal(
    m.presetMatches('chat', { network: { internal: true } }, { ...current, network: { internal: true, policy: { allow: ['a.example'] } } }),
    false
  )
})

test('a review preset holds its reviewer: the client and the whole option set', () => {
  const config = { enabled: true, reviewer: { agent: 'codex', options: { model: 'o5', effort: 'high' } }, threshold: 'major', attempts: 2, reviews: 3, afterReview: 'continue' }
  assert.equal(m.presetMatches('review', { reviewer: { agent: 'codex', options: { effort: 'high', model: 'o5' } } }, config), true)
  assert.equal(m.presetMatches('review', { reviewer: { agent: 'codex', options: { model: 'o5' } } }, config), false, 'an option picked since moves away from it')
  assert.equal(m.presetMatches('review', { reviewer: { agent: 'codex', options: {} } }, config), false, 'the client defaults are a set too')
  assert.equal(m.presetMatches('review', { reviewer: { agent: 'claude', options: {} } }, config), false)
  assert.equal(m.presetMatches('review', { enabled: true, threshold: 'minor' }, config), false)
  assert.equal(m.presetMatches('review', { enabled: true }, config), true, 'a preset that names no reviewer leaves it free')
})

test('withoutFields drops what a surface does not apply (a proactive template keeps its role)', () => {
  assert.deepEqual(m.withoutFields({ role: 'executor', autoAllow: true }, ['role']), { autoAllow: true })
})

// --- 3. store ----------------------------------------------------------------------------

test('save adds in order, a taken name (any case) is replaced in place', async () => {
  await m.savePreset(ws, 'chat', 'Fast', { autoAllow: true, env: 'dev' })
  await m.savePreset(ws, 'chat', 'Careful', { autoAllow: false })
  await m.savePreset(ws, 'chat', 'FAST', { autoAllow: false, agent: 'claude' })
  assert.deepEqual((await m.getWorkspace(ws)).presets, {
    chat: [
      { name: 'FAST', values: { autoAllow: false, agent: 'claude' } },
      { name: 'Careful', values: { autoAllow: false } }
    ]
  })
  await assert.rejects(m.savePreset(ws, 'chat', 'default', {}), /built-in/)
  await assert.rejects(m.savePreset(ws, 'nope', 'x', {}), /unknown preset kind/)
})

test('kinds are separate lists', async () => {
  await m.savePreset(ws, 'review', 'Strict', { enabled: true, threshold: 'minor' })
  await m.savePreset(ws, 'delivery', 'Ship', { deliver: true, draft: false })
  const p = (await m.getWorkspace(ws)).presets
  assert.deepEqual(p.review, [{ name: 'Strict', values: { enabled: true, threshold: 'minor' } }])
  assert.deepEqual(p.delivery, [{ name: 'Ship', values: { deliver: true, draft: false } }])
  assert.equal(p.chat.length, 2)
})

test('rename keeps the place and the values, and never lands on another name', async () => {
  await m.renamePreset(ws, 'chat', 'fast', 'Quick')
  assert.deepEqual((await m.getWorkspace(ws)).presets.chat.map((p) => p.name), ['Quick', 'Careful'])
  await assert.rejects(m.renamePreset(ws, 'chat', 'Quick', 'careful'), /already exists/)
  await assert.rejects(m.renamePreset(ws, 'chat', 'ghost', 'x'), /no preset/)
  await m.renamePreset(ws, 'chat', 'Quick', 'QUICK')
  assert.equal((await m.getWorkspace(ws)).presets.chat[0].name, 'QUICK', 'a case-only rename is its own name')
})

test('delete removes one; the last of every kind leaves no presets block behind', async () => {
  await m.deletePreset(ws, 'chat', 'quick')
  await m.deletePreset(ws, 'chat', 'ghost')
  assert.deepEqual((await m.getWorkspace(ws)).presets.chat.map((p) => p.name), ['Careful'])
  await m.deletePreset(ws, 'chat', 'Careful')
  await m.deletePreset(ws, 'review', 'Strict')
  await m.deletePreset(ws, 'delivery', 'Ship')
  assert.equal((await m.getWorkspace(ws)).presets, undefined)
  assert.equal('presets' in JSON.parse(fs.readFileSync(workspaceFile, 'utf8')), false)
})

// --- 4. tree -----------------------------------------------------------------------------

test('the tree carries the presets to the renderer', async () => {
  await m.savePreset(ws, 'review', 'Strict', { threshold: 'minor' })
  const tree = await m.buildTree()
  assert.deepEqual(tree.workspaces.find((w) => w.name === ws).presets, { review: [{ name: 'Strict', values: { threshold: 'minor' } }] })
})

// --- 5. panel ------------------------------------------------------------------------------

const panel = (props) =>
  m.renderToStaticMarkup(
    m.createElement(
      m.PresetPanel,
      { ws, kind: 'delivery', onApply: async () => {}, summary: 'on · draft · 3', ...props },
      m.createElement('div', { id: 'form' }, 'the form')
    )
  )
const builtin = { deliver: false, requires: { review: true, approve: true }, draft: false, autoMerge: false, fixAttempts: 3 }

test('the matching chip is on, and the settings start folded with their summary', () => {
  const html = panel({ presets: [{ name: 'Ship', values: { deliver: true } }], builtin, current: { ...builtin, deliver: true } })
  assert.match(html, /<button[^>]*class="chip-btn preset-chip on"[^>]*>Ship</)
  assert.match(html, /<button[^>]*class="chip-btn preset-chip "[^>]*>Default</)
  assert.match(html, /on · draft · 3/)
  assert.doesNotMatch(html, /the form/)
  assert.doesNotMatch(html, /Save as preset/)
})

test('nothing matching starts the settings open, with Save as preset', () => {
  const html = panel({ presets: [], builtin, current: { ...builtin, fixAttempts: 5 } })
  assert.doesNotMatch(html, /preset-chip on/)
  assert.match(html, /the form/)
  assert.match(html, /Save as preset…/)
})

test('attention opens them even when a preset matches; a blocked preset says why and takes no click', () => {
  const html = panel({
    presets: [{ name: 'Ship', values: { deliver: true } }],
    builtin,
    current: builtin,
    attention: true,
    blocked: (v) => (v.deliver ? 'Not here' : undefined)
  })
  assert.match(html, /the form/)
  assert.match(html, /<button[^>]*disabled=""[^>]*title="Not here"[^>]*>Ship</)
})
