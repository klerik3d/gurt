// The review entry on the draft (requirements-rpm-review-entry §9.1): the
// Start switch — fix / review — beside the prompt of an executor draft with a
// write repo and review on, and what it adds to the Run gate. The choice is
// RPM's (`entry.json`, through `rpmSetEntry`), not part of the session record.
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

export interface ReviewEntry {
  /** The switch is offered: an executor draft with a write repo and review on. */
  shown: boolean
  /** *review* is picked (and offered). */
  review: boolean
  /** With *review*: the run's `afterReview` setting, shown beside the switch (§9.1, phase 4). */
  afterReview: RpmConfig['afterReview'] | undefined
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
  return { shown, review, problem, afterReview: review ? o.config?.afterReview : undefined }
}

/** The draft's entry, re-read on every `rpm` event for it; `pick` stores a new choice. */
export function useReviewEntry(
  executor: string,
  writes: boolean
): ReviewEntry & { pick: (start: 'fix' | 'review') => void; setAfter: (v: RpmConfig['afterReview']) => void } {
  const { api, reviewerProblem } = useRpmHost()
  const [data, setData] = useState<{ key: string; config?: RpmConfig; entry?: EntryChoice }>({ key: '' })
  useEffect(() => {
    if (!writes) return
    let live = true
    const load = (): void => {
      Promise.all([api.rpmConfig(executor), api.rpmEntry(executor)])
        .then(([config, entry]) => {
          if (live) setData({ key: executor, config, ...(entry && { entry }) })
        })
        .catch(() => undefined)
    }
    load()
    const off = api.onRpm((e) => {
      if (e.executor === executor) load()
    })
    return () => {
      live = false
      off()
    }
  }, [api, executor, writes])
  const mine = data.key === executor ? data : { key: executor }
  const pick = useCallback(
    (start: 'fix' | 'review') => {
      // At once on screen; the `rpm` event re-reads what main stored.
      setData((d) => ({ ...d, key: executor, entry: { id: d.entry?.id ?? '', start } }))
      void api.rpmSetEntry(executor, { start }).catch(() => undefined)
    },
    [api, executor]
  )
  const setAfter = useCallback(
    (afterReview: RpmConfig['afterReview']) => {
      setData((d) => (d.config ? { ...d, config: { ...d.config, afterReview } } : d))
      void api.rpmSetConfig(executor, { afterReview }).catch(() => undefined)
    },
    [api, executor]
  )
  return { ...reviewEntry({ writes, config: mine.config, entry: mine.entry, reviewerProblem }), pick, setAfter }
}

/** "Start: fix / review" — chips above the prompt; nothing when the switch is not offered. */
export function EntrySwitch({
  entry,
  onPick,
  onAfter
}: {
  entry: ReviewEntry
  onPick: (start: 'fix' | 'review') => void
  /** The After review chips (phase 4); absent = not shown. */
  onAfter?: (v: RpmConfig['afterReview']) => void
}) {
  const { InfoDot } = useRpmHost()
  if (!entry.shown) return null
  const chip = (start: 'fix' | 'review') => {
    const on = entry.review === (start === 'review')
    return (
      <button key={start} type="button" className={`chip-btn ${on ? 'on' : ''}`} onClick={() => !on && onPick(start)}>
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
                onClick={() => entry.afterReview !== x.value && onAfter(x.value)}
              >
                {x.label}
              </button>
            ))}
          </div>
        </>
      )}
      {entry.problem && <div className="rpm-hint faint">{entry.problem}</div>}
    </div>
  )
}
