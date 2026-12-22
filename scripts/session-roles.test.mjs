// Session roles (docs/requirements-repo-mounts.md §4, extending
// docs/requirements-session-roles.md), without docker or an agent: what a role
// still decides (its tool set and who it may draft), what it no longer decides
// (mounts, locks, the repo count), and the on-disk migrations that turn a
// pre-roles record into an explicit role and a record of the removed
// `reviewer` role into a researcher that reads its repos, and drop the removed
// review loop's fields and queued messages. The mount modes themselves are
// repo-mounts.test.mjs's.
//
// Container state is staged through `sessions.patchContainer`, the seam the
// container manager writes through — same trick as session-repo-gate.test.mjs,
// so no daemon is needed to make a session a holder.
//
//   node scripts/session-roles.test.mjs
import { test, after } from 'node:test'
import { bundle } from './lib/bundle.mjs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// GURT_ROOT must be set before the store module loads (read at import time).
const GURT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-roles-'))
process.env.GURT_ROOT = GURT_ROOT

const outfile = path.join(os.tmpdir(), `gurt-roles-${process.pid}.mjs`)
const S = (rel) => JSON.stringify(path.join(ROOT, rel))

await bundle({
  stdin: {
    contents:
      `export { createKernel } from ${S('src/main/kernel.ts')}\n` +
      `export { readSessions } from ${S('src/main/store.ts')}\n` +
      `export { sessionRole, repoMode, roleHasTurnContract, roleReadsAdmin, roleWritesAdmin, roleDraftsCrossTask, spawnableRoles, missingRepoReason, SESSION_ROLES, USER_SESSION_ROLES, roleNeedsRepo } from ${S('src/shared/types.ts')}`,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  outfile
})

const m = await import(pathToFileURL(outfile).href)

/** Wait until the session leaves `starting` and report how it settled. */
async function settle(kernel, id) {
  for (let i = 0; i < 200; i++) {
    const snap = kernel.sessions.snapshot(id)
    if (snap && snap.info.state !== 'starting') return snap
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`session ${id} never left "starting"`)
}

const rejects = async (fn, re, label) => {
  await assert.rejects(async () => fn(), re, label)
}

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

const kernel = m.createKernel()
// The boot reconcile drops container records Docker does not confirm; let it
// finish before staging any (see queue-handoff.test.mjs).
await kernel.ready
const ref = { workspace: ws, task, env: 'dev' }
const mk = (repos, role, title, repoModes) => {
  const info = kernel.sessions.createSession(
    ref,
    repos,
    'a1',
    'hi',
    'none',
    [],
    true,
    {},
    role,
    undefined,
    undefined,
    repoModes
  )
  kernel.sessions.renameSession(info.id, title)
  return info
}
const W = (repos) => Object.fromEntries(repos.map((r) => [r, 'write']))
const hold = (id, repos) =>
  kernel.sessions.patchContainer(id, {
    status: 'running',
    id: `container-${id}`,
    remoteWorkspaceFolder: '/app',
    repos
  })

// --- the role predicates: the table of §4 -----------------------------------
test('role table', () => {
  const roles = ['executor', 'researcher', 'inspector', 'operator', 'proactive', 'reviewer', 'watcher']
  assert.deepEqual(m.SESSION_ROLES, roles, 'every role is known')
  assert.deepEqual(
    roles.map((r) => [
      m.roleHasTurnContract(r),
      m.roleReadsAdmin(r),
      m.roleWritesAdmin(r),
      m.spawnableRoles(r),
      m.roleDraftsCrossTask(r)
    ]),
    [
      [true, false, false, [], false],
      [false, false, false, ['executor', 'researcher'], true],
      [false, true, false, ['operator'], true],
      [false, true, true, [], false],
      [true, false, false, [], false],
      [true, false, false, [], false],
      // The watcher is the orchestrator (docs/requirements-agent-events.md §9).
      [true, false, false, ['executor', 'researcher'], true]
    ],
    'complete / admin reads / admin writes / create_session / task per role'
  )
})

// --- the role puts no rule on the repos -------------------------------------
test('any role holds any repos, in any mode', () => {
  for (const role of ['executor', 'researcher', 'inspector', 'operator']) {
    const s = mk(['alpha', 'beta'], role, `multi-${role}`, { alpha: 'write', beta: 'read' })
    assert.deepEqual(s.repos, ['alpha', 'beta'], `${role} may hold several repos`)
    assert.deepEqual(s.repoModes, { alpha: 'write', beta: 'read' }, `${role} keeps the modes it was given`)
  }
  const none = mk([], 'operator', 'op-none')
  assert.deepEqual(none.repos, [], 'and none at all')
})

// --- what a role needs to start ---------------------------------------------
test('start needs: a write repo for an executor, a repo for a researcher, nothing else', () => {
  const need = (role, repos, repoModes) => m.missingRepoReason({ role, repos, repoModes })
  assert.match(need('executor', [], {}), /no repository/)
  assert.match(need('executor', ['alpha'], { alpha: 'read-locked' }), /mounted for write/)
  assert.equal(need('executor', ['alpha', 'beta'], { alpha: 'read', beta: 'write' }), undefined)
  assert.match(need('researcher', [], {}), /no repository/)
  assert.equal(need('researcher', ['alpha'], { alpha: 'read' }), undefined)
  for (const role of ['inspector', 'operator', 'proactive']) assert.equal(need(role, [], {}), undefined, role)
  assert.equal(m.roleNeedsRepo('watcher'), false)
  const e = mk(['alpha'], 'executor', 'E-ro', { alpha: 'read-locked' })
  assert.throws(() => kernel.sessions.run(e.id), /mounted for write/, 'the run gate says why')
  assert.throws(() => kernel.sessions.enqueue(e.id), /mounted for write/, 'and so does the queue')
})

// --- no session carries a native-git toggle any more (§10.2) ----------------
test('no role carries a git-access flag', () => {
  // The container broker is gone: authenticated git is the host-side github MCP
  // for every role, so there is nothing per-session left to switch on.
  for (const role of ['executor', 'researcher', 'inspector'])
    assert.equal('gitAccess' in mk(['alpha'], role, `${role}-git`), false, `${role} carries no gitAccess flag`)
})

let researcher
let executor
let inspector

// --- locking follows the modes, not the role --------------------------------
test('a read-locked researcher excludes a writer; a read researcher does not', async () => {
  researcher = mk(['alpha'], 'researcher', 'V', { alpha: 'read-locked' })
  hold(researcher.id, ['alpha'])

  executor = mk(['alpha'], 'executor', 'E', W(['alpha']))
  kernel.sessions.run(executor.id)
  const blocked = await settle(kernel, executor.id)
  assert.match(
    blocked.startError ?? '',
    /repository "alpha" is in use by session "V"/,
    'a running read-locked session excludes a writer on the same clone'
  )
  kernel.sessions.patchContainer(researcher.id, undefined)

  const reader = mk(['alpha'], 'researcher', 'R', { alpha: 'read' })
  hold(reader.id, ['alpha'])
  kernel.sessions.run(executor.id)
  const free = await settle(kernel, executor.id)
  assert.doesNotMatch(free.startError ?? '', /is in use by session/, 'a plain reader holds nothing')
  kernel.sessions.patchContainer(reader.id, undefined)
})

// --- role is editable while a draft, and touches nothing else ---------------
test('draft role edits leave repos, modes and env alone', async () => {
  const draft = mk(['alpha', 'beta'], 'researcher', 'D', { alpha: 'read', beta: 'write' })
  await kernel.editDraft(draft.id, { role: 'executor' })
  let info = kernel.sessions.snapshot(draft.id).info
  assert.equal(m.sessionRole(info), 'executor', 'a draft may change role')
  assert.deepEqual(info.repos, ['alpha', 'beta'], 'the repos stay')
  assert.deepEqual(info.repoModes, { alpha: 'read', beta: 'write' }, 'the modes stay')
  assert.equal(info.env, 'dev', 'the env stays')
  await kernel.editDraft(draft.id, { role: 'operator' })
  info = kernel.sessions.snapshot(draft.id).info
  assert.deepEqual(info.repos, ['alpha', 'beta'], 'an operator keeps them too')
  await rejects(
    () => kernel.editDraft(draft.id, { role: 'boss' }),
    /unknown session role/,
    'an unknown role is rejected at the boundary'
  )
  await rejects(
    () => kernel.editDraft(draft.id, { role: 'reviewer' }),
    /a reviewer is created only by RPM/,
    'only RPM makes a reviewer'
  )
})

let spawner

// --- create_session: who may draft whom (§4) --------------------------------
test('create_session gating', async () => {
  spawner = mk(['alpha'], 'researcher', 'S', { alpha: 'read' })
  const made = await kernel.sessions.createAgentDraft(spawner.id, {
    role: 'researcher',
    repos: ['alpha'],
    repoModes: { alpha: 'read-locked' },
    prompt: 'review the uncommitted changes against the requirements',
    title: 'review alpha'
  })
  const madeInfo = kernel.sessions.snapshot(made.sessionId).info
  assert.equal(madeInfo.state, 'draft', 'a spawned session is a draft — the user launches it')
  assert.equal(m.sessionRole(madeInfo), 'researcher', 'with the requested role')
  assert.deepEqual(madeInfo.repoModes, { alpha: 'read-locked' }, 'and the requested modes')
  assert.equal(madeInfo.title, 'review alpha', 'and the requested title')
  assert.equal(madeInfo.task, task, 'in the spawner’s own task')
  assert.equal(madeInfo.env, 'dev', 'inheriting the env it did not name')
  assert.equal(madeInfo.agent, 'a1', 'inheriting the agent it did not name')

  // The spawner's timeline says what it did — the draft is the user's to-do.
  const feed = kernel.sessions.snapshot(spawner.id).entries
  assert.ok(
    feed.some((e) => e.kind === 'system' && /create_session: drafted researcher/.test(e.text)),
    'the spawn is recorded in the spawning session’s timeline'
  )

  const two = await kernel.sessions.createAgentDraft(spawner.id, {
    role: 'executor',
    repos: ['alpha', 'beta'],
    repoModes: { alpha: 'write', beta: 'write' },
    prompt: 'change both'
  })
  assert.deepEqual(
    kernel.sessions.snapshot(two.sessionId).info.repos,
    ['alpha', 'beta'],
    'a draft may hold several repos'
  )

  await rejects(
    () => kernel.sessions.createAgentDraft(spawner.id, { role: 'operator', repos: [], prompt: 'p' }),
    /may only draft: executor, researcher/,
    'a researcher drafts no operator'
  )
  inspector = mk([], 'inspector', 'I')
  await rejects(
    () => kernel.sessions.createAgentDraft(inspector.id, { role: 'executor', repos: ['alpha'], prompt: 'p' }),
    /may only draft: operator/,
    'an inspector only drafts the operator'
  )
  const op = await kernel.sessions.createAgentDraft(inspector.id, {
    role: 'operator',
    repos: [],
    prompt: 'add the missing env'
  })
  const opInfo = kernel.sessions.snapshot(op.sessionId).info
  assert.equal(m.sessionRole(opInfo), 'operator', 'an inspector drafts an operator')
  assert.equal(opInfo.env, 'base', 'with no repo to follow, the workspace default env (here: the base image)')
  await rejects(
    () => kernel.sessions.createAgentDraft(executor.id, { role: 'executor', repos: ['alpha'], prompt: 'p' }),
    /may not draft sessions/,
    'an executor drafts nothing'
  )
  await rejects(
    () => kernel.sessions.createAgentDraft(op.sessionId, { role: 'operator', repos: [], prompt: 'p' }),
    /may not draft sessions/,
    'an operator drafts nothing'
  )
  await rejects(
    () => kernel.sessions.createAgentDraft(spawner.id, { role: 'executor', repos: ['nope'], prompt: 'p' }),
    /not registered/,
    'a repo the agent invented is rejected, not deferred to the user'
  )
  await rejects(
    () => kernel.sessions.createAgentDraft(spawner.id, { role: 'executor', repos: ['alpha'], prompt: 'p', env: 'nope' }),
    /not registered/,
    'and so is an env it invented'
  )
  await rejects(
    () => kernel.sessions.createAgentDraft('no-such-session', { role: 'executor', repos: ['alpha'], prompt: 'p' }),
    /unknown session/,
    'an unknown spawner is rejected'
  )
})

// --- create_session across tasks, task created if missing -------------------
test('create_session across tasks', async () => {
  const spun = await kernel.sessions.createAgentDraft(spawner.id, {
    role: 'executor',
    repos: ['alpha'],
    repoModes: { alpha: 'write' },
    prompt: 'the out-of-scope work, spelled out',
    task: 'spinoff'
  })
  const spunInfo = kernel.sessions.snapshot(spun.sessionId).info
  assert.equal(spunInfo.task, 'spinoff', 'the draft lands in the named task')
  assert.equal(spunInfo.state, 'draft', 'and is still a draft')
  assert.ok(
    fs.existsSync(path.join(GURT_ROOT, ws, 'spinoff', 'task.json')),
    'the missing task was created on disk, marker and all'
  )
  assert.ok(
    kernel.sessions
      .snapshot(spawner.id)
      .entries.some((e) => e.kind === 'system' && /drafted executor .* in task "spinoff"/.test(e.text)),
    'the spawner’s timeline names the destination task'
  )
  // Drafting into a task that already exists just lands there — no "exists" error.
  assert.equal(
    kernel.sessions.snapshot(
      (
        await kernel.sessions.createAgentDraft(spawner.id, {
          role: 'executor',
          repos: ['alpha'],
          prompt: 'p',
          task: 'spinoff'
        })
      ).sessionId
    ).info.task,
    'spinoff',
    'an existing task is drafted into as-is'
  )
  const opElsewhere = await kernel.sessions.createAgentDraft(inspector.id, {
    role: 'operator',
    repos: [],
    prompt: 'p',
    task: 'config-fix'
  })
  assert.equal(
    kernel.sessions.snapshot(opElsewhere.sessionId).info.task,
    'config-fix',
    'an inspector may draft its operator into a task of its own'
  )
  const plain = mk(['alpha'], 'executor', 'E-x', W(['alpha']))
  await rejects(
    () => kernel.sessions.createAgentDraft(plain.id, { role: 'executor', repos: ['alpha'], prompt: 'p', task: 'spinoff' }),
    /may not draft sessions/,
    'a role that drafts nothing drafts nowhere'
  )
  await rejects(
    () => kernel.sessions.createAgentDraft(spawner.id, { role: 'executor', repos: ['alpha'], prompt: 'p', task: 'a..b' }),
    /must not contain/,
    'an invalid task name is rejected, not written to disk'
  )
})

// --- update_session: a spawner corrects its own draft, while it is one -------
test('update_session', async () => {
  const mine = await kernel.sessions.createAgentDraft(spawner.id, {
    role: 'researcher',
    repos: ['alpha'],
    repoModes: { alpha: 'read' },
    prompt: 'first try'
  })
  assert.equal(kernel.sessions.snapshot(mine.sessionId).info.draftedBy, spawner.id, 'the draft remembers who made it')
  assert.ok(
    kernel.sessions.listAgentDrafts(spawner.id).some((d) => d.sessionId === mine.sessionId && d.state === 'draft'),
    'and is listed among the spawner’s drafts'
  )

  const fixed = await kernel.sessions.updateAgentDraft(spawner.id, mine.sessionId, {
    role: 'executor',
    repos: ['alpha'],
    repoModes: { alpha: 'write' },
    prompt: 'second try',
    title: 'the right one'
  })
  const info = kernel.sessions.snapshot(mine.sessionId).info
  assert.equal(m.sessionRole(info), 'executor', 'the role changed')
  assert.deepEqual(info.repoModes, { alpha: 'write' }, 'and the mode')
  assert.equal(info.startPrompt, 'second try', 'and the prompt')
  assert.equal(info.title, 'the right one', 'and the title')
  assert.equal(info.env, 'dev', 'the env still follows the repo')
  assert.equal(info.state, 'draft', 'and it is still a draft — editing launches nothing')
  assert.equal(fixed.title, 'the right one', 'the result is the draft as it now stands')
  assert.ok(
    kernel.sessions.snapshot(spawner.id).entries.some((e) => e.kind === 'system' && /update_session: edited executor "the right one"/.test(e.text)),
    'the edit is recorded in the spawner’s timeline'
  )

  // Re-pointing the repos re-resolves the env, with create_session's rule.
  await rejects(
    () => kernel.sessions.updateAgentDraft(spawner.id, mine.sessionId, { repos: ['beta'], repoModes: { beta: 'write' } }),
    /not the default repo of any environment/,
    'a repo with no default env has to name one, as on create'
  )
  assert.deepEqual(kernel.sessions.snapshot(mine.sessionId).info.repos, ['alpha'], 'a refused edit changes nothing')
  await kernel.sessions.updateAgentDraft(spawner.id, mine.sessionId, { repos: ['beta'], repoModes: { beta: 'write' }, env: 'dev' })
  assert.deepEqual(kernel.sessions.snapshot(mine.sessionId).info.repos, ['beta'], 'naming the env lets it through')
  // A prompt-only fix leaves the env alone.
  await kernel.sessions.updateAgentDraft(spawner.id, mine.sessionId, { prompt: 'third try' })
  assert.equal(kernel.sessions.snapshot(mine.sessionId).info.env, 'dev')

  await rejects(
    () => kernel.sessions.updateAgentDraft(spawner.id, mine.sessionId, { role: 'operator' }),
    /may only draft: executor, researcher/,
    'an edit cannot reach a role the spawner may not draft'
  )
  await rejects(
    () => kernel.sessions.updateAgentDraft(spawner.id, mine.sessionId, { repos: ['nope'], repoModes: { nope: 'write' } }),
    /not registered/,
    'nor a repo the agent invented'
  )

  // Only its own drafts: not another spawner's, not one the user made.
  const other = mk(['alpha'], 'researcher', 'S2', { alpha: 'read' })
  await rejects(
    () => kernel.sessions.updateAgentDraft(other.id, mine.sessionId, { prompt: 'hijack' }),
    /not a session you drafted/,
    'another session cannot edit it'
  )
  assert.ok(!kernel.sessions.listAgentDrafts(other.id).length, 'nor sees it in its list')
  const users = mk(['alpha'], 'executor', 'U', W(['alpha']))
  await rejects(
    () => kernel.sessions.updateAgentDraft(spawner.id, users.id, { prompt: 'hijack' }),
    /not a session you drafted/,
    'a draft the user made is not the agent’s'
  )
  const copy = kernel.sessions.duplicateSession(mine.sessionId)
  assert.equal(copy.draftedBy, undefined, 'a copy is the user’s, not the agent’s')

  // A new task moves the draft: a new id there, the original gone.
  // The user attached a screenshot to the first prompt — memory-only state
  // (editPrompt) that SessionInfo does not carry, so a move has to bring it.
  const shot = { name: 'screen.png', mimeType: 'image/png', data: 'iVBORw0KGgo=' }
  kernel.sessions.editPrompt(mine.sessionId, 'third try', [shot])
  const moved = await kernel.sessions.updateAgentDraft(spawner.id, mine.sessionId, { task: 'elsewhere', prompt: 'moved try' })
  assert.notEqual(moved.sessionId, mine.sessionId, 'the moved draft has a new id')
  assert.equal(kernel.sessions.snapshot(mine.sessionId), undefined, 'and the original is gone')
  const movedInfo = kernel.sessions.snapshot(moved.sessionId).info
  assert.equal(movedInfo.task, 'elsewhere', 'it lives in the target task')
  assert.ok(fs.existsSync(path.join(GURT_ROOT, ws, 'elsewhere', 'task.json')), 'created if missing')
  assert.equal(movedInfo.title, 'the right one', 'keeping its title')
  assert.equal(movedInfo.startPrompt, 'moved try', 'with the edit of the same call applied')
  assert.deepEqual(movedInfo.repos, ['beta'], 'and the rest of its configuration')
  assert.equal(movedInfo.state, 'draft')
  assert.equal(movedInfo.draftedBy, spawner.id, 'still the spawner’s to edit')
  assert.deepEqual(
    kernel.sessions.sessions.get(moved.sessionId).startImages,
    [shot],
    'the first prompt’s images move with it'
  )
  assert.ok(
    !kernel.sessions.listAgentDrafts(spawner.id).some((d) => d.sessionId === mine.sessionId),
    'the list names the new id only'
  )

  // Once the user launches or queues it, it is theirs — and stays theirs when
  // it comes back to draft (a cancelled queue slot, a failed start).
  const late = await kernel.sessions.createAgentDraft(spawner.id, {
    role: 'executor',
    repos: ['alpha'],
    repoModes: { alpha: 'write' },
    prompt: 'launch me'
  })
  kernel.sessions.enqueue(late.sessionId)
  await rejects(
    () => kernel.sessions.updateAgentDraft(spawner.id, late.sessionId, { prompt: 'too late' }),
    /launched by the user/,
    'a queued session cannot be edited'
  )
  // The scheduler picks it up at once, and with no docker the start fails —
  // which is the way back to draft (a cancel, when it is still queued, is the
  // other).
  kernel.sessions.cancelQueue(late.sessionId)
  assert.equal((await settle(kernel, late.sessionId)).info.state, 'draft', 'back in draft')
  await rejects(
    () => kernel.sessions.updateAgentDraft(spawner.id, late.sessionId, { prompt: 'sneak in' }),
    /launched by the user/,
    'but still the user’s'
  )
  assert.equal(kernel.sessions.snapshot(late.sessionId).info.startPrompt, 'launch me')
  // The user rewrites it before retrying: none of that reaches the agent.
  kernel.sessions.editPrompt(late.sessionId, 'internal incident details')
  kernel.sessions.renameSession(late.sessionId, 'incident 4521')
  assert.deepEqual(
    kernel.sessions.listAgentDrafts(spawner.id).find((d) => d.sessionId === late.sessionId),
    { sessionId: late.sessionId, editable: false, state: 'draft' },
    'a handed-off draft is listed by id and state only — no prompt, title or configuration'
  )
  await assert.rejects(
    () => kernel.sessions.updateAgentDraft(spawner.id, late.sessionId, { prompt: 'x' }),
    (e) => e instanceof Error && /launched by the user/.test(e.message) && !/incident/.test(e.message),
    'and the refusal names it by id, not by the title the user gave it'
  )
  assert.equal(
    kernel.sessions.listAgentDrafts(spawner.id).find((d) => d.sessionId === moved.sessionId).prompt,
    'moved try',
    'an editable draft is still listed in full'
  )
  assert.equal(kernel.sessions.duplicateSession(late.sessionId).handedOff, undefined, 'a copy starts fresh')
  kernel.sessions.deleteSession(late.sessionId)
  kernel.sessions.deleteSession(moved.sessionId)
  kernel.sessions.deleteSession(copy.id)
  kernel.sessions.deleteSession(users.id)
  kernel.sessions.deleteSession(other.id)
})

// --- default title: named after the role, index only from the second on ----
test('default title follows role', () => {
  const task3 = 'naming'
  fs.mkdirSync(path.join(GURT_ROOT, ws, task3), { recursive: true })
  fs.writeFileSync(path.join(GURT_ROOT, ws, task3, 'task.json'), JSON.stringify({}))
  const nameRef = { workspace: ws, task: task3, env: 'dev' }
  const named = (repos, role) =>
    kernel.sessions.createSession(nameRef, repos, 'a1', 'hi', 'none', [], true, {}, role)
  assert.equal(named(['alpha'], 'executor').title, 'executor', 'first of a role carries no index')
  assert.equal(named(['alpha'], 'executor').title, 'executor 2', 'the second is numbered')
  assert.equal(named([], 'researcher').title, 'researcher', 'a different role starts its own count')
  assert.equal(
    named([], 'researcher').title,
    'researcher 2',
    'and counts independently of other roles'
  )
})

test('the same role again keeps the title as it is numbered', async () => {
  const task4 = 'renaming'
  fs.mkdirSync(path.join(GURT_ROOT, ws, task4), { recursive: true })
  fs.writeFileSync(path.join(GURT_ROOT, ws, task4, 'task.json'), JSON.stringify({}))
  const ref4 = { workspace: ws, task: task4, env: 'dev' }
  const draft = () => kernel.sessions.createSession(ref4, ['alpha'], 'a1', '', 'draft', [], true, {}, 'executor')
  const first = draft()
  assert.equal(draft().title, 'executor 2')
  // A preset naming the role the draft already has: no new role, no new title.
  await kernel.editDraft(first.id, { role: 'executor', autoAllow: false })
  assert.equal(kernel.sessions.snapshot(first.id).info.title, 'executor')
  await kernel.editDraft(first.id, { role: 'researcher' })
  assert.equal(kernel.sessions.snapshot(first.id).info.title, 'researcher', 'a real change still carries the title along')
})

// --- migration: a pre-roles record gets an explicit role, written back once --
test('pre-roles migration', async () => {
  const task2 = 'legacy'
  fs.mkdirSync(path.join(GURT_ROOT, ws, task2), { recursive: true })
  const sessPath = path.join(GURT_ROOT, ws, task2, 'sessions.json')
  const legacy = (id, repos, role) => ({
    info: {
      id,
      env: 'dev',
      repos,
      ...(role ? { role } : {}),
      task: task2,
      workspace: ws,
      title: id,
      agent: 'a1',
      state: 'started',
      startPrompt: 'hi'
    }
  })
  fs.writeFileSync(
    sessPath,
    JSON.stringify([
      legacy('one', ['alpha']),
      legacy('two', ['alpha', 'beta']),
      legacy('three', ['alpha'], 'reviewer'),
      legacy('four', [], 'operator'),
      legacy('five', ['beta'], 'proactive'),
      // The removed review loop's reviewer, left queued at shutdown: a
      // researcher like any other, and history — nothing runs it on its own.
      {
        info: {
          ...legacy('six', ['alpha'], 'reviewer').info,
          state: 'queued',
          queuedAt: '2026-01-01T00:00:00.000Z',
          startPrompt: 'review round 1 of …',
          repoModes: { alpha: 'write' },
          reviewOf: { executor: 'one', round: 1, intent: 'i1' }
        },
        interrupted: true,
        pending: [{ id: 'p1', text: 'send your verdict now' }]
      }
    ])
  )
  const [one, two, three, four, five, six] = await m.readSessions(ws, task2)
  assert.equal(one.info.role, 'executor', 'a single-repo record was a read-write worker')
  assert.deepEqual(one.info.repoModes, { alpha: 'write' }, '…and keeps writing its clone')
  assert.equal(two.info.role, 'researcher', 'a discovery session becomes a researcher')
  assert.deepEqual(two.info.repoModes, { alpha: 'read', beta: 'read' }, '…reading both, locking nothing')
  assert.equal(three.info.role, 'researcher', 'a reviewer becomes a researcher')
  assert.deepEqual(three.info.repoModes, { alpha: 'read' }, '…reading its repos')
  assert.deepEqual(four.info.repoModes, {}, 'an operator held nothing')
  assert.deepEqual(five.info.repoModes, { beta: 'read' }, 'a proactive run read its repos')
  assert.equal(six.info.role, 'researcher', 'a loop reviewer becomes a researcher too')
  assert.deepEqual(six.info.repoModes, { alpha: 'read' }, '…every repo read, whatever the record said')
  assert.ok(!('reviewOf' in six.info), '…and its loop link is dropped')
  assert.equal(six.info.state, 'draft', '…a queued one goes back to draft: it never starts on its own')
  assert.equal(six.info.queuedAt, undefined)
  assert.equal(six.interrupted, false, '…is not offered for resume')
  assert.deepEqual(six.pending, [], '…and keeps nothing queued')
  const migrated = fs.readFileSync(sessPath, 'utf8')
  assert.ok(migrated.includes('"role": "researcher"'), 'the role is written back to disk')
  assert.ok(migrated.includes('"repoModes"'), 'and so are the modes')
  assert.deepEqual(
    JSON.parse(migrated).filter((r) => r.info.role === 'reviewer').map((r) => r.info.id),
    [],
    'no reviewer is left on disk'
  )
  await m.readSessions(ws, task2)
  assert.equal(
    fs.readFileSync(sessPath, 'utf8'),
    migrated,
    'the write-back happens exactly once'
  )
})

// --- the removed review loop's data (RPM task 1, t3v2 §13.4) -------------------
test('a session saved by the removed review loop loads; its queued loop message is dropped, never sent', async () => {
  const task4 = 'old-loop'
  fs.mkdirSync(path.join(GURT_ROOT, ws, task4), { recursive: true })
  const sessPath = path.join(GURT_ROOT, ws, task4, 'sessions.json')
  fs.writeFileSync(
    sessPath,
    JSON.stringify([
      {
        info: {
          id: 'old-ex',
          env: 'dev',
          repos: ['alpha'],
          repoModes: { alpha: 'write' },
          role: 'executor',
          task: task4,
          workspace: ws,
          title: 'old executor',
          agent: 'a1',
          state: 'started',
          startPrompt: 'hi',
          review: { agent: 'a2', maxRounds: 2, whenClean: 'notify', draftPr: true },
          reviewOff: true,
          hostBusy: 'check'
        },
        lastSettled: { turnId: 'old-ex:3', incomplete: false },
        loopRan: 'old-ex.4',
        pending: [
          { id: 'p1', text: 'findings R1.F1 …', auto: true, origin: { loop: 'old-ex.5' } },
          { id: 'p2', text: 'typed by the user', queuedAt: '2026-01-01T00:00:00.000Z' }
        ]
      }
    ])
  )
  const records = await m.readSessions(ws, task4)
  assert.equal(records.length, 1, 'the session loads')
  const [r] = records
  assert.deepEqual(r.pending.map((p) => p.text), ['typed by the user'], 'the loop message is dropped, the typed one stays')
  for (const k of ['review', 'reviewOff', 'hostBusy']) assert.ok(!(k in r.info), `${k} is ignored`)
  assert.ok(!('lastSettled' in r) && !('loopRan' in r), 'the loop markers are ignored')
  const onDisk = JSON.parse(fs.readFileSync(sessPath, 'utf8'))
  assert.deepEqual(onDisk[0].pending.map((p) => p.text), ['typed by the user'], 'and the drop is written back')

  // Restored into the session manager: nothing of the loop is queued to send.
  kernel.sessions.restore(records.map((x) => ({ ...x, log: [] })))
  const snap = kernel.sessions.snapshot('old-ex')
  assert.ok(snap, 'the session is there')
  assert.deepEqual((snap.info.pending ?? []).map((p) => p.text), ['typed by the user'])
  kernel.sessions.deleteSession('old-ex')
})
