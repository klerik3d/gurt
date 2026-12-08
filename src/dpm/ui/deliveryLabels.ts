// The small decisions of the Delivery views (docs/requirements-delivery.md §12
// UI, T14), kept out of the components so the tests can read them: the tone
// of a status, the scope's badge in the sidebar, which commands a delivery
// offers, the journal timeline in words, and the rows of a repo's merge queue.
import { callText, type CallReason, type DeliveryState, type EndReason, type DeliveryStatus, type DpmCommand, type Entry, type QueueView, type UnitView } from '../core'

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
 * is stuck on you, red when a git or forge step failed, green while it works
 * (blinking) or once merged (ring), blue while it waits its turn (checks, the
 * queue, a review), a faint ring when there is nothing to do or it is over.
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
      return mark('green', 'working', { pulse: true })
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

/** The scope's badge in the sidebar row: the most urgent of its open deliveries, with every repo's line as the title. */
export interface ScopeBadge extends StatusMark {
  title: string
}

export function scopeBadge(units: readonly UnitView[]): ScopeBadge | undefined {
  const open = units.filter((u) => u.open)
  if (!open.length) return undefined
  const marks = open
    .map((u) => ({ u, m: statusMark(u.status, u) }))
    .sort((a, b) => URGENCY[a.m.tone] - URGENCY[b.m.tone] || Number(b.m.pulse) - Number(a.m.pulse) || a.u.repo.localeCompare(b.u.repo))
  const top = marks[0]!
  return {
    ...top.m,
    short: open.length > 1 ? `${top.m.short} +${open.length - 1}` : top.m.short,
    title: marks.map(({ u }) => `delivery · ${u.repo}: ${u.status.text}`).join('\n')
  }
}

/** Every open delivery of a workspace by scope (the sidebar's badges, from one `dpmQueue`). */
export function openByScope(q: QueueView | undefined): Map<string, UnitView[]> {
  const out = new Map<string, UnitView[]>()
  for (const u of q?.open ?? []) out.set(u.task, [...(out.get(u.task) ?? []), u])
  return out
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
 * `Dpm.command` (T8): Pause or Resume, Retry while it waits for you, Adopt
 * (not while a step runs), Stop. An ended delivery offers none.
 */
export function commandsFor(state: DeliveryState): CommandOffer[] {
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
  out.push({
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
        return `clone reset to ${short(e.commit)}`
      case 'fail':
        return `step ${e.step} failed (${e.reason})${e.detail ? `: ${e.detail}` : ''}`
      case 'call':
        return `needs you: ${callText(e.why)}${e.detail ? ` — ${e.detail}` : ''}`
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
