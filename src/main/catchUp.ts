// Catch-up: review or delivery switched on after the executor's change settled.
//
// RPM opens a run, and DPM takes a source, on the event of a settled turn (or a
// mark). A switch turned on afterwards hears no event, so the change it was
// meant for would wait for the next turn. Instead the session's pane offers Run:
// once you have finished the settings, Run hands RPM (or DPM) exactly what the
// event would have, and everything after it is the ordinary process. Nothing
// starts by itself on the switch: the settings are yours to finish first.
import type { Dpm } from '../dpm/main'
import type { Rpm } from '../rpm/main'
import type { CatchUpState } from '../shared/api'

export interface CatchUpDeps {
  rpm: Pick<Rpm, 'catchUpPending' | 'catchUp'>
  dpm: Pick<Dpm, 'catchUpPending' | 'catchUp' | 'config'>
  /** A started session with nothing running or waiting: a turn still to come settles live, and the
   *  engines take it as usual. */
  idle(sessionId: string): boolean
}

/** What Run would start for this session now; undefined when nothing is waiting. With the review pending, a
 *  delivery that is on follows its mark as it always does — so it counts as part of the run. */
export function catchUpState(d: CatchUpDeps, sessionId: string): CatchUpState | undefined {
  if (!d.idle(sessionId)) return undefined
  const review = d.rpm.catchUpPending(sessionId)
  const delivery = review ? d.dpm.config(sessionId).deliver : d.dpm.catchUpPending(sessionId)
  return review || delivery ? { review, delivery } : undefined
}

/** Run: the review first when it waits (its mark then brings the delivery), else the delivery. */
export async function catchUpRun(d: CatchUpDeps, sessionId: string): Promise<void> {
  if (!d.idle(sessionId)) throw new Error('The session is busy: its turn settles first, and then goes on as usual.')
  if (d.rpm.catchUpPending(sessionId)) return d.rpm.catchUp(sessionId)
  if (d.dpm.catchUpPending(sessionId)) return d.dpm.catchUp(sessionId)
  throw new Error('Nothing to run: no change of this session is waiting for a review or a delivery.')
}
