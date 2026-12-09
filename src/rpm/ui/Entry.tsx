// The review entry on the draft (requirements-rpm-review-entry §9.1): the
// Start switch — fix / review — beside the prompt of an executor draft with a
// write repo and review on, the PR field with *review*, and what they add to
// the Run gate. The choice is RPM's (`entry.json`, through `rpmSetEntry`), not
// part of the session record. The PR is not read here: main reads it once, at
// the start, and refuses there with the reason in the chat.
import { useCallback, useEffect, useState } from 'react'
import type { EntryChoice, RpmConfig } from '../core'
import { useRpmHost } from './host'
import { AFTER_REVIEW, INFO } from './Settings'

export const ENTRY_INFO =
  'Fix: the first message is the executor\'s task, as usual; its changes are reviewed after its turn. ' +
  'Review: the branch as it is gets reviewed first. The first message becomes the goal the reviewer judges it ' +
  'against, the executor gets no turn of its own, and the diff is the whole branch against the default branch.'

/** The prompt's placeholder while *review* is picked. */
export const GOAL_PLACEHOLDER = 'Goal for the review — what the change must do'

export const PR_INFO =
  'Optional: the pull request this branch belongs to, as its URL or #number (of the first repository mounted ' +
  'for write). It is read when the session starts: its base branch is what the diff is against, its title and ' +
  'description are added to the goal, and the scope must be named after its head branch so the clone continues ' +
  'it. If it cannot be reviewed (closed, from a fork, another branch), the start says why in the chat.'

export interface ReviewEntry {
  /** The switch is offered: an executor draft with a write repo and review on. */
  shown: boolean
  /** *review* is picked (and offered). */
  review: boolean
  /** With *review*: the run's `afterReview` setting, shown beside the switch (§9.1, phase 4). */
  afterReview: RpmConfig['afterReview'] | undefined
  /** With *review*: the PR field's stored text (phase 2), when there is one. */
  pr?: string
  /** Why Run must wait (the reviewer cannot submit a review: the run opens at once); undefined = no objection. */
  problem: string | undefined
}

/** What the switch shows and adds to the Run gate. Pure: the hook below feeds it. */
export function reviewEntry(o: {
  /** The draft is an executor with at least one write repo. */
  writes: boolean
  config: RpmConfig | undefined
  entry: EntryChoice | undefined
  reviewerProblem: (agent: string) => string | undefined
}): ReviewEntry {
  const shown = o.writes && !!o.config?.enabled
  const review = shown && o.entry?.start === 'review'
  // The run opens as soon as the session starts, so the reviewer must be able to review now (§9.1).
  const problem = review && o.config ? o.reviewerProblem(o.config.reviewer.agent) : undefined
  return { shown, review, problem, afterReview: review ? o.config?.afterReview : undefined, ...(review && o.entry?.pr && { pr: o.entry.pr }) }
}

/** Per draft: the form's writes main has not finished (Start, After review, the PR field), chained in the
 *  order they were sent. They outlive the pane, so a Duplicate from the sidebar right after a pick waits too. */
const storing = new Map<string, Promise<void>>()

/** What a write of the form sets: a later write of the same choice that lands makes an earlier failure moot. */
export type FormChoice = 'start' | 'pr' | 'afterReview'

/** Per draft: the choices whose latest write main refused, with why. Main still holds the one before, so
 *  nothing waiting for the write may read the draft as if it had been saved (`settleReviewEntry` throws, Run
 *  shows why). A refused chip pick lasts until the pane shows main's choice again; a refused PR text until
 *  the field is written again. */
const failed = new Map<string, Map<FormChoice, string>>()

/** Keep `p` (a write of `executor`'s form, of `choice`) waited for until it and every write before it have
 *  landed, and remember a refusal until that choice is written again. Never rejects. Exported for the tests. */
export function trackStore(executor: string, choice: FormChoice, p: Promise<void>): Promise<void> {
  const landed = p.then(
    () => {
      failed.get(executor)?.delete(choice)
    },
    (e: unknown) => {
      const mine = failed.get(executor) ?? new Map<FormChoice, string>()
      failed.set(executor, mine.set(choice, e instanceof Error ? e.message : String(e)))
    }
  )
  const all = Promise.all([storing.get(executor), landed]).then(() => undefined)
  storing.set(executor, all)
  void all.then(() => {
    if (storing.get(executor) === all) storing.delete(executor)
  })
  return all
}

/** The pane read main's entry and config back: the chips show what main holds. */
function shownAgain(executor: string): void {
  failed.get(executor)?.delete('start')
  failed.get(executor)?.delete('afterReview')
}

/** Why the form's choices are not what main holds: a write of it was refused; undefined = all saved. */
export function saveProblem(executor: string): string | undefined {
  const why = failed.get(executor)?.values().next().value
  return why === undefined ? undefined : `The review choice was not saved (${why}): change it again.`
}

/** Before anything that reads the draft's entry in main (Duplicate, Run): every write of its form has landed,
 *  and none was refused — else this throws why, rather than let them act on the choice main held before. */
export async function settleReviewEntry(executor: string): Promise<void> {
  await storing.get(executor)
  const why = saveProblem(executor)
  if (why) throw new Error(why)
}

/** The draft's entry, re-read on every `rpm` event for it; `pick` stores a new choice. */
export function useReviewEntry(
  executor: string,
  writes: boolean
): ReviewEntry & {
  pick: (start: 'fix' | 'review') => void
  setAfter: (v: RpmConfig['afterReview']) => void
  /** The PR field's text, stored as typed. */
  setPr: (text: string) => void
  /** What the PR field shows: as typed in this pane, else main's. */
  prText: string
  /** Main holds every choice made in the form once this resolves (`settleReviewEntry`). */
  settle: () => Promise<void>
  /** The draft's review settings and entry are read (always, for a draft the switch does not apply to): until
   *  then the form cannot tell a review entry from a fix, so Run waits. */
  ready: boolean
} {
  const { api, reviewerProblem } = useRpmHost()
  const [data, setData] = useState<{ key: string; config?: RpmConfig; entry?: EntryChoice; error?: string }>({ key: '' })
  const [typed, setTyped] = useState<{ key: string; text: string }>({ key: '', text: '' })
  // Bumped when a write of the form lands or is refused: the save problem shows, and a refused pick is read
  // back from main (no `rpm` event follows a refusal).
  const [writesDone, setWritesDone] = useState(0)
  useEffect(() => {
    if (!writes) return
    let live = true
    const load = (): void => {
      Promise.all([api.rpmConfig(executor), api.rpmEntry(executor)])
        .then(([config, entry]) => {
          if (!live) return
          // The chips show main's choice again: a refused pick of them no longer misleads (the PR field keeps
          // what was typed, so its refusal stands until it is written again).
          shownAgain(executor)
          setData({ key: executor, config, ...(entry && { entry }) })
        })
        .catch((e: unknown) => {
          // Not read: Run waits, and says why, rather than start a draft that may be a review entry as a fix.
          if (live) setData((d) => (d.key === executor ? d : { key: executor, error: e instanceof Error ? e.message : String(e) }))
        })
    }
    load()
    const off = api.onRpm((e) => {
      if (e.executor === executor) load()
    })
    return () => {
      live = false
      off()
    }
  }, [api, executor, writes, writesDone])
  const mine = data.key === executor ? data : { key: executor }
  const track = useCallback(
    (choice: FormChoice, p: Promise<void>) => void trackStore(executor, choice, p).then(() => setWritesDone((n) => n + 1)),
    [executor]
  )
  const pick = useCallback(
    (start: 'fix' | 'review') => {
      // At once on screen; the `rpm` event re-reads what main stored.
      setData((d) => ({ ...d, key: executor, entry: { ...d.entry, id: d.entry?.id ?? '', start } }))
      track('start', api.rpmSetEntry(executor, { start }))
    },
    [api, executor, track]
  )
  const setAfter = useCallback(
    (afterReview: RpmConfig['afterReview']) => {
      setData((d) => (d.config ? { ...d, config: { ...d.config, afterReview } } : d))
      track('afterReview', api.rpmSetConfig(executor, { afterReview }))
    },
    [api, executor, track]
  )
  const setPr = useCallback(
    (text: string) => {
      setTyped({ key: executor, text })
      track('pr', api.rpmSetEntry(executor, { pr: text }))
    },
    [api, executor, track]
  )
  const settle = useCallback(() => settleReviewEntry(executor), [executor])
  const gate = reviewEntry({ writes, config: mine.config, entry: mine.entry, reviewerProblem })
  const unread = writes && data.key === executor && data.error ? `Review settings could not be read: ${data.error}` : undefined
  // `writesDone` re-renders once a write lands or is refused; the problem itself lives outside the pane.
  const unsaved = writes ? saveProblem(executor) : undefined
  const prText = typed.key === executor ? typed.text : (mine.entry?.pr ?? '')
  return { ...gate, problem: unsaved ?? gate.problem ?? unread, pick, setAfter, setPr, prText, settle, ready: !writes || data.key === executor }
}

/** "Start: fix / review" — chips above the prompt; nothing when the switch is not offered. */
export function EntrySwitch({
  entry,
  onPick,
  onAfter,
  onPr,
  prText,
  disabled = false
}: {
  entry: ReviewEntry
  onPick: (start: 'fix' | 'review') => void
  /** The After review chips (phase 4); absent = not shown. */
  onAfter?: (v: RpmConfig['afterReview']) => void
  /** The PR field (phase 2); absent = not shown. */
  onPr?: (text: string) => void
  /** What the PR field shows. */
  prText?: string
  /** Run is under way: nothing here may change what it is starting. */
  disabled?: boolean
}) {
  const { InfoDot } = useRpmHost()
  if (!entry.shown) return null
  const chip = (start: 'fix' | 'review') => {
    const on = entry.review === (start === 'review')
    return (
      <button key={start} type="button" className={`chip-btn ${on ? 'on' : ''}`} disabled={disabled} onClick={() => !on && onPick(start)}>
        {start}
      </button>
    )
  }
  return (
    <div className="rpm-entry">
      <div className="seclabel-row">
        <span className="seclabel">Start</span>
        <InfoDot text={ENTRY_INFO} />
      </div>
      <div className="chip-row">{[chip('fix'), chip('review')]}</div>
      {onAfter && entry.afterReview && (
        <>
          <div className="seclabel-row">
            <span className="seclabel">After review</span>
            <InfoDot text={INFO.afterReview} />
          </div>
          <div className="chip-row">
            {AFTER_REVIEW.map((x) => (
              <button
                key={x.value}
                type="button"
                className={`chip-btn ${entry.afterReview === x.value ? 'on' : ''}`}
                disabled={disabled}
                onClick={() => entry.afterReview !== x.value && onAfter(x.value)}
              >
                {x.label}
              </button>
            ))}
          </div>
        </>
      )}
      {onPr && entry.review && (
        <>
          <div className="seclabel-row">
            <span className="seclabel">Pull request</span>
            <InfoDot text={PR_INFO} />
          </div>
          <input
            className="input rpm-pr-input"
            placeholder="optional — its URL or #123"
            maxLength={2000}
            value={prText ?? entry.pr ?? ''}
            disabled={disabled}
            onChange={(e) => onPr(e.target.value)}
          />
        </>
      )}
      {entry.problem && <div className="rpm-hint faint">{entry.problem}</div>}
    </div>
  )
}
