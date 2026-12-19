// "What next" (docs/requirements-delivery.md §10): decided at a step boundary
// from the fold and the facts of now; the first rule that matches wins.
//
//   1. ended / paused / called / step-running → wait (called: not once merged, §16 R4).
//   2. merged (by DPM, on the forge, or by you into the local default) →
//      reset, then end merged. Closed → end closed. Head moved → call external.
//   3. An open fix → wait busy; answered without changes → call fix-no-change.
//   4. pr: tip not pushed, or a forced push asked for → push.
//   5. pr: pushed, no PR → open-pr.
//   6. Working tree ≠ tip tree → coverage (§4.2): commit, wait or call.
//   7. pr: the last poll's checks, mergeability and review. Red is a fix at
//      once (§16 R1): a rerun only on your Retry after a fix without changes.
//   8. local: committed → queue / merge / update, or ready.
import { coverage } from './coverage'
import { defaultDpmConfig } from './config'
import type { DeliveryState, Facts, Next } from './model'

/** Checks pending this long after the last push (or your retry) call you (§5.3). */
export const CI_TIMEOUT_MS = 2 * 60 * 60 * 1000

/** Tip carries something of this delivery's: DPM's commits, or adopted history. */
function hasContent(state: DeliveryState): boolean {
  return state.commits.length > 0 || state.adopted
}

export function next(state: DeliveryState, facts: Facts): Next {
  // 1.
  if (state.ended) return { do: 'wait', why: 'ended' }
  if (state.paused) return { do: 'wait', why: 'paused' }
  const pr = state.method === 'pr'
  const f = pr ? state.facts : undefined
  const config = state.config ?? defaultDpmConfig()
  const merged = state.merged !== undefined || f?.state === 'merged' || (!pr && hasContent(state) && facts.local?.merged === true)
  // §16 R4: a merged delivery is over whatever it called you for — the call is moot, nothing waits on you.
  if (state.called && !merged) return { do: 'wait', why: 'called' }
  if (state.step) return { do: 'wait', why: 'step-running' }

  // 2.
  if (merged) return state.reset === undefined ? { do: 'reset' } : { do: 'end', why: 'merged' }
  if (f?.state === 'closed') return { do: 'end', why: 'closed' }
  if (f && state.pushed && f.head !== state.pushed.sha) return state.force ? { do: 'push' } : { do: 'call', why: 'external' }

  // 3.
  if (state.openFix) return { do: 'wait', why: 'busy' }
  if (state.noChange) return { do: 'call', why: 'fix-no-change' }

  // 4., 5.
  // `force` (adopt, retry on external) always pushes once: the remote may hold
  // anything, and a push of a sha it already has is a no-op that clears it.
  if (pr && hasContent(state) && (state.force || state.tip.commit !== state.pushed?.sha)) return { do: 'push' }
  if (pr && state.pushed && !state.pr) return { do: 'open-pr' }

  // 6.
  if (facts.tree !== state.tip.tree) {
    const c = coverage(state, facts)
    if (c.ok) return { do: 'commit', chain: c.chain, config: c.config, ...(c.onto && { onto: c.onto }) }
    if (c.why === 'uncovered' || c.why === 'no-commit-text') return { do: 'call', why: c.why }
    return { do: 'wait', why: c.why }
  }

  if (!hasContent(state)) return { do: 'wait', why: 'nothing' }
  const atLimit = state.attempts >= config.fixAttempts
  const fix = (why: 'ci' | 'conflict'): Next => (atLimit ? { do: 'call', why: 'fix-limit' } : { do: 'fix', why })
  const queue = (behind: boolean): Next => {
    // Nothing is merged without a mark (§3): adopted content has none, whatever the snapshot says.
    // …unless you asked to merge it (§16 R5).
    if ((!config.autoMerge || state.unmarked) && !state.mergeAsked) return { do: 'wait', why: 'ready' }
    if (!facts.queueHead) return { do: 'wait', why: 'queue' }
    return behind ? { do: 'update' } : { do: 'merge' }
  }

  // 8.
  if (!pr) {
    if (state.updateConflict) return fix('conflict')
    return queue(facts.local?.behind === true)
  }

  // 7.
  if (!f) return { do: 'wait', why: 'checks' } // no poll of this head yet
  if (f.checks === 'pending') {
    const from = Math.max(...[state.pushed?.at, state.retried].map((t) => (t ? Date.parse(t) : NaN)).filter((t) => !Number.isNaN(t)), 0)
    return facts.now - from > CI_TIMEOUT_MS ? { do: 'call', why: 'ci-timeout' } : { do: 'wait', why: 'checks' }
  }
  if (f.mergeable === 'conflict' || state.updateConflict) return fix('conflict')
  // §16 R1: red is a fix — a rerun only when you asked for one of this head (Retry after a fix without changes).
  if (f.checks === 'red') return state.rerunFor === f.head && state.reruns[f.head] === undefined ? { do: 'rerun' } : fix('ci')
  if (f.review === 'changes') return { do: 'call', why: 'changes-requested' }
  // No checks at all count as green: there is nothing to wait for.
  if (f.mergeable === 'behind' || f.mergeable === 'clean') return queue(f.mergeable === 'behind')
  if (f.mergeable === 'blocked') return { do: 'wait', why: 'blocked' }
  // 'unknown': the forge is still computing mergeability.
  return { do: 'wait', why: 'checks' }
}
