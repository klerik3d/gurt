// A check step as you follow it (`CheckProgress`, docs/requirements-docker-resources.md):
// how a step's end reads from the journal, and the one-line summary the scope
// row, the chat log's text and the notifications use. The live part (waiting,
// running, the output so far) is the engine's; once the step has its result the
// journal decides.
import type { CheckProgress, CheckRun, CheckWait, EntryOf } from './model'

/** The step's result from its `check` entry: passed, failed or skipped, with the
 *  runs and the failing run's tail (else the last run's). */
export function checkFinished(p: CheckProgress, e: EntryOf<'check'>): CheckProgress {
  const red = e.runs.find((r) => r.code !== 0 || r.timedOut)
  const shown = red ?? e.runs[e.runs.length - 1]
  const { wait: _w, current: _c, ...rest } = p
  return {
    ...rest,
    state: e.skipped ? 'skipped' : e.ok ? 'passed' : 'failed',
    ended: e.at,
    // A skip names the commands it skipped; none of them ran.
    runs: e.skipped ? [] : e.runs.map(brief),
    ...(shown && !e.skipped ? { tail: shown.tail } : { tail: [] }),
    ...(e.skipped && { detail: 'you skipped the check' })
  }
}

/** The step ended without a result: stopped (by you, a pause, a restart) or an error. */
export function checkEnded(p: CheckProgress, state: 'stopped' | 'skipped' | 'error', detail: string, at: string): CheckProgress {
  const { wait: _w, current: _c, ...rest } = p
  return { ...rest, state, detail, ended: at }
}

export const brief = (r: CheckRun): Omit<CheckRun, 'tail'> => {
  const { tail: _t, ...rest } = r
  return rest
}

/** "1:05", "12:40", "1:02:03" — a clock of elapsed time. */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** "2nd of 3", "next". */
export function queueText(w: Pick<CheckWait, 'position' | 'queued'>): string {
  if (w.queued <= 1) return 'next in queue'
  return `${ordinal(w.position)} of ${w.queued} in queue`
}

const ordinal = (n: number): string => {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')
  return `${n}${s}`
}

/** The command the step is about: the one running; while it waits (or once it was stopped before it ran),
 *  the next one not yet run — a multi-repo step waits for its second command, not its first; once a result is
 *  in, the last one run. */
export function checkCommand(p: CheckProgress): { repo: string; command: string } | undefined {
  if (p.current) return p.current
  const last = p.runs.length ? p.runs[p.runs.length - 1] : undefined
  if (p.state === 'passed' || p.state === 'failed') return last ?? p.commands[0]
  return p.commands[p.runs.length] ?? last ?? p.commands[0]
}

/** One line for the step without the clock (the chat log's text, the scope row's tooltip). */
export function checkSummary(p: CheckProgress): string {
  const c = checkCommand(p)
  const what = c ? ` · ${c.repo} · ${c.command}` : ''
  switch (p.state) {
    case 'waiting':
      return p.wait ? `check waits for resources · ${queueText(p.wait)}${what}` : `check starting${what}`
    case 'running':
      return `check running${what}`
    case 'passed':
      return `check passed${what}`
    case 'failed': {
      const red = p.runs.find((r) => r.code !== 0 || r.timedOut)
      return `check failed${red ? ` · ${red.repo} · ${red.command} · ${red.timedOut ? 'timed out' : `exit ${red.code}`}` : ''}`
    }
    case 'skipped':
      return 'check skipped'
    case 'stopped':
      return `check stopped${p.detail ? ` · ${p.detail}` : ''}`
    case 'error':
      return `check could not run${p.detail ? ` · ${p.detail}` : ''}`
  }
}
