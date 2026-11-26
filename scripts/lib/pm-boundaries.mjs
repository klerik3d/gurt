// The import boundaries around the process managers — RPM (src/rpm, t3v2 §1)
// and DPM (src/dpm, docs/requirements-delivery.md §14 T2) — decided on
// resolved paths, the same approach as scripts/lib/agent-plugin-boundaries.mjs,
// for the same reason: a string match lets `./../x` and friends walk past it.
//
// For each manager <pm>:
//   1. src/<pm>/** imports nothing of src/main, src/renderer, src/preload (or
//      any other app folder); of src/shared only types (`import type`). No
//      Electron.
//   2. The app imports only src/<pm>/{core,main,ui}/index.ts — nobody reaches a
//      deep file. Inside the manager, one layer reaches another only through
//      that layer's index too.
//   3. <pm>/core imports neither <pm>/main nor <pm>/ui; <pm>/ui does not import
//      <pm>/main (and <pm>/main, the node side, not <pm>/ui).
//   4. Between managers: DPM takes types of src/rpm/core (through its index)
//      and nothing of rpm/main or rpm/ui; RPM imports nothing of DPM.
//   Plus what keeps each layer runnable where it runs: <pm>/core and <pm>/ui
//   use no Node built-in, <pm>/core no React; the renderer and src/shared do
//   not pull <pm>/main at runtime, src/main and src/preload not <pm>/ui.
//
// One ESLint rule per manager (`rpm/boundaries`, `dpm/boundaries`); each judges
// the imports of its own files and the app's imports of it, and leaves the
// other manager's files to that manager's rule. What a per-file rule cannot see
// — a chain of allowed hops — scripts/{rpm,dpm}-boundaries.test.mjs check on
// the whole import graph. Used by eslint.config.mjs and by those tests.
import path from 'node:path'
import { builtinModules } from 'node:module'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SRC = path.join(ROOT, 'src')
const SHARED = path.join(SRC, 'shared')
const RENDERER_SIDE = ['renderer', 'shared'].map((d) => path.join(SRC, d))
const MAIN_SIDE = ['main', 'preload'].map((d) => path.join(SRC, d))
const LAYERS = /** @type {const} */ (['core', 'main', 'ui'])
const BUILTINS = new Set(builtinModules)
const REACT = new Set(['react', 'react-dom'])

/** @typedef {'rpm' | 'dpm'} Pm */

/** The managers, and what each may take from another one: types of its core. */
const MANAGERS = /** @type {const} */ ({
  rpm: { name: 'RPM', ref: 't3v2 §1', takesCoreTypesOf: /** @type {Pm | undefined} */ (undefined) },
  dpm: { name: 'DPM', ref: 'requirements-delivery.md §14 T2', takesCoreTypesOf: /** @type {Pm | undefined} */ ('rpm') }
})
/** @type {Pm[]} */
export const PMS = ['rpm', 'dpm']

const dirOf = (/** @type {Pm} */ pm) => path.join(SRC, pm)

/** @param {Pm} pm */
export function messages(pm) {
  const { name, takesCoreTypesOf: from } = MANAGERS[pm]
  return {
    app: `${name} does not import app code (src/main, src/renderer, src/preload, …): it gets what it needs through its ports.`,
    sharedValue: `${name} takes only types from src/shared — use \`import type\`.`,
    deep: `${name} is reached only through src/${pm}/{core,main,ui}/index.ts.`,
    layer: `${pm}/core imports neither ${pm}/main nor ${pm}/ui; ${pm}/ui and ${pm}/main do not import each other.`,
    rendererMain: `${pm}/main is node-side: the renderer and src/shared take only types from it.`,
    mainUi: `${pm}/ui is React: src/main and src/preload take only types from it.`,
    node: `${pm}/core and ${pm}/ui run in the renderer too: no Node built-ins.`,
    react: `${pm}/core is pure TS: no React.`,
    electron: `${name} does not import Electron: it gets what it needs through its ports.`,
    dynamic: `${name} names every module with a plain string (\`import('x')\`, \`require('x')\`): a computed specifier cannot be checked.`,
    sibling: from
      ? `${name} takes from ${MANAGERS[from].name} only types (\`import type\`), through src/${from}/core/index.ts — nothing of ${from}/main or ${from}/ui.`
      : `${name} imports nothing of the other process managers (${PMS.filter((p) => p !== pm).map((p) => `src/${p}`).join(', ')}).`
  }
}

/** @typedef {keyof ReturnType<typeof messages>} Violation */

const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep)

/** The manager whose folder holds `p`, if any. @returns {Pm | undefined} */
const managerOf = (p) => PMS.find((pm) => inside(p, dirOf(pm)))

/** A module as the comparisons see it: normalized, no extension, a layer
 *  directory read as its index. */
function moduleId(abs) {
  const p = path.normalize(abs).replace(/\.(tsx?|mjs|cjs|js)$/, '')
  return PMS.some((pm) => LAYERS.some((l) => p === path.join(dirOf(pm), l))) ? path.join(p, 'index') : p
}

/** @param {Pm} pm @returns {'core' | 'main' | 'ui' | undefined} */
const layerOf = (pm, p) => LAYERS.find((l) => inside(p, path.join(dirOf(pm), l)))
/** @param {Pm} pm */
const isIndex = (pm, p) => LAYERS.some((l) => p === path.join(dirOf(pm), l, 'index'))

/**
 * Why `filename` may not import `specifier` under manager `pm`'s boundaries,
 * or undefined when it may. A file of another manager is left to that one.
 * @param {Pm} pm
 * @param {string} filename absolute path of the importing file
 * @param {string} specifier the module specifier as written
 * @param {boolean} [typeOnly] the import is erased (`import type`, `export type`, `import('x').T`)
 * @returns {Violation | undefined}
 */
export function violation(pm, filename, specifier, typeOnly = false) {
  const DIR = dirOf(pm)
  const from = moduleId(filename)
  if (!inside(from, SRC)) return undefined
  const fromPm = managerOf(from)
  if (fromPm && fromPm !== pm) return undefined
  const fromMine = fromPm === pm
  const fromLayer = layerOf(pm, from)

  if (!specifier.startsWith('.') && !path.isAbsolute(specifier)) {
    // A package.
    if (!fromMine || typeOnly) return undefined
    const parts = specifier.split('/')
    const name = (specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]) ?? specifier
    if (name === 'electron') return 'electron'
    if ((fromLayer === 'core' || fromLayer === 'ui') &&
      (specifier.startsWith('node:') || BUILTINS.has(specifier) || BUILTINS.has(name))) return 'node'
    if (fromLayer === 'core' && REACT.has(name)) return 'react'
    return undefined
  }
  const to = moduleId(path.resolve(path.dirname(filename), specifier))

  if (fromMine) {
    if (inside(to, DIR)) {
      const toLayer = layerOf(pm, to)
      if (fromLayer && toLayer === fromLayer) return undefined
      if (!toLayer || !isIndex(pm, to)) return 'deep'
      if (fromLayer === 'core' || (fromLayer === 'ui' && toLayer === 'main') || (fromLayer === 'main' && toLayer === 'ui'))
        return 'layer'
      return undefined
    }
    const toPm = managerOf(to)
    if (toPm) {
      const takes = MANAGERS[pm].takesCoreTypesOf === toPm
      return takes && typeOnly && layerOf(toPm, to) === 'core' && isIndex(toPm, to) ? undefined : 'sibling'
    }
    if (inside(to, SHARED)) return typeOnly ? undefined : 'sharedValue'
    if (inside(to, SRC)) return 'app'
    return undefined
  }

  // The app.
  if (!inside(to, DIR)) return undefined
  if (!isIndex(pm, to)) return 'deep'
  if (typeOnly) return undefined
  const toLayer = layerOf(pm, to)
  if (toLayer === 'main' && RENDERER_SIDE.some((d) => inside(from, d))) return 'rendererMain'
  if (toLayer === 'ui' && MAIN_SIDE.some((d) => inside(from, d))) return 'mainUi'
  return undefined
}

/** The specifier a node spells out: a string literal, or a template literal without substitutions
 *  (import(`../x`) resolves the same as import('../x')). Undefined when it is computed. */
function specifierOf(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0]?.value.cooked ?? undefined
  return undefined
}

/** `filename` belongs to manager `pm`. @param {Pm} pm */
const ownFile = (pm, filename) => managerOf(moduleId(filename)) === pm

/**
 * The ESLint rule of manager `pm`.
 * @param {Pm} pm
 * @returns {import('eslint').Rule.RuleModule}
 */
export function boundaryRule(pm) {
  return {
    meta: {
      type: 'problem',
      docs: { description: `${MANAGERS[pm].name} import boundaries (${MANAGERS[pm].ref}), on resolved paths.` },
      messages: messages(pm),
      schema: []
    },
    create(context) {
      const filename = context.filename
      /** @param {any} source @param {boolean} typeOnly */
      const check = (source, typeOnly) => {
        if (!source) return
        const spec = specifierOf(source)
        // import(x), require(`./${x}`): the manager's own files may not hide a module behind an expression.
        if (spec === undefined) {
          if (ownFile(pm, filename)) context.report({ node: source, messageId: 'dynamic' })
          return
        }
        const v = violation(pm, filename, spec, typeOnly)
        if (v) context.report({ node: source, messageId: v })
      }
      return {
        // `import { type X }` is not type-only: under verbatimModuleSyntax it
        // survives as a side-effect import.
        /** @param {any} node */
        ImportDeclaration: (node) => check(node.source, node.importKind === 'type'),
        /** @param {any} node */
        ExportNamedDeclaration: (node) => check(node.source, node.exportKind === 'type'),
        /** @param {any} node */
        ExportAllDeclaration: (node) => check(node.source, node.exportKind === 'type'),
        ImportExpression: (node) => check(node.source, false),
        /** @param {any} node */
        TSImportEqualsDeclaration: (node) => {
          if (node.moduleReference?.type === 'TSExternalModuleReference')
            check(node.moduleReference.expression, node.importKind === 'type')
        },
        /** @param {any} node */
        TSImportType: (node) => check(node.argument?.type === 'TSLiteralType' ? node.argument.literal : node.argument, true),
        /** @param {any} node */
        CallExpression: (node) => {
          if (node.callee?.type === 'Identifier' && node.callee.name === 'require' && node.arguments?.length)
            check(node.arguments[0], false)
        }
      }
    }
  }
}

export const rpmBoundaries = boundaryRule('rpm')
export const dpmBoundaries = boundaryRule('dpm')
