// The views (docs/requirements-delivery.md §12): DeliveryView, UnitView and
// QueueView for IPC and the UI, from the journal and the facts of now, with
// one status line per delivery that says what happens next and why.
//
// `facts` are the ones `next` takes (§10). The core reads nothing itself: the
// caller passes the last facts it knows. Session ids are shown through
// `names` (the session's title) when the caller has them.
import { coverage, gapAtEnd } from './coverage'
import { defaultDpmConfig } from './config'
import { fold } from './fold'
import { next } from './next'
import type { RunStatus } from '../../rpm/core'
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

/** A forge or git cause that no Retry fixes: a missing permission of gurt's token. */
const PERMISSION = /not accessible by (personal access|integration) token|resource not accessible|must have (admin|write)|permission/i

/**
 * Why DPM called you, in two parts (§16 R7): what happened, and what you do now — a command of the Delivery
 * view where there is one, and what not to do where the obvious move would break the delivery.
 */
/** What the `uncovered` call may offer (§17 R3): the clone's HEAD (Adopt needs a commit beyond tip), and whether
 *  a session's next turn with changes can take the part no source covers in (`uncoveredHelp`). */
export interface CallContext {
  head?: string
  turnHelps?: boolean
}

/** §17 R3: the context of an `uncovered` call — a turn helps only when the gap is after every source
 *  (`gapAtEnd`) and one session writes the repo (its run reaches back only then). */
export function uncoveredHelp(state: DeliveryState, facts: Pick<Facts, 'head' | 'writers'>): CallContext {
  return { head: facts.head, turnHelps: facts.writers?.length === 1 && gapAtEnd(state) }
}

export function callParts(why: CallReason, state?: DeliveryState, detail?: string, ctx?: CallContext): { what: string; todo: string } {
  const pr = state ? prName(state) : 'the PR'
  switch (why) {
    case 'uncovered': {
      // Only what works now (§17 R3): Adopt needs a commit beyond tip; a turn takes in only its own session's
      // edits made after its last source.
      const what =
        'the working tree has changes no session made or reported (Update from main, the Files view, a terminal, a commit by hand, ' +
        'or a turn that edited files and did not end with changes)'
      const turn = 'if its session made them in turns that did not report changes, its next turn that does takes them in'
      const unmarked = 'no review mark covers it then: you merge it'
      const head = ctx?.head
      if (state && head !== undefined && head !== state.tip.commit)
        return { what, todo: `Adopt takes the clone's history as delivered (${unmarked})${ctx?.turnHelps ? `; or, ${turn}` : ''}. Do not push by hand` }
      if (state && head !== undefined)
        return {
          what,
          todo: `${ctx?.turnHelps ? `${turn}; otherwise commit` : 'no session turn takes them in now: commit'} them yourself (a terminal), then Adopt (${unmarked}). Do not push by hand`
        }
      return { what, todo: `${ctx?.turnHelps ? `${turn}; or ` : ''}Adopt a commit of them (${unmarked}). Do not push by hand` }
    }
    case 'no-commit-text':
      return { what: 'a change has no commit text', todo: 'ask its session to complete again with one' }
    case 'wrong-branch':
      return {
        what: 'the clone is not on its scope branch',
        todo: 'switch it back, then Resume; do not commit on the other branch'
      }
    case 'fix-limit': {
      const of = state?.config?.fixAttempts
      return {
        what: `fixes ran out${state && of !== undefined ? ` (${state.attempts} of ${of})` : ''}`,
        todo: 'Retry gives new attempts, or fix it in a session yourself'
      }
    }
    case 'fix-no-change':
      return state?.noChange?.why === 'ci'
        ? { what: 'the CI fix ended without changes: the session judged the failure not its code', todo: 'Retry reruns the failed jobs once; or Stop' }
        : { what: 'the fix turn ended without changes', todo: 'ask the session again, then Resume; or Stop' }
    case 'external':
      return {
        what: `${pr}'s branch has a commit gurt did not push (the Changes panel's Push, the forge, another clone)`,
        todo: "Retry pushes gurt's tip over it; Adopt takes the clone's history instead. Do not push again by hand"
      }
    case 'ci-timeout':
      return { what: 'checks have been pending for more than 2 h', todo: 'look at the runners on the forge, then Retry' }
    case 'changes-requested':
      return { what: `changes were requested on ${pr}`, todo: 'send the review comments to the executor, then Resume' }
    case 'no-merge-rights':
      return { what: `gurt's token cannot merge ${pr}`, todo: 'merge it on the forge, or give the token the right and Retry' }
    case 'session-gone': {
      const drafted = state?.fixes[state.fixes.length - 1]?.drafted
      return drafted
        ? { what: 'the session that should fix it is gone', todo: 'start the drafted session with the fix' }
        : { what: 'the session that should fix it is gone, and there is no executor to copy', todo: 'start an executor in this scope, then Retry' }
    }
    case 'git-failed':
      return { what: 'a git step failed', todo: 'Retry; if it fails again, Stop and look at the clone' }
    case 'forge-failed':
      return detail && PERMISSION.test(detail)
        ? { what: "the forge refused a call: gurt's token lacks a permission for it", todo: "give it in the token's settings and Retry, or do it on the forge and Resume" }
        : { what: 'a forge call failed', todo: 'Retry; do not push or merge by hand' }
  }
}

/** Why DPM called you, in words: what happened, and what to do. */
export function callText(why: CallReason, state?: DeliveryState, detail?: string, ctx?: CallContext): string {
  const p = callParts(why, state, detail, ctx)
  return `${p.what}${detail ? `: ${detail}` : ''} — ${p.todo}`
}

/** An RPM run's status in a few words: why a writer is not quiet (§16 R7). */
function reviewText(status: RunStatus): string {
  switch (status.phase) {
    case 'check':
      return 'running the check'
    case 'fix-check':
      return `the executor fixes the failed check (try ${status.try} of ${status.of})`
    case 'review':
      return 'reviewing'
    case 'executor':
      return `the executor answers ${plural(status.items, 'finding')}`
    case 'called':
      return `the review waits for you (${status.why}): open its Review tab`
    case 'paused':
      return 'the review is paused: resume it in its Review tab'
    case 'passed':
      return 'the review passed'
    case 'ended':
      return 'the review ended'
  }
}

/**
 * Why the unit is or is not eligible to commit (§4.2), in words: the reason
 * the Approve control and the Delivery block show. `facts` adds who blocks:
 * sessions that require a review while their RPM is off.
 */
export function coverageText(c: Coverage, facts?: Pick<Facts, 'configs' | 'rpmEnabled'> & Partial<Pick<Facts, 'head' | 'writers'>>, state?: DeliveryState, names?: SessionNames): string {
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
      return callText(c.why, state, undefined, state && facts?.head !== undefined ? uncoveredHelp(state, { ...facts, head: facts.head }) : undefined)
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
      return `needs you: ${state.called ? callText(state.called.why, state, state.called.detail, uncoveredHelp(state, facts)) : 'see the journal'}`
    case 'step-running':
      return state.step ? STEP_TEXT[state.step.what](state, state.step.why) : 'working…'
    case 'busy':
      if (state.openFix) {
        const to = state.openFix.drafted ? `the drafted session ${name(state.openFix.to)}` : name(state.openFix.to)
        return `waiting for the ${FIX_WORDS[state.openFix.why]} fix in ${to}`
      }
      // §16 R7: a live review is what keeps the clone busy — say what it does, and when it waits for you.
      if (facts.reviews?.length)
        return `waiting for the review of ${list(facts.reviews.map((r) => `${name(r.session)}: ${reviewText(r.status)}`))}`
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
      return `ready · waiting in the merge queue${state.mergeAsked ? ' (merge asked by you)' : ''}`
    case 'ready': {
      // §16 R7: why gurt does not merge it, and the Merge command (R5).
      const where = pr ? `Merge here, or merge ${prName(state)} on the forge` : 'Merge here, or Merge into main'
      if (state.carried && !state.carried.covered)
        return `ready · it carries changes the previous merge left in the clone, with no review mark, so gurt does not merge it by itself: ${where} (you vouch for it)`
      if (state.unmarked) return `ready · the adopted history has no review mark, so gurt does not merge it by itself: ${where} (you vouch for it)`
      return `ready · auto-merge is off for this delivery: ${where}`
    }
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
      return n.why === 'ci' ? 'CI red → sending a fix to the executor' : 'conflict with the default branch → sending a fix'
    case 'update':
      return 'behind the default branch → updating'
    case 'merge':
      return state.method === 'pr' ? `merging ${prName(state)}` : 'merging into the default branch'
    case 'reset':
      return 'merged → resetting the clone to the merge'
    case 'call':
      return `needs you: ${callText(n.why, state, undefined, uncoveredHelp(state, facts))}`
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
    head: facts.head,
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
