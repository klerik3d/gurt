// Duplicating a session copies its configuration into a fresh draft.
//
// What matters is the split: everything the *user* chose comes along (role,
// env, repos, agent, MCP/git/auto-allow, config picks, first prompt), and
// nothing runtime-derived does — the copy is a draft, unqueued and container-
// less, whatever state the source is in, and the two share no mutable state.
//
// No docker and no agent: every session here stays a draft or is only enqueued.
//
//   node scripts/session-duplicate.test.mjs
import { test, after } from 'node:test'
import { bundle } from './lib/bundle.mjs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// GURT_ROOT must be set before the store module loads (read at import time).
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-dup-'))
process.env.GURT_ROOT = GURT_ROOT

const outfile = path.join(os.tmpdir(), `gurt-dup-${process.pid}.mjs`)
const S = (rel) => JSON.stringify(path.join(ROOT, rel))

await bundle({
  stdin: {
    contents: `export { createKernel } from ${S('src/main/kernel.ts')}`,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  outfile
})

const { createKernel } = await import(pathToFileURL(outfile).href)

after(() => {
  fs.rmSync(outfile, { force: true })
  fs.rmSync(GURT_ROOT, { recursive: true, force: true })
})

const ws = 'w'
const task = 't'
fs.mkdirSync(path.join(GURT_ROOT, ws, task), { recursive: true })
fs.writeFileSync(
  path.join(GURT_ROOT, ws, 'workspace.json'),
  JSON.stringify({
    repos: [
      { name: 'alpha', url: 'https://github.com/o/alpha.git' },
      { name: 'beta', url: 'https://github.com/o/beta.git' }
    ],
    envs: [{ name: 'dev', image: 'x', repo: 'alpha' }]
  })
)
fs.writeFileSync(path.join(GURT_ROOT, ws, task, 'task.json'), JSON.stringify({}))
fs.writeFileSync(path.join(GURT_ROOT, ws, 'agents.json'), JSON.stringify({}))

const kernel = createKernel()
const ref = { workspace: ws, task, env: 'dev' }

let source
let copy

// --- every configured field rides along ---
test('the copy carries every configured field', () => {
  source = kernel.sessions.createSession(
    ref,
    ['alpha'],
    'a1',
    'fix the login bug',
    'draft',
    [{ id: 'github', mode: 'read-only' }],
    false,
    { model: 'opus' },
    'executor',
    undefined,
    undefined,
    { alpha: 'write' }
  )
  kernel.sessions.renameSession(source.id, 'login')

  copy = kernel.sessions.duplicateSession(source.id)
  assert.notEqual(copy.id, source.id, 'the copy is its own session')
  assert.equal(copy.state, 'draft', 'the copy is a draft')
  assert.equal(copy.title, 'login (copy)', 'the copy is named after its source')
  assert.equal(copy.startPrompt, 'fix the login bug')
  assert.equal(copy.env, 'dev')
  assert.deepEqual(copy.repos, ['alpha'])
  assert.deepEqual(copy.repoModes, { alpha: 'write' }, 'the mount modes come along')
  assert.equal(copy.agent, 'a1')
  assert.equal(copy.role, 'executor')
  assert.equal(copy.autoAllow, false)
  assert.deepEqual(copy.mcp, [{ id: 'github', mode: 'read-only' }])
  assert.deepEqual(copy.configValues, { model: 'opus' })
  assert.equal(copy.workspace, ws)
  assert.equal(copy.task, task)
})

// --- nothing is shared: editing one must not reach the other ---
test('the two sessions share no mutable state', () => {
  kernel.sessions.editDraft(copy.id, { repos: ['beta'], startPrompt: 'other' })
  const after = kernel.sessions.snapshot(source.id).info
  assert.deepEqual(after.repos, ['alpha'], 'the source keeps its own repos')
  assert.equal(after.startPrompt, 'fix the login bug', 'the source keeps its own prompt')
})

// --- runtime state is never copied ---
test('the copy takes no container and no queue slot', () => {
  kernel.sessions.patchContainer(source.id, {
    status: 'running',
    id: 'container-a',
    remoteWorkspaceFolder: '/app',
    repos: ['alpha']
  })
  // Enqueuing a session whose repo is free starts it right away, so this reads
  // as `starting` — the state the copy matters most in (a misconfigured session
  // is usually caught after it went up). Everything below is synchronous, so
  // the in-flight start cannot move the state under the assertions.
  kernel.sessions.enqueue(source.id)
  const liveState = kernel.sessions.snapshot(source.id).info.state
  assert.notEqual(liveState, 'draft', 'the source has left draft')

  const second = kernel.sessions.duplicateSession(source.id)
  assert.equal(second.state, 'draft', 'a live session copies into a draft')
  assert.equal(second.queuedAt, undefined, 'the copy takes no queue slot')
  assert.equal(second.container, undefined, 'the copy owns no container')
  const sourceNow = kernel.sessions.snapshot(source.id).info
  assert.equal(sourceNow.state, liveState, 'the source is left exactly as it was')
  assert.equal(sourceNow.container?.id, 'container-a', 'the source keeps its container')
})

// --- a repo-less draft copies too (nothing to validate against) ---
test('multi-repo and repo-less sources copy', () => {
  const bare = kernel.sessions.createSession(ref, [], 'a1', 'later', 'draft')
  const bareCopy = kernel.sessions.duplicateSession(bare.id)
  assert.deepEqual(bareCopy.repos, [], 'a repo-less draft stays repo-less')
  assert.equal(bareCopy.state, 'draft')

  // --- a researcher's several repos survive the role check ---
  const researcher = kernel.sessions.createSession(
    ref,
    ['alpha', 'beta'],
    'a1',
    'read both',
    'draft',
    [],
    true,
    {},
    'researcher'
  )
  const researcherCopy = kernel.sessions.duplicateSession(researcher.id)
  assert.deepEqual(researcherCopy.repos, ['alpha', 'beta'], 'multi-repo copies whole')
  assert.equal(researcherCopy.role, 'researcher')
})

test('an unknown id is rejected, not silently ignored', () => {
  assert.throws(
    () => kernel.sessions.duplicateSession('nope'),
    /unknown session/,
    'an unknown id is rejected, not silently ignored'
  )
})

// --- the draft's Config tab: picks land on the stored ones; another client drops them ---
test('a draft config pick keeps the picks before it; another client starts from its own defaults', () => {
  const d = kernel.sessions.createSession(ref, ['alpha'], 'a1', '', 'draft', [], true, {}, 'executor')
  // Two quick picks, each sending only its own option: the second does not undo the first.
  kernel.sessions.editDraft(d.id, { configPicks: { model: 'opus' } })
  kernel.sessions.editDraft(d.id, { configPicks: { effort: 'high' } })
  assert.deepEqual(kernel.sessions.snapshot(d.id).info.configValues, { model: 'opus', effort: 'high' })
  kernel.sessions.editDraft(d.id, { configPicks: { model: 'sonnet' } })
  assert.deepEqual(kernel.sessions.snapshot(d.id).info.configValues, { model: 'sonnet', effort: 'high' })
  // The same client again changes nothing.
  kernel.sessions.editDraft(d.id, { agent: 'a1' })
  assert.deepEqual(kernel.sessions.snapshot(d.id).info.configValues, { model: 'sonnet', effort: 'high' })
  // Another client: the old one's model and effort are not carried onto it.
  kernel.sessions.editDraft(d.id, { agent: 'a2' })
  assert.equal(kernel.sessions.snapshot(d.id).info.configValues, undefined)
  // A whole set given with the client (update_session) is the new client's.
  kernel.sessions.editDraft(d.id, { agent: 'a1', configValues: { model: 'opus' } })
  assert.deepEqual(kernel.sessions.snapshot(d.id).info.configValues, { model: 'opus' })
})

// --- the ACP version pick (inert until ACP v2 stage 2): a draft's, carried by copies ---
test('the ACP version: editable while a draft, absent means 1, copies carry it', async () => {
  const d = kernel.sessions.createSession(ref, ['alpha'], 'a1', '', 'draft', [], true, {}, 'executor')
  assert.equal(kernel.sessions.snapshot(d.id).info.acpVersion, undefined, 'absent = v1')
  await kernel.editDraft(d.id, { acpVersion: 2 })
  assert.equal(kernel.sessions.snapshot(d.id).info.acpVersion, 2)
  const dup = kernel.sessions.duplicateSession(d.id)
  assert.equal(kernel.sessions.snapshot(dup.id).info.acpVersion, 2, 'the copy carries the pick')
  // Back to v1 drops the field rather than storing a 1.
  await kernel.editDraft(d.id, { acpVersion: 1 })
  assert.equal('acpVersion' in kernel.sessions.snapshot(d.id).info, false)
  assert.equal(kernel.sessions.snapshot(dup.id).info.acpVersion, 2, 'the copy keeps its own')
  // The IPC boundary refuses anything else.
  await assert.rejects(kernel.editDraft(d.id, { acpVersion: 3 }), /unknown ACP version/)
  const v1copy = kernel.sessions.duplicateSession(d.id)
  assert.equal('acpVersion' in kernel.sessions.snapshot(v1copy.id).info, false, 'a v1 source copies as v1')
})
