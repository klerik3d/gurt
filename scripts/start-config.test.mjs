// applyStartConfig (sessions/start.ts): a draft's picks reach the fresh ACP
// session in an order that keeps them all. Picking a model may rewrite its
// siblings (another model's effort levels, reset to its default), so the model
// goes first whatever order the picks were made in.
//
//   node scripts/start-config.test.mjs
import { test, after } from 'node:test'
import { bundle } from './lib/bundle.mjs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(os.tmpdir(), `gurt-start-config-${process.pid}.mjs`)

await bundle({
  stdin: {
    contents: `export { applyStartConfig } from ${JSON.stringify(path.join(ROOT, 'src/main/sessions/start.ts'))}`,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  outfile
})

const { applyStartConfig } = await import(pathToFileURL(outfile).href)

after(() => fs.rmSync(outfile, { force: true }))

const options = (model, effort) => [
  { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: effort, options: [{ value: 'medium' }, { value: 'high' }] },
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'a' }, { value: 'b' }] }
]

/** An agent whose model switch resets the effort to that model's default. */
function world(configValues) {
  const sent = []
  const s = { info: { configValues }, configOptions: options('a', 'medium') }
  const mgr = {
    push: () => undefined,
    pushConfigOption: async (sess, _conn, id, value) => {
      sent.push([id, value])
      const model = id === 'model' ? value : sess.configOptions[1].currentValue
      const effort = id === 'model' ? 'medium' : value
      sess.configOptions = options(model, effort)
    }
  }
  return { s, mgr, sent }
}

test('effort picked before the model: the model is set first, so the effort stays', async () => {
  const w = world({ effort: 'high', model: 'b' })
  await applyStartConfig(w.mgr, w.s, {})
  assert.deepEqual(w.sent, [['model', 'b'], ['effort', 'high']])
  assert.deepEqual(w.s.configOptions.map((o) => o.currentValue), ['high', 'b'])
})

test('a pick the session already holds is not sent', async () => {
  const w = world({ model: 'a', effort: 'high' })
  await applyStartConfig(w.mgr, w.s, {})
  assert.deepEqual(w.sent, [['effort', 'high']])
})
