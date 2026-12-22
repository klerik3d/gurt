// Agent events (docs/requirements-agent-events.md §5), the log (§12 item 3):
// ids across a restart, a torn last line dropped (and the next append on a
// fresh line), retention that keeps the newest file, dedupe per (topic, ref),
// a registered secret never reaching the file, and `.events` never a scope.
//
//   node scripts/agent-events-log.test.mjs
import { test, after } from 'node:test'
import { bundle } from './lib/bundle.mjs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-events-log-'))
process.env.GURT_ROOT = GURT_ROOT
const outfile = path.join(os.tmpdir(), `gurt-events-log-${process.pid}.mjs`)
const S = (rel) => JSON.stringify(path.join(ROOT, rel))

await bundle({
  stdin: {
    contents:
      `export { createAgentEventLog } from ${S('src/main/agentEvents.ts')}\n` +
      `export { createBus } from ${S('src/main/bus.ts')}\n` +
      `export { addSecrets } from ${S('src/main/redact.ts')}\n` +
      `export { validateNewTaskName, listTasks, createTask, addEventTopic } from ${S('src/main/store.ts')}`,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  outfile
})
const m = await import(pathToFileURL(outfile).href)
after(() => {
  fs.rmSync(outfile, { force: true })
  fs.rmSync(GURT_ROOT, { recursive: true, force: true })
})

const DAY = 86_400_000
let wsN = 0
/** A fresh workspace with two registry topics. */
async function workspace() {
  const ws = `w${++wsN}`
  fs.mkdirSync(path.join(GURT_ROOT, ws), { recursive: true })
  fs.writeFileSync(path.join(GURT_ROOT, ws, 'workspace.json'), JSON.stringify({ repos: [], envs: [] }))
  await m.addEventTopic(ws, { id: 'slack-dm', label: 'Slack DM', description: 'A direct message.' })
  await m.addEventTopic(ws, { id: 'slack-mention', label: 'Slack mention', description: 'An @-mention.' })
  return ws
}
const dir = (ws) => path.join(GURT_ROOT, ws, '.events')
const files = (ws) => (fs.existsSync(dir(ws)) ? fs.readdirSync(dir(ws)).sort() : [])
async function open(ws, now) {
  const bus = m.createBus()
  const seen = []
  bus.on('agent.event', (e) => seen.push(e))
  const log = m.createAgentEventLog({ bus, ...(now ? { now } : {}) })
  await log.load([ws])
  return { log, seen }
}
const gurt = { kind: 'gurt' }
const emit = (log, ws, topic, text, refs) => log.emit(ws, { topic, from: gurt, text, ...(refs ? { refs } : {}) })

test('ids are a sequence that survives a restart; the head follows', async () => {
  const ws = await workspace()
  const a = await open(ws)
  assert.equal(a.log.head(ws), '0', 'an empty log')
  assert.deepEqual(await emit(a.log, ws, 'slack-dm', 'one'), { id: '1' })
  assert.deepEqual(await emit(a.log, ws, 'session.finished', 'two'), { id: '2' }, 'built-ins share the sequence')
  assert.deepEqual(a.seen.map((e) => [e.id, e.topic]), [['1', 'slack-dm'], ['2', 'session.finished']], 'the bus hears id and topic, no text')
  assert.ok(!('text' in a.seen[0]))
  const b = await open(ws)
  assert.equal(b.log.head(ws), '2')
  assert.deepEqual(await emit(b.log, ws, 'slack-dm', 'three'), { id: '3' }, 'never reused after a restart')
  assert.deepEqual(b.log.list(ws).map((e) => e.text), ['one', 'two', 'three'])
  assert.deepEqual(b.log.list(ws, { since: '1', upTo: '2' }).map((e) => e.id), ['2'])
  assert.deepEqual(b.log.list(ws, { topics: ['slack-dm'], newestFirst: true }).map((e) => e.id), ['3', '1'])
  await assert.rejects(() => emit(b.log, ws, 'nope', 'x'), /no event topic "nope"/)
  await assert.rejects(() => emit(b.log, ws, 'slack-dm', '   '), /needs text/)
})

test('a torn last line is dropped, and the next event starts on a fresh line', async () => {
  const ws = await workspace()
  const a = await open(ws)
  await emit(a.log, ws, 'slack-dm', 'kept')
  const file = path.join(dir(ws), files(ws)[0])
  fs.appendFileSync(file, '{"id":"2","topic":"slack-dm","at":"2026-')
  const b = await open(ws)
  assert.equal(b.log.head(ws), '1', 'the torn line is not an event')
  assert.deepEqual(await emit(b.log, ws, 'slack-dm', 'after'), { id: '2' })
  const c = await open(ws)
  assert.deepEqual(c.log.list(ws).map((e) => [e.id, e.text]), [['1', 'kept'], ['2', 'after']], 'not glued to the torn line')
})

test('retention: 7 days, pruned at load and on demand — never the newest file', async () => {
  const ws = await workspace()
  fs.mkdirSync(dir(ws), { recursive: true })
  const line = (id, at) => JSON.stringify({ id: String(id), topic: 'slack-dm', at, from: gurt, text: `t${id}`, refs: [`slack:C1/${id}`] }) + '\n'
  const now = Date.parse('2026-12-21T12:00:00Z')
  fs.writeFileSync(path.join(dir(ws), '2026-12-01.jsonl'), line(1, '2026-12-01T10:00:00.000Z'))
  fs.writeFileSync(path.join(dir(ws), '2026-12-02.jsonl'), line(2, '2026-12-02T10:00:00.000Z'))
  const { log } = await open(ws, () => now)
  assert.deepEqual(files(ws), ['2026-12-02.jsonl'], 'everything older than 7 days goes, except the newest file')
  assert.equal(log.head(ws), '2', 'so ids never go backwards')
  assert.deepEqual(await emit(log, ws, 'slack-dm', 'today', ['slack:C1/1']), { id: '3' }, 'a pruned event\'s ref is forgotten')
  assert.deepEqual(await emit(log, ws, 'slack-dm', 'again', ['slack:C1/2']), { duplicate: true }, 'a kept one is not')
  await log.prune(now + 30 * DAY)
  assert.deepEqual(files(ws), ['2026-12-21.jsonl'], 'the newest file stays however old it gets')
  assert.equal(log.head(ws), '3')
})

test('dedupe per (topic, ref): partly seen → new refs only; all seen → duplicate; other topic; no refs', async () => {
  const ws = await workspace()
  const { log } = await open(ws)
  assert.deepEqual(await emit(log, ws, 'slack-dm', 'a', ['slack:C1/1', 'slack:C1/2']), { id: '1' })
  assert.deepEqual(await emit(log, ws, 'slack-dm', 'b', ['slack:C1/2', 'slack:C1/3']), { id: '2' })
  assert.deepEqual(log.list(ws).at(-1).refs, ['slack:C1/3'], 'seen refs are dropped silently, the rest appended')
  assert.deepEqual(await emit(log, ws, 'slack-dm', 'c', ['slack:C1/1', 'slack:C1/3']), { duplicate: true }, 'all seen: nothing appended')
  assert.equal(log.head(ws), '2')
  assert.deepEqual(await emit(log, ws, 'slack-mention', 'd', ['slack:C1/1']), { id: '3' }, 'another topic: appended')
  assert.deepEqual(await emit(log, ws, 'slack-dm', 'e'), { id: '4' })
  assert.deepEqual(await emit(log, ws, 'slack-dm', 'e'), { id: '5' }, 'no refs: never deduped')
  const fresh = await open(ws)
  assert.deepEqual(await emit(fresh.log, ws, 'slack-dm', 'f', ['slack:C1/2']), { duplicate: true }, 'the index is rebuilt at load')
  await assert.rejects(() => emit(log, ws, 'slack-dm', 'g', ['not a ref']), /is not a ref/)
  await assert.rejects(() => emit(log, ws, 'slack-dm', 'g', Array.from({ length: 21 }, (_, i) => `x:${i}`)), /at most 20/)
})

test('a registered secret never reaches the file, in text or refs', async () => {
  const ws = await workspace()
  const secret = 'xoxb-1234567890-SECRETVALUE'
  m.addSecrets([secret])
  const { log } = await open(ws)
  await emit(log, ws, 'slack-dm', `token is ${secret}, url https://u:p4ss@host/x`, [`slack:${secret}`])
  const raw = fs.readFileSync(path.join(dir(ws), files(ws)[0]), 'utf8')
  assert.ok(!raw.includes(secret), 'redacted before it is written')
  assert.ok(!raw.includes('p4ss'), 'URL credentials too')
  assert.match(raw, /\[redacted\]/)
})

test('`.events` is never a scope: refused as a name, skipped by the listing', async () => {
  const ws = await workspace()
  const { log } = await open(ws)
  await emit(log, ws, 'slack-dm', 'x')
  assert.ok(fs.existsSync(dir(ws)))
  assert.throws(() => m.validateNewTaskName(ws, '.events'), /No part of a scope name may start with "\."/)
  await m.createTask(ws, 'real')
  assert.deepEqual(await m.listTasks(ws), ['real'], 'the log directory is not listed as a scope')
})
