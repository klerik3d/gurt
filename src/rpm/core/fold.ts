// The fold (t3v2 §2.2): a run's state from its journal and nothing else.
//
// - A move that is not allowed in the finding's state is kept in the journal
//   but changes nothing: its seq goes to `ignored` (t1v6 §2).
// - Your entries change the state at once (t3v2 §6.3); `next` only decides at
//   a step boundary.
// - Counters of rules 3а, 3б, 5, 8 run since your last entry. `turn { origin:
//   'user' }` counts as your entry too, and lifts `called`. A `config` entry
//   does not: changing the settings answers nothing (a budget raised above the
//   reviews made since you lifts a budget call). Neither does a `publish`.
// - A hold after a review (`review-held`) is lifted only by resume, stop, or
//   `afterReview: 'continue'` (requirements-rpm-review-entry §5.3).
// - A `base` entry (your re-base, §11) replaces the bases and marks the last
//   review stale: the next review is full.
// - Findings are numbered F1, F2… in the order reviews raise them. A PR's review
//   comments (`import`, right after `start`) come first, already `must`.
import { importComment } from './imports'
import { move, ownerOf, tracked } from './machine'
import type { Act, Actor, Entry, Finding, HistoryItem, RunState } from './model'

/** The id the next new finding of this run gets. */
export function nextFindingId(run: Pick<RunState, 'findings'>): string {
  return `F${run.findings.length + 1}`
}

export function fold(journal: readonly Entry[]): RunState {
  const first = journal[0]
  if (!first || first.kind !== 'start') throw new Error('rpm: a journal begins with a start entry')
  const run: RunState = {
    executor: first.executor,
    run: first.run,
    base: first.base,
    config: first.config,
    findings: [],
    lastStep: 0,
    paused: false,
    reviews: 0,
    sinceYou: { reviews: 0, redChecks: 0 },
    pendingNotes: [],
    ignored: [],
    ignoredMoves: [],
    decided: [],
    lastYou: 0,
    fresh: [],
    sent: [],
    history: {},
    // A review entry (requirements-rpm-review-entry §4.2): the goal, and that no turn opened it.
    ...(first.goal !== undefined && { goal: first.goal }),
    ...(first.origin === 'manual' && { manual: true as const }),
    ...(first.pr !== undefined && { pr: first.pr })
  }
  for (const e of journal.slice(1)) apply(run, e)
  return run
}

function apply(run: RunState, e: Entry): void {
  // TODO(rpm): entries after mark/end are folded as usual; the journal should not have any.
  // A settings change is not an answer: it neither lifts a call nor starts the
  // counters again (only a larger review budget lifts a budget call, below).
  // A publish is not an answer either: it posts findings out, and the run waits as it did.
  if ((e.by === 'you' && e.kind !== 'config' && e.kind !== 'publish') || (e.kind === 'turn' && e.origin === 'user')) {
    run.lastYou = e.seq
    run.sinceYou = { reviews: 0, redChecks: 0 }
    // A hold after a review (requirements-rpm-review-entry §5.3) is not lifted by verdicts, severities,
    // notes or typing to the executor: those are the discussion it is for. Only resume (Continue) and
    // stop lift it, or a switch back to `afterReview: 'continue'` (below).
    const holds = run.called === 'review-held' && !(e.kind === 'command' && (e.cmd === 'resume' || e.cmd === 'stop'))
    if (!holds) delete run.called
    delete run.failed
  }
  const log = (id: string, item: Omit<HistoryItem, 'seq' | 'at' | 'by'>, comment: string | undefined): void => {
    const h = (run.history[id] ??= [])
    h.push({ seq: e.seq, at: e.at, by: e.by, ...item, ...(comment ? { comment } : {}) })
  }
  const doMove = (id: string, by: Actor, act: Act, comment: string | undefined, review?: number): void => {
    const i = run.findings.findIndex((f) => f.id === id)
    const f = run.findings[i]
    const moved = f ? move(f, by, act, run.config) : 'not-allowed'
    const rev = review !== undefined ? { review } : {}
    if (!f || moved === 'not-allowed') {
      if (!run.ignored.includes(e.seq)) run.ignored.push(e.seq)
      run.ignoredMoves.push({ seq: e.seq, id })
      // An executor act names the state it asked for; a refused verify has no target.
      if (f) log(id, { ...rev, from: f.state, ...(typeof act === 'string' && { to: act }), ignored: true }, comment)
      return
    }
    run.findings[i] = moved
    log(id, { ...rev, from: f.state, to: moved.state }, comment)
  }
  /** A result entry closes the running step it belongs to. */
  const settle = (step: number | undefined): void => {
    if (step !== undefined && run.step?.step === step) delete run.step
  }

  switch (e.kind) {
    case 'start':
      break
    case 'step':
      run.lastStep = e.step
      run.step = {
        step: e.step, what: e.what, key: e.key, tree: e.tree,
        ...(e.rule === 'rerun' && { rerun: true as const }),
        ...(e.session !== undefined && { session: e.session }),
        ...(e.items !== undefined && { items: e.items }),
        ...(e.full !== undefined && { full: e.full })
      }
      // A step starting ends any waiting: the call was answered or overridden.
      delete run.called
      delete run.failed
      if (e.rule === 'rerun') delete run.rerun
      if (e.what === 'executor') {
        // The goal went out with this step's message (§7.2): later messages do not repeat it.
        run.briefed = true
        // A 3в step carries only the check's output (t1v6 §6): notes wait for the next findings message.
        if (e.rule !== '3в') run.pendingNotes = []
        // Only the items this step carries reach the executor; a fix-check step carries none.
        const carried = e.items ?? []
        run.fresh = run.fresh.filter((id) => !carried.includes(id))
        run.sent = [...run.sent, ...carried.filter((id) => !run.sent.includes(id))]
      }
      break
    case 'check':
      settle(e.step)
      run.lastCheck = {
        tree: e.tree, ok: e.ok, ...(e.skipped && { skipped: true as const }),
        commands: e.runs.map((r) => ({ repo: r.repo, command: r.command })), step: e.step, seq: e.seq
      }
      if (e.skipped) {
        delete run.skipCheck
        // The skip answers a check that could not run (its stop is confirmed by then).
        if (run.failed === 'check-error') delete run.failed
        if (run.called === 'check-error') delete run.called
      }
      run.sinceYou.redChecks = e.ok ? 0 : run.sinceYou.redChecks + 1
      break
    case 'review': {
      settle(e.step)
      run.reviews += 1
      run.sinceYou.reviews += 1
      run.lastReview = { tree: e.tree, n: run.reviews }
      for (const v of e.verify) doMove(v.id, 'reviewer', { verify: v.accept }, v.comment, run.reviews)
      for (const nf of e.findings) {
        // Numbered by order; the id in the entry is what the writer took from nextFindingId.
        const f: Finding = {
          id: nextFindingId(run),
          severity: nf.severity,
          ...(nf.file !== undefined && { file: nf.file }),
          ...(nf.line !== undefined && { line: nf.line }),
          claim: nf.claim,
          scenario: nf.scenario,
          state: 'open',
          back: 'open',
          attempts: 0,
          raisedIn: run.reviews
        }
        run.findings.push(f)
        log(f.id, { review: run.reviews, to: 'open' }, undefined)
      }
      break
    }
    case 'turn': {
      const own = e.step !== undefined && run.step?.step === e.step ? run.step : undefined
      const before = own?.tree
      const carried = (own?.what === 'executor' && own.items) || []
      const optional = carried.length > 0 && carried.every((id) => {
        const f = run.findings.find((x) => x.id === id)
        return !f || !tracked(run, f)
      })
      settle(e.step)
      run.lastTurn = {
        tree: e.tree, replies: e.replies.length, seq: e.seq,
        ...(e.step !== undefined && { step: e.step }),
        ...(before !== undefined && { before }),
        ...(optional && { optional: true as const })
      }
      for (const r of e.replies) doMove(r.id, 'executor', r.act, r.comment)
      // The step carried findings and the turn answered every tracked one of
      // them (none still waits for the executor): what is left undone is below
      // the threshold, so a blocked or failed end calls nobody — the answers go
      // on to the reviewer, changed code gets checked and reviewed. A fix-check
      // step carries nothing and still calls you.
      const answered = carried.length > 0 && !carried.some((id) => {
        const f = run.findings.find((x) => x.id === id)
        return !!f && tracked(run, f) && ownerOf(f.state) === 'executor'
      })
      if (e.step !== undefined) {
        // Only turns RPM started: your own turns are yours to judge.
        if (answered) {
          if (e.outcome === 'cancelled') run.paused = true
        } else if (e.outcome === 'failed') run.failed = 'executor-failed'
        else if (e.outcome === 'blocked') run.failed = 'executor-blocked'
        else if (e.outcome === 'cancelled') run.paused = true // Esc on an RPM turn pauses the run (t3v2 §6.3)
      }
      break
    }
    case 'fail':
      // A rerun you asked for, cut by a restart, is still asked for (it runs at the next boundary).
      // A check you skipped is not asked for again.
      if (e.reason === 'interrupted' && run.step?.step === e.step && run.step.rerun && run.step.what !== 'executor' && !(run.skipCheck && run.step.what === 'check')) {
        run.rerun = run.step.what
      }
      settle(e.step)
      if (e.reason === 'reviewer-failed' || e.reason === 'reviewer-gone') run.failed = 'reviewer-failed'
      else if (e.reason === 'check-error') run.failed = 'check-error'
      // 'interrupted' (a restart): nothing to call about, `next` decides afresh.
      break
    case 'verdict':
    {
      // Only a finding that was stuck with you rejoins the batch ahead of the
      // review; a verdict on any other finding leaves the rules as they are.
      const wasYours = ownerOf(run.findings.find((f) => f.id === e.id)?.state ?? 'closed') === 'you'
      doMove(e.id, 'you', { verdict: e.to }, e.comment)
      if (wasYours && e.to !== 'reject' && !run.fresh.includes(e.id)) run.fresh = [...run.fresh, e.id]
      if (!run.decided.includes(e.id) && run.findings.some((f) => f.id === e.id)) run.decided.push(e.id)
      break
    }
    case 'severity': {
      const i = run.findings.findIndex((f) => f.id === e.id)
      const f = run.findings[i]
      if (f) {
        run.findings[i] = { ...f, severity: e.to }
        log(e.id, { severity: { from: f.severity, to: e.to } }, e.comment)
      } else run.ignored.push(e.seq)
      break
    }
    case 'note':
      run.pendingNotes = [...run.pendingNotes, e.text]
      break
    case 'config': {
      const held = run.config.afterReview === 'hold'
      run.config = { ...run.config, ...e.patch }
      // More reviews than were made since you: the budget is not spent any more, the run goes on.
      if (run.called === 'budget' && run.sinceYou.reviews < run.config.reviews) delete run.called
      // Back to 'continue': the hold is lifted, as a larger budget lifts a budget call.
      if (run.called === 'review-held' && run.config.afterReview !== 'hold') delete run.called
      // Hold switched on mid-run: it holds the reviews to come, not the one the run already went on from.
      if (!held && run.config.afterReview === 'hold' && run.lastReview) run.heldAt = Math.max(run.heldAt ?? 0, run.lastReview.n)
      break
    }
    case 'command':
      if (e.cmd === 'pause') run.paused = true
      else if (e.cmd === 'resume') run.paused = false
      else if (e.cmd === 'rerun-check') {
        run.rerun = 'check'
        delete run.skipCheck // your last word wins: run it, do not skip it
      }
      else if (e.cmd === 'rerun-review') run.rerun = 'review'
      // 'skip-check': the engine stops a running check and writes a skipped `check`; a rerun asked for goes with it.
      else if (e.cmd === 'skip-check') {
        run.skipCheck = true
        if (run.rerun === 'check') delete run.rerun
      }
      // 'stop': the engine interrupts the step and writes `end stopped`. A skip still pending is
      // dropped: when the stop is not confirmed the run stays live, and the skip must not start a review.
      else if (e.cmd === 'stop') delete run.skipCheck
      break
    case 'call':
      run.called = e.why
      // Once per review: the next hold waits for a newer one.
      if (e.why === 'review-held' && run.lastReview) run.heldAt = run.lastReview.n
      break
    case 'base':
      // Re-base (requirements-rpm-review-entry §11): the diff is against new commits, so the last review
      // judged another change — the next review is full (rule 6). Its number stays (the hold 4½ and the
      // labels count reviews), and so does its tree: publishing asks whether what was reviewed is the PR's head.
      run.base = e.base
      if (run.lastReview) run.lastReview = { ...run.lastReview, stale: true }
      break
    case 'import':
      // PR review comments (requirements-rpm-review-entry §4.4): each as if your `must` verdict were on it —
      // `must`, tracked whatever the threshold (`decided`), raised before any review (R0). Not your entry.
      for (const nf of e.findings) {
        const f: Finding = {
          id: nextFindingId(run),
          severity: nf.severity,
          ...(nf.file !== undefined && { file: nf.file }),
          ...(nf.line !== undefined && { line: nf.line }),
          claim: nf.claim,
          scenario: nf.scenario,
          state: 'must',
          back: 'must',
          attempts: 0,
          raisedIn: 0
        }
        run.findings.push(f)
        run.decided.push(f.id)
        log(f.id, { to: 'must' }, importComment(run.pr?.number, nf))
      }
      break
    case 'publish':
      run.publishing = [...(run.publishing ?? []), e.key]
      break
    case 'published': {
      const left = (run.publishing ?? []).filter((k) => k !== e.key)
      if (left.length) run.publishing = left
      else delete run.publishing
      break
    }
    case 'mark':
      delete run.step
      run.ended = 'passed'
      break
    case 'end':
      delete run.step
      run.ended = e.why
      break
  }
}
