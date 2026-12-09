// What the models see (t1v6 §6, t3v2 §2.2, §5). Built only from RunState and
// the ports' data.
//
// - Reviewer: the task, the diff, the check, the findings so far with their
//   history (comments, severity changes), the items to verify, the severity
//   definitions, the scenario rule. Never the threshold, the budget, the round
//   number, the attempts, or what follows its answer.
// - Executor: its own items (its move — every one, below the threshold too:
//   the threshold only decides whether the loop goes on), the allowed replies,
//   the last comments of the reviewer and yours, your notes. Never the
//   threshold. On a red check — only the check's output.
import { allowedReplies, ownerOf } from './machine'
import type { CheckRun, Finding, FindingState, HistoryItem, PrRead, ReplyAct, ReviewerInput, RunBase, RunState } from './model'

// --- shared pieces ------------------------------------------------------------------

const where = (f: Pick<Finding, 'file' | 'line'>): string => (f.file ? ` · ${f.file}${f.line !== undefined ? `:${f.line}` : ''}` : '')

const quote = (s: string): string => s.split('\n').map((l) => `  > ${l}`).join('\n')

/** Plain words for a state, as the reviewer reads it (no attempts, no rules). */
const STATE_FOR_REVIEWER: Record<FindingState, string> = {
  open: 'open — waiting for the executor',
  must: 'open — the user requires a fix',
  defer: 'deferred by the user — the executor is to write it down',
  fixed: 'the executor says it is fixed — to verify',
  contested: 'the executor contests it — to verify',
  documented: 'the executor says it is written down — to verify',
  disputed: 'in dispute — waiting for the user',
  cant: 'the executor cannot do it — waiting for the user',
  closed: 'closed — fixed and verified',
  rejected: 'rejected — no action needed',
  deferred: 'deferred — written down for later'
}

const ACT_WORDS: Record<ReplyAct, string> = {
  fixed: 'fixed',
  contested: 'contested',
  cant: "can't",
  documented: 'documented'
}

function historyLine(h: HistoryItem): string | undefined {
  const who = h.by === 'you' ? 'user' : h.by
  let what: string
  if (h.severity) what = `severity ${h.severity.from} → ${h.severity.to}`
  else if (h.ignored) what = `${h.to ?? 'answer'} (did not apply)`
  else if (h.by === 'reviewer' && h.from === undefined) what = 'raised'
  else if (h.by === 'reviewer') what = h.to === 'closed' || h.to === 'rejected' || h.to === 'deferred' ? 'accepted' : 'not accepted'
  else if (h.by === 'you') what = h.to === 'must' ? 'verdict: must do' : h.to === 'rejected' ? 'verdict: reject' : 'verdict: defer'
  else if (h.by === 'executor' && h.to) what = ACT_WORDS[h.to as ReplyAct] ?? h.to
  // A PR review comment brought in as a finding (requirements-rpm-review-entry §4.4): the comment names its author.
  else if (h.by === 'rpm' && h.from === undefined && h.to === 'must') return `  - imported from the PR review: the user requires a fix${h.comment ? ` — ${JSON.stringify(h.comment)}` : ''}`
  else return undefined
  return `  - ${who}: ${what}${h.comment ? ` — ${JSON.stringify(h.comment)}` : ''}`
}

const SEVERITY_DEFINITIONS = [
  '- blocker — the change is broken: data loss, a crash or a security hole on a normal path, or the task is not done.',
  '- major — a real bug a user will hit: wrong result, a broken case of the task, a missing piece the task asked for.',
  '- minor — a rare edge case, a small inconsistency, a weak spot that works today.',
  '- nit — style, naming, wording, taste.'
].join('\n')

// --- reviewer ------------------------------------------------------------------------

export function reviewerPrompt(run: RunState, input: ReviewerInput): string {
  const out: string[] = []
  out.push(
    'You review the work of another agent (the executor) on the task below. You only read: the repositories are mounted read-only.',
    'Finish the turn with one call of `submit_review`, as your last action.'
  )

  out.push('', '## Task', '')
  out.push(input.task.length ? input.task.map((t) => t.trim()).join('\n\n---\n\n') : '(the user gave no text — judge the change by itself)')

  out.push('', '## Changes', '')
  // A review entry (requirements-rpm-review-entry §7.1): the diff is a whole branch, not one edit.
  for (const a of input.against ?? []) {
    const repo = (input.against?.length ?? 0) > 1 ? `${a.repo}: ` : ''
    out.push(
      a.ref
        ? `${repo}Changes on \`${a.head}\` against \`${a.ref}\` (merge-base \`${a.commit.slice(0, 7)}\`).`
        : `${repo}Everything on \`${a.head}\`: the repository has no commit yet.`
    )
  }
  if (input.against?.length) out.push('')
  if (input.diffs.length === 0) out.push('No changes.', '')
  for (const d of input.diffs) {
    out.push(`### ${d.repo} (/workspaces/${d.repo})`, '')
    for (const f of d.files) out.push(`- ${f.status} ${f.path}`)
    out.push('', '```diff', d.text, '```')
    if (d.truncated) out.push(`The diff is cut short: read the rest of the files in /workspaces/${d.repo}.`)
    out.push('')
  }

  out.push('## Check', '')
  if (input.check === 'not-configured') out.push('No check is configured for these repositories: tests were not run.')
  else if (input.check.skipped) out.push('The user skipped the check for this change: tests were not run.')
  else if (input.check.ok) out.push(`The check passed: ${input.check.runs.map((r) => `\`${r.command}\` in ${r.repo}`).join(', ')}.`)
  else out.push(checkOutput(input.check.runs))

  if (run.findings.length) {
    out.push('', '## Findings so far', '')
    out.push('Earlier reviews of this task raised these. Do not raise them again; the user\'s decisions stand.')
    for (const f of run.findings) {
      out.push('', `${f.id} · ${f.severity}${where(f)} — ${STATE_FOR_REVIEWER[f.state]}`)
      out.push(quote(f.claim), `  Scenario: ${f.scenario}`)
      for (const h of run.history[f.id] ?? []) {
        const line = historyLine(h)
        if (line) out.push(line)
      }
    }
  }

  if (input.verify.length) {
    out.push('', '## Verify', '')
    out.push('Decide each item: `accept: true` or `false`, with a comment that says why.', '')
    for (const id of input.verify) {
      const f = run.findings.find((x) => x.id === id)
      if (!f) continue
      const reply = [...(run.history[id] ?? [])].reverse().find((h) => h.by === 'executor' && !h.ignored)
      const ask =
        f.state === 'fixed' ? 'Is it fixed in the code now?'
        : f.state === 'contested' ? 'Is the executor right that the finding does not hold?'
        : f.state === 'documented' ? 'Is it written down where it was asked?'
        : 'Does it hold now?'
      out.push(`- ${id}: ${ask}${reply?.comment ? ` The executor: ${JSON.stringify(reply.comment)}` : ''}`)
    }
  }

  out.push('', '## What to send', '')
  if (input.full) {
    out.push(
      'Read the whole change for problems the task or its users would hit. Each problem is one finding: severity, file (`<repo>/<path>`) and line when you can, the claim, and a scenario.',
      'No problems — send an empty `findings`.'
    )
  } else {
    out.push('The code has not changed since the last review: only verify the items above. Send an empty `findings`.')
  }
  out.push(
    '`verify` holds every item of the Verify list exactly once, and nothing else.',
    '',
    'Severity:',
    SEVERITY_DEFINITIONS,
    '',
    'Every finding needs a scenario: the concrete input or state, and the wrong result it leads to. No scenario — no finding.'
  )
  return out.join('\n')
}

/**
 * A review entry's goal with its pull request (requirements-rpm-review-entry §7.1): the user's text, then
 * the PR's title and description. Fixed in `start.goal` when the run opens. The description is the PR
 * author's text, not the user's, and says so.
 */
export function prGoal(goal: string, pr: Pick<PrRead, 'number' | 'title' | 'owner' | 'name' | 'base' | 'head' | 'body'>): string {
  const body = pr.body.trim()
  const block = [
    '---',
    `Pull request #${pr.number}: ${pr.title} (${pr.owner}/${pr.name}, ${pr.base} ← ${pr.head})`,
    ...(body ? ["The PR's description, as its author wrote it:", body] : ['(the PR has no description)'])
  ].join('\n')
  return goal.trim() ? `${goal.trim()}\n\n${block}` : block
}

// --- executor ------------------------------------------------------------------------

function lastComment(run: RunState, id: string, by: 'reviewer' | 'you'): string | undefined {
  return [...(run.history[id] ?? [])].reverse().find((h) => h.by === by && h.comment)?.comment
}

/** Where an imported finding came from, with the thread's replies (the import's history comment). */
function imported(run: RunState, id: string): string | undefined {
  return run.history[id]?.find((h) => h.by === 'rpm' && h.from === undefined && h.to === 'must')?.comment
}

const ASK: Partial<Record<FindingState, string>> = {
  open: 'The reviewer asks for a fix.',
  must: 'The user requires a fix.',
  defer: 'The user deferred it: write it down for later (see the comment for where).'
}

const ACT_HELP: Record<ReplyAct, string> = {
  fixed: 'fixed — you changed the code',
  contested: 'contested — the finding does not hold; say why',
  cant: "cant — you cannot do it; say why",
  documented: 'documented — you wrote it down where asked'
}

/**
 * The task of a review-entry run, for the executor's first RPM message
 * (requirements-rpm-review-entry §7.2): it did not do the work and has seen
 * nothing yet. `branch` is the branch the executor continues on (the scope).
 */
export interface Brief {
  goal: string
  base: RunBase[]
  branch: string
}

/** What a base is, in words: `origin/main`, else its short commit; the empty tree for an unborn repo. */
const baseWords = (b: RunBase): string => (b.from === 'empty' ? 'nothing (a repository with no commit yet)' : `\`${b.ref ?? b.commit.slice(0, 7)}\``)

function briefLines(b: Brief): string[] {
  const one = new Set(b.base.map(baseWords)).size === 1
  const against = one && b.base[0] ? baseWords(b.base[0]) : b.base.map((x) => `${baseWords(x)} in ${x.repo}`).join(', ')
  return [
    'The task (from the user):',
    '',
    b.goal.trim() || '(no text: judge the branch by itself)',
    '',
    `The branch's changes against ${against} are under review; you continue on \`${b.branch}\`.`,
    ''
  ]
}

export function executorMessage(run: RunState, items: string[], notes: string[], brief?: Brief): string {
  const mine = items
    .map((id) => run.findings.find((f) => f.id === id))
    .filter((f): f is Finding => !!f && ownerOf(f.state) === 'executor')
  const out: string[] = []
  if (brief) out.push(...briefLines(brief))
  out.push('gurt review: work on these findings.', '')
  for (const f of mine) {
    out.push(`${f.id} · ${f.severity}${where(f)}`, quote(f.claim), `  Scenario: ${f.scenario}`)
    out.push(`  ${ASK[f.state] ?? ''} Allowed replies: ${allowedReplies(f.state).join(', ')}.`)
    const r = lastComment(run, f.id, 'reviewer')
    if (r) out.push(`  Reviewer: ${JSON.stringify(r)}`)
    const y = lastComment(run, f.id, 'you')
    if (y) out.push(`  User: ${JSON.stringify(y)}`)
    const pr = imported(run, f.id)
    if (pr) out.push(`  From the PR review: ${JSON.stringify(pr)}`)
    out.push('')
  }
  if (notes.length) {
    out.push('From the user:', ...notes.map((n) => `- ${n}`), '')
  }
  const acts = [...new Set(mine.flatMap((f) => allowedReplies(f.state)))]
  out.push(
    'Before `complete`, call `reply_findings` with one reply per finding: id, act, comment.',
    ...acts.map((a) => `- ${ACT_HELP[a]}`)
  )
  return out.join('\n')
}

// --- check ---------------------------------------------------------------------------

function checkOutput(runs: CheckRun[]): string {
  const out: string[] = []
  for (const r of runs) {
    const bad = r.code !== 0 || r.timedOut
    if (!bad) {
      out.push(`\`${r.command}\` in ${r.repo}: passed.`)
      continue
    }
    out.push(`\`${r.command}\` in ${r.repo} (/workspaces/${r.repo}): ${r.timedOut ? `timed out after ${Math.round(r.ms / 1000)} s` : `failed, exit code ${r.code}`}.`)
    out.push('```', ...r.tail, '```')
  }
  return out.join('\n')
}

// Notes are not in it: they wait in pendingNotes (fold keeps them over 3в
// steps) until the next executorMessage.
export function checkMessage(runs: CheckRun[], brief?: Brief): string {
  return [
    ...(brief ? briefLines(brief) : []),
    'gurt review: the check failed. Make it pass — nothing else for now.',
    '',
    checkOutput(runs),
    '',
    'Then `complete` as usual: gurt runs the check again.'
  ].join('\n')
}
