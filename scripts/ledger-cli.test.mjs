// scripts/ledger.mjs: a fixture journal → the expected lines (docs/requirements-invocations.md).
//
//   node --test scripts/ledger-cli.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { formatEvent, parseSince, readEvents } from './ledger.mjs'

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ledger.mjs')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-ledger-cli-'))
after(() => fs.rmSync(root, { recursive: true, force: true }))

const ev = (ts, type, session, invocation, turn, actor, cause, data, legacy) => ({
  v: 1, id: `${ts}-${type}`, ts, type, actor, cause,
  subject: { session, workspace: 'w', task: 't', ...(invocation ? { invocation } : {}), ...(turn ? { turn } : {}) },
  data, ...(legacy ? { legacy: true } : {})
})
const DPM = { kind: 'process', id: 'dpm', instance: 'w/t/web#2' }
const DC = { correlation: 'dpm:w/t/web#2', step: 'web:2:5' }
const USER = { kind: 'user' }
const lines = [
  ev('2026-11-30T10:00:00.000Z', 'invocation.submitted', 's0', 'inv:s0:1', undefined, USER, { correlation: 'session:s0' }, { role: 'executor', agent: 'a1', kind: 'k', via: 'user' }),
  ev('2026-12-01T10:00:00.000Z', 'invocation.submitted', 's1', 'inv:s1:1', undefined, DPM, DC, { role: 'executor', agent: 'a1', kind: 'k', via: 'dpm' }),
  ev('2026-12-01T10:00:01.000Z', 'turn.started', 's1', 'inv:s1:1', 'inv:s1:1/1', DPM, DC, { kind: 'initial', n: 1 }),
  ev('2026-12-01T10:00:09.000Z', 'turn.ended', 's1', 'inv:s1:1', 'inv:s1:1/1', DPM, DC, { kind: 'initial', n: 1, ms: 8000, outcome: 'ok' }),
  ev('2026-12-01T10:00:10.000Z', 'invocation.ended', 's1', 'inv:s1:1', undefined, DPM, DC, { outcome: 'changes', turns: 1, logicalTurn: 's1:1' }),
  ev('2026-12-02T10:00:00.000Z', 'invocation.submitted', 's2', 'inv:s2:1', undefined, { kind: 'unknown' }, { correlation: 'session:s2' }, { role: 'executor', agent: 'a1', kind: 'k', via: 'user' }, true)
]
fs.mkdirSync(path.join(root, 'ledger'))
fs.writeFileSync(path.join(root, 'ledger', '2026-11.jsonl'), JSON.stringify(lines[0]) + '\n')
fs.writeFileSync(path.join(root, 'ledger', '2026-12.jsonl'), lines.slice(1).map((l) => JSON.stringify(l)).join('\n') + '\n{"v":1,"ts":"2026-12-0')
const run = (...args) => execFileSync(process.execPath, [CLI, '--root', root, ...args], { encoding: 'utf8' }).trimEnd().split('\n')

test('a line per event: ts, type, session, invocation#turn, actor, correlation, step, data', () => {
  assert.equal(
    formatEvent(lines[2]),
    '2026-12-01T10:00:01.000Z  turn.started  s1  inv:s1:1#1  dpm(w/t/web#2)  dpm:w/t/web#2  web:2:5  kind=initial n=1'
  )
  assert.equal(
    formatEvent(lines[5]),
    '2026-12-02T10:00:00.000Z  invocation.submitted  s2  inv:s2:1  unknown*  session:s2  -  role=executor agent=a1 kind=k via=user'
  )
})

test('by session: its events in time order; a torn last line is skipped', () => {
  const out = run('--session', 's1')
  assert.equal(out.length, 4)
  assert.deepEqual(out.map((l) => l.split('  ')[1]), ['invocation.submitted', 'turn.started', 'turn.ended', 'invocation.ended'])
  assert.match(out[3], /outcome=changes turns=1 logicalTurn=s1:1$/)
})

test('everything, oldest first, across month files; by invocation', () => {
  assert.equal(run().length, 6)
  assert.deepEqual(run().map((l) => l.split('  ')[2]), ['s0', 's1', 's1', 's1', 's1', 's2'])
  assert.deepEqual(run('--invocation', 'inv:s2:1').length, 1)
})

test('events come out by timestamp even when the file holds them out of order', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-ledger-order-'))
  fs.mkdirSync(path.join(dir, 'ledger'))
  const a = ev('2026-12-05T10:02:00.000Z', 'turn.started', 's', 'inv:s:1', 'inv:s:1/1', USER, { correlation: 'session:s' }, { kind: 'initial', n: 1 })
  const b = ev('2026-12-05T10:01:00.000Z', 'turn.started', 's', 'inv:s:2', 'inv:s:2/1', USER, { correlation: 'session:s' }, { kind: 'initial', n: 1 })
  const c = { ...b, id: 'same-stamp' }
  fs.writeFileSync(path.join(dir, 'ledger', '2026-12.jsonl'), [a, b, c].map((l) => JSON.stringify(l)).join('\n') + '\n')
  assert.deepEqual(readEvents(dir).map((e) => e.id), [b.id, 'same-stamp', a.id], 'stable for equal stamps')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('--since: a duration back from now', () => {
  assert.equal(parseSince('2d'), 2 * 86_400_000)
  assert.equal(parseSince('90m'), 90 * 60_000)
  assert.equal(parseSince('soon'), undefined)
  assert.equal(readEvents(root, { sinceMs: Date.parse('2026-12-01T12:00:00Z') }).length, 1)
  assert.equal(run('--since', '1m').length === 1 && run('--since', '1m')[0] === '', true, 'nothing that recent')
  assert.throws(() => execFileSync(process.execPath, [CLI, '--root', root, '--since', 'soon'], { stdio: 'pipe' }), /not a duration/)
})
