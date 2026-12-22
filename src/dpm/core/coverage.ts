// Eligibility to commit (docs/requirements-delivery.md §4.2), pure. Exported
// on its own for the UI ("why not yet"); `next` rule 6 asks it.
//
// The chain: sources s₁…sₖ in journal order, none already committed, with
// s₁.baseTree ∈ {tip.tree, onto.tree}, sᵢ₊₁.baseTree = sᵢ.tree and sₖ.tree =
// the working tree. Trees are compared, not commits. The search walks back
// from the latest source that ends at the working tree, taking at each link
// the latest source that fits (and backing off only when that one leads
// nowhere): the chain with the latest sources.
//
// `requires.review` is folded over the chain's own sessions, so it is judged
// per candidate chain: a chain is valid unless one of its sessions requires
// review and one of its sources is a turn. The same walk keeps, for each link,
// what the part found so far implies (review required? a turn in it?): a part
// that is already invalid is not extended (adding sources only adds sessions
// and turns), and the walk from a link is memoized per that pair, which is
// all the rest of the search depends on. The first valid chain in "latest"
// order wins. No valid chain, but one when turns may count → `needs-review`.
import { effectiveConfig, defaultDpmConfig } from './config'
import type { CommitTree, Coverage, DeliveryState, DpmConfig, Facts, Source } from './model'

/** What the part of a chain found so far implies. */
interface Acc {
  review: boolean
  turn: boolean
}

/**
 * The latest chain of `sources` (indices, in order) from one of `starts` to
 * `to`. With `needsReview`, only chains whose sessions require no review, or
 * whose sources are all marks.
 */
function latestChain(
  sources: readonly Source[], starts: readonly string[], to: string,
  needsReview?: (session: string) => boolean
): number[] | undefined {
  const memo = new Map<string, number[] | null>()
  /** `acc` extended by sources[i], or null when the chain can no longer be valid. */
  const add = (acc: Acc, s: Source): Acc | null => {
    if (!needsReview) return acc
    const next = { review: acc.review || needsReview(s.session), turn: acc.turn || s.kind !== 'mark' }
    return next.review && next.turn ? null : next
  }
  /** The chain that ends with sources[i], given what the sources after it imply; or null. */
  const ending = (i: number, after: Acc): number[] | null => {
    const s = sources[i]
    const acc = s ? add(after, s) : null
    if (!s || !acc) return null
    const key = `${i}:${+acc.review}:${+acc.turn}`
    const known = memo.get(key)
    if (known !== undefined) return known
    let found: number[] | null = null
    if (starts.includes(s.baseTree)) found = [i]
    else {
      for (let j = i - 1; j >= 0 && !found; j--) {
        if (sources[j]?.tree !== s.baseTree) continue
        const before = ending(j, acc)
        if (before) found = [...before, i]
      }
    }
    memo.set(key, found)
    return found
  }
  for (let i = sources.length - 1; i >= 0; i--) {
    if (sources[i]?.tree !== to) continue
    const c = ending(i, { review: false, turn: false })
    if (c) return c
  }
  return undefined
}

/** The effective config of a chain: folded over its sources' sessions (§3). A session DPM has no config for counts as the defaults. */
export function chainConfig(chain: readonly Source[], configs: Facts['configs']): DpmConfig {
  const sessions = [...new Set(chain.map((s) => s.session))]
  return effectiveConfig(sessions.map((id) => configs[id] ?? defaultDpmConfig()))
}

/**
 * §17 R3: the sources not used yet reach their last one from where a chain may start, so what no source
 * covers comes after them all (or there is no such source). Only then can a session's next turn with changes
 * take that part in: its run or turn source starts after the session's last source, never before it.
 */
export function gapAtEnd(state: DeliveryState): boolean {
  const open = state.sources.filter((s) => !state.used.includes(s.id))
  const reach = new Set([state.tip.tree, ...(state.onto ? [state.onto.tree] : []), ...(state.carried ? [state.carried.tree] : [])])
  for (const s of open) if (reach.has(s.baseTree)) reach.add(s.tree)
  const last = open[open.length - 1]
  return !last || reach.has(last.tree)
}

export function coverage(state: DeliveryState, facts: Facts): Coverage {
  // 1. quiet
  if (!facts.quiet) return { ok: false, why: 'busy' }
  // 2. something undelivered
  if (facts.tree === state.tip.tree) return { ok: false, why: 'nothing' }

  // 3. the chain
  const open = state.sources.filter((s) => !state.used.includes(s.id))
  // §16 R8: also what the previous delivery's merge left in the clone (unreviewed: the delivery is unmarked).
  const starts = [state.tip.tree, ...(state.onto ? [state.onto.tree] : []), ...(state.carried ? [state.carried.tree] : [])]
  const pick = (needsReview?: (session: string) => boolean): Source[] | undefined =>
    latestChain(open, starts, facts.tree, needsReview)?.map((i) => open[i] as Source)

  const needsReview = (id: string): boolean => (facts.configs[id] ?? defaultDpmConfig()).requires.review
  const chain = pick(needsReview)
  if (!chain) return { ok: false, why: pick() ? 'needs-review' : 'uncovered' }
  const config = chainConfig(chain, facts.configs)

  // 4. approved
  if (config.requires.approve && state.approval?.tree !== facts.tree) return { ok: false, why: 'needs-approval' }
  // 5. every session delivers
  if (!config.deliver) {
    const sessions = [...new Set(chain.map((s) => s.session))].filter((id) => !(facts.configs[id]?.deliver ?? false))
    return { ok: false, why: 'blocked-by-session', sessions }
  }
  // 6. commit texts
  if (chain.some((s) => !s.commit?.subject.trim())) return { ok: false, why: 'no-commit-text' }

  const head = chain[0] as Source
  const onto: CommitTree | undefined = state.onto && head.baseTree === state.onto.tree ? { ...state.onto } : undefined
  return { ok: true, chain: chain.map((s) => s.id), config, ...(onto && { onto }) }
}
