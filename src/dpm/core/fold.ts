// The fold (docs/requirements-delivery.md §10): one delivery's state from its
// journal and nothing else.
//
// - A result entry (`committed`, `pushed`, `pr`, `rerun`, `fix`, `updated`,
//   `merged`, `reset`, `fail`) closes the running step of its number.
// - `facts` is the last poll *since the last push or rerun*: `pushed`, a
//   forge `updated`, `rerun` and a refused merge (`fail refused`, T11) drop
//   it, so a head's checks are judged only by a poll that came after them —
//   never the old head's, and never the red result that asked for the rerun
//   (§5.3, §5.4 "still red after that").
// - `force` is set only for the `pr` method (no push otherwise).
// - Your command clears `called`; a new source clears the calls a source can
//   answer (`uncovered`, `no-commit-text`, `fix-no-change`; §4.2).
// - The approval holds only while the working tree equals its tree (§4.1). The
//   fold drops it at a source of another tree, and whenever tip moves; the
//   engine journals `unapprove` when it sees the tree move outside a session.
import type { DeliveryState, Entry, Fix, PrFacts } from './model'

/** The same PR facts, field by field (`failed` in order). */
function samePrFacts(a: PrFacts, b: PrFacts): boolean {
  return a.state === b.state && a.head === b.head && a.mergeable === b.mergeable && a.checks === b.checks &&
    a.review === b.review && a.mergeCommit === b.mergeCommit && a.failed.length === b.failed.length &&
    a.failed.every((f, i) => f.name === b.failed[i]?.name && f.run === b.failed[i]?.run)
}

/**
 * Whether a poll's facts are journaled (§5.3: only when they change). The
 * change is measured against the fold's `facts`, never the last `poll` entry:
 * after a push, a forge update or a rerun there are no facts, so the first
 * poll after it is always journaled — even when it reads the same as the poll
 * before (a rerun that fails the same way).
 */
export function pollChanged(state: DeliveryState, facts: PrFacts): boolean {
  return !state.facts || !samePrFacts(state.facts, facts)
}

export function fold(journal: readonly Entry[]): DeliveryState {
  const first = journal[0]
  if (!first || first.kind !== 'start') throw new Error('dpm: a journal begins with a start entry')
  const state: DeliveryState = {
    ws: first.ws,
    task: first.task,
    repo: first.repo,
    n: first.n,
    method: first.method,
    delivered: { ...first.delivered },
    sources: [],
    commits: [],
    tip: { ...first.delivered },
    reruns: {},
    fixes: [],
    lastStep: 0,
    paused: false,
    used: [],
    adopted: false,
    force: false,
    attempts: 0,
    updateConflict: false,
    unmarked: false
  }
  for (const e of journal.slice(1)) apply(state, e)
  return state
}

/** Tip moved: what was bound to the old one goes. */
function newTip(state: DeliveryState, commit: string, tree: string): void {
  state.tip = { commit, tree }
  state.updateConflict = false
  delete state.onto
  if (state.approval && state.approval.tree !== tree) delete state.approval
}

function apply(state: DeliveryState, e: Entry): void {
  /** A result entry closes the running step it belongs to. */
  const settle = (step: number): void => {
    if (state.step?.step === step) delete state.step
  }

  switch (e.kind) {
    case 'start':
      break
    case 'source':
      state.sources.push(e.source)
      if (state.approval && state.approval.tree !== e.source.tree) delete state.approval
      delete state.noChange
      if (state.called && ['uncovered', 'no-commit-text', 'fix-no-change'].includes(state.called.why)) delete state.called
      break
    case 'approve':
      state.approval = { head: e.head, tree: e.tree }
      break
    case 'unapprove':
      delete state.approval
      break
    case 'step':
      state.lastStep = Math.max(state.lastStep, e.step)
      state.step = {
        step: e.step, what: e.what, key: e.key,
        ...(e.chain !== undefined && { chain: [...e.chain] }),
        ...(e.why !== undefined && { why: e.why })
      }
      break
    case 'committed': {
      const chain = state.step?.step === e.step ? state.step.chain : undefined
      settle(e.step)
      for (const c of e.commits) state.commits.push({ ...c, step: e.step })
      for (const id of [...(chain ?? []), ...e.commits.map((c) => c.source)]) if (!state.used.includes(id)) state.used.push(id)
      state.config = e.config
      const last = e.commits[e.commits.length - 1]
      if (last) newTip(state, last.sha, last.tree)
      break
    }
    case 'pushed':
      settle(e.step)
      state.pushed = { sha: e.sha, at: e.at }
      state.force = false
      delete state.facts
      break
    case 'pr':
      settle(e.step)
      state.pr = { number: e.number, url: e.url }
      break
    case 'poll':
      state.facts = e.facts
      break
    case 'rerun':
      settle(e.step)
      state.reruns[e.head] = [...e.runs]
      delete state.facts
      break
    case 'fix': {
      settle(e.step)
      const fix: Fix = {
        step: e.step, why: e.why, to: e.to, key: e.key, attempt: e.attempt,
        ...(e.drafted && { drafted: true as const }),
        ...(e.onto !== undefined && { onto: { ...e.onto } })
      }
      state.fixes.push(fix)
      state.openFix = fix
      state.attempts += 1
      delete state.noChange
      if (e.why === 'conflict') {
        state.updateConflict = false
        if (e.onto) state.onto = { ...e.onto }
      }
      break
    }
    case 'answer': {
      const i = state.fixes.findIndex((f) => f.key === e.key)
      const f = state.fixes[i]
      if (!f || f.answer !== undefined) break
      const answered: Fix = { ...f, answer: e.outcome }
      state.fixes[i] = answered
      if (state.openFix?.key === e.key) delete state.openFix
      if (e.outcome !== 'changes') state.noChange = answered
      break
    }
    case 'updated':
      settle(e.step)
      newTip(state, e.sha, e.tree)
      // A forge update moved the PR's head: that is the remote branch now.
      if (state.method === 'pr') {
        state.pushed = { sha: e.sha, at: e.at }
        delete state.facts
      }
      break
    case 'merged':
      settle(e.step)
      state.merged = e.sha
      break
    case 'reset':
      settle(e.step)
      state.reset = e.commit
      break
    case 'fail':
      if (e.reason === 'conflict') state.updateConflict = true
      // A refused merge (T11): the facts it was decided on are not trusted any more; the next poll decides.
      if (e.reason === 'refused' && state.method === 'pr') delete state.facts
      // tree-moved, not-quiet, interrupted: `next` decides again; git and forge
      // failures are followed by the engine's `call`.
      settle(e.step)
      break
    case 'call':
      state.called = { why: e.why, ...(e.detail !== undefined && { detail: e.detail }) }
      break
    case 'command': {
      const wasExternal = state.called?.why === 'external'
      delete state.called
      delete state.noChange
      if (e.cmd === 'pause') state.paused = true
      else if (e.cmd === 'resume') state.paused = false
      else if (e.cmd === 'retry') {
        state.attempts = 0
        state.retried = e.at
        if (wasExternal && state.method === 'pr') state.force = true
      } else if (e.cmd === 'adopt' && e.adopt) {
        state.delivered = { ...e.adopt }
        state.adopted = true
        state.force = state.method === 'pr'
        // Your history carries content no mark covers, unless it is tip's tree already.
        if (e.adopt.tree !== state.tip.tree) state.unmarked = true
        newTip(state, e.adopt.commit, e.adopt.tree)
      }
      // 'stop': the engine interrupts the step and writes `end stopped`.
      break
    }
    case 'end':
      delete state.step
      state.ended = e.why
      break
  }
}
