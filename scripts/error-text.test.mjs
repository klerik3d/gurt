// errorText (src/renderer/src/errorText.ts): the words an error dialog or toast
// shows for a caught error — without the prefix Electron's IPC wraps around
// every rejected `api:<method>` call. RPM and DPM keep their own copies (they
// may not import the renderer); the same cases run over all three so the copies
// cannot drift apart again.
//
//   node scripts/error-text.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const COPIES = ['src/renderer/src/errorText.ts', 'src/rpm/ui/errorText.ts', 'src/dpm/ui/errorText.ts']

const impls = []
for (const [i, file] of COPIES.entries()) {
  const outfile = path.join(os.tmpdir(), `gurt-error-text-${process.pid}-${i}.mjs`)
  await bundle({ entryPoints: [path.join(ROOT, file)], outfile })
  after(() => fs.rmSync(outfile, { force: true }))
  impls.push([file, (await import(pathToFileURL(outfile).href)).errorText])
}

const CASES = [
  ['an IPC-wrapped Error', new Error("Error invoking remote method 'api:sessionDelete': Error: container is still running"), 'container is still running'],
  ['an IPC-wrapped Error without the inner prefix', new Error("Error invoking remote method 'api:x': no such task"), 'no such task'],
  ['a plain Error', new Error('container is still running'), 'container is still running'],
  ['a string', 'disk is full', 'disk is full'],
  ['a non-Error object', { code: 42 }, '[object Object]'],
  ['a doubly prefixed message', new Error("Error invoking remote method 'api:pasteTaskFiles': Error: Error: target exists"), 'target exists'],
  ['an empty message', new Error(''), 'Something went wrong'],
  ['a message that is only the prefix', new Error("Error invoking remote method 'api:x': Error: "), 'Something went wrong'],
  ['surrounding whitespace', new Error('  timed out\n'), 'timed out'],
  ['an "Error:" later in the text', new Error('git failed: Error: bad ref'), 'git failed: Error: bad ref']
]

for (const [file, errorText] of impls) {
  for (const [name, input, expected] of CASES) {
    test(`${file}: ${name}`, () => assert.equal(errorText(input), expected))
  }
}
