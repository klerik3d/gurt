// The engine (docs/requirements-delivery.md §4, §5, §7, §9, §12; tasks 9 and
// 10): sources → commit → push → PR, then the watch and the fixes, and
// recovery.
//
// - Subscriptions: a settled executor turn (a turn source while that
//   session's RPM is off, §4.1), `rpm.onChange` (a mark source), `onQuiet`,
//   deleted sessions, copies (the config, §3).
// - Sources are recorded into the unit's open delivery; the first source of a
//   delivering session opens one (§4.3) once `git.method` allows it.
// - At every boundary `next` (core) decides, serially per unit: every write
//   and every decision of a unit goes through `Journals.serial(unitKey)`, the
//   same keyed chain your entries take (T8), so they never interleave.
// - A step entry is written BEFORE its effect (key `<repo>:<n>:<step>`). The
//   effect runs outside the chain and its result is recorded only while that
//   very step is still the running one. A host write takes the clone hold
//   (§9) for the effect only, released in a `finally`.
// - `recover` (§12): a step without a result probes for its effect, journals
//   the result when it is there, and otherwise fails `interrupted` so the next
//   decision repeats it (only if it still holds).
//
// - The watch (T10, §5.3): a poll timer per open PR while the app runs and the
//   unit is not paused (60 s while checks are pending or the delivery is
//   queued, 10 min otherwise; doubled per failure). A poll is journaled only
//   when the facts change (`pollChanged`), and every poll is a boundary.
// - Fixes (§5.4): rerun once per head, fix(ci) with the failed jobs' log,
//   fix(conflict) with the default branch fetched first (`onto`, RPM's base
//   override before the send), to the last source's session or a draft
//   (session-gone). The settled turn answers the fix (`answer`).
// - update (§5.4, §7): forge update-branch, then the clone follows by a
//   fast-forward under the hold; local: merge-tree, a merge commit, the same
//   fast-forward. reset and `end` (merged outside DPM, closed).
//
// - The merge queue (T11, §6, §7): one per (ws, repo) in `<ws>/dpm-queue.json`.
//   At every decision a delivery enters it when it is ready for the queue
//   (`next` would merge or update it as the head) and leaves when it no longer
//   is; items whose delivery is over are dropped. FIFO by entry; only the
//   head works (update, merge), and a change of the head is a boundary for
//   the new one. Merge: the forge's squash on the pushed sha (pr; the head
//   must contain the default branch, else it is updated first), or a
//   fast-forward of the local origin's default (local). Then reset and
//   `end merged`; delivery n+1 starts from the reset commit. Without
//   autoMerge, `ready` is notified once per head; a local delivery's default
//   branch containing tip is "merged by you" (`defaultContains`).
import {
  CI_LOG_MAX_CHARS,
  chainConfig,
  commitMessages,
  dpmChatLines,
  dpmChatLineSummary,
  draftBrief,
  draftTitle,
  firstChain,
  fixCiMessage,
  fixConflictMessage,
  fold,
  next,
  pollChanged,
  prTexts,
  type CallReason,
  type CommitTree,
  type DeliveryState,
  type DpmConfig,
  type DpmChatLine,
  type EndReason,
  type Entry,
  type Facts,
  type FailReason,
  type Fix,
  type FixWhy,
  type NewEntry,
  type PrFacts,
  type RunningStep,
  type Source,
  type StepWhat
} from '../core'
import type { ReviewMark, SettledTurn } from '../../rpm/core'
import type { Clock } from './api'
import { checkTask, parseQueueItem, queueItem, repoQueue, withRepoQueue } from './disk'
import { factsOf, headsQueue, queueWorkOf, quietOf } from './facts'
import { configKey, fullConfig, missedKey, queueKey, unitKey, type DeliveryRec, type Journals, type UnitKey } from './journals'
import type { DpmPorts, ForgeError, SessionFacts } from './ports'

interface Live { rec: DeliveryRec; state: DeliveryState }
/** A failure's cause in one line for a call (§16 R7): the last meaningful line of git's or gh's text, capped. */
function briefCause(detail: string): string {
  const lines = detail.split('\n').map((l) => l.trim()).filter((l) => l && !/^(gh|git) exited with \d+$/.test(l))
  const line = lines[0] ?? detail.trim()
  return line.length > 240 ? `${line.slice(0, 239)}…` : line
}

/** What a `fail` entry may carry besides its reason (T10: a rerun's progress). */
interface FailMore { rerun?: { head: string; runs: number[] } }
type EntryOf<K extends Entry['kind']> = Extract<Entry, { kind: K }>

/** Forge backoff (auth, rate limit: §11): the first wait, doubled per failure, capped. */
const BACKOFF_MS = 60_000
const BACKOFF_MAX_MS = 30 * 60_000
/** A delivery that could not open (the default branch could not be fetched): retried after this, doubled, capped. */
const OPEN_RETRY_MS = 60_000
/** §5.3: polls while checks are pending (or unread), mergeability is being computed, or the delivery is queued… */
const POLL_FAST_MS = 60_000
/** …and otherwise. */
const POLL_SLOW_MS = 10 * 60_000

/** §12: `<repo>:<n>:<step>`. */
const dpmStepKey = (repo: string, n: number, step: number): string => `${repo}:${n}:${step}`

/** What an update step came to (§5.4, §7): the new tip, a fail `next` decides again on, or a call. */
type Follow =
  | { updated: CommitTree }
  | { fail: 'tree-moved' | 'conflict' | 'not-quiet'; detail: string }
  | { call: 'external' | 'git-failed' | 'forge-failed'; detail: string; remote?: string }

/** The failed runs of a poll, once each (§5.4: rerun and log by run). */
const failedRuns = (f: PrFacts | undefined): number[] =>
  [...new Set((f?.failed ?? []).map((x) => x.run).filter((r): r is number => typeof r === 'number'))]

/** Whether the settled turn `t` answers `fix` (§5.4): the turn its message started — for a draft, the draft's
 *  first turn, since its start prompt carries the message. */
const answers = (fix: Fix, t: SettledTurn): boolean =>
  t.outcome !== 'limited' && fix.to === t.sessionId && (fix.drafted === true || (t.origin === 'dpm' && t.key === fix.key))

/**
 * The last update step after the last push, commit or update ended in a fail other than a conflict: its forge
 * part (update-branch) may be done while the clone did not follow (a restart, a hold refused, the working tree
 * not writable from the host). A PR head that moved off the pushed sha is then likely DPM's own update.
 */
function halfUpdate(rec: DeliveryRec, before = Infinity): boolean {
  for (let i = rec.entries.length - 1; i >= 0; i--) {
    const e = rec.entries[i] as Entry
    if (e.seq >= before) continue
    if (e.kind === 'pushed' || e.kind === 'updated' || e.kind === 'committed') return false
    if (e.kind === 'step' && e.what === 'update') {
      const result = rec.entries.slice(i + 1).find((x) => x.kind === 'fail' && x.step === e.step)
      return result?.kind === 'fail' && result.reason !== 'conflict'
    }
  }
  return false
}

/** The keys kept per delivery record: a step key is unique only within its delivery, and a record is unique to its
 *  reading of the journal (a scope deleted and made again, or read again, has new records). */
const keyed = (m: WeakMap<DeliveryRec, Set<string>>, rec: DeliveryRec): Set<string> => {
  let set = m.get(rec)
  if (!set) m.set(rec, (set = new Set()))
  return set
}
const scopeOf = (ws: string, task: string): string => `${ws}\0${task}`

/** A `command stop` is in the delivery's journal: it is over, even when its `end` is not written yet (a crash). */
const stopping = (rec: DeliveryRec): boolean => rec.entries.some((e) => e.kind === 'command' && e.cmd === 'stop')

/**
 * `--force-with-lease` (§5.2) on a sha DPM has journaled, never on one read just before the push:
 * - after `retry` on `external`: the remote sha that call recorded (or the forge's head that raised it), which is
 *   what you chose to push over; a push that came after it is still refused, and you are called again;
 * - otherwise (adopt): the last pushed sha. With nothing pushed yet there is no lease, and the push is a plain one
 *   (a remote branch that is not an ancestor refuses it: `external`, with its sha recorded for a retry).
 */
function leaseOf(rec: DeliveryRec, state: DeliveryState): string | undefined {
  const entries = [...rec.entries].reverse()
  const lastCommand = entries.find((e): e is EntryOf<'command'> => e.kind === 'command')
  if (lastCommand?.cmd === 'retry') {
    const external = entries.find((e): e is EntryOf<'call'> => e.kind === 'call' && e.why === 'external' && e.seq < lastCommand.seq)
    const seen = external?.remote ?? (state.facts && state.facts.head !== state.pushed?.sha ? state.facts.head : undefined)
    if (seen) return seen
  }
  return state.pushed?.sha
}

const repoKey = (u: { ws: string; repo: string }): string => `${u.ws}\0${u.repo}`

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i])

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const isForgeError = (err: unknown): err is ForgeError => err instanceof Error && typeof (err as Partial<ForgeError>).tail === 'string'
const name = (u: UnitKey): string => `${u.ws}/${u.task}/${u.repo}`

export class Engine {
  private subs: (() => void)[] = []
  /** Steps that stop cut, per delivery record (a step key is unique only within its delivery): their effects start nothing more
   *  and their results are dropped. */
  private cancelled = new WeakMap<DeliveryRec, Set<string>>()
  /** unit → the cancel of its forge backoff timer: no decision until it fires (§11). */
  private backoff = new Map<string, () => void>()
  /** Steps this engine journaled, per delivery record: their effects run in this process, so recover never probes them. */
  private launched = new WeakMap<DeliveryRec, Set<string>>()
  /** unit → forge failures in a row (the backoff's exponent); reset by a forge step that worked. */
  private backoffN = new Map<string, number>()
  /** unit → a delivery waiting to open: its sources so far (in order), the retry timer, how often it tried;
   *  `quiet`: it waits for the clone to be quiet (the fetch takes the hold), and the next boundary tries again. */
  private opening = new Map<string, { u: UnitKey; sources: Source[]; cancel: () => void; tries: number; quiet?: true }>()
  /** unit → the blocked reason last notified (T2: once per reason). */
  private blocked = new Map<string, string>()
  /** `<unit>#<n>` → the trees `needs-approval` was notified for (§12: once per tree). */
  private askedApproval = new Map<string, Set<string>>()
  /** unit doing queue work → the heads that waited for it (review F1): each is a boundary once that work is done. */
  private blockedHeads = new Map<string, Map<string, UnitKey>>()
  /** `<ws>\0<repo>` → the units doing the repo's queue work in this process (review F1): a head's update or merge
   *  from its synchronous start (`reserve`), through its preflight, until its effect settles (`queueEffect`); a
   *  reset's or a resumed update's effect while it runs. Kept whatever becomes of the delivery meanwhile — paused,
   *  stopped, out of the queue: the request is still in flight, and its result may yet land. */
  private repoWork = new Map<string, Map<string, number>>()
  /** `<unit>#<n>` → the tip `ready` was last notified for (§6: once per head, without autoMerge). */
  private readyFor = new Map<string, string>()
  /** unit → its poll timer (§5.3): the delivery it polls, when it is due, its cancel. */
  private polls = new Map<string, { n: number; due: number; cancel: () => void }>()
  /** unit → polls failed in a row (the poll's backoff exponent). */
  private pollFails = new Map<string, number>()
  /** Counts `stop`s: a poll in flight across one records nothing. */
  private generation = 0
  /** Units with a poll in flight: no second one is armed until it is back (review F12). Kept with the delivery record
   *  it is for: forgetting the scope drops it (a recreated scope's polls do not wait for an old request), and that
   *  request clears only its own. */
  private inflight = new Map<string, DeliveryRec>()
  /** session → its scope, as last seen (a deleted session has no facts any more). */
  private scopes = new Map<string, { ws: string; task: string }>()
  /** Scopes held still (`quiesce`; until `thaw` or `forgetScope`): no decision of theirs starts a step, and no
   *  delivery of theirs opens. `frozen` (being checked: a rename, an archive's refusal): a delivery that would open
   *  waits with its sources, which the check sees. `closing` (deleted or archived, its deliveries ended): its
   *  sources are dropped, and nothing is written into a scope directory that is going away. */
  private ending = new Map<string, 'frozen' | 'closing'>()

  constructor(
    private ports: DpmPorts,
    private journals: Journals,
    private clock: Clock,
    private warn: (msg: string) => void
  ) {}

  // --- lifecycle -------------------------------------------------------------------------

  start(): void {
    if (this.subs.length) return
    const s = this.ports.sessions
    this.subs.push(
      s.onSettled((t) => void this.settled(t)),
      this.ports.rpm.onChange((e) => void this.rpmChanged(e.executor, e.run)),
      s.onQuiet((ws, task, repo) => void this.boundary({ ws, task, repo })),
      s.onDeleted((id) => void this.deleted(id)),
      s.onCopied((from, to) => void this.copied(from, to))
    )
    // §5.3: the watch runs while the app runs — every open PR known now polls (recover decides them as well).
    for (const scope of this.journals.loaded()) for (const rec of this.journals.units(scope.ws, scope.task)) this.armPoll(rec)
  }

  stop(): void {
    for (const off of this.subs.splice(0)) off()
    for (const cancel of this.backoff.values()) cancel()
    this.backoff.clear()
    for (const o of this.opening.values()) o.cancel()
    this.opening.clear()
    // §5.3: polls run only while the app runs; one in flight now records nothing when it comes back.
    this.generation++
    for (const p of this.polls.values()) p.cancel()
    this.polls.clear()
  }

  /**
   * §12: listen first (an effect started now may settle before this returns),
   * replay the sources that came while DPM was down, then per open delivery:
   * carry out a journaled stop, probe a step without a result, decide.
   */
  async recover(): Promise<void> {
    this.start()
    // Deliveries that were waiting to open, before the replays join them.
    for (const scope of this.journals.loaded()) {
      for (const repo of [...scope.waiting.keys()]) {
        const u = { ws: scope.ws, task: scope.task, repo }
        await this.guarded(u, 'recover waiting', () => this.restoreWaiting(u))
      }
    }
    for (const id of this.ports.sessions.list()) {
      const f = this.executor(id)
      if (!f) continue
      const t = this.ports.sessions.lastSettled(id)
      const mark = this.ports.rpm.marks(id).at(-1)
      const markId = mark && `mark:${mark.executor}:${mark.run}`
      // A change missed while Deliver was off waits for Run, even with Deliver on now (catch-up): no replay.
      const m = this.journals.missed(id)
      const awaitsRun = (sourceId: string, repo: string): boolean => m?.id === sourceId && m.repos.includes(repo)
      for (const repo of f.writeRepos) {
        const u = { ws: f.ws, task: f.task, repo }
        await this.guarded(u, 'recover sources', async () => {
          if (t && this.isTurnSource(t) && !awaitsRun(`turn:${t.turnId}`, repo)) await this.turnSource(u, f, t)
          if (mark && markId && !awaitsRun(markId, repo)) await this.markSource(u, f, mark)
        })
      }
      // What came while DPM was down and nothing delivers it: remembered for Run, as live (a crash before the note).
      const change = this.lastChange(id)
      if (change && !this.ports.rpm.enabled(id)) await this.noteMissed(f, `turn:${change.turnId}`).catch((err: unknown) => this.warn(`dpm: missed change ${id}: ${errText(err)}`))
      if (markId && this.ports.rpm.enabled(id)) await this.noteMissed(f, markId).catch((err: unknown) => this.warn(`dpm: missed change ${id}: ${errText(err)}`))
    }
    for (const scope of this.journals.loaded()) {
      for (const rec of this.journals.units(scope.ws, scope.task)) {
        const u = { ws: rec.ws, task: rec.task, repo: rec.repo }
        await this.guarded(u, 'recover', () => this.recoverUnit(u))
      }
    }
    // A delivery still waiting to open: a boundary tries it now.
    for (const w of [...this.opening.values()]) if (!this.journals.open(w.u)) await this.boundary(w.u)
  }

  // --- for dpm.ts ----------------------------------------------------------------------------

  /** A boundary now: after your entry, a config change, an event. */
  boundary(u: UnitKey): Promise<void> {
    return this.guarded(u, 'boundary', () => this.decide(u))
  }

  /** A step that stop (or the scope's end) cut: its effect starts nothing more, and its result is dropped. */
  private cut(rec: DeliveryRec, key: string): void {
    keyed(this.cancelled, rec).add(key)
  }

  private isCut(rec: DeliveryRec, key: string): boolean {
    return this.cancelled.get(rec)?.has(key) === true
  }

  /**
   * Stop (T8: with a step running the engine interrupts it). Call inside
   * `serial(unitKey(u))`, in the same write as the `command stop` entry, so no
   * result recorded in between starts the next step. A running effect is not
   * killed: it finishes, and its result is dropped.
   */
  async stopLocked(u: UnitKey, rec: DeliveryRec): Promise<void> {
    const state = fold(rec.entries)
    if (state.ended) return
    if (state.step) {
      this.cut(rec, state.step.key)
      await this.journals.append(u, rec, { by: 'dpm', kind: 'fail', step: state.step.step, reason: 'interrupted', detail: 'stopped by you' })
    }
    await this.journals.append(u, rec, { by: 'dpm', kind: 'end', why: 'stopped' })
    // T8: removing a stopped delivery from its queue is the exit rule's (§6).
    await this.leaveQueue(u, rec.n)
    this.wakeBlocked(u)
  }

  /** Carry out a journaled stop (inside serial): the end, then the configs it held. */
  private async endStopped(u: UnitKey, rec: DeliveryRec): Promise<void> {
    await this.stopLocked(u, rec)
    await this.sweepConfigs(u.ws, u.task)
  }

  /** §3: the configs of gone sessions that no open delivery of the scope needs any more go (after an end). */
  async sweepConfigs(ws: string, task: string): Promise<void> {
    for (const id of this.journals.goneConfigs(ws, task)) {
      await this.journals
        .serial(configKey(id), () => this.journals.dropConfigIfUnused(id))
        .catch((e: unknown) => this.warn(`dpm: drop config ${id}: ${errText(e)}`))
    }
  }

  // --- the scope's own lifecycle (kernel, T12) ------------------------------------------------

  /**
   * Hold the scope still: no decision of its units starts anything (no step, no delivery opens) from now, and every
   * unit's queued work — a decision in flight, a merge's preflight, a first delivery opening — is waited for. The
   * scope's units then, read or not. Until `thaw` (or `forgetScope`).
   */
  private async quiesce(ws: string, task: string): Promise<UnitKey[]> {
    if (!this.ending.has(scopeOf(ws, task))) this.ending.set(scopeOf(ws, task), 'frozen')
    const units = (): Map<string, UnitKey> => {
      const out = new Map<string, UnitKey>()
      const add = (u: UnitKey): void => void out.set(unitKey(u), { ws: u.ws, task: u.task, repo: u.repo })
      for (const rec of this.journals.units(ws, task)) add(rec)
      for (const repo of this.journals.scope(ws, task).waiting.keys()) add({ ws, task, repo })
      for (const o of this.opening.values()) if (o.u.ws === ws && o.u.task === task) add(o.u)
      for (const u of this.journals.queuedUnits(ws, task)) add(u)
      return out
    }
    for (const u of units().values()) await this.journals.serial(unitKey(u), async () => undefined)
    return [...units().values()]
  }

  /** The scope's decisions go on: each loaded unit decides again (what was held back meanwhile). */
  private thaw(ws: string, task: string): void {
    if (!this.ending.delete(scopeOf(ws, task))) return
    if (!this.journals.loaded().some((s) => s.ws === ws && s.task === task)) return
    for (const rec of this.journals.units(ws, task)) void this.boundary(rec)
    for (const o of [...this.opening.values()]) if (o.u.ws === ws && o.u.task === task) void this.boundary(o.u)
  }

  /** What keeps an archive from ending the unit: a step running, or a queue step's effect still in flight (a merge
   *  that stop cut may yet land on the forge). */
  private working(u: UnitKey): boolean {
    return this.journals.open(u)?.state.step !== undefined || this.repoWork.get(repoKey(u))?.has(unitKey(u)) === true
  }

  /**
   * §4.3: the scope is deleted or archived. First the scope is held still (`quiesce`), so the check and the end
   * see the same journal. `archived` refuses while a step runs (§12), and then ends nothing. `scope-deleted`
   * cuts a running step as stop does: `fail interrupted`, its effect finishes and its result is dropped.
   * Each open delivery ends with `why`, in its unit's queue; one that a stop already ended in the journal ends
   * `stopped`. A delivery waiting to open is dropped, with its `waiting.json`. The units leave their repo's
   * queue, and their timers stop. Until `forgetScope`, nothing of the scope starts again. Every unit is tried;
   * the first failure is thrown after.
   */
  async endScope(ws: string, task: string, why: 'scope-deleted' | 'archived'): Promise<void> {
    const units = await this.quiesce(ws, task)
    if (why === 'archived') {
      const busy = units.find((u) => this.working(u))
      if (busy) {
        this.thaw(ws, task)
        throw new Error(`A delivery step of ${busy.repo} is running in this scope; wait for it or stop the delivery before archiving`)
      }
    }
    this.ending.set(scopeOf(ws, task), 'closing')
    let failed: Error | undefined
    for (const u of units) {
      await this.journals
        .serial(unitKey(u), async () => {
          this.dropTimers(u)
          const live = this.journals.open(u)
          if (live) {
            const end: EndReason = stopping(live.rec) ? 'stopped' : why
            if (live.state.step) {
              this.cut(live.rec, live.state.step.key)
              const detail = end === 'stopped' ? 'stopped by you' : why === 'archived' ? 'the scope was archived' : 'the scope was deleted'
              await this.journals.append(u, live.rec, { by: 'dpm', kind: 'fail', step: live.state.step.step, reason: 'interrupted', detail })
            }
            await this.journals.append(u, live.rec, { by: 'dpm', kind: 'end', why: end })
            await this.leaveQueue(u, live.rec.n)
          }
          await this.journals.setWaiting(u, [])
          this.wakeBlocked(u)
        })
        .catch((e: unknown) => {
          this.warn(`dpm: ${name(u)}: end ${why}: ${errText(e)}`)
          failed ??= e instanceof Error ? e : new Error(errText(e))
        })
    }
    if (failed) throw failed
  }

  /**
   * Rename (T12): the scope is held still, then refused while a delivery of it is open or waits to open — the
   * journal, the queue item and the PR's branch name it. The returned function lets it go on (after the rename,
   * `forgetScope` of both names does that too).
   */
  async freezeScope(ws: string, task: string): Promise<() => void> {
    await this.quiesce(ws, task)
    const repo = this.scopeBusy(ws, task)
    if (repo !== undefined) {
      this.thaw(ws, task)
      throw new Error(`A delivery of ${repo} is open in this scope: stop it before renaming the scope.`)
    }
    return () => this.thaw(ws, task)
  }

  /** The scope's files were removed, moved or brought back (delete, archive, rename, restore): its timers and
   *  memory go, and it is read from disk again on its next use. `task` omitted: every scope of the workspace. */
  forgetScope(ws: string, task?: string): void {
    const mine = (u: { ws: string; task: string }): boolean => u.ws === ws && (task === undefined || u.task === task)
    for (const o of [...this.opening.values()]) if (mine(o.u)) this.dropTimers(o.u)
    for (const scope of this.journals.loaded()) {
      if (!mine(scope)) continue
      for (const rec of scope.units.values()) this.dropTimers(rec)
    }
    for (const [id, s] of this.scopes) if (mine(s)) this.scopes.delete(id)
    for (const k of [...this.ending.keys()]) {
      const [w, t] = k.split('\0')
      if (w === ws && (task === undefined || t === task)) this.ending.delete(k)
    }
  }

  /** After `forgetScope` and the journals' (dpm.ts): the scope as it is on disk now gets its timers back — the polls
   *  of its open deliveries, and the deliveries waiting to open (the next boundary tries them). */
  reloadScope(ws: string, task: string): void {
    for (const rec of this.journals.units(ws, task)) this.armPoll(rec)
    for (const repo of [...this.journals.scope(ws, task).waiting.keys()]) {
      const u = { ws, task, repo }
      void this.guarded(u, 'reload waiting', () => this.restoreWaiting(u))
    }
  }

  /** A delivery of the scope is open, or waits to open (rename refuses: its journals and queue items name the task). */
  scopeBusy(ws: string, task: string): string | undefined {
    for (const rec of this.journals.units(ws, task)) if (this.journals.open(rec)) return rec.repo
    for (const repo of this.journals.scope(ws, task).waiting.keys()) return repo
    for (const o of this.opening.values()) if (o.u.ws === ws && o.u.task === task) return o.u.repo
    return undefined
  }

  /** The unit's timers (poll, forge backoff, a delivery waiting to open) stop, and what they counted is reset. */
  private dropTimers(u: UnitKey): void {
    const k = unitKey(u)
    this.polls.get(k)?.cancel()
    this.polls.delete(k)
    this.pollFails.delete(k)
    this.inflight.delete(k)
    this.backoff.get(k)?.()
    this.backoff.delete(k)
    this.backoffN.delete(k)
    this.opening.get(k)?.cancel()
    this.opening.delete(k)
    this.blocked.delete(k)
  }

  // --- subscriptions -------------------------------------------------------------------------

  /** An executor's facts, remembering its scope; undefined for anything else. */
  private executor(id: string): SessionFacts | undefined {
    const f = this.ports.sessions.info(id)
    if (!f) return undefined
    this.scopes.set(id, { ws: f.ws, task: f.task })
    return f.role === 'executor' ? f : undefined
  }

  /** §4.1: a settled turn with changes is a source when that session's RPM is off (with it on, DPM waits for the mark). */
  private isTurnSource(t: SettledTurn): boolean {
    return t.outcome === 'changes' && !this.ports.rpm.enabled(t.sessionId)
  }

  private settled(t: SettledTurn): void {
    if (t.outcome === 'limited') return // not a boundary: the turn continues by itself
    const f = this.executor(t.sessionId)
    if (!f) return
    // Catch-up: a turn change of this session missed while Deliver was off, not taken by Run yet. A live turn
    // source of a repo it was missed in carries it: it starts where Run's would, and the repo leaves the record.
    const missed = this.journals.missed(f.id)
    const carries = (repo: string): boolean => !!missed?.id.startsWith('turn:') && missed.repos.includes(repo) && this.journals.config(f.id).deliver
    for (const repo of f.writeRepos) {
      const u = { ws: f.ws, task: f.task, repo }
      const carry = this.isTurnSource(t) && carries(repo)
      // §4.1: the tree when the turn settles — read now, not behind the unit's queue (a step's git or network
      // work), where another writer's later edits would land in this source.
      const read = this.isTurnSource(t) ? this.readTurn(u, f, t, carry) : undefined
      read?.catch(() => undefined) // awaited (and its failure logged) inside the queue
      void this.guarded(u, 'turn', async () => {
        // §5.4: the fix's turn settled — the answer first, then its source (if it is one).
        await this.answer(u, t)
        const r = await read
        if (r) await this.addSource(u, f.id, r)
        if (carry && missed) await this.takeMissed(f.id, missed.id, repo)
        await this.decide(u)
      })
    }
    // Not taken because nothing delivers it: remembered for Run (catch-up).
    if (this.isTurnSource(t)) this.missed(f, `turn:${t.turnId}`)
  }

  /** Any change of an executor's RPM journal: a mark is a source; `live` may have changed (quiet, §2). */
  private rpmChanged(executor: string, run: number): void {
    const f = this.executor(executor)
    if (!f) return
    const mark = this.ports.rpm.marks(executor).find((m) => m.run === run)
    // RPM writes often during a run; only a mark, or the run's end (quiet, §2), is news for DPM.
    if (!mark && this.ports.rpm.live(executor)) return
    for (const repo of f.writeRepos) {
      const u = { ws: f.ws, task: f.task, repo }
      void this.guarded(u, 'mark', async () => {
        if (mark) await this.markSource(u, f, mark)
        await this.decide(u)
      })
    }
    // A mark nothing delivers: remembered for Run (catch-up).
    if (mark) this.missed(f, `mark:${mark.executor}:${mark.run}`)
  }

  private async deleted(id: string): Promise<void> {
    // §3: the config outlives its session while an open delivery has a source from it.
    await this.journals
      .serial(configKey(id), () => this.journals.dropConfigIfUnused(id))
      .catch((e: unknown) => this.warn(`dpm: drop config ${id}: ${errText(e)}`))
    // A writer less: quiet and the chain's sessions may have changed.
    const home = this.scopes.get(id) ?? this.journals.configHome(id)
    if (!home) return
    const units = new Map<string, UnitKey>()
    for (const rec of this.journals.units(home.ws, home.task)) if (this.journals.open(rec)) units.set(unitKey(rec), rec)
    // A delivery waiting to open (for quiet, or a retry) is one of the scope's units too.
    for (const w of this.opening.values()) if (w.u.ws === home.ws && w.u.task === home.task) units.set(unitKey(w.u), w.u)
    for (const u of units.values()) await this.boundary(u)
  }

  /** §3: Duplicate, Recreate and a fix draft copy the config. */
  private async copied(from: string, to: string): Promise<void> {
    const c = this.journals.stored(from)
    if (!c) return
    await this.journals
      .serial(configKey(to), () => this.journals.writeConfig(to, fullConfig(c)))
      .catch((e: unknown) => this.warn(`dpm: copy config ${from} → ${to}: ${errText(e)}`))
  }

  // --- sources (§4.1, §4.3; inside serial) ----------------------------------------------------------

  /** A turn source from the clone as it is now, or undefined when the turn is none (§4.1). Runs outside the queue.
   *  `whole`: a catch-up source, from the first change of the session not delivered (`turnBase`). */
  private async readTurn(u: UnitKey, f: SessionFacts, t: SettledTurn, whole = false): Promise<Source | undefined> {
    const id = `turn:${t.turnId}`
    if (!this.mayRecord(u, f.id) || this.recorded(u, id)) return undefined
    const own = this.ports.sessions.checkpointBefore(f.id, t.turnId)?.find((c) => c.repo === u.repo)?.commit
    const first = this.ports.sessions.firstCheckpointAfter?.(f.id, this.lastTurnSource(u, f.id))?.find((c) => c.repo === u.repo)?.commit
    if (!own && !(whole && first)) {
      this.warn(`dpm: ${name(u)}: turn ${t.turnId} has no checkpoint of ${u.repo}: not a source`)
      return undefined
    }
    // The tree when the turn settles: read before any other git read (§4.1). It also writes the tree's objects
    // into the clone (T5).
    const reading = this.readClone(u)
    reading.catch(() => undefined) // awaited below
    // A failed read of the reach-back leaves the turn's own checkpoint, as before §17.
    const base = own ? await this.turnBase(u, f.id, own, first, whole).catch(() => own) : (first as string)
    const now = await reading
    let from = { commit: base, tree: await this.ports.git.treeOf(u.ws, u.task, u.repo, base) }
    // §5.4: the turn that answers a conflict fix, having merged `onto` (its HEAD descends from it), starts at
    // `onto` — as RPM's base override makes its mark (§4.2: the chain ends with a merge commit, §5.1).
    const onto = this.conflictOntoOfTurn(u, t)
    if (onto && now.head && (await this.ports.git.mergeBase(u.ws, u.task, u.repo, onto.commit, now.head)) === onto.commit) {
      from = { ...onto }
    }
    if (from.tree === now.tree) return undefined // the turn left this repo as it was
    return {
      id,
      session: f.id,
      kind: 'turn',
      base: from.commit,
      baseTree: from.tree,
      head: now.head,
      tree: now.tree,
      ...this.texts(f.id, u.repo),
      at: new Date(this.clock.now()).toISOString()
    }
  }

  /**
   * The `onto` of the conflict fix turn `t` answers: from its `fix` entry, or — recovery replays settled turns before
   * the probes (T10 review F13) — from the running fix step whose message the turn took (a dpm turn carries the
   * step's key; a draft runs no turn before its `fix` entry, as only you start it, with the app running).
   */
  private conflictOntoOfTurn(u: UnitKey, t: SettledTurn): CommitTree | undefined {
    const fix = this.fixOfTurn(u, t)
    if (fix) return fix.why === 'conflict' ? fix.onto : undefined
    const live = this.journals.open(u)
    const step = live?.state.step
    if (!live || step?.what !== 'fix' || t.outcome === 'limited' || t.origin !== 'dpm' || t.key !== step.key) return undefined
    const e = live.rec.entries.find((x): x is EntryOf<'step'> => x.kind === 'step' && x.key === step.key)
    return e?.why === 'conflict' ? e.onto : undefined
  }

  /**
   * The fix turn `t` answers (§5.4), answered already or not: a restart between the `answer` and the turn's
   * `source` replays the turn after its answer (T10 review F6). A dpm turn is matched by its key; a draft's turn
   * only while its fix has no answer, or no source of the draft followed that fix yet (its first turn).
   */
  private fixOfTurn(u: UnitKey, t: SettledTurn): Fix | undefined {
    const live = this.journals.open(u)
    if (!live) return undefined
    return live.state.fixes.find((x) => {
      if (!answers(x, t)) return false
      if (!x.drafted || x.answer === undefined) return true
      const at = live.rec.entries.find((e) => e.kind === 'fix' && e.key === x.key)?.seq ?? 0
      return !live.rec.entries.some((e) => e.seq > at && e.kind === 'source' && e.source.session === t.sessionId)
    })
  }

  /** The `onto` of the conflict fix a mark of `session` answers: a conflict fix to that session not followed by a
   *  source of it yet, whose `onto` the mark's head descends from (the agent merged it). */
  private async ontoOfMark(u: UnitKey, session: string, head: string): Promise<CommitTree | undefined> {
    const live = this.journals.open(u)
    if (!live) return undefined
    const fix = [...live.state.fixes].reverse().find((x) => {
      if (x.why !== 'conflict' || !x.onto || x.to !== session) return false
      const at = live.rec.entries.find((e) => e.kind === 'fix' && e.key === x.key)?.seq ?? 0
      return !live.rec.entries.some((e) => e.seq > at && e.kind === 'source' && e.source.session === session)
    })
    if (!fix?.onto) return undefined
    return (await this.ports.git.mergeBase(u.ws, u.task, u.repo, fix.onto.commit, head)) === fix.onto.commit ? { ...fix.onto } : undefined
  }

  // --- catch-up (Run after turning Deliver on) --------------------------------------------------

  /** The source this session's last change would have given, had Deliver been on then: the last mark with RPM on,
   *  else the last turn with changes — turns without changes after it (a question) do not hide it. */
  private catchUpSource(session: string): { f: SessionFacts; id: string; mark?: ReviewMark; turn?: SettledTurn } | undefined {
    const f = this.executor(session)
    if (!f || f.state !== 'started' || !f.writeRepos.length || !this.journals.config(session).deliver) return undefined
    if (this.ports.rpm.enabled(session)) {
      if (this.ports.rpm.live(session)) return undefined
      const mark = this.ports.rpm.marks(session).at(-1)
      return mark && { f, id: `mark:${mark.executor}:${mark.run}`, mark }
    }
    const t = this.lastChange(session)
    return t && { f, id: `turn:${t.turnId}`, turn: t }
  }

  /**
   * Catch-up: Deliver is on now, and this session's last change came while it was off — remembered then
   * (`noteMissed`, durable) and still not taken in every repo it was missed in. Only such a change is offered:
   * recovery never takes it (§12 replays only what came while DPM was down), so nothing starts before Run.
   */
  catchUpPending(session: string): boolean {
    const c = this.catchUpSource(session)
    return !!c && this.outstanding(c.f, c.id).length > 0
  }

  /** The repos of the session's missed change `id` that have not taken it yet (recorded, or waiting to open). */
  private outstanding(f: SessionFacts, id: string): string[] {
    const m = this.journals.missed(f.id)
    if (m?.id !== id) return []
    return m.repos.filter((repo) => {
      if (!f.writeRepos.includes(repo)) return false
      const u = { ws: f.ws, task: f.task, repo }
      return !this.recorded(u, id) && !(this.opening.get(unitKey(u))?.sources ?? this.journals.waiting(u)).some((s) => s.id === id)
    })
  }

  /**
   * Run (catch-up): take that change as the source it would have been — a mark as `rpmChanged` takes it, a turn
   * as `settled` does — then decide as at any boundary. A turn source starts at the first turn after the session's
   * last turn source in the unit (or its first turn): every change of it not delivered, as a chain of turn sources
   * would have carried it. Each outstanding repo is tried on its own and leaves the missed record once it went
   * through (recorded, or nothing to record); one that failed stays, and Run is offered again for it. The first
   * failure is thrown after all were tried. Throws when there is nothing to catch up.
   */
  async catchUp(session: string): Promise<void> {
    const c = this.catchUpSource(session)
    const repos = c ? this.outstanding(c.f, c.id) : []
    if (!c || !repos.length) throw new Error('Nothing to deliver: no change of this session is waiting for a delivery.')
    const { f } = c
    let failed: unknown
    for (const repo of repos) {
      const u = { ws: f.ws, task: f.task, repo }
      try {
        await this.journals.serial(unitKey(u), async () => {
          if (c.mark) await this.markSource(u, f, c.mark)
          else if (c.turn) {
            const s = await this.readTurn(u, f, c.turn, true)
            if (s) await this.addSource(u, session, s)
          }
          await this.decide(u)
        })
        await this.takeMissed(session, c.id, repo)
      } catch (e) {
        this.warn(`dpm: catch-up ${name(u)}: ${errText(e)}`)
        failed ??= e
      }
    }
    if (failed !== undefined) throw failed instanceof Error ? failed : new Error(errText(failed))
  }

  /**
   * A change of a session the engine did not take because no delivery could record it (the session did not
   * deliver, and no other writer's delivery was open): remembered durably for Run, with the repos it was missed
   * in. A later missed turn replaces an earlier one (its source starts at the first undelivered turn anyway) and
   * keeps the earlier one's repos. Nothing is written when every repo took it live.
   */
  private async noteMissed(f: SessionFacts, id: string): Promise<void> {
    const repos = f.writeRepos.filter((repo) => {
      const u = { ws: f.ws, task: f.task, repo }
      return !this.mayRecord(u, f.id) && !this.recorded(u, id)
    })
    if (!repos.length) return
    await this.journals.serial(missedKey(f.id), async () => {
      const was = this.journals.missed(f.id)
      const sameKind = was && was.id !== id && was.id.split(':')[0] === id.split(':')[0]
      const all = [...new Set([...(sameKind ? was.repos : []), ...repos])].filter((r) => f.writeRepos.includes(r))
      await this.journals.setMissed(f.id, { id, repos: all })
    })
  }

  /** `noteMissed`, its failure logged (from an event handler). */
  private missed(f: SessionFacts, id: string): void {
    this.noteMissed(f, id).catch((err: unknown) => this.warn(`dpm: missed change ${f.id}: ${errText(err)}`))
  }

  /** One repo took the missed change `id` (Run, or a later live turn that carried it): it leaves the record. */
  private async takeMissed(session: string, id: string, repo: string): Promise<void> {
    await this.journals.serial(missedKey(session), async () => {
      const m = this.journals.missed(session)
      if (m?.id !== id || !m.repos.includes(repo)) return
      await this.journals.setMissed(session, { id, repos: m.repos.filter((r) => r !== repo) })
    })
  }

  /**
   * §4.1, §17: where a turn source of `session` starts in the unit. Its turn's checkpoint (`own`), unless the
   * session's turns since its last turn source in the unit changed the repo without becoming a source (they did not
   * report `changes`, or nothing delivered then): then the checkpoint before the first of them (`first`), so the
   * source carries every change of the session not delivered, as RPM's run does (`reviewFrom`). `first` only on
   * the same HEAD as `own` — not past a commit (a delivery, an adopted or hand commit, an update from the default
   * branch) — and, for a live turn, only when `own` does not already join a chain: its tree is where the delivery
   * stands or where a source not used yet ends (another writer's change came in between), or, with no delivery
   * open, HEAD's. Live, only while the session is the repo's one writer (`soleWriter`): with no delivery open
   * another writer's change is recorded nowhere, and `first` would carry it under this session's settings
   * (review F1). `whole` (catch-up): `first` whenever it is on the same HEAD.
   */
  private async turnBase(u: UnitKey, session: string, own: string, first: string | undefined, whole: boolean): Promise<string> {
    if (!first || first === own) return own
    if (!whole && !this.soleWriter(u, session)) return own
    const parent = async (c: string): Promise<string> => (await this.ports.git.firstParents(u.ws, u.task, u.repo, c, 1))[0]?.parents[0] ?? ''
    const [head, firstHead] = await Promise.all([parent(own), parent(first)])
    if (head !== firstHead) return own
    if (whole) return first
    const tree = await this.ports.git.treeOf(u.ws, u.task, u.repo, own)
    const live = this.journals.open(u)
    if (live) {
      const st = live.state
      const ends = [st.tip.tree, st.onto?.tree, st.carried?.tree, ...st.sources.filter((x) => !st.used.includes(x.id)).map((x) => x.tree)]
      return ends.includes(tree) ? own : first
    }
    const waiting = this.opening.get(unitKey(u))?.sources ?? this.journals.waiting(u)
    if (waiting.some((x) => x.tree === tree)) return own
    return head && tree === (await this.ports.git.treeOf(u.ws, u.task, u.repo, head)) ? own : first
  }

  /** No other executor of the scope that has run writes the repo (§17): its changes cannot be between two turns of `session`. */
  private soleWriter(u: UnitKey, session: string): boolean {
    return this.ports.sessions.writers(u.ws, u.task, u.repo).every((id) => id === session || this.ports.sessions.info(id)?.state === 'draft')
  }

  /** The session's last turn with changes not of RPM's: the port's record, else its last settled turn. */
  private lastChange(session: string): SettledTurn | undefined {
    const s = this.ports.sessions
    const t = s.lastChanged ? s.lastChanged(session) : s.lastSettled(session)
    return t && t.origin !== 'rpm' && t.outcome === 'changes' ? t : undefined
  }

  /** The turn of the session's last turn source in the unit, in any delivery; undefined when it has none. */
  private lastTurnSource(u: UnitKey, session: string): string | undefined {
    let last: string | undefined
    for (const d of this.journals.unit(u)?.deliveries ?? [])
      for (const e of d.entries) if (e.kind === 'source' && e.source.session === session && e.source.kind === 'turn') last = e.source.id.slice('turn:'.length)
    return last
  }

  /** Recovery: a turn that settled while DPM was down; its tree can only be read now. */
  private async turnSource(u: UnitKey, f: SessionFacts, t: SettledTurn): Promise<void> {
    const s = await this.readTurn(u, f, t)
    if (s) await this.addSource(u, f.id, s)
  }

  private async markSource(u: UnitKey, f: SessionFacts, mark: ReviewMark): Promise<void> {
    const id = `mark:${mark.executor}:${mark.run}`
    if (!this.mayRecord(u, f.id) || this.recorded(u, id)) return
    const r = mark.repos.find((x) => x.repo === u.repo)
    if (!r?.base || !r.tree) return
    let from = { commit: r.base, tree: await this.ports.git.treeOf(u.ws, u.task, u.repo, r.base) }
    // §5.4: a mark of the turn that answered a conflict fix by merging `onto` starts at `onto`, as the base override
    // makes it — also for a drafted fix, whose start turn no override matches (review F11). Its run reviewed
    // tip → tree, the merge commit's first-parent diff.
    const onto = r.head ? await this.ontoOfMark(u, f.id, r.head) : undefined
    if (onto) from = onto
    const baseTree = from.tree
    if (baseTree === r.tree) return // the run changed nothing in this repo
    // T5: a mark's tree is in the store only if something wrote it. Reading the clone writes the working tree's.
    const now = await this.readClone(u)
    if (now.tree !== r.tree) this.warn(`dpm: ${name(u)}: ${id} is recorded while the clone is at another tree: its tree may not be in the store`)
    await this.addSource(u, f.id, {
      id,
      session: f.id,
      kind: 'mark',
      base: from.commit,
      baseTree,
      head: r.head,
      tree: r.tree,
      ...this.texts(f.id, u.repo),
      review: { reviews: mark.reviews, closed: mark.findings.closed, rejected: mark.findings.rejected, deferred: mark.findings.deferred },
      at: mark.at
    })
  }

  /** The session's latest proposal for this repo (§4.1). */
  private texts(session: string, repo: string): Pick<Source, 'commit' | 'pr'> {
    const p = this.ports.sessions.proposal(session, repo)
    return {
      ...(p?.commit && { commit: { ...p.commit } }),
      ...(p?.pr && { pr: { ...p.pr } })
    }
  }

  /**
   * Whether a source of `session` is worth reading (checked before any git read, outside the queue): into an open
   * delivery, one waiting to open, or one a delivering writer may open — the session itself, or another writer
   * whose delivery may be opening in the queue right now (§4.3: once open, every writer's sources are recorded).
   * Whether it is recorded is decided in the queue (`addSource`).
   */
  private mayRecord(u: UnitKey, session: string): boolean {
    if (this.journals.open(u) !== undefined || this.opening.has(unitKey(u)) || this.journals.config(session).deliver) return true
    return this.ports.sessions.writers(u.ws, u.task, u.repo).some((w) => this.journals.config(w).deliver)
  }

  /** Each source is recorded once per unit, in any of its deliveries (recovery replays the last ones). */
  private recorded(u: UnitKey, id: string): boolean {
    return this.journals.unit(u)?.deliveries.some((d) => d.entries.some((e) => e.kind === 'source' && e.source.id === id)) === true
  }

  /**
   * §4.3: into the open delivery; with none, a source of a delivering session opens one. While a delivery waits
   * to open (the default branch could not be read), every source is kept for it, in order: the first one opened
   * it, the later ones may be the next links of its chain.
   */
  private async addSource(u: UnitKey, session: string, source: Source): Promise<void> {
    const key = unitKey(u)
    let live = this.journals.open(u)
    // A stop journaled and not carried out yet (a crash): that delivery is over before anything joins it.
    if (live && stopping(live.rec)) {
      await this.endStopped(u, live.rec)
      live = undefined
    }
    if (live) {
      if (!this.recorded(u, source.id)) await this.journals.append(u, live.rec, { by: 'dpm', kind: 'source', source })
      return
    }
    const waiting = this.opening.get(key)?.sources ?? []
    if (!waiting.length && !this.journals.config(session).deliver) return
    const sources = [...waiting.filter((s) => s.id !== source.id && !this.recorded(u, s.id)), ...(this.recorded(u, source.id) ? [] : [source])]
    if (!sources.length) return
    const rec = await this.open(u, sources)
    if (!rec) return
    for (const s of sources) await this.journals.append(u, rec, { by: 'dpm', kind: 'source', source: s })
    // Only now: a crash before this point finds them on disk still, and recover journals what is missing.
    await this.journals.setWaiting(u, [])
  }

  /** Delivery n+1's `start` (s₁ = `sources[0]`), or undefined when it cannot open now (blocked access; the default branch unreadable). */
  private async open(u: UnitKey, sources: Source[]): Promise<DeliveryRec | undefined> {
    const key = unitKey(u)
    const s1 = sources[0] as Source
    if (this.ending.has(scopeOf(u.ws, u.task))) return this.heldOpen(u, sources)
    const m = await this.ports.git.method(u.ws, u.repo)
    if ('blocked' in m) {
      // T2: no delivery opens; you are told once per reason, and the next source asks again.
      if (this.blocked.get(key) !== m.blocked) {
        this.blocked.set(key, m.blocked)
        this.warn(`dpm: ${name(u)}: no delivery opens: ${m.blocked}`)
        this.ports.notify.notify({ ws: u.ws, task: u.task, repo: u.repo, sessionId: s1.session, kind: 'called', text: `${u.repo} · delivery cannot start: ${m.blocked}` })
      }
      return undefined
    }
    this.blocked.delete(key)
    let delivered: CommitTree | 'not-quiet'
    try {
      delivered = await this.delivered(u, s1)
    } catch (e) {
      this.warn(`dpm: ${name(u)}: no delivery opens yet: ${errText(e)}`)
      if (this.ending.has(scopeOf(u.ws, u.task))) return this.heldOpen(u, sources)
      await this.retryOpen(u, sources)
      return undefined
    }
    if (this.ending.has(scopeOf(u.ws, u.task))) return this.heldOpen(u, sources)
    if (delivered === 'not-quiet') {
      // §9: the fetch writes into the clone, so it waits for the hold; the next boundary (onQuiet) opens it.
      const was = this.opening.get(key)
      was?.cancel()
      this.opening.set(key, { u: { ...u }, sources: [...sources], cancel: () => undefined, tries: was?.tries ?? 0, quiet: true })
      await this.journals.setWaiting(u, sources)
      return undefined
    }
    this.opening.get(key)?.cancel()
    this.opening.delete(key)
    return this.journals.startDelivery(u, { method: m.method, delivered })
  }

  /** A delivery that would open while its scope is held still (`quiesce`). Frozen: it waits with its sources (on disk
   *  too), as for quiet, so a rename's check finds it and the boundary after `thaw` opens it. Closing: dropped. */
  private async heldOpen(u: UnitKey, sources: Source[]): Promise<undefined> {
    if (this.ending.get(scopeOf(u.ws, u.task)) !== 'frozen') return undefined
    const key = unitKey(u)
    const was = this.opening.get(key)
    was?.cancel()
    this.opening.set(key, { u: { ...u }, sources: [...sources], cancel: () => undefined, tries: was?.tries ?? 0, quiet: true })
    await this.journals.setWaiting(u, sources)
    return undefined
  }

  /**
   * §4.3: after a merged delivery, the commit the clone was reset to (T11).
   * Otherwise the merge-base of the origin's default branch (fetched now) and
   * s₁.base; with no default branch on the origin (an empty remote), s₁.base.
   * The fetch publishes `refs/remotes/origin/<default>` into the clone, a host
   * write: it runs under the clone hold (§9), and `not-quiet` when there is none.
   */
  private async delivered(u: UnitKey, s1: Source): Promise<CommitTree | 'not-quiet'> {
    const last = this.journals.last(u)
    const prev = last ? fold(last.entries) : undefined
    const git = this.ports.git
    if (prev?.ended === 'merged' && prev.reset) return { commit: prev.reset, tree: await git.treeOf(u.ws, u.task, u.repo, prev.reset) }
    if (!quietOf(this.ports, u) || !this.ports.sessions.hold(u.ws, u.task, u.repo)) return 'not-quiet'
    let origin: CommitTree | undefined
    try {
      origin = await git.fetchDefault(u.ws, u.task, u.repo)
    } catch (e) {
      // An empty remote has no default branch (T5): "with no such ref, it is s₁.base". Anything else is retried:
      // s₁.base may be a commit of the agent's, which DPM never ships (§5.1).
      if (!/no HEAD symref|does not name a default branch/.test(errText(e))) throw e
    } finally {
      this.ports.sessions.release(u.ws, u.task, u.repo)
    }
    const base = origin ? await git.mergeBase(u.ws, u.task, u.repo, origin.commit, s1.base) : undefined
    if (origin && !base) this.warn(`dpm: ${name(u)}: ${s1.base} shares no history with the default branch: delivered from it`)
    const commit = base ?? s1.base
    return { commit, tree: commit === s1.base ? s1.baseTree : await git.treeOf(u.ws, u.task, u.repo, commit) }
  }

  /** The sources that could not open a delivery try again later, all of them; on disk too (`waiting.json`), for a restart. */
  private async retryOpen(u: UnitKey, sources: Source[]): Promise<void> {
    const key = unitKey(u)
    const was = this.opening.get(key)
    was?.cancel()
    const tries = (was?.tries ?? 0) + 1
    const cancel = this.clock.after(Math.min(OPEN_RETRY_MS * 2 ** (tries - 1), BACKOFF_MAX_MS), () => {
      void this.guarded(u, 'open', async () => {
        const last = this.opening.get(key)?.sources.at(-1)
        if (!last || this.journals.open(u)) return
        await this.addSource(u, last.session, last)
        await this.decide(u)
      })
    })
    this.opening.set(key, { u: { ...u }, sources: [...sources], cancel, tries })
    await this.journals.setWaiting(u, sources)
  }

  /**
   * Recover: the sources a delivery was waiting with when DPM went down. With the delivery open meanwhile (a crash
   * between its `start` and its sources), the missing ones are journaled; otherwise it waits again, and the next
   * boundary (the sweep's) tries to open it.
   */
  private async restoreWaiting(u: UnitKey): Promise<void> {
    const sources = this.journals.waiting(u)
    if (!sources.length) return
    const live = this.journals.open(u)
    if (live && !stopping(live.rec)) {
      for (const s of sources) if (!this.recorded(u, s.id)) await this.journals.append(u, live.rec, { by: 'dpm', kind: 'source', source: s })
      await this.journals.setWaiting(u, [])
      return
    }
    this.opening.get(unitKey(u))?.cancel()
    this.opening.set(unitKey(u), { u: { ...u }, sources, cancel: () => undefined, tries: 0, quiet: true })
  }

  // --- the boundary (inside serial) --------------------------------------------------------------------

  private async readClone(u: UnitKey): Promise<{ head: string; tree: string; branchRef: string | undefined }> {
    const now = await this.ports.git.tree(u.ws, u.task, u.repo)
    const local = this.journals.unit(u)?.seen?.local
    this.journals.see(u, { head: now.head, tree: now.tree, ...(local && { local }) })
    return now
  }

  /** A decision, then the poll timer for what it left (§5.3). */
  private async decide(u: UnitKey): Promise<void> {
    try {
      await this.decideNow(u)
    } finally {
      this.armPoll(u)
      this.wakeBlocked(u)
    }
  }

  /**
   * §16 R8: a new delivery takes what the previous one's merge left in the clone (its `reset` entry's `kept`) as a
   * `carry` entry, once, before anything of its own. A reset of 0.23.3 journaled no `kept`, only its comment: the
   * previous delivery's last mark stands for it (what the clone held was reviewed there).
   */
  private async carryIn(u: UnitKey, live: Live): Promise<Live> {
    const s = live.state
    if (s.n < 2 || s.commits.length || s.adopted || live.rec.entries.some((e) => e.kind === 'carry')) return live
    const prev = this.journals.delivery(u, s.n - 1)
    const reset = prev?.entries.filter((e): e is EntryOf<'reset'> => e.kind === 'reset').at(-1)
    let carry: { tree: string; covered: boolean } | undefined = reset?.kept
    if (!carry && prev && reset?.comment && /changes beyond the merge/.test(reset.comment)) {
      const mark = fold(prev.entries).sources.filter((x) => x.kind === 'mark').at(-1)
      if (mark) carry = { tree: mark.tree, covered: true }
    }
    if (!carry || carry.tree === s.tip.tree) return live
    await this.append(u, live, { by: 'dpm', kind: 'carry', tree: carry.tree, covered: carry.covered })
    return { rec: live.rec, state: fold(live.rec.entries) }
  }

  private async decideNow(u: UnitKey): Promise<void> {
    // The scope is held still (it is being archived, deleted or renamed): nothing starts.
    if (this.ending.has(scopeOf(u.ws, u.task))) return
    let live = this.journals.open(u)
    if (!live) {
      // A delivery waiting for the clone to be quiet (the fetch's hold) opens at a boundary.
      const waiting = this.opening.get(unitKey(u))
      const last = waiting?.quiet ? waiting.sources.at(-1) : undefined
      if (!last) return
      await this.addSource(u, last.session, last)
      live = this.journals.open(u)
      if (!live) return
    }
    // A stop journaled and not carried out (a crash between its entries): nothing more is done for it.
    if (stopping(live.rec)) return this.endStopped(u, live.rec)
    live = await this.carryIn(u, live)
    // Read even while paused, called or stepping: an approval must see every tree DPM can see.
    const clone = await this.readClone(u)
    // §4.1: an approval holds only while the working tree equals its tree, and never comes back (T3: journaled here).
    if (live.state.approval && live.state.approval.tree !== clone.tree) {
      await this.append(u, live, { by: 'dpm', kind: 'unapprove', comment: 'the working tree changed after the approval' })
      live = { rec: live.rec, state: fold(live.rec.entries) }
    }
    // §5.4: an open fix that no turn can answer any more is answered for it, so the delivery does not wait for
    // ever: `cancelled`, which calls you (fix-no-change).
    const open = live.state.step ? undefined : live.state.openFix
    const lost = open && this.fixLost(open)
    if (open && lost) {
      await this.append(u, live, { by: 'dpm', kind: 'answer', key: open.key, outcome: 'cancelled', comment: lost })
      live = { rec: live.rec, state: fold(live.rec.entries) }
    }
    const unit = this.journals.unit(u)
    if (!unit) return
    const s = live.state
    // §7: merged by you (Merge into main) — read only where `next` gets past rule 1.
    if (!s.step && !s.paused && !s.called) await this.readLocalMerged(u, s)
    let facts = factsOf(this.ports, this.journals, this.clock, unit, live.rec, s)
    // §6: in or out of the repo's queue, before rule 1 (paused or called leaves it); the head works.
    facts = { ...facts, queueHead: await this.keepQueue(u, live, facts) }
    // Rule 1 of `next`.
    if (s.step || s.paused || s.called) return
    if (this.backoff.has(unitKey(u))) return // a forge backoff: the timer decides
    const n = next(s, facts)
    switch (n.do) {
      case 'wait':
        if (n.why === 'needs-approval') this.askApproval(u, live, facts.tree)
        if (n.why === 'ready') this.notifyReady(u, live)
        return
      case 'commit': {
        // §5.1: DPM moves only `refs/heads/<branch>`, and only while HEAD is on it.
        if (clone.branchRef !== `refs/heads/${this.ports.git.branchFor(u.ws, u.task)}`) return this.call(u, live, 'wrong-branch', clone.branchRef ? `HEAD is on ${clone.branchRef}` : 'HEAD is detached')
        const e = await this.step(u, live, 'commit', { chain: n.chain, head: clone.head, config: n.config })
        this.effect(this.runCommit(u, live.rec, e, n.config, n.onto))
        return
      }
      case 'push': {
        const e = await this.step(u, live, 'push')
        this.effect(this.runPush(u, live.rec, e))
        return
      }
      case 'open-pr': {
        const e = await this.step(u, live, 'open-pr')
        this.effect(this.runOpenPr(u, live.rec, e))
        return
      }
      case 'rerun': {
        const e = await this.step(u, live, 'rerun')
        this.effect(this.runRerun(u, live.rec, e))
        return
      }
      case 'fix':
        return this.startFix(u, live, n.why)
      case 'update':
        return this.startUpdate(u, live, true)
      case 'merge':
        return this.startMerge(u, live)
      case 'reset':
        return this.startReset(u, live)
      case 'end':
        return this.end(u, live, n.why)
      case 'call':
        if (n.why === 'external') return this.external(u, live, clone)
        return this.call(u, live, n.why, this.callDetail(n.why, live.state, facts.now))
    }
  }

  /** A few words beside the reasons `next` calls for (the journal and the chat line show them). */
  private callDetail(why: CallReason, s: DeliveryState, now: number): string | undefined {
    switch (why) {
      case 'fix-limit':
        return `${s.attempts} fix${s.attempts === 1 ? '' : 'es'} sent in this delivery`
      case 'fix-no-change':
        return s.noChange?.answer ? `the fix's turn ended "${s.noChange.answer}"` : undefined
      case 'ci-timeout': {
        const from = s.pushed?.at ? Date.parse(s.pushed.at) : NaN
        return Number.isNaN(from) ? undefined : `checks pending for ${Math.round((now - from) / 60_000)} min`
      }
      case 'changes-requested':
        return s.pr ? `a review on PR #${s.pr.number} requests changes` : undefined
      default:
        return undefined
    }
  }

  /**
   * §5.3 head moved. It may be DPM's own forge update whose clone part did not finish (`halfUpdate`): while the
   * clone is still at tip, the update resumes (it checks that the new head is an update of the pushed sha).
   * Otherwise you are called, with the head DPM saw (a `retry` leases on it, §5.2).
   */
  private async external(u: UnitKey, live: Live, clone: { head: string; tree: string }): Promise<void> {
    const s = live.state
    const head = s.facts?.head
    // The clone still at tip, or already at the PR's head (the update brought in from inside the session).
    if (halfUpdate(live.rec) && (clone.tree === s.tip.tree || (head !== undefined && clone.head === head))) return this.startUpdate(u, live)
    return this.call(u, live, 'external', `the PR's head is ${head ?? 'unknown'}, not the pushed ${s.pushed?.sha ?? 'sha'}`, head)
  }

  /** §12: `needs-approval`, once per tree. */
  private askApproval(u: UnitKey, live: Live, tree: string): void {
    const key = `${unitKey(u)}#${live.rec.n}`
    const asked = this.askedApproval.get(key) ?? new Set<string>()
    if (asked.has(tree)) return
    asked.add(tree)
    this.askedApproval.set(key, asked)
    this.ports.notify.notify({
      ws: u.ws, task: u.task, repo: u.repo, kind: 'needs-approval',
      ...this.sessionOf(live.state),
      text: `${u.repo} · waiting for your approval of the undelivered diff`
    })
  }

  private async step(
    u: UnitKey,
    live: Live,
    what: StepWhat,
    extra: { chain?: string[]; head?: string; config?: DpmConfig; why?: FixWhy; onto?: CommitTree; branch?: string } = {}
  ): Promise<EntryOf<'step'>> {
    const step = live.state.lastStep + 1
    keyed(this.launched, live.rec).add(dpmStepKey(u.repo, live.rec.n, step))
    return (await this.append(u, live, {
      by: 'dpm', kind: 'step', step, what, key: dpmStepKey(u.repo, live.rec.n, step),
      ...(extra.chain && { chain: [...extra.chain] }),
      ...(extra.why && { why: extra.why }),
      ...(extra.head !== undefined && { head: extra.head }),
      ...(extra.config && { config: { ...extra.config, requires: { ...extra.config.requires } } }),
      ...(extra.onto && { onto: { commit: extra.onto.commit, tree: extra.onto.tree } }),
      ...(extra.branch !== undefined && { branch: extra.branch })
    })) as EntryOf<'step'>
  }

  /** You are called (§2): the entry, a chat line in the last source's session, the notification (`notifyTo`: the
   *  session it points at instead, e.g. a fix draft). */
  private async call(u: UnitKey, live: Live, why: CallReason, detail?: string, remote?: string, notifyTo?: string): Promise<void> {
    const e = (await this.append(u, live, { by: 'dpm', kind: 'call', why, ...(detail && { detail }), ...(remote && { remote }) })) as EntryOf<'call'>
    const state = fold(live.rec.entries)
    const line = dpmChatLines.called(state, e)
    const to = this.sessionOf(state)
    if (to.sessionId) this.ports.sessions.chatLine(to.sessionId, line)
    const at = notifyTo && this.ports.sessions.info(notifyTo) ? { sessionId: notifyTo } : to
    this.ports.notify.notify({ ws: u.ws, task: u.task, repo: u.repo, kind: 'called', ...at, text: dpmChatLineSummary(line) })
  }

  /** The session a delivery's notifications point at: the last source's, while it exists. */
  private sessionOf(state: DeliveryState): { sessionId?: string } {
    const id = state.sources.at(-1)?.session
    return id && this.ports.sessions.info(id) ? { sessionId: id } : {}
  }

  /** A chat line in each existing session of `sources` (§12: where a source came from). */
  private lineTo(sources: readonly Source[], line: DpmChatLine): void {
    for (const id of new Set(sources.map((s) => s.session))) if (this.ports.sessions.info(id)) this.ports.sessions.chatLine(id, line)
  }

  // --- effects (outside serial) ------------------------------------------------------------------------

  /** §5.1: commit-tree the chain on tip under a hold; the ref moves only while the working tree is sₖ.tree. */
  private async runCommit(u: UnitKey, rec: DeliveryRec, e: EntryOf<'step'>, config: DpmConfig, onto: CommitTree | undefined): Promise<void> {
    const state = fold(rec.entries)
    const chain = this.chainOf(state, e.chain ?? [])
    const last = chain.at(-1)
    if (!last) return this.fail(u, rec, e.key, 'git', 'the chain names sources the journal does not have')
    const messages = commitMessages(chain, onto !== undefined)
    const commits = onto
      ? [{ tree: last.tree, message: messages[0] ?? '', extraParent: onto.commit }]
      : chain.map((s, i) => ({ tree: s.tree, message: messages[i] ?? '' }))
    if (!this.ports.sessions.hold(u.ws, u.task, u.repo)) return this.fail(u, rec, e.key, 'not-quiet', 'a session started on the clone')
    let result: string[] | 'tree-moved'
    try {
      if (this.isCut(rec, e.key)) return
      result = await this.ports.git.commitTrees(u.ws, u.task, u.repo, { parent: state.tip.commit, commits, expectTree: last.tree })
    } catch (err) {
      return this.failCall(u, rec, e.key, 'git', errText(err), 'git-failed')
    } finally {
      this.ports.sessions.release(u.ws, u.task, u.repo)
    }
    if (result === 'tree-moved') return this.fail(u, rec, e.key, 'tree-moved', 'the working tree changed before the branch moved')
    const shas = result
    const made = onto
      ? [{ sha: shas[0] ?? '', tree: last.tree, source: last.id }]
      : chain.map((s, i) => ({ sha: shas[i] ?? '', tree: s.tree, source: s.id }))
    await this.record(u, rec, e.key, (live) => this.committed(u, live, e.step, made, config, chain))
  }

  /** §5.2: by sha, no force — except after adopt or retry on external, with a lease. */
  private async runPush(u: UnitKey, rec: DeliveryRec, e: EntryOf<'step'>): Promise<void> {
    const state = fold(rec.entries)
    const sha = state.tip.commit
    let r: 'ok' | 'rejected'
    try {
      const lease = state.force ? leaseOf(rec, state) : undefined
      if (this.isCut(rec, e.key)) return
      r = await this.ports.git.push(u.ws, u.task, u.repo, sha, lease)
    } catch (err) {
      return this.failCall(u, rec, e.key, 'git', errText(err), 'git-failed')
    }
    if (r === 'rejected') {
      // What the remote holds now is what you are shown: a `retry` leases on exactly that, nothing newer (§5.2).
      const remote = await this.ports.git.remoteHead(u.ws, u.task, u.repo).catch(() => undefined)
      const detail = `the push was rejected: the remote branch is ${remote ? `at ${remote}` : 'unreadable'}`
      return this.failCall(u, rec, e.key, 'git', detail, 'external', remote)
    }
    await this.record(u, rec, e.key, (live) => this.append(u, live, { by: 'dpm', kind: 'pushed', step: e.step, sha }))
  }

  /** §5.3: `gh pr create` with s₁'s texts; an open PR of this head is reused (the forge port's answer). */
  private async runOpenPr(u: UnitKey, rec: DeliveryRec, e: EntryOf<'step'>): Promise<void> {
    const state = fold(rec.entries)
    const forge = this.ports.forge
    let pr: { number: number; url: string }
    try {
      const base = await forge.defaultBranch(u.ws, u.repo)
      if (this.isCut(rec, e.key)) return
      pr = await forge.openPr(u.ws, u.repo, { head: this.ports.git.branchFor(u.ws, u.task), base, ...prTexts(state), draft: state.config?.draft ?? false })
    } catch (err) {
      return this.forgeFailed(u, rec, e.key, err)
    }
    await this.record(u, rec, e.key, async (live) => {
      this.backoffN.delete(unitKey(u))
      await this.prOpened(u, live, e.step, pr)
    })
  }

  /** §5.4 rerun: the failed runs of the red head, once (`gh run rerun <id> --failed`); the agent is not involved. */
  private async runRerun(u: UnitKey, rec: DeliveryRec, e: EntryOf<'step'>): Promise<void> {
    const state = fold(rec.entries)
    const head = state.facts?.head ?? state.pushed?.sha ?? state.tip.commit
    // Runs an earlier try of this head rerun before it failed (journaled in its `fail`) are not rerun again.
    const done = new Set<number>()
    for (const x of rec.entries) if (x.kind === 'fail' && x.rerun?.head === head) for (const r of x.rerun.runs) done.add(r)
    const runs = [...new Set([...done, ...failedRuns(state.facts)])]
    try {
      for (const run of runs) {
        if (done.has(run)) continue
        if (this.isCut(rec, e.key)) return
        await this.ports.forge.rerunFailed(u.ws, u.repo, run)
        done.add(run)
      }
    } catch (err) {
      return this.forgeFailed(u, rec, e.key, err, done.size ? { rerun: { head, runs: [...done] } } : {})
    }
    await this.record(u, rec, e.key, async (live) => {
      this.backoffN.delete(unitKey(u))
      // No run ids from the forge: nothing could be rerun, and this head counts as rerun (the next red is fix(ci)).
      await this.append(u, live, { by: 'dpm', kind: 'rerun', step: e.step, head, runs, ...(!runs.length && { comment: 'the forge named no run to rerun' }) })
    })
  }

  /**
   * §5.4 fix: who gets it, decided before the step — the last source's session, or a draft copied from another
   * writer; with neither, you are called (session-gone) and no step runs. A conflict fix first fetches the
   * default branch into the clone (a host write: under the hold, so only while quiet; otherwise the next quiet
   * boundary decides again) and journals it in the step (`onto`, `branch`): the message, the `fix` entry and
   * RPM's base override name that commit, after a restart too.
   */
  private async startFix(u: UnitKey, live: Live, why: FixWhy): Promise<void> {
    const r = this.recipient(live.state)
    if (!r) return this.call(u, live, 'session-gone', `no executor that writes ${u.repo} is left to take the fix`)
    if ('wait' in r) return // it is starting: its start settles into a quiet boundary, which decides again
    let onto: (CommitTree & { branch: string }) | undefined
    if (why === 'conflict') {
      if (!quietOf(this.ports, u) || !this.ports.sessions.hold(u.ws, u.task, u.repo)) return
      try {
        onto = await this.ports.git.fetchDefault(u.ws, u.task, u.repo)
      } catch (e) {
        this.ports.sessions.release(u.ws, u.task, u.repo)
        return this.call(u, live, 'git-failed', `fetching the default branch: ${errText(e)}`)
      }
      this.ports.sessions.release(u.ws, u.task, u.repo)
    }
    const e = await this.step(u, live, 'fix', { why, ...(onto && { onto, branch: onto.branch }) })
    this.effect(this.runFix(u, live.rec, e))
  }

  /**
   * §5.4 "Who gets it": the last source's session while it is an executor that writes the repo and can take a
   * message — `started` (the session manager refuses any other, review F9). While it is `queued` or `starting`,
   * the fix waits for it. Otherwise (gone, or back to `draft` after a failed start) a draft copied from another
   * such executor (a source's session first, then a started one).
   */
  private recipient(state: DeliveryState): { to: string } | { from: string } | { wait: string } | undefined {
    const writes = (id: string): boolean => {
      const f = this.ports.sessions.info(id)
      return f !== undefined && f.role === 'executor' && f.ws === state.ws && f.task === state.task && f.writeRepos.includes(state.repo)
    }
    const last = state.sources.at(-1)?.session
    const lastState = last ? this.ports.sessions.info(last)?.state : undefined
    if (last && writes(last) && lastState === 'started') return { to: last }
    if (last && writes(last) && (lastState === 'queued' || lastState === 'starting')) return { wait: last }
    const writers = this.ports.sessions.writers(state.ws, state.task, state.repo).filter(writes)
    const bySource = [...state.sources].reverse().map((s) => s.session).find((id) => writers.includes(id))
    const from = bySource ?? writers.find((id) => this.ports.sessions.info(id)?.state !== 'draft') ?? writers[0]
    return from ? { from } : undefined
  }

  /** The text of a fix step's message (§5.4, T4): fix(ci) with the failed jobs' log tail, or fix(conflict). */
  private async fixMessage(u: UnitKey, state: DeliveryState, e: EntryOf<'step'>): Promise<string> {
    if (e.why === 'conflict') {
      if (!e.onto) throw new Error('the conflict fix names no default-branch commit')
      return fixConflictMessage(state, e.onto, e.branch ?? 'the default branch', this.ports.git.branchFor(u.ws, u.task))
    }
    // ≤ 8 KB per run (the port), ≤ 24 KB in all; the session manager masks it on the way out (§11).
    const runs = failedRuns(state.facts)
    const log = runs.length ? await this.ports.forge.failedLogs(u.ws, u.repo, runs, CI_LOG_MAX_CHARS) : ''
    return fixCiMessage(state, log, this.ports.git.branchFor(u.ws, u.task))
  }

  /**
   * §5.4: the message to the session (RPM's base override first, for a conflict), or a draft and session-gone.
   * Both are idempotent by the step key, so the probe repeats this effect as it is. The `fix` entry follows the
   * send: a fix is open only once its message is queued.
   */
  private async runFix(u: UnitKey, rec: DeliveryRec, e: EntryOf<'step'>): Promise<void> {
    const state = fold(rec.entries)
    const why = e.why ?? 'ci'
    const r = this.recipient(state)
    if (!r) return this.fail(u, rec, e.key, 'interrupted', `no executor that writes ${u.repo} is left to take the fix`)
    if ('wait' in r) return this.fail(u, rec, e.key, 'interrupted', 'the session that takes the fix is starting')
    let message: string
    try {
      message = await this.fixMessage(u, state, e)
    } catch (err) {
      return this.forgeFailed(u, rec, e.key, err)
    }
    if (this.isCut(rec, e.key)) return
    const fix = { step: e.step, why, key: e.key, attempt: state.attempts + 1, ...(e.onto && { onto: { ...e.onto } }) }
    if ('to' in r) {
      const line = dpmChatLines.fixSent(state, { seq: e.seq, at: e.at, by: 'dpm', kind: 'fix', to: r.to, ...fix }, message)
      try {
        // RPM's run on the fix's turn reviews the full PR diff (onto → tree): durable before the message goes.
        if (e.onto) await this.ports.rpm.setBaseOverride(r.to, e.key, [{ repo: u.repo, commit: e.onto.commit }])
        if (this.isCut(rec, e.key)) return
        await this.ports.sessions.send(r.to, { key: e.key, text: message, line })
      } catch (err) {
        return this.sendFailed(u, rec, e.key, `the fix could not be sent: ${errText(err)}`)
      }
      return this.record(u, rec, e.key, (live) => this.fixed(u, live, { ...fix, to: r.to }))
    }
    // §5.4: a draft copied from another writer, with the brief; it never runs by itself, and you are called.
    const title = draftTitle(state, why)
    let id: string
    try {
      id = await this.ports.sessions.draftExecutor(r.from, { key: e.key, title, prompt: draftBrief(state, this.prompts(state, r.from), message, this.ports.git.branchFor(u.ws, u.task)) })
    } catch (err) {
      return this.sendFailed(u, rec, e.key, `the fix draft could not be made: ${errText(err)}`)
    }
    return this.record(u, rec, e.key, async (live) => {
      await this.fixed(u, live, { ...fix, to: id, drafted: true })
      const from = this.ports.sessions.info(r.from)?.title ?? r.from
      await this.call(u, { rec: live.rec, state: fold(live.rec.entries) }, 'session-gone', `drafted "${title}" from ${from}: start it to send the fix`, undefined, id)
    })
  }

  /** The task's prompts for a draft's brief: what was typed to the delivery's sessions and to the one copied. */
  private prompts(state: DeliveryState, from: string): string[] {
    const out: string[] = []
    for (const id of new Set([...state.sources.map((s) => s.session), from])) {
      for (const p of this.ports.sessions.userPrompts(id)) if (!out.includes(p)) out.push(p)
    }
    return out
  }

  /** §5.4 update: forge update-branch on the pushed sha, then the clone follows (`followForge`). */
  /** `queued`: the head's update (§6), the repo's queue work — reserved from here until its effect settles (review
   *  F1). A resumed half-done update (`external`) is not the queue's turn: it waits for no one, but holds the repo
   *  while its effect runs all the same. */
  private async startUpdate(u: UnitKey, live: Live, queued = false): Promise<void> {
    // §9: the clone follows under the hold — only while quiet; the quiet boundary decides again.
    if (!quietOf(this.ports, u)) return
    if (queued && !this.reserve(u, live)) return
    try {
      const e = await this.step(u, live, 'update')
      this.queueEffect(u, () => (live.state.method === 'pr' ? this.runForgeUpdate(u, live.rec, e) : this.runLocalUpdate(u, live.rec, e)))
    } finally {
      if (queued) this.release(u) // the effect holds its own claim
    }
  }

  private async runForgeUpdate(u: UnitKey, rec: DeliveryRec, e: EntryOf<'step'>): Promise<void> {
    const state = fold(rec.entries)
    const pushed = state.pushed?.sha
    const pr = state.pr
    if (!pushed || !pr) return this.fail(u, rec, e.key, 'interrupted', 'nothing is pushed into a PR to update')
    const forge = this.ports.forge
    try {
      // An earlier try may have updated the PR already (a restart, the clone not following): never update twice.
      // Only then is a head off the pushed sha taken for an update (it is checked below); otherwise it is a push
      // of someone else's.
      const view = await forge.view(u.ws, u.repo, pr.number)
      if (view.head !== pushed && !halfUpdate(rec, e.seq)) {
        return this.finishUpdate(u, rec, e, { call: 'external', detail: `the PR's head is ${view.head}, not the pushed ${pushed}`, remote: view.head })
      }
      if (view.head === pushed) {
        if (this.isCut(rec, e.key)) return
        if ((await forge.updateBranch(u.ws, u.repo, pr.number, pushed)) === 'conflict') {
          return this.finishUpdate(u, rec, e, { fail: 'conflict', detail: `the forge cannot merge the default branch into PR #${pr.number}` })
        }
      }
    } catch (err) {
      return this.forgeFailed(u, rec, e.key, err)
    }
    const git = this.ports.git
    if (!this.ports.sessions.hold(u.ws, u.task, u.repo)) return this.finishUpdate(u, rec, e, { fail: 'not-quiet', detail: 'a session started on the clone' })
    let r: Follow
    try {
      const got = await git.fetchBranch(u.ws, u.task, u.repo)
      if (!got) r = { call: 'external', detail: `the remote branch ${this.ports.git.branchFor(u.ws, u.task)} is gone` }
      else if (got.commit === pushed) r = { call: 'forge-failed', detail: `the forge did not move PR #${pr.number} off ${pushed}` }
      else {
        const foreign = await this.notAnUpdate(u, pushed, got)
        if (foreign) r = { call: 'external', detail: `the remote branch is at ${got.commit}, which is not an update of ${pushed}: ${foreign}`, remote: got.commit }
        else if (this.isCut(rec, e.key)) return
        else r = await this.follow(u, got)
      }
    } catch (err) {
      r = { call: 'git-failed', detail: errText(err) }
    } finally {
      this.ports.sessions.release(u.ws, u.task, u.repo)
    }
    return this.finishUpdate(u, rec, e, r)
  }

  /** §7 local update: merge-tree of tip and the local origin's default; clean → a merge commit `[tip, default]`
   *  the clone fast-forwards to (no marks: only default-branch content came in); a conflict, or a git older than
   *  2.38 → `fail conflict`, and `next` answers fix(conflict). */
  private async runLocalUpdate(u: UnitKey, rec: DeliveryRec, e: EntryOf<'step'>): Promise<void> {
    const state = fold(rec.entries)
    const git = this.ports.git
    if (!this.ports.sessions.hold(u.ws, u.task, u.repo)) return this.finishUpdate(u, rec, e, { fail: 'not-quiet', detail: 'a session started on the clone' })
    let r: Follow
    try {
      const onto = await git.fetchDefault(u.ws, u.task, u.repo)
      const m = await git.mergeTree(u.ws, u.task, u.repo, onto.commit)
      if (m === 'conflict') r = { fail: 'conflict', detail: `${onto.branch} conflicts with ${this.ports.git.branchFor(u.ws, u.task)}` }
      else if (m === 'unsupported') r = { fail: 'conflict', detail: `git is older than 2.38 (no merge-tree): ${onto.branch} comes in by a fix` }
      else {
        const sha = await git.commitTree(u.ws, u.task, u.repo, {
          tree: m.tree,
          parents: [state.tip.commit, onto.commit],
          message: `Merge branch '${onto.branch}' into ${this.ports.git.branchFor(u.ws, u.task)}\n`
        })
        if (this.isCut(rec, e.key)) return
        r = await this.follow(u, { commit: sha, tree: m.tree })
      }
    } catch (err) {
      r = { call: 'git-failed', detail: errText(err) }
    } finally {
      this.ports.sessions.release(u.ws, u.task, u.repo)
    }
    return this.finishUpdate(u, rec, e, r)
  }

  /**
   * Why `got` is not the forge's update of `pushed`, or undefined when it is (§5.4: "only default-branch content
   * came in", so no marks are needed). update-branch makes a merge commit `[pushed, <default commit>]` whose tree is
   * the merge of the two: two parents, the first the pushed sha, the second on the default branch (fetched now),
   * and the tree what merge-tree makes of them. Under the hold (the fetch writes into the clone).
   */
  private async notAnUpdate(u: UnitKey, pushed: string, got: CommitTree): Promise<string | undefined> {
    const git = this.ports.git
    const parents = (await git.firstParents(u.ws, u.task, u.repo, got.commit, 1))[0]?.parents ?? []
    const other = parents[1]
    if (parents.length !== 2 || parents[0] !== pushed || !other) return 'it is not a merge commit on the pushed sha'
    const def = await git.fetchDefault(u.ws, u.task, u.repo)
    if ((await git.mergeBase(u.ws, u.task, u.repo, other, def.commit)) !== other) return `its second parent ${other} is not on ${def.branch}`
    const m = await git.mergeTree(u.ws, u.task, u.repo, other, pushed)
    if (m === 'conflict') return `${pushed} and ${other} conflict, so the merge holds hand-made content`
    if (m === 'unsupported') {
      this.warn(`dpm: ${name(u)}: git is older than 2.38: the update's tree is not checked against the merge`)
      return undefined
    }
    return m.tree === got.tree ? undefined : `its tree is not the merge of ${pushed} and ${other}`
  }

  /** The clone follows an update (under the hold): ref, index and working tree to `to` (§8). */
  private async follow(u: UnitKey, to: CommitTree): Promise<Follow> {
    const r = await this.ports.git.fastForward(u.ws, u.task, u.repo, to.commit)
    return r === 'ok' ? { updated: to } : { fail: 'tree-moved', detail: 'the working tree changed before the clone could follow the update' }
  }

  private finishUpdate(u: UnitKey, rec: DeliveryRec, e: EntryOf<'step'>, r: Follow): Promise<void> {
    if ('updated' in r) return this.record(u, rec, e.key, (live) => this.updated(u, live, e.step, r.updated))
    if ('fail' in r) return this.fail(u, rec, e.key, r.fail, r.detail)
    return this.failCall(u, rec, e.key, r.call === 'forge-failed' ? 'forge' : 'git', r.detail, r.call, r.remote)
  }

  /** §6 reset (merged outside DPM, or by T11): fetch the default branch; the branch ref and index to the merge
   *  commit (`reset --soft`; the content does not change). Another tree calls you (external). */
  private async startReset(u: UnitKey, live: Live): Promise<void> {
    if (!quietOf(this.ports, u)) return
    const e = await this.step(u, live, 'reset')
    this.queueEffect(u, () => this.runReset(u, live.rec, e))
  }

  /** The commit a merged delivery merged as: DPM's merge, the forge's merge commit, or (local) tip itself. */
  private mergedAs(state: DeliveryState): string | undefined {
    return state.merged ?? (state.method === 'pr' ? state.facts?.mergeCommit : state.tip.commit)
  }

  private async runReset(u: UnitKey, rec: DeliveryRec, e: EntryOf<'step'>): Promise<void> {
    const state = fold(rec.entries)
    const commit = this.mergedAs(state)
    if (!commit) return this.failCall(u, rec, e.key, 'git', `the forge names no merge commit of PR #${state.pr?.number ?? '?'}`, 'git-failed')
    if (!this.ports.sessions.hold(u.ws, u.task, u.repo)) return this.fail(u, rec, e.key, 'not-quiet', 'a session started on the clone')
    let r: Awaited<ReturnType<DpmPorts['git']['resetSoft']>>
    try {
      await this.ports.git.fetchDefault(u.ws, u.task, u.repo)
      if (this.isCut(rec, e.key)) return
      // §7 local: the clone's HEAD already is the merged tip; only origin/<default> moves (the fetch).
      // §16 R8: the merged PR head is the base the clone's own changes are carried from.
      r = state.method === 'pr' ? await this.ports.git.resetSoft(u.ws, u.task, u.repo, commit, state.facts?.head ?? state.pushed?.sha) : 'ok'
    } catch (err) {
      return this.failCall(u, rec, e.key, 'git', errText(err), 'git-failed')
    } finally {
      this.ports.sessions.release(u.ws, u.task, u.repo)
    }
    // §16 R4: a merged PR ends the delivery whatever the trees. R8: what the clone has beyond the merge stays
    // undelivered, for the next delivery — covered when this delivery accepted a source of the clone's tree.
    if (r === 'ok') return this.record(u, rec, e.key, (live) => this.append(u, live, { by: 'dpm', kind: 'reset', step: e.step, commit }))
    const kept = r
    const covered = kept.from === state.tip.tree || state.sources.some((s) => s.tree === kept.from && (s.kind === 'mark' || state.used.includes(s.id)))
    const comment = kept.carried
      ? "the clone's own changes beyond the merged PR were carried onto the merge: they stay undelivered, for the next delivery"
      : 'the clone has changes beyond the merge that could not be carried onto it: they stay as they were, undelivered'
    await this.record(u, rec, e.key, (live) =>
      this.append(u, live, { by: 'dpm', kind: 'reset', step: e.step, commit, kept: { tree: kept.tree, covered }, comment })
    )
  }

  // --- the merge queue (§6, §7; T11) ---------------------------------------------------------------------------

  /**
   * Whether the delivery belongs in its repo's queue now (§6: "enters when it is ready, leaves when it no longer
   * is"). Ready for the queue: `next` would update or merge it as the head — no undelivered content, checks green,
   * mergeable clean or behind, effective autoMerge and a mark. Once in, it stays while its own step runs, and
   * while it waits for the checks or the forge's mergeability after its update (pending, unknown, not read yet)
   * or for its reset after the merge. Paused, called, a fix, red, a conflict, BLOCKED, changes requested, new
   * content: out (a BLOCKED head does not stall the queue). Ended: out.
   */
  private queueWants(live: Live, facts: Facts, queued: boolean): boolean {
    const s = live.state
    if (s.ended || stopping(live.rec) || s.paused || s.called) return false
    if (s.step) return queued
    const n = next(s, { ...facts, queueHead: true })
    if (n.do === 'merge' || n.do === 'update') return true
    return queued && ((n.do === 'wait' && n.why === 'checks') || n.do === 'reset')
  }

  /** In or out of the queue per `queueWants`; whether the delivery heads it and may work (the queue is not paused,
   *  and no other item's update, merge or reset is in flight — then it is remembered, and woken when that ends). */
  private async keepQueue(u: UnitKey, live: Live, facts: Facts): Promise<boolean> {
    const item = queueItem(u.task, live.rec.n)
    const queued = repoQueue(this.journals.queue(u.ws), u.repo)?.order.includes(item) === true
    // Not queued and not entering: nothing to read or write (no autoMerge, or not ready).
    if (!queued && !this.queueWants(live, facts, false)) return false
    const q = await this.editQueue(u.ws, u.repo, (order) => {
      const inQ = order.includes(item)
      const want = this.queueWants(live, facts, inQ)
      if (want === inQ) return order
      return want ? [...order, item] : order.filter((x) => x !== item)
    }, item)
    if (q.paused || q.order[0] !== item) return false
    return this.mayWork(u, live)
  }

  /**
   * The delivery heads its repo's queue and may work now (checked synchronously, so nothing can change between the
   * check and a reservation): no other unit does queue work in this process (`repoWork`: in or out of the queue,
   * paused or stopped), the queue is not paused, and no other item has queue work journaled (`headsQueue`). When
   * something else works, the delivery is remembered as a waiting head of it, and woken once that is done
   * (`wakeBlocked`).
   */
  private mayWork(u: UnitKey, live: Live): boolean {
    const item = queueItem(u.task, live.rec.n)
    const others = [...(this.repoWork.get(repoKey(u))?.keys() ?? [])].filter((k) => k !== unitKey(u))
    if (others.length) {
      for (const k of others) this.waitFor(k, u)
      return false
    }
    if (headsQueue(this.journals, u.ws, u.repo, item)) return true
    for (const other of repoQueue(this.journals.queue(u.ws), u.repo)?.order ?? []) {
      const p = other !== item && queueWorkOf(this.journals, u.ws, u.repo, other) ? parseQueueItem(other) : undefined
      if (p) this.waitFor(unitKey({ ws: u.ws, task: p.task, repo: u.repo }), u)
    }
    return false
  }

  private waitFor(busy: string, head: UnitKey): void {
    const waiting = this.blockedHeads.get(busy) ?? new Map<string, UnitKey>()
    waiting.set(unitKey(head), { ...head })
    this.blockedHeads.set(busy, waiting)
  }

  /** Reserve the repo's queue work for `u` (synchronously: no await between the check and the claim), when it may
   *  work (`mayWork`). Released (`release`) once the step's effect holds its own claim (`queueEffect`), or when it
   *  starts none. */
  private reserve(u: UnitKey, live: Live): boolean {
    if (!this.mayWork(u, live)) return false
    this.claim(u)
    return true
  }

  /** Counted: a merge's effect may record its result, and the reset it decides claim the repo, before it settles. */
  private claim(u: UnitKey): void {
    const units = this.repoWork.get(repoKey(u)) ?? new Map<string, number>()
    units.set(unitKey(u), (units.get(unitKey(u)) ?? 0) + 1)
    this.repoWork.set(repoKey(u), units)
  }

  private release(u: UnitKey): void {
    const units = this.repoWork.get(repoKey(u))
    const c = (units?.get(unitKey(u)) ?? 0) - 1
    if (c > 0) units?.set(unitKey(u), c)
    else units?.delete(unitKey(u))
    if (units?.size === 0) this.repoWork.delete(repoKey(u))
    this.wakeBlocked(u)
  }

  /**
   * A queue step's effect (update, merge, reset; review F1): the repo's queue work is the unit's until the effect
   * settles — not until its result is recorded. A Pause, a stop or a move meanwhile changes the journal and the
   * queue, not the request in flight, so no other head starts while it runs.
   */
  private queueEffect(u: UnitKey, run: () => Promise<void>): void {
    this.claim(u)
    this.effect(run().finally(() => this.release(u)))
  }

  /** The heads that waited for this unit's queue work get a boundary once it is done: no effect of it runs, and it
   *  has no queue work journaled as an item of its queue (ended, stopped, paused out of the queue, or the step
   *  finished without a merge). Not awaited: each runs in its own unit's queue, and decides again. */
  private wakeBlocked(u: UnitKey): void {
    const k = unitKey(u)
    const waiting = this.blockedHeads.get(k)
    if (!waiting) return
    if (this.repoWork.get(repoKey(u))?.has(k) === true) return // its update, merge or reset still runs
    const live = this.journals.open(u)
    const item = live && queueItem(u.task, live.rec.n)
    if (item && repoQueue(this.journals.queue(u.ws), u.repo)?.order.includes(item) === true && queueWorkOf(this.journals, u.ws, u.repo, item)) return
    this.blockedHeads.delete(k)
    for (const head of waiting.values()) void this.boundary(head)
  }

  /** A delivery that ended (merged, closed, stopped) leaves its queue; the next item heads it. */
  private async leaveQueue(u: UnitKey, n: number): Promise<void> {
    const item = queueItem(u.task, n)
    if (repoQueue(this.journals.queue(u.ws), u.repo)?.order.includes(item) !== true) return
    await this.editQueue(u.ws, u.repo, (order) => order.filter((x) => x !== item))
  }

  /** The item names an open delivery of the repo, not stopping: anything else is dropped from the queue (an end
   *  whose queue write a crash cut, a scope gone). */
  private queuedOpen(ws: string, repo: string, item: string): boolean {
    const p = parseQueueItem(item)
    if (!p) return false
    try {
      const live = this.journals.open({ ws, task: checkTask(p.task), repo })
      return live !== undefined && live.rec.n === p.n && !stopping(live.rec)
    } catch {
      return false
    }
  }

  /**
   * One edit of a repo's queue (inside `serial(queueKey(ws))`, which no holder of it waits on a unit inside):
   * stale items dropped, then `edit`; written only when it changed. A new head is a boundary for its unit (not
   * awaited: it runs in that unit's own queue), unless it is `self`, which is deciding now.
   */
  private async editQueue(ws: string, repo: string, edit: (order: string[]) => string[], self?: string): Promise<{ order: string[]; paused: boolean }> {
    let before: string[] = []
    let after: string[] = []
    let paused = false
    await this.journals.serial(queueKey(ws), async () => {
      const q = this.journals.queue(ws)
      const r = repoQueue(q, repo)
      before = [...(r?.order ?? [])]
      paused = r?.paused ?? false
      after = edit(before.filter((item) => this.queuedOpen(ws, repo, item)))
      if (sameList(before, after)) return
      await this.journals.writeQueue(ws, withRepoQueue(q, repo, { order: after, paused }))
    })
    if (sameList(before, after)) return { order: after, paused }
    // Every item's place (and so its status line) may have changed.
    for (const task of new Set([...before, ...after].map((x) => parseQueueItem(x)?.task).filter((t): t is string => t !== undefined))) {
      this.journals.emit({ ws, task, repo })
    }
    const head = after[0]
    if (!paused && head && head !== before[0] && head !== self) this.wakeItem(ws, repo, head)
    return { order: after, paused }
  }

  private wakeItem(ws: string, repo: string, item: string): void {
    const p = parseQueueItem(item)
    if (p) void this.boundary({ ws, task: p.task, repo })
  }

  /** Your change of a queue (move, pause, §12): a boundary for its head, which may start working now. */
  async queueChanged(ws: string, repo: string): Promise<void> {
    const q = repoQueue(this.journals.queue(ws), repo)
    const p = q && !q.paused && q.order[0] ? parseQueueItem(q.order[0]) : undefined
    if (p) await this.boundary({ ws, task: p.task, repo })
  }

  /** §6 without autoMerge: «PR #n ready», once per head (a new commit is something else to merge). */
  private notifyReady(u: UnitKey, live: Live): void {
    const key = `${unitKey(u)}#${live.rec.n}`
    const s = live.state
    if (this.readyFor.get(key) === s.tip.commit) return
    this.readyFor.set(key, s.tip.commit)
    const text = s.method === 'pr' ? `${u.repo} · PR #${s.pr?.number ?? '?'} ready` : `${u.repo} · ready: merge it with Merge into main`
    this.ports.notify.notify({ ws: u.ws, task: u.task, repo: u.repo, kind: 'ready', ...this.sessionOf(s), text })
  }

  /**
   * §7 local: the default branch of the local origin contains tip — merged by you (Merge into main), or by an
   * earlier merge of DPM's whose result a crash lost. Kept in `seen.local.merged` (`Facts.local`, T3: it counts only
   * with content). A failed read keeps what was seen before.
   */
  private async readLocalMerged(u: UnitKey, s: DeliveryState): Promise<void> {
    if (s.method !== 'local' || (!s.commits.length && !s.adopted)) return
    let merged: boolean
    try {
      merged = await this.ports.git.defaultContains(u.ws, u.task, u.repo, s.tip.commit)
    } catch (e) {
      this.warn(`dpm: ${name(u)}#${s.n}: cannot tell whether the default branch has ${s.tip.commit}: ${errText(e)}`)
      return
    }
    this.seeLocal(u, { merged })
  }

  /** `seen.local` of the unit, patched (in memory: what DPM last read of the local origin). */
  private seeLocal(u: UnitKey, patch: { behind?: boolean; merged?: boolean }): void {
    const seen = this.journals.unit(u)?.seen
    if (!seen) return
    this.journals.see(u, { ...seen, local: { behind: seen.local?.behind ?? false, merged: seen.local?.merged ?? false, ...patch } })
  }

  /**
   * §6 merge, the head only. pr: the forge's squash merge is taken only for a head that contains the default branch
   * (fetched now, under the hold, so only while quiet) — the reset after it must not change content, and a forge
   * that does not require up-to-date branches reports such a head `clean`, not `behind`. A head without it is
   * updated first. local: the merge itself finds out (`localMerge` answers `behind`).
   */
  private async startMerge(u: UnitKey, live: Live): Promise<void> {
    const s = live.state
    // The repo's queue work is this head's from now (review F1): no other head starts an update or a merge while
    // the preflight below runs, nor while the merge's effect runs — whatever becomes of this delivery meanwhile.
    if (!this.reserve(u, live)) return
    try {
      if (s.method === 'pr') {
        if (!quietOf(this.ports, u) || !this.ports.sessions.hold(u.ws, u.task, u.repo)) return // the quiet boundary decides again
        const head = s.pushed?.sha ?? s.tip.commit
        let behind: string | undefined
        try {
          const def = await this.ports.git.fetchDefault(u.ws, u.task, u.repo)
          if ((await this.ports.git.mergeBase(u.ws, u.task, u.repo, def.commit, head)) !== def.commit) behind = `${def.branch} (${def.commit})`
        } catch (e) {
          this.ports.sessions.release(u.ws, u.task, u.repo)
          return await this.call(u, live, 'git-failed', `fetching the default branch before the merge: ${errText(e)}`)
        }
        this.ports.sessions.release(u.ws, u.task, u.repo)
        // Still the head? A move or a pause during the preflight hands the turn on: nothing starts.
        if (!this.mayWork(u, live)) return
        if (behind) {
          this.warn(`dpm: ${name(u)}#${live.rec.n}: ${head} does not contain ${behind}: updated before the merge`)
          return await this.startUpdate(u, live, true)
        }
      }
      const e = await this.step(u, live, 'merge')
      this.queueEffect(u, () => (s.method === 'pr' ? this.runForgeMerge(u, live.rec, e) : this.runLocalMerge(u, live.rec, e)))
    } finally {
      this.release(u) // the effect holds its own claim
    }
  }

  /** §6: `merge` on the pushed sha (squash, `--match-head-commit`, `--delete-branch`: the forge port, T6). */
  private async runForgeMerge(u: UnitKey, rec: DeliveryRec, e: EntryOf<'step'>): Promise<void> {
    const state = fold(rec.entries)
    const sha = state.pushed?.sha
    const pr = state.pr
    if (!sha || !pr) return this.fail(u, rec, e.key, 'interrupted', 'nothing is pushed into a PR to merge')
    let r: { sha: string } | 'no-rights' | 'refused'
    try {
      if (this.isCut(rec, e.key)) return
      r = await this.ports.forge.merge(u.ws, u.repo, pr.number, sha)
    } catch (err) {
      return this.forgeFailed(u, rec, e.key, err)
    }
    if (r === 'no-rights') return this.failCall(u, rec, e.key, 'forge', `the forge refused to merge PR #${pr.number}: no rights to merge`, 'no-merge-rights')
    if (r === 'refused') {
      // §6: any other refusal (head moved, not mergeable) — a new poll and a new decision. Refusals in a row (a forge
      // that keeps refusing what its facts call mergeable) back off like forge failures; a merge that works resets it.
      await this.record(u, rec, e.key, async (live) => {
        const k = unitKey(u)
        const again = (this.backoffN.get(k) ?? 0) > 0
        const wait = again ? ` in ${Math.round(this.backOff(u) / 1000)} s` : ''
        if (!again) this.backoffN.set(k, 1)
        await this.append(u, live, { by: 'dpm', kind: 'fail', step: e.step, reason: 'refused', detail: `the forge refused to merge PR #${pr.number} at ${sha}: read again${wait}` })
      })
      return this.poll(u, rec.n)
    }
    const merged = r.sha
    await this.record(u, rec, e.key, (live) => this.mergedEntry(u, live, e.step, merged))
  }

  /** §7: fast-forward the local origin's default to tip; refused as behind → `fail refused`, then the update. */
  private async runLocalMerge(u: UnitKey, rec: DeliveryRec, e: EntryOf<'step'>): Promise<void> {
    const tip = fold(rec.entries).tip.commit
    let r: 'ok' | 'behind'
    try {
      if (this.isCut(rec, e.key)) return
      r = await this.ports.git.localMerge(u.ws, u.task, u.repo, tip)
    } catch (err) {
      return this.failCall(u, rec, e.key, 'git', errText(err), 'git-failed')
    }
    if (r === 'behind') {
      return this.record(u, rec, e.key, async (live) => {
        // T10: `behind` is T11's to fill — the next decision updates (merge-tree, a merge commit), then merges.
        this.seeLocal(u, { behind: true })
        await this.append(u, live, { by: 'dpm', kind: 'fail', step: e.step, reason: 'refused', detail: `the default branch has commits ${tip} lacks: updated first` })
      })
    }
    await this.record(u, rec, e.key, (live) => this.mergedEntry(u, live, e.step, tip))
  }

  // --- the watch (§5.3) ------------------------------------------------------------------------------------------

  /**
   * The unit's poll timer, for what its delivery is now: only while the app runs (`start`), for an open `pr`
   * delivery with a PR that is not paused. A timer due sooner than the cadence wants is kept; a later one is
   * replaced. Failures in a row stretch it (60 s doubled, capped at 30 min).
   *
   * A `local` delivery with content (T11, §7) has no forge to read: its timer is a boundary every 60 s, which reads
   * the local origin (merged by you with Merge into main; the queue). Not while it is called: that decision waits
   * for you.
   */
  private armPoll(u: UnitKey): void {
    const key = unitKey(u)
    const live = this.journals.open(u)
    const s = live?.state
    const cur = this.polls.get(key)
    const watched = s?.method === 'pr' ? s.pr !== undefined : s !== undefined && (s.commits.length > 0 || s.adopted) && !s.called
    if (!live || !s || !this.subs.length || s.ended || s.paused || !watched || stopping(live.rec)) {
      cur?.cancel()
      this.polls.delete(key)
      return
    }
    if (this.inflight.has(key)) return // the poll in flight arms the next one when it is back
    const queued = repoQueue(this.journals.queue(u.ws), u.repo)?.order.includes(queueItem(u.task, live.rec.n)) === true
    const f = s.facts
    let ms = s.method === 'local' || !f || f.checks === 'pending' || f.mergeable === 'unknown' || queued || s.step ? POLL_FAST_MS : POLL_SLOW_MS
    const fails = this.pollFails.get(key) ?? 0
    if (fails) ms = Math.max(ms, Math.min(BACKOFF_MS * 2 ** (fails - 1), BACKOFF_MAX_MS))
    const due = this.clock.now() + ms
    if (cur && cur.n === live.rec.n && cur.due <= due) return
    cur?.cancel()
    const n = live.rec.n
    const timer = {
      n,
      due,
      cancel: this.clock.after(ms, () => {
        if (this.polls.get(key) !== timer) return
        this.polls.delete(key)
        void (s.method === 'pr' ? this.poll(u, n) : this.boundary(u))
      })
    }
    this.polls.set(key, timer)
  }

  /**
   * One poll (§5.3): `view` outside the unit's queue, then inside it the `poll` entry when the facts changed —
   * unless a push, an update, a rerun or a step came in meanwhile (the view may be of the old head) — and a
   * decision, which also arms the next poll. A failure: auth or a rate limit backs off; any other calls you
   * (forge-failed) once, and the polls go on, stretched.
   */
  private async poll(u: UnitKey, n: number): Promise<void> {
    const key = unitKey(u)
    const live = this.journals.open(u)
    if (this.inflight.has(key) || !live || live.rec.n !== n) return
    const rec = live.rec
    this.inflight.set(key, rec)
    try {
      await this.pollNow(u, rec)
    } finally {
      if (this.inflight.get(key) === rec) this.inflight.delete(key)
      this.armPoll(u)
    }
  }

  private async pollNow(u: UnitKey, rec: DeliveryRec): Promise<void> {
    const key = unitKey(u)
    const live = this.journals.open(u)
    if (!live || live.rec !== rec || !live.state.pr || !this.subs.length) return
    if (live.state.step) return this.armPoll(u) // its result decides, and polls again
    if (live.state.paused || live.state.ended) return this.armPoll(u)
    const since = live.rec.entries.at(-1)?.seq ?? 0
    const generation = this.generation
    /** The poll still counts: the engine was not stopped meanwhile, and its delivery — the same record, not only the
     *  same number: a scope deleted and made again starts at delivery 1 too (review F8) — is open and not paused. */
    const current = (l: Live | undefined): l is Live =>
      this.generation === generation && this.subs.length > 0 && l !== undefined && l.rec === rec && !l.state.paused && !l.state.ended && !stopping(l.rec)
    /** Its delivery is still the unit's open one: only then do its failures count against the unit's polls. */
    const ours = (): boolean => this.generation === generation && this.journals.open(u)?.rec === rec
    let facts: PrFacts
    try {
      facts = await this.ports.forge.view(u.ws, u.repo, live.state.pr.number)
    } catch (e) {
      if (!ours()) return
      this.pollFails.set(key, (this.pollFails.get(key) ?? 0) + 1)
      const detail = isForgeError(e) && e.tail ? `${e.message} — ${e.tail}` : errText(e)
      if (isForgeError(e) && e.retry) {
        this.warn(`dpm: ${name(u)}#${rec.n}: poll: ${detail} (${e.retry}: backing off)`)
        return this.armPoll(u)
      }
      return this.guarded(u, 'poll', async () => {
        const l = this.journals.open(u)
        if (current(l) && !l.state.called) await this.call(u, l, 'forge-failed', `reading PR #${l.state.pr?.number ?? '?'}: ${detail}`)
        this.armPoll(u)
      })
    }
    if (!ours()) return
    this.pollFails.delete(key)
    await this.guarded(u, 'poll', async () => {
      const l = this.journals.open(u)
      if (!current(l)) return this.armPoll(u)
      // A newer poll counts too: an older answer never replaces newer facts.
      const stale = l.rec.entries.some((e) => e.seq > since && (e.kind === 'pushed' || e.kind === 'updated' || e.kind === 'rerun' || e.kind === 'step' || e.kind === 'poll'))
      if (!stale && pollChanged(l.state, facts)) await this.append(u, l, { by: 'forge', kind: 'poll', facts })
      await this.decide(u)
    })
  }

  // --- results (inside serial) ------------------------------------------------------------------------------

  private async committed(u: UnitKey, live: Live, step: number, commits: { sha: string; tree: string; source: string }[], config: DpmConfig, chain: Source[], comment?: string): Promise<void> {
    const e = (await this.append(u, live, { by: 'dpm', kind: 'committed', step, commits, config, ...(comment && { comment }) })) as EntryOf<'committed'>
    this.lineTo(chain, dpmChatLines.committed(fold(live.rec.entries), e))
  }

  private async prOpened(u: UnitKey, live: Live, step: number, pr: { number: number; url: string }, comment?: string): Promise<void> {
    const e = (await this.append(u, live, { by: 'dpm', kind: 'pr', step, number: pr.number, url: pr.url, ...(comment && { comment }) })) as EntryOf<'pr'>
    const state = fold(live.rec.entries)
    const line = dpmChatLines.prOpened(state, e)
    this.lineTo(firstChain(state), line)
    this.ports.notify.notify({ ws: u.ws, task: u.task, repo: u.repo, kind: 'pr-opened', ...this.sessionOf(state), text: `${u.repo} · ${line.label}` })
  }

  /** The `fix` entry; a turn that settled before it (a fast turn, a restart) answers it at once. */
  private async fixed(u: UnitKey, live: Live, f: { step: number; why: FixWhy; to: string; key: string; attempt: number; onto?: CommitTree; drafted?: true }, comment?: string): Promise<void> {
    await this.append(u, live, {
      by: 'dpm', kind: 'fix', step: f.step, why: f.why, to: f.to, key: f.key, attempt: f.attempt,
      ...(f.drafted && { drafted: true as const }),
      ...(f.onto && { onto: { ...f.onto } }),
      ...(comment && { comment })
    })
    this.backoffN.delete(unitKey(u))
    const t = this.ports.sessions.lastSettled(f.to)
    if (t) await this.answer(u, t)
  }

  /** §5.4 the answer: the open fix's turn settled (`answers`). */
  private async answer(u: UnitKey, t: SettledTurn, comment?: string): Promise<void> {
    const live = this.journals.open(u)
    const fix = live?.state.openFix
    if (!live || !fix || stopping(live.rec) || !answers(fix, t) || t.outcome === 'limited') return
    await this.append(u, live, { by: 'dpm', kind: 'answer', key: fix.key, outcome: t.outcome, ...(comment && { comment }) })
  }

  /** Why no turn can answer an open fix any more, or undefined while one still may. */
  private fixLost(fix: Fix): string | undefined {
    if (!this.ports.sessions.info(fix.to)) return fix.drafted ? 'the drafted session was deleted before it answered' : 'the session the fix went to is gone'
    // Esc/Stop drops a queued DPM message (T7): no turn will take it.
    if (!fix.drafted && this.ports.sessions.sent(fix.to, fix.key) === 'unknown') return 'the fix message was dropped before a turn took it'
    return undefined
  }

  /** An update's new tip (§5.4): `updated`; for the local method the default branch no longer counts as ahead. */
  private async updated(u: UnitKey, live: Live, step: number, to: CommitTree, comment?: string): Promise<void> {
    await this.append(u, live, { by: 'dpm', kind: 'updated', step, sha: to.commit, tree: to.tree, ...(comment && { comment }) })
    this.backoffN.delete(unitKey(u))
    const seen = this.journals.unit(u)?.seen
    if (seen?.local?.behind) this.journals.see(u, { ...seen, local: { ...seen.local, behind: false } })
  }

  /** §6 `merged`: the sha the delivery merged as (the forge's squash commit; local: tip). The reset follows. */
  private async mergedEntry(u: UnitKey, live: Live, step: number, sha: string, comment?: string): Promise<void> {
    await this.append(u, live, { by: 'dpm', kind: 'merged', step, sha, ...(comment && { comment }) })
    this.backoffN.delete(unitKey(u))
  }

  /** §4.3, §5.3: `end` merged or closed, with its chat line in the sessions of the sources and the notification;
   *  it leaves its repo's queue (§6), whose next item heads it. */
  private async end(u: UnitKey, live: Live, why: 'merged' | 'closed'): Promise<void> {
    const e = (await this.append(u, live, { by: 'dpm', kind: 'end', why })) as EntryOf<'end'>
    await this.leaveQueue(u, live.rec.n)
    const state = fold(live.rec.entries)
    const line = dpmChatLines.ended(state, e)
    if (line) {
      this.lineTo(state.sources, line)
      this.ports.notify.notify({ ws: u.ws, task: u.task, repo: u.repo, kind: why, ...this.sessionOf(state), text: dpmChatLineSummary(line) })
    }
    // With or without a session left: the merge happened (agent events §4).
    this.ports.notify.ended?.({ ws: u.ws, task: u.task, repo: u.repo, why, method: state.method, ...(state.pr ? { pr: state.pr } : {}) })
    await this.sweepConfigs(u.ws, u.task)
  }

  /** A step's sources, in chain order. */
  private chainOf(state: DeliveryState, ids: readonly string[]): Source[] {
    return ids.map((id) => state.sources.find((s) => s.id === id)).filter((s): s is Source => s !== undefined)
  }

  /** `fail`, then the next decision (tree-moved, not-quiet, interrupted, conflict, refused: `next` decides again). */
  private fail(u: UnitKey, rec: DeliveryRec, key: string, reason: FailReason, detail: string): Promise<void> {
    return this.record(u, rec, key, async (live) => {
      const step = live.state.step?.step ?? 0
      await this.append(u, live, { by: 'dpm', kind: 'fail', step, reason, detail })
    })
  }

  /** `fail`, then you are called. `more`: what the fail entry carries besides (a rerun's progress). */
  private failCall(u: UnitKey, rec: DeliveryRec, key: string, reason: 'git' | 'forge', detail: string, why: CallReason, remote?: string, more: FailMore = {}): Promise<void> {
    return this.record(u, rec, key, async (live) => {
      const step = live.state.step?.step ?? 0
      await this.append(u, live, { by: 'dpm', kind: 'fail', step, reason, detail, ...more })
      // §16 R7: the call carries the cause in one line, so the status and the chat line say what failed.
      await this.call(u, { rec: live.rec, state: fold(live.rec.entries) }, why, briefCause(detail), remote)
    })
  }

  /** §11: an auth or rate-limit failure is retried with backoff and calls nobody; any other calls `forge-failed`. */
  private forgeFailed(u: UnitKey, rec: DeliveryRec, key: string, err: unknown, more: FailMore = {}): Promise<void> {
    const detail = isForgeError(err) && err.tail ? `${err.message} — ${err.tail}` : errText(err)
    if (!isForgeError(err) || !err.retry) return this.failCall(u, rec, key, 'forge', detail, 'forge-failed', undefined, more)
    const retry = err.retry
    // Only for the step that is still running: a stale result (a stopped delivery's) changes nothing of the unit.
    return this.record(u, rec, key, async (live) => {
      const ms = this.backOff(u)
      const step = live.state.step?.step ?? 0
      await this.append(u, live, { by: 'dpm', kind: 'fail', step, reason: 'forge', detail: `${detail} (${retry}: retried in ${Math.round(ms / 1000)} s)`, ...more })
    })
  }

  /** A fix that could not be handed over (masking not ready, the session going away): `fail interrupted`, and the
   *  decision waits for the backoff timer — it may then go to a draft. */
  private sendFailed(u: UnitKey, rec: DeliveryRec, key: string, detail: string): Promise<void> {
    return this.record(u, rec, key, async (live) => {
      const ms = this.backOff(u)
      await this.append(u, live, { by: 'dpm', kind: 'fail', step: live.state.step?.step ?? 0, reason: 'interrupted', detail: `${detail} (retried in ${Math.round(ms / 1000)} s)` })
    })
  }

  /** No decision for the unit until a timer fires: 60 s, doubled per failure in a row, capped. */
  private backOff(u: UnitKey): number {
    const k = unitKey(u)
    const tries = (this.backoffN.get(k) ?? 0) + 1
    this.backoffN.set(k, tries)
    const ms = Math.min(BACKOFF_MS * 2 ** (tries - 1), BACKOFF_MAX_MS)
    this.backoff.get(k)?.()
    this.backoff.set(k, this.clock.after(ms, () => {
      this.backoff.delete(k)
      void this.boundary(u)
    }))
    return ms
  }

  // --- recovery (inside serial) -------------------------------------------------------------------------------

  private async recoverUnit(u: UnitKey): Promise<void> {
    const live = this.journals.open(u)
    if (!live) return
    // A stop journaled but not carried out (a crash between the command and the end, wherever it fell).
    if (stopping(live.rec)) return this.endStopped(u, live.rec)
    const step = live.state.step
    // A step of this process (a live event got here first): its effect is running, there is nothing to probe.
    if (step && this.launched.get(live.rec)?.has(step.key) === true) return
    if (!step && live.state.openFix) await this.recoverFix(u, live.state.openFix)
    if (step) {
      try {
        switch (step.what) {
          case 'commit':
            await this.probeCommit(u, live, step)
            break
          case 'push':
            await this.probePush(u, live, step)
            break
          case 'open-pr':
            await this.probeOpenPr(u, live, step)
            break
          case 'rerun':
            // §12: no probe — a rerun is repeated.
            await this.interrupted(u, step, 'gurt restarted during the rerun: it is repeated')
            break
          case 'fix':
            if (await this.probeFix(u, live, step)) return // repeated under its key: the effect runs now
            break
          case 'update':
            await this.probeUpdate(u, live, step)
            break
          case 'merge':
            await this.probeMerge(u, live, step)
            break
          case 'reset':
            await this.probeReset(u, live, step)
            break
        }
      } catch (e) {
        // The probe could not tell: decide again. Each of these effects is safe to repeat (the push and the
        // PR are idempotent; a repeated commit leaves the first one orphaned, like an agent's).
        if (this.journals.open(u)?.state.step?.key === step.key) await this.interrupted(u, step, `the probe failed: ${errText(e)}`)
      }
    }
    await this.decide(u)
  }

  private interrupted(u: UnitKey, step: RunningStep, detail: string): Promise<Entry> {
    const live = this.journals.open(u)
    if (!live) throw new Error('dpm: no open delivery')
    return this.append(u, live, { by: 'dpm', kind: 'fail', step: step.step, reason: 'interrupted', detail })
  }

  /** §12 commit: the branch ref is a commit whose tree is the chain's last tree, and whose first parents reach tip. */
  private async probeCommit(u: UnitKey, live: Live, step: RunningStep): Promise<void> {
    const state = live.state
    const chain = this.chainOf(state, step.chain ?? [])
    const last = chain.at(-1)
    // A merge commit (§5.1) when the chain starts at a conflict fix's `onto`, as coverage decided it.
    const onto = state.onto && chain[0] && chain[0].baseTree !== state.tip.tree ? state.onto : undefined
    const want = onto ? (last ? [last] : []) : chain
    const messages = last ? commitMessages(chain, onto !== undefined) : []
    // HEAD when the step was journaled: a branch still there has not moved, whatever commit it names (an agent's
    // own commit of the same tree on tip is never taken for DPM's, §5.1).
    const entry = live.rec.entries.find((x): x is EntryOf<'step'> => x.kind === 'step' && x.key === step.key)
    const before = entry?.head
    const clone = await this.readClone(u)
    let found: { sha: string; tree: string; parents: string[]; message: string }[] = []
    if (last && clone.branchRef === `refs/heads/${this.ports.git.branchFor(u.ws, u.task)}` && clone.head && clone.head !== before) {
      found = (await this.ports.git.firstParents(u.ws, u.task, u.repo, clone.head, want.length)).reverse()
    }
    const there = last !== undefined && found.length === want.length &&
      found.every((c, i) => c.tree === want[i]?.tree && c.message.trimEnd() === (messages[i] ?? '').trimEnd()) &&
      (found[0]?.parents[0] ?? '') === state.tip.commit &&
      (!onto || found[0]?.parents[1] === onto.commit)
    if (!there) {
      await this.interrupted(u, step, 'gurt restarted during the commit; the branch does not have it')
      return
    }
    const made = found.map((c, i) => ({ sha: c.sha, tree: c.tree, source: (want[i] as Source).id }))
    // The config decided with the chain (journaled in the step), as the commit without a restart would carry it.
    await this.committed(u, live, step.step, made, entry?.config ?? this.chainConfigNow(chain), chain, 'found on the branch after a restart')
  }

  /** A journal without the step's config (none written by this version): the chain's config from the sessions now. */
  private chainConfigNow(chain: Source[]): DpmConfig {
    const ids = [...new Set(chain.map((s) => s.session))]
    return chainConfig(chain, Object.fromEntries(ids.map((id) => [id, { ...this.journals.config(id), exists: this.ports.sessions.info(id) !== undefined }])))
  }

  /** §12 push: the remote branch is tip. */
  private async probePush(u: UnitKey, live: Live, step: RunningStep): Promise<void> {
    const sha = live.state.tip.commit
    if ((await this.ports.git.remoteHead(u.ws, u.task, u.repo)) === sha) {
      await this.append(u, live, { by: 'dpm', kind: 'pushed', step: step.step, sha, comment: 'found on the remote after a restart' })
      return
    }
    await this.interrupted(u, step, 'gurt restarted during the push; the remote branch is not tip')
  }

  /** §12 open-pr: an open PR with this head is reused. */
  private async probeOpenPr(u: UnitKey, live: Live, step: RunningStep): Promise<void> {
    const pr = await this.ports.forge.findPr(u.ws, u.repo, this.ports.git.branchFor(u.ws, u.task))
    if (pr?.state === 'open') {
      await this.prOpened(u, live, step.step, pr, 'found on the forge after a restart')
      return
    }
    await this.interrupted(u, step, 'gurt restarted while opening the PR; the forge has no open PR of this branch')
  }

  /**
   * Recover an open fix (§5.4, T7): a turn that answered it while DPM was down is journaled; a message the
   * restart lost (the session manager forgets an undelivered one, so `sent` answers `unknown`) is sent again
   * under its key, with the same text.
   */
  private async recoverFix(u: UnitKey, fix: Fix): Promise<void> {
    const t = this.ports.sessions.lastSettled(fix.to)
    if (t && answers(fix, t)) return this.answer(u, t, 'settled while gurt was down')
    if (fix.drafted || !this.ports.sessions.info(fix.to) || this.ports.sessions.sent(fix.to, fix.key) !== 'unknown') return
    const live = this.journals.open(u)
    const step = live?.rec.entries.find((x): x is EntryOf<'step'> => x.kind === 'step' && x.key === fix.key)
    const entry = live?.rec.entries.find((x): x is EntryOf<'fix'> => x.kind === 'fix' && x.key === fix.key)
    if (!live || !step || !entry) return
    try {
      const message = await this.fixMessage(u, live.state, step)
      if (fix.onto) await this.ports.rpm.setBaseOverride(fix.to, fix.key, [{ repo: u.repo, commit: fix.onto.commit }])
      await this.ports.sessions.send(fix.to, { key: fix.key, text: message, line: dpmChatLines.fixSent(live.state, entry, message) })
      this.warn(`dpm: ${name(u)}#${live.rec.n}: the fix ${fix.key} was lost in a restart: sent again`)
    } catch (e) {
      this.warn(`dpm: ${name(u)}#${live.rec.n}: the fix ${fix.key} was lost in a restart and could not be sent again: ${errText(e)}`)
    }
  }

  /** §12 fix: `sent(key)` — the message is queued or taken; otherwise (or for a draft) the effect is repeated under
   *  the same key, which `send` and `draftExecutor` are idempotent by. True when it was repeated. */
  private async probeFix(u: UnitKey, live: Live, step: RunningStep): Promise<boolean> {
    const e = live.rec.entries.find((x): x is EntryOf<'step'> => x.kind === 'step' && x.key === step.key)
    if (!e) throw new Error(`no step entry ${step.key}`)
    const r = this.recipient(live.state)
    if (r && 'to' in r && this.ports.sessions.sent(r.to, step.key) !== 'unknown') {
      await this.fixed(u, live, { step: step.step, why: e.why ?? 'ci', to: r.to, key: step.key, attempt: live.state.attempts + 1, ...(e.onto && { onto: e.onto }) }, 'found queued after a restart')
      return false
    }
    keyed(this.launched, live.rec).add(step.key)
    this.effect(this.runFix(u, live.rec, e))
    return true
  }

  /**
   * §12 update: `view` head. Taken as done only when the clone followed and passes the same check as a live update
   * (`notAnUpdate`, review F10): the clone's HEAD left the base (pushed sha; local: tip), is the PR's head (pr),
   * has the clone's tree, and is a merge of the base with default-branch content. That check fetches the default
   * branch, a host write: only under the hold. Otherwise `fail interrupted`; the next try updates again, or — when
   * the forge did — only the clone follows (`halfUpdate`), with the check.
   */
  private async probeUpdate(u: UnitKey, live: Live, step: RunningStep): Promise<void> {
    const s = live.state
    const clone = await this.readClone(u)
    const base = s.method === 'pr' ? s.pushed?.sha : s.tip.commit
    const view = s.method === 'pr' && s.pr ? await this.ports.forge.view(u.ws, u.repo, s.pr.number) : undefined
    const moved = view !== undefined && view.head !== s.pushed?.sha
    const candidate = clone.branchRef === `refs/heads/${this.ports.git.branchFor(u.ws, u.task)}` && clone.head !== '' && base !== undefined && clone.head !== base &&
      (s.method === 'local' || (view !== undefined && clone.head === view.head))
    if (candidate && base && quietOf(this.ports, u) && this.ports.sessions.hold(u.ws, u.task, u.repo)) {
      let foreign: string | undefined = 'its tree is not the clone\'s'
      try {
        const tree = await this.ports.git.treeOf(u.ws, u.task, u.repo, clone.head)
        if (tree === clone.tree) foreign = await this.notAnUpdate(u, base, { commit: clone.head, tree })
      } finally {
        this.ports.sessions.release(u.ws, u.task, u.repo)
      }
      if (!foreign) {
        const comment = s.method === 'pr' ? 'found on the PR and the clone after a restart' : 'found on the branch after a restart'
        return this.updated(u, live, step.step, { commit: clone.head, tree: clone.tree }, comment)
      }
      this.warn(`dpm: ${name(u)}#${live.rec.n}: the clone is at ${clone.head} after a restart, not taken for the update: ${foreign}`)
    }
    if (s.method === 'pr') {
      await this.interrupted(u, step, moved ? 'gurt restarted during the update: the PR has a new head, checked when the clone follows' : 'gurt restarted during the update: the PR was not updated')
      return
    }
    await this.interrupted(u, step, 'gurt restarted during the update; the branch does not have it')
    // The update was decided on "behind", which lives in memory only: it still holds, so the next decision repeats
    // the update (T10 review F7) instead of a merge.
    const seen = this.journals.unit(u)?.seen
    if (seen) this.journals.see(u, { ...seen, local: { behind: true, merged: seen.local?.merged ?? false } })
  }

  /** §12 merge: pr — `view` says merged (its merge commit is the one DPM's merge made); local — the default branch
   *  contains tip. Otherwise `fail interrupted`, and the next decision merges again (on the pushed sha only). */
  private async probeMerge(u: UnitKey, live: Live, step: RunningStep): Promise<void> {
    const s = live.state
    if (s.method === 'pr') {
      const f = s.pr ? await this.ports.forge.view(u.ws, u.repo, s.pr.number) : undefined
      if (f?.state === 'merged' && f.mergeCommit) return this.mergedEntry(u, live, step.step, f.mergeCommit, 'found merged on the forge after a restart')
      await this.interrupted(u, step, 'gurt restarted during the merge; the PR is not merged')
      return
    }
    if (await this.ports.git.defaultContains(u.ws, u.task, u.repo, s.tip.commit)) {
      return this.mergedEntry(u, live, step.step, s.tip.commit, 'found on the default branch after a restart')
    }
    await this.interrupted(u, step, 'gurt restarted during the merge; the default branch does not have tip')
  }

  /** §12 reset: the clone's HEAD is the merge commit. */
  private async probeReset(u: UnitKey, live: Live, step: RunningStep): Promise<void> {
    const commit = this.mergedAs(live.state)
    const clone = await this.readClone(u)
    if (commit && clone.head === commit) {
      await this.append(u, live, { by: 'dpm', kind: 'reset', step: step.step, commit, comment: 'found on the branch after a restart' })
      return
    }
    await this.interrupted(u, step, 'gurt restarted during the reset; the branch is not at the merge commit')
  }

  // --- helpers ------------------------------------------------------------------------------------------------------

  /** Record a step's result if that step is still the running one of delivery `n`, then decide. */
  private record(u: UnitKey, rec: DeliveryRec, key: string, write: (live: Live) => Promise<unknown>): Promise<void> {
    return this.guarded(u, 'record', async () => {
      const live = this.journals.open(u)
      // The same record, not only the same number: a scope deleted and made again starts at delivery 1 too.
      if (!live || live.rec !== rec || live.state.step?.key !== key || this.isCut(rec, key)) return
      await write(live)
      await this.decide(u)
    })
  }

  private append(u: UnitKey, live: Live, e: NewEntry): Promise<Entry> {
    return this.journals.append(u, live.rec, e)
  }

  /** `serial` that logs instead of throwing: an engine failure must not break the caller (an event, your entry). */
  private guarded(u: UnitKey, what: string, fn: () => Promise<void>): Promise<void> {
    return this.journals.serial(unitKey(u), fn).catch((err: unknown) => this.warn(`dpm: ${what} ${name(u)}: ${errText(err)}`))
  }

  /** An effect runs outside `serial`; its failure is logged. */
  private effect(p: Promise<void>): void {
    p.catch((err: unknown) => this.warn(`dpm: effect: ${errText(err)}`))
  }
}
