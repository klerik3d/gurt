// PR review comments as findings (requirements-rpm-review-entry §4.4, §8.3): one
// finding per unresolved human thread, for the `import` entry; and the words
// the history keeps for it. Pure: the forge port reads and filters the threads.
import { IMPORT_MAX, type ImportedFinding, type ImportedThread, type PrRef, type Severity } from './model'

/** `submit_review`'s limits (tools.ts): an imported finding is no longer than a raised one. */
const CLAIM_MAX = 4000
const SCENARIO_MAX = 4000
const REPLY_MAX = 2000
/** What one finding's replies may take, and the whole import's: past either, the rest are counted and left on
 *  GitHub (the finding's url). A PR's discussion must not crowd the diff out of the reviewer's prompt. */
export const REPLIES_PER_FINDING = 4000
export const REPLIES_TOTAL = 40000

/** The severity an imported finding starts with (decided, §14); you change it by hand as usual. */
export const IMPORT_SEVERITY: Severity = 'major'

const cap = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`)

/** The comment's first line, or its first sentence when that line is long. */
function claimOf(text: string): string {
  const line = text.split('\n').map((l) => l.trim()).find(Boolean) ?? ''
  const sentence = /^(.{20,}?[.!?])\s/.exec(line)?.[1]
  return cap(line.length > 200 && sentence ? sentence : line, CLAIM_MAX)
}

/**
 * The findings an `import` entry carries: one per thread, numbered from F`first`. `file` is `<pr.repo>/<path>`,
 * the claim the opening comment's first line, the scenario its whole text; the replies ride in `origin`.
 * Undefined past `IMPORT_MAX` threads: the import then takes none (§8.3).
 */
export function importedFindings(threads: readonly ImportedThread[], pr: Pick<PrRef, 'repo'>, first = 1): ImportedFinding[] | undefined {
  if (threads.length > IMPORT_MAX) return undefined
  const out: ImportedFinding[] = []
  let budget = REPLIES_TOTAL
  for (const t of threads) {
    const [open, ...rest] = t.comments
    if (!open) continue
    const body = open.body.trim()
    // A comment on a deleted line: no head line to point at, so the words say where it was.
    const text = t.baseLine !== undefined && t.path ? `(On line ${t.baseLine} of the base, a line this PR deletes.)\n${body}` : body
    const replies: string[] = []
    let room = Math.min(REPLIES_PER_FINDING, budget)
    for (const r of rest) {
      const line = cap(`@${r.author}: ${r.body.trim()}`, REPLY_MAX)
      if (line.length > room) break
      replies.push(line)
      room -= line.length
      budget -= line.length
    }
    const left = rest.length - replies.length
    if (left) replies.push(`(${left} more ${left === 1 ? 'reply' : 'replies'} on GitHub: ${open.url})`)
    out.push({
      id: `F${first + out.length}`,
      severity: IMPORT_SEVERITY,
      ...(t.path && { file: `${pr.repo}/${t.path}` }),
      ...(t.path && t.line !== undefined && { line: t.line }),
      claim: claimOf(body) || '(a review comment with no text)',
      scenario: cap(text || '(no text)', SCENARIO_MAX),
      origin: {
        url: open.url,
        author: open.author,
        ...(replies.length && { replies })
      }
    })
  }
  return out
}

/** The history comment of an imported finding: "from PR #7 review by @alice: <url>", then the replies. */
export function importComment(prNumber: number | undefined, f: Pick<ImportedFinding, 'origin'>): string {
  const from = `from ${prNumber !== undefined ? `PR #${prNumber} ` : 'the PR '}review by @${f.origin.author}: ${f.origin.url}`
  return f.origin.replies?.length ? `${from}\nReplies:\n${f.origin.replies.join('\n')}` : from
}
