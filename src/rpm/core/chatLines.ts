// The handoff lines in chat (t3v2 §10.2): one builder per row of the table.
// Each takes the fold the line describes and the journal entry it comes from;
// `text` is the full text the agent received, when there is one.
import { ownerOf, tracked } from './machine'
import { checkSummary } from './checkProgress'
import type { CallReason, CheckProgress, CheckRun, EntryOf, Finding, ReplyAct, RpmChatLine, RunBase, RunState } from './model'

type Line = RpmChatLine
const head = (run: Pick<RunState, 'executor' | 'run'>, seq: number): Pick<Line, 'executor' | 'run' | 'seq'> => ({ executor: run.executor, run: run.run, seq })

const ACT_LABEL: Record<ReplyAct, string> = { fixed: 'fixed', contested: 'contested', cant: "can't", documented: 'documented' }

/** «+2 below threshold»: findings below the threshold that went along with the step. */
function below(n: number): string | undefined {
  return n ? `+${n} below threshold` : undefined
}

const lastBy = (run: RunState, id: string): string | undefined => run.history[id]?.[run.history[id].length - 1]?.by

/**
 * `step executor` — the host message to the executor (`text` = executorMessage).
 * `reviewer R1 → executor F1 F2` / `you → executor F2 must do`. `run` = the fold
 * with the step entry.
 */
function executorStep(run: RunState, e: EntryOf<'step'>, text: string): Line {
  const sent = (e.items ?? []).map((id) => run.findings.find((f) => f.id === id)).filter((f): f is Finding => !!f)
  const items = sent.filter((f) => tracked(run, f))
  const fromYou = items.length > 0 && items.every((f) => lastBy(run, f.id) === 'you')
  const more = below(sent.length - items.length)
  return {
    ...head(run, e.seq),
    from: fromYou ? 'you' : 'reviewer',
    ...(!fromYou && run.lastReview && { review: run.lastReview.n }),
    to: 'executor',
    items: items.map((f) => ({ id: f.id, label: f.state === 'must' ? `${f.id} must do` : f.state === 'defer' ? `${f.id} defer` : f.id })),
    ...(more && { more }),
    text,
    kind: 'handoff'
  }
}

/** `step executor` after a red check (3в): `check → executor npm test failed`; `text` = checkMessage. */
function checkRed(run: RunState, e: EntryOf<'step'>, runs: CheckRun[], text: string): Line {
  const failed = runs.filter((r) => r.code !== 0 || r.timedOut).map((r) => `${r.command} failed`)
  return { ...head(run, e.seq), from: 'check', to: 'executor', items: [], more: failed.join(', ') || 'check failed', text, kind: 'check-red' }
}

/**
 * `turn` — `executor → reviewer F1 fixed F2 contested` and, separately,
 * `executor → you F7 can't`. No replies — no line. `run` = the fold with the turn.
 */
function turn(run: RunState, e: EntryOf<'turn'>): Line[] {
  const ignored = new Set(run.ignoredMoves.filter((m) => m.seq === e.seq).map((m) => m.id))
  const label = (r: { id: string; act: ReplyAct }): { id: string; label: string } => ({
    id: r.id,
    label: `${r.id} ${ACT_LABEL[r.act]}${ignored.has(r.id) ? ' (ignored)' : ''}`
  })
  const text = (rs: typeof e.replies): string => rs.map((r) => `${r.id} ${ACT_LABEL[r.act]}: ${r.comment}`).join('\n')
  const toReviewer = e.replies.filter((r) => r.act !== 'cant')
  const toYou = e.replies.filter((r) => r.act === 'cant')
  const lines: Line[] = []
  if (toReviewer.length) lines.push({ ...head(run, e.seq), from: 'executor', to: 'reviewer', items: toReviewer.map(label), text: text(toReviewer), kind: 'handoff' })
  if (toYou.length) lines.push({ ...head(run, e.seq), from: 'executor', to: 'you', items: toYou.map(label), text: text(toYou), kind: 'handoff' })
  return lines
}

/** `step review` — in the reviewer's chat: `executor → reviewer R2 F1 fixed …`; `text` = reviewerPrompt. `run` = the fold with the step entry. */
function reviewStep(run: RunState, e: EntryOf<'step'>, text: string): Line {
  const items = (e.items ?? []).map((id) => {
    const f = run.findings.find((x) => x.id === id)
    return { id, label: f ? `${id} ${f.state === 'cant' ? "can't" : f.state}` : id }
  })
  return { ...head(run, e.seq), from: 'executor', to: 'reviewer', review: run.reviews + 1, items, ...(e.full === false && { more: 'verify only' }), text, kind: 'handoff' }
}

/** `review` — in the reviewer's chat: `reviewer R2 → gurt F1 yes F2 no · new F8`. `run` = the fold with the review. */
function review(run: RunState, e: EntryOf<'review'>): Line {
  const ids = e.findings.map((f) => f.id)
  const text = [
    ...e.verify.map((v) => `${v.id} ${v.accept ? 'yes' : 'no'}: ${v.comment}`),
    ...e.findings.map((f) => `${f.id} ${f.severity}${f.file ? ` ${f.file}${f.line !== undefined ? `:${f.line}` : ''}` : ''}: ${f.claim}`)
  ].join('\n')
  return {
    ...head(run, e.seq),
    from: 'reviewer',
    review: run.reviews,
    to: 'gurt',
    items: e.verify.map((v) => ({ id: v.id, label: `${v.id} ${v.accept ? 'yes' : 'no'}` })),
    ...(ids.length && { more: `new ${ids.join(' ')}` }),
    ...(text && { text }),
    kind: 'handoff'
  }
}

const CALL_MORE: Record<Exclude<CallReason, 'findings'>, (run: RunState) => string> = {
  budget: (run) => `${run.sinceYou.reviews} reviews without you`,
  'check-red': (run) => `failed ${run.sinceYou.redChecks} times`,
  'check-unchanged': () => 'failed, code unchanged',
  'idle-executor': () => 'no replies, code unchanged',
  'executor-failed': () => 'executor failed',
  'executor-blocked': () => 'executor blocked',
  'reviewer-failed': () => 'reviewer failed',
  'check-error': () => 'check could not run',
  // The line already says «reviewer R2»: «held · 3 findings» / «held · clean».
  'review-held': (run) => `held · ${heldText(run).replace(/^R\d+: /, '')}`,
  'base-moved': () => 'the base is no longer in the branch\'s history — re-base or stop'
}

/** «R2: 3 findings» / «R2: clean» — a hold after a review (requirements-rpm-review-entry §5.3). `run` = the
 *  fold before or with the call: the same review, the same findings. */
export function heldText(run: RunState): string {
  const n = run.findings.filter((f) => ownerOf(f.state) === 'executor').length
  const r = `R${run.lastReview?.n ?? run.reviews}`
  return n ? `${r}: ${n} finding${n === 1 ? '' : 's'}` : `${r}: clean`
}

const CALL_FROM: Record<Exclude<CallReason, 'findings'>, Line['from']> = {
  budget: 'rpm',
  'check-red': 'check',
  'check-unchanged': 'check',
  'idle-executor': 'executor',
  'executor-failed': 'executor',
  'executor-blocked': 'executor',
  'reviewer-failed': 'reviewer',
  'check-error': 'check',
  'review-held': 'reviewer',
  'base-moved': 'rpm'
}

/**
 * `call` — `reviewer R2 → you F2 disputed` / `rpm → you 3 reviews without you` /
 * `check → you failed 3 times`. `run` = the fold before the call entry (its counters).
 */
function call(run: RunState, e: EntryOf<'call'>): Line {
  if (e.why === 'findings') {
    const yours = run.findings.filter((f) => tracked(run, f) && ownerOf(f.state) === 'you')
    const fromReviewer = yours.some((f) => f.state === 'disputed')
    return {
      ...head(run, e.seq),
      from: fromReviewer ? 'reviewer' : 'executor',
      ...(fromReviewer && run.lastReview && { review: run.lastReview.n }),
      to: 'you',
      items: yours.map((f) => ({ id: f.id, label: `${f.id} ${f.state === 'cant' ? "can't" : f.state}` })),
      kind: 'handoff'
    }
  }
  return {
    ...head(run, e.seq),
    from: CALL_FROM[e.why],
    ...(e.why === 'review-held' && run.lastReview && { review: run.lastReview.n }),
    to: 'you',
    items: [],
    more: CALL_MORE[e.why](run),
    kind: 'handoff'
  }
}

/** `note` — `<text> queued`. */
function note(run: RunState, e: EntryOf<'note'>): Line {
  return { ...head(run, e.seq), from: 'you', to: 'executor', items: [], more: 'queued', text: e.text, kind: 'note-queued' }
}

/** `mark` — `review passed marked 4 files`. */
function mark(run: RunState, e: EntryOf<'mark'>): Line {
  const files = e.mark.repos.reduce((n, r) => n + r.files.length, 0)
  return { ...head(run, e.seq), from: 'rpm', to: 'you', items: [], more: `marked ${files} file${files === 1 ? '' : 's'}`, kind: 'passed' }
}

/** `origin/main @ abc1234`, or the empty tree of an unborn repo. */
function baseLabel(b: RunBase): string {
  if (b.from === 'empty') return 'nothing (no commit yet)'
  return `${b.ref ?? 'base'} @ ${b.commit.slice(0, 7)}`
}

/**
 * `start` of a review entry (requirements-rpm-review-entry §6.1 step 8), in the
 * executor's chat: "review started — against origin/main @ abc1234"; `text` =
 * the goal, then what the start could not do (`notes`, e.g. a ref not refreshed).
 * `run` = the fold of the start entry.
 */
function start(run: RunState, e: EntryOf<'start'>, notes: readonly string[] = []): Line {
  const pr = e.pr ? ` · PR #${e.pr.number}` : ''
  const text = [e.goal?.trim() ?? '', ...notes].filter(Boolean).join('\n\n')
  return { ...head(run, e.seq), from: 'rpm', to: 'you', items: [], more: `review started — against ${againstLabel(e.base)}${pr}`, ...(text && { text }), kind: 'start' }
}

/** «origin/main @ abc1234», or one per repo when they differ. */
function againstLabel(base: readonly RunBase[]): string {
  const labels = [...new Set(base.map(baseLabel))]
  return labels.length === 1 ? (labels[0] ?? '') : base.map((b) => `${b.repo}: ${baseLabel(b)}`).join(', ')
}

/** `base` — your re-base (requirements-rpm-review-entry §11): "re-based — against origin/main @ abc1234";
 *  `text` = what was only degraded (a ref not refreshed). `run` = the fold with the entry. */
function rebased(run: RunState, e: EntryOf<'base'>, notes: readonly string[] = []): Line {
  const text = notes.join('\n')
  return { ...head(run, e.seq), from: 'you', to: 'gurt', items: [], more: `re-based — against ${againstLabel(e.base)}`, ...(text && { text }), kind: 'start' }
}

/** An `import` written by recovery (requirements-rpm-review-entry §10, row 3): why the PR's comments are not
 *  in the run. On the start, the import's word goes into the start line's text instead. */
function imported(run: RunState, e: EntryOf<'import'>): Line {
  const n = e.findings.length
  return { ...head(run, e.seq), from: 'rpm', to: 'you', items: e.findings.map((f) => ({ id: f.id, label: `${f.id} imported` })), more: e.comment ?? `${n} PR review comment${n === 1 ? '' : 's'} imported`, kind: 'start' }
}

/** A review entry that opened no run (RPM off, nothing to review, no base): why, and the goal, so it can be
 *  typed to the executor as a task. Run 0, seq 0: no journal entry stands behind it. */
function noRun(executor: string, why: string, goal: string): Line {
  return { executor, run: 0, seq: 0, from: 'rpm', to: 'you', items: [], more: why, ...(goal.trim() && { text: goal.trim() }), kind: 'start' }
}

/** `step check` — the check line in the executor's chat (docs/requirements-docker-resources.md): one line
 *  per check step, patched as it goes — waiting for resources, running with the output so far, then the
 *  result. `run` = the fold with the step entry. */
function check(run: Pick<RunState, 'executor' | 'run'>, e: Pick<EntryOf<'step'>, 'seq'>, progress: CheckProgress): Line {
  return { ...head(run, e.seq), from: 'check', to: 'gurt', items: [], more: checkSummary(progress), check: progress, kind: 'check' }
}

export const chatLines = { executorStep, checkRed, turn, reviewStep, review, call, note, mark, start, rebased, imported, noRun, check }

/** One plain line for the chat log (`ChatSystem.text` when `line.text` is absent). */
export function chatLineSummary(l: RpmChatLine): string {
  if (l.kind === 'note-queued') return `${l.text ?? ''} queued`.trim()
  if (l.kind === 'passed') return `review passed${l.more ? ` ${l.more}` : ''}`
  if (l.kind === 'start') return l.more ?? 'review started'
  if (l.kind === 'check') return l.check ? checkSummary(l.check) : (l.more ?? 'check')
  const from = l.from === 'reviewer' && l.review !== undefined ? `reviewer R${l.review}` : l.from
  const to = l.to === 'reviewer' && l.review !== undefined && l.from !== 'reviewer' ? `reviewer R${l.review}` : l.to
  const parts = [`${from} → ${to}`, ...l.items.map((i) => i.label)]
  return parts.join(' ') + (l.more ? ` · ${l.more}` : '')
}
