// The Review tab of an executor (t2v3 A, B; t3v2 §3.3): settings before the
// first run; afterwards the status line with its buttons, the run picker, the
// quick filters, the findings table with the expanded row, History and the
// folded Settings. Standard components and metrics only — no dots, no header
// badges, no coloured rails.
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { elapsed, findingsMarkdown, type Entry, type RpmCommand, type RpmConfig, type RpmFinding, type RpmState, type RunSummary, type Severity, type VerdictTo } from '../core'
import { FindingText } from './FindingPopup'
import { CheckBlock } from './CheckView'
import { useRpmHost, useRpmHostOptional, type ReviewFocus } from './host'
import { errorText } from './errorText'
import {
  FILTERS,
  OWNER_TONE,
  SEVERITIES,
  STATE_LABEL,
  STATUS_BUTTON,
  actorLabel,
  clock,
  entryLine,
  historyMove,
  inFilter,
  markFiles,
  publishLine,
  startedAs,
  sortFindings,
  statusLine,
  where,
  type Filter,
  type SortKey
} from './labels'
import { SettingsBlock, settingsSummary } from './Settings'
import { useRpm, type RpmData } from './useRpm'

/** `focus` (set by `RpmHost.openReview` through the app): the run, row and
 *  filter to show; `onFocused` once they are shown (t2v3 D). `initialRun`: the
 *  run the tab opens on (a reviewer's own) instead of the last — read once, at
 *  mount, so it never pulls the tab back from a run picked or jumped to later. */
export function ReviewTab({
  executor,
  focus,
  onFocused,
  initialRun
}: {
  executor: string
  focus?: ReviewFocus | undefined
  onFocused?: (() => void) | undefined
  initialRun?: number | undefined
}) {
  // Everything local (run picked, filter, open row) belongs to one executor —
  // and to one pane: a caller showing one loop from several sessions (an
  // executor, its reviewers) keys this per session, so `initialRun` applies.
  return <ReviewTabOf key={executor} executor={executor} focus={focus} onFocused={onFocused} initialRun={initialRun} />
}

function ReviewTabOf({
  executor,
  focus,
  onFocused,
  initialRun
}: {
  executor: string
  focus: ReviewFocus | undefined
  onFocused: (() => void) | undefined
  initialRun: number | undefined
}) {
  const [run, setRun] = useState<number | undefined>(initialRun)
  const data = useRpm(executor, run)
  const lastRun = data.runs[data.runs.length - 1]?.run
  // A focus without a run means the last one: named here, so that a run
  // already on screen (an older one) does not take it before the last loads.
  const resolved = useMemo(() => resolveFocus(focus, data.loaded ? lastRun : undefined), [focus, data.loaded, lastRun])
  useEffect(() => {
    if (!focus) return
    setRun(focus.run === undefined || focus.run === lastRun ? undefined : focus.run)
    // Only a new focus moves the run; lastRun is read as it is then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus])
  return <ReviewTabView executor={executor} data={data} onRun={setRun} focus={resolved} onFocused={onFocused} />
}

/** The focus with its run named: none = the last run (`lastRun`, undefined while unknown — then it waits). */
export function resolveFocus(focus: ReviewFocus | undefined, lastRun: number | undefined): ReviewFocus | undefined {
  if (!focus || focus.run !== undefined) return focus
  return lastRun === undefined ? undefined : { ...focus, run: lastRun }
}

/** The tab over data already read — what `ReviewTab` shows (exported for the tests). */
export function ReviewTabView({
  executor,
  data,
  onRun,
  focus,
  onFocused
}: {
  executor: string
  data: RpmData
  onRun: (run: number | undefined) => void
  focus?: ReviewFocus | undefined
  onFocused?: (() => void) | undefined
}) {
  const { api, CatchUp, Presets } = useRpmHost()
  const [error, setError] = useState('')

  const act = (p: Promise<unknown>): Promise<boolean> =>
    p.then(
      () => {
        setError('')
        return true
      },
      (e: unknown) => {
        setError(errorText(e))
        return false
      }
    )
  const patch = (p: Partial<RpmConfig>): void => void act(api.rpmSetConfig(executor, p))

  if (!data.loaded) return <div className="ns-body"><span className="faint" role="status">Loading…</span></div>
  const err = error || data.error
  return (
    <div className="ns-body rpm-tab">
      {err && <div className="error rpm-error">{err}</div>}
      {CatchUp && <CatchUp executor={executor} />}
      {data.state ? (
        data.config && !data.config.enabled && !data.state.live ? (
          <>
            {/* Off, with no run left going: the settings come first — the
                switch, and the reviewer when it is what refuses "on" — and the
                runs below are history: shown, dimmed, taking no clicks until
                the review is on again. */}
            <SettingsBlock executor={executor} config={data.config} onPatch={patch} />
            <div className="rpm-run-off" inert>
              <RunView executor={executor} state={data.state} runs={data.runs} config={undefined} onRun={onRun} act={act} onPatch={patch} />
            </div>
          </>
        ) : (
          <>
            {/* Off while a run is still live: it finishes its step first, so
                its buttons (Stop) and its Settings fold stay. */}
            {data.config && !data.config.enabled && <OffBar config={data.config} onPatch={patch} />}
            {/* The app's presets stay on top, over the runs; without them the
                settings fold under the run as before. */}
            {Presets && data.config && <SettingsBlock executor={executor} config={data.config} onPatch={patch} />}
            <RunView
              executor={executor}
              state={data.state}
              runs={data.runs}
              config={Presets ? undefined : data.config}
              onRun={onRun}
              act={act}
              onPatch={patch}
              focus={focus}
              onFocused={onFocused}
            />
          </>
        )
      ) : (
        data.config && (
          <>
            <SettingsBlock executor={executor} config={data.config} onPatch={patch} />
            {data.config.enabled && (
              <div className="rpm-hint faint">The review starts after the executor's next turn that changes code.</div>
            )}
          </>
        )
      )}
    </div>
  )
}

/** Over a live run while the review is off: says so, and is the way back on. */
function OffBar({ config, onPatch }: { config: RpmConfig; onPatch: (p: Partial<RpmConfig>) => void }) {
  const { reviewerProblem } = useRpmHost()
  const problem = reviewerProblem(config.reviewer.agent)
  return (
    <div className="rpm-off">
      <span className="dim">Review is off: this run ends at its next step.</span>
      <button
        type="button"
        className="btn btn-xs"
        disabled={!!problem}
        title={problem}
        onClick={() => onPatch({ enabled: true })}
      >
        Turn on
      </button>
    </div>
  )
}

function RunView({
  executor,
  state,
  runs,
  config,
  onRun,
  act,
  onPatch,
  focus,
  onFocused
}: {
  executor: string
  state: RpmState
  runs: RunSummary[]
  config: RpmConfig | undefined
  onRun: (run: number | undefined) => void
  act: (p: Promise<unknown>) => Promise<boolean>
  onPatch: (p: Partial<RpmConfig>) => void
  focus?: ReviewFocus | undefined
  onFocused?: (() => void) | undefined
}) {
  const { api, Passed } = useRpmHost()
  // The badge counts what waits for you, so that is where the tab opens when
  // anything does (t2v3 B: the filter stands by itself).
  // A focus for another run waits for that run (the effect below).
  const mine = focus && (focus.run === undefined || focus.run === state.run) ? focus : undefined
  const [filter, setFilter] = useState<Filter>(
    mine?.filter ?? (mine?.finding ? 'all' : state.counts.you > 0 ? 'you' : held(state) ? 'executor' : 'all')
  )
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'severity', desc: true })
  const [open, setOpen] = useState<string | undefined>(mine?.finding)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  // Something new waits for you while the tab is open: show it.
  const you = state.counts.you
  const prevYou = useRef(you)
  useEffect(() => {
    if (you > 0 && prevYou.current === 0) setFilter('you')
    prevYou.current = you
  }, [you])
  // A hold came (requirements-rpm-review-entry §9.2): show what it holds, the findings for the executor.
  const isHeld = held(state)
  const prevHeld = useRef(isHeld)
  useEffect(() => {
    if (isHeld && !prevHeld.current && you === 0) setFilter('executor')
    prevHeld.current = isHeld
    // `you` is read as it is then: a call for you wins.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isHeld])

  // A link asked for a row or a filter (t2v3 D): shown once the run it names is here.
  const tableRef = useRef<HTMLTableElement>(null)
  useEffect(() => {
    if (!focus || (focus.run !== undefined && focus.run !== state.run)) return
    if (focus.filter) setFilter(focus.filter)
    else if (focus.finding) setFilter('all')
    if (focus.finding) {
      setOpen(focus.finding)
      const id = focus.finding
      requestAnimationFrame(() =>
        tableRef.current?.querySelector(`[data-fid="${id}"]`)?.scrollIntoView?.({ block: 'nearest' })
      )
    }
    onFocused?.()
    // onFocused is a fresh closure every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, state.run])

  const shown = sortFindings(state.findings.filter((f) => inFilter(f, filter)), sort.key, sort.desc)
  const head = (key: SortKey, label: string, width?: number): ReactNode => (
    <th
      className={sort.key === key ? 'sorted' : undefined}
      style={width ? { width } : undefined}
      onClick={() =>
        setSort((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: key === 'severity' || key === 'state' }))
      }
    >
      {label}
      {sort.key === key ? (sort.desc ? ' ▾' : ' ▴') : ''}
    </th>
  )

  return (
    <>
      <StatusBar executor={executor} state={state} runs={runs} onRun={onRun} act={act} />
      {/* The app's slot under `passed` (DPM's Approve): only on the last run, which is about the clone now. */}
      {Passed && state.status.phase === 'passed' && state.run === runs[runs.length - 1]?.run && <Passed executor={executor} />}

      <div className="chip-row rpm-filters">
        {FILTERS.map((f) => (
          <button key={f.id} type="button" className={`chip-btn ${filter === f.id ? 'on' : ''}`} onClick={() => setFilter(f.id)}>
            {f.label}
            <span className="rpm-n">{state.counts[f.id]}</span>
          </button>
        ))}
      </div>

      {shown.length ? (
        <table className="rpm-table" ref={tableRef}>
          <thead>
            <tr>
              {head('id', 'id', 52)}
              {head('severity', 'severity', 92)}
              {head('where', 'where', 190)}
              {head('claim', 'claim')}
              {head('state', 'state', 96)}
              {head('tries', 'tries', 56)}
            </tr>
          </thead>
          <tbody>
            {shown.map((f) => (
              <FindingRow
                key={f.id}
                finding={f}
                state={state}
                open={open === f.id}
                onToggle={() => setOpen(open === f.id ? undefined : f.id)}
                verdict={(to, comment) => act(api.rpmVerdict(executor, f.id, to, comment))}
                severity={(to, comment) => act(api.rpmSeverity(executor, f.id, to, comment))}
              />
            ))}
          </tbody>
        </table>
      ) : (
        <div className="rpm-hint faint">{state.findings.length ? 'Nothing here' : 'No findings yet'}</div>
      )}

      <Fold label="History" meta={`${state.journal.length} entries`} open={historyOpen} onToggle={() => setHistoryOpen(!historyOpen)}>
        <History executor={executor} run={state.run} journal={state.journal} />
      </Fold>
      {/* No config = the settings are shown elsewhere (above the runs: while the review is off, or under the app's presets). */}
      {config && (
        <SettingsBlock
          executor={executor}
          config={config}
          onPatch={onPatch}
          fold={(settings) => (
            <Fold
              label="Settings"
              meta={settingsSummary(config)}
              open={settingsOpen}
              onToggle={() => setSettingsOpen(!settingsOpen)}
            >
              {settings}
            </Fold>
          )}
        />
      )}
    </>
  )
}

// --- the status line ---------------------------------------------------------------------

function StatusBar({
  executor,
  state,
  runs,
  onRun,
  act
}: {
  executor: string
  state: RpmState
  runs: RunSummary[]
  onRun: (run: number | undefined) => void
  act: (p: Promise<unknown>) => Promise<boolean>
}) {
  const { api, confirm, openDiff, scopeOf } = useRpmHost()
  const [output, setOutput] = useState(false)
  const [menu, setMenu] = useState<'runs' | 'more' | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const line = statusLine(state)
  const st = state.status
  const last = runs[runs.length - 1]?.run
  // A review entry: what it started as, from its `start` alone (requirements-rpm-review-entry §9.3).
  const origin = startedAs(state.journal)

  const command = async (cmd: RpmCommand): Promise<void> => {
    if (
      cmd === 'stop' &&
      !(await confirm('Stop this review run? The executor keeps its changes; the next turn with changes starts a new run.', {
        title: 'Stop review',
        confirmText: 'Stop',
        danger: true
      }))
    )
      return
    await act(api.rpmCommand(executor, cmd))
  }
  const sendNote = async (): Promise<void> => {
    if (!note?.trim()) return
    if (await act(api.rpmNote(executor, note.trim()))) setNote(null)
  }

  return (
    <>
      <div className="rpm-status">
        <span>{line.text}</span>
        {line.marked !== undefined && (
          <>
            <span className="faint">·</span>
            {state.mark ? (
              <button type="button" className="btn-link rpm-link" onClick={() => {
                  const scope = scopeOf(executor)
                  if (scope) openDiff(scope.ws, scope.task, markFiles(state.mark!))
                }}>
                marked {line.marked} {line.marked === 1 ? 'file' : 'files'}
              </button>
            ) : (
              <span className="dim">marked {line.marked} {line.marked === 1 ? 'file' : 'files'}</span>
            )}
          </>
        )}
        {line.output && (
          <>
            <span className="faint">·</span>
            <button type="button" className="btn-link rpm-link" onClick={() => setOutput(!output)}>
              output {output ? '▾' : '▸'}
            </button>
          </>
        )}
        <span className="faint">·</span>
        <Menu
          open={menu === 'runs'}
          onToggle={() => setMenu(menu === 'runs' ? null : 'runs')}
          onClose={() => setMenu(null)}
          button={<span className="dim">run {state.run} ▾</span>}
        >
          {[...runs].reverse().map((r) => (
            <button
              key={r.run}
              type="button"
              className={`menu-item ${r.run === state.run ? 'active' : ''}`}
              onClick={() => {
                onRun(r.run === last ? undefined : r.run)
                setMenu(null)
              }}
            >
              run {r.run}
              <span className="menu-meta">
                {r.result} · {r.findings} {r.findings === 1 ? 'finding' : 'findings'} · {clock(r.startedAt)}
              </span>
            </button>
          ))}
        </Menu>
        {state.live && (
          <>
            <span className="faint">·</span>
            <span className="dim">
              reviews {st.reviewsSinceYou} of {state.config.reviews}
            </span>
          </>
        )}
        {st.lastCheck && st.phase !== 'check' && (
          <>
            <span className="faint">·</span>
            {line.output || st.lastCheck.skipped ? (
              <span className="dim">check {st.lastCheck.skipped ? 'skipped' : st.lastCheck.ok ? 'passed' : 'failed'}</span>
            ) : (
              // The last check's commands, codes, times and output, on the spot.
              <button type="button" className="btn-link rpm-link dim" onClick={() => setOutput(!output)}>
                check {st.lastCheck.ok ? 'passed' : 'failed'} {output ? '▾' : '▸'}
              </button>
            )}
          </>
        )}
        <span className="spacer" />
        {line.buttons.map((b) => (
          <button
            key={b}
            type="button"
            className={`btn btn-xs ${b === 'stop' ? 'btn-danger-text' : ''}`}
            onClick={() => void command(STATUS_BUTTON[b].cmd)}
          >
            {STATUS_BUTTON[b].label}
          </button>
        ))}
        {state.live && (
          <Menu
            open={menu === 'more'}
            onToggle={() => setMenu(menu === 'more' ? null : 'more')}
            onClose={() => setMenu(null)}
            button={<span className="btn btn-xs">⋯</span>}
            right
          >
            <button type="button" className="menu-item" onClick={() => { setMenu(null); void command('rerun-check') }}>
              Run the check again
            </button>
            <button type="button" className="menu-item" onClick={() => { setMenu(null); void command('rerun-review') }}>
              Review again
            </button>
            {origin && (
              // On demand only (§11): a base branch that advanced is never looked for by itself.
              <button type="button" className="menu-item" onClick={() => { setMenu(null); void command('rebase') }}>
                Re-base on the latest base branch
              </button>
            )}
            <button type="button" className="menu-item" onClick={() => { setMenu(null); setNote('') }}>
              Note to the executor…
            </button>
          </Menu>
        )}
      </div>
      {origin && (
        <div className="rpm-hint dim">
          {origin}
          {state.pr && (
            <>
              {' · '}
              <span className="faint">{state.pr.title}</span>
            </>
          )}
        </div>
      )}
      {/* The check in progress: its wait (place, what holds the machine) or its command and output. */}
      {st.phase === 'check' && st.check && state.live && <CheckBlock progress={st.check} />}
      {(line.held || state.publish) && <HeldBar executor={executor} state={state} held={!!line.held} act={act} />}
      {output && <CheckOutput journal={state.journal} />}
      {note !== null && (
        <div className="rpm-acts rpm-note">
          <input
            className="input"
            autoFocus
            placeholder="goes to the executor with its next message…"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void sendNote()
              if (e.key === 'Escape') setNote(null)
            }}
          />
          <button type="button" className="btn btn-xs" disabled={!note.trim()} onClick={() => void sendNote()}>
            Add note
          </button>
          <button type="button" className="btn btn-xs btn-text" onClick={() => setNote(null)}>
            Cancel
          </button>
        </div>
      )}
    </>
  )
}

const held = (s: RpmState): boolean => s.status.phase === 'called' && s.status.why === 'review-held'

/** A hold after a review (requirements-rpm-review-entry §9.2): copy the findings as markdown, publish
 *  them to the run's PR, and the last publish's result. Continue and Stop are the status line's buttons. */
function HeldBar({
  executor,
  state,
  held,
  act
}: {
  executor: string
  state: RpmState
  held: boolean
  act: (p: Promise<unknown>) => Promise<boolean>
}) {
  const { api, confirm } = useRpmHost()
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null)
  const pub = state.publish
  const pr = state.pr
  const must = state.findings.filter((f) => f.state === 'must').length
  const copy = (): void => {
    navigator.clipboard.writeText(findingsMarkdown(state)).then(
      () => setCopied('ok'),
      () => setCopied('failed')
    )
  }
  const publish = async (): Promise<void> => {
    if (!pr) return
    const what = must ? `${must} ${must === 1 ? 'finding' : 'findings'} you require to be fixed (must)` : 'a review saying no findings are required to be fixed'
    const again = pub?.url ? `\n\nAn earlier publish is at ${pub.url}; this posts another review.` : ''
    const ok = await confirm(`Post ${what} to pull request #${pr.number} (${pr.owner}/${pr.name}) as a GitHub review comment, under your account?${again}`, {
      title: 'Publish to PR',
      confirmText: 'Publish'
    })
    if (ok) await act(api.rpmPublish(executor, state.run))
  }
  return (
    <div className="rpm-acts">
      {held && (
        <button type="button" className="btn btn-xs" onClick={copy}>
          {copied === 'ok' ? 'Copied' : copied === 'failed' ? 'Copy failed' : 'Copy as markdown'}
        </button>
      )}
      {held && pr && state.live && (
        <button type="button" className="btn btn-xs" disabled={pub?.pending} onClick={() => void publish()}>
          Publish to PR…
        </button>
      )}
      {pub && <span className="dim">{publishLine(pub)}</span>}
    </div>
  )
}

/** The last check on the spot (t2v3 D): every command with its code and time, the failing ones' output
 *  (a green check's output too: what it ran is worth seeing). */
function CheckOutput({ journal }: { journal: Entry[] }) {
  const check = [...journal].reverse().find((e) => e.kind === 'check')
  const fail = [...journal].reverse().find((e) => e.kind === 'fail')
  const detail = fail?.kind === 'fail' && fail.reason === 'check-error' ? fail.detail : ''
  return <pre className="env-log rpm-output">{[detail, checkText(check)].filter(Boolean).join('\n\n') || 'no check output'}</pre>
}

/** A check entry's commands with their code, time and output tail: the failing ones' when it is red. */
export function checkText(check: Entry | undefined): string {
  if (check?.kind !== 'check' || check.skipped) return ''
  return check.runs
    .filter((r) => check.ok || r.code !== 0 || r.timedOut)
    .map((r) => {
      const waited = r.waitedMs && r.waitedMs >= 1000 ? `, waited ${elapsed(r.waitedMs)} for resources` : ''
      return `${r.repo} $ ${r.command} → ${r.timedOut ? 'timed out' : `exit ${r.code}`} (${elapsed(r.ms)}${waited})\n${r.tail.join('\n')}`
    })
    .join('\n\n')
}

// --- the findings table --------------------------------------------------------------------

function FindingRow({
  finding: f,
  state,
  open,
  onToggle,
  verdict,
  severity
}: {
  finding: RpmFinding
  state: RpmState
  open: boolean
  onToggle: () => void
  verdict: (to: VerdictTo, comment?: string) => Promise<boolean>
  severity: (to: Severity, comment?: string) => Promise<boolean>
}) {
  const { openFile, openChat } = useRpmHost()
  const detailsId = useId()
  const [comment, setComment] = useState('')
  const [sevMenu, setSevMenu] = useState(false)
  const c = comment.trim() || undefined
  const done = (ok: boolean): void => {
    if (ok) setComment('')
  }
  return (
    <>
      <tr className={`rpm-row ${open ? 'open' : ''}`} data-fid={f.id} onClick={onToggle}>
        <td className="mono">
          <button
            type="button"
            className="btn-link rpm-finding-toggle"
            aria-expanded={open}
            aria-controls={detailsId}
            onClick={(e) => {
              e.stopPropagation()
              onToggle()
            }}
          >
            {f.id}
            <span className="faint" aria-hidden="true"> {open ? '▾' : '▸'}</span>
          </button>
        </td>
        <td className={`rpm-sev rpm-sev-${f.severity}`}>{f.severity}</td>
        <td>
          {f.file && (
            <button
              type="button"
              className="btn-link rpm-link mono"
              onClick={(e) => {
                e.stopPropagation()
                openFile(f.file!, f.line)
              }}
            >
              {where(f)}
            </button>
          )}
        </td>
        <td>{f.claim}</td>
        <td className={OWNER_TONE[f.owner]}>{STATE_LABEL[f.state]}</td>
        <td className="faint">
          {f.attempts}/{state.config.attempts}
        </td>
      </tr>
      <tr className="rpm-x" hidden={!open}>
        <td id={detailsId} colSpan={6}>
          {open && (<>
            <div className="rpm-hist">
              {f.history.map((h, i) => (
                <div key={`${h.seq}-${i}`} className={`rpm-hist-row ${h.ignored ? 'faint' : ''}`}>
                  <span className="rpm-t">{clock(h.at)}</span>
                  <span className="rpm-w">
                    {h.chat ? (
                      <button type="button" className="btn-link rpm-link" onClick={() => openChat(h.chat!.sessionId, h.chat!.entryId)}>
                        {actorLabel(h.by, h.review)}
                      </button>
                    ) : (
                      // Your moves and lines no longer in a chat log have no message to open.
                      actorLabel(h.by, h.review)
                    )}
                    {' · '}
                    {historyMove(h, i === 0)}
                  </span>
                  {/* The finding's own text (the scenario) on its first line, always: an imported finding's first
                      history item carries its provenance and the thread's replies, which must not hide the
                      PR comment itself. */}
                  {i === 0 && h.comment ? (
                    <span className="rpm-hist-text">
                      <span>{f.scenario}</span>
                      <span className="faint">{h.comment}</span>
                    </span>
                  ) : (
                    <span>{i === 0 ? f.scenario : h.comment}</span>
                  )}
                </div>
              ))}
              {!f.history.length && <span className="faint">{f.scenario}</span>}
            </div>
            {state.live && (
              <div className="rpm-acts">
                <input
                  className="input"
                  placeholder="comment…"
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                />
                <button type="button" className="btn btn-xs" onClick={() => void verdict('must', c).then(done)}>
                  Must do
                </button>
                <button type="button" className="btn btn-xs" onClick={() => void verdict('reject', c).then(done)}>
                  Reject
                </button>
                <button type="button" className="btn btn-xs" onClick={() => void verdict('defer', c).then(done)}>
                  Defer
                </button>
                <span className="faint">·</span>
                <Menu
                  open={sevMenu}
                  onToggle={() => setSevMenu(!sevMenu)}
                  onClose={() => setSevMenu(false)}
                  button={<span className="btn btn-xs">{f.severity} ▾</span>}
                >
                  {SEVERITIES.map((s) => (
                    <button
                      key={s}
                      type="button"
                      className={`menu-item ${s === f.severity ? 'active' : ''}`}
                      onClick={() => {
                        setSevMenu(false)
                        if (s !== f.severity) void severity(s, c).then(done)
                      }}
                    >
                      {s}
                    </button>
                  ))}
                </Menu>
              </div>
            )}
          </>)}
        </td>
      </tr>
    </>
  )
}

// --- History, folds, menus -----------------------------------------------------------------------

/** Review → History (exported for the tests). */
export function History({ executor, run, journal }: { executor: string; run: number; journal: Entry[] }) {
  // A failed check's output opens on the spot (t2v3 D, "output").
  const [outputs, setOutputs] = useState<ReadonlySet<number>>(new Set())
  const toggle = (seq: number): void =>
    setOutputs((o) => {
      const next = new Set(o)
      if (!next.delete(seq)) next.add(seq)
      return next
    })
  const agentName = useRpmHostOptional()?.agentName
  let reviews = 0
  return (
    <div className="rpm-hist">
      {journal.map((e) => {
        if (e.kind === 'review') reviews++
        return (
          <div key={e.seq} className="rpm-hist-row">
            <span className="rpm-t">{clock(e.at)}</span>
            <span className="rpm-w">{actorLabel(e.by, e.kind === 'review' ? reviews : undefined)}</span>
            <span>
              <FindingText executor={executor} run={run} text={entryLine(e, reviews, agentName)} />
              {e.comment && <span className="dim"> — {e.comment}</span>}
              {e.kind === 'check' && !e.ok && (
                <>
                  <span className="faint"> · </span>
                  <button type="button" className="btn-link rpm-link" aria-expanded={outputs.has(e.seq)} onClick={() => toggle(e.seq)}>
                    output {outputs.has(e.seq) ? '▾' : '▸'}
                  </button>
                </>
              )}
              {outputs.has(e.seq) && <pre className="env-log rpm-output">{checkText(e) || 'no check output'}</pre>}
            </span>
          </div>
        )
      })}
    </div>
  )
}

function Fold({
  label,
  meta,
  open,
  onToggle,
  children
}: {
  label: string
  meta: string
  open: boolean
  onToggle: () => void
  children: ReactNode
}) {
  return (
    <div className="rpm-fold">
      <button type="button" className="rpm-fold-head" onClick={onToggle} aria-expanded={open}>
        <span className="faint">{open ? '▾' : '▸'}</span>
        <span className="seclabel">{label}</span>
        <span className="faint rpm-fold-meta">{meta}</span>
      </button>
      {open && <div className="rpm-fold-body">{children}</div>}
    </div>
  )
}

/** A button with a `.menu` under it; closes on a click outside. */
function Menu({
  open,
  onToggle,
  onClose,
  button,
  right,
  children
}: {
  open: boolean
  onToggle: () => void
  onClose: () => void
  button: ReactNode
  right?: boolean
  children: ReactNode
}) {
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    document.addEventListener('mousedown', down)
    return () => document.removeEventListener('mousedown', down)
  }, [open, onClose])
  return (
    <span className="rpm-menu-wrap" ref={ref}>
      <button type="button" className="rpm-menu-btn" aria-haspopup aria-expanded={open} onClick={onToggle}>
        {button}
      </button>
      {open && <div className={`menu rpm-menu ${right ? 'rpm-menu-right' : ''}`}>{children}</div>}
    </span>
  )
}
