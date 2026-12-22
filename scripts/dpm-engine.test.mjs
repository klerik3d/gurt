// The DPM engine (docs/requirements-delivery.md §4, §5, §7, §9, §12; §14 T9
// and T10) on fake ports: a fake clone over an in-memory commit graph
// (commits, first parents, a remote branch), a fake forge, fake sessions and
// RPM, and a fake clock whose timers fire by hand.
//
//   - sources: turn sources only while RPM is off, mark sources; who opens a
//     delivery, `delivered` from the merge-base; a blocked method;
//   - the happy path: commit → push → open-pr with holds, chat lines and
//     notifications; needs-approval once per tree; approve is a boundary;
//   - fail / call: tree-moved, not-quiet, wrong-branch, uncovered, git-failed,
//     external, forge-failed; a rate limit backs off without calling you;
//   - the approval withdrawn when the tree moves; stop with a step running;
//   - recovery: a crash between `step` and its result, for each step, with the
//     effect done and not done; a journaled stop; a turn missed while down;
//   - T10: the poller (cadence, journaled only on change, paused, backoff),
//     rerun once per head, fix(ci) with the log, fix(conflict) with `onto` and
//     RPM's override, the answer, the draft fallback and session-gone,
//     fix-limit / fix-no-change / ci-timeout / external / changes-requested,
//     closed and merged outside DPM, update (forge and local), and the probes
//     of rerun, fix, update and reset;
//   - T11: the merge queue — two scopes on one repo merged in order (the second
//     updated first), a blocked head skipped, pause, reorder, a stale item
//     dropped, no-rights / refused, `ready` without autoMerge, local merge and
//     merged by you, and a restart mid-merge.
//
//   node --test scripts/dpm-engine.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(os.tmpdir(), `gurt-dpm-engine-${process.pid}.mjs`)
const entry = path.join(os.tmpdir(), `gurt-dpm-engine-entry-${process.pid}.ts`)
const S = (p) => JSON.stringify(path.join(ROOT, p))
// The engine and the journals too: the local scenarios write a config with autoMerge and no mark (setConfig refuses it).
fs.writeFileSync(
  entry,
  [`export * from ${S('src/dpm/main/index.ts')}`, `export { Engine } from ${S('src/dpm/main/engine.ts')}`, `export { Journals } from ${S('src/dpm/main/journals.ts')}`].join('\n') + '\n'
)
await bundle({ entryPoints: [entry], outfile })
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-dpm-engine-'))
after(() => {
  fs.rmSync(outfile, { force: true })
  fs.rmSync(entry, { force: true })
  fs.rmSync(tmp, { recursive: true, force: true })
})
const m = await import(pathToFileURL(outfile).href)

const T0 = Date.parse('2026-11-27T10:00:00Z')
// The engine writes real journals (append + fsync per entry), which can take long under a loaded suite.
// Every `fs.promises` call and every open file handle counts as work in flight (the bundle shares this
// `node:fs`), so `idle` can wait for the disk as well as for the fakes.
let inflight = 0
for (const [k, f] of Object.entries(fs.promises)) {
  if (typeof f !== 'function') continue
  fs.promises[k] = function (...args) {
    const r = f.apply(this, args)
    if (!r || typeof r.then !== 'function') return r
    inflight++
    return r.then(
      (v) => {
        inflight--
        if (k === 'open' && v && typeof v.close === 'function') {
          inflight++
          const close = v.close.bind(v)
          v.close = () => close().finally(() => inflight--)
        }
        return v
      },
      (e) => {
        inflight--
        throw e
      }
    )
  }
}
/** Every world made so far: `idle` watches them all. */
const worlds = new Set()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Wait until nothing moves any more: no disk work in flight, and no journal write, port call, line or notification for a while. */
const idle = async () => {
  const mark = () => [...worlds].map((w) => `${w.changes}:${w.calls.length}:${w.lines.length}:${w.notes.length}:${w.holds.length}`).join('|')
  let was = mark()
  for (let still = 0, i = 0; still < 4 && i < 2000; i++) {
    await sleep(5)
    const now = mark()
    still = now === was && inflight === 0 ? still + 1 : 0
    was = now
  }
}
const forgeError = (msg, retry) => Object.assign(new Error(msg), { tail: `gh: ${msg}`, ...(retry && { retry }) })
const NO_REVIEW = { deliver: true, requires: { review: false, approve: false } }

/**
 * A fake app around DPM. Sessions e1, e2: executors writing `app` of scope
 * w/t. The clone is `clone` over the commit graph `commits`; `remote` is the
 * task branch on the forge's git, `prs` the forge's PRs.
 *   hang[op] = 'before' | 'after': the call never returns, before or after its effect (a crash);
 *   gate[op] = a promise the call waits for before its effect;
 *   throws[op] = errors thrown by the next calls.
 */
function world(name) {
  const w = {
    root: path.join(tmp, name),
    facts: {
      e1: { id: 'e1', ws: 'w', task: 't', title: 'Feature', role: 'executor', writeRepos: ['app'], state: 'started' },
      e2: { id: 'e2', ws: 'w', task: 't', title: 'Helper', role: 'executor', writeRepos: ['app'], state: 'started' }
    },
    quiet: true,
    held: new Set(),
    holds: [],
    rpmOn: new Set(),
    live: new Set(),
    marks: {},
    /** @type {Record<string, { commit?: { subject: string, body?: string }, pr?: { title: string, body?: string } }>} */
    proposals: { e1: { commit: { subject: 'Add the feature', body: 'Body.' } }, e2: { commit: { subject: 'Help out' } } },
    now: T0,
    /** session → key → 'queued' | 'taken' (the fake session manager's DPM queue). */
    sentState: {},
    messages: [],
    overrides: [],
    drafts: {},
    prompts: {},
    logs: 'error: test failed\n',
    /** The local `mergeTree` answer. */
    mergeTreeAnswer: undefined,
    /** What update-branch merges in, as tree. */
    updateTree: 'TU',
    updateAnswer: 'ok',
    checkpoints: {},
    last: {},
    commits: { c0: { tree: 'T0', parents: [] } },
    originDefault: 'c0',
    /** task → its clone, remote branch and PR facts (`w.clone`, `w.remote`, `w.pr` are scope t's). A task with no
     *  scope of its own shares t's (one clone stands in for it, on its own branch). */
    sc: { t: { clone: { head: 'c0', tree: 'T0', branchRef: 'refs/heads/t' }, remote: undefined, pr: { state: 'open', mergeable: 'clean', checks: 'pending', failed: [], review: 'none' } } },
    /** The forge's answers to the next merges (`no-rights`, `refused`); otherwise it squashes the head. */
    mergeAnswers: [],
    prs: [],
    method: /** @type {{ method: string } | { blocked: string }} */ ({ method: 'pr' }),
    calls: [],
    lines: [],
    notes: [],
    /** Every `NotifyPort.ended` call: the site of the host's `pr.merged` event. */
    ended: [],
    warns: [],
    timers: [],
    hang: {},
    gate: {},
    throws: {},
    treeMoved: 0,
    turns: 0,
    n: 0,
    changes: 0,
    fetchedHeld: [],
    /** task → a promise its clone reads wait for. */
    treeGate: {},
    listeners: { settled: new Set(), deleted: new Set(), copied: new Set(), quiet: new Set(), rpm: new Set() }
  }
  // The PR facts other than the head (which is the remote branch, `remote`).
  for (const k of ['clone', 'remote', 'pr']) Object.defineProperty(w, k, { get: () => w.sc.t[k], set: (v) => { w.sc.t[k] = v } })
  /** The scope of a task: its own, else t's. */
  const sc = (task) => w.sc[task] ?? w.sc.t
  /** A scope of its own for `task` (a clone from c0 on its branch), with an executor `id` writing `app`. */
  w.addScope = (task, id, title = `Feature ${task}`) => {
    w.sc[task] = { clone: { head: 'c0', tree: 'T0', branchRef: 'refs/heads/t' }, remote: undefined, pr: { state: 'open', mergeable: 'clean', checks: 'pending', failed: [], review: 'none' } }
    w.facts[id] = { id, ws: 'w', task, title, role: 'executor', writeRepos: ['app'], state: 'started' }
    w.proposals[id] = { commit: { subject: `Change of ${task}` } }
    return w.sc[task]
  }
  /** The scope of the PR numbered `n` (its head is the task branch). */
  const prScope = (n) => sc(w.prs.find((p) => p.number === n)?.head ?? 't')
  const on = (set) => (fn) => (set.add(fn), () => set.delete(fn))
  const ancestors = (sha) => {
    const seen = new Set()
    const walk = (s) => {
      if (!s || seen.has(s)) return
      seen.add(s)
      for (const p of w.commits[s]?.parents ?? []) walk(p)
    }
    walk(sha)
    return seen
  }
  /** One port call: logged, maybe thrown, gated or hung around its effect. */
  const op = async (name, args, fn) => {
    w.calls.push({ op: name, ...args })
    const err = w.throws[name]?.shift()
    if (err) throw err
    if (w.gate[name]) await w.gate[name]
    if (w.hang[name] === 'before') return new Promise(() => {})
    const r = await fn()
    if (w.hang[name] === 'after') return new Promise(() => {})
    return r
  }
  w.isAncestor = (a, b) => ancestors(b).has(a)
  w.clock = {
    now: () => w.now,
    after: (ms, fn) => {
      // The poller's timers (§5.3) are told apart by who set them: `fire` runs the others (backoff, retries).
      const t = { ms, fn, off: false, poll: /armPoll/.test(new Error().stack ?? '') }
      w.timers.push(t)
      return () => (t.off = true)
    }
  }
  const fireWhere = async (poll) => {
    const due = w.timers.filter((t) => !t.off && t.poll === poll)
    w.timers = w.timers.filter((t) => !t.off && t.poll !== poll)
    for (const t of due) t.fn()
    await idle()
    return due.map((t) => t.ms)
  }
  /** Fire the due backoff and retry timers. */
  w.fire = () => fireWhere(false)
  /** Fire the poll timers (§5.3): the forge is read, and the unit decided. Their intervals. */
  w.poll = () => fireWhere(true)
  /** The intervals of the poll timers armed now. */
  w.polling = () => w.timers.filter((t) => !t.off && t.poll).map((t) => t.ms)
  /** A turn of `id` that leaves the working tree at `tree`; its checkpoint is a commit of the tree it started from. */
  w.turn = (id, tree, o = {}) => {
    const turnId = `${id}:${++w.turns}`
    const cp = `cp${w.turns}`
    const clone = sc(w.facts[id]?.task ?? 't').clone
    w.commits[cp] = { tree: clone.tree, parents: [clone.head] }
    w.checkpoints[turnId] = [{ repo: 'app', commit: cp }]
    clone.tree = tree
    if (o.head) clone.head = o.head
    const t = { sessionId: id, turnId, origin: o.origin ?? 'user', outcome: o.outcome ?? 'changes', tools: [], ...(o.key && { key: o.key }) }
    w.last[id] = t
    if (!o.silent) for (const fn of w.listeners.settled) fn(t)
    return t
  }
  /** RPM's mark of run `run`: base → the working tree now. */
  w.mark = (id, run, base, o = {}) => {
    const mark = {
      executor: id, run, at: new Date(T0).toISOString(), tree: `id-${run}`,
      repos: [{ repo: 'app', base, head: sc(w.facts[id]?.task ?? 't').clone.head, tree: sc(w.facts[id]?.task ?? 't').clone.tree, files: [] }],
      reviews: o.reviews ?? 1, findings: { closed: 0, rejected: 0, deferred: 0, below: 0, ...o.findings }
    }
    ;(w.marks[id] ??= []).push(mark)
    for (const fn of w.listeners.rpm) fn({ executor: id, run })
  }
  w.setQuiet = (q) => {
    w.quiet = q
    if (q) for (const fn of w.listeners.quiet) fn('w', 't', 'app')
  }
  w.ports = {
    rpm: {
      marks: (id) => w.marks[id] ?? [],
      onChange: on(w.listeners.rpm),
      enabled: (id) => w.rpmOn.has(id),
      live: (id) => w.live.has(id),
      setBaseOverride: (executor, key, base) => op('setBaseOverride', { executor, key, base }, async () => void w.overrides.push({ executor, key, base }))
    },
    sessions: {
      info: (id) => w.facts[id],
      list: () => Object.keys(w.facts),
      writers: (ws, task, repo) => Object.values(w.facts).filter((f) => f.ws === ws && f.task === task && f.writeRepos.includes(repo)).map((f) => f.id),
      onSettled: on(w.listeners.settled),
      lastSettled: (id) => w.last[id],
      onDeleted: on(w.listeners.deleted),
      onCopied: on(w.listeners.copied),
      proposal: (id) => w.proposals[id],
      checkpointBefore: (_id, turnId) => w.checkpoints[turnId],
      userPrompts: (id) => w.prompts[id] ?? [],
      quiet: () => w.quiet,
      onQuiet: on(w.listeners.quiet),
      hold(ws, task, repo) {
        const key = `${ws}/${task}/${repo}`
        w.holds.push(['hold', key])
        if (!w.quiet || w.held.has(key)) return false
        w.held.add(key)
        return true
      },
      release(ws, task, repo) {
        const key = `${ws}/${task}/${repo}`
        w.holds.push(['release', key])
        w.held.delete(key)
      },
      send: (id, msg) =>
        op('send', { id, key: msg.key }, async () => {
          if (!w.facts[id]) throw new Error('unknown session')
          if (w.sentState[id]?.[msg.key]) return // idempotent by key
          ;(w.sentState[id] ??= {})[msg.key] = 'queued'
          w.messages.push({ id, key: msg.key, text: msg.text, line: { kind: msg.line.kind, label: msg.line.label } })
        }),
      sent: (id, key) => w.sentState[id]?.[key] ?? 'unknown',
      draftExecutor: (from, d) =>
        op('draftExecutor', { from, key: d.key, title: d.title }, async () => {
          if (w.drafts[d.key]) return w.drafts[d.key].id
          const id = `d${Object.keys(w.drafts).length + 1}`
          w.drafts[d.key] = { id, from, title: d.title, prompt: d.prompt }
          w.facts[id] = { id, ws: 'w', task: 't', title: d.title, role: 'executor', writeRepos: ['app'], state: 'draft' }
          for (const fn of w.listeners.copied) fn(from, id) // §3: the configs follow the copy (T7)
          return id
        }),
      chatLine: (id, line) => w.lines.push({ id, kind: line.kind, label: line.label })
    },
    git: {
      branchFor: (_ws, task) => task,
      method: async () => w.method,
      // One clone stands in for every scope's: on the task branch, it is on each scope's own.
      tree: async (_ws, task) => {
        await w.treeGate[task]
        const c = sc(task).clone
        return { ...c, branchRef: c.branchRef === 'refs/heads/t' ? `refs/heads/${task}` : c.branchRef }
      },
      treeOf: async (_ws, _task, _repo, c) => w.commits[c]?.tree ?? assert.fail(`no commit ${c}`),
      mergeBase: async (_ws, _task, _repo, a, b) => {
        const as = ancestors(a)
        const queue = [b]
        for (const s of queue) {
          if (as.has(s)) return s
          queue.push(...(w.commits[s]?.parents ?? []))
        }
        return undefined
      },
      firstParents: async (_ws, _task, _repo, sha, count) => {
        const out = []
        for (let s = sha; s && out.length < count; s = w.commits[s]?.parents[0]) {
          out.push({ sha: s, tree: w.commits[s].tree, parents: [...w.commits[s].parents], message: w.commits[s].message ?? '' })
        }
        return out
      },
      commitTrees: (_ws, task, _repo, c) =>
        op('commitTrees', { parent: c.parent, commits: c.commits, expectTree: c.expectTree }, async () => {
          const clone = sc(task).clone
          if (clone.branchRef !== 'refs/heads/t') throw new Error('wrong branch')
          if (w.treeMoved > 0) return (w.treeMoved--, 'tree-moved')
          if (clone.tree !== c.expectTree) return 'tree-moved'
          let prev = c.parent
          const shas = []
          for (const k of c.commits) {
            const sha = `k${++w.n}`
            w.commits[sha] = { tree: k.tree, parents: [prev, k.extraParent].filter(Boolean), message: k.message }
            shas.push((prev = sha))
          }
          clone.head = prev
          return shas
        }),
      push: (_ws, task, _repo, sha, lease) =>
        op('push', { sha, lease, ...(task !== 't' && { task }) }, async () => {
          const s = sc(task)
          const refused = lease !== undefined ? s.remote !== lease : s.remote !== undefined && !w.isAncestor(s.remote, sha)
          if (refused) return 'rejected'
          s.remote = sha
          return 'ok'
        }),
      remoteHead: async (_ws, task) => sc(task).remote,
      fetchDefault: (ws, task, repo) =>
        op('fetchDefault', {}, async () => {
          w.fetchedHeld.push(w.held.has(`${ws}/${task}/${repo}`))
          return { commit: w.originDefault, tree: w.commits[w.originDefault].tree, branch: 'main' }
        }),
      fetchBranch: (ws, task, repo) =>
        op('fetchBranch', { held: w.held.has(`${ws}/${task}/${repo}`) }, async () => {
          const r = sc(task).remote
          return r ? { commit: r, tree: w.commits[r].tree } : undefined
        }),
      fastForward: (ws, task, repo, to) =>
        op('fastForward', { to, held: w.held.has(`${ws}/${task}/${repo}`) }, async () => {
          const clone = sc(task).clone
          if (w.ffUnsafe) throw new Error('fastForward: gurt does not write a clone\'s working tree from the host yet')
          if (!w.isAncestor(clone.head, to)) throw new Error(`${to} is not a fast-forward of ${clone.head}`)
          const tree = w.commits[to].tree
          if (clone.tree !== tree && clone.tree !== w.commits[clone.head]?.tree) return 'tree-moved'
          clone.head = to
          clone.tree = tree
          return 'ok'
        }),
      // §16 R8: another tree at HEAD → the clone's own changes carried onto `to` (`w.carryTree`, else not carried).
      resetSoft: (ws, task, repo, to) =>
        op('resetSoft', { to, held: w.held.has(`${ws}/${task}/${repo}`) }, async () => {
          const clone = sc(task).clone
          const kept = w.commits[clone.head]?.tree !== w.commits[to]?.tree
          clone.head = to
          if (!kept) return 'ok'
          const from = clone.tree
          if (w.carryTree) clone.tree = w.carryTree
          return { from, tree: clone.tree, carried: w.carryTree !== undefined }
        }),
      // §7: the local origin's default fast-forwards to the sha; one that has commits the sha lacks is behind.
      localMerge: (_ws, _task, _repo, sha) =>
        op('localMerge', { sha }, async () => {
          if (w.isAncestor(sha, w.originDefault)) return 'ok'
          if (!w.isAncestor(w.originDefault, sha)) return 'behind'
          w.originDefault = sha
          return 'ok'
        }),
      defaultContains: async (_ws, _task, _repo, sha) => w.isAncestor(sha, w.originDefault),
      // With `ours` it is the forge update's check: what update-branch made (`updateTree`), unless told otherwise.
      mergeTree: (_ws, _task, _repo, onto, ours) =>
        op('mergeTree', { onto, ours }, async () => (ours ? (w.updateCheck ?? { tree: w.updateTree }) : (w.mergeTreeAnswer ?? { tree: 'TM' }))),
      commitTree: (_ws, _task, _repo, c) =>
        op('commitTree', { tree: c.tree, parents: c.parents, message: c.message }, async () => {
          const sha = `m${++w.n}`
          w.commits[sha] = { tree: c.tree, parents: [...c.parents], message: c.message }
          return sha
        })
    },
    forge: {
      defaultBranch: async () => 'main',
      findPr: async (_ws, _repo, head) => [...w.prs].reverse().find((p) => p.head === head),
      openPr: (_ws, _repo, p) =>
        op('openPr', p, async () => {
          const pr = { number: 12 + w.prs.length, url: `https://example.com/o/app/pull/${12 + w.prs.length}`, state: 'open', head: p.head }
          w.prs.push(pr)
          return { number: pr.number, url: pr.url }
        }),
      view: (_ws, _repo, n) =>
        op('view', { n }, async () => {
          const s = prScope(n)
          return { ...s.pr, head: s.remote, failed: s.pr.failed.map((f) => ({ ...f })) }
        }),
      failedLogs: (_ws, _repo, runs, maxChars) => op('failedLogs', { runs, maxChars }, async () => w.logs),
      rerunFailed: (_ws, _repo, run) => op('rerunFailed', { run }, async () => undefined),
      updateBranch: (_ws, _repo, n, expectedHead) =>
        op('updateBranch', { n, expectedHead }, async () => {
          if (w.updateAnswer === 'conflict') return 'conflict'
          // The forge's merge commit: the default branch into the PR's head.
          const sha = `u${++w.n}`
          w.commits[sha] = { tree: w.updateTree, parents: [expectedHead, w.originDefault] }
          prScope(n).remote = sha
          return 'ok'
        }),
      // A squash of the head onto the default branch (--match-head-commit: only at `sha`), then --delete-branch.
      merge: (_ws, _repo, n, sha) =>
        op('merge', { n, sha }, async () => {
          const s = prScope(n)
          const told = w.mergeAnswers.shift()
          if (told) return told
          if (s.remote !== sha) return 'refused'
          const squash = `s${++w.n}`
          w.commits[squash] = { tree: w.commits[sha].tree, parents: [w.originDefault], message: `squash of #${n}` }
          w.originDefault = squash
          Object.assign(s.pr, { state: 'merged', mergeCommit: squash })
          s.remote = undefined
          return { sha: squash }
        })
    },
    notify: { notify: (n) => w.notes.push({ kind: n.kind, text: n.text, sessionId: n.sessionId }), ended: (n) => w.ended.push(n) },
    store: { dir: (ws, task) => path.join(w.root, ws, task, 'dpm'), wsDir: (ws) => path.join(w.root, ws) }
  }
  worlds.add(w)
  w.file = (n = 1, task = 't') => path.join(w.root, 'w', task, 'dpm', 'units', 'app', `${n}.jsonl`)
  w.journal = (n = 1, task = 't') =>
    fs.existsSync(w.file(n, task)) ? fs.readFileSync(w.file(n, task), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l)) : []
  /** The journal in short: `kind`, or `kind:what` for steps, fails, calls, commands and ends. */
  w.shape = (n = 1, task = 't') => w.journal(n, task).map((e) => (e.kind === 'step' ? `step:${e.what}` : e.kind === 'fail' ? `fail:${e.reason}` : e.kind === 'call' ? `call:${e.why}` : e.kind === 'command' ? `command:${e.cmd}` : e.kind === 'end' ? `end:${e.why}` : e.kind))
  w.boot = async () => {
    const dpm = m.createDpm(w.ports, { clock: w.clock, warn: (x) => (process.env.DPM_DEBUG && console.error(x), w.warns.push(x)) })
    dpm.onChange(() => w.changes++)
    await dpm.load()
    await dpm.recover()
    await idle()
    return dpm
  }
  /** A restart: the old engine stops listening (its hung effects never come back), a new one loads and recovers. */
  w.restart = async (old) => {
    old.stop()
    w.hang = {}
    w.gate = {}
    w.held.clear() // §12: holds are not persisted
    return w.boot()
  }
  return w
}

const HAPPY = ['start', 'source', 'step:commit', 'committed', 'step:push', 'pushed', 'step:open-pr', 'pr']

// --- sources and the happy path -------------------------------------------------------------------

test('a turn source opens delivery 1 (merge-base delivered); commit → push → PR with holds, chat lines, pr-opened', async () => {
  const w = world('happy')
  // The default branch moved on since the clone forked: delivered is the merge-base, not origin's tip.
  w.commits.c1 = { tree: 'T0b', parents: ['c0'] }
  w.originDefault = 'c1'
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.turn('e1', 'T1')
  await idle()

  assert.deepEqual(w.shape(), HAPPY)
  const j = w.journal()
  assert.deepEqual(j[0].delivered, { commit: 'c0', tree: 'T0' })
  assert.equal(j[0].method, 'pr')
  assert.deepEqual(j[1].source, {
    id: 'turn:e1:1', session: 'e1', kind: 'turn', base: 'cp1', baseTree: 'T0', head: 'c0', tree: 'T1',
    commit: { subject: 'Add the feature', body: 'Body.' }, at: new Date(T0).toISOString()
  })
  assert.deepEqual(j[2], { seq: 3, at: j[2].at, by: 'dpm', kind: 'step', step: 1, what: 'commit', key: 'app:1:1', chain: ['turn:e1:1'], head: 'c0', config: { ...NO_REVIEW, draft: false, autoMerge: false, fixAttempts: 3 } })
  assert.deepEqual(j[3].commits, [{ sha: 'k1', tree: 'T1', source: 'turn:e1:1' }])
  assert.deepEqual(j[3].config, { ...NO_REVIEW, draft: false, autoMerge: false, fixAttempts: 3 })
  assert.deepEqual([j[4].key, j[5].sha, j[6].key, j[7].number], ['app:1:2', 'k1', 'app:1:3', 12])

  // The host's commit, not the agent's: tree T1 on tip c0, with the session's text.
  assert.deepEqual(w.commits.k1, { tree: 'T1', parents: ['c0'], message: 'Add the feature\n\nBody.' })
  assert.equal(w.clone.head, 'k1')
  assert.equal(w.remote, 'k1')
  assert.deepEqual(w.calls.find((c) => c.op === 'push'), { op: 'push', sha: 'k1', lease: undefined })
  assert.deepEqual(w.calls.find((c) => c.op === 'openPr'), { op: 'openPr', head: 't', base: 'main', title: 'Add the feature', body: 'Body.', draft: false })
  // §9: the hold covers the host writes only: the default branch's fetch at the opening, then the commit.
  assert.deepEqual(w.holds, [['hold', 'w/t/app'], ['release', 'w/t/app'], ['hold', 'w/t/app'], ['release', 'w/t/app']])
  assert.deepEqual(w.fetchedHeld, [true])
  assert.deepEqual(w.lines, [
    { id: 'e1', kind: 'committed', label: 'committed 1 change' },
    { id: 'e1', kind: 'pr-opened', label: 'PR #12 opened' }
  ])
  assert.deepEqual(w.notes, [{ kind: 'pr-opened', text: 'app · PR #12 opened', sessionId: 'e1' }])
  const v = dpm.state('w', 't', 'app')
  assert.deepEqual(v.status.next, { do: 'wait', why: 'checks' })
  assert.deepEqual(v.pr, { number: 12, url: 'https://example.com/o/app/pull/12' })

  // A second turn: a new commit on tip, pushed into the same PR.
  w.turn('e1', 'T2')
  await idle()
  assert.deepEqual(w.shape().slice(8), ['source', 'step:commit', 'committed', 'step:push', 'pushed'])
  assert.deepEqual(w.commits.k2.parents, ['k1'])
  assert.equal(w.remote, 'k2')
  assert.equal(w.prs.length, 1)
  assert.deepEqual(w.lines.at(-1), { id: 'e1', kind: 'committed', label: 'committed 1 change · PR #12' })
  assert.deepEqual(w.warns, [])
})

test('RPM on: a turn is not a source, the mark is; needs-approval once per tree; approve commits; the PR names the review', async () => {
  const w = world('marks')
  w.rpmOn.add('e1')
  const dpm = await w.boot()
  await dpm.setConfig('e1', { deliver: true }) // requires review and approval (the defaults)
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape(), [], 'with RPM on, DPM waits for the mark')

  w.mark('e1', 1, 'c0', { reviews: 2, findings: { closed: 1, deferred: 1 } })
  await idle()
  assert.deepEqual(w.shape(), ['start', 'source'])
  const s = w.journal()[1].source
  assert.deepEqual([s.id, s.kind, s.base, s.baseTree, s.tree, s.review], ['mark:e1:1', 'mark', 'c0', 'T0', 'T1', { reviews: 2, closed: 1, rejected: 0, deferred: 1 }])
  assert.equal(dpm.state('w', 't', 'app').status.next.why, 'needs-approval')
  assert.deepEqual(w.notes, [{ kind: 'needs-approval', text: 'app · waiting for your approval of the undelivered diff', sessionId: 'e1' }])
  w.setQuiet(true) // another boundary: not notified again for the same tree
  await idle()
  assert.equal(w.notes.length, 1)

  await dpm.approve('w', 't', 'app', true)
  await idle()
  assert.deepEqual(w.shape(), ['start', 'source', 'approve', 'step:commit', 'committed', 'step:push', 'pushed', 'step:open-pr', 'pr'])
  assert.equal(w.calls.find((c) => c.op === 'openPr').body, 'Body.\n\nReviewed by gurt: 2 reviews · 1 closed / 0 rejected / 1 deferred')
  // A mark already recorded is not recorded again (the same run's later changes).
  for (const fn of w.listeners.rpm) fn({ executor: 'e1', run: 1 })
  await idle()
  assert.equal(w.journal().filter((e) => e.kind === 'source').length, 1)
})

test('only a delivering session opens a delivery; once open, every writer is a source (blocked-by-session)', async () => {
  const w = world('who-opens')
  const dpm = await w.boot()
  await dpm.setConfig('e2', { requires: { review: false, approve: false } }) // e2 does not deliver
  w.turn('e2', 'T1')
  await idle()
  assert.deepEqual(dpm.units('w', 't'), [])

  await dpm.setConfig('e1', NO_REVIEW)
  w.clone.tree = 'T0' // e2's change undone
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape(), HAPPY)

  w.turn('e2', 'T2')
  await idle()
  assert.deepEqual(w.shape().slice(8), ['source'])
  const v = dpm.state('w', 't', 'app')
  assert.deepEqual(v.status.next, { do: 'wait', why: 'blocked-by-session' })
  assert.match(v.status.text, /Helper does not deliver/)
})

test('a blocked method: no delivery opens; called once per reason; the next source asks again', async () => {
  const w = world('blocked')
  w.method = { blocked: 'no gurt credential for example.com' }
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.turn('e1', 'T1')
  await idle()
  w.turn('e1', 'T2')
  await idle()
  assert.deepEqual(dpm.units('w', 't'), [])
  assert.deepEqual(w.notes, [{ kind: 'called', text: 'app · delivery cannot start: no gurt credential for example.com', sessionId: 'e1' }])
  w.method = { method: 'pr' }
  w.turn('e1', 'T3')
  await idle()
  // The sources of the blocked time were not recorded: delivered is the merge-base, and T0 → T2 is nobody's.
  assert.deepEqual(w.journal()[0].delivered, { commit: 'c0', tree: 'T0' })
  assert.deepEqual(w.shape(), ['start', 'source', 'call:uncovered'])
})

test('a turn that leaves the repo as it was, or has no checkpoint of it, is no source', async () => {
  const w = world('no-source')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.turn('e1', 'T0')
  await idle()
  const t = w.turn('e1', 'T1', { silent: true })
  delete w.checkpoints[t.turnId]
  for (const fn of w.listeners.settled) fn(t)
  await idle()
  w.turn('e1', 'T2', { outcome: 'no_changes' })
  await idle()
  assert.deepEqual(dpm.units('w', 't'), [])
  assert.match(w.warns.join('\n'), /has no checkpoint of app: not a source/)
})

// --- fail and call ------------------------------------------------------------------------------------

test('commit: tree-moved decides again; a refused hold fails not-quiet and commits on onQuiet', async () => {
  const w = world('commit-fails')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.treeMoved = 1
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape().slice(0, 6), ['start', 'source', 'step:commit', 'fail:tree-moved', 'step:commit', 'committed'])
  assert.equal(w.journal()[3].step, 1)

  // A session starts between the decision and the hold.
  const hold = w.ports.sessions.hold
  w.ports.sessions.hold = (...a) => ((w.quiet = false), hold(...a))
  w.turn('e1', 'T2')
  await idle()
  assert.deepEqual(w.shape().slice(-3), ['source', 'step:commit', 'fail:not-quiet'])
  assert.equal(dpm.state('w', 't', 'app').status.next.why, 'busy')
  w.ports.sessions.hold = hold
  w.setQuiet(true)
  await idle()
  assert.deepEqual(w.shape().slice(-4), ['step:commit', 'committed', 'step:push', 'pushed'])
  assert.equal(w.held.size, 0)
})

test('wrong branch calls you before any step; a change outside a session calls uncovered; your command lifts it', async () => {
  const w = world('calls')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.clone.branchRef = 'refs/heads/main'
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape(), ['start', 'source', 'call:wrong-branch'])
  assert.equal(w.journal()[2].detail, 'HEAD is on refs/heads/main')
  assert.deepEqual(w.lines, [{ id: 'e1', kind: 'called', label: 'delivery needs you · clone not on its branch' }])
  assert.deepEqual(w.notes, [{ kind: 'called', text: 'app · delivery needs you · clone not on its branch', sessionId: 'e1' }])

  w.clone.branchRef = 'refs/heads/t'
  await dpm.command('w', 't', 'app', 'retry')
  await idle()
  assert.deepEqual(w.shape().slice(3), ['command:retry', ...HAPPY.slice(2)])

  // The Files view changes a file: no session made it.
  w.clone.tree = 'T5'
  w.setQuiet(true)
  await idle()
  assert.deepEqual(w.shape().slice(-1), ['call:uncovered'])
  assert.equal(w.lines.at(-1).label, 'delivery needs you · changes no session made')
  w.clone.tree = 'T1' // undone
  await dpm.command('w', 't', 'app', 'resume')
  await idle()
  assert.deepEqual(dpm.state('w', 't', 'app').status.next, { do: 'wait', why: 'checks' })
})

test('git failures: a commit that throws calls git-failed; a rejected push calls external', async () => {
  const w = world('git-fails')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.throws.commitTrees = [new Error("tree T1 (commit 1 of 1) is not in the clone's object store")]
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape(), ['start', 'source', 'step:commit', 'fail:git', 'call:git-failed'])
  assert.match(w.journal()[3].detail, /not in the clone's object store/)
  assert.equal(w.held.size, 0, 'released after a throw')

  w.remote = 'zz' // someone pushed the branch from outside
  w.commits.zz = { tree: 'TZ', parents: [] }
  await dpm.command('w', 't', 'app', 'retry')
  await idle()
  assert.deepEqual(w.shape().slice(5), ['command:retry', 'step:commit', 'committed', 'step:push', 'fail:git', 'call:external'])
  assert.equal(w.remote, 'zz')

  // Retry on external pushes once over it, with a lease on what the remote has (nothing pushed yet).
  await dpm.command('w', 't', 'app', 'retry')
  await idle()
  assert.deepEqual(w.shape().slice(11), ['command:retry', 'step:push', 'pushed', 'step:open-pr', 'pr'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'push').at(-1), { op: 'push', sha: 'k1', lease: 'zz' })
})

test('adopt pushes with a lease on the last pushed sha: a push nobody saw is refused (external); retry pushes over it', async () => {
  const w = world('adopt-lease')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.turn('e1', 'T1')
  await idle()
  assert.equal(w.remote, 'k1')
  // You commit by hand and adopt it.
  w.commits.h9 = { tree: 'T9', parents: ['k1'] }
  w.clone = { head: 'h9', tree: 'T9', branchRef: 'refs/heads/t' }
  await dpm.command('w', 't', 'app', 'adopt')
  await idle()
  assert.deepEqual(w.shape().slice(8), ['command:adopt', 'step:push', 'pushed'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'push').at(-1), { op: 'push', sha: 'h9', lease: 'k1' })
  assert.deepEqual(dpm.state('w', 't', 'app').status.next, { do: 'wait', why: 'checks' })

  // Someone pushes the branch; you adopt again: the lease (h9) refuses to overwrite what you have not seen.
  w.commits.yy = { tree: 'TY', parents: ['h9'] }
  w.remote = 'yy'
  w.commits.h10 = { tree: 'T10', parents: ['h9'] }
  w.clone = { head: 'h10', tree: 'T10', branchRef: 'refs/heads/t' }
  await dpm.command('w', 't', 'app', 'adopt')
  await idle()
  assert.deepEqual(w.shape().slice(11), ['command:adopt', 'step:push', 'fail:git', 'call:external'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'push').at(-1), { op: 'push', sha: 'h10', lease: 'h9' })
  assert.equal(w.journal().at(-1).remote, 'yy', 'the call records what the remote held')

  // Before you retry, another push lands (zz): the lease is the recorded yy, so zz is not overwritten.
  w.commits.zz = { tree: 'TZ', parents: ['yy'] }
  w.remote = 'zz'
  await dpm.command('w', 't', 'app', 'retry')
  await idle()
  assert.deepEqual(w.shape().slice(15), ['command:retry', 'step:push', 'fail:git', 'call:external'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'push').at(-1), { op: 'push', sha: 'h10', lease: 'yy' })
  assert.equal(w.remote, 'zz')
  assert.equal(w.journal().at(-1).remote, 'zz')
  // You saw zz now; retry pushes over exactly that.
  await dpm.command('w', 't', 'app', 'retry')
  await idle()
  assert.deepEqual(w.shape().slice(19), ['command:retry', 'step:push', 'pushed'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'push').at(-1), { op: 'push', sha: 'h10', lease: 'zz' })
  assert.equal(w.remote, 'h10')
})

test('§16 R5: an adopt of an Update from main stays marked; other history is unmarked, and Merge lets it through', async () => {
  const { w, dpm } = await prOpen('adopt-clean')
  w.commits.c1 = { tree: 'Tmain', parents: ['c0'] }
  w.originDefault = 'c1'
  // Update from main by hand: the default branch merged into the clone, nothing else.
  w.commits.h5 = { tree: 'TMERGED', parents: ['k1', 'c1'] }
  w.clone = { head: 'h5', tree: 'TMERGED', branchRef: 'refs/heads/t' }
  w.updateTree = 'TMERGED' // what merge-tree of tip and the default gives
  await dpm.command('w', 't', 'app', 'adopt')
  await idle()
  assert.equal(lastOf(w, 'command').clean, true)
  assert.deepEqual(w.calls.filter((c) => c.op === 'mergeTree').at(-1), { op: 'mergeTree', onto: 'c1', ours: 'k1' })
  assert.equal(w.fetchedHeld.at(-1), true, 'the default is fetched under the hold')
  assert.equal(dpm.state('w', 't', 'app').state.unmarked, false)

  // Any other history: unmarked, so the queue does not merge it — until you ask with Merge.
  const o = await prOpen('adopt-other')
  o.w.commits.c1 = { tree: 'Tmain', parents: ['c0'] }
  o.w.originDefault = 'c1'
  o.w.commits.h5 = { tree: 'TOWN', parents: ['k1'] }
  o.w.clone = { head: 'h5', tree: 'TOWN', branchRef: 'refs/heads/t' }
  o.w.updateTree = 'TMERGED'
  await o.dpm.command('w', 't', 'app', 'adopt')
  await idle()
  assert.equal(lastOf(o.w, 'command').clean, undefined)
  assert.equal(o.dpm.state('w', 't', 'app').state.unmarked, true)
  await o.dpm.command('w', 't', 'app', 'merge')
  assert.equal(o.dpm.state('w', 't', 'app').state.mergeAsked, true)
  await assert.rejects(o.dpm.command('w', 't', 'app', 'merge'), /asked for already/)
  // With HEAD at tip there is nothing to adopt — and the view no longer offers it.
  await assert.rejects(o.dpm.command('w', 't', 'app', 'adopt'), /Nothing to adopt/)
  assert.equal(o.dpm.state('w', 't', 'app').head, 'h5')
})

test('a first adopt with nothing pushed is a plain push: a branch already on the remote is not overwritten', async () => {
  const w = world('adopt-first')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.proposals.e1 = {} // no commit text: DPM commits nothing
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape(), ['start', 'source', 'call:no-commit-text'])
  // You commit by hand and adopt it before DPM commits anything.
  w.commits.h1 = { tree: 'T1', parents: ['c0'] }
  w.clone.head = 'h1'
  w.commits.q1 = { tree: 'TQ', parents: [] }
  w.remote = 'q1' // someone else's branch of the same name
  await dpm.command('w', 't', 'app', 'adopt')
  await idle()
  assert.deepEqual(w.calls.filter((c) => c.op === 'push'), [{ op: 'push', sha: 'h1', lease: undefined }])
  assert.deepEqual(w.shape().slice(-3), ['step:push', 'fail:git', 'call:external'])
  assert.equal(w.remote, 'q1')
  assert.equal(w.journal().at(-1).remote, 'q1')
})

test('forge: a rate limit backs off and retries without calling you; another failure calls forge-failed', async () => {
  const w = world('forge-fails')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.throws.openPr = [forgeError('API rate limit exceeded', 'rate-limit'), forgeError('API rate limit exceeded', 'rate-limit')]
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape().slice(-2), ['step:open-pr', 'fail:forge'])
  assert.match(w.journal().at(-1).detail, /rate-limit: retried in 60 s/)
  assert.deepEqual(w.notes, [])
  w.setQuiet(true) // no decision while the backoff runs
  await idle()
  assert.equal(w.journal().at(-1).kind, 'fail')
  assert.deepEqual(await w.fire(), [60_000])
  assert.deepEqual(w.shape().slice(-2), ['step:open-pr', 'fail:forge'])
  assert.deepEqual(await w.fire(), [120_000], 'doubled')
  assert.deepEqual(w.shape().slice(-2), ['step:open-pr', 'pr'])

  // Not auth or a rate limit: you are called.
  dpm.stop()
  const w2 = world('forge-fails-2')
  const d2 = await w2.boot()
  await d2.setConfig('e1', NO_REVIEW)
  w2.throws.openPr = [forgeError('HTTP 422: Validation Failed')]
  w2.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w2.shape().slice(-3), ['step:open-pr', 'fail:forge', 'call:forge-failed'])
  assert.equal(w2.journal().at(-2).detail, 'HTTP 422: Validation Failed — gh: HTTP 422: Validation Failed')
  assert.deepEqual(w2.notes.map((n) => n.kind), ['called'])
})

test('the approval is withdrawn (by dpm) when the working tree moves, and does not come back', async () => {
  const w = world('unapprove')
  w.rpmOn.add('e1')
  const dpm = await w.boot()
  await dpm.setConfig('e1', { deliver: true })
  w.clone.tree = 'T1'
  w.mark('e1', 1, 'c0')
  await idle()
  // The commit's hold is refused: a session started.
  const hold = w.ports.sessions.hold
  w.ports.sessions.hold = (...a) => ((w.quiet = false), hold(...a))
  await dpm.approve('w', 't', 'app', true)
  await idle()
  assert.deepEqual(w.shape(), ['start', 'source', 'approve', 'step:commit', 'fail:not-quiet'])
  w.ports.sessions.hold = hold
  w.clone.tree = 'T1b' // the session edits
  w.setQuiet(true)
  await idle()
  const j = w.journal()
  assert.deepEqual(w.shape().slice(5), ['unapprove', 'call:uncovered'])
  assert.deepEqual([j[5].by, j[5].comment], ['dpm', 'the working tree changed after the approval'])
  w.clone.tree = 'T1'
  await dpm.command('w', 't', 'app', 'resume')
  await idle()
  const v = dpm.state('w', 't', 'app')
  assert.equal(v.state.approval, undefined)
  assert.equal(v.status.next.why, 'needs-approval')
})

test('stop while the commit runs: fail interrupted, end stopped; the late result is dropped and the hold released', async () => {
  const w = world('stop-step')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  let open
  w.gate.commitTrees = new Promise((r) => (open = r))
  w.turn('e1', 'T1')
  await idle()
  assert.equal(dpm.stepRunning('w', 't'), true)
  await dpm.command('w', 't', 'app', 'stop')
  assert.deepEqual(w.shape(), ['start', 'source', 'step:commit', 'command:stop', 'fail:interrupted', 'end:stopped'])
  open()
  await idle()
  assert.equal(w.journal().length, 6, 'no result after the end')
  assert.equal(w.held.size, 0)
  assert.equal(dpm.stepRunning('w', 't'), false)
})

test('F1 · a stop in one scope does not cancel the same step key of another scope', async () => {
  const w = world('cut-key')
  w.facts.e3 = { id: 'e3', ws: 'w', task: 't2', title: 'Other scope', role: 'executor', writeRepos: ['app'], state: 'started' }
  w.proposals.e3 = { commit: { subject: 'Other change' } }
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  await dpm.setConfig('e3', NO_REVIEW)
  let open
  w.gate.commitTrees = new Promise((r) => (open = r))
  w.turn('e1', 'T1')
  await idle()
  await dpm.command('w', 't', 'app', 'stop')
  w.clone.tree = 'T0'
  w.turn('e3', 'T1') // scope t2 runs its own app:1:1
  await idle()
  assert.equal(w.journal(1, 't2')[2].key, 'app:1:1')
  open()
  await idle()
  assert.deepEqual(w.shape(1, 't').slice(-2), ['fail:interrupted', 'end:stopped'])
  assert.deepEqual(w.shape(1, 't2'), HAPPY, 'the other scope is not stranded')
})

test("F5 · a turn's tree is read when it settles, not behind the unit's queue", async () => {
  const w = world('read-at-settle')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  await dpm.setConfig('e2', { requires: { review: false, approve: false } }) // does not deliver
  let open
  w.gate.fetchDefault = new Promise((r) => (open = r)) // the unit's queue waits on the network
  w.turn('e1', 'T1')
  await idle()
  w.turn('e1', 'T2') // settles while the queue is busy
  await idle()
  w.clone.tree = 'T3' // e2 edits afterwards (no settle yet)
  open()
  await idle()
  const sources = w.journal().filter((e) => e.kind === 'source').map((e) => [e.source.id, e.source.baseTree, e.source.tree])
  assert.deepEqual(sources, [['turn:e1:1', 'T0', 'T1'], ['turn:e1:2', 'T1', 'T2']])
  // T2 → T3 is nobody's: no commit of it under e1's config.
  assert.equal(w.journal().filter((e) => e.kind === 'committed').length, 0)
  assert.deepEqual(w.shape().at(-1), 'call:uncovered')
})

test('F7 · a delivery that could not open keeps every source: the chain is whole when it opens', async () => {
  const w = world('open-retry')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.throws.fetchDefault = [new Error('Could not resolve host: example.com')]
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape(), [])
  assert.equal(w.timers.filter((t) => !t.poll).length, 1, 'a retry is due')
  w.turn('e1', 'T2') // the fetch works now: the delivery opens from turn 1, with both
  await idle()
  assert.deepEqual(w.shape(), ['start', 'source', 'source', 'step:commit', 'committed', 'step:push', 'pushed', 'step:open-pr', 'pr'])
  assert.deepEqual(w.journal()[3].chain, ['turn:e1:1', 'turn:e1:2'])
  assert.deepEqual(await w.fire(), [], 'the retry was cancelled')

  // The retry timer itself opens it, with what it kept.
  const w2 = world('open-retry-timer')
  const d2 = await w2.boot()
  await d2.setConfig('e1', NO_REVIEW)
  w2.throws.fetchDefault = [new Error('Could not resolve host: example.com'), new Error('Could not resolve host: example.com')]
  w2.turn('e1', 'T1')
  await idle()
  w2.turn('e1', 'T2')
  await idle()
  assert.deepEqual(w2.shape(), [])
  assert.deepEqual(await w2.fire(), [120_000], 'the second failure doubled it')
  assert.deepEqual(w2.journal().filter((e) => e.kind === 'source').map((e) => e.source.id), ['turn:e1:1', 'turn:e1:2'])
  assert.equal(w2.journal().find((e) => e.kind === 'committed').commits.length, 2)
})

test('F6 · an approval is withdrawn while paused (or a step runs) when the tree moves; it does not come back', async () => {
  const w = world('unapprove-paused')
  w.rpmOn.add('e1')
  const dpm = await w.boot()
  await dpm.setConfig('e1', { deliver: true })
  w.clone.tree = 'T1'
  w.mark('e1', 1, 'c0')
  await idle()
  let open
  w.gate.push = new Promise((r) => (open = r))
  await dpm.approve('w', 't', 'app', true)
  await idle()
  assert.deepEqual(w.shape().slice(-3), ['step:commit', 'committed', 'step:push'])
  // A new reviewed change, approved while the push runs; then you pause.
  w.clone.tree = 'T2'
  w.mark('e1', 2, 'k1')
  await idle()
  await dpm.approve('w', 't', 'app', true)
  await dpm.command('w', 't', 'app', 'pause')
  w.clone.tree = 'T3' // the Files view
  w.setQuiet(true)
  await idle()
  assert.deepEqual(w.shape().slice(-3), ['approve', 'command:pause', 'unapprove'])
  w.clone.tree = 'T2' // restored
  await dpm.command('w', 't', 'app', 'resume')
  open()
  await idle()
  const v = dpm.state('w', 't', 'app')
  assert.equal(v.state.approval, undefined)
  assert.equal(v.status.next.why, 'needs-approval')
  assert.equal(w.journal().filter((e) => e.kind === 'committed').length, 1, 'T2 is not committed on the old approval')
})

test('F4 · a stop is carried out on recover wherever the crash fell: after its fail, or behind a replayed source', async () => {
  for (const extra of [[], ['source']]) {
    const w = world(`stop-crash-${extra.length}`)
    const dpm = await w.boot()
    await dpm.setConfig('e1', NO_REVIEW)
    w.gate.commitTrees = new Promise(() => {})
    w.turn('e1', 'T1')
    await idle()
    const at = w.journal()[0].at
    /** @type {Record<string, unknown>[]} */
    const lines = [
      { seq: 4, at, by: 'you', kind: 'command', cmd: 'stop' },
      { seq: 5, at, by: 'dpm', kind: 'fail', step: 1, reason: 'interrupted', detail: 'stopped by you' }
    ]
    if (extra.length) lines.push({ seq: 6, at, by: 'dpm', kind: 'source', source: { ...w.journal()[1].source, id: 'turn:e9:9' } })
    fs.appendFileSync(w.file(), lines.map((l) => JSON.stringify(l) + '\n').join(''))
    await w.restart(dpm)
    const shape = w.shape()
    assert.equal(shape.at(-1), 'end:stopped', shape.join(' '))
    assert.equal(shape.filter((x) => x === 'step:commit').length, 1, 'nothing more was committed')
    assert.equal(w.calls.filter((c) => c.op === 'push').length, 0)
  }
})

test('F3 · an agent commit of the same tree on tip, there before the step, is not taken for DPM\'s', async () => {
  const w = world('probe-agent-commit')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.quiet = false
  w.turn('e1', 'T1')
  await idle()
  // The executor commits its change itself, with the very text it proposed.
  w.commits.x1 = { tree: 'T1', parents: ['c0'], message: 'Add the feature\n\nBody.' }
  w.clone.head = 'x1'
  w.hang.commitTrees = 'before'
  w.setQuiet(true)
  await idle()
  assert.deepEqual(w.journal().at(-1), { ...w.journal().at(-1), kind: 'step', what: 'commit', head: 'x1' })
  await w.restart(dpm)
  assert.deepEqual(w.shape().slice(2, 6), ['step:commit', 'fail:interrupted', 'step:commit', 'committed'])
  assert.deepEqual(w.journal()[5].commits.map((c) => c.sha), ['k1'])
  assert.equal(w.remote, 'k1', 'the agent commit object is never pushed')

  // And a commit of the right tree and parent made after the step, but with another message, is not either.
  const w2 = world('probe-message')
  const d2 = await w2.boot()
  await d2.setConfig('e1', NO_REVIEW)
  w2.hang.commitTrees = 'before'
  w2.turn('e1', 'T1')
  await idle()
  w2.commits.x2 = { tree: 'T1', parents: ['c0'], message: 'wip' }
  w2.clone.head = 'x2'
  await w2.restart(d2)
  assert.deepEqual(w2.shape().slice(2, 6), ['step:commit', 'fail:interrupted', 'step:commit', 'committed'])
  assert.equal(w2.remote, 'k1')
})

test('F8 · a non-delivering writer settling while the first delivery opens is recorded (blocked-by-session)', async () => {
  const w = world('open-race')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  await dpm.setConfig('e2', { requires: { review: false, approve: false } }) // does not deliver
  let open
  w.gate.fetchDefault = new Promise((r) => (open = r)) // a slow fetch: no start entry, no retry yet
  w.turn('e1', 'T1')
  await idle()
  w.turn('e2', 'T2')
  await idle()
  open()
  await idle()
  const sources = w.journal().filter((e) => e.kind === 'source').map((e) => [e.source.id, e.source.baseTree, e.source.tree])
  assert.deepEqual(sources, [['turn:e1:1', 'T0', 'T1'], ['turn:e2:2', 'T1', 'T2']])
  assert.deepEqual(dpm.state('w', 't', 'app').status.next, { do: 'wait', why: 'blocked-by-session' })
})

test('F9 · recover does not probe a step a live event started during the recovery', async () => {
  const w = world('recover-live')
  w.facts.e3 = { id: 'e3', ws: 'w', task: 't2', title: 'Other scope', role: 'executor', writeRepos: ['app'], state: 'started' }
  w.ports.sessions.list = () => ['e3', 'e1', 'e2'] // recover replays t2 first
  const first = await w.boot()
  await first.setConfig('e1', NO_REVIEW)
  await first.setConfig('e3', NO_REVIEW)
  first.stop()
  // While DPM was down, e3 settled a turn in t2: its replay is slow.
  w.turn('e3', 'T1', { silent: true })
  w.clone.tree = 'T0'
  let readT2
  w.treeGate.t2 = new Promise((r) => (readT2 = r))
  let pushed
  w.gate.push = new Promise((r) => (pushed = r))
  const dpm = m.createDpm(w.ports, { clock: w.clock, warn: (x) => w.warns.push(x) })
  dpm.onChange(() => w.changes++)
  await dpm.load()
  const recovering = dpm.recover()
  await idle()
  // A live settle in t, while recover still waits on t2: commit, then a push that is in flight.
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape().slice(-1), ['step:push'])
  w.treeGate.t2 = undefined
  readT2()
  await recovering
  await idle()
  pushed()
  await idle()
  assert.deepEqual(w.shape(), HAPPY, 'no probe, no fail interrupted, one push')
  assert.equal(w.calls.filter((c) => c.op === 'push').length, 1)
})

test('F10 · a recovered commit carries the config decided with it, not the sessions\' config now', async () => {
  const w = world('recover-config')
  const dpm = await w.boot()
  await dpm.setConfig('e1', { ...NO_REVIEW, draft: true })
  w.hang.commitTrees = 'after'
  w.turn('e1', 'T1')
  await idle()
  assert.equal(w.journal()[2].config.draft, true)
  await dpm.setConfig('e1', { draft: false }) // while the commit runs
  await w.restart(dpm)
  assert.deepEqual(w.shape(), HAPPY)
  assert.equal(w.journal()[3].config.draft, true)
  assert.equal(w.calls.find((c) => c.op === 'openPr').draft, true)
})

test('F11 · the opening fetch runs only under the hold: not while a writer is busy, then at the quiet boundary', async () => {
  const w = world('open-hold')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.quiet = false // e2 is mid-turn
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape(), [])
  assert.equal(w.calls.filter((c) => c.op === 'fetchDefault').length, 0, 'nothing written into a busy clone')
  w.setQuiet(true)
  await idle()
  assert.deepEqual(w.shape(), HAPPY)
  assert.deepEqual(w.fetchedHeld, [true])
})

test('F12 · needs-approval is notified once per tree in a delivery, even when an earlier tree comes back', async () => {
  const w = world('ask-once')
  w.rpmOn.add('e1')
  w.commits.b1 = { tree: 'T1', parents: ['c0'] }
  w.commits.b2 = { tree: 'T2', parents: ['b1'] }
  const dpm = await w.boot()
  await dpm.setConfig('e1', { deliver: true })
  w.clone.tree = 'T1'
  w.mark('e1', 1, 'c0')
  await idle()
  w.clone.tree = 'T2'
  w.mark('e1', 2, 'b1')
  await idle()
  w.clone.tree = 'T1'
  w.mark('e1', 3, 'b2')
  await idle()
  assert.equal(dpm.state('w', 't', 'app').status.next.why, 'needs-approval')
  assert.deepEqual(w.notes.filter((n) => n.kind === 'needs-approval').length, 2)
})

test('F13 · adopt is refused while a step runs: the push, its result and its probe stay about one tip', async () => {
  const w = world('adopt-during-push')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  let open
  w.gate.push = new Promise((r) => (open = r))
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape().slice(-1), ['step:push'])
  w.commits.b9 = { tree: 'T9', parents: ['c0'] }
  w.clone = { head: 'b9', tree: 'T9', branchRef: 'refs/heads/t' }
  await assert.rejects(dpm.command('w', 't', 'app', 'adopt'), /step of app is running/)
  open()
  await idle()
  // The push of k1 lands as k1's; then your history is nobody's change until you adopt it.
  assert.deepEqual(w.shape().slice(-4), ['pushed', 'step:open-pr', 'pr', 'call:uncovered'])
  assert.equal(w.journal().find((e) => e.kind === 'pushed').sha, 'k1')
  // Now it is taken, and its push is leased on what was pushed.
  await dpm.command('w', 't', 'app', 'adopt')
  await idle()
  assert.deepEqual(w.calls.filter((c) => c.op === 'push').at(-1), { op: 'push', sha: 'b9', lease: 'k1' })
})

test('F14 · sources waiting for a delivery to open survive a restart; a crash between start and sources is repaired', async () => {
  const w = world('waiting-restart')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.throws.fetchDefault = [new Error('Could not resolve host: example.com'), new Error('Could not resolve host: example.com')]
  w.turn('e1', 'T1')
  await idle()
  w.turn('e1', 'T2')
  await idle()
  const file = path.join(w.root, 'w', 't', 'dpm', 'units', 'app', 'waiting.json')
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).map((x) => x.id), ['turn:e1:1', 'turn:e1:2'])
  // Restart: recover replays only the last settle, the file brings the first one back.
  await w.restart(dpm)
  assert.deepEqual(w.journal().filter((e) => e.kind === 'source').map((e) => e.source.id), ['turn:e1:1', 'turn:e1:2'])
  assert.deepEqual(w.journal().find((e) => e.kind === 'committed').commits.map((c) => c.source), ['turn:e1:1', 'turn:e1:2'])
  assert.equal(fs.existsSync(file), false, 'gone once journaled')

  // A crash after the start entry, before its sources: recover journals them from the file.
  const w2 = world('waiting-start')
  const d2 = await w2.boot()
  await d2.setConfig('e1', NO_REVIEW)
  w2.throws.fetchDefault = [new Error('Could not resolve host: example.com')]
  w2.turn('e1', 'T1')
  await idle()
  const kept = JSON.parse(fs.readFileSync(path.join(w2.root, 'w', 't', 'dpm', 'units', 'app', 'waiting.json'), 'utf8'))
  d2.stop()
  fs.writeFileSync(w2.file(), JSON.stringify({ seq: 1, at: kept[0].at, by: 'dpm', kind: 'start', ws: 'w', task: 't', repo: 'app', n: 1, method: 'pr', delivered: { commit: 'c0', tree: 'T0' } }) + '\n')
  w2.last = {} // nothing to replay: only the file knows the source
  await w2.boot()
  assert.deepEqual(w2.shape(), HAPPY)
})

test('F15 · a stopped delivery\'s late rate limit sets no backoff for the next delivery of the unit', async () => {
  const w = world('stale-backoff')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  let fail
  w.gate.openPr = new Promise((_, rej) => (fail = rej))
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape().slice(-1), ['step:open-pr'])
  await dpm.command('w', 't', 'app', 'stop')
  // Delivery 2 opens and gets as far as its push.
  let pushed
  w.gate.push = new Promise((r) => (pushed = r))
  w.gate.openPr = undefined
  w.remote = undefined // the stopped branch was deleted on the forge
  w.clone.tree = 'T0'
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape(2).slice(-1), ['step:push'])
  fail(forgeError('API rate limit exceeded', 'rate-limit')) // delivery 1's request, at last
  await idle()
  pushed()
  await idle()
  assert.deepEqual(w.shape(2).slice(-3), ['pushed', 'step:open-pr', 'pr'])
  assert.deepEqual(w.timers.filter((t) => !t.off && !t.poll).map((t) => t.ms), [], 'no backoff')
  assert.deepEqual(w.polling(), [60_000], 'delivery 2 polls its PR')
  assert.deepEqual(w.shape(1).slice(-2), ['fail:interrupted', 'end:stopped'])
})

test('a deleted session: its config stays while the open delivery has its source, and the unit is decided again', async () => {
  const w = world('deleted')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  await dpm.setConfig('e2', NO_REVIEW)
  w.quiet = false // e2's turn lands while e1 is still busy
  w.turn('e2', 'T1')
  await idle()
  assert.deepEqual(w.shape(), [], 'the opening fetch waits for the hold (§9)')
  // e1 goes away; the clone is quiet now, and the delete is the boundary that opens and delivers it.
  delete w.facts.e1
  w.quiet = true
  for (const fn of w.listeners.deleted) fn('e1')
  await idle()
  assert.deepEqual(w.shape(), HAPPY)
  delete w.facts.e2
  for (const fn of w.listeners.deleted) fn('e2')
  await idle()
  assert.ok(fs.existsSync(path.join(w.root, 'w', 't', 'dpm', 'sessions', 'e2.json')), 'kept: the open delivery has its source')
  assert.equal(fs.existsSync(path.join(w.root, 'w', 't', 'dpm', 'sessions', 'e1.json')), false, 'dropped: no source of e1')
})

// --- T10: the watch (§5.3) ---------------------------------------------------------------------------------------

const AUTO = { deliver: true, requires: { review: false, approve: true }, autoMerge: true }

/** `<ws>/dpm-queue.json` with these items of `app` (T11 writes it; here it is given). */
function queueFile(w, order) {
  fs.mkdirSync(path.join(w.root, 'w'), { recursive: true })
  fs.writeFileSync(path.join(w.root, 'w', 'dpm-queue.json'), JSON.stringify({ app: { order, paused: false } }))
}

/** Boot, a delivering e1, one turn: committed, pushed, PR #12 open — the watch starts. */
async function prOpen(name, config = NO_REVIEW) {
  const w = world(name)
  const dpm = await w.boot()
  await dpm.setConfig('e1', config)
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape(), HAPPY)
  return { w, dpm }
}

/** The last entry of `kind`. */
const lastOf = (w, kind, n = 1) => w.journal(n).filter((e) => e.kind === kind).at(-1)

test('the poller: 60 s while pending, 10 min once settled; journaled only on change; not while paused or stopped; every poll decides', async () => {
  const { w, dpm } = await prOpen('poll')
  assert.deepEqual(w.polling(), [60_000], 'nothing read yet: the fast cadence')
  assert.deepEqual(await w.poll(), [60_000])
  assert.deepEqual(w.calls.filter((c) => c.op === 'view').map((c) => c.n), [12])
  assert.deepEqual(lastOf(w, 'poll').facts, { state: 'open', head: 'k1', mergeable: 'clean', checks: 'pending', failed: [], review: 'none' })
  assert.equal(lastOf(w, 'poll').by, 'forge')
  await w.poll()
  assert.equal(w.journal().filter((e) => e.kind === 'poll').length, 1, 'the same facts are not journaled again')
  assert.deepEqual(w.polling(), [60_000], 'still pending')

  w.pr.checks = 'green'
  await w.poll()
  assert.equal(w.journal().filter((e) => e.kind === 'poll').length, 2)
  assert.deepEqual(w.polling(), [600_000], 'green and clean: the slow cadence')
  assert.deepEqual(dpm.state('w', 't', 'app').status.next, { do: 'wait', why: 'ready' })

  await dpm.command('w', 't', 'app', 'pause')
  await idle()
  assert.deepEqual(w.polling(), [], 'not while paused')
  await dpm.command('w', 't', 'app', 'resume')
  await idle()
  assert.deepEqual(w.polling(), [600_000])
  dpm.stop()
  assert.deepEqual(w.polling(), [], 'only while the app runs')
})

test('the poller backs off on a rate limit without calling you; another failure calls forge-failed once', async () => {
  const { w } = await prOpen('poll-fails')
  w.throws.view = [forgeError('API rate limit exceeded', 'rate-limit'), forgeError('API rate limit exceeded', 'rate-limit')]
  await w.poll()
  assert.deepEqual(w.polling(), [60_000])
  await w.poll()
  assert.deepEqual(w.polling(), [120_000], 'doubled')
  assert.equal(w.journal().length, HAPPY.length, 'nothing journaled, nobody called')
  await w.poll()
  assert.equal(lastOf(w, 'poll').facts.checks, 'pending')
  assert.deepEqual(w.polling(), [60_000], 'reset by a poll that worked')

  w.throws.view = [forgeError('HTTP 502'), forgeError('HTTP 502')]
  await w.poll()
  await w.poll()
  assert.deepEqual(w.shape().filter((k) => k.startsWith('call')), ['call:forge-failed'], 'called once')
  assert.match(lastOf(w, 'call').detail, /reading PR #12: HTTP 502/)
})

test('a poll read before a push is not journaled after it (the old head is not taken for external)', async () => {
  const { w } = await prOpen('poll-stale')
  let release
  w.gate.view = new Promise((r) => (release = r))
  const polled = w.poll()
  await idle()
  w.turn('e1', 'T2') // committed and pushed while the view is in flight
  await idle()
  assert.equal(w.remote, 'k2')
  w.pr.checks = 'green'
  const stale = { ...w.pr }
  release()
  await polled
  await idle()
  assert.equal(w.journal().some((e) => e.kind === 'poll'), false, stale.checks)
  assert.equal(w.journal().some((e) => e.kind === 'call'), false)
})

// --- T10: rerun and fix(ci) (§5.4) ---------------------------------------------------------------------------------

test('red → fix(ci) at once with the log (§16 R1: no blind rerun); the answer; the fix commits into the same PR', async () => {
  const { w, dpm } = await prOpen('fix-ci')
  w.pr.checks = 'red'
  w.pr.failed = [{ name: 'test', run: 7 }, { name: 'lint', run: 7 }, { name: 'e2e', run: 9 }]
  await w.poll()
  assert.deepEqual(w.shape().slice(-3), ['poll', 'step:fix', 'fix'])
  assert.equal(w.calls.filter((c) => c.op === 'rerunFailed').length, 0, 'nothing is rerun')
  assert.deepEqual(w.calls.find((c) => c.op === 'failedLogs'), { op: 'failedLogs', runs: [7, 9], maxChars: 24 * 1024 })
  const step = w.journal().at(-2)
  const fix = w.journal().at(-1)
  assert.deepEqual([step.why, fix.why, fix.to, fix.key, fix.attempt, fix.drafted], ['ci', 'ci', 'e1', 'app:1:4', 1, undefined])
  assert.equal(w.messages.length, 1)
  const msg = w.messages[0]
  assert.deepEqual([msg.id, msg.key, msg.line], ['e1', 'app:1:4', { kind: 'fix-sent', label: 'CI red → fix sent' }])
  assert.match(msg.text, /CI is red on PR #12/)
  assert.match(msg.text, /error: test failed/)
  assert.match(msg.text, /- e2e \(run 9\)/)
  assert.equal(w.overrides.length, 0, 'no base override for a CI fix')
  assert.deepEqual(dpm.state('w', 't', 'app').status.next, { do: 'wait', why: 'busy' })

  // Nothing else is sent while the fix is open, however often the forge is read.
  await w.poll()
  assert.equal(w.messages.length, 1)

  // The fix's turn settles with changes (RPM off): the answer, then its source, a commit, the push.
  w.sentState.e1['app:1:4'] = 'taken'
  w.turn('e1', 'T2', { origin: 'dpm', key: 'app:1:4' })
  await idle()
  assert.deepEqual(w.shape().slice(-6), ['answer', 'source', 'step:commit', 'committed', 'step:push', 'pushed'])
  assert.deepEqual([lastOf(w, 'answer').key, lastOf(w, 'answer').outcome], ['app:1:4', 'changes'])
  assert.equal(w.remote, 'k2')
  assert.equal(w.prs.length, 1, 'the same PR')

  // The new head is red as well: another fix, never a rerun.
  await w.poll()
  assert.deepEqual(w.shape().slice(-3), ['poll', 'step:fix', 'fix'])
  assert.equal(lastOf(w, 'fix').attempt, 2)
})

test('§16 R1: Retry after a ci fix answered without changes reruns the failed jobs of that head once', async () => {
  const { w, dpm } = await prOpen('rerun-asked')
  w.pr.checks = 'red'
  w.pr.failed = [{ name: 'test', run: 7 }, { name: 'e2e', run: 9 }]
  await w.poll()
  w.turn('e1', 'T1', { origin: 'dpm', key: lastOf(w, 'fix').key, outcome: 'no_changes' })
  await idle()
  assert.deepEqual(w.shape().slice(-2), ['answer', 'call:fix-no-change'])
  assert.match(dpm.state('w', 't', 'app').status.text, /Retry reruns the failed jobs once/)
  await dpm.command('w', 't', 'app', 'retry')
  await idle()
  assert.deepEqual(w.shape().slice(-3), ['command:retry', 'step:rerun', 'rerun'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'rerunFailed').map((c) => c.run), [7, 9])
  assert.deepEqual(w.polling(), [60_000], 'the rerun is judged by the next poll')
  // Still red after it: a fix again, not another rerun.
  await w.poll()
  assert.deepEqual(w.shape().slice(-3), ['poll', 'step:fix', 'fix'])
  assert.equal(w.calls.filter((c) => c.op === 'rerunFailed').length, 2)
})

test('fix-limit: at fixAttempts you are called; retry restarts the budget', async () => {
  const { w, dpm } = await prOpen('fix-limit', { ...NO_REVIEW, fixAttempts: 1 })
  w.pr.checks = 'red'
  w.pr.failed = [{ name: 'test', run: 7 }]
  await w.poll()
  await w.poll()
  assert.equal(lastOf(w, 'fix').attempt, 1)
  w.turn('e1', 'T2', { origin: 'dpm', key: lastOf(w, 'fix').key })
  await idle()
  await w.poll() // red on k2: rerun
  await w.poll() // still red: the budget is spent
  assert.deepEqual(w.shape().slice(-2), ['poll', 'call:fix-limit'])
  assert.equal(lastOf(w, 'call').detail, '1 fix sent in this delivery')
  assert.deepEqual(w.lines.at(-1), { id: 'e1', kind: 'called', label: 'delivery needs you · fixes ran out' })
  await dpm.command('w', 't', 'app', 'retry')
  await idle()
  assert.deepEqual(w.shape().slice(-3), ['command:retry', 'step:fix', 'fix'])
  assert.equal(lastOf(w, 'fix').attempt, 1, 'attempts count since the retry')
})

test('fix-no-change: a fix answered without changes calls you; a new source clears it', async () => {
  const { w, dpm } = await prOpen('fix-no-change')
  w.pr.checks = 'red'
  w.pr.failed = [{ name: 'test', run: 7 }]
  await w.poll()
  await w.poll()
  const key = lastOf(w, 'fix').key
  w.turn('e1', 'T1', { origin: 'dpm', key, outcome: 'no_changes' })
  await idle()
  assert.deepEqual(w.shape().slice(-2), ['answer', 'call:fix-no-change'])
  assert.equal(lastOf(w, 'call').detail, 'the fix\'s turn ended "no_changes"')
  // You fix it yourself in the session: the source clears the call, and it is committed.
  w.turn('e1', 'T3')
  await idle()
  assert.deepEqual(w.shape().slice(-5), ['source', 'step:commit', 'committed', 'step:push', 'pushed'])
  assert.equal(dpm.state('w', 't', 'app').state.called, undefined)
})

test('a fix nobody can answer any more is answered cancelled: the message dropped, the session deleted', async () => {
  const { w } = await prOpen('fix-lost')
  w.pr.checks = 'red'
  w.pr.failed = [{ name: 'test', run: 7 }]
  await w.poll()
  await w.poll()
  delete w.sentState.e1 // Esc in the session dropped the queued message
  w.setQuiet(true)
  await idle()
  assert.deepEqual(w.shape().slice(-2), ['answer', 'call:fix-no-change'])
  assert.deepEqual([lastOf(w, 'answer').outcome, lastOf(w, 'answer').comment], ['cancelled', 'the fix message was dropped before a turn took it'])
})

test('ci-timeout: checks pending over 2 h after the push call you; external: a head nobody pushed; changes requested', async () => {
  const a = await prOpen('ci-timeout')
  await a.w.poll()
  a.w.now = T0 + 2 * 60 * 60 * 1000 + 1
  await a.w.poll()
  assert.deepEqual(a.w.shape().slice(-1), ['call:ci-timeout'])
  assert.equal(lastOf(a.w, 'call').detail, 'checks pending for 120 min')

  const b = await prOpen('external-head')
  b.w.commits.x1 = { tree: 'TX', parents: ['k1'] }
  b.w.remote = 'x1' // someone pushed to the branch
  await b.w.poll()
  assert.deepEqual(b.w.shape().slice(-2), ['poll', 'call:external'])
  const call = lastOf(b.w, 'call')
  assert.deepEqual([call.remote, call.detail], ['x1', "the PR's head is x1, not the pushed k1"])
  // Retry pushes over exactly that head (§5.2).
  await b.dpm.command('w', 't', 'app', 'retry')
  await idle()
  assert.deepEqual(b.w.calls.filter((c) => c.op === 'push').at(-1), { op: 'push', sha: 'k1', lease: 'x1' })
  assert.equal(b.w.remote, 'k1')

  const c = await prOpen('changes-requested')
  c.w.pr.checks = 'green'
  c.w.pr.review = 'changes'
  await c.w.poll()
  assert.deepEqual(c.w.shape().slice(-1), ['call:changes-requested'])
  assert.equal(lastOf(c.w, 'call').detail, 'a review on PR #12 requests changes')
})

test('closed without a merge: end closed, its line and notification; the polls stop', async () => {
  const { w, dpm } = await prOpen('closed')
  w.pr.state = 'closed'
  await w.poll()
  assert.deepEqual(w.shape().slice(-2), ['poll', 'end:closed'])
  assert.deepEqual(w.lines.at(-1), { id: 'e1', kind: 'closed', label: 'PR #12 closed without a merge' })
  assert.deepEqual(w.notes.at(-1), { kind: 'closed', text: 'app · PR #12 closed without a merge', sessionId: 'e1' })
  assert.deepEqual(w.polling(), [])
  assert.equal(dpm.state('w', 't', 'app').state.ended, 'closed')
})

test('merged outside DPM: reset to the merge commit under the hold, end merged; delivery 2 starts from it', async () => {
  const { w, dpm } = await prOpen('merged-outside')
  // Squashed on the forge: one commit of the head's tree on the default branch.
  w.commits.s1 = { tree: 'T1', parents: ['c0'] }
  w.originDefault = 's1'
  w.pr.state = 'merged'
  w.pr.mergeCommit = 's1'
  await w.poll()
  assert.deepEqual(w.shape().slice(-4), ['poll', 'step:reset', 'reset', 'end:merged'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'resetSoft'), [{ op: 'resetSoft', to: 's1', held: true }])
  assert.equal(lastOf(w, 'reset').commit, 's1')
  assert.equal(w.clone.head, 's1')
  assert.deepEqual(w.lines.at(-1), { id: 'e1', kind: 'merged', label: 'merged #12' })
  assert.deepEqual(w.notes.at(-1), { kind: 'merged', text: 'app · merged #12', sessionId: 'e1' })
  assert.deepEqual(w.polling(), [])
  // The end reaches the port whoever merged: the `pr.merged` site (agent events §4).
  assert.deepEqual(w.ended.map((n) => [n.why, n.method, n.pr?.number]), [['merged', 'pr', 12]])

  w.remote = undefined // the forge deleted the merged branch
  w.turn('e1', 'T2')
  await idle()
  assert.deepEqual(w.journal(2)[0].delivered, { commit: 's1', tree: 'T1' })
  assert.deepEqual(w.shape(2), HAPPY)
  assert.equal(dpm.units('w', 't')[0].n, 2)

  // §16 R4: merged with other content (it was behind, or pushed from outside): the delivery still ends merged;
  // the clone's ref moves to the merge, and what differs stays in its working tree.
  const o = await prOpen('merged-other')
  o.w.commits.s2 = { tree: 'T9', parents: ['c0'] }
  o.w.pr.state = 'merged'
  o.w.pr.mergeCommit = 's2'
  o.w.originDefault = 's2'
  await o.w.poll()
  assert.deepEqual(o.w.shape().slice(-3), ['step:reset', 'reset', 'end:merged'])
  assert.match(lastOf(o.w, 'reset').comment, /changes beyond the merge/)
})

test('§16 R8: merged with a newer default: the clone\'s own changes carried; the next delivery starts from them', async () => {
  const { w, dpm } = await prOpen('carry')
  // Merged on the forge after the default moved on: the merge has content the clone lacks.
  w.commits.m1 = { tree: 'TM', parents: ['c0', 'k1'] }
  w.originDefault = 'm1'
  w.carryTree = 'TMC' // the merge plus what the clone had beyond the PR head
  Object.assign(w.pr, { state: 'merged', mergeCommit: 'm1' })
  await w.poll()
  assert.deepEqual(w.shape().slice(-3), ['step:reset', 'reset', 'end:merged'])
  // The clone held the delivered tip: what is carried was delivered here.
  assert.deepEqual(lastOf(w, 'reset').kept, { tree: 'TMC', covered: true })
  assert.match(lastOf(w, 'reset').comment, /carried onto the merge/)
  // A session goes on from there: delivery 2 takes the carry, and its first chain starts at it.
  w.remote = undefined
  w.turn('e1', 'T3')
  await idle()
  assert.deepEqual(w.shape(2).slice(0, 4), ['start', 'source', 'carry', 'step:commit'])
  assert.equal(dpm.state('w', 't', 'app').state.unmarked, false)

  // The clone held changes no source accepted (by hand): carried, not covered — delivered, never merged by itself.
  const o = await prOpen('carry-unreviewed')
  o.w.commits.m1 = { tree: 'TM', parents: ['c0', 'k1'] }
  o.w.originDefault = 'm1'
  o.w.carryTree = 'TMH'
  o.w.clone.tree = 'TH'
  Object.assign(o.w.pr, { state: 'merged', mergeCommit: 'm1' })
  await o.w.poll()
  assert.deepEqual(lastOf(o.w, 'reset').kept, { tree: 'TMH', covered: false })
  o.w.remote = undefined
  o.w.turn('e1', 'T4')
  await idle()
  assert.deepEqual(o.w.shape(2).slice(0, 4), ['start', 'source', 'carry', 'step:commit'])
  assert.equal(o.dpm.state('w', 't', 'app').state.unmarked, true)
})

// --- T10: fix(conflict), the draft, update (§5.4, §7) ---------------------------------------------------------------

test('fix(conflict): the default fetched under the hold first, RPM\'s override before the send; the answer merges onto', async () => {
  const { w } = await prOpen('fix-conflict')
  w.commits.c1 = { tree: 'Tmain', parents: ['c0'] }
  w.originDefault = 'c1'
  w.pr.checks = 'green'
  w.pr.mergeable = 'conflict'
  w.calls.length = 0
  await w.poll()
  assert.deepEqual(w.shape().slice(-3), ['poll', 'step:fix', 'fix'])
  const step = w.journal().at(-2)
  assert.deepEqual([step.why, step.onto, step.branch], ['conflict', { commit: 'c1', tree: 'Tmain' }, 'main'])
  assert.deepEqual(lastOf(w, 'fix').onto, { commit: 'c1', tree: 'Tmain' })
  assert.equal(w.fetchedHeld.at(-1), true)
  assert.deepEqual(w.calls.filter((c) => ['fetchDefault', 'setBaseOverride', 'send'].includes(c.op)).map((c) => c.op), ['fetchDefault', 'setBaseOverride', 'send'])
  assert.deepEqual(w.overrides, [{ executor: 'e1', key: 'app:1:4', base: [{ repo: 'app', commit: 'c1' }] }])
  assert.match(w.messages[0].text, /Merge `origin\/main` \(`c1`\) into your branch/)
  assert.deepEqual(w.messages[0].line, { kind: 'fix-sent', label: 'conflict → fix sent' })

  // The agent merged origin/main (its HEAD descends from onto): the source starts at onto, the commit is a merge.
  w.commits.a1 = { tree: 'TR', parents: ['k1', 'c1'] }
  w.turn('e1', 'TR', { origin: 'dpm', key: 'app:1:4', head: 'a1' })
  await idle()
  assert.deepEqual(w.shape().slice(-6), ['answer', 'source', 'step:commit', 'committed', 'step:push', 'pushed'])
  const src = lastOf(w, 'source').source
  assert.deepEqual([src.base, src.baseTree, src.tree], ['c1', 'Tmain', 'TR'])
  const commit = w.calls.find((c) => c.op === 'commitTrees')
  assert.deepEqual(commit.commits.map((k) => [k.tree, k.extraParent]), [['TR', 'c1']])
  assert.deepEqual(w.commits[w.remote].parents, ['k1', 'c1'])
})

test('fix(conflict) waits for quiet: the fetch writes into the clone', async () => {
  const { w } = await prOpen('fix-conflict-busy')
  w.pr.checks = 'green'
  w.pr.mergeable = 'conflict'
  w.quiet = false
  const fetches = () => w.calls.filter((c) => c.op === 'fetchDefault').length
  const before = fetches()
  await w.poll()
  assert.deepEqual(w.shape().slice(-1), ['poll'])
  assert.equal(fetches(), before, 'no fetch while a session works on the clone')
  w.setQuiet(true)
  await idle()
  assert.deepEqual(w.shape().slice(-2), ['step:fix', 'fix'])
})

test('session-gone: the last source\'s session is gone — a draft copied from another writer, with the brief; its first turn answers', async () => {
  const { w, dpm } = await prOpen('draft')
  await dpm.setConfig('e2', NO_REVIEW)
  w.prompts.e1 = ['Build the feature']
  w.prompts.e2 = ['Help with the tests']
  w.pr.checks = 'red'
  w.pr.failed = [{ name: 'test', run: 7 }]
  delete w.facts.e1
  for (const fn of w.listeners.deleted) fn('e1')
  await idle()
  await w.poll()
  assert.deepEqual(w.shape().slice(-3), ['step:fix', 'fix', 'call:session-gone'])
  const fix = lastOf(w, 'fix')
  assert.deepEqual([fix.to, fix.drafted], ['d1', true])
  const d = w.drafts[fix.key]
  assert.deepEqual([d.from, d.title], ['e2', 'Fix CI · app PR #12'])
  assert.match(d.prompt, /The session that made the change is gone/)
  assert.match(d.prompt, /Help with the tests/)
  assert.match(d.prompt, /error: test failed/)
  assert.equal(w.messages.length, 0, 'nothing is sent, the draft does not run')
  assert.match(lastOf(w, 'call').detail, /drafted "Fix CI · app PR #12" from Helper/)
  assert.deepEqual(w.notes.at(-1), { kind: 'called', text: 'app · delivery needs you · session gone', sessionId: 'd1' })
  assert.match(dpm.state('w', 't', 'app').status.text, /start the drafted session with the fix/)

  // You start the draft; its first turn is the fix's answer.
  await dpm.command('w', 't', 'app', 'resume')
  w.facts.d1.state = 'started'
  w.proposals.d1 = { commit: { subject: 'Fix the test' } }
  w.turn('d1', 'T2')
  await idle()
  assert.deepEqual([lastOf(w, 'answer').key, lastOf(w, 'answer').outcome], [fix.key, 'changes'])
  assert.deepEqual(w.shape().slice(-5), ['source', 'step:commit', 'committed', 'step:push', 'pushed'])

  // No executor left to copy: session-gone at once, no step.
  const n = await prOpen('draft-none')
  n.w.pr.checks = 'red'
  n.w.pr.failed = [{ name: 'test', run: 7 }]
  delete n.w.facts.e1
  delete n.w.facts.e2
  await n.w.poll()
  assert.deepEqual(n.w.shape().slice(-1), ['call:session-gone'])
  assert.match(n.dpm.state('w', 't', 'app').status.text, /start an executor in this scope, then Retry/)
  assert.equal(n.w.calls.some((c) => c.op === 'draftExecutor'), false)
})

test('update: behind at the head of the queue — update-branch on the pushed sha, the clone fast-forwards under the hold', async () => {
  const w = world('update')
  queueFile(w, ['t#1'])
  const dpm = await w.boot()
  await dpm.setConfig('e1', AUTO)
  w.turn('e1', 'T1')
  await idle()
  await dpm.approve('w', 't', 'app', true)
  await idle()
  w.commits.c1 = { tree: 'Tmain', parents: ['c0'] }
  w.originDefault = 'c1'
  w.pr.checks = 'green'
  w.pr.mergeable = 'behind'
  await w.poll()
  assert.deepEqual(w.shape().slice(-3), ['poll', 'step:update', 'updated'])
  assert.deepEqual(w.calls.find((c) => c.op === 'updateBranch'), { op: 'updateBranch', n: 12, expectedHead: 'k1' })
  const sha = w.remote
  assert.deepEqual(w.commits[sha].parents, ['k1', 'c1'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'fetchBranch' || c.op === 'fastForward').map((c) => [c.op, c.held]), [['fetchBranch', true], ['fastForward', true]])
  assert.deepEqual([lastOf(w, 'updated').sha, lastOf(w, 'updated').tree], [sha, 'TU'])
  assert.deepEqual([w.clone.head, w.clone.tree], [sha, 'TU'])
  const v = dpm.state('w', 't', 'app')
  assert.deepEqual([v.state.tip.commit, v.state.pushed.sha, v.state.facts], [sha, sha, undefined], 'the update is the pushed head; its checks are read anew')
  assert.equal(w.held.size, 0)
  // The new head is polled; a push of it is not needed.
  w.pr.mergeable = 'clean'
  w.pr.checks = 'pending'
  await w.poll()
  assert.deepEqual(w.shape().slice(-1), ['poll'])
  assert.equal(w.calls.filter((c) => c.op === 'push').length, 1)
  assert.deepEqual(dpm.queue('w').repos[0].order, ['t#1'], 'its own update keeps the head in the queue while the checks run')
})

test('update: a conflict answer is fix(conflict); a failed fast-forward calls you, and the clone you brought up follows on retry without a second update', async () => {
  const w = world('update-conflict')
  queueFile(w, ['t#1'])
  const dpm = await w.boot()
  await dpm.setConfig('e1', AUTO)
  w.turn('e1', 'T1')
  await idle()
  await dpm.approve('w', 't', 'app', true)
  await idle()
  w.pr.checks = 'green'
  w.pr.mergeable = 'behind'
  w.updateAnswer = 'conflict'
  await w.poll()
  assert.deepEqual(w.shape().slice(-5), ['poll', 'step:update', 'fail:conflict', 'step:fix', 'fix'])
  assert.equal(lastOf(w, 'fix').why, 'conflict')

  // F2 · the fast-forward fails after the forge part; you bring the update into the clone yourself and Retry.
  const u = world('update-manual')
  queueFile(u, ['t#1'])
  const d2 = await u.boot()
  await d2.setConfig('e1', AUTO)
  u.turn('e1', 'T1')
  await idle()
  await d2.approve('w', 't', 'app', true)
  await idle()
  u.pr.checks = 'green'
  u.pr.mergeable = 'behind'
  u.ffUnsafe = true
  await u.poll()
  assert.deepEqual(u.shape().slice(-4), ['poll', 'step:update', 'fail:git', 'call:git-failed'])
  const upd = u.remote
  u.clone.head = upd // `git merge --ff-only <sha>` in the session's terminal
  u.clone.tree = 'TU'
  u.pr.mergeable = 'clean'
  u.pr.checks = 'pending'
  await u.poll()
  // The poll; the approval of the old tree goes with the tree (§4.1); no external while the update is half done.
  assert.deepEqual(u.shape().slice(-2), ['poll', 'unapprove'])
  u.ffUnsafe = false
  await d2.command('w', 't', 'app', 'retry')
  await idle()
  assert.deepEqual(u.shape().slice(-4), ['unapprove', 'command:retry', 'step:update', 'updated'])
  assert.equal(u.calls.filter((c) => c.op === 'updateBranch').length, 1, 'update-branch is not called again')
  assert.equal(u.calls.filter((c) => c.op === 'push').length, 1, 'nothing pushed over the update')
  assert.deepEqual([lastOf(u, 'updated').sha, u.remote, u.clone.head], [upd, upd, upd])
})

test('update: a head that is not an update of the pushed sha is external', async () => {
  const w = world('update-foreign')
  queueFile(w, ['t#1'])
  const dpm = await w.boot()
  await dpm.setConfig('e1', AUTO)
  w.turn('e1', 'T1')
  await idle()
  await dpm.approve('w', 't', 'app', true)
  await idle()
  w.pr.checks = 'green'
  w.pr.mergeable = 'behind'
  // update-branch answers ok, but someone else's push lands on the branch at the same time.
  const update = w.ports.forge.updateBranch
  w.ports.forge.updateBranch = async (...a) => {
    const r = await update(...a)
    w.commits.x9 = { tree: 'TX', parents: [w.remote] }
    w.commits.x8 = { tree: 'TX', parents: ['c0'] }
    w.remote = 'x8'
    return r
  }
  await w.poll()
  assert.deepEqual(w.shape().slice(-3), ['step:update', 'fail:git', 'call:external'])
  assert.equal(lastOf(w, 'call').remote, 'x8')
  assert.match(lastOf(w, 'fail').detail, /not a merge commit on the pushed sha/)
  assert.equal(w.calls.some((c) => c.op === 'fastForward'), false)
})

/** A queued, approved, autoMerge delivery with PR #12, green and behind on the forge (not polled yet). */
async function behindAtHead(name) {
  const w = world(name)
  queueFile(w, ['t#1'])
  const dpm = await w.boot()
  await dpm.setConfig('e1', AUTO)
  w.turn('e1', 'T1')
  await idle()
  await dpm.approve('w', 't', 'app', true)
  await idle()
  w.pr.checks = 'green'
  w.pr.mergeable = 'behind'
  return { w, dpm }
}

test("F3 · a push on the pushed sha between the poll and the update is external, not DPM's update", async () => {
  for (const tree of ['TX', 'T1']) { // another tree, and the same tree (which the clone "follows" at once)
    const { w } = await behindAtHead(`update-raced-${tree}`)
    const view = w.ports.forge.view
    let calls = 0
    w.ports.forge.view = async (...a) => {
      const r = await view(...a)
      if (++calls === 1) {
        w.commits.x1 = { tree, parents: ['k1'] }
        w.remote = 'x1' // a collaborator's one-parent commit right after the poll
      }
      return r
    }
    await w.poll()
    assert.deepEqual(w.shape().slice(-3), ['step:update', 'fail:git', 'call:external'])
    assert.equal(lastOf(w, 'call').remote, 'x1')
    assert.equal(w.calls.some((c) => c.op === 'updateBranch' || c.op === 'fastForward'), false)
    assert.equal(w.journal().some((e) => e.kind === 'updated'), false)
  }

  // A merge commit on the pushed sha whose tree is not the merge of its parents: hand-made content.
  const { w } = await behindAtHead('update-handmade')
  w.updateCheck = { tree: 'Tother' }
  await w.poll()
  assert.deepEqual(w.shape().slice(-3), ['step:update', 'fail:git', 'call:external'])
  assert.match(lastOf(w, 'fail').detail, /its tree is not the merge of k1 and c0/)
  // …or a second parent that is not on the default branch.
  const o = await behindAtHead('update-offdefault')
  o.w.commits.z1 = { tree: 'TZ', parents: [] }
  o.w.originDefault = 'z1'
  const ub = o.w.ports.forge.updateBranch
  o.w.ports.forge.updateBranch = async (...a) => {
    const r = await ub(...a)
    o.w.originDefault = 'c0' // fetchDefault now reads the real default; the merge took z1
    return r
  }
  await o.w.poll()
  assert.match(lastOf(o.w, 'fail').detail, /its second parent z1 is not on main/)
})

test('F4 · a poll in flight records nothing after Pause or stop', async () => {
  const { w, dpm } = await prOpen('poll-paused')
  let fail
  w.gate.view = new Promise((_, rej) => (fail = rej))
  const polled = w.poll()
  await idle()
  await dpm.command('w', 't', 'app', 'pause')
  fail(forgeError('HTTP 502'))
  await polled
  await idle()
  assert.deepEqual(w.shape().slice(-1), ['command:pause'], 'no call while paused')
  assert.deepEqual(w.notes.map((x) => x.kind), ['pr-opened'])
  assert.deepEqual(w.polling(), [])

  const b = await prOpen('poll-stopped')
  let ok
  b.w.gate.view = new Promise((r) => (ok = r))
  b.w.pr.checks = 'green'
  const p = b.w.poll()
  await idle()
  b.dpm.stop()
  ok()
  await p
  await idle()
  assert.equal(b.w.journal().some((e) => e.kind === 'poll'), false, 'no facts journaled after stop')
  assert.deepEqual(b.w.polling(), [])
})

/** §16 R1: the one way to a rerun — a ci fix answered without changes, then your Retry. */
async function askRerun(w, dpm) {
  await w.poll()
  w.turn('e1', 'T1', { origin: 'dpm', key: lastOf(w, 'fix').key, outcome: 'no_changes' })
  await idle()
  await dpm.command('w', 't', 'app', 'retry')
  await idle()
}

test('F5 · a rerun that fails part-way keeps its progress: the retry reruns only what is left', async () => {
  const { w, dpm } = await prOpen('rerun-partial')
  w.pr.checks = 'red'
  w.pr.failed = [{ name: 'test', run: 7 }, { name: 'e2e', run: 9 }]
  w.throws.rerunFailed = [undefined, forgeError('API rate limit exceeded', 'rate-limit')]
  await askRerun(w, dpm)
  assert.deepEqual(w.shape().slice(-2), ['step:rerun', 'fail:forge'])
  assert.deepEqual(lastOf(w, 'fail').rerun, { head: 'k1', runs: [7] })
  assert.deepEqual(await w.fire(), [60_000])
  assert.deepEqual(w.shape().slice(-2), ['step:rerun', 'rerun'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'rerunFailed').map((c) => c.run), [7, 9, 9], '7 is not rerun twice')
  assert.deepEqual(lastOf(w, 'rerun').runs, [7, 9])
})

test("F6 · a restart between a conflict fix's answer and its source keeps onto as the base: still a merge commit", async () => {
  const { w, dpm } = await prOpen('answer-crash')
  w.commits.c1 = { tree: 'Tmain', parents: ['c0'] }
  w.originDefault = 'c1'
  w.pr.checks = 'green'
  w.pr.mergeable = 'conflict'
  await w.poll()
  const key = lastOf(w, 'fix').key
  dpm.stop()
  w.commits.a1 = { tree: 'TR', parents: ['k1', 'c1'] }
  const t = w.turn('e1', 'TR', { origin: 'dpm', key, head: 'a1', silent: true })
  // The answer landed, the source did not (the crash).
  const j = w.journal()
  fs.appendFileSync(w.file(), JSON.stringify({ seq: j.length + 1, at: j[0].at, by: 'dpm', kind: 'answer', key, outcome: t.outcome }) + '\n')
  await w.boot()
  const src = lastOf(w, 'source').source
  assert.deepEqual([src.id, src.base, src.baseTree], [`turn:${t.turnId}`, 'c1', 'Tmain'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'commitTrees').at(-1).commits.map((k) => k.extraParent), ['c1'])
})

test("F13 · a restart after a conflict fix's turn settled, before its fix entry: the replayed source still starts at onto", async () => {
  const { w, dpm } = await prOpen('fix-entry-crash')
  w.commits.c1 = { tree: 'Tmain', parents: ['c0'] }
  w.originDefault = 'c1'
  w.pr.checks = 'green'
  w.pr.mergeable = 'conflict'
  await w.poll()
  assert.deepEqual(w.shape().slice(-2), ['step:fix', 'fix'])
  const key = lastOf(w, 'fix').key
  dpm.stop()
  // The crash: the message was taken and its turn settled; the fix entry was never written.
  const j = w.journal()
  fs.writeFileSync(w.file(), j.slice(0, -1).map((e) => JSON.stringify(e) + '\n').join(''))
  assert.equal(w.journal().at(-1).kind, 'step')
  w.commits.a1 = { tree: 'TR', parents: ['k1', 'c1'] }
  const t = w.turn('e1', 'TR', { origin: 'dpm', key, head: 'a1', silent: true })
  await w.boot()
  const src = lastOf(w, 'source').source
  assert.deepEqual([src.id, src.base, src.baseTree], [`turn:${t.turnId}`, 'c1', 'Tmain'])
  assert.ok(w.shape().includes('fix') && w.shape().includes('answer'), 'the probe journals the fix and its answer')
  assert.deepEqual(w.calls.filter((c) => c.op === 'commitTrees').at(-1).commits.map((k) => k.extraParent), ['c1'], 'a merge commit')
})

/** A local repo, e1 delivering with autoMerge and no mark asked (refused by setConfig, §3: these are about the
 *  update and the merge only) — the engine and journals built directly. */
function localWorld(name) {
  const w = world(name)
  w.method = { method: 'local' }
  const warn = (x) => w.warns.push(x)
  const make = () => {
    const journals = new m.Journals(w.ports, w.clock, warn)
    const engine = new m.Engine(w.ports, journals, w.clock, warn)
    journals.scope('w', 't')
    return { journals, engine }
  }
  return { w, make }
}

test('local update (§7): the merge finds the default ahead → merge-tree, a merge commit [tip, default], the clone fast-forwards, merged; a conflict is fix(conflict)', async () => {
  const { w, make } = localWorld('local-update')
  const { journals, engine } = make()
  await journals.writeConfig('e1', { ...m.DEFAULT_DPM_CONFIG, deliver: true, requires: { review: false, approve: false }, autoMerge: true })
  await engine.recover()
  // The local default moved on since the clone forked.
  w.commits.c1 = { tree: 'Tmain', parents: ['c0'] }
  w.originDefault = 'c1'
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape(), [
    'start', 'source', 'step:commit', 'committed', // local: no push, no PR
    'step:merge', 'fail:refused', // T11: the default has commits tip lacks
    'step:update', 'updated',
    'step:merge', 'merged', 'step:reset', 'reset', 'end:merged'
  ])
  assert.equal(lastOf(w, 'fail').detail, 'the default branch has commits k1 lacks: updated first')
  const made = w.calls.find((c) => c.op === 'commitTree')
  assert.deepEqual(made, { op: 'commitTree', tree: 'TM', parents: ['k1', 'c1'], message: "Merge branch 'main' into t\n" })
  const sha = lastOf(w, 'updated').sha
  assert.deepEqual([lastOf(w, 'updated').tree, w.clone.head, w.clone.tree], ['TM', sha, 'TM'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'fastForward').map((c) => [c.to, c.held]), [[sha, true]])
  assert.deepEqual(w.calls.filter((c) => c.op === 'localMerge').map((c) => c.sha), ['k1', sha])
  assert.equal(w.originDefault, sha, 'the local origin fast-forwarded to the merged tip')
  // §7: reset only updates origin/<default>; the clone already is the merged tip.
  assert.equal(lastOf(w, 'reset').commit, sha)
  assert.equal(w.calls.some((c) => c.op === 'push' || c.op === 'resetSoft'), false)
  assert.deepEqual(w.lines.at(-1), { id: 'e1', kind: 'merged', label: 'merged' })
  assert.deepEqual(journals.queue('w').app, { order: [], paused: false })
  // A local delivery ends merged with no PR: the port says so, and the host
  // fires no `pr.merged` for it (agent events §4).
  assert.deepEqual(w.ended.map((n) => [n.why, n.method, n.pr]), [['merged', 'local', undefined]])

  // Delivery 2 from the merged tip; the default moves on again, and now it conflicts: fix(conflict), no PR named.
  w.commits.c2 = { tree: 'Tmain2', parents: [sha] }
  w.originDefault = 'c2'
  w.mergeTreeAnswer = 'conflict'
  w.turn('e1', 'T2')
  await idle()
  assert.deepEqual(w.journal(2)[0].delivered, { commit: sha, tree: 'TM' })
  assert.deepEqual(w.shape(2).slice(-6), ['step:merge', 'fail:refused', 'step:update', 'fail:conflict', 'step:fix', 'fix'])
  assert.deepEqual(lastOf(w, 'fix', 2).onto, { commit: 'c2', tree: 'Tmain2' })
  assert.match(w.messages[0].text, /the branch `t` in app/)
  assert.match(w.messages[0].text, /do not push or fetch/)
  assert.deepEqual(journals.queue('w').app.order, [], 'a fix is not ready: out of the queue')
  engine.stop()
})

test('F7 · a local update cut by a restart is repeated: "behind" survives the probe', async () => {
  const { w, make } = localWorld('local-update-crash')
  const one = make()
  await one.journals.writeConfig('e1', { ...m.DEFAULT_DPM_CONFIG, deliver: true, requires: { review: false, approve: false }, autoMerge: true })
  await one.engine.recover()
  w.commits.c1 = { tree: 'Tmain', parents: ['c0'] }
  w.originDefault = 'c1'
  w.hang.fastForward = 'before'
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape().slice(-3), ['step:merge', 'fail:refused', 'step:update'])
  one.engine.stop()
  w.hang = {}
  w.held.clear()
  const two = make() // a new process: nothing in memory says "behind"
  await two.engine.recover()
  await idle()
  assert.deepEqual(w.shape().slice(-8), ['fail:interrupted', 'step:update', 'updated', 'step:merge', 'merged', 'step:reset', 'reset', 'end:merged'])
  assert.equal(w.clone.tree, 'TM')
  assert.equal(w.calls.filter((c) => c.op === 'localMerge').length, 2, 'merged after the update, not before it')
  two.engine.stop()
})

// --- T10: recovery probes ---------------------------------------------------------------------------------------------

test('crash during rerun: repeated; during a fix: sent → found, not sent → repeated under the same key', async () => {
  const r = await prOpen('crash-rerun')
  r.w.pr.checks = 'red'
  r.w.pr.failed = [{ name: 'test', run: 7 }]
  r.w.hang.rerunFailed = 'after'
  await askRerun(r.w, r.dpm)
  assert.deepEqual(r.w.shape().slice(-1), ['step:rerun'])
  await r.w.restart(r.dpm)
  assert.deepEqual(r.w.shape().slice(-4), ['step:rerun', 'fail:interrupted', 'step:rerun', 'rerun'])

  const s = await prOpen('crash-fix-sent')
  s.w.pr.checks = 'red'
  s.w.pr.failed = [{ name: 'test', run: 7 }]
  s.w.hang.send = 'after'
  await s.w.poll()
  assert.deepEqual(s.w.shape().slice(-1), ['step:fix'])
  assert.equal(s.w.messages.length, 1)
  await s.w.restart(s.dpm)
  assert.deepEqual(s.w.shape().slice(-2), ['step:fix', 'fix'])
  assert.equal(lastOf(s.w, 'fix').comment, 'found queued after a restart')
  assert.equal(s.w.messages.length, 1, 'not sent twice')

  const n = await prOpen('crash-fix-not')
  n.w.pr.checks = 'red'
  n.w.pr.failed = [{ name: 'test', run: 7 }]
  n.w.hang.send = 'before'
  await n.w.poll()
  assert.equal(n.w.messages.length, 0)
  await n.w.restart(n.dpm)
  assert.deepEqual(n.w.shape().slice(-2), ['step:fix', 'fix'])
  assert.deepEqual(n.w.messages.map((x) => x.key), [lastOf(n.w, 'step').key], 'sent under the step\'s own key')
})

test('crash during update: the forge updated, the clone did not follow → interrupted, then only the clone follows', async () => {
  const w = world('crash-update')
  queueFile(w, ['t#1'])
  const dpm = await w.boot()
  await dpm.setConfig('e1', AUTO)
  w.turn('e1', 'T1')
  await idle()
  await dpm.approve('w', 't', 'app', true)
  await idle()
  w.pr.checks = 'green'
  w.pr.mergeable = 'behind'
  w.hang.fetchBranch = 'before'
  await w.poll()
  assert.deepEqual(w.shape().slice(-1), ['step:update'])
  const upd = w.remote
  await w.restart(dpm)
  assert.deepEqual(w.shape().slice(-3), ['fail:interrupted', 'step:update', 'updated'])
  assert.match(w.journal().at(-3).detail, /the PR has a new head, checked when the clone follows/)
  assert.equal(w.calls.filter((c) => c.op === 'updateBranch').length, 1, 'not updated twice')
  assert.equal(w.clone.head, upd)

  // Both done before the crash: found.
  const f = world('crash-update-done')
  queueFile(f, ['t#1'])
  const d2 = await f.boot()
  await d2.setConfig('e1', AUTO)
  f.turn('e1', 'T1')
  await idle()
  await d2.approve('w', 't', 'app', true)
  await idle()
  f.pr.checks = 'green'
  f.pr.mergeable = 'behind'
  f.hang.fastForward = 'after'
  await f.poll()
  await f.restart(d2)
  assert.deepEqual(f.shape().slice(-2), ['step:update', 'updated'])
  assert.equal(lastOf(f, 'updated').comment, 'found on the PR and the clone after a restart')
})

test('crash during reset: the clone at the merge commit is found; a fix answered while down is journaled; a lost message is sent again', async () => {
  const { w, dpm } = await prOpen('crash-reset')
  w.commits.s1 = { tree: 'T1', parents: ['c0'] }
  w.originDefault = 's1'
  w.pr.state = 'merged'
  w.pr.mergeCommit = 's1'
  w.hang.resetSoft = 'after'
  await w.poll()
  assert.deepEqual(w.shape().slice(-1), ['step:reset'])
  await w.restart(dpm)
  assert.deepEqual(w.shape().slice(-3), ['step:reset', 'reset', 'end:merged'])
  assert.equal(lastOf(w, 'reset').comment, 'found on the branch after a restart')

  const a = await prOpen('recover-answer')
  a.w.pr.checks = 'red'
  a.w.pr.failed = [{ name: 'test', run: 7 }]
  await a.w.poll()
  await a.w.poll()
  const key = lastOf(a.w, 'fix').key
  a.dpm.stop()
  a.w.turn('e1', 'T2', { origin: 'dpm', key, silent: true })
  await a.w.boot()
  assert.deepEqual(a.w.shape().slice(-6), ['source', 'answer', 'step:commit', 'committed', 'step:push', 'pushed'])
  assert.equal(lastOf(a.w, 'answer').comment, 'settled while gurt was down')

  const l = await prOpen('recover-lost')
  l.w.pr.checks = 'red'
  l.w.pr.failed = [{ name: 'test', run: 7 }]
  await l.w.poll()
  await l.w.poll()
  const lostKey = lastOf(l.w, 'fix').key
  delete l.w.sentState.e1 // the session manager forgot the undelivered message at its restore (T7)
  l.w.messages.length = 0
  await l.w.restart(l.dpm)
  assert.deepEqual(l.w.messages.map((x) => [x.id, x.key]), [['e1', lostKey]])
  assert.equal(l.w.journal().some((e) => e.kind === 'answer'), false, 'still open')
  assert.match(l.w.warns.join('\n'), /lost in a restart: sent again/)
})

// --- recovery: a crash between `step` and its result --------------------------------------------------------

/** Boot, a turn, and the effect `op` hangs `when` (before or after its effect): the crash. */
async function crashAt(name, op, when, setup) {
  const w = world(name)
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  setup?.(w)
  w.hang[op] = when
  w.turn('e1', 'T1')
  await idle()
  return { w, dpm }
}

test('crash during commit, effect done: the probe finds it on the branch; committed, then push and PR', async () => {
  const { w, dpm } = await crashAt('crash-commit-done', 'commitTrees', 'after')
  assert.deepEqual(w.shape(), ['start', 'source', 'step:commit'])
  assert.equal(w.clone.head, 'k1')
  await w.restart(dpm)
  assert.deepEqual(w.shape(), HAPPY)
  const c = w.journal()[3]
  assert.deepEqual([c.step, c.commits, c.comment], [1, [{ sha: 'k1', tree: 'T1', source: 'turn:e1:1' }], 'found on the branch after a restart'])
  assert.equal(c.config.deliver, true)
  assert.equal(w.calls.filter((x) => x.op === 'commitTrees').length, 1, 'not repeated')
  assert.equal(w.remote, 'k1')
})

test('crash during commit, effect not done: fail interrupted, the decision commits again', async () => {
  const { w, dpm } = await crashAt('crash-commit-not', 'commitTrees', 'before')
  assert.equal(w.clone.head, 'c0')
  await w.restart(dpm)
  assert.deepEqual(w.shape(), ['start', 'source', 'step:commit', 'fail:interrupted', 'step:commit', 'committed', 'step:push', 'pushed', 'step:open-pr', 'pr'])
  assert.match(w.journal()[3].detail, /the branch does not have it/)
})

test('crash during a two-source commit, effect done: both commits found along first parents, in chain order', async () => {
  const w = world('crash-commit-chain')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  await dpm.setConfig('e2', NO_REVIEW)
  w.quiet = false // both turns land before the unit is quiet
  w.turn('e1', 'T1')
  await idle()
  w.turn('e2', 'T2')
  await idle()
  w.hang.commitTrees = 'after'
  w.setQuiet(true)
  await idle()
  assert.deepEqual(w.journal()[3].chain, ['turn:e1:1', 'turn:e2:2'])
  // An agent commit after the crash would hide it; here the branch is as DPM left it.
  await w.restart(dpm)
  const c = w.journal()[4]
  assert.equal(c.kind, 'committed')
  assert.deepEqual(c.commits, [{ sha: 'k1', tree: 'T1', source: 'turn:e1:1' }, { sha: 'k2', tree: 'T2', source: 'turn:e2:2' }])
  assert.deepEqual(w.lines.filter((l) => l.kind === 'committed').map((l) => [l.id, l.label]), [['e1', 'committed 2 changes'], ['e2', 'committed 2 changes']])
})

test('crash during commit: the branch moved on (an agent commit) — not taken for the effect', async () => {
  const { w, dpm } = await crashAt('crash-commit-moved', 'commitTrees', 'after')
  w.commits.a1 = { tree: 'T1', parents: ['k1'] }
  w.clone.head = 'a1'
  await w.restart(dpm)
  assert.deepEqual(w.shape().slice(2, 6), ['step:commit', 'fail:interrupted', 'step:commit', 'committed'])
  assert.deepEqual(w.commits.k2.parents, ['c0'], 'committed again on tip; the agent commit stays orphaned')
})

test('crash during push, effect done / not done: the remote branch decides', async () => {
  const done = await crashAt('crash-push-done', 'push', 'after')
  assert.equal(done.w.remote, 'k1')
  await done.w.restart(done.dpm)
  assert.deepEqual(done.w.shape(), HAPPY)
  assert.equal(done.w.journal()[5].comment, 'found on the remote after a restart')
  assert.equal(done.w.calls.filter((x) => x.op === 'push').length, 1)

  const not = await crashAt('crash-push-not', 'push', 'before')
  assert.equal(not.w.remote, undefined)
  await not.w.restart(not.dpm)
  assert.deepEqual(not.w.shape(), [...HAPPY.slice(0, 5), 'fail:interrupted', 'step:push', 'pushed', 'step:open-pr', 'pr'])
  assert.equal(not.w.remote, 'k1')
})

test('crash during open-pr, effect done / not done: an open PR of the head is reused', async () => {
  const done = await crashAt('crash-pr-done', 'openPr', 'after')
  assert.equal(done.w.prs.length, 1)
  await done.w.restart(done.dpm)
  assert.deepEqual(done.w.shape(), HAPPY)
  const pr = done.w.journal()[7]
  assert.deepEqual([pr.number, pr.comment], [12, 'found on the forge after a restart'])
  assert.equal(done.w.prs.length, 1, 'not opened twice')
  assert.deepEqual(done.w.notes.map((n) => n.kind), ['pr-opened'])

  const not = await crashAt('crash-pr-not', 'openPr', 'before')
  await not.w.restart(not.dpm)
  assert.deepEqual(not.w.shape(), [...HAPPY.slice(0, 7), 'fail:interrupted', 'step:open-pr', 'pr'])
  assert.equal(not.w.prs.length, 1)

  // A closed PR of the same head is not reused.
  const closed = await crashAt('crash-pr-closed', 'openPr', 'before', (w) => w.prs.push({ number: 3, url: 'u3', state: 'closed', head: 't' }))
  await closed.w.restart(closed.dpm)
  assert.deepEqual(closed.w.journal().at(-1).number, 13)
})

test('recovery: a journaled stop is carried out; a turn settled while DPM was down is replayed once', async () => {
  const w = world('recover-misc')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.gate.commitTrees = new Promise(() => {})
  w.turn('e1', 'T1')
  await idle()
  // The stop's own entry landed; the end did not (a crash in between).
  fs.appendFileSync(w.file(), JSON.stringify({ seq: 4, at: w.journal()[0].at, by: 'you', kind: 'command', cmd: 'stop' }) + '\n')
  const d2 = await w.restart(dpm)
  assert.deepEqual(w.shape(), ['start', 'source', 'step:commit', 'command:stop', 'fail:interrupted', 'end:stopped'])

  // While down: a turn settled. Recovery replays it into a new delivery.
  d2.stop()
  w.clone.tree = 'T0' // the stopped change was discarded
  w.turn('e1', 'T2', { silent: true })
  const d3 = await w.boot()
  await idle()
  assert.deepEqual(w.shape(2), HAPPY)
  assert.equal(w.journal(2)[1].source.id, 'turn:e1:2')
  // Once: another restart records nothing new.
  await w.restart(d3)
  assert.equal(w.journal(2).length, HAPPY.length)
})

// --- T10 review: F9–F12 ------------------------------------------------------------------------------------------

test('F9 · the fix goes to a started session only: one back in draft after a failed start gets a draft; one starting is waited for', async () => {
  const { w, dpm } = await prOpen('fix-not-started')
  await dpm.setConfig('e2', NO_REVIEW)
  w.pr.checks = 'red'
  w.pr.failed = [{ name: 'test', run: 7 }]
  w.facts.e1.state = 'starting'
  await w.poll()
  assert.deepEqual(w.shape().slice(-1), ['poll'], 'no step while it starts')
  w.facts.e1.state = 'started'
  w.setQuiet(true) // its start settled
  await idle()
  assert.deepEqual(w.shape().slice(-2), ['step:fix', 'fix'])
  assert.equal(lastOf(w, 'fix').to, 'e1')

  const d = await prOpen('fix-start-failed')
  await d.dpm.setConfig('e2', NO_REVIEW)
  d.w.pr.checks = 'red'
  d.w.pr.failed = [{ name: 'test', run: 7 }]
  d.w.facts.e1.state = 'draft' // its last start failed: send would refuse it every time
  await d.w.poll()
  assert.deepEqual(d.w.shape().slice(-3), ['step:fix', 'fix', 'call:session-gone'])
  assert.equal(lastOf(d.w, 'fix').drafted, true)
  assert.equal(d.w.calls.some((c) => c.op === 'send'), false)
})

test('F10 · a collaborator\'s push the clone was moved to while gurt was down is not found as the update', async () => {
  const { w, dpm } = await behindAtHead('crash-update-foreign')
  w.hang.updateBranch = 'before'
  await w.poll()
  assert.deepEqual(w.shape().slice(-1), ['step:update'])
  dpm.stop()
  // While down: a one-parent commit on the PR branch, and the clone fast-forwarded to it by hand.
  w.commits.x1 = { tree: 'TX', parents: ['k1'] }
  w.remote = 'x1'
  w.clone.head = 'x1'
  w.clone.tree = 'TX'
  w.hang = {}
  w.held.clear()
  await w.boot()
  assert.equal(w.journal().some((e) => e.kind === 'updated'), false)
  // Not DPM's update: the content nobody delivered calls you (the approval of the old tree goes with it).
  assert.deepEqual(w.shape().slice(-4), ['step:update', 'fail:interrupted', 'unapprove', 'call:uncovered'])
  assert.match(w.warns.join('\n'), /not taken for the update: it is not a merge commit on the pushed sha/)
})

test('F11 · a drafted conflict fix answered by an RPM-reviewed merge of onto still commits a merge with onto', async () => {
  const { w, dpm } = await prOpen('draft-conflict-rpm')
  await dpm.setConfig('e2', NO_REVIEW)
  w.commits.c1 = { tree: 'Tmain', parents: ['c0'] }
  w.originDefault = 'c1'
  w.pr.checks = 'green'
  w.pr.mergeable = 'conflict'
  delete w.facts.e1
  for (const fn of w.listeners.deleted) fn('e1')
  await idle()
  await w.poll()
  assert.deepEqual(w.shape().slice(-3), ['step:fix', 'fix', 'call:session-gone'])
  const fix = lastOf(w, 'fix')
  assert.deepEqual([fix.to, fix.onto], ['d1', { commit: 'c1', tree: 'Tmain' }])
  await dpm.command('w', 't', 'app', 'resume')
  // You start the draft (RPM on for it): its start turn merges onto; RPM's mark is based on the checkpoint.
  w.rpmOn.add('d1')
  w.facts.d1.state = 'started'
  w.proposals.d1 = { commit: { subject: 'Resolve the conflict' } }
  w.commits.a1 = { tree: 'TR', parents: ['k1', 'c1'] }
  const t = w.turn('d1', 'TR', { head: 'a1' })
  await idle()
  assert.equal(lastOf(w, 'answer').key, fix.key)
  w.mark('d1', 1, w.checkpoints[t.turnId][0].commit)
  await idle()
  const src = lastOf(w, 'source').source
  assert.deepEqual([src.kind, src.base, src.baseTree], ['mark', 'c1', 'Tmain'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'commitTrees').at(-1).commits.map((k) => k.extraParent), ['c1'])
  assert.deepEqual(w.commits[w.remote].parents, ['k1', 'c1'])
})

test('F12 · one poll in flight per unit: a boundary meanwhile arms no second one; an older answer never replaces newer facts', async () => {
  const { w } = await prOpen('poll-overlap')
  let release
  w.gate.view = new Promise((r) => (release = r))
  const first = w.poll()
  await idle()
  w.setQuiet(true) // an unrelated boundary
  await idle()
  assert.deepEqual(w.polling(), [], 'no second poll armed while one is in flight')
  w.pr.checks = 'red'
  w.pr.failed = [{ name: 'test', run: 7 }]
  release()
  await first
  await idle()
  assert.deepEqual(w.polling(), [60_000], 'armed again once it is back')
})

// --- T11: the merge queue (§6, §7) ------------------------------------------------------------------------------------

/** `id` delivers with autoMerge (and approval) in `task`: one turn to `tree`, approved — committed, pushed, its PR open. */
async function autoPr(w, dpm, id, task, tree) {
  await dpm.setConfig(id, AUTO)
  w.turn(id, tree)
  await idle()
  await dpm.approve('w', task, 'app', true)
  await idle()
  assert.deepEqual(w.shape(1, task).slice(-2), ['step:open-pr', 'pr'])
}

/** The workspace's queue of `app`, as the views show it. */
const order = (dpm) => dpm.queue('w').repos.find((r) => r.repo === 'app')?.order ?? []

/** Two scopes on `app`: t (e1, PR #12) and u (e3, PR #13), both ready and queued in that order while the queue is paused. */
async function twoQueued(name) {
  const w = world(name)
  const u = w.addScope('u', 'e3')
  const dpm = await w.boot()
  await dpm.queuePause('w', 'app', true)
  await autoPr(w, dpm, 'e1', 't', 'TA')
  await autoPr(w, dpm, 'e3', 'u', 'TB')
  assert.deepEqual(w.prs.map((p) => [p.number, p.head]), [[12, 't'], [13, 'u']])
  w.pr.checks = 'green'
  await w.poll()
  u.pr.checks = 'green'
  await w.poll()
  assert.deepEqual(order(dpm), ['t#1', 'u#1'], 'FIFO by entry')
  return { w, u, dpm }
}

test('two scopes on one repo: merged in order; the second is updated onto the first merge, then merged', async () => {
  const { w, u, dpm } = await twoQueued('queue-two')
  // Paused: in the queue, nothing merged.
  assert.deepEqual(dpm.state('w', 't', 'app').status, { next: { do: 'wait', why: 'queue' }, text: 'ready · waiting in the merge queue' })
  assert.equal(w.calls.some((c) => c.op === 'merge'), false)

  await dpm.queuePause('w', 'app', false)
  await idle()
  // t: squash on the pushed sha (the head contains the default), reset to the squash, end merged.
  assert.deepEqual(w.shape(1, 't').slice(-5), ['step:merge', 'merged', 'step:reset', 'reset', 'end:merged'])
  const sA = lastOf(w, 'merged').sha
  assert.deepEqual(w.calls.filter((c) => c.op === 'merge')[0], { op: 'merge', n: 12, sha: 'k1' })
  assert.deepEqual(w.commits[sA], { tree: 'TA', parents: ['c0'], message: 'squash of #12' })
  assert.deepEqual([lastOf(w, 'reset').commit, w.clone.head, w.remote], [sA, sA, undefined], 'reset to the squash; the branch deleted')
  assert.deepEqual(w.lines.filter((l) => l.kind === 'merged'), [{ id: 'e1', kind: 'merged', label: 'merged #12' }])
  assert.deepEqual(w.notes.filter((n) => n.kind === 'merged').map((n) => n.text), ['app · merged #12'])

  // u heads the queue now and works at once: its PR's facts still read clean, but its head lacks the new default
  // (a forge without required up-to-date branches says clean, not behind): it is updated first, and stays the head.
  assert.deepEqual(w.shape(1, 'u').slice(-2), ['step:update', 'updated'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'updateBranch'), [{ op: 'updateBranch', n: 13, expectedHead: 'k2' }])
  const updated = w.journal(1, 'u').filter((e) => e.kind === 'updated').at(-1)
  assert.deepEqual(w.commits[updated.sha].parents, ['k2', sA])
  assert.deepEqual([u.clone.head, u.clone.tree], [updated.sha, 'TU'])
  assert.deepEqual(order(dpm), ['u#1'], 'its own update keeps it the head')
  assert.deepEqual(dpm.state('w', 'u', 'app').status.next, { do: 'wait', why: 'checks' })

  // Its checks on the updated head: green → merged on that head.
  await w.poll()
  assert.deepEqual(w.shape(1, 'u').slice(-6), ['poll', 'step:merge', 'merged', 'step:reset', 'reset', 'end:merged'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'merge').map((c) => [c.n, c.sha]), [[12, 'k1'], [13, updated.sha]])
  const sB = w.journal(1, 'u').filter((e) => e.kind === 'merged').at(-1).sha
  assert.deepEqual(w.commits[sB].parents, [sA])
  assert.equal(u.clone.head, sB)
  assert.deepEqual(order(dpm), [])
  // §5.3: no merge takes the hold (it writes nothing into the clone); the fetch before it and the reset do.
  assert.deepEqual(w.calls.filter((c) => c.op === 'resetSoft').map((c) => [c.to, c.held]), [[sA, true], [sB, true]])
  assert.equal(w.held.size, 0)

  // Delivery 2 of t starts from its reset commit (§4.3).
  w.turn('e1', 'TA2')
  await idle()
  assert.deepEqual(w.journal(2, 't')[0].delivered, { commit: sA, tree: 'TA' })
})

test('a blocked head is skipped: it leaves the queue, the next one merges; unblocked, it enters again at the tail', async () => {
  const { w, u, dpm } = await twoQueued('queue-blocked')
  w.pr.mergeable = 'blocked' // a review is required on the forge
  await w.poll()
  assert.deepEqual(order(dpm), ['u#1'], 'BLOCKED keeps it out of the queue')
  assert.deepEqual(dpm.state('w', 't', 'app').status.next, { do: 'wait', why: 'blocked' })
  await dpm.queuePause('w', 'app', false)
  await idle()
  assert.deepEqual(w.shape(1, 'u').slice(-5), ['step:merge', 'merged', 'step:reset', 'reset', 'end:merged'])
  assert.equal(u.pr.state, 'merged')
  assert.deepEqual(order(dpm), [])

  // Reviewed on the forge: t is ready again, heads the empty queue, and is updated onto u's merge first.
  w.pr.mergeable = 'clean'
  await w.poll()
  assert.deepEqual(w.shape(1, 't').slice(-3), ['poll', 'step:update', 'updated'])
  assert.deepEqual(order(dpm), ['t#1'])
})

test('pause: a paused queue takes deliveries in but merges none; resume merges the head; a stale item is dropped', async () => {
  const w = world('queue-pause')
  queueFile(w, ['gone#3']) // an end whose queue write a crash cut: no such delivery
  const dpm = await w.boot()
  await dpm.queuePause('w', 'app', true)
  await autoPr(w, dpm, 'e1', 't', 'T1')
  w.pr.checks = 'green'
  await w.poll()
  assert.deepEqual(order(dpm), ['t#1'], 'the stale head is dropped; t entered')
  assert.deepEqual(dpm.queue('w').repos, [{ repo: 'app', paused: true, order: ['t#1'] }])
  assert.deepEqual(w.polling(), [60_000], 'queued: the fast cadence')
  await w.poll()
  assert.equal(w.calls.some((c) => c.op === 'merge'), false, 'paused: the head does not work')
  await dpm.queuePause('w', 'app', false)
  await idle()
  assert.deepEqual(w.shape().slice(-5), ['step:merge', 'merged', 'step:reset', 'reset', 'end:merged'])
  assert.deepEqual(dpm.queue('w').repos, [{ repo: 'app', paused: false, order: [] }])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.root, 'w', 'dpm-queue.json'), 'utf8')), { app: { order: [], paused: false } })
})

test('reorder: the second moved first merges first; the other is updated onto it, then merged', async () => {
  const { w, u, dpm } = await twoQueued('queue-move')
  await dpm.queueMove('w', 'app', 'u#1', 0)
  assert.deepEqual(order(dpm), ['u#1', 't#1'])
  assert.equal(w.calls.some((c) => c.op === 'merge'), false, 'still paused')
  await dpm.queuePause('w', 'app', false)
  await idle()
  assert.deepEqual(w.calls.filter((c) => c.op === 'merge').map((c) => c.n), [13])
  assert.equal(u.pr.state, 'merged')
  assert.deepEqual(w.shape(1, 't').slice(-2), ['step:update', 'updated'])
  await w.poll()
  assert.deepEqual(w.calls.filter((c) => c.op === 'merge').map((c) => c.n), [13, 12])
  assert.deepEqual(w.shape(1, 't').slice(-6), ['poll', 'step:merge', 'merged', 'step:reset', 'reset', 'end:merged'])
  assert.deepEqual(order(dpm), [])
})

test('a merge refused for missing rights calls you and leaves the queue; retry merges. Any other refusal polls again', async () => {
  const w = world('merge-refused')
  const dpm = await w.boot()
  w.mergeAnswers = ['no-rights']
  await autoPr(w, dpm, 'e1', 't', 'T1')
  w.pr.checks = 'green'
  await w.poll()
  assert.deepEqual(w.shape().slice(-4), ['poll', 'step:merge', 'fail:forge', 'call:no-merge-rights'])
  assert.match(lastOf(w, 'fail').detail, /no rights to merge/)
  assert.deepEqual(order(dpm), [], 'called: out of the queue')
  assert.deepEqual(w.notes.at(-1).kind, 'called')
  assert.match(w.notes.at(-1).text, /no rights to merge/)

  // Rights granted; you retry. The forge then refuses once more (the head moved meanwhile, as it says): the facts are
  // read again before anything else is decided — here they are the same, and the merge goes through.
  w.mergeAnswers = ['refused']
  await dpm.command('w', 't', 'app', 'retry')
  await idle()
  assert.deepEqual(w.shape().slice(-9), ['command:retry', 'step:merge', 'fail:refused', 'poll', 'step:merge', 'merged', 'step:reset', 'reset', 'end:merged'])
  assert.equal(w.calls.filter((c) => c.op === 'merge').length, 3)

  // A forge that keeps refusing what its facts call mergeable: the second refusal in a row backs off.
  const b = world('merge-refused-again')
  const d2 = await b.boot()
  b.mergeAnswers = ['refused', 'refused']
  await autoPr(b, d2, 'e1', 't', 'T1')
  b.pr.checks = 'green'
  await b.poll()
  assert.deepEqual(b.shape().slice(-6), ['step:merge', 'fail:refused', 'poll', 'step:merge', 'fail:refused', 'poll'])
  assert.match(lastOf(b, 'fail').detail, /read again in 120 s$/)
  assert.equal(b.calls.filter((c) => c.op === 'merge').length, 2, 'no third try before the backoff')
  assert.deepEqual(order(d2), ['t#1'], 'refused: still in the queue')
  await b.fire()
  assert.deepEqual(b.shape().slice(-5), ['step:merge', 'merged', 'step:reset', 'reset', 'end:merged'])
})

test('without autoMerge: `ready` is notified once per head; nothing enters the queue', async () => {
  const { w, dpm } = await prOpen('ready')
  w.pr.checks = 'green'
  await w.poll()
  assert.deepEqual(dpm.state('w', 't', 'app').status, { next: { do: 'wait', why: 'ready' }, text: 'ready · auto-merge is off for this delivery: Merge here, or merge PR #12 on the forge' })
  assert.deepEqual(w.notes.filter((n) => n.kind === 'ready'), [{ kind: 'ready', text: 'app · PR #12 ready', sessionId: 'e1' }])
  w.pr.review = 'approved'
  await w.poll()
  assert.equal(w.notes.filter((n) => n.kind === 'ready').length, 1, 'once')
  assert.deepEqual(order(dpm), [])
  assert.equal(w.calls.some((c) => c.op === 'merge'), false)
  // A new commit is a new head to merge: ready again once it is green.
  w.turn('e1', 'T2')
  await idle()
  await w.poll()
  assert.equal(w.notes.filter((n) => n.kind === 'ready').length, 2)
  // Merged by you on the forge: reset, end merged.
  w.commits.s9 = { tree: 'T2', parents: ['c0'] }
  w.originDefault = 's9'
  Object.assign(w.pr, { state: 'merged', mergeCommit: 's9' })
  await w.poll()
  assert.deepEqual(w.shape().slice(-3), ['step:reset', 'reset', 'end:merged'])
})

test('local without autoMerge: ready, then merged by you (Merge into main) — seen by the local check, reset, end merged', async () => {
  const w = world('local-by-you')
  w.method = { method: 'local' }
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape(), ['start', 'source', 'step:commit', 'committed'])
  assert.deepEqual(dpm.state('w', 't', 'app').status.next, { do: 'wait', why: 'ready' })
  assert.deepEqual(w.notes.filter((n) => n.kind === 'ready'), [{ kind: 'ready', text: 'app · ready: merge it with Merge into main', sessionId: 'e1' }])
  assert.deepEqual(w.polling(), [60_000], 'a local delivery with content is checked every minute')
  await w.poll()
  assert.equal(w.journal().length, 4, 'nothing merged yet')
  // You merge it into main (a merge commit on the local origin's default).
  w.commits.mm = { tree: 'T1', parents: ['c0', 'k1'] }
  w.originDefault = 'mm'
  await w.poll()
  assert.deepEqual(w.shape().slice(-3), ['step:reset', 'reset', 'end:merged'])
  assert.equal(lastOf(w, 'reset').commit, 'k1', 'the clone already is the merged tip')
  assert.equal(w.calls.some((c) => c.op === 'localMerge'), false)
  assert.deepEqual(w.polling(), [])
})

test('restart mid-merge: merged on the forge → found (merged, reset, end); not merged → interrupted, merged again', async () => {
  // The effect done: the PR is merged, the answer lost.
  const a = world('merge-crash-done')
  let dpm = await a.boot()
  await autoPr(a, dpm, 'e1', 't', 'T1')
  a.pr.checks = 'green'
  a.hang.merge = 'after'
  await a.poll()
  assert.deepEqual(a.shape().slice(-2), ['poll', 'step:merge'])
  assert.equal(a.pr.state, 'merged')
  assert.deepEqual(order(dpm), ['t#1'], 'the queue file keeps it while it merges')
  dpm = await a.restart(dpm)
  assert.deepEqual(a.shape().slice(-5), ['step:merge', 'merged', 'step:reset', 'reset', 'end:merged'])
  const merged = lastOf(a, 'merged')
  assert.deepEqual([merged.sha, merged.comment], [a.pr.mergeCommit, 'found merged on the forge after a restart'])
  assert.equal(a.clone.head, merged.sha)
  assert.equal(a.calls.filter((c) => c.op === 'merge').length, 1, 'not merged twice')
  assert.deepEqual(order(dpm), [])

  // The effect not done: interrupted, and the head merges again.
  const b = world('merge-crash-not-done')
  let d2 = await b.boot()
  await autoPr(b, d2, 'e1', 't', 'T1')
  b.pr.checks = 'green'
  b.hang.merge = 'before'
  await b.poll()
  assert.equal(b.pr.state, 'open')
  d2 = await b.restart(d2)
  assert.deepEqual(b.shape().slice(-7), ['step:merge', 'fail:interrupted', 'step:merge', 'merged', 'step:reset', 'reset', 'end:merged'])
  assert.deepEqual(b.calls.filter((c) => c.op === 'merge').map((c) => c.sha), ['k1', 'k1'])
  assert.deepEqual(order(d2), [])

  // A local merge cut by a restart: the default branch has tip → found.
  const { w: l, make } = localWorld('merge-crash-local')
  const one = make()
  await one.journals.writeConfig('e1', { ...m.DEFAULT_DPM_CONFIG, deliver: true, requires: { review: false, approve: false }, autoMerge: true })
  await one.engine.recover()
  l.hang.localMerge = 'after'
  l.turn('e1', 'T1')
  await idle()
  assert.deepEqual(l.shape().slice(-1), ['step:merge'])
  assert.equal(l.originDefault, 'k1')
  one.engine.stop()
  l.hang = {}
  const two = make()
  await two.engine.recover()
  await idle()
  assert.deepEqual(l.shape().slice(-4), ['merged', 'step:reset', 'reset', 'end:merged'])
  assert.equal(lastOf(l, 'merged').comment, 'found on the default branch after a restart')
  two.engine.stop()
})

test('F1 · a move while the head merges starts no second merge: the new head waits until that merge is reset and ended', async () => {
  const { w, u, dpm } = await twoQueued('queue-move-mid-merge')
  let open
  w.gate.merge = new Promise((r) => (open = r))
  await dpm.queuePause('w', 'app', false)
  await idle()
  assert.deepEqual(w.shape(1, 't').slice(-1), ['step:merge'], "t's merge is in flight")
  await dpm.queueMove('w', 'app', 'u#1', 0)
  await idle()
  assert.deepEqual(order(dpm), ['u#1', 't#1'])
  // u heads the queue but does no queue work while t's merge runs: no fetch, update or merge of its own.
  assert.equal(w.journal(1, 'u').some((e) => e.kind === 'step' && (e.what === 'update' || e.what === 'merge')), false)
  assert.equal(w.calls.filter((c) => c.op === 'merge').length, 1)
  assert.equal(w.calls.some((c) => c.op === 'updateBranch'), false)
  assert.deepEqual(dpm.state('w', 'u', 'app').status.next, { do: 'wait', why: 'queue' }, 'the view agrees')

  open()
  await idle()
  assert.deepEqual(w.shape(1, 't').slice(-5), ['step:merge', 'merged', 'step:reset', 'reset', 'end:merged'])
  const sA = lastOf(w, 'merged').sha
  // Woken once t is done: u is updated onto t's squash first, then merged.
  assert.deepEqual(w.shape(1, 'u').slice(-2), ['step:update', 'updated'])
  assert.deepEqual(w.commits[w.journal(1, 'u').filter((e) => e.kind === 'updated').at(-1).sha].parents, ['k2', sA])
  await w.poll()
  assert.deepEqual(w.shape(1, 'u').slice(-5), ['step:merge', 'merged', 'step:reset', 'reset', 'end:merged'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'merge').map((c) => c.n), [12, 13])
  assert.equal(u.pr.state, 'merged')
  assert.deepEqual(order(dpm), [])
})

test('F1 · a move during the head\'s merge preflight (before its step) starts no second merge; the old head gives way', async () => {
  const { w, u, dpm } = await twoQueued('queue-move-preflight')
  let open
  w.gate.fetchDefault = new Promise((r) => (open = r))
  const fetches = w.calls.filter((c) => c.op === 'fetchDefault').length
  // Resuming awaits the head's boundary, which is the preflight held below: not awaited until it is let go.
  const resumed = dpm.queuePause('w', 'app', false)
  await idle()
  assert.equal(w.calls.filter((c) => c.op === 'fetchDefault').length, fetches + 1, "t's preflight fetch is in flight")
  assert.equal(w.journal(1, 't').some((e) => e.kind === 'step' && e.what === 'merge'), false, 'no merge step journaled yet')
  await dpm.queueMove('w', 'app', 'u#1', 0)
  await idle()
  assert.deepEqual(order(dpm), ['u#1', 't#1'])
  // u heads the queue, but t holds the repo's queue work: u fetches nothing and starts nothing.
  assert.equal(w.calls.filter((c) => c.op === 'fetchDefault').length, fetches + 1)
  assert.equal(w.journal(1, 'u').some((e) => e.kind === 'step' && (e.what === 'merge' || e.what === 'update')), false)

  open()
  await resumed
  await idle()
  // t's preflight came back to a queue it no longer heads: it starts nothing. u, woken, merges first.
  assert.deepEqual(w.calls.filter((c) => c.op === 'merge').map((c) => c.n).slice(0, 1), [13])
  assert.deepEqual(w.shape(1, 'u').slice(-5), ['step:merge', 'merged', 'step:reset', 'reset', 'end:merged'])
  const sB = w.journal(1, 'u').filter((e) => e.kind === 'merged').at(-1).sha
  // Then t heads the queue: updated onto u's squash, then merged — never two merges at once.
  assert.deepEqual(w.shape(1, 't').slice(-2), ['step:update', 'updated'])
  assert.deepEqual(w.commits[w.journal(1, 't').filter((e) => e.kind === 'updated').at(-1).sha].parents, ['k1', sB])
  await w.poll()
  assert.deepEqual(w.shape(1, 't').slice(-5), ['step:merge', 'merged', 'step:reset', 'reset', 'end:merged'])
  assert.deepEqual(w.calls.filter((c) => c.op === 'merge').map((c) => c.n), [13, 12])
  assert.equal(u.pr.state, 'merged')
  assert.deepEqual(order(dpm), [])
})

for (const cmd of ['pause', 'stop']) {
  test(`F1 · ${cmd} on the head while its merge is in flight: the next head waits until that request settles, then is updated onto it`, async () => {
    const { w, u, dpm } = await twoQueued(`queue-${cmd}-mid-merge`)
    let open
    w.gate.merge = new Promise((r) => (open = r))
    await dpm.queuePause('w', 'app', false)
    await idle()
    assert.deepEqual(w.shape(1, 't').slice(-1), ['step:merge'], "t's merge is in flight")
    const fetches = w.calls.filter((c) => c.op === 'fetchDefault').length
    await dpm.command('w', 't', 'app', cmd)
    await idle()
    // t is out of the queue (paused, or ended), but its request still runs: u heads the queue and starts nothing.
    assert.deepEqual(order(dpm), ['u#1'])
    assert.equal(w.calls.filter((c) => c.op === 'fetchDefault').length, fetches, 'u fetches nothing')
    assert.equal(w.journal(1, 'u').some((e) => e.kind === 'step' && (e.what === 'update' || e.what === 'merge')), false)
    assert.equal(w.calls.filter((c) => c.op === 'merge').length, 1)
    assert.equal(w.calls.some((c) => c.op === 'updateBranch'), false)

    w.gate.merge = undefined
    open()
    await idle()
    // The forge merged #12 whatever became of t: its result is journaled while paused, dropped once stopped.
    const sA = w.originDefault
    assert.deepEqual(w.commits[sA].message, 'squash of #12')
    if (cmd === 'pause') assert.deepEqual(w.shape(1, 't').slice(-3), ['step:merge', 'command:pause', 'merged'])
    else assert.deepEqual(w.shape(1, 't').slice(-2), ['fail:interrupted', 'end:stopped'])
    // Then u, woken: updated onto #12's squash, then merged — one merge at a time.
    assert.deepEqual(w.shape(1, 'u').slice(-2), ['step:update', 'updated'])
    assert.deepEqual(w.commits[w.journal(1, 'u').filter((e) => e.kind === 'updated').at(-1).sha].parents, ['k2', sA])
    await w.poll()
    assert.deepEqual(w.shape(1, 'u').slice(-5), ['step:merge', 'merged', 'step:reset', 'reset', 'end:merged'])
    assert.deepEqual(w.calls.filter((c) => c.op === 'merge').map((c) => c.n), [12, 13])
    assert.equal(u.pr.state, 'merged')
    assert.deepEqual(order(dpm), [])
    if (cmd === 'pause') {
      // Resumed: t's merge is reset and ended (out of the queue: it has nothing more to merge).
      await dpm.command('w', 't', 'app', 'resume')
      await idle()
      assert.deepEqual(w.shape(1, 't').slice(-3), ['step:reset', 'reset', 'end:merged'])
    }
  })
}

// --- T12: the scope's lifecycle (review of T12) ----------------------------------------------------------

test('T12 F2 · archive ends nothing while a step runs, decided after the scope is held still; it goes on after', async () => {
  const w = world('archive-step')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  let open
  w.gate.commitTrees = new Promise((r) => (open = r))
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape(), ['start', 'source', 'step:commit'])
  await assert.rejects(dpm.endScope('w', 't', 'archived'), /A delivery step of app is running in this scope/)
  assert.deepEqual(w.shape(), ['start', 'source', 'step:commit'], 'nothing ended')
  // Let go again: the step's result lands and the delivery goes on.
  open()
  await idle()
  assert.deepEqual(w.shape(), HAPPY)
  await dpm.endScope('w', 't', 'archived')
  assert.deepEqual(w.shape().slice(-1), ['end:archived'])
})

test('T12 F2 · a step that a decision is starting when the archive asks is waited for, then refused', async () => {
  const w = world('archive-race')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.hang.commitTrees = 'before'
  let open
  w.turn('e1', 'T1') // its source is read at once
  // The decision after it (already past its start) waits on its own clone read: no step journaled yet.
  w.treeGate.t = new Promise((r) => (open = r))
  await idle()
  assert.deepEqual(w.shape(), ['start', 'source'])
  const asked = dpm.endScope('w', 't', 'archived')
  await idle()
  open()
  await assert.rejects(asked, /A delivery step of app is running/)
  assert.deepEqual(w.shape(), ['start', 'source', 'step:commit'])
})

test('T12 F3 · a scope deleted during a step and made again: its delivery 1 runs its own app:1:1', async () => {
  const w = world('recreated')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.hang.commitTrees = 'before' // the cut effect never comes back
  w.turn('e1', 'T1')
  await idle()
  await dpm.endScope('w', 't', 'scope-deleted')
  assert.deepEqual(w.shape().slice(-2), ['fail:interrupted', 'end:scope-deleted'])
  fs.rmSync(path.join(w.root, 'w', 't'), { recursive: true, force: true })
  dpm.forget('w', 't')
  // The scope again, under the same name, in the same process.
  w.hang = {}
  w.held.clear()
  w.clone = { head: 'c0', tree: 'T0', branchRef: 'refs/heads/t' } // a fresh clone
  await dpm.setConfig('e1', NO_REVIEW)
  w.turn('e1', 'T2')
  await idle()
  assert.equal(w.journal(1)[2].key, 'app:1:1')
  assert.deepEqual(w.shape(), HAPPY, 'the earlier cut does not strand the new step')
})

test('T12 F7 · a first delivery opening while a rename asks: it waits with its source, and the rename is refused', async () => {
  const w = world('rename-open')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  let open
  w.gate.fetchDefault = new Promise((r) => (open = r)) // the open's base read is in flight
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.journal(), [], 'nothing journaled yet')
  assert.equal(dpm.renameRefusal('w', 't'), undefined, 'the quick check cannot see it')
  const asked = dpm.freezeScope('w', 't')
  open()
  await assert.rejects(asked, /A delivery of app is open in this scope/)
  // Let go: the boundary opens it, with its source.
  await idle()
  assert.deepEqual(w.shape(), HAPPY)
})

test('T12 · a rename with nothing open is held still, then let go', async () => {
  const w = world('rename-free')
  const dpm = await w.boot()
  const thaw = await dpm.freezeScope('w', 't')
  await dpm.setConfig('e1', NO_REVIEW)
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.journal(), [], 'held still: nothing opens')
  assert.match(dpm.renameRefusal('w', 't'), /A delivery of app is open/, 'it waits, and says so')
  thaw()
  await idle()
  assert.deepEqual(w.shape(), HAPPY)
})

test('T12 F8 · a poll in flight across a scope deleted and made again touches nothing of the new delivery 1', async () => {
  const { w, dpm } = await prOpen('recreated-poll')
  let fail
  w.gate.view = new Promise((_, rej) => (fail = rej))
  const polled = w.poll() // delivery 1's forge read is in flight
  await idle()
  await dpm.endScope('w', 't', 'scope-deleted')
  fs.rmSync(path.join(w.root, 'w', 't'), { recursive: true, force: true })
  dpm.forget('w', 't')
  // The scope again, same name, same process: its own delivery 1 and PR.
  w.gate = {}
  w.clone = { head: 'c0', tree: 'T0', branchRef: 'refs/heads/t' }
  w.remote = undefined
  w.prs.length = 0
  await dpm.setConfig('e1', NO_REVIEW)
  w.turn('e1', 'T2')
  await idle()
  assert.deepEqual(w.shape(), HAPPY)
  assert.ok(w.polling().length > 0, 'its polls do not wait for the old request')
  // The old request fails now (not a retry): no forge-failed call lands in the new delivery.
  fail(forgeError('HTTP 502'))
  await polled
  await idle()
  assert.deepEqual(w.shape(), HAPPY)
  assert.deepEqual(w.notes.filter((x) => x.kind === 'called'), [])
})

// --- catch-up: Deliver switched on after the change (Run) --------------------------------------------

test('catch-up · RPM off: turns while Deliver was off; the switch starts nothing; Run takes them as one turn source and delivers', async () => {
  const w = world('catchup-turn')
  w.ports.sessions.firstCheckpointAfter = (id, after) => w.checkpoints[`${id}:${(after ? Number(after.split(':')[1]) : 0) + 1}`]
  const dpm = await w.boot()
  w.turn('e1', 'T1')
  w.turn('e1', 'T2')
  await idle()
  assert.equal(dpm.catchUpPending('e1'), false, 'Deliver off: nothing to catch up')
  await dpm.setConfig('e1', NO_REVIEW)
  await idle()
  assert.deepEqual(w.shape(), [], 'the switch starts nothing: the settings come first')
  assert.equal(dpm.catchUpPending('e1'), true)

  await dpm.catchUp('e1')
  await idle()
  assert.deepEqual(w.shape(), HAPPY, 'the ordinary delivery from there on')
  const s = w.journal()[1].source
  // From the first turn not delivered (cp1, the clone before e1:1) to the tree now, under the last turn's id.
  assert.deepEqual([s.id, s.base, s.baseTree, s.tree], ['turn:e1:2', 'cp1', 'T0', 'T2'])
  assert.equal(dpm.catchUpPending('e1'), false, 'the delivery took it')
  await assert.rejects(dpm.catchUp('e1'), /Nothing to deliver/)
  assert.deepEqual(w.warns, [])
})

test('catch-up · RPM on: a mark that came while Deliver was off is taken by Run as the mark source', async () => {
  const w = world('catchup-mark')
  w.rpmOn.add('e1')
  const dpm = await w.boot()
  w.turn('e1', 'T1')
  w.mark('e1', 1, 'c0')
  await idle()
  assert.deepEqual(w.shape(), [])
  await dpm.setConfig('e1', { deliver: true, requires: { review: true, approve: false } })
  await idle()
  assert.deepEqual(w.shape(), [])
  assert.equal(dpm.catchUpPending('e1'), true)
  w.live.add('e1')
  assert.equal(dpm.catchUpPending('e1'), false, 'a live review run brings its own mark')
  w.live.delete('e1')

  await dpm.catchUp('e1')
  await idle()
  assert.deepEqual(w.shape(), HAPPY)
  assert.equal(w.journal()[1].source.id, 'mark:e1:1')
  assert.equal(dpm.catchUpPending('e1'), false)
})

test('catch-up · a change Deliver took live is never offered', async () => {
  const w = world('catchup-live')
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.turn('e1', 'T1')
  await idle()
  assert.deepEqual(w.shape(), HAPPY)
  assert.equal(dpm.catchUpPending('e1'), false)
})

test('catch-up · a later turn without changes does not hide the change (review F1)', async () => {
  const w = world('catchup-question')
  const changed = {}
  w.ports.sessions.lastChanged = (id) => changed[id]
  const dpm = await w.boot()
  changed.e1 = w.turn('e1', 'T1') // the code
  w.turn('e1', 'T1', { outcome: 'no_changes' }) // a question after it
  await idle()
  await dpm.setConfig('e1', NO_REVIEW)
  assert.equal(dpm.catchUpPending('e1'), true, 'the change before the question still waits')
  await dpm.catchUp('e1')
  await idle()
  assert.deepEqual(w.shape(), HAPPY)
  assert.equal(w.journal()[1].source.id, 'turn:e1:1')
})

test('catch-up · a Run that failed reading the clone is offered again, and the retry delivers (review F2)', async () => {
  const w = world('catchup-retry')
  const dpm = await w.boot()
  w.turn('e1', 'T1')
  await idle()
  await dpm.setConfig('e1', NO_REVIEW)
  const tree = w.ports.git.tree
  w.ports.git.tree = async () => {
    throw new Error('docker: container gone')
  }
  await assert.rejects(dpm.catchUp('e1'), /container gone/)
  w.ports.git.tree = tree
  assert.equal(dpm.catchUpPending('e1'), true, 'the failed Run did not take the change')
  await dpm.catchUp('e1')
  await idle()
  assert.deepEqual(w.shape(), HAPPY)
  assert.equal(dpm.catchUpPending('e1'), false)
})

test('catch-up · a restart before Run does not take the missed change: it still waits for Run (review F3)', async () => {
  const w = world('catchup-restart')
  w.rpmOn.add('e2') // e2's mark too
  let dpm = await w.boot()
  w.turn('e1', 'T1') // Deliver off: missed, remembered on disk
  w.mark('e2', 1, 'c0')
  await idle()
  await dpm.setConfig('e1', NO_REVIEW)
  await dpm.setConfig('e2', { deliver: true, requires: { review: true, approve: false } })
  dpm = await w.restart(dpm)
  await idle()
  assert.deepEqual(w.shape(), [], 'recovery starts nothing: the settings may still be unfinished')
  assert.equal(dpm.catchUpPending('e1'), true)
  assert.equal(dpm.catchUpPending('e2'), true, 'a mark missed while Deliver was off waits too')
  await dpm.catchUp('e1')
  await idle()
  assert.deepEqual(w.shape().slice(0, 2), ['start', 'source'])
  assert.equal(w.journal()[1].source.id, 'turn:e1:1')
  assert.equal(dpm.catchUpPending('e1'), false)
})

test('catch-up · several repos: a repo whose Run failed is offered again while another already took it (review F2)', async () => {
  const w = world('catchup-two-repos')
  w.facts.e1.writeRepos = ['app', 'lib']
  const dpm = await w.boot()
  const t = w.turn('e1', 'T1')
  w.checkpoints[t.turnId].push({ repo: 'lib', commit: w.checkpoints[t.turnId][0].commit })
  await idle()
  await dpm.setConfig('e1', NO_REVIEW)
  const tree = w.ports.git.tree
  w.ports.git.tree = async (ws, task, repo) => {
    if (repo === 'app') throw new Error('docker: container gone')
    return tree(ws, task, repo)
  }
  await assert.rejects(dpm.catchUp('e1'), /container gone/)
  const lib = path.join(w.root, 'w', 't', 'dpm', 'units', 'lib', '1.jsonl')
  assert.ok(fs.existsSync(lib), 'lib took the change')
  assert.deepEqual(w.shape(), [], 'app did not')
  assert.equal(dpm.catchUpPending('e1'), true, 'app is still outstanding')
  w.ports.git.tree = tree
  await dpm.catchUp('e1')
  await idle()
  assert.deepEqual(w.shape().slice(0, 2), ['start', 'source'])
  assert.equal(dpm.catchUpPending('e1'), false)
})

test('catch-up · a live turn after Deliver was switched on carries the missed change, from the first undelivered turn', async () => {
  const w = world('catchup-carried')
  w.ports.sessions.firstCheckpointAfter = (id, after) => w.checkpoints[`${id}:${(after ? Number(after.split(':')[1]) : 0) + 1}`]
  const dpm = await w.boot()
  w.turn('e1', 'T1') // missed
  await idle()
  await dpm.setConfig('e1', NO_REVIEW)
  w.turn('e1', 'T2') // no Run: the next turn settles with Deliver on
  await idle()
  const s = w.journal()[1].source
  assert.deepEqual([s.id, s.base, s.baseTree, s.tree], ['turn:e1:2', 'cp1', 'T0', 'T2'], 'the chain is whole: from before e1:1')
  assert.equal(dpm.catchUpPending('e1'), false)
})

// --- §17: a session's own changes that no turn reported (field case, 2026-12-22) ----------------------------

/** The session manager's `firstCheckpointAfter`: the checkpoint before `id`'s first turn after `after`. */
function firstAfter(w) {
  w.ports.sessions.firstCheckpointAfter = (id, after) => {
    const from = after ? Number(after.split(':')[1]) : 0
    const next = Object.keys(w.checkpoints).filter((k) => k.startsWith(`${id}:`) && Number(k.split(':')[1]) > from).sort((a, b) => Number(a.split(':')[1]) - Number(b.split(':')[1]))[0]
    return next && w.checkpoints[next]
  }
}

test('§17 field case · RPM on: turns 1–2 edit without reporting changes; the mark of turn 3 from its own checkpoint is uncovered, approval and Resume do not help, no Adopt is offered', async () => {
  const w = world('field-unreported-mark')
  firstAfter(w)
  delete w.facts.e2 // one writer: only where the gap lies decides what a turn can do
  w.rpmOn.add('e1')
  const dpm = await w.boot()
  await dpm.setConfig('e1', { deliver: true, requires: { review: true, approve: true } })
  w.turn('e1', 'T1', { outcome: 'blocked' })
  w.turn('e1', 'T2', { outcome: 'no_changes' })
  w.turn('e1', 'T3')
  await idle()
  assert.deepEqual(w.shape(), [], 'with RPM on a turn is no source: DPM waits for the mark')
  // RPM before §17: the run's base was the checkpoint before turn 3, which already held turns 1–2.
  w.mark('e1', 1, 'cp3')
  await idle()
  assert.deepEqual(w.shape(), ['start', 'source', 'call:uncovered'])
  assert.deepEqual(w.journal()[0].delivered, { commit: 'c0', tree: 'T0' })
  assert.equal(w.journal()[1].source.baseTree, 'T2', 'the mark starts at T2; nothing covers T0 → T2')
  // You approve the whole undelivered diff and Resume: approval is no coverage.
  await dpm.approve('w', 't', 'app', true)
  await dpm.command('w', 't', 'app', 'resume')
  await idle()
  assert.deepEqual(w.shape().slice(-1), ['call:uncovered'])
  const v = dpm.state('w', 't', 'app')
  // HEAD = tip: Adopt has nothing to adopt, so the text does not send you there first (and the UI hides it).
  assert.equal(v.head, v.tip)
  // The gap is before the mark: a later run starts after it, so no turn can close it (review F2).
  assert.match(v.status.text, /no session turn takes them in now: commit them yourself \(a terminal\), then Adopt/)
  assert.doesNotMatch(v.status.text, /next turn|Adopt takes the clone's history/)
})

test('§17 field case · RPM on: the mark from where RPM now starts (before turn 1) covers the whole diff and commits', async () => {
  const w = world('field-unreported-mark-fixed')
  w.rpmOn.add('e1')
  const dpm = await w.boot()
  await dpm.setConfig('e1', { deliver: true, requires: { review: true, approve: false } })
  w.turn('e1', 'T1', { outcome: 'blocked' })
  w.turn('e1', 'T2', { outcome: 'no_changes' })
  w.turn('e1', 'T3')
  w.mark('e1', 1, 'cp1') // RPM's base: the first checkpoint after the session's last mark (requirements-delivery §17)
  await idle()
  assert.deepEqual(w.shape(), HAPPY)
  const s = w.journal()[1].source
  assert.deepEqual([s.baseTree, s.tree], ['T0', 'T3'])
})

test('§17 · RPM off: a turn source carries the session\'s earlier turns that edited without reporting changes', async () => {
  const w = world('field-unreported-turn')
  firstAfter(w)
  delete w.facts.e2 // the one writer: a live turn reaches back only then (review F1)
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW)
  w.turn('e1', 'T1', { outcome: 'blocked' })
  w.turn('e1', 'T2', { outcome: 'cancelled' })
  w.turn('e1', 'T3')
  await idle()
  assert.deepEqual(w.shape(), HAPPY, 'before §17: start, source, call:uncovered')
  const s = w.journal()[1].source
  assert.deepEqual([s.id, s.base, s.baseTree, s.tree], ['turn:e1:3', 'cp1', 'T0', 'T3'])
  // Delivered: the next unreported turn and a change start after the last turn source.
  w.turn('e1', 'T4', { outcome: 'incomplete' })
  w.turn('e1', 'T5')
  await idle()
  const s2 = w.journal().filter((e) => e.kind === 'source').at(-1).source
  assert.deepEqual([s2.id, s2.base, s2.baseTree], ['turn:e1:5', 'cp4', 'T3'])
  assert.deepEqual(w.shape().slice(-5), ['source', 'step:commit', 'committed', 'step:push', 'pushed'])
  assert.deepEqual(w.warns, [])
})

test('§17 · RPM off: no reach-back past another writer\'s source, nor past a commit', async () => {
  const w = world('reach-back-limits')
  firstAfter(w)
  const dpm = await w.boot()
  await dpm.setConfig('e1', { ...NO_REVIEW, requires: { review: false, approve: true } })
  await dpm.setConfig('e2', { ...NO_REVIEW, requires: { review: false, approve: true } })
  w.turn('e1', 'T1')
  await idle()
  w.turn('e1', 'T1', { outcome: 'no_changes' }) // a question: e1's earlier checkpoint is cp2 (T1)
  w.turn('e2', 'T2')
  await idle()
  w.turn('e1', 'T3')
  await idle()
  const sources = w.journal().filter((e) => e.kind === 'source').map((e) => [e.source.id, e.source.baseTree, e.source.tree])
  assert.deepEqual(sources, [['turn:e1:1', 'T0', 'T1'], ['turn:e2:3', 'T1', 'T2'], ['turn:e1:4', 'T2', 'T3']], 'e1 starts where e2 ended, not at cp2')

  // A commit by hand moves HEAD between e1's unreported turn and its next change: no reach-back past it.
  const w2 = world('reach-back-commit')
  firstAfter(w2)
  delete w2.facts.e2 // the one writer, so only the commit stops it
  const dpm2 = await w2.boot()
  await dpm2.setConfig('e1', NO_REVIEW)
  w2.turn('e1', 'T1', { outcome: 'blocked', head: 'hand' })
  w2.commits.hand = { tree: 'T1', parents: ['c0'] }
  w2.turn('e1', 'T2')
  await idle()
  const s = w2.journal()[1].source
  assert.deepEqual([s.base, s.baseTree], ['cp2', 'T1'], 'its own checkpoint, as before §17')
  void dpm
})

test('§17 R3 · the uncovered call offers a turn only when the gap is after every source and one session writes (review F2)', async () => {
  const w = world('gap-at-end')
  delete w.facts.e2
  w.rpmOn.add('e1')
  const dpm = await w.boot()
  await dpm.setConfig('e1', { deliver: true, requires: { review: true, approve: true } })
  w.turn('e1', 'T1')
  w.mark('e1', 1, 'cp1')
  await idle()
  // After the mark: a turn that edits and ends blocked — nothing covers T1 → T2, but it is after the mark.
  w.turn('e1', 'T2', { outcome: 'blocked' })
  w.setQuiet(true)
  await idle()
  assert.deepEqual(w.shape().slice(-1), ['call:uncovered'])
  let text = dpm.state('w', 't', 'app').status.text
  assert.match(text, /its next turn that does takes them in; otherwise commit them yourself/)
  // Another executor writes the repo: a turn no longer reaches back, so it is not offered.
  w.facts.e2 = { id: 'e2', ws: 'w', task: 't', title: 'Helper', role: 'executor', writeRepos: ['app'], state: 'started' }
  text = dpm.state('w', 't', 'app').status.text
  assert.match(text, /no session turn takes them in now/)
  w.facts.e2.state = 'draft'
  assert.match(dpm.state('w', 't', 'app').status.text, /its next turn that does takes them in/, 'a draft has written nothing')
})

test('§17 · no reach-back past a change of another writer that nothing recorded (no delivery open, it does not deliver; review F1)', async () => {
  const w = world('reach-back-other-writer')
  firstAfter(w)
  const dpm = await w.boot()
  await dpm.setConfig('e1', NO_REVIEW) // e2 keeps Deliver off
  w.turn('e1', 'T1', { outcome: 'blocked' })
  await idle()
  w.turn('e2', 'T2')
  await idle()
  assert.deepEqual(w.shape(), [], 'e2 does not deliver and no delivery is open: its change is recorded nowhere')
  w.turn('e1', 'T3')
  await idle()
  const s = w.journal()[1].source
  assert.deepEqual([s.base, s.baseTree], ['cp3', 'T2'], 'e1 starts after e2’s change, not at cp1: e2’s work is not delivered under e1')
  assert.deepEqual(w.shape(), ['start', 'source', 'call:uncovered'])
})
