// Words of the Review tab (t2v3 B, t3v2 §3.2): the status line, the state
// labels, the history lines. Pure functions over the view types.
import {
  CHECK_RED_LIMIT,
  elapsed,
  queueText,
  type Entry,
  type FindingState,
  type RanOn,
  type HistoryItem,
  type Owner,
  type RpmCommand,
  type RpmFinding,
  type ReviewMark,
  type RpmState,
  type RunBase,
  type Severity
} from '../core'

export const SEVERITIES: Severity[] = ['blocker', 'major', 'minor', 'nit']

export const STATE_LABEL: Record<FindingState, string> = {
  open: 'to do',
  must: 'must do',
  defer: 'defer',
  fixed: 'fixed',
  contested: 'contested',
  documented: 'documented',
  disputed: 'disputed',
  cant: "can't",
  closed: 'closed',
  rejected: 'rejected',
  deferred: 'deferred'
}

/** Whose move a state waits for, as a CSS tone (the only colour in the table). */
export const OWNER_TONE: Record<Owner, string> = {
  you: 'rpm-st-you',
  executor: 'rpm-st-ex',
  reviewer: 'rpm-st-rv',
  none: 'rpm-st-off'
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

export type StatusButton = 'pause' | 'resume' | 'continue' | 'skip-check' | 'rebase' | 'stop'

/** What each status button sends (`rpmCommand`). Continue on a call is
 *  `resume`: rpm/main accepts it on a paused or a called run, and like any
 *  entry of yours it lifts the call (t3v2 §6.3, §12). */
export const STATUS_BUTTON: Record<StatusButton, { label: string; cmd: RpmCommand }> = {
  pause: { label: 'Pause', cmd: 'pause' },
  resume: { label: 'Resume', cmd: 'resume' },
  continue: { label: 'Continue', cmd: 'resume' },
  'skip-check': { label: 'Skip check', cmd: 'skip-check' },
  rebase: { label: 'Re-base', cmd: 'rebase' },
  stop: { label: 'Stop', cmd: 'stop' }
}

export interface StatusLine {
  text: string
  /** The check output can be opened on the spot (t2v3 D, "output"). */
  output?: boolean
  /** "marked N files" (t2v3 B, Passed). */
  marked?: number
  /** A hold after a review (requirements-rpm-review-entry §9.2): Copy as markdown, and Publish when the run has a PR. */
  held?: true
  buttons: StatusButton[]
}

/** The status line of t2v3 B, from `RunStatus` one to one (t3v2 §3.2). Reads
 *  only the status and `live`, so the scope row's tooltip (`RpmBrief`) can
 *  speak the same words. */
export function statusLine(s: Pick<RpmState, 'status' | 'live'>): StatusLine {
  const st = s.status
  const running: StatusButton[] = s.live ? ['pause', 'stop'] : []
  switch (st.phase) {
    case 'check': {
      const buttons: StatusButton[] = s.live ? ['skip-check', 'pause', 'stop'] : []
      const c = st.check
      // Waiting for the machine (docs/requirements-docker-resources.md): Pause leaves the queue too.
      if (c?.state === 'waiting' && c.wait) return { text: `Check waits for resources · ${queueText(c.wait)}`, buttons }
      if (c?.state === 'waiting') return { text: 'Check starting', buttons }
      // The command itself is in the block under the line: it is often long.
      if (c?.current) return { text: `Running check · ${c.current.repo}`, buttons }
      return { text: `Running check${st.repos.length ? ` · ${st.repos.join(', ')}` : ''}`, buttons }
    }
    case 'review': {
      const who = `Reviewer R${st.review}`
      if (st.waitingPlan) return { text: `${who} waits for its plan limit · ${clock(st.waitingPlan)}`, buttons: running }
      if (!st.full) return { text: `${who} is checking ${plural(st.items, 'finding')}`, buttons: running }
      return {
        text: st.items ? `${who} is reviewing the change and checking ${plural(st.items, 'finding')}` : `${who} is reviewing the change`,
        buttons: running
      }
    }
    case 'executor':
      return { text: st.items ? `Executor is fixing ${plural(st.items, 'finding')}` : 'Executor is working', buttons: running }
    case 'fix-check':
      return { text: `Executor is fixing the check · try ${st.try} of ${st.of}`, buttons: running }
    case 'paused':
      return { text: 'Paused', buttons: s.live ? ['resume', 'stop'] : [] }
    case 'passed':
      return { text: 'Passed', marked: st.files, buttons: [] }
    case 'ended':
      return { text: ENDED[st.why], buttons: [] }
    case 'called': {
      const go: StatusButton[] = s.live ? ['continue', 'stop'] : []
      // A red or broken check: go on to the review without it.
      const skip: StatusButton[] = s.live ? ['continue', 'skip-check', 'stop'] : []
      switch (st.why) {
        case 'findings':
          return { text: `Waiting for you · ${plural(st.items.length, 'finding')}`, buttons: s.live ? ['stop'] : [] }
        case 'budget':
          return { text: `Waiting for you · ${plural(st.reviewsSinceYou, 'review')} without you`, buttons: go }
        case 'idle-executor':
          return { text: 'Waiting for you · the executor changed nothing', buttons: go }
        case 'check-red':
          return { text: `Stopped · check failed ${CHECK_RED_LIMIT} times in a row`, output: true, buttons: skip }
        case 'check-unchanged':
          return { text: 'Stopped · check fails and the code did not change', output: true, buttons: skip }
        case 'executor-failed':
          return { text: 'Waiting for you · executor failed', buttons: go }
        case 'executor-blocked':
          return { text: 'Waiting for you · executor is blocked', buttons: go }
        case 'reviewer-failed':
          return { text: 'Waiting for you · reviewer failed', buttons: go }
        case 'check-error':
          return { text: 'Waiting for you · check could not run', output: true, buttons: skip }
        case 'review-held': {
          const r = `Review R${st.review ?? '?'}`
          const red = st.lastCheck && !st.lastCheck.ok
          return {
            text: st.items.length ? `${r} ready · ${plural(st.items.length, 'finding')} for the executor` : `${r} clean`,
            ...(red && { output: true }),
            held: true,
            buttons: go
          }
        }
        case 'base-moved':
          // A rebase dropped the base (requirements-rpm-review-entry §11): Continue would only call again.
          return { text: "Waiting for you · the base is no longer in the branch's history", buttons: s.live ? ['rebase', 'stop'] : [] }
      }
    }
  }
}

const ENDED: Record<'stopped' | 'disabled' | 'deleted' | 'archived', string> = {
  stopped: 'Stopped',
  disabled: 'Ended · review turned off',
  deleted: 'Ended · executor deleted',
  archived: 'Ended · archived'
}

/** `HH:MM` of an ISO time. */
export function clock(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** "reviewer R2", "executor", "you"… */
export function actorLabel(by: HistoryItem['by'], review?: number): string {
  return by === 'reviewer' && review !== undefined ? `reviewer R${review}` : by
}

/** "created", "to do → contested", "major → minor", "fixed — ignored". */
export function historyMove(h: HistoryItem, first: boolean): string {
  if (h.severity) return `${h.severity.from} → ${h.severity.to}`
  if (h.ignored) return `${h.to ? STATE_LABEL[h.to] : 'move'} — ignored`
  if (first && !h.from) return 'created'
  if (h.from && h.to) return `${STATE_LABEL[h.from]} → ${STATE_LABEL[h.to]}`
  return h.to ? STATE_LABEL[h.to] : ''
}

const ids = (xs: readonly string[] | undefined): string => (xs?.length ? ` ${xs.join(' ')}` : '')

/** " · Codex · gpt-5.5 · high" — what a review or a turn ran on, when the journal has it. */
function ranText(ran: RanOn | undefined, agentName: (id: string) => string): string {
  return ran ? ['', agentName(ran.agent), ran.model, ran.effort].filter((x) => x !== undefined).join(' · ') : ''
}

/** One line of Review → History (t3v2 §10.1: one line per journal entry). `agentName`
 *  names a client by its id (the app's label). */
export function entryLine(e: Entry, review?: number, agentName: (id: string) => string = (id) => id): string {
  switch (e.kind) {
    case 'start':
      return `run ${e.run} started`
    case 'step':
      if (e.what === 'check') return 'check started'
      if (e.what === 'review') return `review started · ${e.full ? 'full' : 'verify only'}${ids(e.items)}`
      return e.rule === '3в' ? 'executor asked to fix the check' : `executor asked to fix${ids(e.items)}`
    case 'check': {
      const red = e.runs.filter((r) => r.code !== 0).map((r) => `${r.command} (${r.repo})`)
      if (e.skipped) return 'check skipped by you'
      const took = e.runs.reduce((n, r) => n + r.ms, 0)
      const waited = e.runs.reduce((n, r) => n + (r.waitedMs ?? 0), 0)
      const times = ` · took ${elapsed(took)}${waited >= 1000 ? ` · waited ${elapsed(waited)} for resources` : ''}`
      return (e.ok ? 'check passed' : `check failed · ${red.join(', ')}`) + times
    }
    case 'review': {
      const verify = e.verify.map((v) => `${v.id} ${v.accept ? 'yes' : 'no'}`).join(' ')
      const found = e.findings.map((f) => f.id).join(' ')
      return [`R${review ?? '?'}`, verify, found && `new ${found}`].filter(Boolean).join(' · ') + ranText(e.ran, agentName)
    }
    case 'turn':
      if (e.origin === 'user') return `your message to the executor${ranText(e.ran, agentName)}`
      return `executor ${e.outcome}${e.replies.length ? ` · ${e.replies.map((r) => `${r.id} ${STATE_LABEL[r.act]}`).join(' ')}` : ''}${ranText(e.ran, agentName)}`
    case 'fail':
      return `${e.reason} · ${e.detail}`
    case 'verdict':
      return `${e.id} → ${e.to === 'must' ? 'must do' : e.to}`
    case 'severity':
      return `${e.id} severity → ${e.to}`
    case 'note':
      return `note · ${e.text}`
    case 'config': {
      const { reviewer: r, ...rest } = e.patch
      const parts = Object.entries(rest).map(([k, v]) => `${k} ${String(v)}`)
      if (r) parts.unshift(`reviewer ${[r.agent ? agentName(r.agent) : 'none', ...Object.values(r.options).map(String)].join(' · ')}`)
      return `settings · ${parts.join(', ')}`
    }
    case 'command':
      return e.cmd
    case 'call':
      return e.why === 'review-held' ? 'held after the review' : `you are called · ${e.why}`
    case 'base':
      return `re-based · against ${basesText(e.base, true)}`
    case 'import':
      return e.findings.length ? `imported from the PR review · ${e.findings.map((f) => f.id).join(' ')}` : `nothing imported from the PR review${e.comment ? ` · ${e.comment}` : ''}`
    case 'publish':
      return `publish to the PR · ${e.findings.length ? e.findings.join(' ') : 'no findings'}`
    case 'published':
      if (e.unknown) return 'publish result unknown'
      if (e.error) return `publish failed · ${e.error}`
      return `published · ${e.inline} inline, ${e.inBody} in the body${e.url ? ` · ${e.url}` : ''}`
    case 'mark':
      return `passed · marked ${plural(e.mark.repos.reduce((n, r) => n + r.files.length, 0), 'file')}`
    case 'end':
      return `ended · ${e.why}`
  }
}

/** «origin/main», or «origin/main @ abc1234» with `commits`; one per repo when they differ. */
function basesText(base: readonly RunBase[], commits = false): string {
  const one = (b: RunBase): string =>
    b.from === 'empty' ? 'an empty repository' : `${b.ref ?? b.commit.slice(0, 7)}${commits && b.ref ? ` @ ${b.commit.slice(0, 7)}` : ''}`
  const all = [...new Set(base.map(one))]
  return all.length === 1 ? (all[0] ?? '') : base.map((b) => `${b.repo}: ${one(b)}`).join(', ')
}

/** The run's entry point, read-only (requirements-rpm-review-entry §9.3), from its `start` alone: "Started as a
 *  review of feature/x against origin/main · PR #123". Undefined for a run a turn opened. */
export function startedAs(journal: readonly Entry[]): string | undefined {
  const s = journal[0]
  if (s?.kind !== 'start' || s.origin !== 'manual') return undefined
  const of = s.pr ? ` of ${s.pr.head}` : ''
  return `Started as a review${of} against ${basesText(s.base)}${s.pr ? ` · PR #${s.pr.number}` : ''}`
}

// --- the findings table -------------------------------------------------------------

export type Filter = 'you' | 'executor' | 'reviewer' | 'final' | 'below' | 'all'

export const FILTERS: { id: Filter; label: string }[] = [
  { id: 'you', label: 'waiting for you' },
  { id: 'executor', label: 'executor' },
  { id: 'reviewer', label: 'reviewer' },
  { id: 'final', label: 'final' },
  { id: 'below', label: 'below threshold' },
  { id: 'all', label: 'all' }
]

export function inFilter(f: RpmFinding, filter: Filter): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'below':
      return !f.tracked
    case 'final':
      return f.tracked && f.owner === 'none'
    default:
      return f.tracked && f.owner === filter
  }
}

export type SortKey = 'id' | 'severity' | 'where' | 'claim' | 'state' | 'tries'

const OWNER_ORDER: Record<Owner, number> = { you: 0, executor: 1, reviewer: 2, none: 3 }
const num = (id: string): number => Number(id.replace(/\D/g, '')) || 0
export const where = (f: RpmFinding): string => (f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '')

export function sortFindings(list: RpmFinding[], key: SortKey, desc: boolean): RpmFinding[] {
  const cmp = (a: RpmFinding, b: RpmFinding): number => {
    switch (key) {
      case 'id':
        return num(a.id) - num(b.id)
      case 'severity':
        // "severity ▾" = the worst first.
        return SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity)
      case 'where':
        return where(a).localeCompare(where(b))
      case 'claim':
        return a.claim.localeCompare(b.claim)
      case 'state':
        return OWNER_ORDER[b.owner] - OWNER_ORDER[a.owner]
      case 'tries':
        return a.attempts - b.attempts
    }
  }
  return [...list].sort((a, b) => (desc ? -cmp(a, b) : cmp(a, b)) || num(a.id) - num(b.id))
}

/** The marked files as `<repo>/<path>` — what "marked N files" opens in Diff (t2v3 D). */
export function markFiles(mark: ReviewMark): string[] {
  return mark.repos.flatMap((r) => r.files.map((f) => `${r.repo}/${f.path}`))
}

/** The last publish, as the held bar shows it. */
export function publishLine(p: NonNullable<RpmState['publish']>): string {
  if (p.pending) return 'publishing…'
  if (p.unknown) return 'gurt restarted while publishing — check the PR before publishing again'
  if (p.error) return `publish failed · ${p.error}`
  return `published${p.url ? ` · ${p.url}` : ''}`
}
