// AIM step 1, part 1 (docs/requirements-invocations.md): the pure core —
// cause/actor factories and key parsing, the event envelope against its JSON
// Schema, and the journal's storage (append, month files, prune, torn lines).
//
//   node --test scripts/aim-core.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { bundle } from './lib/bundle.mjs'
import { validate } from './lib/mini-schema.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const S = (rel) => JSON.stringify(path.join(ROOT, rel))
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-aim-core-'))
process.env.GURT_ROOT = GURT_ROOT
const outfile = path.join(os.tmpdir(), `gurt-aim-core-${process.pid}.mjs`)
await bundle({
  stdin: {
    contents:
      `export * from ${S('src/shared/aim/index.ts')}\n` +
      `export { stepKey } from ${S('src/rpm/core/keys.ts')}\n` +
      `export { appendLedger, readLedger, pruneLedger, ledgerInvocationFloor, validateName, removeWorkspaceDir } from ${S('src/main/store.ts')}\n` +
      `export { createLedger } from ${S('src/main/aim/ledger.ts')}`,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  outfile
})
const m = await import(pathToFileURL(outfile).href)
const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/shared/aim/ledger.v1.schema.json'), 'utf8'))

after(() => {
  fs.rmSync(outfile, { force: true })
  fs.rmSync(GURT_ROOT, { recursive: true, force: true })
})

test('1: an RPM key with ":" in the executor id parses from the end', () => {
  const key = m.stepKey('ex:1', 3, 7)
  assert.deepEqual(m.rpmCause(key), { correlation: 'rpm:ex:1#3', step: 'ex:1:3:7' })
  assert.deepEqual(m.rpmActor(key), { kind: 'process', id: 'rpm', instance: 'ex:1#3' })
})

test('2: a DPM key', () => {
  assert.deepEqual(m.dpmCause('w', 't', 'web:2:5'), { correlation: 'dpm:w/t/web#2', step: 'web:2:5' })
  assert.deepEqual(m.dpmActor('w', 't', 'web:2:5'), { kind: 'process', id: 'dpm', instance: 'w/t/web#2' })
})

test('3: an unparsable key never throws, and says so once', () => {
  const seen = []
  assert.deepEqual(m.rpmCause('garbage', (k) => seen.push(k)), { correlation: 'rpm:?', step: 'garbage' })
  assert.deepEqual(seen, ['garbage'])
  assert.equal(m.dpmCause('w', 't', 'nope').correlation, 'dpm:?')
  assert.equal(m.parseRpmKey('nope'), undefined)
  assert.equal(m.parseDpmKey('a:b:c'), undefined)
})

test('4: the other cause formats', () => {
  assert.deepEqual(m.userCause('s1'), { correlation: 'session:s1' })
  assert.deepEqual(m.watcherCause('w', 't', 'wake:X'), { correlation: 'watcher:w/t', step: 'wake:X' })
  assert.deepEqual(m.watcherCause('w', 't'), { correlation: 'watcher:w/t' })
  assert.deepEqual(m.proactiveCause('w', 'triage'), { correlation: 'proactive:w/triage' })
  assert.deepEqual(m.watcherActor('w', 't'), { kind: 'process', id: 'watchers', instance: 'w/t' })
  assert.deepEqual(m.proactiveActor('w', 'triage'), { kind: 'process', id: 'proactive', instance: 'w/triage' })
  assert.deepEqual(m.USER, { kind: 'user' })
  assert.deepEqual(m.UNKNOWN, { kind: 'unknown' })
})

const subject = { session: 's1', workspace: 'w', task: 't', invocation: 'inv:s1:1', turn: 'inv:s1:1/1' }
/** @type {(type: any, data: any) => any} */
const sample = (type, data) =>
  m.aimEvent(type, { actor: m.USER, cause: m.userCause('s1'), subject, data, id: 'id-1', now: () => Date.UTC(2026, 0, 2) })
const SAMPLES = [
  ['session.started', { role: 'executor', agent: 'a1', kind: 'claude-code' }],
  ['invocation.submitted', { role: 'executor', agent: 'a1', kind: 'claude-code', via: 'user', logicalTurn: 's1:1' }],
  ['invocation.continued', { kind: 'continue', via: 'limit-continue' }],
  ['invocation.dropped', { reason: 'user-typed', via: 'limit-continue' }],
  ['turn.started', { kind: 'initial', n: 1 }],
  ['turn.ended', { kind: 'nudge', n: 2, ms: 12, outcome: 'ok', stopReason: 'end_turn', ctx: 5, cost: 0.1, currency: 'USD' }],
  ['invocation.ended', { outcome: 'no_changes', turns: 2, logicalTurn: 's1:1' }]
]

test('5: one valid event of each of the 7 types passes the schema', () => {
  assert.equal(SAMPLES.length, 7)
  for (const [type, data] of SAMPLES) assert.deepEqual(validate(schema, sample(type, data)), [], String(type))
  assert.deepEqual(validate(schema, { ...sample(SAMPLES[0][0], SAMPLES[0][1]), legacy: true }), [])
})

test('6: a stray data field and a missing subject.session are reported with their path', () => {
  const extra = sample('turn.started', { kind: 'initial', n: 1, text: 'secret' })
  const e1 = validate(schema, extra)
  assert.ok(e1.length > 0 && e1.some((e) => e.includes('data.text')), e1.join('\n'))
  const bad = sample('turn.started', { kind: 'initial', n: 1 })
  delete bad.subject.session
  const e2 = validate(schema, { ...bad, subject: { workspace: 'w', task: 't' } })
  assert.ok(e2.some((e) => e.includes('subject.session')), e2.join('\n'))
})

test('7: the journal files — months, prune, torn line, session filter', async () => {
  const at = (iso, session, type = 'turn.started') =>
    m.aimEvent(type, { actor: m.USER, cause: m.userCause(session), subject: { session, workspace: 'w', task: 't' }, data: { kind: 'initial', n: 1 }, now: () => Date.parse(iso) })
  const now = Date.parse('2026-12-17T00:00:00Z')
  const old = at('2026-08-01T10:00:00Z', 'a') // wholly older than 63 days
  const nov = at('2026-11-30T23:59:59Z', 'a')
  const dec = at('2026-12-01T00:00:01Z', 'b')
  await m.appendLedger([old, nov, dec])
  const dir = path.join(GURT_ROOT, 'ledger')
  assert.deepEqual(fs.readdirSync(dir).sort(), ['2026-08.jsonl', '2026-11.jsonl', '2026-12.jsonl'])
  // A torn last line, as after a crash mid-append.
  fs.appendFileSync(path.join(dir, '2026-12.jsonl'), '{"v":1,"id":"x","ts":"2026-12-0')
  await m.pruneLedger(63 * 86_400_000, now)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['2026-11.jsonl', '2026-12.jsonl'], 'the old month is gone')
  const all = await m.readLedger({})
  assert.deepEqual(all.map((e) => e.id), [nov.id, dec.id], 'the torn line is skipped')
  assert.deepEqual((await m.readLedger({ session: 'b' })).map((e) => e.id), [dec.id])
  assert.deepEqual((await m.readLedger({ sinceMs: Date.parse('2026-12-01T00:00:00Z') })).map((e) => e.id), [dec.id])
})

test('the writer never rejects, redacts the stop reason, and prunes at start', async () => {
  const led = m.createLedger({ now: () => Date.parse('2026-12-17T00:00:00Z') })
  await led.ready
  const ev = m.aimEvent('turn.ended', {
    actor: m.USER, cause: m.userCause('s'), subject: { session: 's', workspace: 'w', task: 't' },
    data: { kind: 'initial', n: 1, ms: 1, outcome: 'ok', stopReason: 'see https://u:pw@host/x' }, now: () => Date.parse('2026-12-17T00:00:00Z')
  })
  await led.write(ev)
  const back = (await led.read({ session: 's' })).at(-1)
  assert.equal(back.data.stopReason, 'see https://[redacted]@host/x')
  // A journal directory that cannot be created: the write resolves anyway.
  fs.rmSync(path.join(GURT_ROOT, 'ledger'), { recursive: true, force: true })
  fs.writeFileSync(path.join(GURT_ROOT, 'ledger'), 'not a directory')
  await led.write(ev)
  fs.rmSync(path.join(GURT_ROOT, 'ledger'), { force: true })
})

test('an append after a torn last line keeps the new event; reads are by timestamp', async () => {
  const dir = path.join(GURT_ROOT, 'ledger')
  const file = path.join(dir, '2026-12.jsonl')
  const mk = (iso, session) =>
    m.aimEvent('turn.started', { actor: m.USER, cause: m.userCause(session), subject: { session, workspace: 'w', task: 't', invocation: `inv:${session}:7` }, data: { kind: 'initial', n: 1 }, now: () => Date.parse(iso) })
  fs.mkdirSync(dir, { recursive: true })
  fs.appendFileSync(file, '{"v":1,')
  const late = mk('2026-12-10T10:02:00Z', 'torn')
  const early = mk('2026-12-10T10:01:00Z', 'torn')
  await m.appendLedger([late])
  await m.appendLedger([early]) // the clock went back
  const got = (await m.readLedger({ session: 'torn' })).map((e) => e.id)
  assert.deepEqual(got, [early.id, late.id], 'both survive, oldest stamp first')
  assert.equal((await m.ledgerInvocationFloor()).get('torn'), 7, 'the highest number the journal holds')
})

test('the journal directory is not a workspace name, and an old one of that name is never removed', async () => {
  assert.throws(() => m.validateName('workspace', 'ledger'), /reserved/)
  assert.throws(() => m.validateName('workspace', 'Ledger'), /reserved/)
  await assert.rejects(m.removeWorkspaceDir('ledger'), /invocation journal/)
  assert.ok(fs.existsSync(path.join(GURT_ROOT, 'ledger')), 'the journal is still there')
})
