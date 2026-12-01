// The words and the small decisions of dpm/ui (docs/requirements-delivery.md
// §3, §4.1, §12 UI), kept out of the components so the tests can read them:
// the Delivery block's explanations, its problems and the effective-config
// hint, and what the Approve control offers for one delivery.
import { effectiveConfig, type DeliveryView, type DpmConfig } from '../core'

export const INFO = {
  deliver:
    "gurt commits this session's changes once they carry the marks below, pushes them, opens a pull request and watches it. A repo kept by gurt (local) gets no PR: it is merged into its main branch.",
  requires:
    "What a change needs before it is committed. Review: a passed review of the Review tab. Approval: you approve the undelivered diff, in the Diff view or under a passed review. A fix turn changes the tree, so it needs a new approval.",
  pr: 'Open the pull request as a draft. A draft is not merged by gurt and cannot be merged on the forge until it is marked ready there.',
  autoMerge:
    "Merge the PR when its checks are green, one at a time per repository, in the order of the merge queue. Needs at least one mark: nothing is merged that nobody reviewed or approved.",
  fixAttempts: 'Fix messages per delivery (red CI, a conflict) before gurt stops and asks you.'
} as const

/** Under the switch while it is off — what "off" means here. */
export const OFF_HINT =
  "Delivery is off: this session's changes stay in the clone, and a delivery with changes of it waits. Turn it on to change the settings below."

export const FIX_ATTEMPTS = [1, 2, 3, 4, 5] as const

/** Why auto-merge cannot be on (§3, §15.6), or undefined. */
export function autoMergeRefusal(c: DpmConfig): string | undefined {
  return c.requires.review || c.requires.approve ? undefined : 'Auto-merge needs a mark: require a review or your approval first.'
}

/** Why this requirement cannot be turned off now (it is the last mark under auto-merge), or undefined. */
export function requireRefusal(c: DpmConfig, which: 'review' | 'approve'): string | undefined {
  const other = which === 'review' ? c.requires.approve : c.requires.review
  return c.autoMerge && c.requires[which] && !other ? 'Auto-merge needs a mark: turn auto-merge off first.' : undefined
}

/** The folded line under the block's title: «on · review + approval · auto-merge · 3 fixes». */
export function configSummary(c: DpmConfig): string {
  if (!c.deliver) return 'off'
  const marks = [c.requires.review && 'review', c.requires.approve && 'approval'].filter(Boolean).join(' + ') || 'no marks'
  return ['on', marks, c.draft ? 'draft PR' : null, c.autoMerge ? 'auto-merge' : null, `${c.fixAttempts} ${c.fixAttempts === 1 ? 'fix' : 'fixes'}`]
    .filter((x): x is string => !!x)
    .join(' · ')
}

const list = (xs: readonly string[]): string =>
  xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`

/**
 * What is wrong with this session's settings, in words (§3): each line says
 * why and what to do.
 *
 * - `rpmEnabled`: the session's review switch (undefined while unknown);
 * - `writeRepos`: the repos it mounts for write;
 * - `blockedIn`: repos whose open delivery waits because this session does not deliver (`blocked-by-session`).
 */
export function configProblems(p: {
  config: DpmConfig
  rpmEnabled: boolean | undefined
  writeRepos: readonly string[]
  blockedIn: readonly string[]
}): string[] {
  const { config: c } = p
  const out: string[] = []
  if (c.deliver && !p.writeRepos.length) out.push('No repository is mounted for write: this session has nothing to deliver.')
  if (c.deliver && c.requires.review && p.rpmEnabled === false)
    out.push(
      'Review is off for this session, so its changes wait for a review that never comes. Turn review on in the Review tab, or stop requiring one.'
    )
  if (!c.deliver && p.blockedIn.length)
    out.push(
      `The delivery of ${list(p.blockedIn)} has changes of this session and waits for it: turn Deliver on, or redo the change in a delivering session.`
    )
  if (c.autoMerge && autoMergeRefusal(c)) out.push(autoMergeRefusal(c)!)
  return out
}

/** Another session writing the same repos (§3: the strictest config wins). */
export interface PeerConfig {
  title: string
  config: DpmConfig
  /** The repos it shares with this session. */
  repos: string[]
}

/** The hint for one repo group: who else writes it, and where the strictest settings differ. */
export interface EffectiveHint {
  repos: string[]
  text: string
  differs: string[]
}

/**
 * The effective-config hint (§3), per repo: a delivery is one repo's, so it
 * takes the strictest settings of the sessions writing *that* repo, never a
 * fold across repos. Repos with the same other writers share one line. A repo
 * no other executor writes gets none.
 */
export function effectiveHints(own: DpmConfig, peers: readonly PeerConfig[], repos: readonly string[]): EffectiveHint[] {
  const groups = new Map<string, { repos: string[]; peers: PeerConfig[] }>()
  for (const repo of [...repos].sort()) {
    const writers = peers.filter((p) => p.repos.includes(repo))
    if (!writers.length) continue
    const key = JSON.stringify(writers.map((p) => peers.indexOf(p)))
    const g = groups.get(key) ?? { repos: [], peers: writers }
    g.repos.push(repo)
    groups.set(key, g)
  }
  return [...groups.values()].map((g) => hintFor(own, g.peers, g.repos))
}

function hintFor(own: DpmConfig, peers: readonly PeerConfig[], repos: string[]): EffectiveHint {
  const eff = effectiveConfig([own, ...peers.map((p) => p.config)])
  const by = (pick: (c: DpmConfig) => boolean): string => {
    const names = peers.filter((p) => pick(p.config)).map((p) => p.title)
    return names.length ? ` (${list(names)})` : ''
  }
  const differs: string[] = []
  if (own.deliver && !eff.deliver) differs.push(`not delivered${by((c) => !c.deliver)}`)
  if (!own.requires.review && eff.requires.review) differs.push(`review required${by((c) => c.requires.review)}`)
  if (!own.requires.approve && eff.requires.approve) differs.push(`approval required${by((c) => c.requires.approve)}`)
  if (!own.draft && eff.draft) differs.push(`draft PR${by((c) => c.draft)}`)
  if (own.autoMerge && !eff.autoMerge) differs.push(`no auto-merge${by((c) => !c.autoMerge)}`)
  if (eff.fixAttempts < own.fixAttempts) differs.push(`${eff.fixAttempts} ${eff.fixAttempts === 1 ? 'fix' : 'fixes'}${by((c) => c.fixAttempts === eff.fixAttempts)}`)
  const who = `${list(peers.map((p) => p.title))} also ${peers.length === 1 ? 'writes' : 'write'} ${list(repos)}`
  const there = repos.length === 1 ? 'A delivery of it' : 'A delivery of each'
  return {
    repos,
    text: differs.length
      ? `${who}. ${there} with changes of several sessions takes the strictest settings: ${differs.join(', ')}.`
      : `${who}. ${there} with changes of several sessions takes the strictest settings; here they are the same as these.`,
    differs
  }
}

/** What the Approve control offers for one delivery (§4.1, §12 UI). */
export interface ApproveState {
  /** There is something to approve or withdraw: an open delivery with undelivered content. */
  shown: boolean
  /** The button: approve the diff, withdraw the approval, or none. */
  action: 'approve' | 'withdraw' | undefined
  /** Why Approve is not offered now (a session is working, …), for a disabled button. */
  blocked?: string
  /** The coverage reason (or the status line) beside it. */
  reason: string
}

export function approveState(v: DeliveryView | undefined): ApproveState {
  if (!v || v.state.ended || !v.undelivered) return { shown: false, action: undefined, reason: v?.status.text ?? '' }
  const reason = v.coverageText ?? v.status.text
  if (v.approvalHolds) return { shown: true, action: 'withdraw', reason: `approved · ${reason}` }
  if (v.canApprove) return { shown: true, action: 'approve', reason }
  // Open and undelivered but not approvable: only "not quiet" is left (§4.1).
  return { shown: true, action: 'approve', blocked: 'A session is working on this repository: approve once it is done.', reason }
}
