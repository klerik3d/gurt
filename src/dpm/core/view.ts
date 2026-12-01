// The views (docs/requirements-delivery.md §12): DeliveryView, UnitView and
// QueueView for IPC and the UI, from the journal and the facts of now, with
// one status line per delivery that says what happens next and why.
//
// `facts` are the ones `next` takes (§10). The core reads nothing itself: the
// caller passes the last facts it knows. Session ids are shown through
// `names` (the session's title) when the caller has them.
import { coverage } from './coverage'
import { defaultDpmConfig } from './config'
import { fold } from './fold'
import { next } from './next'
import type {
  CallReason, Coverage, DeliveryState, DeliveryStatus, DeliveryView, DpmQueueFile, EndReason, Entry, Facts,
  FixWhy, Next, QueueView, StepWhat, UnitView, WaitReason
} from './model'

/** A session's name for the user: its title, else its id. */
export type SessionNames = (id: string) => string | undefined

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

const list = (xs: readonly string[]): string =>
  xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`

const prName = (state: DeliveryState): string => (state.pr ? `PR #${state.pr.number}` : 'the PR')

const FIX_WORDS: Record<FixWhy, string> = { ci: 'CI', conflict: 'conflict' }

// --- reasons in words ---------------------------------------------------------------

/** Why DPM called you, in words (`detail`, when journaled, follows in the status line). */
export function callText(why: CallReason, state?: DeliveryState): string {
  switch (why) {
    case 'uncovered':
      return 'the working tree has changes no session made (Files view, terminal, a commit by hand): redo them in a session, or Adopt the history'
    case 'no-commit-text':
      return 'a change has no commit text: the session has to propose one'
    case 'wrong-branch':
      return `the clone is not on its branch ${state ? `\`${state.task}\`` : ''}`.trim()
    case 'fix-limit': {
      const of = state?.config?.fixAttempts
      return `fixes ran out${state && of !== undefined ? ` (${state.attempts} of ${of})` : ''}: Retry gives the delivery new ones`
    }
    case 'fix-no-change':
      return 'the fix turn ended without changes'
    case 'external':
      return 'the branch changed outside gurt: Retry pushes over it, or Stop'
    case 'ci-timeout':
      return 'checks have been pending for more than 2 h'
    case 'changes-requested':
      return `changes were requested on ${state ? prName(state) : 'the PR'}: fixes from PR comments are not automatic`
    case 'no-merge-rights':
      return `gurt has no rights to merge ${state ? prName(state) : 'the PR'}`
    case 'session-gone': {
      const drafted = state?.fixes[state.fixes.length - 1]?.drafted
      return `the session that should fix it is gone${drafted ? ': a draft with the fix is ready to start' : ' and there is no executor to copy'}`
    }
    case 'git-failed':
      return 'a git step failed'
    case 'forge-failed':
      return 'a forge call failed'
  }
}

/**
 * Why the unit is or is not eligible to commit (§4.2), in words: the reason
 * the Approve control and the Delivery block show. `facts` adds who blocks:
 * sessions that require a review while their RPM is off.
 */
export function coverageText(c: Coverage, facts?: Pick<Facts, 'configs' | 'rpmEnabled'>, state?: DeliveryState, names?: SessionNames): string {
  const name = (id: string): string => names?.(id) ?? id
  if (c.ok) return `ready to commit ${plural(c.chain.length, 'change')}${c.onto ? ' as a merge commit' : ''}`
  switch (c.why) {
    case 'busy':
      return 'waiting for the sessions on this repo to finish'
    case 'nothing':
      return 'nothing undelivered'
    case 'needs-review': {
      const off = facts && state
        ? [...new Set(state.sources.filter((s) => !state.used.includes(s.id)).map((s) => s.session))]
            .filter((id) => (facts.configs[id] ?? defaultDpmConfig()).requires.review && facts.rpmEnabled[id] === false)
        : []
      return off.length
        ? `waiting for a review, but review is off for ${list(off.map(name))}: turn it on, or drop "requires review"`
        : 'waiting for a review: the changes have no passed review yet'
    }
    case 'needs-approval':
      return 'waiting for your approval of the undelivered diff'
    case 'blocked-by-session': {
      const who = c.sessions.map(name)
      return who.length
        ? `${list(who)} ${who.length === 1 ? 'does' : 'do'} not deliver: turn Deliver on, or redo the change in a delivering session`
        : 'a session in the chain does not deliver'
    }
    case 'uncovered':
    case 'no-commit-text':
      return callText(c.why)
  }
}

const STEP_TEXT: Record<StepWhat, (state: DeliveryState, why?: FixWhy) => string> = {
  commit: () => 'committing…',
  push: () => 'pushing…',
  'open-pr': () => 'opening the PR…',
  rerun: () => 'CI red → rerunning the failed jobs…',
  fix: (_s, why) => `${why === 'ci' ? 'CI red → ' : why === 'conflict' ? 'conflict → ' : ''}sending a fix…`,
  update: () => 'updating from the default branch…',
  merge: (s) => (s.method === 'pr' ? `merging ${prName(s)}…` : 'merging…'),
  reset: () => 'merged → resetting the clone to the merge…'
}

const END_TEXT: Record<EndReason, (state: DeliveryState) => string> = {
  merged: (s) => (s.pr ? `merged · PR #${s.pr.number}` : 'merged'),
  closed: (s) => `${prName(s)} closed without a merge`,
  stopped: () => 'stopped by you',
  'scope-deleted': () => 'ended: the scope was deleted',
  archived: () => 'ended: the scope was archived'
}

function waitText(why: WaitReason, state: DeliveryState, facts: Facts, c: Coverage | undefined, names?: SessionNames): string {
  const name = (id: string): string => names?.(id) ?? id
  const pr = state.method === 'pr'
  switch (why) {
    case 'ended':
      return END_TEXT[state.ended ?? 'stopped'](state)
    case 'paused':
      return 'paused by you'
    case 'called':
      return `needs you: ${state.called ? callText(state.called.why, state) : 'see the journal'}${state.called?.detail ? ` — ${state.called.detail}` : ''}`
    case 'step-running':
      return state.step ? STEP_TEXT[state.step.what](state, state.step.why) : 'working…'
    case 'busy':
      if (state.openFix) {
        const to = state.openFix.drafted ? `the drafted session ${name(state.openFix.to)}` : name(state.openFix.to)
        return `waiting for the ${FIX_WORDS[state.openFix.why]} fix in ${to}`
      }
      return coverageText({ ok: false, why: 'busy' })
    case 'nothing':
      return 'nothing to deliver yet'
    case 'needs-review':
    case 'needs-approval':
    case 'blocked-by-session':
      // `next` gives these only from coverage, which deliveryStatus computed too.
      return coverageText(c ?? (why === 'blocked-by-session' ? { ok: false, why, sessions: [] } : { ok: false, why }), facts, state, names)
    case 'checks':
      if (!state.facts) return `waiting for the checks of ${prName(state)}`
      if (state.facts.checks === 'pending') return `checks pending on ${prName(state)}`
      return `waiting for the forge to compute whether ${prName(state)} can merge`
    case 'queue':
      return 'ready · waiting in the merge queue'
    case 'ready':
      if (state.unmarked) return `ready · the adopted history has no review mark: merge ${pr ? prName(state) : 'it'} yourself`
      return pr ? `ready · merge ${prName(state)} on the forge` : 'ready · merge it with Merge into main'
    case 'blocked':
      return `${prName(state)} is blocked on the forge: a review is required there`
  }
}

/** One line for the user: what happens next, and why (§12). */
export function statusText(n: Next, state: DeliveryState, facts: Facts, c?: Coverage, names?: SessionNames): string {
  switch (n.do) {
    case 'wait':
      return waitText(n.why, state, facts, c, names)
    case 'commit':
      return `about to commit ${plural(n.chain.length, 'change')}${n.onto ? ' as a merge commit' : ''}`
    case 'push':
      return state.force ? 'about to push (over the remote branch, with a lease)' : 'about to push'
    case 'open-pr':
      return 'about to open the PR'
    case 'rerun':
      return 'CI red → rerunning the failed jobs'
    case 'fix':
      return n.why === 'ci' ? 'CI still red → sending a fix' : 'conflict with the default branch → sending a fix'
    case 'update':
      return 'behind the default branch → updating'
    case 'merge':
      return state.method === 'pr' ? `merging ${prName(state)}` : 'merging into the default branch'
    case 'reset':
      return 'merged → resetting the clone to the merge'
    case 'call':
      return `needs you: ${callText(n.why, state)}`
    case 'end':
      return END_TEXT[n.why](state)
  }
}

// --- the views ---------------------------------------------------------------------

/** The last poll's checks in a few words; undefined before a PR (or for the local method). */
export function checksText(state: DeliveryState): string | undefined {
  if (state.method !== 'pr' || !state.pr) return undefined
  const f = state.facts
  if (!f) return 'checks not read yet'
  switch (f.checks) {
    case 'none':
      return 'no checks'
    case 'pending':
      return 'checks pending'
    case 'green':
      return 'checks green'
    case 'red':
      return `checks red${f.failed.length ? `: ${f.failed.map((x) => x.name).join(', ')}` : ''}`
  }
}

/** The decision of now and its line, from the fold. */
export function deliveryStatus(state: DeliveryState, facts: Facts, names?: SessionNames): { status: DeliveryStatus; coverage?: Coverage } {
  const n = next(state, facts)
  const c = !state.ended && facts.tree !== state.tip.tree ? coverage(state, facts) : undefined
  return { status: { next: n, text: statusText(n, state, facts, c, names) }, ...(c && { coverage: c }) }
}

/** One delivery (§12 `state`): the fold, the status, coverage of now, the journal, the PR, the Approve target. */
export function deliveryView(journal: readonly Entry[], facts: Facts, names?: SessionNames): DeliveryView {
  const state = fold(journal)
  const { status, coverage: c } = deliveryStatus(state, facts, names)
  const undelivered = facts.tree !== state.tip.tree
  const approvalHolds = state.approval !== undefined && state.approval.tree === facts.tree
  const checks = checksText(state)
  return {
    state,
    status,
    ...(c && { coverage: c, coverageText: coverageText(c, facts, state, names) }),
    journal: [...journal],
    ...(state.pr && { pr: { ...state.pr } }),
    tip: state.tip.commit,
    tree: facts.tree,
    undelivered,
    canApprove: !state.ended && facts.quiet && undelivered && !approvalHolds,
    approvalHolds,
    ...(checks && { checks })
  }
}

/** A repo's row (§12 `units`): its last delivery. */
export function unitView(v: DeliveryView): UnitView {
  const s = v.state
  return {
    ws: s.ws,
    task: s.task,
    repo: s.repo,
    method: s.method,
    n: s.n,
    open: !s.ended,
    status: v.status,
    ...(v.pr && { pr: { ...v.pr } }),
    ...(v.checks && { checks: v.checks }),
    ...(s.ended && { ended: s.ended }),
    ...(s.called && { called: { why: s.called.why } })
  }
}

/** The workspace's queues (`<ws>/dpm-queue.json`, repos by name) and every open delivery of it. */
export function queueView(ws: string, queue: DpmQueueFile, units: readonly UnitView[]): QueueView {
  return {
    ws,
    repos: Object.keys(queue)
      .sort()
      .map((repo) => ({ repo, paused: queue[repo]?.paused ?? false, order: [...(queue[repo]?.order ?? [])] })),
    open: units.filter((u) => u.ws === ws && u.open)
  }
}
