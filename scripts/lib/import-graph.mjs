// The runtime import graph of src/, for the boundary tests
// (scripts/{rpm,dpm}-boundaries.test.mjs): every relative import of a file,
// resolved, with whether it is erased; what is reachable from an entry; and the
// chains that reach a file they should not.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const at = (rel) => path.join(ROOT, rel)
export const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep)

/** Every import specifier in `file`, with whether it is erased. A string or a template literal
 *  without substitutions counts as written; a computed one (`import(x)`, `require(`./${x}`)`)
 *  is listed with `spec: undefined`. */
export function specifiers(file) {
  const text = fs.readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  /** @type {{ spec: string | undefined; typeOnly: boolean }[]} */
  const specs = []
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier))
      specs.push({ spec: node.moduleSpecifier.text, typeOnly: !!node.importClause?.isTypeOnly })
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier))
      specs.push({ spec: node.moduleSpecifier.text, typeOnly: node.isTypeOnly })
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal))
      specs.push({ spec: node.argument.literal.text, typeOnly: true })
    else if (ts.isCallExpression(node) && node.arguments[0] && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const arg = node.arguments[0]
      specs.push({ spec: ts.isStringLiteralLike(arg) ? arg.text : undefined, typeOnly: false })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return specs
}

/** Every relative import in `file`, resolved, with whether it is erased. */
export function imports(file) {
  return specifiers(file).flatMap(({ spec, typeOnly }) => {
    if (spec === undefined || !spec.startsWith('.')) return []
    const base = path.resolve(path.dirname(file), spec)
    const hit = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]
      .find((p) => fs.existsSync(p) && fs.statSync(p).isFile())
    return hit ? [{ spec, file: hit, typeOnly }] : []
  })
}

/** Every file reachable at runtime from `entry`, each with one path that reaches it. */
export function closure(entry, edges = new Map()) {
  const via = new Map([[entry, [entry]]])
  const queue = [entry]
  while (queue.length) {
    const file = queue.shift()
    if (!edges.has(file)) edges.set(file, imports(file))
    for (const next of edges.get(file))
      if (!next.typeOnly && !via.has(next.file)) {
        via.set(next.file, [...via.get(file), next.file])
        queue.push(next.file)
      }
  }
  return via
}

/** All .ts/.tsx files under `dir`. */
export const filesUnder = (dir) =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f)).map((f) => path.join(dir, f))
    : []

/** The chains from `entries` that reach a file `bad` accepts, spelled out. */
export function leaks(entries, bad) {
  const out = []
  const edges = new Map()
  for (const entry of entries)
    for (const [file, chain] of closure(entry, edges))
      if (bad(file)) out.push(chain.map((f) => path.relative(ROOT, f)).join(' → '))
  return [...new Set(out)]
}
