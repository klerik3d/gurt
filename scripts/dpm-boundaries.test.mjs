// The import boundaries around DPM (docs/requirements-delivery.md §14 T2), per
// import and on the whole graph — the sibling of scripts/rpm-boundaries.test.mjs.
//
// The ESLint rule `dpm/boundaries` (scripts/lib/pm-boundaries.mjs) judges one
// import at a time, on its resolved path. This file:
//
//   - pins the rule on what it must refuse (however the specifier is spelled)
//     and on what the layout allows — DPM's own layers as RPM's, plus: from RPM
//     only types of src/rpm/core, through its index;
//   - walks the real runtime import graph: each DPM layer reaches only itself
//     and dpm/core, and nothing of RPM (its types are erased); the renderer and
//     src/shared never reach dpm/main, src/main never reaches dpm/ui.
//
//   node scripts/dpm-boundaries.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Linter } from 'eslint'
import tseslint from 'typescript-eslint'
import { dpmBoundaries, rpmBoundaries, violation } from './lib/pm-boundaries.mjs'
import { ROOT, at, closure, filesUnder, imports, inside, leaks, specifiers } from './lib/import-graph.mjs'

const dpmViolation = (file, spec, typeOnly = false) => violation('dpm', file, spec, typeOnly)

// --- the rule, one import at a time -------------------------------------------

const linter = new Linter({ configType: 'flat' })
/** Both rules, as eslint.config.mjs runs them: each verdict names the one that gave it.
 *  @type {import('eslint').Linter.Config[]} */
const CONFIG = [
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser },
    plugins: { rpm: { rules: { boundaries: rpmBoundaries } }, dpm: { rules: { boundaries: dpmBoundaries } } },
    rules: { 'rpm/boundaries': 'error', 'dpm/boundaries': 'error' }
  }
]
/** The rules' verdicts on `code` linted as the file `rel`: `<rule> <messageId>`. */
const lint = (rel, code) =>
  linter.verify(code, CONFIG, { filename: at(rel) }).map((m) => `${m.ruleId} ${m.messageId ?? m.message}`)

test('the rule refuses what DPM may not import', () => {
  const cases = [
    // DPM imports no app code, and from src/shared only types.
    ['src/dpm/main/api.ts', "import { SessionManager } from '../../main/sessions'", 'app'],
    ['src/dpm/main/api.ts', "import type { SessionManager } from './../../main//sessions'", 'app'],
    ['src/dpm/ui/index.ts', "import { App } from '../../renderer/src/App'", 'app'],
    ['src/dpm/core/model.ts', "type T = import('../../preload/api').Api", 'app'],
    ['src/dpm/main/api.ts', "const s = require('../../main/store')", 'app'],
    ['src/dpm/main/api.ts', "import { SESSION_ROLES } from '../../shared/types'", 'sharedValue'],
    ['src/dpm/core/model.ts', "import { type SessionRole } from '../../shared/types'", 'sharedValue'],
    ['src/dpm/main/api.ts', "import { app } from 'electron'", 'electron'],
    // Nobody reaches a deep DPM file.
    ['src/main/kernel.ts', "import { createDpm } from '../dpm/main/api'", 'deep'],
    ['src/renderer/src/App.tsx', "import type { DpmConfig } from '../../dpm/core/model.ts'", 'deep'],
    ['src/shared/types.ts', "import type { DpmChatLine } from '../dpm/core/../core/model'", 'deep'],
    ['src/dpm/ui/index.ts', "import type { DpmConfig } from '../core/model'", 'deep'],
    ['src/dpm/main/api.ts', "export * from '../core/model'", 'deep'],
    // Layers.
    ['src/dpm/core/model.ts', "import type { Dpm } from '../main'", 'layer'],
    ['src/dpm/core/model.ts', "import { X } from '../ui/index'", 'layer'],
    ['src/dpm/ui/index.ts', "import { createDpm } from '../main'", 'layer'],
    ['src/dpm/main/api.ts', "import { X } from '../ui'", 'layer'],
    // The renderer side never pulls dpm/main in, the main side never dpm/ui.
    ['src/renderer/src/App.tsx', "import { createDpm } from '../../dpm/main'", 'rendererMain'],
    ['src/shared/types.ts', "export { createDpm } from '../dpm/main/index.ts'", 'rendererMain'],
    ['src/main/kernel.ts', "import { X } from '../dpm/ui'", 'mainUi'],
    // core and ui stay free of Node, core of React.
    ['src/dpm/core/model.ts', "import { createHash } from 'node:crypto'", 'node'],
    ['src/dpm/ui/index.ts', "import fs from 'fs/promises'", 'node'],
    ['src/dpm/core/model.ts', "import { useState } from 'react'", 'react'],
    // From RPM: only types of rpm/core, through its index.
    ['src/dpm/core/model.ts', "import { DEFAULT_CONFIG } from '../../rpm/core'", 'sibling'],
    ['src/dpm/core/model.ts', "import { type ReviewMark } from '../../rpm/core'", 'sibling'],
    ['src/dpm/main/ports.ts', "export { next } from '../../rpm/core/index.ts'", 'sibling'],
    ['src/dpm/main/ports.ts', "import type { ReviewMark } from '../../rpm/core/model'", 'sibling'],
    ['src/dpm/main/ports.ts', "import type { Rpm } from '../../rpm/main'", 'sibling'],
    ['src/dpm/main/ports.ts', "import type { RpmPorts } from './../../rpm/main/ports'", 'sibling'],
    ['src/dpm/ui/index.ts', "import type { RpmHost } from '../../rpm/ui'", 'sibling'],
    ['src/dpm/ui/index.ts', "import { ReviewTab } from '../../rpm/ui/index'", 'sibling'],
    ['src/dpm/main/api.ts', "type T = import('../../rpm/main').Rpm", 'sibling'],
    // A template literal is read like a string; a computed specifier is refused outright.
    ['src/dpm/main/api.ts', "void import(`../../rpm/main`)", 'sibling'],
    ['src/dpm/main/api.ts', "const m = require(`../../main/store`)", 'app'],
    ['src/main/kernel.ts', "void import(`../dpm/main/api`)", 'deep'],
    ['src/dpm/main/api.ts', "const x = '../../rpm/main'; void import(x)", 'dynamic'],
    ['src/dpm/core/model.ts', "const x = 'main'; void import(`../../rpm/${x}`)", 'dynamic'],
    ['src/dpm/main/api.ts', "declare const x: string; const m = require(x)", 'dynamic']
  ]
  for (const [rel, code, expected] of cases)
    assert.deepEqual(lint(rel, code), [`dpm/boundaries ${expected}`], `${rel}: ${code}`)
})

test('what the layout allows stays allowed', () => {
  const cases = [
    ['src/dpm/main/api.ts', "import type { SessionRole } from '../../shared/types'"],
    ['src/dpm/main/api.ts', "import type { DpmConfig } from '../core'"],
    ['src/dpm/main/api.ts', "import { DEFAULT_DPM_CONFIG } from '../core/index'"],
    ['src/dpm/main/api.ts', "import type { DpmPorts } from './ports'"],
    ['src/dpm/main/journal.ts', "import fs from 'node:fs'"],
    ['src/dpm/ui/index.ts', "import { DEFAULT_DPM_CONFIG } from '../core'"],
    ['src/dpm/ui/Delivery.tsx', "import { useState } from 'react'"],
    ['src/dpm/core/index.ts', "export * from './model'"],
    ['src/dpm/core/model.ts', "import type { ReviewMark, TurnOutcome } from '../../rpm/core'"],
    ['src/dpm/main/ports.ts', "import type { SettledTurn } from '../../rpm/core/index.ts'"],
    ['src/dpm/ui/index.ts', "export type { ReviewMark } from '../../rpm/core'"],
    ['src/dpm/core/model.ts', "type T = import('../../rpm/core').ReviewMark"],
    ['src/main/kernel.ts', "import { createDpm } from '../dpm/main'"],
    ['src/main/kernel.ts', "import { DEFAULT_DPM_CONFIG } from '../dpm/core/index.ts'"],
    ['src/shared/types.ts', "import type { DpmChatLine } from '../dpm/core'"],
    ['src/renderer/src/App.tsx', "import { X } from '../../dpm/ui'"],
    ['src/renderer/src/App.tsx', "import type { Dpm } from '../../dpm/main'"],
    ['src/dpm/main/api.ts', "void import(`./ports`)"],
    // A computed specifier outside DPM is not DPM's to judge.
    ['src/main/kernel.ts', "const x = '../dpm/main/api'; void import(x)"]
  ]
  for (const [rel, code] of cases) assert.deepEqual(lint(rel, code), [], `${rel}: ${code}`)
  assert.equal(dpmViolation(at('scripts/x.test.mjs'), '../src/dpm/core/model'), undefined, 'tests may reach any file')
  // RPM's files are judged by rpm/boundaries (which refuses DPM: scripts/rpm-boundaries.test.mjs).
  assert.equal(dpmViolation(at('src/rpm/main/api.ts'), '../../dpm/core'), undefined, 'left to the RPM rule')
})

// --- the graph ------------------------------------------------------------------

test('the three layers and their index files exist', () => {
  for (const layer of ['core', 'main', 'ui']) assert.ok(fs.existsSync(at(`src/dpm/${layer}/index.ts`)), layer)
})

test('every import in src/ obeys the rule', () => {
  const bad = []
  for (const file of filesUnder(at('src')))
    for (const { spec, typeOnly } of imports(file)) {
      const v = dpmViolation(file, spec, typeOnly)
      if (v) bad.push(`${path.relative(ROOT, file)}: ${spec} (${v})`)
    }
  assert.deepEqual(bad, [])
})

test('no DPM file names a module with a computed specifier', () => {
  const bad = filesUnder(at('src/dpm')).flatMap((file) =>
    specifiers(file).filter((s) => s.spec === undefined).map(() => path.relative(ROOT, file)))
  assert.deepEqual(bad, [])
})

test('the graph walk reads a template-literal import like a string one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dpm-graph-'))
  try {
    const file = path.join(dir, 'a.ts')
    fs.writeFileSync(path.join(dir, 'b.ts'), 'export const b = 1\n')
    fs.writeFileSync(file, "void import(`./b`)\nconst x = './b'\nvoid import(x)\n")
    assert.deepEqual(specifiers(file), [{ spec: './b', typeOnly: false }, { spec: undefined, typeOnly: false }])
    assert.ok(closure(file).has(path.join(dir, 'b.ts')))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('each DPM layer reaches at runtime only itself and dpm/core — nothing of RPM', () => {
  const core = at('src/dpm/core')
  const allowed = { core: [core], main: [at('src/dpm/main'), core], ui: [at('src/dpm/ui'), core] }
  for (const [layer, dirs] of Object.entries(allowed))
    assert.deepEqual(leaks(filesUnder(at(`src/dpm/${layer}`)), (f) => !dirs.some((d) => inside(f, d))), [], layer)
})

test('the renderer and src/shared never reach dpm/main; src/main never reaches dpm/ui', () => {
  const shared = filesUnder(at('src/shared'))
  const renderer = [at('src/renderer/src/main.tsx'), ...shared]
  assert.deepEqual(leaks(renderer, (f) => inside(f, at('src/dpm/main'))), [])
  assert.deepEqual(leaks([at('src/main/index.ts'), at('src/preload/index.ts')].filter((f) => fs.existsSync(f)),
    (f) => inside(f, at('src/dpm/ui'))), [])
})

test('the graph walk sees DPM: value hops followed, type hops skipped', () => {
  // dpm/main/index.ts reaches api.ts and ports.ts by `export *` (value re-exports).
  const main = closure(at('src/dpm/main/index.ts'))
  assert.ok(main.has(at('src/dpm/main/api.ts')) && main.has(at('src/dpm/main/ports.ts')))
  // ports.ts takes RPM's and dpm/core's types only: those hops are erased.
  const ports = imports(at('src/dpm/main/ports.ts'))
  assert.ok(ports.some((i) => inside(i.file, at('src/rpm/core')) && i.typeOnly), 'ports.ts imports rpm/core types')
  assert.ok(![...main.keys()].some((f) => inside(f, at('src/rpm'))), 'type-only hops are not runtime ones')
})
