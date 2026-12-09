// Findings as markdown (requirements-rpm-review-entry §8.2, §9.2): what "Copy as markdown" puts on the
// clipboard, and the GitHub review "Publish to PR" posts. Pure: built from the view or the fold alone.
//
// - Only the findings themselves, the reviewer's and the user's latest comments: nothing from the
//   executor's chat (its replies are its own words about its work, not the review's).
import { ownerOf } from './machine'
import type { Finding, HistoryItem, PrRef, RpmState, RunState } from './model'

const where = (f: Pick<Finding, 'file' | 'line'>): string => (f.file ? `${f.file}${f.line !== undefined ? `:${f.line}` : ''}` : '')

/** The latest comment by `by` in a finding's history. */
function latest(history: readonly HistoryItem[], by: 'reviewer' | 'you'): string | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i]
    if (h?.by === by && h.comment?.trim()) return h.comment.trim()
  }
  return undefined
}

/** Scenario, then the reviewer's and your latest comments, as paragraphs. */
function details(f: Finding, history: readonly HistoryItem[]): string[] {
  const out = [`Scenario: ${f.scenario.trim()}`]
  const rv = latest(history, 'reviewer')
  const you = latest(history, 'you')
  if (rv) out.push(`Reviewer: ${rv}`)
  if (you) out.push(`User: ${you}`)
  return out
}

/** `F3 · major — <claim>` */
const title = (f: Finding): string => `${f.id} · ${f.severity} — ${f.claim.trim()}`

/** What "Copy as markdown" takes: the findings not final yet (`open`, the default), or every one (`all`). */
export interface MarkdownOptions {
  findings?: 'open' | 'all'
}

/** The run's findings as markdown, to discuss elsewhere (§9.2). */
export function findingsMarkdown(state: RpmState, opts: MarkdownOptions = {}): string {
  const all = opts.findings === 'all'
  const list = state.findings.filter((f) => all || f.owner !== 'none')
  const review = state.status.phase === 'called' && state.status.review !== undefined ? ` · R${state.status.review}` : ''
  const out = [`# Review findings · run ${state.run}${review}`, '']
  if (!list.length) {
    out.push(all ? 'No findings.' : 'No findings are open.')
    return out.join('\n') + '\n'
  }
  for (const f of list) {
    out.push(`## ${title(f)}`, '')
    const meta = [`state: ${f.state}`, ...(f.tracked ? [] : ['below threshold'])]
    out.push([where(f) && `\`${where(f)}\``, ...meta].filter(Boolean).join(' · '), '')
    for (const p of details(f, f.history)) out.push(p, '')
  }
  return out.join('\n').trimEnd() + '\n'
}

/** One inline comment of a GitHub review: a line of the PR's diff, on its new side. */
export interface PublishComment {
  path: string
  line: number
  side: 'RIGHT'
  body: string
}

/**
 * How the findings are laid out:
 * - `inline`: the reviewed tree is the PR's head, so findings of the PR's repo with a line go inline;
 * - `local`: it is not (local commits or edits), so every finding goes into the body, marked so;
 * - `body`: GitHub refused the inline comments (a line outside the PR's diff): every finding in the body.
 */
export type PublishLayout = 'inline' | 'local' | 'body'

/** The review's text and comments; the commit is the poster's to add. */
export interface PublishText {
  body: string
  comments: PublishComment[]
}

/** The GitHub review for findings `ids` of the run (§8.2). */
export function publishText(run: Pick<RunState, 'findings' | 'history' | 'lastReview' | 'run'>, ids: readonly string[], pr: Pick<PrRef, 'repo'>, layout: PublishLayout): PublishText {
  const list = ids.map((id) => run.findings.find((f) => f.id === id)).filter((f): f is Finding => !!f)
  const prefix = `${pr.repo}/`
  const comments: PublishComment[] = []
  const inBody: Finding[] = []
  for (const f of list) {
    if (layout === 'inline' && f.file?.startsWith(prefix) && f.file.length > prefix.length && f.line !== undefined && f.line > 0) {
      comments.push({ path: f.file.slice(prefix.length), line: f.line, side: 'RIGHT', body: [`**${title(f)}**`, ...details(f, run.history[f.id] ?? [])].join('\n\n') })
    } else inBody.push(f)
  }
  const r = run.lastReview ? ` · R${run.lastReview.n}` : ''
  const head = [`**Review by gurt**${r} — ${list.length ? `${list.length} finding${list.length === 1 ? '' : 's'}` : 'no findings are open'}`]
  if (comments.length) head.push(`${comments.length} inline, on the lines they are about.`)
  if (layout === 'local' && list.length) head.push('The reviewed code is local and not pushed: the line numbers belong to it, not to this pull request.')
  const body = [head.join(' ')]
  for (const f of inBody) {
    const loc = where(f)
    const mark = layout === 'local' && loc ? ' (local, not pushed)' : ''
    body.push([`### ${title(f)}`, ...(loc ? [`\`${loc}\`${mark}`] : []), ...details(f, run.history[f.id] ?? [])].join('\n\n'))
  }
  return { body: body.join('\n\n'), comments }
}

/** The findings "Publish to PR" takes (§8.2): by default the ones you require (`must`); `open` widens it to
 *  every finding that is not final. In id order. */
export function publishable(run: Pick<RunState, 'findings'>, which: 'must' | 'open' = 'must'): string[] {
  return run.findings.filter((f) => (which === 'must' ? f.state === 'must' : ownerOf(f.state) !== 'none')).map((f) => f.id)
}
