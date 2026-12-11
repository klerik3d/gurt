// A check step as you follow it (docs/requirements-docker-resources.md): the
// check line in the executor's chat and the block under the Review tab's status
// line render the same `CheckProgress` — waiting for the machine (its place in
// the queue, what holds the resources, how long), running (the command, its
// clock, the output so far), then the result (exit code, duration, the tail).
import { useEffect, useState, type ReactNode } from 'react'
import { checkCommand, elapsed, queueText, type CheckProgress, type CheckWait } from '../core'

/** ms since epoch, re-rendered every `ms` while `on`: a clock that ticks without the host sending anything. */
export function useNow(on: boolean, ms = 1000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [on, ms])
  return now
}

const since = (iso: string | undefined, now: number): number => (iso ? now - Date.parse(iso) : 0)
const cores = (n: number): string => `${Math.round(n * 10) / 10}`
const gib = (n: number): string => `${Math.round((n / 1024 ** 3) * 10) / 10}`

/** "CPU: 5 cores in use, the budget is 3 and this check needs 2" — the short resource, as a waiting check is told. */
export function waitReason(w: CheckWait): string {
  if (!w.budget) return 'the machine is not measured yet, so checks run one at a time'
  return w.short === 'cpu'
    ? `CPU: ${cores(w.used.cpu)} cores in use, the budget is ${cores(w.budget.cpu)} and this check needs ${cores(w.need.cpu)}`
    : `memory: ${gib(w.used.mem)} GiB in use, the budget is ${gib(w.budget.mem)} and this check needs ${gib(w.need.mem)}`
}

/** "held by the check of “Fix the login form” (2 cores), the agent of “Port the build” (3 cores)" — the largest three. */
export function holdersText(w: CheckWait): string {
  const amount = (h: CheckWait['holders'][number]): string => (w.short === 'cpu' ? `${cores(h.cpu)} cores` : `${gib(h.mem)} GiB`)
  const list = w.holders.slice(0, 3).map((h) => `the ${h.kind} of “${h.label}” (${amount(h)})`)
  const more = w.holders.length > 3 ? `, +${w.holders.length - 3} more` : ''
  return list.length ? `held by ${list.join(', ')}${more}` : ''
}

const STATE_WORD: Record<CheckProgress['state'], string> = {
  waiting: 'waiting for resources',
  running: 'running',
  passed: 'passed',
  failed: 'failed',
  skipped: 'skipped',
  stopped: 'stopped',
  error: 'could not run'
}

const STATE_TONE: Partial<Record<CheckProgress['state'], string>> = {
  waiting: 'rpm-check-wait',
  failed: 'rpm-line-fail',
  error: 'rpm-line-fail'
}

/** The step's state, the command, the clock, `actions`; under it the wait's reason, the finished commands
 *  of a multi-repo step and the output. `outputOpen`: a done step shows its tail at once (a red one in the
 *  Review tab), else behind ▾. */
export function CheckBlock({
  progress: p,
  actions,
  label,
  outputOpen = false
}: {
  progress: CheckProgress
  actions?: ReactNode
  /** The line's lead word in chat ("check"); none in the Review tab, whose status line already says it. */
  label?: string
  outputOpen?: boolean
}) {
  const going = p.state === 'waiting' || p.state === 'running'
  const now = useNow(going)
  const [open, setOpen] = useState(outputOpen)
  const c = checkCommand(p)
  const starting = p.state === 'waiting' && !p.wait
  const word = starting ? 'starting' : STATE_WORD[p.state]
  const several = p.commands.length > 1
  const last = p.runs[p.runs.length - 1]
  const red = p.runs.find((r) => r.code !== 0 || r.timedOut)
  const result = p.state === 'failed' ? red : p.state === 'passed' ? last : undefined

  // The clock: the wait, the command, or the whole step once done.
  const clock =
    p.state === 'waiting' ? `${p.wait ? 'waiting' : ''} ${elapsed(since(p.wait?.since ?? p.since, now))}`.trim()
    : p.state === 'running' ? elapsed(since(p.current?.since, now))
    : p.runs.length ? `took ${elapsed(p.runs.reduce((n, r) => n + r.ms, 0))}`
    : ''
  const waited = p.runs.reduce((n, r) => n + (r.waitedMs ?? 0), 0)
  const tail = p.tail ?? []
  const done = !going

  return (
    <div className="rpm-check">
      <div className="rpm-line-head">
        {label && <span className="rpm-line-who">{label}</span>}
        <span className={STATE_TONE[p.state] ?? (done ? 'rpm-line-who' : '')}>{word}</span>
        {c && p.state !== 'skipped' && (
          <span className="dim">
            {c.repo} <span className="faint">·</span> <code className="rpm-check-cmd">{c.command}</code>
            {several && p.state === 'running' && <span className="faint"> · {p.runs.length + 1} of {p.commands.length}</span>}
          </span>
        )}
        {p.wait && <span className="dim">{queueText(p.wait)}</span>}
        {result && <span className={p.state === 'failed' ? 'rpm-line-fail' : 'dim'}>{result.timedOut ? 'timed out' : `exit ${result.code}`}</span>}
        {clock && <span className="faint mono">{clock}</span>}
        {done && waited >= 1000 && <span className="faint">waited {elapsed(waited)} for resources</span>}
        {p.detail && p.state !== 'waiting' && <span className="dim">{p.detail}</span>}
        {done && tail.length > 0 && (
          <button type="button" className="btn-link rpm-line-more" aria-expanded={open} onClick={() => setOpen(!open)}>
            output {open ? '▴' : '▾'}
          </button>
        )}
        {actions}
      </div>
      {p.wait && (
        <div className="rpm-check-why dim">
          {waitReason(p.wait)}
          {holdersText(p.wait) && (
            <>
              <span className="faint"> · </span>
              {holdersText(p.wait)}
            </>
          )}
        </div>
      )}
      {several && p.runs.length > 0 && (
        <div className="rpm-check-runs">
          {p.runs.map((r, i) => (
            <div key={i} className={r.code !== 0 || r.timedOut ? 'rpm-line-fail' : 'dim'}>
              {r.repo} <span className="faint">·</span> <code className="rpm-check-cmd">{r.command}</code>{' '}
              <span className="faint">·</span> {r.timedOut ? 'timed out' : `exit ${r.code}`} <span className="faint">· {elapsed(r.ms)}</span>
            </div>
          ))}
        </div>
      )}
      {p.state === 'running' && (
        <pre className="rpm-line-text rpm-check-tail">{tail.length ? tail.join('\n') : 'no output yet'}</pre>
      )}
      {done && open && tail.length > 0 && <pre className="rpm-line-text rpm-check-tail">{tail.join('\n')}</pre>}
    </div>
  )
}
