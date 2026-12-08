// The Run bar (src/main/catchUp.ts): review or delivery switched on after the
// executor's change settled. Nothing starts on the switch itself — you finish
// the settings first, then Run starts the process as if it had been on when the
// change settled. Shown in the Review and the Delivery tab (their hosts' slot),
// and gone once the run (or delivery) has taken the change.
import { useEffect, useState } from 'react'
import type { CatchUpState } from '../../../shared/api'

const errText = (e: unknown): string =>
  e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e)

/** What the bar says for each state (exported for the tests). */
export function catchUpText(s: CatchUpState): string {
  if (s.review && s.delivery)
    return "Review and delivery are on, but this session's last change came while they were off. Finish the settings, then Run: the review starts on that change and the delivery follows it, as if both had been on from the start."
  if (s.review)
    return "Review is on, but this session's last change came while it was off. Finish the settings, then Run: the review starts on that change, as if it had been on from the start."
  return "Delivery is on, but this session's last change came while it was off. Finish the settings, then Run: the delivery takes that change, as if it had been on from the start."
}

export function CatchUpBar({ session }: { session: string }) {
  const [state, setState] = useState<CatchUpState | undefined>(undefined)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    let seq = 0
    const load = (): void => {
      const mine = ++seq
      window.gurt
        .catchUpState(session)
        .then((s) => {
          if (live && mine === seq) setState(s)
        })
        .catch(() => undefined)
    }
    load()
    // The switches (rpm/dpm config events), a run or a source taking the change, the session's own turn.
    const offs = [
      window.gurt.onRpm((e) => e.executor === session && load()),
      window.gurt.onDpm(load),
      window.gurt.onSessionChanged((snap) => snap.info.id === session && load())
    ]
    return () => {
      live = false
      for (const off of offs) off()
    }
  }, [session])
  if (!state) return null
  const run = (): void => {
    setRunning(true)
    window.gurt.catchUpRun(session).then(
      () => {
        setError('')
        setRunning(false)
      },
      (e: unknown) => {
        setError(errText(e))
        setRunning(false)
      }
    )
  }
  return (
    <div className="catchup-bar" role="status">
      <span className="dim catchup-text">{catchUpText(state)}</span>
      <button type="button" className="btn btn-primary btn-xs" disabled={running} onClick={run}>
        Run
      </button>
      {error && <div className="error catchup-error">{error}</div>}
    </div>
  )
}
