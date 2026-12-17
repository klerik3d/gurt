// `addCredential` / `deleteCredential` (src/main/credentials.ts): one entry
// stored or removed on the save chain — what a settings form calls when a
// credential is created where it is linked, rather than in Credentials first,
// and to take back one it created and abandoned. Pure fs, no electron: the real
// TypeScript bundled with esbuild, plaintext store.
//
//   node scripts/add-credential.test.mjs
import { test, after } from 'node:test'
import { bundle } from './lib/bundle.mjs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(os.tmpdir(), `gurt-add-credential-${process.pid}.mjs`)
const S = (rel) => JSON.stringify(path.join(ROOT, rel))

// gurtRoot is read from GURT_ROOT at module load — set it before the import.
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-add-credential-'))
process.env.GURT_ROOT = GURT_ROOT
process.env.GURT_FORCE_PLAINTEXT = '1'

await bundle({
  stdin: {
    contents: `
      export {
        addCredential, deleteCredential, setCredentials, listCredentials, getCredentials
      } from ${S('src/main/credentials.ts')}
    `,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  external: ['electron'],
  outfile
})

const m = await import(pathToFileURL(outfile).href)

after(() => {
  fs.rmSync(outfile, { force: true })
  fs.rmSync(GURT_ROOT, { recursive: true, force: true })
})

const entry = (over = {}) => ({
  id: 'a1',
  label: 'claude key',
  kind: 'agent-token',
  hosts: [],
  data: { secret: 'sk-ant-real' },
  ...over
})

test('appends one entry and keeps every other one', async () => {
  await m.setCredentials({ credentials: [entry({ id: 'kept', label: 'kept', data: { secret: 'sk-kept' } })] })
  await m.addCredential(entry())
  const ids = (await m.listCredentials()).map((c) => c.id)
  assert.deepEqual(ids, ['kept', 'a1'])
  assert.equal((await m.listCredentials()).find((c) => c.id === 'a1').data.secret, 'sk-ant-real')
})

test('concurrent adds both land — no whole-file last-write-wins', async () => {
  await Promise.all([m.addCredential(entry({ id: 'p1' })), m.addCredential(entry({ id: 'p2' }))])
  const ids = (await m.listCredentials()).map((c) => c.id)
  assert.ok(ids.includes('p1') && ids.includes('p2'))
})

test('refuses an existing id — create, not update', async () => {
  await assert.rejects(m.addCredential(entry({ data: { secret: 'sk-other' } })), /already exists/)
  assert.equal((await m.listCredentials()).find((c) => c.id === 'a1').data.secret, 'sk-ant-real')
})

test('refuses a served mask as the secret', async () => {
  const masked = (await m.getCredentials()).credentials.find((c) => c.id === 'a1').data.secret
  await assert.rejects(m.addCredential(entry({ id: 'm1', data: { secret: masked } })), /masked placeholder/)
})

test('refuses kinds that are not typed in, and an empty name', async () => {
  for (const kind of ['oauth', 'remote-identity', 'git-app'])
    await assert.rejects(m.addCredential(entry({ id: `k-${kind}`, kind })), /cannot be created here/)
  await assert.rejects(m.addCredential(entry({ id: 'n1', label: '  ' })), /name must not be empty/)
})

test('a non-git kind never keeps hosts', async () => {
  await m.addCredential(entry({ id: 'h1', kind: 'mcp-token', hosts: ['github.com'] }))
  assert.deepEqual((await m.listCredentials()).find((c) => c.id === 'h1').hosts, [])
})

test('an mcp-token secret goes through the header check', async () => {
  await assert.rejects(
    m.addCredential(entry({ id: 'bad', kind: 'mcp-token', data: { secret: 'sk\nX-Injected: yes' } })),
    /newline/
  )
  assert.ok(!(await m.listCredentials()).some((c) => c.id === 'bad'))
})

test('a git-token is verified before anything is stored', async () => {
  // No forge provider matches this host, so verification refuses it outright —
  // the same rule setCredentials applies (§3.2).
  await assert.rejects(
    m.addCredential(entry({ id: 'g1', kind: 'git-token', hosts: ['git.example.invalid'], data: { secret: 'tok' } })),
    /no forge provider matches/
  )
  assert.ok(!(await m.listCredentials()).some((c) => c.id === 'g1'))
})

test('deleteCredential removes one entry and leaves the rest', async () => {
  await m.addCredential(entry({ id: 'd1' }))
  const before = (await m.listCredentials()).map((c) => c.id)
  await m.deleteCredential('d1')
  assert.deepEqual((await m.listCredentials()).map((c) => c.id), before.filter((id) => id !== 'd1'))
  await m.deleteCredential('d1') // already gone: a no-op, not an error
})

test('a delete queued with an add keeps the add — no stale snapshot', async () => {
  await m.addCredential(entry({ id: 'd2' }))
  await Promise.all([m.deleteCredential('d2'), m.addCredential(entry({ id: 'd3' }))])
  const ids = (await m.listCredentials()).map((c) => c.id)
  assert.ok(!ids.includes('d2') && ids.includes('d3'))
})
