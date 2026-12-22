// The engine (t3v2 §6, §8.2, §10.2, §12): what moves a run by itself.
//
// - Subscriptions: an executor's settled turn starts a run (§6.1) or becomes a
//   `turn` entry; a reviewer's settled turn becomes `review` or `fail`.
// - At every boundary `next` decides; a step entry is written BEFORE its
//   effect starts (key `<executor>:<run>:<step>`), and the effect's result is
//   recorded only while that very step is still the running one.
// - Every journal write goes through `Journals.serial(executor, …)`. Effects
//   (check, the reviewer, the host message) run outside it and come back
//   through it, so a long check never blocks your entries.
// - `recover` (§8.2): replay the turn RPM did not get to record, interrupt a
//   check or a review that was cut by the restart, wait for an executor step.
// - The review entry (requirements-rpm-review-entry §6): an executor that
//   started without running its first message opens a run at once, on the
//   merge-base with the default branch (or the PR's base), with that message
//   (and the PR's title and description) as the goal. Before each review its
//   bases must still be in the branch's history (`base-moved`, §11); your
//   `rebase` recomputes them.
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import {
  checkEnded,
  checkFinished,
  checkMessage,
  chatLines,
  executorMessage,
  fold,
  heldText,
  IMPORT_MAX,
  importedFindings,
  next,
  ownerOf,
  prGoal,
  publishText,
  publishable,
  reviewerPrompt,
  tracked,
  type Brief,
  type CallReason,
  type CheckProgress,
  type CheckRun,
  type CheckWait,
  type Entry,
  type EntryOf,
  type ImportedFinding,
  type NewEntry,
  type PrRead,
  type PrRef,
  type RanOn,
  type RepoTree,
  type ReplyAct,
  type ReviewMark,
  type ReviewerInput,
  type RpmState,
  type RunState,
  type SettledTurn,
  type TreeId,
  stepKey
} from '../core'
import type { Clock } from './api'
import type { Journals, RunRec, StartFields } from './journals'
import type { CheckWatch, RpmPorts, SessionFacts } from './ports'
import { treeId } from './trees'

/** Per repo, how much of the diff the reviewer gets in its prompt. */
const DIFF_MAX = 60_000
/** The reviewer's plan-limit poll, and the "check command changed while you were called" poll. */
const POLL_MS = 15_000

interface Live { rec: RunRec; state: RunState }

/** The detail of a `fail check-error` whose container was not confirmed stopped: until it is, no step starts and the clones stay held. */
const UNCONFIRMED = 'the check was not confirmed stopped'
/** The detail of the `fail interrupted` your `skip-check` writes for a running (or waiting) check. */
const SKIPPED = 'you skipped the check'

/** seq of a `fail check-error` for an unconfirmed stop that no later check result superseded. */
function unconfirmedStop(entries: readonly Entry[]): number | undefined {
  let seq: number | undefined
  for (const e of entries) {
    if (e.kind === 'check' || (e.kind === 'step' && e.what === 'check')) seq = undefined
    else if (e.kind === 'fail' && e.reason === 'check-error' && e.detail.startsWith(UNCONFIRMED)) seq = e.seq
  }
  return seq
}

/** A check step as you follow it (docs/requirements-docker-resources.md): the Review tab's status and the
 *  check line in the executor's chat. Memory only — the journal has the result; after a restart the step is
 *  interrupted and its line says so. */
interface CheckLive {
  key: string
  run: number
  step: number
  /** The check line's entry in the executor's chat. */
  entryId?: number | undefined
  p: CheckProgress
  /** What the line last showed of a wait: patched again when it changes, not on every sample. */
  waitKey?: string | undefined
  /** The wait's figures (load, budget, need, holders' amounts) the line last showed, and when it was patched. */
  figures?: string | undefined
  patched: number
  /** When the state readers were last told (a wait's numbers change on every sample). */
  emitted: number
}

/** Lines of the live output the line and the status carry. */
const TAIL_SHOWN = 20
/** A waiting check tells the state readers at most this often when only its numbers change. */
const WAIT_EMIT_MS = 5_000
/** …and patches its chat line with new numbers at most this often: every patch is a record in the session log. */
const WAIT_PATCH_MS = 15_000

/** The figures of a wait, as shown: tenths of a core, tenths of a GiB. */
const r1 = (n: number): number => Math.round(n * 10) / 10
const figuresOf = (w: CheckWait): string =>
  JSON.stringify([w.used, w.budget ?? null, w.need, w.holders.map((h) => [h.cpu, h.mem])], (_k, v: unknown) =>
    typeof v === 'number' ? (v > 1e6 ? r1(v / 1024 ** 3) : r1(v)) : v
  )

const waitKey = (w: CheckWait): string => `${w.position}/${w.queued}/${w.short}/${w.holders.map((h) => h.label).join('|')}`

/** The turn that closed a run: its last turn, or its start's. A review entry's start has no turn: with no
 *  turn after it either, the run gives none, and the task is read from the start (its first message never
 *  became a user turn, requirements-rpm-review-entry §4.1). */
function runEnd(entries: readonly Entry[]): string | undefined {
  let id: string | undefined
  for (const e of entries) if ((e.kind === 'turn' || e.kind === 'start') && e.turnId !== undefined) id = e.turnId
  return id
}

export class Engine {
  /** The running check per executor: its step key and how to stop it. */
  private checks = new Map<string, { key: string; stop(): Promise<{ ok: boolean; detail?: string }> }>()
  /** The check step in progress per executor, as you follow it. */
  private progress = new Map<string, CheckLive>()
  /** Step keys that stop (or delete) cut: their effects start nothing more. */
  private cancelled = new Set<string>()
  /** `<executor>:<run>:<seq>` of unconfirmed stops confirmed since (memory only: after a restart they are confirmed once more). */
  private confirmed = new Set<string>()
  /** reviewer session id → its executor and step key (the session's facts are gone once it is deleted). */
  private reviewers = new Map<string, { executor: string; key: string }>()
  /** executor → the plan hold its running reviewer was last seen with (the poll emits a change). */
  private plans = new Map<string, string | undefined>()
  /** Copies whose RPM settings could not be written (`copied`), with why. Memory only: the session manager takes
   *  such a copy back at once (`copyProblem`), so none outlives the call that made it. */
  private copyFailures = new Map<string, string>()
  private subs: (() => void)[] = []

  constructor(
    private ports: RpmPorts,
    private journals: Journals,
    private clock: Clock,
    private warn: (msg: string) => void
  ) {}

  // --- lifecycle ----------------------------------------------------------------------

  start(): void {
    if (this.subs.length) return
    const s = this.ports.sessions
    this.subs.push(
      s.onSettled((t) => void this.settled(t)),
      s.onDeleted((id) => void this.deleted(id)),
      s.onCopied((from, to) => this.copied(from, to)),
      s.onEntry((id) => void this.guarded(id, 'entry', () => this.openReview(id))),
      this.clock.every(POLL_MS, () => this.poll())
    )
  }

  stop(): void {
    for (const off of this.subs.splice(0)) off()
  }

  /** `load` holds the clones of every live run (§8.2). */
  holdLive(): void {
    for (const e of this.journals.loaded()) if (this.journals.live(e.id)) this.ports.sessions.hold(e.id)
  }

  /** §8.2: replay, interrupt, decide. */
  async recover(): Promise<void> {
    // Listen before any effect starts: a resent message or a new reviewer may settle before recover returns.
    this.start()
    this.scanReviewers()
    for (const e of this.journals.loaded()) {
      const executor = e.id
      await this.guarded(executor, 'recover', async () => {
        // A publish cut by the restart (requirements-rpm-review-entry §10): never posted again on its own —
        // a review post is not idempotent. Its result is unknown, and the user is told to look first.
        const rec = this.journals.last(executor)
        for (const key of rec ? (fold(rec.entries).publishing ?? []) : []) {
          await this.journals.append(executor, rec!, {
            by: 'rpm',
            kind: 'published',
            key,
            inline: 0,
            inBody: 0,
            unknown: true,
            comment: 'gurt restarted while publishing — check the PR before publishing again'
          })
        }
        // A stop that was journaled but not carried out (a crash in between): carry it out now.
        const last = this.journals.live(executor)?.rec.entries.at(-1)
        if (last?.kind === 'command' && last.cmd === 'stop') return this.stopLocked(executor)
        // 0. A DPM fix that settled while RPM was down, or before its run's `start` was written
        //    (requirements-delivery.md §5.4): handled now, from its override if it has one.
        const settledLast = this.ports.sessions.lastSettled(executor)
        const f = this.ports.sessions.info(executor)
        if (
          settledLast?.origin === 'dpm' && settledLast.outcome !== 'limited' && f?.role === 'executor' &&
          this.journals.dpmSeen(executor) !== settledLast.turnId &&
          !this.journals.runs(executor).some((r) => r.entries[0]?.kind === 'start' && r.entries[0].turnId === settledLast.turnId)
        ) {
          // In a live run it is not journaled (recordTurn), so only a run's absence makes it open one.
          if (!this.journals.live(executor)) await this.executorTurn(executor, f, settledLast)
          else await this.journals.setDpmSeen(executor, settledLast.turnId)
        }
        let live = this.journals.live(executor)
        // A review entry with a PR whose `start` was written but not its `import` (§10, row 3): the comments
        // are not imported late — they would land after the first step was decided. Journaled, so said once.
        if (live?.state.manual && live.state.pr && !live.rec.entries.some((x) => x.kind === 'import' || x.kind === 'step')) {
          const why = 'PR comments were not imported: gurt restarted before they were.'
          const e = await this.append(executor, live, { by: 'rpm', kind: 'import', source: { pr: live.state.pr.url, fetchedAt: new Date(this.clock.now()).toISOString() }, findings: [], comment: why })
          this.ports.sessions.chatLine(executor, chatLines.imported(fold(live.rec.entries), e as EntryOf<'import'>))
          live = this.journals.live(executor)
        }
        const step = live?.state.step
        if (!live || !step) return this.decide(executor)

        // 1. A turn that settled but did not get into the journal.
        // TODO(rpm): a turn with changes that should have opened a run (crash before `start`) is not replayed.
        if (step.what === 'executor') {
          const t = this.ports.sessions.lastSettled(executor)
          if (t && t.key === step.key && t.outcome !== 'limited') await this.recordTurn(executor, live, t)
        } else if (step.what === 'review') {
          const rid = this.reviewerFor(step.key)
          const t = rid ? this.ports.sessions.lastSettled(rid) : undefined
          if (rid && t && t.key === step.key && t.outcome !== 'limited') await this.recordReview(executor, live, rid, t)
        }

        // 2. The step that is still without a result.
        live = this.journals.live(executor)
        const still = live?.state.step
        if (live && still?.key === step.key) {
          if (step.what === 'check') {
            // §8.2 / §12: without a confirmed stop the old check may still run — call you instead of checking again.
            const r = await this.confirmStop(executor)
            const e = await this.append(
              executor,
              live,
              r.ok
                ? { by: 'rpm', kind: 'fail', step: step.step, reason: 'interrupted', detail: 'gurt restarted during the check' }
                : { by: 'rpm', kind: 'fail', step: step.step, reason: 'check-error', detail: `${UNCONFIRMED} after a restart: ${r.detail ?? 'unknown'}` }
            )
            // Its chat line still says waiting or running: the last word is the restart's.
            this.restartedCheckLine(executor, live, step.key, e)
          } else if (step.what === 'review') {
            const rid = this.reviewerFor(step.key)
            if (rid) void this.ports.sessions.stopContainer(rid).catch((err: unknown) => this.warn(`rpm: recover: stop ${rid}: ${String(err)}`))
            await this.append(executor, live, { by: 'rpm', kind: 'fail', step: step.step, reason: 'interrupted', detail: 'gurt restarted during the review' })
          } else if (this.ports.sessions.sent(executor, step.key) === 'unknown') {
            // The message never got to the session (a crash between the step and `send`): send it again.
            const entry = live.rec.entries.find((x): x is EntryOf<'step'> => x.kind === 'step' && x.key === step.key)
            if (entry) this.effect(this.sendExecutor(executor, live.rec, entry))
          }
          // queued / taken: the session delivers it, the turn settles as usual.
        }
        // 3. The boundary.
        await this.decide(executor)
      })
    }
    // A review entry whose `session.rpmEntry` was not handled (a crash after the start), or whose run
    // opened without its entry marked consumed (requirements-rpm-review-entry §10, rows 1 and 2). After
    // the loop above: a run opened here starts a step that the loop must not take for an interrupted one.
    for (const id of this.ports.sessions.list()) {
      const f = this.ports.sessions.info(id)
      if (f?.role !== 'executor' || f.state !== 'started') continue
      const entry = this.journals.entry(id)
      if (entry?.start === 'review' && !entry.consumed) await this.guarded(id, 'entry', () => this.openReview(id))
    }
  }

  // --- for rpm.ts ---------------------------------------------------------------------------

  /** A boundary now (your entry while no step runs is one, §6.3). */
  boundary(executor: string): Promise<void> {
    return this.guarded(executor, 'boundary', () => this.decide(executor))
  }

  /**
   * Catch-up: the executor's last turn with changes, when the review is on now but was off as it settled — the
   * turn a run would have opened on had the review been on then. Turns without changes after it (a question) do
   * not hide it. Undefined when there is none: a run is live, no turn changed code, or a run already took it.
   */
  catchUpTurn(executor: string): SettledTurn | undefined {
    if (!this.journals.config(executor).enabled || this.journals.live(executor)) return undefined
    const f = this.ports.sessions.info(executor)
    if (f?.role !== 'executor' || f.state !== 'started' || !f.writeRepos.length) return undefined
    const t = lastChange(this.ports.sessions, executor)
    if (!t) return undefined
    const taken = this.journals
      .runs(executor)
      .some((r) => r.entries.some((e) => (e.kind === 'start' || e.kind === 'turn') && e.turnId === t.turnId))
    return taken ? undefined : t
  }

  /**
   * Run (catch-up): open the run that turn would have opened — the same `start`, the same steps after it. It
   * reviews from the first turn after the last run with a mark (or from the session's first turn): every change
   * nobody has reviewed (`reviewFrom`), as the reviewer's task is every message typed since the previous run.
   * Throws when there is nothing to catch up.
   */
  catchUp(executor: string): Promise<void> {
    return this.journals.serial(executor, async () => {
      const t = this.catchUpTurn(executor)
      const f = this.ports.sessions.info(executor)
      if (!t || !f) throw new Error('Nothing to review: no change of this session is waiting for a review.')
      await this.startRun(executor, f, t, true)
    })
  }

  /** After one of your entries: the note's chat line, stop, then the boundary. */
  async afterYou(executor: string, entry: Entry): Promise<void> {
    if (entry.kind === 'note') {
      const rec = this.journals.last(executor)
      if (rec) this.ports.sessions.chatLine(executor, chatLines.note(fold(rec.entries), entry))
    }
    if (entry.kind === 'command' && entry.cmd === 'stop') return // done by `stopLocked`, in the same write as the entry
    return this.boundary(executor)
  }

  /** What only the engine knows about a running step: a check's progress (waiting for the machine, the
   *  command and its output so far); a review's reviewer and its plan hold. */
  decorate(state: RpmState): RpmState {
    const st = state.status
    if (state.live && st.phase === 'check') {
      const lc = this.progress.get(state.executor)
      const last = [...state.journal].reverse().find((e): e is EntryOf<'step'> => e.kind === 'step')
      if (!lc || lc.run !== state.run || last?.key !== lc.key) return state
      return { ...state, status: { ...st, repos: [...new Set(lc.p.commands.map((c) => c.repo))], check: lc.p } }
    }
    if (!state.live || st.phase !== 'review') return state
    const step = fold(state.journal).step
    const rid = step ? this.reviewerFor(step.key) : undefined
    if (!rid) return state
    const plan = this.ports.sessions.info(rid)?.planHoldUntil
    return { ...state, status: { ...st, session: st.session || rid, ...(plan && { waitingPlan: plan }) } }
  }

  /**
   * Publish findings to the run's PR as a GitHub review (requirements-rpm-review-entry §8.2). The intent
   * is journaled first (`publish`, by you), then the post runs outside `serial` and its result is
   * journaled (`published`). Refused — a throw, nothing journaled — with no PR, no forge, an earlier
   * publish still without a result, or a run that is not the live one. A failed post is a result, not a throw.
   */
  async publish(executor: string, n: number, which: 'must' | 'open'): Promise<void> {
    const forge = this.ports.forge
    const job = await this.journals.serial(executor, async () => {
      const live = this.journals.live(executor)
      if (!live || live.rec.n !== n) throw new Error(this.journals.last(executor) ? 'Only the live run can be published.' : 'There is no review run for this session.')
      const run = live.state
      if (!run.pr) throw new Error('This run has no pull request to publish to.')
      if (!forge) throw new Error('Publishing to a pull request is not available here.')
      if (run.publishing?.length) throw new Error('An earlier publish has no result yet.')
      const f = this.ports.sessions.info(executor)
      if (!f) throw new Error('No such session.')
      const ids = publishable(run, which)
      const key = randomUUID()
      await this.append(executor, live, { by: 'you', kind: 'publish', key, pr: run.pr.url, findings: ids })
      return { key, ids, rec: live.rec, run: fold(live.rec.entries), pr: run.pr, f }
    })
    const { key, ids, rec, run, pr, f } = job
    let result: NewEntry
    try {
      result = { by: 'rpm', kind: 'published', key, ...(await this.post(f, run, pr, ids)) }
    } catch (e) {
      result = { by: 'rpm', kind: 'published', key, inline: 0, inBody: 0, error: errText(e) }
    }
    await this.journals.serial(executor, async () => {
      // The run may have ended meanwhile (Stop): the result still belongs to its journal.
      if (fold(rec.entries).publishing?.includes(key)) await this.journals.append(executor, rec, result)
    })
  }

  /** The post itself: inline when the reviewed tree is the PR's head, else in the body; a 422 retries once in the body. */
  private async post(f: SessionFacts, run: RunState, pr: NonNullable<RunState['pr']>, ids: string[]): Promise<{ url?: string; inline: number; inBody: number; error?: string }> {
    const forge = this.ports.forge!
    const head = await forge.prHead(f.ws, f.task, pr)
    if ('error' in head) return { inline: 0, inBody: 0, error: `The pull request could not be read: ${head.error}` }
    if (head.state !== 'OPEN') return { inline: 0, inBody: 0, error: `The pull request is ${head.state.toLowerCase()}: nothing is posted to it.` }
    // The comments' lines are the PR's lines only when what was reviewed is the PR's head, unchanged:
    // the tree now is the last review's, the repo's HEAD is the PR's head, and nothing is edited on top.
    const trees = await this.ports.git.trees(f.ws, f.task, run.base.map((b) => b.repo))
    const t = trees.find((x) => x.repo === pr.repo)
    let pushed = !!t && t.head === head.headOid && run.lastReview?.tree === treeId(trees)
    if (pushed && t) pushed = (await this.ports.git.diff(f.ws, f.task, pr.repo, t.head, 0)).files.length === 0
    let text = publishText(run, ids, pr, pushed ? 'inline' : 'local')
    let r = await forge.publishReview(f.ws, f.task, pr, { commitId: head.headOid, ...text })
    if ('error' in r && r.unprocessable && text.comments.length) {
      text = publishText(run, ids, pr, 'body')
      r = await forge.publishReview(f.ws, f.task, pr, { commitId: head.headOid, ...text })
    }
    const counts = { inline: text.comments.length, inBody: ids.length - text.comments.length }
    return 'error' in r ? { inline: 0, inBody: 0, error: r.error } : { ...counts, ...(r.url && { url: r.url }) }
  }

  // --- subscriptions -------------------------------------------------------------------------

  private settled(t: SettledTurn): Promise<void> | undefined {
    if (t.outcome === 'limited') return // not a boundary: the turn continues by itself (§12)
    const f = this.ports.sessions.info(t.sessionId)
    if (f?.role === 'reviewer' && f.reviewerOf) {
      const of = f.reviewerOf
      this.reviewers.set(t.sessionId, of)
      // The reviewer's container goes down after its turn, whatever came of it (§6.2).
      void this.ports.sessions.stopContainer(t.sessionId).catch((err: unknown) => this.warn(`rpm: stop reviewer ${t.sessionId}: ${String(err)}`))
      return this.guarded(of.executor, 'review', async () => {
        const live = this.journals.live(of.executor)
        if (live) await this.recordReview(of.executor, live, t.sessionId, t)
        await this.decide(of.executor)
      })
    }
    if (f?.role !== 'executor') return
    const executor = t.sessionId
    return this.guarded(executor, 'turn', () => this.executorTurn(executor, f, t))
  }

  /** An executor's settled turn (inside serial): open a run, or record it in the live one. */
  private async executorTurn(executor: string, f: SessionFacts, t: SettledTurn): Promise<void> {
    try {
      const live = this.journals.live(executor)
      if (!live) {
        // An RPM turn belongs to a step of a run that is over (a late settle after stop): it opens nothing.
        // A DPM turn opens one like yours.
        if (t.origin !== 'rpm' && t.outcome === 'changes' && this.journals.config(executor).enabled) await this.startRun(executor, f, t)
        return
      }
      await this.recordTurn(executor, live, t)
      await this.decide(executor)
    } finally {
      // DPM's base override is for this turn only, whatever came of it.
      if (t.key && this.journals.override(executor, t.key)) await this.journals.setOverride(executor, t.key, undefined)
      // Handled: recovery does not replay it (after the run's `start`, so a restart in between replays it).
      if (t.origin === 'dpm') await this.journals.setDpmSeen(executor, t.turnId)
    }
  }

  private async deleted(id: string): Promise<void> {
    this.copyFailures.delete(id)
    const of = this.reviewers.get(id)
    if (of) {
      this.reviewers.delete(id)
      await this.guarded(of.executor, 'reviewer-gone', async () => {
        const live = this.journals.live(of.executor)
        const step = live?.state.step
        if (!live || step?.what !== 'review' || step.key !== of.key) return
        await this.append(of.executor, live, { by: 'rpm', kind: 'fail', step: step.step, reason: 'reviewer-gone', detail: 'the reviewer session was deleted' })
        await this.decide(of.executor)
      })
      return
    }
    if (!this.journals.loaded().some((e) => e.id === id)) return
    // The executor is gone (§12): stop what runs for it, let its clones go, drop its directory.
    this.progress.delete(id)
    await this.journals.serial(id, async () => {
      const step = this.journals.live(id)?.state.step
      if (step) this.cancelled.add(step.key)
      if (step?.what === 'check') await this.checks.get(id)?.stop().catch(() => undefined)
      if (step?.what === 'review') {
        const rid = this.reviewerFor(step.key)
        if (rid) void this.ports.sessions.stopContainer(rid).catch(() => undefined)
      }
      this.ports.sessions.keepAlive(id, false)
      this.ports.sessions.release(id)
      const dir = this.journals.dirOf(id)
      this.journals.forget(id)
      if (dir) await fs.promises.rm(dir, { recursive: true, force: true }).catch((err: unknown) => this.warn(`rpm: rm ${dir}: ${String(err)}`))
    })
  }

  /**
   * A draft copied (Duplicate, Recreate, Move): its config and entry choice, written durably within the event,
   * before the copy is handed back. The copy can be started at once, and its start asks `entryOf`: an entry still
   * on its way would let a review entry's goal run as a task (requirements-rpm-review-entry §6.4).
   */
  private copied(from: string, to: string): void {
    // Read now: Recreate deletes the source right after the event.
    const config = this.journals.config(from)
    const entry = this.journals.entry(from)
    try {
      // The entry choice goes along, as a fresh one: its own id, not consumed.
      this.journals.copyInto(
        to,
        config,
        entry && { id: randomUUID(), start: entry.start, ...(entry.pr && { pr: entry.pr }) }
      )
    } catch (e) {
      // The bus only logs a handler that throws: recorded, and the session manager asks for it right after the
      // event (`copyProblem`) and takes the copy back, so a Duplicate, Move or Recreate fails with the source
      // left as it was. What was written of the copy's settings goes: none are better than half of them.
      this.copyFailures.set(to, errText(e))
      this.warn(`rpm: copy config ${from} → ${to}: ${String(e)}`)
      const dir = this.journals.dirOf(to)
      try {
        if (dir) fs.rmSync(dir, { recursive: true, force: true })
      } catch (e) {
        this.warn(`rpm: rm ${dir}: ${String(e)}`)
      }
      return
    }
    // A copy made again (DPM's retry) that lands is no longer a failed one.
    this.copyFailures.delete(to)
    // The copy has no run; announce its settings like `setConfig` does,
    // so readers of every executor (`rpmOverview`) see them now.
    this.journals.emit(to, 0)
  }

  private poll(): void {
    for (const e of this.journals.loaded()) {
      const live = this.journals.live(e.id)
      if (!live) continue
      const run = live.state
      if (run.step?.what === 'review') {
        const rid = this.reviewerFor(run.step.key)
        const plan = rid ? this.ports.sessions.info(rid)?.planHoldUntil : undefined
        if (this.plans.get(e.id) !== plan) {
          this.plans.set(e.id, plan)
          this.journals.emit(e.id, run.run)
        }
      } else if (!run.step && run.skipCheck) {
        // A skip the last boundary could not write (git failed, the stop not yet confirmed): try again.
        void this.boundary(e.id)
      } else if (!run.step && (run.called === 'check-red' || run.called === 'check-unchanged') && run.lastCheck) {
        // A new check command in Settings → Repos while you are called about the check runs it (t1v6 §3).
        const f = this.ports.sessions.info(e.id)
        if (!f) continue
        const now = this.ports.check.commands(f.ws, run.base.map((b) => b.repo))
        const key = (c: { repo: string; command: string }[]): string => c.map((x) => `${x.repo}\0${x.command}`).sort().join('\n')
        if (key(now) !== key(run.lastCheck.commands)) void this.boundary(e.id)
      }
    }
  }

  // --- the boundary ----------------------------------------------------------------------------

  /** Decide and act (inside `serial`). */
  private async decide(executor: string): Promise<void> {
    const live = this.journals.live(executor)
    if (!live) return
    const run = live.state
    if (run.step) return
    // A check that may still run blocks everything: no new step, no release (§7, §12).
    if (!(await this.ensureStopped(executor, live))) {
      if (run.called) this.ports.sessions.keepAlive(executor, false)
      else await this.call(executor, live, 'check-error')
      return
    }
    if (!run.config.enabled) return this.finish(executor, live, 'disabled')
    const f = this.ports.sessions.info(executor)
    if (!f) return
    const repos = run.base.map((b) => b.repo)
    const checks = this.ports.check.commands(f.ws, repos)
    const trees = await this.ports.git.trees(f.ws, f.task, repos)
    const tree = treeId(trees)
    if (run.skipCheck) {
      // Your skip (`skip-check`), now that no check runs and its stop is confirmed: the tree counts as checked.
      // The decision goes on from this same snapshot: no second read of git that could fail between the two.
      const runs: CheckRun[] = checks.map((c) => ({ ...c, code: 0, ms: 0, tail: [] }))
      await this.append(executor, live, { by: 'rpm', kind: 'check', step: run.lastStep, tree, ok: true, skipped: true, runs })
      const after = this.journals.live(executor)
      if (!after) return
      return this.decideOn(executor, after, f, repos, checks, trees, tree)
    }
    return this.decideOn(executor, live, f, repos, checks, trees, tree)
  }

  /** The rest of `decide`, on the facts it has read. */
  private async decideOn(
    executor: string,
    live: Live,
    f: SessionFacts,
    repos: string[],
    checks: { repo: string; command: string }[],
    trees: RepoTree[],
    tree: TreeId
  ): Promise<void> {
    const run = live.state
    const n = next(run, { tree, checks })
    switch (n.do) {
      case 'wait':
        this.ports.sessions.keepAlive(executor, false)
        return
      case 'check': {
        const e = await this.step(executor, live, { what: 'check', rule: run.rerun === 'check' ? 'rerun' : '2', tree })
        this.effect(this.runCheck(executor, live.rec.n, e, checks, repos))
        return
      }
      case 'fix-check': {
        const e = await this.step(executor, live, { what: 'executor', rule: '3в', tree, items: [] })
        this.effect(this.sendExecutor(executor, live.rec, e))
        return
      }
      case 'executor': {
        const e = await this.step(executor, live, { what: 'executor', rule: '9', tree, items: n.items })
        this.effect(this.sendExecutor(executor, live.rec, e))
        return
      }
      case 'review': {
        // A review entry's base must still be in the branch's history (§11): a rebase that dropped it would
        // put upstream changes into the diff. Re-base or stop; a base that only advanced is not looked for.
        if (await this.baseMoved(f, run)) return this.call(executor, live, 'base-moved')
        const e = await this.step(executor, live, {
          what: 'review',
          rule: run.rerun === 'review' ? 'rerun' : '6',
          tree,
          full: n.full,
          items: n.verify
        })
        this.effect(this.runReview(executor, live.rec, e, f, checks.length > 0))
        return
      }
      case 'call':
        return this.call(executor, live, n.why)
      case 'mark':
        return this.mark(executor, live, f, trees, tree)
    }
  }

  private async step(executor: string, live: Live, body: { what: 'check' | 'review' | 'executor'; rule: '2' | '3в' | '6' | '9' | 'rerun'; tree: TreeId; full?: boolean; items?: string[] }): Promise<EntryOf<'step'>> {
    const step = live.state.lastStep + 1
    return (await this.append(executor, live, { by: 'rpm', kind: 'step', step, key: stepKey(executor, live.rec.n, step), ...body })) as EntryOf<'step'>
  }

  private async call(executor: string, live: Live, why: CallReason): Promise<void> {
    const before = live.state
    const e = (await this.append(executor, live, { by: 'rpm', kind: 'call', why })) as EntryOf<'call'>
    this.ports.sessions.keepAlive(executor, false)
    this.ports.sessions.chatLine(executor, chatLines.call(before, e))
    const yours = before.findings.filter((f) => tracked(before, f) && ownerOf(f.state) === 'you')
    this.ports.notify.notify({
      sessionId: executor,
      kind: 'called',
      text: calledText(before, why, yours.length),
      reason: why,
      // A hold opens on what it holds: the findings for the executor (requirements-rpm-review-entry §9.2).
      open: why === 'review-held' ? { filter: 'executor' } : { filter: 'you', ...(yours.length === 1 && yours[0] && { finding: yours[0].id }) }
    })
  }

  private async mark(executor: string, live: Live, f: SessionFacts, trees: RepoTree[], tree: TreeId): Promise<void> {
    const run = live.state
    const repos = await Promise.all(
      run.base.map(async (b) => {
        const t = trees.find((x) => x.repo === b.repo)
        const d = await this.ports.git.diff(f.ws, f.task, b.repo, b.commit, 0)
        return { repo: b.repo, base: b.commit, head: t?.head ?? '', tree: t?.tree ?? '', files: d.files }
      })
    )
    // §9: the files must describe the marked tree. Changed meanwhile (Files view, terminal) — decide again.
    if (treeId(await this.ports.git.trees(f.ws, f.task, run.base.map((b) => b.repo))) !== tree) return this.decide(executor)
    const counts = { closed: 0, rejected: 0, deferred: 0, below: 0 }
    for (const x of run.findings) {
      if (!tracked(run, x)) counts.below++
      else if (x.state === 'closed' || x.state === 'rejected' || x.state === 'deferred') counts[x.state]++
    }
    const mark: ReviewMark = {
      executor,
      run: run.run,
      at: new Date(this.clock.now()).toISOString(),
      tree,
      repos,
      reviews: run.reviews,
      findings: counts
    }
    const e = (await this.append(executor, live, { by: 'rpm', kind: 'mark', mark })) as EntryOf<'mark'>
    this.ports.sessions.keepAlive(executor, false)
    this.ports.sessions.release(executor)
    this.ports.sessions.chatLine(executor, chatLines.mark(fold(live.rec.entries), e))
    const files = repos.reduce((n, r) => n + r.files.length, 0)
    this.ports.notify.notify({ sessionId: executor, kind: 'passed', text: `Review passed · marked ${files} file${files === 1 ? '' : 's'}`, open: {} })
  }

  private async finish(executor: string, live: Live, why: 'stopped' | 'disabled', comment?: string): Promise<void> {
    await this.append(executor, live, { by: 'rpm', kind: 'end', why, ...(comment && { comment }) })
    this.ports.sessions.keepAlive(executor, false)
    this.ports.sessions.release(executor)
  }

  /**
   * `stop` (§6.3): interrupt the running step, then `end stopped`. Call it
   * inside `serial`, in the same write as the `command stop` entry, so no
   * result recorded in between can start the next step.
   * A check whose stop is not confirmed (§7, §12) does not end the run:
   * `fail check-error`, you are called, the clones stay held.
   */
  async stopLocked(executor: string): Promise<void> {
    try {
      await this.doStop(executor)
    } catch (e) {
      this.warn(`rpm: stop ${executor}: ${errText(e)}`)
    }
  }

  private async doStop(executor: string): Promise<void> {
    const live = this.journals.live(executor)
    if (!live) return
    const step = live.state.step
    if (step) this.cancelled.add(step.key)
    if (step?.what === 'check') {
      const h = this.checks.get(executor)
      // After a restart there is no handle: stop the executor's container itself, with confirmation.
      const r = h?.key === step.key ? await h.stop().catch((err: unknown) => ({ ok: false, detail: errText(err) })) : await this.confirmStop(executor)
      if (!r.ok) {
        await this.append(executor, live, { by: 'rpm', kind: 'fail', step: step.step, reason: 'check-error', detail: `${UNCONFIRMED}: ${r.detail ?? 'unknown'}` })
        // One more try (docker inspect again); still not down — you are called, the clones stay held.
        if (!(await this.ensureStopped(executor, live))) return this.call(executor, live, 'check-error')
      }
    } else if (!step && !(await this.ensureStopped(executor, live))) {
      // An earlier check is still not confirmed stopped: the run cannot end and let its clones go.
      return this.call(executor, live, 'check-error')
    } else if (step?.what === 'review') {
      const rid = this.reviewerFor(step.key)
      if (rid) void this.ports.sessions.stopContainer(rid).catch((err: unknown) => this.warn(`rpm: stop reviewer ${rid}: ${String(err)}`))
    } else if (step?.what === 'executor') {
      // TODO(rpm): a message still in the queue (`queued`) stays there; there is no port to take it back.
      if (this.ports.sessions.sent(executor, step.key) === 'taken') {
        void this.ports.sessions.cancelTurn(executor).catch((err: unknown) => this.warn(`rpm: cancel ${executor}: ${String(err)}`))
      }
    }
    await this.finish(executor, live, 'stopped')
  }

  /**
   * `pause` while the check waits for the machine (docs/requirements-docker-resources.md): it leaves the
   * queue, and the step ends `interrupted` — nothing ran, nothing counts. Resume checks again. A check
   * that already runs goes on, as any step does on a pause. Call it inside `serial`, in the same write as
   * the `command pause` entry.
   */
  async pauseLocked(executor: string): Promise<void> {
    try {
      const live = this.journals.live(executor)
      const step = live?.state.step
      const lc = this.progress.get(executor)
      if (!live || step?.what !== 'check' || lc?.key !== step.key || lc.p.state !== 'waiting' || !lc.p.wait) return
      this.cancelled.add(step.key)
      const h = this.checks.get(executor)
      const r = h?.key === step.key ? await h.stop().catch((err: unknown) => ({ ok: false, detail: errText(err) })) : { ok: true }
      await this.append(
        executor,
        live,
        r.ok
          ? { by: 'rpm', kind: 'fail', step: step.step, reason: 'interrupted', detail: 'paused while the check waited for resources' }
          : { by: 'rpm', kind: 'fail', step: step.step, reason: 'check-error', detail: `${UNCONFIRMED}: ${r.detail ?? 'unknown'}` }
      )
    } catch (e) {
      this.warn(`rpm: pause ${executor}: ${errText(e)}`)
    }
  }

  /**
   * `skip-check`: you do not want to wait for the check. Call it inside
   * `serial`, in the same write as the `command skip-check` entry (like stop),
   * so a check result queued behind it cannot be recorded first. A running
   * check is stopped (confirmed, as for stop) and its step closed. The skip
   * itself stays asked for in the journal (`RunState.skipCheck`): the
   * boundary writes the skipped `check` on the tree as it is then, once the
   * stop is confirmed — an unconfirmed stop or a failing git keeps it asked
   * for, it is not lost. The next change of the code is checked again.
   */
  async skipCheckLocked(executor: string): Promise<void> {
    try {
      await this.doSkipCheck(executor)
    } catch (e) {
      this.warn(`rpm: skip check ${executor}: ${errText(e)}`)
    }
  }

  private async doSkipCheck(executor: string): Promise<void> {
    const live = this.journals.live(executor)
    const step = live?.state.step
    if (!live || step?.what !== 'check') return
    this.cancelled.add(step.key)
    const h = this.checks.get(executor)
    const r = h?.key === step.key ? await h.stop().catch((err: unknown) => ({ ok: false, detail: errText(err) })) : await this.confirmStop(executor)
    await this.append(
      executor,
      live,
      r.ok
        ? { by: 'rpm', kind: 'fail', step: step.step, reason: 'interrupted', detail: SKIPPED }
        : // Not confirmed stopped: the gate of an unconfirmed Stop — the boundary confirms it again, then writes the skip.
          { by: 'rpm', kind: 'fail', step: step.step, reason: 'check-error', detail: `${UNCONFIRMED}: ${r.detail ?? 'unknown'}` }
    )
  }

  // --- effects -------------------------------------------------------------------------------------

  private async runCheck(executor: string, n: number, e: EntryOf<'step'>, checks: { repo: string; command: string }[], repos: string[]): Promise<void> {
    this.ports.sessions.keepAlive(executor, true)
    const lc = this.openCheck(executor, n, e, checks)
    const runs: CheckRun[] = []
    try {
      for (const c of checks) {
        if (this.cancelled.has(e.key) || !this.isStep(executor, n, e.key)) return
        const h = this.ports.check.run(executor, c.repo, c.command, this.watch(executor, lc, c))
        this.checks.set(executor, { key: e.key, stop: () => h.stop() })
        const r = await h.done
        // Stopped, skipped or paused: what ended it writes the step's end (and the line's last word).
        if (this.cancelled.has(e.key)) return
        runs.push(r)
        const { current: _c, wait: _w, ...rest } = lc.p
        lc.p = { ...rest, runs: [...lc.p.runs, briefRun(r)], tail: r.tail.slice(-TAIL_SHOWN) }
      }
    } catch (err) {
      // A container not confirmed stopped (a timeout) is the same gate as an unconfirmed Stop: `ensureStopped`.
      const unconfirmed = (err as { unconfirmed?: unknown } | undefined)?.unconfirmed === true
      const detail = unconfirmed ? `${UNCONFIRMED}: ${errText(err)}` : errText(err)
      await this.record(executor, n, e.key, () => ({ by: 'rpm', kind: 'fail', step: e.step, reason: 'check-error', detail }))
      return
    } finally {
      if (this.checks.get(executor)?.key === e.key) this.checks.delete(executor)
      this.ports.sessions.keepAlive(executor, false)
    }
    await this.record(executor, n, e.key, async () => {
      // The tree AFTER the check, by contract (t1v6 §3, t3v2 §12): a check that edits files (lint --fix) is not rerun.
      // An edit from the Files view during the check cannot be told apart from that, so it is credited the same way.
      const f = this.ports.sessions.info(executor)
      const tree = f ? treeId(await this.ports.git.trees(f.ws, f.task, repos)) : e.tree
      const ok = runs.every((r) => r.code === 0 && !r.timedOut)
      return { by: 'check', kind: 'check', step: e.step, tree, ok, runs }
    })
  }

  /** A check step begins: its progress, and its line in the executor's chat (waiting until it starts). */
  private openCheck(executor: string, n: number, e: EntryOf<'step'>, checks: { repo: string; command: string }[]): CheckLive {
    const lc: CheckLive = { key: e.key, run: n, step: e.step, p: { state: 'waiting', since: e.at, commands: checks, runs: [] }, emitted: 0, patched: 0 }
    this.progress.set(executor, lc)
    lc.entryId = this.ports.sessions.chatLine(executor, chatLines.check({ executor, run: n }, e, lc.p))
    this.journals.emit(executor, n)
    return lc
  }

  /** What one command of the step reports: its wait, its start, its output. */
  private watch(executor: string, lc: CheckLive, c: { repo: string; command: string }): CheckWatch {
    return {
      waiting: (w) => {
        const { current: _c, ...rest } = lc.p
        lc.p = { ...rest, state: 'waiting', wait: w }
        const k = waitKey(w)
        const f = figuresOf(w)
        // The place or who holds the machine: at once. Only the numbers: at most every WAIT_PATCH_MS.
        const changed = k !== lc.waitKey || (f !== lc.figures && this.clock.now() - lc.patched >= WAIT_PATCH_MS)
        lc.waitKey = k
        if (changed) lc.figures = f
        this.touch(executor, lc, changed)
      },
      started: (at) => {
        const { wait: _w, ...rest } = lc.p
        lc.p = { ...rest, state: 'running', current: { ...c, since: new Date(at).toISOString() }, tail: [] }
        lc.waitKey = undefined
        lc.figures = undefined
        this.touch(executor, lc, true)
      },
      progress: (lines) => {
        lc.p = { ...lc.p, tail: lines.slice(-TAIL_SHOWN) }
        this.touch(executor, lc, true)
      }
    }
  }

  /** The progress changed: patch the chat line (`line`), tell the state readers. A wait whose only change
   *  is its numbers tells them at most every {@link WAIT_EMIT_MS}. */
  private touch(executor: string, lc: CheckLive, line: boolean): void {
    if (this.progress.get(executor) !== lc) return
    const now = this.clock.now()
    if (line && lc.entryId !== undefined) {
      lc.patched = now
      this.ports.sessions.patchChatLine?.(executor, lc.entryId, chatLines.check({ executor, run: lc.run }, { seq: this.stepSeq(executor, lc) }, lc.p))
    }
    if (line || now - lc.emitted >= WAIT_EMIT_MS) {
      lc.emitted = now
      this.journals.emit(executor, lc.run)
    }
  }

  private stepSeq(executor: string, lc: Pick<CheckLive, 'key' | 'run'>): number {
    const rec = this.journals.runs(executor).find((r) => r.n === lc.run)
    return rec?.entries.find((x) => x.kind === 'step' && x.key === lc.key)?.seq ?? 0
  }

  /** After every journal write: an entry that ends the check step in progress gives its line the last word. */
  private checkSettled(executor: string, n: number, e: Entry): void {
    const lc = this.progress.get(executor)
    if (!lc || lc.run !== n) return
    let p: CheckProgress
    if (e.kind === 'check' && e.step === lc.step) p = checkFinished(lc.p, e)
    else if (e.kind === 'fail' && e.step === lc.step) {
      p = e.reason === 'check-error'
        ? checkEnded(lc.p, 'error', e.detail.startsWith(UNCONFIRMED) ? 'the container could not be confirmed stopped' : e.detail, e.at)
        : checkEnded(lc.p, e.detail === SKIPPED ? 'skipped' : 'stopped', e.detail, e.at)
    } else if (e.kind === 'end' || e.kind === 'mark') p = checkEnded(lc.p, 'stopped', e.kind === 'end' && e.why === 'stopped' ? 'you stopped the review' : 'the run ended', e.at)
    else return
    this.progress.delete(executor)
    lc.p = p
    if (lc.entryId !== undefined) this.ports.sessions.patchChatLine?.(executor, lc.entryId, chatLines.check({ executor, run: n }, { seq: this.stepSeq(executor, lc) }, p))
  }

  /** Recovery interrupted a check step a restart cut: its line (written by the previous app) says so. */
  private restartedCheckLine(executor: string, live: Live, key: string, end: Entry): void {
    const step = live.rec.entries.find((x): x is EntryOf<'step'> => x.kind === 'step' && x.key === key)
    if (!step || end.kind !== 'fail') return
    const ref = this.ports.sessions.chatRefs(executor).find((r) => r.executor === executor && r.run === live.rec.n && r.seq === step.seq)
    if (!ref) return
    const f = this.ports.sessions.info(executor)
    const commands = f ? this.ports.check.commands(f.ws, live.state.base.map((b) => b.repo)) : []
    const p = checkEnded(
      { state: 'waiting', since: step.at, commands, runs: [] },
      end.reason === 'check-error' ? 'error' : 'stopped',
      end.reason === 'check-error' ? 'gurt restarted during the check, and its container could not be confirmed stopped' : end.detail,
      end.at
    )
    this.ports.sessions.patchChatLine?.(executor, ref.entryId, chatLines.check({ executor, run: live.rec.n }, step, p))
  }

  private async runReview(executor: string, rec: RunRec, e: EntryOf<'step'>, f: SessionFacts, hasChecks: boolean): Promise<void> {
    try {
      const run = fold(rec.entries)
      const lastCheck = [...rec.entries].reverse().find((x): x is EntryOf<'check'> => x.kind === 'check')
      // A review entry's goal, then what was typed since; a later run carries the latest goal before its
      // own task (requirements-rpm-review-entry §7.1).
      const task =
        run.goal !== undefined
          ? [run.goal, ...this.ports.sessions.userPrompts(executor)]
          : [this.latestGoal(executor, rec.n) ?? '', ...this.ports.sessions.userPrompts(executor, this.prevRunEnd(executor, rec.n))]
      const input: ReviewerInput = {
        task: task.filter((t) => t.trim()),
        diffs: await Promise.all(run.base.map(async (b) => ({ repo: b.repo, ...(await this.ports.git.diff(f.ws, f.task, b.repo, b.commit, DIFF_MAX)) }))),
        check: hasChecks && lastCheck ? { ok: lastCheck.ok, runs: lastCheck.runs, ...(lastCheck.skipped && { skipped: true as const }) } : 'not-configured',
        verify: e.items ?? [],
        full: e.full ?? true,
        ...(run.manual && { against: againstOf(run, f.task) })
      }
      const prompt = reviewerPrompt(run, input)
      if (this.cancelled.has(e.key) || !this.isStep(executor, rec.n, e.key)) return // stopped while the diff was read
      const id = await this.ports.sessions.createReviewer({
        key: e.key,
        executor,
        agent: run.config.reviewer.agent,
        options: run.config.reviewer.options,
        title: `review R${run.reviews + 1} — ${f.title}`,
        prompt,
        line: chatLines.reviewStep(run, e, prompt)
      })
      this.reviewers.set(id, { executor, key: e.key })
      if (this.cancelled.has(e.key) || !this.isStep(executor, rec.n, e.key)) {
        // A stop overlapped the creation: the reviewer stays, its container goes (§6.3).
        void this.ports.sessions.stopContainer(id).catch((err: unknown) => this.warn(`rpm: stop reviewer ${id}: ${String(err)}`))
        return
      }
      this.journals.emit(executor, rec.n) // the status now knows the reviewer
    } catch (err) {
      await this.record(executor, rec.n, e.key, () => ({ by: 'rpm', kind: 'fail', step: e.step, reason: 'reviewer-failed', detail: errText(err) }))
    }
  }

  /** The host message of an executor step: the findings (9), or the check's output (3в). */
  private async sendExecutor(executor: string, rec: RunRec, e: EntryOf<'step'>): Promise<void> {
    const i = rec.entries.findIndex((x) => x.seq === e.seq)
    const before = fold(rec.entries.slice(0, i))
    const withStep = fold(rec.entries.slice(0, i + 1))
    // The first RPM executor step of a review-entry run carries the goal (§7.2): the fold before the step
    // says whether one went out already, so a re-send after a restart carries it too.
    const facts = this.ports.sessions.info(executor)
    const brief: Brief | undefined =
      before.goal !== undefined && !before.briefed
        ? { goal: before.goal, base: before.base, branch: facts ? this.ports.git.branchFor(facts.ws, facts.task) : '' }
        : undefined
    let text: string
    let line
    if (e.rule === '3в') {
      const runs = [...rec.entries.slice(0, i)].reverse().find((x): x is EntryOf<'check'> => x.kind === 'check')?.runs ?? []
      text = checkMessage(runs, brief)
      line = chatLines.checkRed(withStep, e, runs, text)
    } else {
      text = executorMessage(before, e.items ?? [], before.pendingNotes, brief)
      line = chatLines.executorStep(withStep, e, text)
    }
    try {
      await this.ports.sessions.send(executor, { key: e.key, text, line })
    } catch (err) {
      // TODO(rpm): the step stays running until a restart re-sends it (recover: `sent` = unknown).
      this.warn(`rpm: send to ${executor} (${e.key}): ${errText(err)}`)
    }
  }

  // --- recording results (inside serial) --------------------------------------------------------------

  /** An executor turn: with its step when RPM started it, without one when you did. */
  private async recordTurn(executor: string, live: Live, t: SettledTurn): Promise<void> {
    if (t.outcome === 'limited') return
    const step = live.state.step
    let stepNo: number | undefined
    if (t.origin === 'rpm') {
      // A replayed or stale turn of an older step changes nothing.
      if (step?.what !== 'executor' || step.key !== t.key) return
      stepNo = step.step
    } else if (t.origin !== 'user') {
      // TODO(rpm): 'other' turns (a wake) are not journaled; the next boundary sees their tree.
      // Nor are 'dpm' turns that land in a live run: a fix is not your entry (it would reset §4's counters);
      // the next boundary sees its tree like any other change.
      return
    }
    const f = this.ports.sessions.info(executor)
    if (!f) return
    const tree = treeId(await this.ports.git.trees(f.ws, f.task, live.state.base.map((b) => b.repo)))
    const e = (await this.append(executor, live, {
      by: 'executor',
      kind: 'turn',
      ...(stepNo !== undefined && { step: stepNo }),
      turnId: t.turnId,
      origin: t.origin,
      tree,
      outcome: t.outcome,
      ...(t.reason && { reason: t.reason }),
      replies: lastReplies(t.tools),
      ...this.ranOn(executor)
    })) as EntryOf<'turn'>
    const after = fold(live.rec.entries)
    for (const line of chatLines.turn(after, e)) this.ports.sessions.chatLine(executor, line)
  }

  /** A reviewer turn: `review` from its last accepted `submit_review`, or `fail reviewer-failed`. */
  private async recordReview(executor: string, live: Live, reviewer: string, t: SettledTurn): Promise<void> {
    const step = live.state.step
    if (step?.what !== 'review' || step.key !== t.key) return
    const sub = [...t.tools].reverse().find((x) => x.name === 'submit_review')?.payload as
      | { findings: { severity: 'blocker' | 'major' | 'minor' | 'nit'; file?: string; line?: number; claim: string; scenario: string }[]; verify: { id: string; accept: boolean; comment: string }[] }
      | undefined
    if (!sub) {
      await this.append(executor, live, { by: 'rpm', kind: 'fail', step: step.step, reason: 'reviewer-failed', detail: `the reviewer's turn ended (${t.outcome}) without submit_review` })
      return
    }
    const base = live.state.findings.length
    const e = (await this.append(executor, live, {
      by: 'reviewer',
      kind: 'review',
      step: step.step,
      tree: step.tree,
      full: step.full ?? true,
      findings: sub.findings.map((x, i) => ({ ...x, id: `F${base + i + 1}` })),
      verify: sub.verify,
      ...this.ranOn(reviewer)
    })) as EntryOf<'review'>
    this.ports.sessions.chatLine(reviewer, chatLines.review(fold(live.rec.entries), e))
  }

  // --- helpers --------------------------------------------------------------------------------------------

  /** `{ ran }` for a review or turn entry: what the session ran on, when its port knows. */
  private ranOn(id: string): { ran?: RanOn } {
    const ran = this.ports.sessions.ranOn?.(id)
    return ran ? { ran } : {}
  }

  /** §6.1: open a run on an executor turn with changes. Each repo's base: DPM's override; else where the
   *  session's unreviewed work begins (`reviewFrom`); else the previous mark's HEAD; else HEAD now. */
  private async startRun(executor: string, f: SessionFacts, t: SettledTurn, catchUp = false): Promise<void> {
    const repos = f.writeRepos
    if (!repos.length) return // TODO(rpm): an executor without write repos has nothing to review.
    const own = this.ports.sessions.checkpointBefore(executor, t.turnId) ?? []
    const first = this.ports.sessions.firstCheckpointAfter?.(executor, this.markedEnd(executor)) ?? []
    // DPM's fix after a conflict (requirements-delivery.md §5.4): the run reviews the whole PR diff, from `onto`.
    const override = t.key ? this.journals.override(executor, t.key) : undefined
    const prevMark = [...this.journals.runs(executor)].reverse().flatMap((r) => r.entries.filter((x): x is EntryOf<'mark'> => x.kind === 'mark'))[0]?.mark
    let trees: RepoTree[] | undefined
    const head = async (repo: string): Promise<string> => {
      trees ??= await this.ports.git.trees(f.ws, f.task, repos)
      return trees.find((x) => x.repo === repo)?.head ?? ''
    }
    const base: StartFields['base'] = []
    for (const repo of repos) {
      // DPM's base override wins (requirements-delivery.md §5.4); no BaseFrom names it, so `from` is left out.
      const overridden = override?.find((c) => c.repo === repo)?.commit
      if (overridden) {
        base.push({ repo, commit: overridden })
        continue
      }
      const checkpoint = await this.reviewFrom(f, repo, own.find((c) => c.repo === repo)?.commit, first.find((c) => c.repo === repo)?.commit, head, catchUp)
      if (checkpoint) {
        base.push({ repo, commit: checkpoint, from: 'checkpoint' })
        continue
      }
      // TODO(rpm): the mark's HEAD, not its tree — a known, deferred gap by owner decision (t3v2 §6.1, «Решение владельца»).
      const marked = prevMark?.repos.find((r) => r.repo === repo)?.head
      if (marked) {
        base.push({ repo, commit: marked, from: 'mark' })
        continue
      }
      // TODO(rpm): an unborn repo has no HEAD; its diff will fail and the review with it.
      base.push({ repo, commit: await head(repo), from: 'head' })
    }
    await this.journals.startRun(executor, { turnId: t.turnId, origin: 'turn', base, config: this.journals.config(executor) })
    this.ports.sessions.hold(executor)
    await this.decide(executor)
  }

  /** The turn that closed the previous run (§6.1): the reviewer's task is what was typed after it. */
  private prevRunEnd(executor: string, n: number): string | undefined {
    const prev = this.journals.runs(executor).filter((r) => r.n < n).at(-1)
    return prev && runEnd(prev.entries)
  }

  /** Another executor of the scope writes `repo` (drafts have not run): its changes share the clone. */
  private otherWriters(f: SessionFacts, repo: string): boolean {
    return this.ports.sessions.list().some((id) => {
      const o = id === f.id ? undefined : this.ports.sessions.info(id)
      return o?.role === 'executor' && o.state !== 'draft' && o.ws === f.ws && o.task === f.task && o.writeRepos.includes(repo)
    })
  }

  /** The turn that closed the last run with a mark: the session's work up to it is reviewed. */
  private markedEnd(executor: string): string | undefined {
    const last = this.journals.runs(executor).filter((r) => r.entries.some((e) => e.kind === 'mark')).at(-1)
    return last && runEnd(last.entries)
  }

  /**
   * Where a turn-entry run reviews one repo from (requirements-delivery.md §17): the checkpoint before the
   * session's first turn after its last mark (`first`), so the changes of turns that opened no run — they did
   * not report `changes`, or the review was off — are reviewed too, and the mark covers every change of the
   * session since the last one. A live turn's run only while the session is the repo's one writer in its
   * scope: another executor's change between the two would land in this mark, under this session's settings,
   * not its own (review F1); Run (`catchUp`) reaches back as it did before. Not past a commit made since (a
   * delivery, an adopted or hand commit, an update from the default branch): `first` counts only when it was
   * taken on the same HEAD as the turn's own checkpoint (`own`; HEAD now, when the turn has none). Else `own`.
   */
  private async reviewFrom(
    f: SessionFacts, repo: string, own: string | undefined, first: string | undefined, head: (repo: string) => Promise<string>, catchUp: boolean
  ): Promise<string | undefined> {
    if (!first || first === own) return own
    if (!catchUp && this.otherWriters(f, repo)) return own
    const parentOf = this.ports.git.parentOf?.bind(this.ports.git)
    if (!parentOf) return first // a port that cannot tell trusts the session's turns
    const [a, b] = await Promise.all([
      parentOf(f.ws, f.task, repo, first).catch(() => undefined),
      own ? parentOf(f.ws, f.task, repo, own).catch(() => undefined) : head(repo)
    ])
    return a !== undefined && a === b ? first : own
  }

  /** The goal of the latest review entry among the runs before run n (requirements-rpm-review-entry §7.1). */
  private latestGoal(executor: string, n: number): string | undefined {
    let goal: string | undefined
    for (const r of this.journals.runs(executor)) {
      const s = r.entries[0]
      if (r.n < n && s?.kind === 'start' && s.goal !== undefined) goal = s.goal
    }
    return goal
  }

  /**
   * The review entry (requirements-rpm-review-entry §6.1), inside `serial`: an executor that started
   * without running its first message opens a run on the merge-base with its default branch, the first
   * message as the goal, and goes straight to `decide`. Idempotent by the entry's id. A run that cannot
   * open says why in the chat, with the goal, and marks the entry consumed.
   */
  private async openReview(executor: string): Promise<void> {
    const entry = this.journals.entry(executor)
    if (entry?.start !== 'review' || entry.consumed) return
    const f = this.ports.sessions.info(executor)
    if (f?.role !== 'executor' || f.state !== 'started') return
    const goal = f.startPrompt ?? ''
    const consume = (): Promise<void> => this.journals.writeEntry(executor, { ...entry, consumed: new Date(this.clock.now()).toISOString() })
    const refuse = async (why: string): Promise<void> => {
      this.ports.sessions.chatLine(executor, chatLines.noRun(executor, why, goal))
      await consume()
    }
    // Opened already: a restart between the start entry and `consumed` (§10, row 2).
    if (this.journals.runs(executor).some((r) => r.entries[0]?.kind === 'start' && r.entries[0].entry === entry.id)) return consume()
    if (this.journals.live(executor)) return refuse('A review run is already live for this session: the goal opened none.')
    const config = this.journals.config(executor)
    if (!config.enabled) return refuse('Review is off, so the goal was not acted on. Type it to the executor as a task, or turn review on and start a new draft.')
    const repos = f.writeRepos
    if (!repos.length) return refuse('No repository is mounted for write: there is nothing to review.')

    const notes: string[] = []
    let base: StartFields['base']
    let pr: PrRead | undefined
    try {
      // Phase 2: the PR named in the field, read once, now (§6.1 step 4, §8.1). Any problem refuses the start
      // with its reason in the chat (§11): the draft's form does not read it.
      const input = entry.pr?.trim()
      if (input) {
        const read = this.ports.forge ? await this.ports.forge.readPr(f.ws, f.task, input, repos) : { error: 'Reading pull requests is not available here.' }
        if ('error' in read) return refuse(`The pull request "${input}" cannot be reviewed: ${read.error}`)
        pr = read
        const why = prProblem(pr, f, this.ports.git.branchFor(f.ws, f.task))
        if (why) return refuse(why)
        // …and its HEAD contains the PR's head commit (§11): a clone whose branch of that name holds other
        // commits, or lags behind a later push, would be reviewed with the PR attached. Fetched first, so a
        // clone that is only behind is told apart from one that lacks the commit.
        if (pr.headOid) {
          const fetched: { ok: boolean; detail?: string; missing?: true } = this.ports.forge ? await this.ports.forge.refreshBase(f.ws, f.task, pr.repo, pr.head) : { ok: true }
          // A local commit that survived proves nothing about origin: a head branch origin no longer has is the
          // §11 refusal. A fetch that failed on the way (offline) leaves the ancestry check to decide.
          if (fetched.missing) {
            return refuse(`\`${pr.head}\` is not on origin (${pr.repo}): the pull request's branch is gone, so there is nothing to continue.`)
          }
          const has = await this.ports.git.isAncestor(f.ws, f.task, pr.repo, pr.headOid).catch(() => undefined)
          if (has !== true) {
            const why = fetched.ok ? '' : ` (origin/${pr.head} not refreshed: ${fetched.detail ?? 'unknown error'})`
            return refuse(`\`${pr.head}\` in ${pr.repo} does not contain the PR's head ${pr.headOid.slice(0, 7)}${why}: this clone does not continue the PR — its branch has other commits, or is behind the PR. Bring it to the PR's head (pull it), then start the review on a new draft.`)
          }
        }
      }
      const got = await this.reviewBase(f, repos, notes, pr)
      if ('refused' in got) return refuse(got.refused)
      base = got.base
    } catch (e) {
      // A git failure here would leave the session idle with no word: say it, with the goal.
      return refuse(`The review could not open: ${errText(e)}`)
    }

    // Phase 3: the PR's open human review comments, read before the run opens (§8.3) and journaled right
    // after its `start`, so they are F1…Fk. A failed read opens the run without them.
    const imported = pr ? await this.readImport(f, pr) : undefined
    const fullGoal = pr ? prGoal(goal, pr) : goal
    const rec = await this.journals.startRun(executor, { origin: 'manual', goal: fullGoal, ...(pr && { pr: prRef(pr) }), entry: entry.id, base, config })
    if (pr && imported) {
      await this.journals.append(executor, rec, {
        by: 'rpm',
        kind: 'import',
        source: { pr: pr.url, fetchedAt: imported.at },
        findings: imported.findings,
        ...(imported.why && { comment: imported.why })
      })
      // A PR with no open comments goes unremarked: the start line stays the goal.
      const note = imported.why ?? (imported.findings.length ? importedNote(pr.number, imported.findings.length) : undefined)
      if (note) notes.push(note)
    }
    await consume()
    this.ports.sessions.hold(executor)
    const start = rec.entries[0]
    if (start?.kind === 'start') this.ports.sessions.chatLine(executor, chatLines.start(fold(rec.entries), start, notes))
    await this.decide(executor)
  }

  /** The PR's review comments as the `import` entry's findings (§8.3), or none and why: the read failed, or
   *  there are more than `IMPORT_MAX` threads. */
  private async readImport(f: SessionFacts, pr: PrRef): Promise<{ findings: ImportedFinding[]; at: string; why?: string }> {
    const at = new Date(this.clock.now()).toISOString()
    const threads = this.ports.forge
      ? await this.ports.forge.reviewThreads(f.ws, f.task, pr).catch((err: unknown) => ({ error: errText(err) }))
      : { error: 'reading pull requests is not available here' }
    if ('error' in threads) return { findings: [], at, why: `PR comments were not imported: ${threads.error}` }
    const findings = importedFindings(threads, pr)
    if (!findings) return { findings: [], at, why: `PR #${pr.number} has ${threads.length} open review comments, more than ${IMPORT_MAX}: none were imported.` }
    return { findings, at }
  }

  /** The review entry's bases (§6.3), or why there is none to review against; `notes` gets what was only
   *  degraded. The PR's repo is diffed against the PR's base branch, the others against their default branch. */
  private async reviewBase(f: SessionFacts, repos: string[], notes: string[], pr?: Pick<PrRef, 'repo' | 'base'>): Promise<{ base: StartFields['base'] } | { refused: string }> {
    const base: StartFields['base'] = []
    for (const repo of repos) {
      const ofPr = pr?.repo === repo
      const branch = ofPr ? pr.base : await this.ports.git.defaultBranch(f.ws, f.task, repo)
      const where = repos.length > 1 ? ` in ${repo}` : ''
      // An old clone's origin/<branch> may be behind (§6.3): fetch it first; on failure go on with what is there.
      const r = this.ports.forge ? await this.ports.forge.refreshBase(f.ws, f.task, repo, branch) : { ok: true }
      if (!r.ok) notes.push(`origin/${branch}${where} not refreshed: ${r.detail ?? 'unknown error'}`)
      const mb = await this.ports.git.mergeBase(f.ws, f.task, repo, branch)
      if ('error' in mb) return { refused: `No base to review against${where}: ${mb.error}` }
      base.push(mb.empty ? { repo, commit: mb.commit, from: 'empty' } : { repo, commit: mb.commit, from: ofPr ? 'pr-base' : 'default-branch', ref: `origin/${branch}` })
    }
    // Nothing to review (§11): a run would end in an empty mark, which states something false.
    for (const b of base) if ((await this.ports.git.diff(f.ws, f.task, b.repo, b.commit, 0)).files.length) return { base }
    const against = [...new Set(base.map((b) => (b.from === 'empty' ? 'an empty repository' : `\`${b.ref ?? b.commit}\``)))].join(', ')
    return { refused: `Nothing to review: \`${f.task}\` has no changes against ${against}.` }
  }

  /** A review entry's merge-base that a rebase dropped from the branch's history (§11). Only merge-bases are
   *  looked at: a turn entry's checkpoint is no ancestor of HEAD by nature, and the empty tree of an unborn
   *  repo is no commit (it never moves). Not applicable, or git failing, is not "moved". */
  private async baseMoved(f: SessionFacts, run: RunState): Promise<boolean> {
    for (const b of run.base) {
      if (b.from !== 'default-branch' && b.from !== 'pr-base') continue
      const r = await this.ports.git.isAncestor(f.ws, f.task, b.repo, b.commit).catch(() => undefined)
      if (r === false) return true
    }
    return false
  }

  /**
   * Re-base (requirements-rpm-review-entry §11), on your command only: recompute the review entry's bases
   * (§6.3, the ref refreshed first) and journal them as your `base` entry; the next review is full.
   * Refused — a throw, nothing journaled — for a run that is not a review entry, while a step runs, or when
   * there is no base or nothing to review against the new one.
   */
  async rebase(executor: string): Promise<void> {
    await this.journals.serial(executor, async () => {
      const live = this.journals.live(executor)
      if (!live) throw new Error(this.journals.last(executor) ? 'The run is over.' : 'There is no review run for this session.')
      const run = live.state
      if (!run.manual) throw new Error('Re-base is for a run that reviews a branch (Start: review).')
      if (run.step) throw new Error('A step is running: re-base once it is done, or stop the run.')
      const f = this.ports.sessions.info(executor)
      if (!f) throw new Error('No such session.')
      const notes: string[] = []
      const got = await this.reviewBase(f, run.base.map((b) => b.repo), notes, run.pr)
      if ('refused' in got) throw new Error(got.refused)
      const e = (await this.append(executor, live, { by: 'you', kind: 'base', base: got.base, ...(notes.length && { comment: notes.join('\n') }) })) as EntryOf<'base'>
      this.ports.sessions.chatLine(executor, chatLines.rebased(fold(live.rec.entries), e, notes))
    })
    await this.boundary(executor)
  }

  /** Why RPM's copy of a draft's settings failed (`copied`); undefined when it landed or was no copy. */
  copyProblem(sessionId: string): string | undefined {
    return this.copyFailures.get(sessionId)
  }

  /** Stop the executor's container with confirmation; a throw counts as unconfirmed. */
  private confirmStop(executor: string): Promise<{ ok: boolean; detail?: string }> {
    return this.ports.check.stopContainer(executor).catch((err: unknown) => ({ ok: false, detail: errText(err) }))
  }

  /** True unless an unconfirmed check stop is pending and still cannot be confirmed. */
  private async ensureStopped(executor: string, live: Live): Promise<boolean> {
    const seq = unconfirmedStop(live.rec.entries)
    if (seq === undefined) return true
    const id = `${executor}:${live.rec.n}:${seq}`
    if (this.confirmed.has(id)) return true
    const r = await this.confirmStop(executor)
    if (!r.ok) {
      this.warn(`rpm: ${executor}: ${UNCONFIRMED}: ${r.detail ?? 'unknown'}`)
      return false
    }
    this.confirmed.add(id)
    return true
  }

  private reviewerFor(key: string): string | undefined {
    for (const [id, of] of this.reviewers) if (of.key === key) return id
    return undefined
  }

  private scanReviewers(): void {
    for (const id of this.ports.sessions.list()) {
      const of = this.ports.sessions.info(id)?.reviewerOf
      if (of) this.reviewers.set(id, of)
    }
  }

  private isStep(executor: string, n: number, key: string): boolean {
    const live = this.journals.live(executor)
    return live?.rec.n === n && live.state.step?.key === key
  }

  /** Record a step's result if that step is still the running one, then decide. */
  private record(executor: string, n: number, key: string, build: () => NewEntry | Promise<NewEntry>): Promise<void> {
    return this.guarded(executor, 'record', async () => {
      const live = this.journals.live(executor)
      if (!live || live.rec.n !== n || live.state.step?.key !== key) return
      await this.append(executor, live, await build())
      await this.decide(executor)
    })
  }

  private async append(executor: string, live: Live, e: NewEntry): Promise<Entry> {
    const entry = await this.journals.append(executor, live.rec, e)
    this.checkSettled(executor, live.rec.n, entry)
    return entry
  }

  /** `serial` that logs instead of throwing: an engine failure must not break the caller (an event, your entry). */
  private guarded(executor: string, what: string, fn: () => Promise<void>): Promise<void> {
    return this.journals.serial(executor, fn).catch((err: unknown) => this.warn(`rpm: ${what} ${executor}: ${errText(err)}`))
  }

  /** An effect runs outside `serial`; its failure is logged. */
  private effect(p: Promise<void>): void {
    p.catch((err: unknown) => this.warn(`rpm: effect: ${errText(err)}`))
  }
}

/** The executor's last turn with changes not of RPM's: the port's own record, else its last settled turn. */
function lastChange(s: RpmPorts['sessions'], id: string): SettledTurn | undefined {
  const t = s.lastChanged ? s.lastChanged(id) : s.lastSettled(id)
  return t && t.origin !== 'rpm' && t.outcome === 'changes' ? t : undefined
}

/** For each finding the last reply of the turn counts (§5.1). */
function lastReplies(tools: SettledTurn['tools']): { id: string; act: ReplyAct; comment: string }[] {
  const byId = new Map<string, { id: string; act: ReplyAct; comment: string }>()
  for (const t of tools) {
    if (t.name !== 'reply_findings') continue
    const p = t.payload as { replies?: { id: string; act: ReplyAct; comment: string }[] }
    for (const r of p.replies ?? []) {
      byId.delete(r.id)
      byId.set(r.id, { id: r.id, act: r.act, comment: r.comment })
    }
  }
  return [...byId.values()]
}

/** §11: «Review waits for you · …». */
function calledText(run: RunState, why: CallReason, yours: number): string {
  const tail: Record<CallReason, string> = {
    findings: `${yours} finding${yours === 1 ? '' : 's'}`,
    'check-red': `check failed ${run.sinceYou.redChecks} times`,
    'check-unchanged': 'check failed, code unchanged',
    budget: `${run.sinceYou.reviews} reviews without you`,
    'idle-executor': 'the executor made no progress',
    'executor-failed': 'executor failed',
    'executor-blocked': 'executor blocked',
    'reviewer-failed': 'reviewer failed',
    'check-error': 'check could not run',
    'review-held': heldText(run),
    'base-moved': "the base left the branch's history — re-base or stop"
  }
  return `Review waits for you · ${tail[why]}`
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/**
 * The PR a review entry's start refuses (§11): its repository is not mounted for write, or the scope is not its
 * head branch, so the clone does not continue it.
 */
function prProblem(pr: PrRef, f: SessionFacts, branch: string): string | undefined {
  if (!f.writeRepos.includes(pr.repo)) return `The pull request's repository "${pr.repo}" is not mounted for write.`
  if (branch !== pr.head) {
    return `The scope branch "${branch}" is not the PR's head branch "${pr.head}". Start the review in a scope with branch "${pr.head}" set before its first clone.`
  }
  return undefined
}

/** The start line's word on an import that took the comments (§8.3). */
function importedNote(n: number, k: number): string {
  return `${k === 1 ? '1 review comment' : `${k} review comments`} of PR #${n} imported as ${k === 1 ? 'F1' : `F1–F${k}`}: the user requires a fix (must, major).`
}

/** The PR's identity, as `start.pr` keeps it: the read without its description and read time. */
function prRef(pr: PrRead): PrRef {
  const { body: _b, readAt: _r, ...ref } = pr
  return ref
}

/** What each repo's diff is against, for the reviewer (§7.1): a review entry's merge-bases and empty trees. */
function againstOf(run: RunState, head: string): NonNullable<ReviewerInput['against']> {
  return run.base.flatMap((b) =>
    b.from === 'empty' ? [{ repo: b.repo, head, commit: b.commit }]
    : (b.from === 'default-branch' || b.from === 'pr-base') && b.ref ? [{ repo: b.repo, head, ref: b.ref, commit: b.commit }]
    : []
  )
}

/** A run without its tail: what the check's progress lists. */
function briefRun(r: CheckRun): Omit<CheckRun, 'tail'> {
  const { tail: _t, ...rest } = r
  return rest
}
