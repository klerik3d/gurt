// AIM step 1: the one door (docs/requirements-invocations.md).
//
// Work enters a session through `src/main/sessions/invocations.ts` and nowhere
// else. This holds that line mechanically, through the TypeScript parser, over
// every .ts/.tsx file under src/:
//
//   1. the agent is asked in exactly one place: `<expr>.protocol.prompt(` in
//      src/main/sessions/turns.ts;
//   2. `Session.pending` is changed only in invocations.ts — a mutating call,
//      an assignment to `.pending` or to `.pending.length` — bar the ALLOWED
//      exceptions below (named by file and function, never by line);
//   3. a correlation format (`session:`, `rpm:`, `dpm:`, `watcher:`,
//      `proactive:`, `inv:`) is spelled only in shared/aim/cause.ts and
//      invocations.ts.
//
// The detector is checked against small fixtures first, so a test that cannot
// fail cannot pass either.
//
//   node --test scripts/invocation-door.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const DOOR = 'src/main/sessions/invocations.ts'
const TURNS = 'src/main/sessions/turns.ts'
const FORMATS = ['src/shared/aim/cause.ts', DOOR]
const MUTATORS = new Set(['push', 'unshift', 'splice', 'shift', 'pop', 'fill', 'copyWithin', 'reverse', 'sort'])
const PREFIXES = ['session:', 'rpm:', 'dpm:', 'watcher:', 'proactive:', 'inv:']

/**
 * Known exceptions to rule 2: `file` and the `fn` that holds the mutation.
 * @type {{ file: string, fn: string, reason: string }[]}
 */
const ALLOWED = [
  {
    file: 'src/main/sessions/persistence.ts',
    fn: 'restore',
    reason:
      'Normalizes a saved record (`PersistedSession`) before any live `Session` exists: a proactive run of a ' +
      'previous app life has nothing to resume, so its saved queue is emptied. There is no session to journal against.'
  },
  {
    file: 'src/main/store.ts',
    fn: 'dropRemovedLoopData',
    reason: 'Migration of old records on disk (the old loop\'s prompts, a loop reviewer turned researcher); saved records, not a live queue.'
  }
]

/** @param {ts.Node} node @returns {string} the name of the nearest enclosing function, '' at top level. */
function enclosingFn(node) {
  for (let n = node.parent; n; n = n.parent) {
    if (ts.isFunctionDeclaration(n) && n.name) return n.name.text
    if ((ts.isMethodDeclaration(n) || ts.isFunctionExpression(n)) && n.name && ts.isIdentifier(n.name)) return n.name.text
    if (ts.isArrowFunction(n) && ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)) return n.parent.name.text
  }
  return ''
}

const isPending = (/** @type {ts.Node} */ e) => ts.isPropertyAccessExpression(e) && e.name.text === 'pending'

/**
 * Everything of the three rules one source text does.
 * @param {string} fileName
 * @param {string} text
 * @returns {{ rule: 1 | 2 | 3; line: number; fn: string; what: string }[]}
 */
export function scan(fileName, text) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  /** @type {{ rule: 1 | 2 | 3; line: number; fn: string; what: string }[]} */
  const out = []
  const at = (/** @type {ts.Node} */ n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const visit = (/** @type {ts.Node} */ node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const f = node.expression
      if (f.name.text === 'prompt' && ts.isPropertyAccessExpression(f.expression) && f.expression.name.text === 'protocol')
        out.push({ rule: 1, line: at(node), fn: enclosingFn(node), what: 'protocol.prompt(' })
      if (MUTATORS.has(f.name.text) && isPending(f.expression))
        out.push({ rule: 2, line: at(node), fn: enclosingFn(node), what: `pending.${f.name.text}(` })
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const l = node.left
      if (isPending(l)) out.push({ rule: 2, line: at(node), fn: enclosingFn(node), what: 'pending =' })
      else if (ts.isPropertyAccessExpression(l) && l.name.text === 'length' && isPending(l.expression))
        out.push({ rule: 2, line: at(node), fn: enclosingFn(node), what: 'pending.length =' })
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node)) {
      const t = node.text
      // `rpm:ex#3`, not prose such as 'dpm: not a valid scope name'.
      if (PREFIXES.some((p) => t.startsWith(p) && !/^\s/.test(t.slice(p.length)))) out.push({ rule: 3, line: at(node), fn: enclosingFn(node), what: JSON.stringify(t) })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

/** @param {string} dir @returns {string[]} */
function sources(dir) {
  const out = []
  for (const e of fs.readdirSync(path.join(ROOT, ...dir.split('/')), { withFileTypes: true })) {
    const rel = path.posix.join(dir, e.name)
    if (e.isDirectory()) out.push(...sources(rel))
    else if (/\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(rel)
  }
  return out
}

/**
 * Known exceptions to rule 3: the same prefix spelled for something else.
 * @type {{ file: string, fn: string, reason: string }[]}
 */
const FORMAT_ALLOWED = [
  { file: 'src/dpm/ui/useDpm.ts', fn: 'useDpmConfig', reason: 'A renderer cache key for the RPM config read, not a correlation.' },
  { file: 'src/main/acpProtocol/v2.ts', fn: 'decodeVariant', reason: 'An ACP v2 message id namespace (`session:<messageId>`), not a correlation.' },
  { file: 'src/main/sessions/queue.ts', fn: 'dpmHolder', reason: 'The holder id a DPM clone hold shows as in other sessions\' waits — a display id of the clone, not a cause.' },
  { file: 'src/renderer/src/App.tsx', fn: 'App', reason: 'Renderer selection keys (`session:<id>`), not a correlation.' }
]

/** The violations of one file under the rules, given where it lives. */
export function violations(/** @type {string} */ file, /** @type {string} */ text) {
  return scan(file, text).filter((h) => {
    if (h.rule === 1) return file !== TURNS
    if (h.rule === 2) return file !== DOOR && !ALLOWED.some((a) => a.file === file && a.fn === h.fn)
    return !FORMATS.includes(file) && !FORMAT_ALLOWED.some((a) => a.file === file && a.fn === h.fn)
  })
}

test('the detector: each rule fires on a fixture and stays quiet on its negative', () => {
  const v = (/** @type {string} */ file, /** @type {string} */ src) => violations(file, src).map((h) => h.rule)
  // 1
  assert.deepEqual(v('src/main/x.ts', 'function f(c) { return c.protocol.prompt(a, b) }'), [1])
  assert.deepEqual(v(TURNS, 'function f(c) { return c.protocol.prompt(a, b) }'), [])
  assert.deepEqual(v('src/main/x.ts', 'function f(c) { return c.protocol.cancel(a) }'), [])
  assert.deepEqual(v('src/main/x.ts', 'function f(c) { return c.prompt(a) }'), [])
  // 2
  for (const src of ['s.pending.push(x)', 's.pending.unshift(x)', 's.pending.splice(0, 1)', 's.pending.shift()', 's.pending.pop()', 's.pending.length = 0', 's.pending = []', 's.pending = s.pending.filter(f)', 'a.b.pending.sort()'])
    assert.deepEqual(v('src/main/x.ts', `function f(s) { ${src} }`), [2], src)
  assert.deepEqual(v(DOOR, 'function f(s) { s.pending.push(x); s.pending = [] }'), [])
  assert.deepEqual(v('src/main/x.ts', 'function f(s) { return s.pending.filter(g).map(h).length + s.pending.indexOf(1) }'), [])
  assert.deepEqual(v('src/main/x.ts', 'function f(s) { const p = s.pending; return p.length }'), [])
  assert.deepEqual(v('src/main/x.ts', 'function f(s) { s.pendingSeq = 1; s.pendingX.push(1) }'), [])
  // 2 — an exception names its function, not its line
  assert.deepEqual(v('src/main/sessions/persistence.ts', 'export function restore(r) { r.pending = [] }'), [])
  assert.deepEqual(v('src/main/sessions/persistence.ts', 'export function other(r) { r.pending = [] }'), [2])
  assert.deepEqual(v('src/main/other.ts', 'export function restore(r) { r.pending = [] }'), [2])
  // 3
  for (const src of ["'session:x'", '`rpm:${a}`', '`dpm:x`', "'watcher:w'", "'proactive:p'", "`inv:${s}:1`"])
    assert.deepEqual(v('src/main/x.ts', `const k = ${src}`), [3], src)
  assert.deepEqual(v('src/shared/aim/cause.ts', "const k = `session:${s}`"), [])
  assert.deepEqual(v(DOOR, "const k = `inv:${s}`"), [])
  assert.deepEqual(v('src/main/x.ts', "const k = 'dpm: not a valid scope name: ' + x"), [])
  assert.deepEqual(v('src/main/x.ts', "const k = 'sessions:x'; const j = 'xrpm:'; const m = 'rpm'"), [])
})

test('the exceptions are real: each still holds what it excuses', () => {
  for (const [list, rule] of /** @type {const} */ ([[ALLOWED, 2], [FORMAT_ALLOWED, 3]])) {
    for (const a of list) {
      const hits = scan(a.file, fs.readFileSync(path.join(ROOT, ...a.file.split('/')), 'utf8')).filter((h) => h.rule === rule && h.fn === a.fn)
      assert.ok(hits.length > 0, `${a.file}:${a.fn} no longer does it — drop the exception (${a.reason})`)
    }
  }
})

test('the source tree keeps to the door', () => {
  const files = sources('src')
  assert.ok(files.length > 100, 'the scan found the sources')
  const bad = []
  let agentCalls = 0
  for (const file of files) {
    const text = fs.readFileSync(path.join(ROOT, ...file.split('/')), 'utf8')
    if (file === TURNS) agentCalls += scan(file, text).filter((h) => h.rule === 1).length
    for (const h of violations(file, text)) bad.push(`${file}:${h.line} (rule ${h.rule}, in ${h.fn || 'top level'}) ${h.what}`)
  }
  assert.equal(agentCalls, 1, 'the agent is asked in exactly one place in turns.ts')
  assert.deepEqual(bad, [])
})
