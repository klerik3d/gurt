// createDpm (docs/requirements-delivery.md §12): the journals, configs and
// queues on disk, your entries (config, approve, commands, the queue's order
// and pause), and the reads (units, state, queue, stepRunning) from the fold
// and the facts DPM last read (T8). The engine (engine.ts, T9–T11) adds the
// subscriptions that record sources, the decisions and the steps; each of
// your entries is a boundary for it.
import {
  defaultDpmConfig,
  deliveryView,
  fold,
  queueView,
  unitView,
  type DeliveryState,
  type DeliveryView,
  type DpmCommand,
  type DpmConfig,
  type DpmConfigPatch,
  type DpmOverview,
  type NewEntry,
  type UnitView
} from '../core'
import type { Clock, Dpm } from './api'
import { checkSegment, checkTask, parseQueueItem, repoQueue, withRepoQueue } from './disk'
import { Engine } from './engine'
import { factsOf, quietOf } from './facts'
import { configKey, Journals, queueKey, unitKey, type DeliveryRec, type UnitKey, type UnitRec } from './journals'
import type { DpmPorts } from './ports'

const COMMANDS: readonly DpmCommand[] = ['pause', 'resume', 'retry', 'stop', 'adopt', 'merge']

const systemClock: Clock = {
  now: () => Date.now(),
  after(ms, fn) {
    const t = setTimeout(fn, ms)
    t.unref?.()
    return () => clearTimeout(t)
  }
}

export function createDpmImpl(ports: DpmPorts, opts?: { clock?: Clock; warn?: (msg: string) => void }): Dpm {
  const clock = opts?.clock ?? systemClock
  const warn = opts?.warn ?? ((msg: string) => console.warn(msg))
  const journals = new Journals(ports, clock, warn)
  const engine = new Engine(ports, journals, clock, warn)

  // Names from IPC become paths (store.dir, store.wsDir): checked before any use.
  const unit = (ws: string, task: string, repo: string): UnitKey =>
    ({ ws: checkSegment('workspace', ws), task: checkTask(task), repo: checkSegment('repo', repo) })

  const withComment = (comment: string | undefined): { comment?: string } => {
    const c = typeof comment === 'string' ? comment.trim() : ''
    return c ? { comment: c } : {}
  }

  const quiet = (u: UnitKey): boolean => quietOf(ports, u)

  const names = (id: string): string | undefined => ports.sessions.info(id)?.title

  // The fold runs twice (here and in deliveryView): the facts need the sources.
  const viewOf = (rec: UnitRec, d: DeliveryRec): DeliveryView =>
    deliveryView(d.entries, factsOf(ports, journals, clock, rec, d, fold(d.entries)), names)

  /** The open delivery of a unit, or a refusal. */
  const openOf = (u: UnitKey): { rec: DeliveryRec; state: DeliveryState } => {
    const open = journals.open(u)
    if (!open) throw new Error(journals.last(u) ? `The last delivery of ${u.repo} is over.` : `There is no delivery of ${u.repo} yet.`)
    return open
  }

  const notQuiet = (u: UnitKey): Error => new Error(`A session is working on ${u.repo}: try again once it is done.`)

  /** Read the clone, and keep what was read for the views. */
  const readClone = async (u: UnitKey): Promise<{ head: string; tree: string; branchRef: string | undefined }> => {
    const now = await ports.git.tree(u.ws, u.task, u.repo)
    const local = journals.unit(u)?.seen?.local
    journals.see(u, { head: now.head, tree: now.tree, ...(local && { local }) })
    return now
  }

  /** Every scope of the workspace DPM knows of: loaded ones, those with a session, and those the queue names. */
  const scopesOf = (ws: string): string[] => {
    const tasks = new Set(journals.loaded().filter((s) => s.ws === ws).map((s) => s.task))
    for (const id of ports.sessions.list()) {
      const f = ports.sessions.info(id)
      if (f?.ws === ws) tasks.add(f.task)
    }
    for (const q of Object.values(journals.queue(ws))) for (const item of q.order) {
      const p = parseQueueItem(item)
      if (p) tasks.add(p.task)
    }
    return [...tasks].sort()
  }

  const unitsOf = (ws: string, task: string): UnitView[] =>
    journals.units(ws, task).flatMap((rec) => {
      const d = rec.deliveries[rec.deliveries.length - 1]
      if (!d) return []
      try {
        // The scope's name of now: an ended delivery of a renamed scope keeps the old one in its `start` (T12).
        return [{ ...unitView(viewOf(rec, d)), ws, task }]
      } catch (e) {
        warn(`dpm: ${ws}/${task}/${rec.repo}: ${String(e)}`)
        return []
      }
    })

  /** Your entry into the unit's open delivery: checked and written inside the unit's write queue. */
  async function yours(u: UnitKey, build: (open: { rec: DeliveryRec; state: DeliveryState }) => Promise<NewEntry | undefined> | NewEntry | undefined): Promise<void> {
    await journals.serial(unitKey(u), async () => {
      const open = openOf(u)
      const e = await build(open)
      if (e) await journals.append(u, open.rec, e)
    })
  }

  /** The units a queue change may move: the items it names and every loaded unit of the workspace on that repo. */
  const emitQueue = (ws: string, repo: string, items: readonly string[]): void => {
    const seen = new Set<string>()
    const emit = (task: string): void => {
      if (seen.has(task)) return
      seen.add(task)
      journals.emit({ ws, task, repo })
    }
    for (const item of items) {
      const p = parseQueueItem(item)
      if (p) emit(p.task)
    }
    for (const s of journals.loaded()) if (s.ws === ws && s.units.has(repo)) emit(s.task)
  }

  return {
    async load() {
      const wss = new Set<string>()
      for (const id of ports.sessions.list()) {
        const f = ports.sessions.info(id)
        if (!f) continue
        journals.scope(f.ws, f.task)
        wss.add(f.ws)
      }
      for (const ws of wss) for (const task of scopesOf(ws)) journals.scope(ws, task)
    },
    // §12: the sources missed while down, the probes of running steps, the decisions. It also starts listening.
    recover: () => engine.recover(),
    // The subscriptions (settled turns, marks, quiet, deletes, copies) are the engine's.
    start: () => engine.start(),
    stop: () => engine.stop(),

    config: (session) => journals.config(session),
    catchUpPending: (session) => engine.catchUpPending(session),
    catchUp: (session) => engine.catchUp(session),
    async setConfig(session, patch) {
      checkPatch(patch)
      const f = ports.sessions.info(session)
      if (!f) throw new Error('No such session.')
      if (f.role !== 'executor') throw new Error('Delivery is configured for executor sessions only.')
      await journals.serial(configKey(session), async () => {
        const cur = journals.config(session)
        const next: DpmConfig = { ...cur, ...patch, requires: { ...cur.requires, ...patch.requires } }
        // §3, §15.6: nothing is merged without a mark.
        if (next.autoMerge && !next.requires.review && !next.requires.approve) {
          throw new Error('Auto-merge needs a mark: keep "requires review" or "requires approval" on.')
        }
        await journals.writeConfig(session, next)
      })
      // The status of every unit the session writes, or has a source in, may change: a boundary for each.
      const emitted = new Set<string>()
      for (const rec of journals.units(f.ws, f.task)) {
        if (!f.writeRepos.includes(rec.repo) && !journals.open(rec)?.state.sources.some((s) => s.session === session)) continue
        journals.emit(rec)
        emitted.add(rec.repo)
        if (journals.open(rec)) await engine.boundary(rec)
      }
      // A repo it writes with no delivery yet changes no status, but the other writers' Delivery blocks fold this
      // config into their hint (T13, review F7): they hear of it too. An event only, no boundary.
      for (const repo of f.writeRepos) if (!emitted.has(repo)) journals.emit({ ws: f.ws, task: f.task, repo })
    },

    units(ws, task) {
      return unitsOf(checkSegment('workspace', ws), checkTask(task))
    },
    state(ws, task, repo, n) {
      const u = unit(ws, task, repo)
      const rec = journals.unit(u)
      const d = journals.delivery(u, n)
      return rec && d ? viewOf(rec, d) : undefined
    },

    async approve(ws, task, repo, on, comment, tree) {
      if (typeof on !== 'boolean') throw new Error('approve takes on = true or false.')
      // Only compared with what the clone reads, never used as a path or an argument.
      if (tree !== undefined && (typeof tree !== 'string' || !tree || tree.length > 128))
        throw new Error('tree must be the git tree id you were shown.')
      const u = unit(ws, task, repo)
      await yours(u, async ({ state }) => {
        if (!on) {
          if (!state.approval) throw new Error(`There is no approval of ${repo} to withdraw.`)
          return { by: 'you', kind: 'unapprove', ...withComment(comment) }
        }
        // §4.1: only while the unit is quiet and has something undelivered.
        if (!quiet(u)) throw notQuiet(u)
        const now = await readClone(u)
        if (!quiet(u)) throw notQuiet(u)
        if (now.tree === state.tip.tree) throw new Error(`Nothing undelivered in ${repo} to approve.`)
        // T13: the approval is of the diff you were shown, never of a change made since (Files view, terminal).
        if (tree !== undefined && now.tree !== tree)
          throw new Error(`The working tree of ${repo} changed since the diff you were shown: look at it again.`)
        if (state.approval?.tree === now.tree) throw new Error(`The working tree of ${repo} is already approved.`)
        return { by: 'you', kind: 'approve', head: now.head, tree: now.tree, ...withComment(comment) }
      })
      await engine.boundary(u)
    },

    async command(ws, task, repo, cmd, comment, n) {
      /** §16 R5: `tree` is tip's tree with the default branch (fetched now, under the hold) merged in and nothing
       *  else — an Update from main. Anything else, or any failure to tell, is `false`: the adopt is unmarked. */
      const onlyDefaultIn = async (u: UnitKey, tip: string, tree: string): Promise<boolean> => {
        if (!ports.sessions.hold(u.ws, u.task, u.repo)) return false
        try {
          const def = await ports.git.fetchDefault(u.ws, u.task, u.repo)
          const merged = await ports.git.mergeTree(u.ws, u.task, u.repo, def.commit, tip)
          return typeof merged === 'object' && merged.tree === tree
        } catch {
          return false
        } finally {
          ports.sessions.release(u.ws, u.task, u.repo)
        }
      }
      if (!COMMANDS.includes(cmd)) throw new Error(`Unknown command: ${String(cmd)}.`)
      if (n !== undefined && (!Number.isInteger(n) || n < 1)) throw new Error('n must be the number of a delivery.')
      const u = unit(ws, task, repo)
      let ended = false
      await journals.serial(unitKey(u), async () => {
        const { rec, state } = openOf(u)
        // The delivery you chose it for (T14): another one open now is not what you confirmed.
        if (n !== undefined && state.n !== n)
          throw new Error(`Delivery ${n} of ${repo} is over; delivery ${state.n} is open now: look at it again.`)
        const c = withComment(comment)
        let entry: NewEntry = { by: 'you', kind: 'command', cmd, ...c }
        switch (cmd) {
          case 'pause':
            if (state.paused) throw new Error('The delivery is already paused.')
            break
          case 'resume':
            // Like any command of yours it also lifts a call (§4.2).
            if (!state.paused && !state.called) throw new Error('The delivery is neither paused nor waiting for you.')
            break
          case 'retry':
            if (!state.called) throw new Error('Nothing to retry: the delivery is not waiting for you.')
            break
          case 'stop':
            break
          case 'merge': {
            // §16 R5: you vouch for a ready delivery the queue would not merge by itself.
            const config = state.config ?? defaultDpmConfig()
            if (!state.commits.length && !state.adopted) throw new Error(`Nothing to merge yet: delivery ${state.n} of ${repo} has no commit.`)
            if (state.mergeAsked) throw new Error(`The merge of ${repo} is asked for already: it waits for its turn in the merge queue.`)
            if (config.autoMerge && !state.unmarked) throw new Error(`gurt merges ${repo} by itself once checks are green: nothing to ask.`)
            break
          }
          case 'adopt': {
            // §4.2: your history becomes `delivered`: HEAD and its tree. Not while a step runs: the step (a push
            // of the old tip, its result, its probe after a restart) is about the tip it started from (T9).
            if (state.step) throw new Error(`A delivery step of ${repo} is running: adopt once it is done.`)
            if (!quiet(u)) throw notQuiet(u)
            const now = await readClone(u)
            const branch = ports.git.branchFor(ws, task)
            if (now.branchRef !== `refs/heads/${branch}`) throw new Error(`The clone of ${repo} is not on its branch ${branch}.`)
            if (!now.head) throw new Error(`The clone of ${repo} has no commit to adopt.`)
            if (now.head === state.tip.commit) throw new Error(`Nothing to adopt: HEAD of ${repo} is the delivery's tip already.`)
            const tree = await ports.git.treeOf(ws, task, repo, now.head)
            if (!quiet(u)) throw notQuiet(u)
            const clean = tree !== state.tip.tree && state.method === 'pr' && (await onlyDefaultIn(u, state.tip.commit, tree))
            entry = { by: 'you', kind: 'command', cmd, adopt: { commit: now.head, tree }, ...(clean && { clean: true as const }), ...c }
            break
          }
        }
        await journals.append(u, rec, entry)
        // Stop ends the delivery in the same write: with a step running, the engine interrupts it first.
        if (cmd === 'stop') {
          await engine.stopLocked(u, rec)
          ended = true
        }
      })
      if (ended) await engine.sweepConfigs(ws, task)
      else await engine.boundary(u)
    },

    overview() {
      const delivering: DpmOverview['delivering'] = []
      const wss = new Set(journals.loaded().map((s) => s.ws))
      for (const id of ports.sessions.list()) {
        const f = ports.sessions.info(id)
        if (!f) continue
        wss.add(f.ws)
        if (f.role === 'executor' && journals.config(id).deliver) delivering.push({ session: id, ws: f.ws, task: f.task })
      }
      const open = [...wss].sort().flatMap((ws) => scopesOf(ws).flatMap((task) => unitsOf(ws, task).filter((u) => u.open)))
      return { delivering, open }
    },

    queue(ws) {
      checkSegment('workspace', ws)
      const tasks = scopesOf(ws)
      return queueView(ws, journals.queue(ws), tasks.flatMap((task) => unitsOf(ws, task)))
    },
    async queueMove(ws, repo, item, to, by) {
      checkSegment('workspace', ws)
      checkSegment('repo', repo)
      if (by !== undefined && (!Number.isInteger(by) || by === 0)) throw new Error('by must be a whole number of places, not 0.')
      if (by === undefined && !Number.isInteger(to)) throw new Error('The position must be a whole number.')
      let order: string[] = []
      await journals.serial(queueKey(ws), async () => {
        const q = journals.queue(ws)
        const r = repoQueue(q, repo)
        const i = r ? r.order.indexOf(item) : -1
        if (!r || i < 0) throw new Error(`${String(item)} is not in the queue of ${repo}.`)
        // Relative: from where the item is now, in this very write — an item that left meanwhile never makes a
        // one-place move skip a place (review F6). It stops at an end.
        if (by !== undefined) to = Math.max(0, Math.min(r.order.length - 1, i + by))
        if (to < 0 || to >= r.order.length) throw new Error(`Position ${to} is outside the queue of ${repo} (0..${r.order.length - 1}).`)
        if (to === i) return
        order = r.order.filter((x) => x !== item)
        order.splice(to, 0, item)
        await journals.writeQueue(ws, withRepoQueue(q, repo, { order, paused: r.paused }))
      })
      emitQueue(ws, repo, order)
      // A new head may start working now (§6: only the head works).
      if (order.length) await engine.queueChanged(ws, repo)
    },
    async queuePause(ws, repo, paused) {
      checkSegment('workspace', ws)
      checkSegment('repo', repo)
      if (typeof paused !== 'boolean') throw new Error('paused must be true or false.')
      let order: string[] | undefined
      await journals.serial(queueKey(ws), async () => {
        const q = journals.queue(ws)
        const r = repoQueue(q, repo)
        if ((r?.paused ?? false) === paused) return
        order = r?.order ?? []
        await journals.writeQueue(ws, withRepoQueue(q, repo, { order: [...order], paused }))
      })
      if (order) emitQueue(ws, repo, order)
      // Resumed: the head works again.
      if (order && !paused) await engine.queueChanged(ws, repo)
    },

    stepRunning(ws, task) {
      return journals.units(checkSegment('workspace', ws), checkTask(task)).some((u) => journals.open(u)?.state.step !== undefined)
    },
    onChange: (fn) => journals.onChange(fn),

    async endScope(ws, task, why) {
      if (why !== 'scope-deleted' && why !== 'archived') throw new Error(`Unknown end: ${String(why)}.`)
      await engine.endScope(checkSegment('workspace', ws), checkTask(task), why)
    },
    forget(ws, task) {
      checkSegment('workspace', ws)
      if (task !== undefined) checkTask(task)
      // The engine first: it reads the scope's loaded units to stop their timers.
      engine.forgetScope(ws, task)
      journals.forgetScope(ws, task)
      if (task !== undefined) engine.reloadScope(ws, task)
    },
    freezeScope: (ws, task) => engine.freezeScope(checkSegment('workspace', ws), checkTask(task)),
    renameRefusal(ws, task) {
      const repo = engine.scopeBusy(checkSegment('workspace', ws), checkTask(task))
      return repo === undefined ? undefined : `A delivery of ${repo} is open in this scope: stop it before renaming the scope.`
    }
  }
}

/** A config patch from IPC: known keys with valid values only. */
function checkPatch(patch: DpmConfigPatch): void {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('The config patch is not an object.')
  for (const [k, v] of Object.entries(patch)) {
    switch (k) {
      case 'deliver':
      case 'draft':
      case 'autoMerge':
        if (typeof v !== 'boolean') throw new Error(`${k} must be true or false.`)
        break
      case 'requires': {
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('requires must be { review, approve }.')
        for (const [rk, rv] of Object.entries(v as Record<string, unknown>)) {
          if (rk !== 'review' && rk !== 'approve') throw new Error(`Unknown requires field: ${rk}.`)
          if (typeof rv !== 'boolean') throw new Error(`requires.${rk} must be true or false.`)
        }
        break
      }
      case 'fixAttempts':
        if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 5) throw new Error('fixAttempts must be 1..5.')
        break
      default:
        throw new Error(`Unknown config field: ${k}.`)
    }
  }
}
