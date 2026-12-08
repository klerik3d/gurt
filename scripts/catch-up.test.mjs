// Catch-up (src/main/catchUp.ts): the Run bar of a session whose review or
// delivery was switched on after its change settled. What it offers, and what
// Run starts: the review first (its mark then brings the delivery), else the
// delivery; nothing while the session is busy.
//
//   node scripts/catch-up.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(os.tmpdir(), `gurt-catch-up-${process.pid}.mjs`)
await bundle({ entryPoints: [path.join(ROOT, 'src/main/catchUp.ts')], outfile })
after(() => fs.rmSync(outfile, { force: true }))
const { catchUpState, catchUpRun } = await import(pathToFileURL(outfile).href)

function fakes({ review = false, delivery = false, deliver = false, idle = true } = {}) {
  const calls = []
  return {
    calls,
    deps: {
      rpm: { catchUpPending: () => review, catchUp: async (id) => void calls.push(['rpm', id]) },
      dpm: { catchUpPending: () => delivery, catchUp: async (id) => void calls.push(['dpm', id]), config: () => ({ deliver }) },
      idle: () => idle
    }
  }
}

test('nothing waiting, or a busy session: no bar', () => {
  assert.equal(catchUpState(fakes().deps, 'e1'), undefined)
  assert.equal(catchUpState(fakes({ review: true, idle: false }).deps, 'e1'), undefined)
})

test('the review waiting: Run reviews, and a delivery that is on follows its mark', async () => {
  const f = fakes({ review: true, deliver: true, delivery: true })
  assert.deepEqual(catchUpState(f.deps, 'e1'), { review: true, delivery: true })
  assert.deepEqual(catchUpState(fakes({ review: true }).deps, 'e1'), { review: true, delivery: false })
  await catchUpRun(f.deps, 'e1')
  assert.deepEqual(f.calls, [['rpm', 'e1']], 'the review only: DPM takes the mark when it comes')
})

test('the delivery alone waiting: Run delivers', async () => {
  const f = fakes({ delivery: true, deliver: true })
  assert.deepEqual(catchUpState(f.deps, 'e1'), { review: false, delivery: true })
  await catchUpRun(f.deps, 'e1')
  assert.deepEqual(f.calls, [['dpm', 'e1']])
})

test('Run refuses on a busy session and with nothing to run', async () => {
  await assert.rejects(catchUpRun(fakes({ review: true, idle: false }).deps, 'e1'), /busy/)
  await assert.rejects(catchUpRun(fakes().deps, 'e1'), /Nothing to run/)
})
