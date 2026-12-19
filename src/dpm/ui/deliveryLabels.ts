// The small decisions of the Delivery views (docs/requirements-delivery.md §12
// UI, T14), kept out of the components so the tests can read them: the tone
// of a status, the plan (the stages of a delivery and where it stands), the
// tone of a scope's delivery slot, which commands a delivery offers, the
// journal timeline in words, and the rows of a repo's merge queue.
import {
  DEFAULT_DPM_CONFIG,
  callText,
  type CallReason,
  type DeliveryState,
  type DeliveryView,
  type DpmConfig,
  type EndReason,
  type DeliveryStatus,
  type DpmCommand,
  type Entry,
  type Method,
  type QueueView,
  type StepWhat,
  type UnitView
} from '../core'

/** The app's dot tones (`renderer/src/status.ts`, the one grammar of status marks). */
export type DpmTone = 'green' | 'yellow' | 'red' | 'accent' | 'faint'

/** A status mark: the dot, and a word or two for a row's meta. */
export interface StatusMark {
  tone: DpmTone
  pulse: boolean
  hollow: boolean
  /** «needs you», «approve», «PR #12», … */
  short: string
}

const prWord = (pr: { number: number } | undefined, fallback: string): string => (pr ? `PR #${pr.number}` : fallback)

/**
 * A delivery's mark from its decision, in the app's grammar: yellow while it
 * is stuck on you, red when a git or forge step failed, green while gurt works
 * on it (blinking) or once merged (ring), blue while it waits for someone else
 * (an agent's turn, checks, the queue, a review), a faint ring when there is
 * nothing to do or it is over.
 */
export function statusMark(
  status: DeliveryStatus,
  unit: { method: 'pr' | 'local'; pr?: { number: number } | undefined; ended?: EndReason | undefined; called?: { why: CallReason } | undefined }
): StatusMark {
  const n = status.next
  const mark = (tone: DpmTone, short: string, o: { pulse?: boolean; hollow?: boolean } = {}): StatusMark => ({
    tone,
    short,
    pulse: o.pulse ?? false,
    hollow: o.hollow ?? false
  })
  if (n.do === 'end') return n.why === 'merged' ? mark('green', 'merged', { pulse: true }) : mark('faint', 'closed', { hollow: true })
  if (n.do === 'call') return mark(n.why === 'git-failed' || n.why === 'forge-failed' ? 'red' : 'yellow', 'needs you')
  if (n.do !== 'wait') return mark('green', 'delivering', { pulse: true })
  switch (n.why) {
    case 'ended':
      return unit.ended === 'merged' ? mark('green', 'merged', { hollow: true }) : mark('faint', unit.ended ?? 'ended', { hollow: true })
    case 'called': {
      const why = unit.called?.why
      return mark(why === 'git-failed' || why === 'forge-failed' ? 'red' : 'yellow', 'needs you')
    }
    case 'needs-approval':
      return mark('yellow', 'approve')
    case 'blocked-by-session':
      return mark('yellow', 'blocked')
    case 'ready':
      return mark('yellow', unit.method === 'pr' ? `${prWord(unit.pr, 'PR')} ready` : 'ready')
    case 'blocked':
      return mark('yellow', `${prWord(unit.pr, 'PR')} blocked`)
    case 'step-running':
      return mark('green', 'delivering', { pulse: true })
    case 'busy':
      // The agent is in a turn (its own work, or a fix): the delivery goes on by itself after it — blue, as RPM's
      // "waiting for the executor" (docs/requirements-scope-row-status.md §2).
      return mark('accent', 'agent working')
    case 'checks':
      return mark('accent', 'checks')
    case 'queue':
      return mark('accent', 'queued')
    case 'needs-review':
      return mark('accent', 'review')
    case 'paused':
      return mark('faint', 'paused', { hollow: true })
    case 'nothing':
      return mark('faint', prWord(unit.pr, 'open'), { hollow: true })
  }
}

const URGENCY: Record<DpmTone, number> = { red: 0, yellow: 1, green: 2, accent: 3, faint: 4 }

/** The tone of one open delivery in the scope row's delivery slot: its status mark's. */
export const unitTone = (u: UnitMarkInput): DpmTone => statusMark(u.status, u).tone

/** What a unit's mark reads. */
export interface UnitMarkInput {
  status: DeliveryStatus
  method: Method
  pr?: { number: number } | undefined
  ended?: EndReason | undefined
  called?: { why: CallReason } | undefined
}

/** Open deliveries, most urgent first (then by repo): the slot's tooltip order. */
export function byUrgency<T extends UnitMarkInput & { repo: string }>(units: readonly T[]): T[] {
  return [...units].sort((a, b) => URGENCY[unitTone(a)] - URGENCY[unitTone(b)] || a.repo.localeCompare(b.repo))
}

// --- the plan: the stages of a delivery ----------------------------------------------------

export type StageId = 'change' | 'review' | 'approve' | 'commit' | 'push' | 'pr' | 'checks' | 'merge'

/** done: behind the delivery; now: where it stands (with the tone of its status); next: still ahead. */
export type StageState = 'done' | 'now' | 'next'

export interface Stage {
  id: StageId
  label: string
  state: StageState
  /** `now` only: the status mark's tone. */
  tone?: DpmTone
  /** A few words beside the label: «#12», «red», «3 of 3». */
  note?: string
  /** What the stage is, for the tooltip. */
  title: string
}

/** Which stage a running step, or a step that failed, belongs to. */
const STEP_STAGE: Record<StepWhat, StageId> = {
  commit: 'commit',
  push: 'push',
  'open-pr': 'pr',
  rerun: 'checks',
  fix: 'checks',
  update: 'merge',
  merge: 'merge',
  reset: 'merge'
}

const stepStage = (what: StepWhat, why?: 'ci' | 'conflict'): StageId => (what === 'fix' && why === 'conflict' ? 'merge' : STEP_STAGE[what])

/** The step of the last `fail` in the journal (a git or forge call follows one). */
function failedStep(journal: readonly Entry[]): StageId | undefined {
  for (let i = journal.length - 1; i >= 0; i--) {
    const e = journal[i]!
    if (e.kind !== 'fail') continue
    const step = journal.find((x): x is Extract<Entry, { kind: 'step' }> => x.kind === 'step' && x.step === e.step)
    return step ? stepStage(step.what, step.why) : undefined
  }
  return undefined
}

/** The stage a call stops at. */
function callStage(why: CallReason, view: DeliveryView): StageId {
  const lastFix = view.state.fixes[view.state.fixes.length - 1]
  switch (why) {
    case 'uncovered':
    case 'no-commit-text':
    case 'wrong-branch':
      return 'commit'
    case 'external':
      return 'push'
    case 'fix-limit':
    case 'fix-no-change':
    case 'session-gone':
      return lastFix?.why === 'conflict' ? 'merge' : 'checks'
    case 'ci-timeout':
      return 'checks'
    case 'changes-requested':
    case 'no-merge-rights':
      return 'merge'
    case 'git-failed':
    case 'forge-failed':
      return failedStep(view.journal) ?? 'commit'
  }
}

/** Where the delivery stands, from its decision; undefined once it is over (or for a stage the plan lacks). */
function currentStage(view: DeliveryView): StageId | undefined {
  const s = view.state
  const n = view.status.next
  switch (n.do) {
    case 'commit':
      return 'commit'
    case 'push':
      return 'push'
    case 'open-pr':
      return 'pr'
    case 'rerun':
      return 'checks'
    case 'fix':
      return n.why === 'conflict' ? 'merge' : 'checks'
    case 'update':
    case 'merge':
    case 'reset':
      return 'merge'
    case 'call':
      return callStage(n.why, view)
    case 'end':
      return undefined
  }
  switch (n.why) {
    case 'ended':
      return undefined
    case 'called':
      return s.called ? callStage(s.called.why, view) : 'commit'
    case 'step-running':
      return s.step ? stepStage(s.step.what, s.step.why) : 'commit'
    case 'busy':
      return s.openFix ? (s.openFix.why === 'conflict' ? 'merge' : 'checks') : 'change'
    case 'nothing':
      return 'change'
    case 'needs-review':
      return 'review'
    case 'needs-approval':
      return 'approve'
    case 'blocked-by-session':
      return 'commit'
    case 'checks':
      return 'checks'
    case 'queue':
    case 'ready':
    case 'blocked':
      return 'merge'
    case 'paused':
      return pausedStage(view)
  }
}

/**
 * Where a paused delivery stands: where it will go on from on Resume. Undelivered changes stand at their gate —
 * coverage is computed while paused too — so a pause before your approval never shows the approval as done.
 * Otherwise the first step not taken for tip.
 */
function pausedStage(view: DeliveryView): StageId {
  const s = view.state
  const c = view.coverage
  if (c) {
    if (c.ok) return 'commit'
    switch (c.why) {
      case 'busy':
      case 'nothing':
        return 'change'
      case 'needs-review':
        return 'review'
      case 'needs-approval':
        return 'approve'
      default:
        return 'commit'
    }
  }
  if (!s.commits.length && !s.adopted) return 'change'
  if (s.method === 'local') return 'merge'
  if (s.pushed?.sha !== s.tip.commit) return 'push'
  if (!s.pr) return 'pr'
  return s.facts?.checks === 'green' || s.facts?.checks === 'none' ? 'merge' : 'checks'
}

/**
 * The plan of a repo's delivery: every stage the settings call for, in order,
 * each done, now or next — what has happened and what will (the Delivery tab,
 * the task pane, the Delivery mode).
 *
 * - `config`: the delivery's effective settings (`state.config` once it has
 *   committed), else the settings of the sessions that write the repo;
 * - `method`: `local` has no push, PR or CI;
 * - `view`: the repo's last delivery; none = no delivery yet (the plan of the
 *   first one, standing at the change);
 * - `current`: the marks the writers require now. The gates of a change not
 *   committed yet are decided by the settings of now (coverage, §4.2), not by
 *   the last commit's `config` — which still rules the steps after the commit.
 *
 * The plan is a line, but a delivery loops: a new change after the PR opened
 * goes through review, approval and commit again, and the PR stage stays done.
 */
export function deliveryPlan(config: DpmConfig, method: Method, view?: DeliveryView, current?: DpmConfig['requires']): Stage[] {
  const s = view?.state
  const pr = method === 'pr'
  const requires = planGates(config, view, current)
  const stages: Omit<Stage, 'state'>[] = [
    { id: 'change', label: 'Change', title: "An agent's turn that changes the repo; its `complete` gives the commit text." },
    ...(requires.review ? [{ id: 'review' as const, label: 'Review', title: 'A passed review of the change (the Review tab).' }] : []),
    ...(requires.approve
      ? [{ id: 'approve' as const, label: 'Approval', title: 'You approve the undelivered diff: here, in the Diff view, or under a passed review.' }]
      : []),
    {
      id: 'commit',
      label: 'Commit',
      title: "gurt commits the change on the scope's branch, on the host.",
      ...(s?.commits.length ? { note: String(s.commits.length) } : {})
    },
    ...(pr
      ? [
          { id: 'push' as const, label: 'Push', title: 'gurt pushes the branch (the container never gets a credential).' },
          {
            id: 'pr' as const,
            label: config.draft ? 'Draft PR' : 'PR',
            title: config.draft ? 'gurt opens the pull request as a draft: nothing merges it until it is marked ready.' : 'gurt opens the pull request.',
            ...(s?.pr ? { note: `#${s.pr.number}` } : {})
          },
          {
            id: 'checks' as const,
            label: 'CI',
            title: `gurt watches the checks. A red run is rerun once, then sent to the agent as a fix (${plural(config.fixAttempts, 'attempt')}); a conflict too.`,
            ...(s?.facts && s.pr ? { note: s.facts.checks === 'none' ? 'no checks' : s.facts.checks } : {}),
            ...(s && s.attempts > 0 ? { note: `fix ${s.attempts} of ${config.fixAttempts}` } : {})
          }
        ]
      : []),
    config.autoMerge
      ? {
          id: 'merge' as const,
          label: 'Merge',
          title: pr
            ? "gurt merges the PR (squash) through the repo's merge queue, one at a time."
            : "gurt merges into main through the repo's merge queue, one at a time."
        }
      : {
          id: 'merge' as const,
          label: 'You merge',
          title: pr ? 'Auto-merge is off: you merge the PR on the forge.' : 'Auto-merge is off: you merge with Merge into main.'
        }
  ]
  const ids = stages.map((x) => x.id)
  if (!view) return stages.map((x, i) => ({ ...x, state: i === 0 ? 'now' : 'next', ...(i === 0 && { tone: 'faint' as const, note: 'waiting' }) }))
  const merged = s!.ended === 'merged' || (view.status.next.do === 'end' && view.status.next.why === 'merged')
  let cur = currentStage(view)
  // A stage the settings dropped (a delivery that committed with review required, shown with it off): the next one.
  if (cur && !ids.includes(cur)) {
    const order: StageId[] = ['change', 'review', 'approve', 'commit', 'push', 'pr', 'checks', 'merge']
    cur = order.slice(order.indexOf(cur)).find((id) => ids.includes(id))
  }
  const at = merged ? ids.length : cur ? ids.indexOf(cur) : -1
  const mark = statusMark(view.status, { method, pr: view.pr, ended: s!.ended, called: s!.called })
  return stages.map((x, i) => {
    // PR stays opened through later rounds; an ended delivery shows only what it got through.
    const done = i < at || (x.id === 'pr' && !!s!.pr) || (at < 0 && progressed(x.id, s!))
    if (i === at) return { ...x, state: 'now', tone: s!.paused ? 'faint' : mark.tone }
    return { ...x, state: done ? 'done' : 'next' }
  })
}

/**
 * The marks the plan shows. A change not committed yet (undelivered, or no commit at all) passes the gates of the
 * settings of now; coverage's own reason names the gate it waits at, whatever either config says (review F3).
 * Once committed, the round's gates are the committed config's.
 */
function planGates(config: DpmConfig, view: DeliveryView | undefined, current: DpmConfig['requires'] | undefined): DpmConfig['requires'] {
  const s = view?.state
  const pending = !s || (!s.ended && (view.undelivered || (!s.commits.length && !s.adopted)))
  const base = pending && current ? current : config.requires
  const why = view?.coverage && !view.coverage.ok ? view.coverage.why : undefined
  return { review: base.review || why === 'needs-review', approve: base.approve || why === 'needs-approval' }
}

/** For a delivery that ended without a merge: how far it got. */
function progressed(id: StageId, s: DeliveryState): boolean {
  switch (id) {
    case 'change':
      return s.sources.length > 0 || s.adopted
    case 'review':
      return s.sources.some((x) => x.kind === 'mark')
    case 'approve':
    case 'commit':
      return s.commits.length > 0
    case 'push':
      return !!s.pushed
    case 'pr':
      return !!s.pr
    case 'checks':
      return s.facts?.checks === 'green' || s.facts?.checks === 'none'
    case 'merge':
      return !!s.merged
  }
}

// --- commands (§12 UI) ------------------------------------------------------------------

/** One button of a delivery: offered, and why not now when disabled. */
export interface CommandOffer {
  cmd: DpmCommand
  label: string
  /** Why the button is disabled; undefined when it works now. */
  disabled?: string
  /** The button's title. */
  title: string
  /** Asks first: it cannot be undone from here. */
  confirm?: string
}

/**
 * The commands a delivery offers (§10 `DpmCommand`), mirroring the refusals of
 * `Dpm.command` (T8): Pause or Resume, Retry while it waits for you, Merge when
 * it is ready and the queue would not merge it by itself (§16 R5), Adopt (not
 * while a step runs, and only when the clone's HEAD is not tip: `head`, §16 R7),
 * Stop. An ended delivery offers none.
 */
export function commandsFor(state: DeliveryState, head?: string): CommandOffer[] {
  if (state.ended) return []
  const out: CommandOffer[] = []
  if (state.paused) out.push({ cmd: 'resume', label: 'Resume', title: 'Go on delivering from where it stopped.' })
  else if (state.called)
    out.push({ cmd: 'resume', label: 'Resume', title: 'Take the call as handled and decide again, without the extra effects of Retry.' })
  else out.push({ cmd: 'pause', label: 'Pause', title: 'Stop polling and starting steps until you resume. A running step finishes.' })
  if (state.called)
    out.push({
      cmd: 'retry',
      label: 'Retry',
      title:
        state.called.why === 'external'
          ? 'Push over the branch as it was when gurt called you (with a lease), and go on.'
          : state.called.why === 'fix-limit'
            ? 'Give the delivery a new set of fix attempts, and go on.'
            : 'Try again from where it stopped.'
    })
  const config = state.config ?? DEFAULT_DPM_CONFIG
  if (!state.called && !state.paused && (state.commits.length > 0 || state.adopted) && (state.unmarked || !config.autoMerge) && !state.mergeAsked)
    out.push({
      cmd: 'merge',
      label: 'Merge',
      title: state.unmarked
        ? 'The adopted history has no review mark: merge it through the queue anyway, once checks are green.'
        : 'Auto-merge is off for this delivery: merge it through the queue once checks are green.',
      confirm: `Merge delivery ${state.n} of ${state.repo}${state.pr ? ` (PR #${state.pr.number})` : ''}? gurt merges it through the merge queue once checks are green${state.unmarked ? ', though no review mark covers the adopted history' : ''}.`
    })
  if (head === undefined || head !== state.tip.commit) out.push({
    cmd: 'adopt',
    label: 'Adopt',
    ...(state.step && { disabled: 'A delivery step is running: adopt once it is done.' }),
    title: "Take the clone's HEAD (history written by hand) as what this delivery has delivered so far.",
    // What follows depends on the method (review F12): a gurt-local repo has no push and no PR.
    confirm:
      state.method === 'pr'
        ? `Adopt the history of ${state.repo}? The clone's HEAD becomes the delivery's tip and is pushed as it is, over the remote branch with a lease. History with no review mark is never merged by the queue: you merge it on the forge.`
        : `Adopt the history of ${state.repo}? The clone's HEAD becomes the delivery's tip. Nothing is pushed: a gurt-local repo has no remote branch. History with no review mark is never merged by the queue: you merge it with Merge into main.`
  })
  out.push({
    cmd: 'stop',
    label: 'Stop',
    title: 'End this delivery. The commits, the branch and the PR stay as they are; the next change opens a new delivery.',
    confirm: `Stop delivery ${state.n} of ${state.repo}? gurt stops watching it${state.pr ? ` (PR #${state.pr.number} stays open on the forge)` : ''}, and changes made since then need Adopt or a new session turn.`
  })
  return out
}

// --- the journal timeline ---------------------------------------------------------------

export const short = (sha: string | undefined): string => (sha ? sha.slice(0, 7) : '—')

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** One entry of the journal in words (`names`: a session's title). */
export function entryText(e: Entry, names: (id: string) => string = (id) => id): string {
  const main = ((): string => {
    switch (e.kind) {
      case 'start':
        return `delivery ${e.n} opened from ${short(e.delivered.commit)}${e.method === 'local' ? ' (local repo)' : ''}`
      case 'source': {
        const s = e.source
        return `${s.kind === 'mark' ? 'reviewed change' : 'change'} of ${names(s.session)}${s.commit ? `: ${s.commit.subject}` : ' (no commit text)'}`
      }
      case 'approve':
        return `approved the tree ${short(e.tree)}`
      case 'unapprove':
        return 'approval withdrawn'
      case 'step':
        return `step ${e.step}: ${e.what}${e.chain ? ` ${plural(e.chain.length, 'change')}` : ''}${e.why ? ` (${e.why === 'ci' ? 'CI' : 'conflict'})` : ''}`
      case 'committed':
        return `committed ${plural(e.commits.length, 'change')} → ${short(e.commits[e.commits.length - 1]?.sha)}`
      case 'pushed':
        return `pushed ${short(e.sha)}`
      case 'pr':
        return `opened PR #${e.number}`
      case 'poll': {
        const f = e.facts
        if (f.state !== 'open') return `PR ${f.state}${f.mergeCommit ? ` as ${short(f.mergeCommit)}` : ''}`
        const checks = f.checks === 'red' && f.failed.length ? `red (${f.failed.map((x) => x.name).join(', ')})` : f.checks
        return `PR: checks ${checks} · ${f.mergeable}${f.review !== 'none' ? ` · review ${f.review}` : ''}`
      }
      case 'rerun':
        return e.runs.length ? `reran the failed jobs of ${plural(e.runs.length, 'run')}` : 'rerun: no run to rerun'
      case 'fix':
        return `${e.why === 'ci' ? 'CI' : 'conflict'} fix ${e.drafted ? 'drafted as' : 'sent to'} ${names(e.to)} (attempt ${e.attempt})`
      case 'answer':
        return `fix answered: ${e.outcome}`
      case 'updated':
        return `updated from the default branch → ${short(e.sha)}`
      case 'merged':
        return `merged as ${short(e.sha)}`
      case 'reset':
        return `clone reset to ${short(e.commit)}${e.kept ? ` · it keeps changes beyond the merge${e.kept.covered ? ' (reviewed)' : ' (not reviewed)'}` : ''}`
      case 'carry':
        return `the clone keeps changes from the previous merge${e.covered ? ' (reviewed)' : ' (not reviewed: you merge this delivery)'}`
      case 'fail':
        return `step ${e.step} failed (${e.reason})${e.detail ? `: ${e.detail}` : ''}`
      case 'call':
        return `needs you: ${callText(e.why, undefined, e.detail)}`
      case 'command':
        return e.adopt ? `adopt ${short(e.adopt.commit)}` : e.cmd
      case 'end':
        return `ended: ${e.why}`
    }
  })()
  return e.comment ? `${main} · ${e.comment}` : main
}

/** An entry that wants the eye in the timeline. */
export function entryTone(e: Entry): DpmTone | undefined {
  if (e.kind === 'call') return e.why === 'git-failed' || e.why === 'forge-failed' ? 'red' : 'yellow'
  if (e.kind === 'fail') return e.reason === 'not-quiet' || e.reason === 'tree-moved' || e.reason === 'refused' ? undefined : 'red'
  if (e.kind === 'merged' || (e.kind === 'end' && e.why === 'merged')) return 'green'
  return undefined
}

/** The time of an entry for the timeline: hh:mm today, else the date too. */
export function entryTime(at: string, now: Date = new Date()): string {
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return ''
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return d.toDateString() === now.toDateString() ? hm : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`
}

// --- the merge queue (§6) ---------------------------------------------------------------

/** A queue item `<task>#<n>`, split at the last `#` (a scope name may hold `#`). */
export function parseItem(item: string): { task: string; n: number } | undefined {
  const i = item.lastIndexOf('#')
  const n = Number(item.slice(i + 1))
  return i > 0 && Number.isInteger(n) && n > 0 ? { task: item.slice(0, i), n } : undefined
}

/** One repo of the Delivery mode: its queue in order (each item with its delivery when it is open), and the
 *  repo's other open deliveries. */
export interface RepoQueue {
  repo: string
  paused: boolean
  queued: { item: string; task: string; n: number; unit?: UnitView }[]
  others: UnitView[]
}

/** `known`: the workspace's repos, so a repo with no queue file entry and no delivery yet still gets its section —
 *  its queue can be paused before the first delivery (review F5). */
/** The repos a Delivery view lists: those with something in them — a queued item or an open delivery. A repo
 *  with neither is left out, its queue paused or not. */
export const busyRepoQueues = (q: QueueView | undefined): RepoQueue[] =>
  repoQueues(q).filter((r) => r.queued.length > 0 || r.others.length > 0)

export function repoQueues(q: QueueView | undefined, known: readonly string[] = []): RepoQueue[] {
  if (!q) return []
  const repos = new Set([...known, ...q.repos.map((r) => r.repo), ...q.open.map((u) => u.repo)])
  return [...repos].sort().map((repo) => {
    const r = q.repos.find((x) => x.repo === repo)
    const units = q.open.filter((u) => u.repo === repo)
    const queued = (r?.order ?? []).flatMap((item) => {
      const p = parseItem(item)
      if (!p) return []
      const unit = units.find((u) => u.task === p.task && u.n === p.n)
      return [{ item, ...p, ...(unit && { unit }) }]
    })
    const inQueue = new Set(queued.flatMap((x) => (x.unit ? [x.unit] : [])))
    return {
      repo,
      paused: r?.paused ?? false,
      queued,
      others: units.filter((u) => !inQueue.has(u)).sort((a, b) => a.task.localeCompare(b.task))
    }
  })
}
