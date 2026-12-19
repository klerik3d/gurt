// dpm/core over two real journals (docs/requirements-delivery.md §16): the
// deliveries of PR #282 and PR #288, replayed through `fold` and `next` at the
// points where they stalled, with the facts of then (quiet, the clone at tip,
// at the head of the queue). Each test names the rule it holds.
//
//   node --test scripts/dpm-field-journals.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(os.tmpdir(), `gurt-dpm-field-${process.pid}.mjs`)
await bundle({ entryPoints: [path.join(ROOT, 'src/dpm/core/index.ts')], outfile })
after(() => fs.rmSync(outfile, { force: true }))
const m = await import(pathToFileURL(outfile).href)

const CFG = { deliver: true, requires: { review: true, approve: false }, draft: false, autoMerge: true, fixAttempts: 5, exists: true }

const journal = (name) =>
  fs.readFileSync(path.join(ROOT, 'scripts/fixtures/dpm', name), 'utf8').trim().split('\n').map((l) => JSON.parse(l))

/** `next` after the entries up to `seq` (and `more`), with the clone at tip (or at `tree`). */
function at(entries, seq, more = [], tree) {
  const es = [...entries.filter((e) => e.seq <= seq), ...more.map((e, i) => ({ seq: seq + 0.1 + i / 100, at: entries.find((x) => x.seq === seq).at, ...e }))]
  const state = m.fold(es)
  const facts = {
    quiet: true, head: state.tip.commit, tree: tree ?? state.tip.tree,
    configs: Object.fromEntries(state.sources.map((s) => [s.session, CFG])), rpmEnabled: {}, queueHead: true,
    now: Date.parse(es.at(-1).at) + 60_000
  }
  return { state, next: m.next(state, facts) }
}

test('PR #282 · R1: red checks are a fix for the executor at once, not a rerun', () => {
  const j = journal('pr282.jsonl')
  // seq 14: the first red poll after DPM's update; the rerun that followed failed on the token's permissions
  assert.deepEqual(at(j, 14).next, { do: 'fix', why: 'ci' })
  assert.deepEqual(at(j, 29).next, { do: 'fix', why: 'ci' })
})

test('PR #282 · R2: a mark that comes in while called for forge-failed is decided on without your Resume', () => {
  const j = journal('pr282.jsonl')
  assert.equal(at(j, 17).state.called?.why, 'forge-failed')
  // seq 18: the executor's next mark (13:18) — DPM sat on it until your Resume at 13:21. The clone is at its tree.
  const mark = j.find((e) => e.seq === 18).source
  const r = at(j, 18, [], mark.tree)
  assert.equal(r.state.called, undefined)
  assert.equal(r.next.do, 'commit')
})

test('PR #282 · R5: an adopt of an Update from main stays marked, and the queue merges it', () => {
  const j = journal('pr282.jsonl')
  // As journaled (an unmarked adopt), the green and clean PR waits for you: what happened at 18:00.
  assert.deepEqual(at(j, 62).next, { do: 'wait', why: 'ready' })
  // The same adopt seen as clean (tip with only origin/main merged in, what the engine checks now): merge.
  const clean = j.map((e) => (e.kind === 'command' && e.cmd === 'adopt' ? { ...e, clean: true } : e))
  assert.equal(at(clean, 62).state.unmarked, false)
  assert.deepEqual(at(clean, 62).next, { do: 'merge' })
  // And an unmarked one goes through on your Merge.
  assert.deepEqual(at(j, 62, [{ by: 'you', kind: 'command', cmd: 'merge' }]).next, { do: 'merge' })
})

test('PR #288 · R4: merged on the forge ends the delivery, whatever it called you for', () => {
  const j = journal('pr288.jsonl')
  // seq 14: called external (114c127 pushed from outside); seq 15: the forge says merged
  assert.equal(at(j, 15).state.called?.why, 'external')
  assert.deepEqual(at(j, 15).next, { do: 'reset' }, 'no Resume needed: the call is moot once merged')
  // The reset step now always lands (the clone keeps what differs): the delivery ends merged.
  const st = at(j, 15).state
  const done = at(j, 15, [
    { by: 'dpm', kind: 'step', step: st.lastStep + 1, what: 'reset', key: `gurt:1:${st.lastStep + 1}` },
    { by: 'dpm', kind: 'reset', step: st.lastStep + 1, commit: '1b14497f79b0fb48154258c9db3618273d5abf92' }
  ])
  assert.deepEqual(done.next, { do: 'end', why: 'merged' })
})

test('PR #288, delivery 2 · R8: what the merge left (reviewed in delivery 1) is a start; the picker work commits', () => {
  const one = journal('pr288.jsonl')
  const two = journal('pr288-next.jsonl')
  // As journaled by 0.23.3: no carry, so the picker mark (based on the clone the merge left) is uncovered.
  const pickers = two.find((e) => e.kind === 'source').source
  assert.deepEqual(at(two, 5, [], pickers.tree).next, { do: 'wait', why: 'called' })
  // The engine of 0.23.4 journals the carry it reads from delivery 1 (its reset says the clone kept changes;
  // delivery 1's last mark is what the clone held, reviewed): the call is decided again, and the chain starts there.
  const reset = one.filter((e) => e.kind === 'reset').at(-1)
  assert.match(reset.comment, /changes beyond the merge/)
  const lastMark = m.fold(one).sources.filter((x) => x.kind === 'mark').at(-1)
  assert.equal(lastMark.tree, pickers.baseTree)
  const r = at(two, 5, [{ by: 'dpm', kind: 'carry', tree: lastMark.tree, covered: true }], pickers.tree)
  assert.equal(r.state.called, undefined)
  assert.equal(r.state.unmarked, false, 'reviewed: the queue may merge it')
  assert.equal(r.next.do, 'commit')
  assert.deepEqual(r.next.chain, [pickers.id])
})
