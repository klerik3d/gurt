// What DPM writes (docs/requirements-delivery.md §5.1, §5.3, §5.4): the commit
// messages, the PR title/body, and the texts an agent receives — the fix(ci)
// and fix(conflict) messages and a drafted executor's brief.
//
// Texts given to agents state the facts and the expected `complete`, and
// nothing else: no attempt counts or limits, no credential, no remote URL
// (the host pushes; the container has no credential, §1). The CI log tail
// arrives here already PII-masked and capped by the engine; it is capped
// again (its end kept) and fenced so that it cannot close its own block.
import type { CommitTree, DeliveryState, FixWhy, PrFacts, Source } from './model'

/** §5.4: ≤ 8 KB per run (the forge port), ≤ 24 KB in all. */
export const CI_LOG_RUN_MAX_CHARS = 8 * 1024
export const CI_LOG_MAX_CHARS = 24 * 1024

// --- shared pieces ------------------------------------------------------------------

const lf = (s: string): string => s.replace(/\r\n?/g, '\n')

/** A subject is one line: inner line breaks and runs of spaces become one space. */
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim()

const short = (sha: string): string => sha.slice(0, 12)

/** A fenced block whose fence is longer than any backtick run inside (CommonMark). */
export function fenced(text: string, info = ''): string {
  const longest = Math.max(0, ...(lf(text).match(/`+/g) ?? []).map((r) => r.length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}${info}\n${lf(text).replace(/\n+$/, '')}\n${fence}`
}

/** The end of `text`, at most `max` chars, cut at a line start when it is cut. */
function tail(text: string, max: number): { text: string; cut: boolean } {
  const t = lf(text)
  if (t.length <= max) return { text: t, cut: false }
  const end = t.slice(t.length - max)
  const nl = end.indexOf('\n')
  return { text: nl >= 0 && nl < end.length - 1 ? end.slice(nl + 1) : end, cut: true }
}

const prRef = (state: DeliveryState, branch: string): string => (state.pr ? `PR #${state.pr.number} (${state.pr.url})` : `the branch \`${branch}\``)

// --- commit messages (§5.1) ------------------------------------------------------------

/** Subject, blank line, body. The subject is one line; an empty body leaves the subject alone. */
export function commitMessage(c: { subject: string; body?: string }): string {
  const subject = oneLine(c.subject)
  const body = lf(c.body ?? '').trim()
  return body ? `${subject}\n\n${body}` : subject
}

/**
 * The messages of one commit step, for `git.commitTrees`: one per source of the
 * chain, or — `merge`, a chain that starts at a conflict fix's `onto` — one
 * message for the single merge commit that replaces it (§5.1): s₁'s text (the
 * conflict's resolution), with the later sources' subjects listed after its body.
 * Throws on a source without a subject (coverage refuses such a chain).
 */
export function commitMessages(chain: readonly Source[], merge = false): string[] {
  const texts = chain.map((s) => {
    if (!s.commit || !oneLine(s.commit.subject)) throw new Error(`dpm: source ${s.id} has no commit subject`)
    return s.commit
  })
  if (!merge) return texts.map(commitMessage)
  const [first, ...later] = texts
  if (!first) return []
  const body = [lf(first.body ?? '').trim(), later.map((t) => `- ${oneLine(t.subject)}`).join('\n')].filter(Boolean).join('\n\n')
  return [commitMessage({ subject: first.subject, body })]
}

// --- the PR (§5.3) -----------------------------------------------------------------

/**
 * The sources of the delivery's first commit step, in chain order: the PR's
 * text comes from them. The PR opens right after that step (§5.3, `next`
 * rules 4–5), and a first step is never a merge commit: a conflict fix needs
 * content and a PR first. (A merge commit names only its chain's last source.)
 */
export function firstChain(state: DeliveryState): Source[] {
  const step = state.commits[0]?.step
  if (step === undefined) return []
  return state.commits
    .filter((c) => c.step === step)
    .map((c) => state.sources.find((s) => s.id === c.source))
    .filter((s): s is Source => s !== undefined)
}

/** «Reviewed by gurt: 3 reviews · 2 closed / 0 rejected / 1 deferred», summed over the chain's marks; undefined without one. */
export function reviewFactsLine(chain: readonly Source[]): string | undefined {
  const marks = chain.filter((s) => s.kind === 'mark' && s.review)
  if (!marks.length) return undefined
  const sum = { reviews: 0, closed: 0, rejected: 0, deferred: 0 }
  for (const s of marks) for (const k of Object.keys(sum) as (keyof typeof sum)[]) sum[k] += s.review?.[k] ?? 0
  return `Reviewed by gurt: ${sum.reviews} review${sum.reviews === 1 ? '' : 's'} · ${sum.closed} closed / ${sum.rejected} rejected / ${sum.deferred} deferred`
}

/**
 * The PR's title and body (§5.3), from s₁ of the first chain: its `pr` text,
 * else its commit text; the body ends with the RPM facts line when the chain
 * has a mark. Adopted history pushed before any commit of DPM's has no source
 * whose content it is known to carry: the title is the task name, the body
 * empty. Not edited later.
 */
export function prTexts(state: DeliveryState): { title: string; body: string } {
  const chain = firstChain(state)
  const s1 = chain[0]
  const title = oneLine(s1?.pr?.title ?? '') || oneLine(s1?.commit?.subject ?? '') || state.task
  const text = lf((s1?.pr ? s1.pr.body : s1?.commit?.body) ?? '').trim()
  return { title, body: [text, reviewFactsLine(chain)].filter(Boolean).join('\n\n') }
}

// --- fix messages (§5.4) -------------------------------------------------------------------

/** The close of every fix message: who commits and pushes, and the `complete` expected. */
function asUsual(state: DeliveryState): string[] {
  return [
    state.method === 'pr'
      ? 'gurt builds the delivered commits from your working tree and pushes them into the same PR: do not push or fetch.'
      : 'gurt builds the delivered commits from your working tree: do not push or fetch.',
    'End with `complete` as usual.'
  ]
}

/** What failed, by check name (and run id when known). */
function failedList(failed: PrFacts['failed']): string[] {
  if (!failed.length) return ['- (the forge named no failed check)']
  return failed.map((f) => `- ${f.name}${f.run !== undefined ? ` (run ${f.run})` : ''}`)
}

/**
 * fix(ci): the checks of the pushed head are still red after one rerun. `log`
 * is the failed jobs' tail, already PII-masked; it is capped to its last
 * {@link CI_LOG_MAX_CHARS} chars.
 */
export function fixCiMessage(state: DeliveryState, log: string, branch = state.task): string {
  const failed = state.facts?.failed ?? []
  const head = state.pushed?.sha ?? state.tip.commit
  const t = tail(log.trim(), CI_LOG_MAX_CHARS)
  const out = [
    `gurt delivery: CI is red on ${prRef(state, branch)} in ${state.repo} (/workspaces/${state.repo}), commit \`${short(head)}\`. It failed again after a rerun.`,
    '',
    'Failed checks:',
    ...failedList(failed),
    ''
  ]
  if (t.text.trim()) {
    out.push(t.cut ? 'The end of the failed jobs\' log (cut to its last part):' : 'The failed jobs\' log:', fenced(t.text), '')
  } else out.push('The forge gave no log for the failed jobs.', '')
  out.push('Fix it: make the failing checks pass, keeping the change\'s intent.', ...asUsual(state))
  return out.join('\n')
}

/**
 * fix(conflict): the PR conflicts with the default branch. The host has
 * fetched it into the clone as `origin/<defaultBranch>`, at `onto`.
 */
export function fixConflictMessage(state: DeliveryState, onto: CommitTree, defaultBranch: string, branch = state.task): string {
  const ref = `origin/${defaultBranch}`
  return [
    `gurt delivery: ${prRef(state, branch)} in ${state.repo} (/workspaces/${state.repo}) conflicts with \`${defaultBranch}\`.`,
    `gurt has fetched \`${defaultBranch}\` into the clone as \`${ref}\` (\`${short(onto.commit)}\`).`,
    '',
    `Merge \`${ref}\` (\`${onto.commit}\`) into your branch, resolve the conflicts, and keep the change's intent.`,
    ...asUsual(state)
  ].join('\n')
}

// --- a drafted executor (§5.4 "Who gets it") ----------------------------------------------------

/** The title of a drafted executor: «Fix CI · app PR #12», «Resolve conflict · app». */
export function draftTitle(state: DeliveryState, why: FixWhy): string {
  const what = why === 'ci' ? 'Fix CI' : 'Resolve conflict'
  return `${what} · ${state.repo}${state.pr ? ` PR #${state.pr.number}` : ''}`
}

/**
 * The start prompt of a drafted executor: the PR, the task's prompts (what the
 * user typed to the scope's sessions, oldest first), the fix message.
 */
export function draftBrief(state: DeliveryState, prompts: readonly string[], message: string, branch = state.task): string {
  const asked = prompts.map((p) => p.trim()).filter(Boolean)
  return [
    `gurt delivery: you continue the work of the scope \`${state.task}\` on ${prRef(state, branch)} in ${state.repo}. The session that made the change is gone.`,
    '',
    '## The task so far',
    '',
    asked.length ? asked.join('\n\n---\n\n') : '(no prompts were kept)',
    '',
    '## What to do now',
    '',
    message.trim()
  ].join('\n')
}
