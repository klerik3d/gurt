import { useEffect, useId, useState, type CSSProperties } from 'react'
import type { SessionSnapshot, Tree } from '../../../shared/types'
import {
  HEX_COLOR_RE,
  LABEL_MAX_LENGTH,
  LABEL_PALETTE,
  PROACTIVE_BOUNDS,
  isPendingScope,
  cronError,
  quietRunsText,
  type ProactiveConfig,
  type ProactiveRun
} from '../../../shared/proactive'
import { LabelTag } from './tags'
import { alertDialog, confirmDialog } from '../dialog'
import { errorText } from '../errorText'
import { logErr } from '../log'
import { run } from '../async'
import { ConfigTab } from './ConfigTab'
import { Dot, Icon, InfoDot } from './icons'
import { OUTCOME_TONE, everyLabel, proactiveDot, runTime } from './ProactiveSidebar'
import { TopicPicker, useEventTopics } from './TopicPicker'

/** One line of the run history: how it ended and what it did. A fold of quiet
 *  runs (agent events §7) and a fold of skipped slots read as one line each. */
function runText(r: ProactiveRun, now: number): string {
  // The fold's time is its latest run; the text says since when.
  if (r.quiet) return quietRunsText(r.quiet, now)
  if (r.outcome === 'skipped') {
    const why = r.skip === 'unheard' ? 'nobody listens' : (r.summary ?? '')
    const until = r.endedAt && r.endedAt !== r.startedAt ? ` · last ${runTime(r.endedAt)}` : ''
    return `skipped${why ? ` — ${why}` : ''}${until}`
  }
  const did = [
    r.emitted ? `${r.emitted} event${r.emitted === 1 ? '' : 's'}` : '',
    r.proposed.length ? `${r.proposed.length} raised` : '',
    r.attached.length ? `${r.attached.length} attached` : ''
  ].filter(Boolean)
  const detail = r.error ?? r.summary
  return [r.outcome, did.join(', '), detail].filter(Boolean).join(' — ')
}

type NumberKey = keyof typeof PROACTIVE_BOUNDS
const NUMBER_KEYS = Object.keys(PROACTIVE_BOUNDS) as NumberKey[]

/** Rows a list shows before "show more", and how many more each click adds. */
const PAGE = 10

const time = (iso: string | undefined): string =>
  iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' }) : '—'

/** One proactive agent: its schedule, its template's instructions and
 *  configuration, its runs, and what it raised (docs/design-proactive-agents.md
 *  §7). */
export function ProactivePane({
  tree,
  ws,
  name,
  snapshots,
  onSelectTask,
  onDeleted
}: {
  tree: Tree | null
  ws: string
  name: string
  snapshots: Record<string, SessionSnapshot>
  onSelectTask: (ws: string, task: string) => void
  onDeleted: () => void
}) {
  const wsData = tree?.workspaces.find((w) => w.name === ws)
  const agent = wsData?.proactive.find((a) => a.name === name)
  const templateId = agent?.config.templateId
  const template = agent?.sessions.find((s) => s.id === templateId)

  // The template's full snapshot (ConfigTab reads one); kept fresh by the
  // `session-changed` pushes App folds into `snapshots`.
  const [fetched, setFetched] = useState<SessionSnapshot | undefined>(undefined)
  useEffect(() => {
    setFetched(undefined)
    if (!templateId) return
    let live = true
    window.gurt
      .sessionSnapshot(templateId)
      .then((s) => live && setFetched(s))
      .catch(logErr('sessionSnapshot'))
    return () => {
      live = false
    }
  }, [templateId])
  const snapshot = (templateId && snapshots[templateId]) || fetched

  const [numbers, setNumbers] = useState<Record<NumberKey, string>>(
    {} as Record<NumberKey, string>
  )
  const configKey = agent ? JSON.stringify(agent.config) : ''
  useEffect(() => {
    if (!agent) return
    setNumbers(Object.fromEntries(NUMBER_KEYS.map((k) => [k, String(agent.config[k])])) as Record<NumberKey, string>)
    // Re-seeded whenever the stored config changes, and only then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configKey])

  const instructionsLabelId = useId()
  const [prompt, setPrompt] = useState(template?.startPrompt ?? '')
  useEffect(() => setPrompt(template?.startPrompt ?? ''), [template?.startPrompt])

  const [cron, setCron] = useState('')
  useEffect(() => setCron(agent?.config.cron ?? ''), [agent?.config.cron])
  const [labelText, setLabelText] = useState('')
  const [labelHex, setLabelHex] = useState('')
  const labelKey = JSON.stringify(agent?.config.label ?? null)
  useEffect(() => {
    setLabelText(agent?.config.label?.text ?? '')
    setLabelHex(agent?.config.label?.color ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [labelKey])
  const [advanced, setAdvanced] = useState(false)
  const [scopesShown, setScopesShown] = useState(PAGE)
  const [runsShown, setRunsShown] = useState(PAGE)
  const topics = useEventTopics(ws)

  if (!agent) return <div className="pane-note">Proactive agent not found</div>

  // The history the sidebar cannot show: the runs whose sessions are gone
  // (skips, quiet folds, collected runs). The kept ones are listed under the
  // agent there, so they are not repeated here.
  const kept = new Set(agent.sessions.filter((s) => !s.template).map((s) => s.id))
  const history = agent.state.runs.filter((r) => !kept.has(r.id))

  const update = (patch: Partial<ProactiveConfig>): void => {
    window.gurt.proactiveUpdate(ws, name, patch).catch((e: unknown) => alertDialog(errorText(e)))
  }
  const commitNumber = (key: NumberKey): void => {
    const n = Number(numbers[key])
    if (!Number.isFinite(n) || numbers[key].trim() === '') {
      setNumbers((prev) => ({ ...prev, [key]: String(agent.config[key]) }))
      return
    }
    if (n !== agent.config[key]) update({ [key]: n })
  }
  /** One setting, inline in the sentence that reads it. */
  const numberInput = (key: NumberKey, label: string) => (
    <input
      type="number"
      className="tp-cap-input"
      aria-label={label}
      min={PROACTIVE_BOUNDS[key][0]}
      max={PROACTIVE_BOUNDS[key][1]}
      value={numbers[key] ?? ''}
      onChange={(e) => setNumbers((prev) => ({ ...prev, [key]: e.target.value }))}
      onBlur={() => commitNumber(key)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
      }}
    />
  )

  const label = agent.config.label
  const setLabel = (text: string, color: string): void => update({ label: { text, color } })
  const commitLabelText = (): void => {
    const text = labelText.trim()
    if (text === (label?.text ?? '')) return
    setLabel(text, label?.color ?? LABEL_PALETTE[0]!.color)
  }
  const commitHex = (): void => {
    const hex = labelHex.trim()
    if (!label || hex.toLowerCase() === label.color) return
    if (HEX_COLOR_RE.test(hex)) setLabel(label.text, hex)
    else setLabelHex(label.color)
  }

  const dot = proactiveDot(agent)
  // The scopes this agent raised that still exist; deleting one is closing it.
  const scopes = (wsData?.tasks ?? [])
    .filter((t) => t.origin?.agent === name)
    .sort((a, b) => (b.origin?.createdAt ?? '').localeCompare(a.origin?.createdAt ?? ''))
  const waiting = scopes.filter((t) => isPendingScope(t.sessions)).length

  const del = async (): Promise<void> => {
    const ok = await confirmDialog(
      `Delete the proactive agent "${name}"? Its template, its runs and its history go with it. ` +
        'The scopes it raised stay.',
      { title: 'Delete proactive agent', confirmText: 'Delete', danger: true }
    )
    if (!ok) return
    await window.gurt.removeTask(ws, name)
    onDeleted()
  }

  return (
    <div className="task-pane">
      <div className="chat-head">
        <span className="chat-title">
          <span className="dim">
            {ws} /
          </span>{' '}
          {name}
        </span>
        {label && <LabelTag label={label} />}
        <Dot tone={dot.tone} pulse={dot.pulse} hollow={dot.hollow} />
        <span className="dim pa-head-status">
          {agent.activeRun
            ? 'running now'
            : agent.config.enabled
              ? `${agent.config.cron ?? everyLabel(agent.config.everyMinutes)} · next ${time(agent.nextRunAt)}`
              : 'off'}
        </span>
        <span className="spacer" />
        <button
          className={`btn btn-sm ${agent.config.enabled ? '' : 'btn-primary'}`}
          onClick={() => update({ enabled: !agent.config.enabled })}
          title={agent.config.enabled ? 'Stop running on schedule' : 'Start running on schedule'}
        >
          {agent.config.enabled ? 'Turn off' : 'Turn on'}
        </button>
        <button
          className="btn btn-sm"
          disabled={!!agent.activeRun}
          title={agent.activeRun ? 'A run is going' : 'Start one run now, whatever the schedule says'}
          onClick={run(() =>
            window.gurt
              .proactiveRunNow(ws, name)
              .then(() => undefined)
              .catch((e: unknown) => alertDialog(errorText(e)))
          )}
        >
          Run now
        </button>
        <button className="icon-sq bordered" title="Delete this proactive agent" onClick={run(del)}>
          <Icon name="trash" size={13} />
        </button>
      </div>

      <div className="tp-body">
        <div className="tp-section">
          <div className="seclabel-row">
            <span className="seclabel">SCHEDULE</span>
            <InfoDot
              text={
                'Runs start by themselves while the agent is on — everything a run raises waits for you ' +
                'as a draft, unless auto run is checked. They happen only while gurt is open; runs missed while it was closed become one run.'
              }
            />
          </div>
          <div className="pa-phrase">
            <span>Cron</span>
            <input
              className="input mono pa-cron"
              aria-label="Cron schedule"
              placeholder="0 * * * *"
              value={cron}
              aria-invalid={!!cron && !!cronError(cron)}
              onChange={(e) => setCron(e.target.value)}
              onBlur={() => { if (cron.trim() && !cronError(cron) && cron.trim() !== agent.config.cron) update({ cron: cron.trim() }) }}
              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
            />
            <InfoDot text="minute hour day month weekday · local timezone. Examples: 0 * * * * (hourly), 0 9 * * 1-5 (weekdays at 09:00). Supports *, lists, ranges and /steps." />
            {cron && cronError(cron) && <span role="alert">{cronError(cron)}</span>}
            {!agent.config.cron && <span className="dim">currently {everyLabel(agent.config.everyMinutes)}; enter cron to change</span>}
            <span className="pa-dotsep">·</span>
            <span>at most</span>
            {numberInput('maxPendingScopes', 'at most waiting scopes')}
            <span>waiting scopes</span>
            <span className="dim pa-now">
              (now {waiting}/{agent.config.maxPendingScopes})
            </span>
            <InfoDot
              text={
                'Scopes waiting for you: every session still a draft. At this many a run is skipped, and a ' +
                'run in progress raises no more — it picks up the rest next time. Launch or delete scopes to make room.'
              }
            />
          </div>
          <label className="rv-check">
            <input
              type="checkbox"
              checked={agent.config.autoRun}
              onChange={(e) => update({ autoRun: e.target.checked })}
            />
            <span>Auto run</span>
            <span className="tag">experimental</span>
            <InfoDot
              text={
                'An exception to "drafts are approval": the sessions of every scope this agent raises are queued ' +
                'at once, without waiting for you. Such scopes no longer count as waiting, so the waiting limit does ' +
                'not slow the agent down.'
              }
            />
          </label>
          <button type="button" className="btn-link pa-advanced" onClick={() => setAdvanced((v) => !v)}>
            <Icon name="chevron" size={11} className={advanced ? '' : 'chev-closed'} />
            Advanced
          </button>
          {advanced && (
            <div className="pa-phrase">
              <span>Cancel a run after</span>
              {numberInput('maxRunMinutes', 'run timeout (minutes)')}
              <span>min</span>
              <InfoDot text="A run still going after this long is cancelled and recorded as timed out." />
              <span className="pa-dotsep">·</span>
              <span>keep</span>
              {numberInput('keepRuns', 'runs kept')}
              <span>runs</span>
              <InfoDot
                text={
                  'Finished run sessions kept, to read or talk to; older ones are deleted. Their summary stays ' +
                  'in the saved history.'
                }
              />
            </div>
          )}
        </div>

        <div className="tp-sep" />

        <div className="tp-section">
          <div className="seclabel-row">
            <span className="seclabel">EVENTS</span>
            <InfoDot
              text={
                'An event producer publishes what it finds to topics with `emit_event`, one event per item, and ' +
                'orchestrators that subscribe to a topic wake on it. Its runs that publish, raise and attach ' +
                'nothing fold into one quiet line, and it is not skipped when the waiting limit is reached. ' +
                'Before leaving a producer with a Slack connector on by itself, run it by hand and check that a ' +
                'post is refused. Topics are defined in Settings → Events.'
              }
            />
          </div>
          <div className="pa-phrase">
            <span>Emits</span>
            <TopicPicker
              label="Emits"
              topics={topics}
              builtIns={false}
              selected={agent.config.emits ?? []}
              onChange={(next) => update({ emits: next })}
            />
          </div>
          <label className="rv-check">
            <input
              type="checkbox"
              checked={!!agent.config.onlyWhenSubscribed}
              disabled={!agent.config.emits?.length}
              title={agent.config.emits?.length ? undefined : 'Pick a topic it emits first'}
              onChange={(e) => update({ onlyWhenSubscribed: e.target.checked })}
            />
            <span>Run only while someone listens</span>
            <InfoDot
              text={
                'A run starts only while an orchestrator that is running and not paused subscribes to one of the ' +
                'topics it emits; otherwise the slot is skipped as "nobody listens". When such an orchestrator ' +
                'starts or resumes, a missed slot runs at once.'
              }
            />
          </label>
        </div>

        <div className="tp-sep" />

        <div className="tp-section">
          <div className="seclabel-row">
            <span className="seclabel">LABEL</span>
            <InfoDot text="A short word shown in the sidebar on every scope this agent raises, and next to the agent. Clear the word to remove the label." />
          </div>
          <div className="label-editor">
            <input
              className="input label-text"
              aria-label="Label text"
              placeholder="label"
              maxLength={LABEL_MAX_LENGTH}
              value={labelText}
              onChange={(e) => setLabelText(e.target.value)}
              onBlur={commitLabelText}
              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
            />
            {LABEL_PALETTE.map((c) => (
              <button
                key={c.color}
                type="button"
                className={`label-swatch${label?.color === c.color ? ' on' : ''}`}
                style={{ '--label': c.color } as CSSProperties}
                title={c.name}
                aria-label={c.name}
                disabled={!label}
                onClick={() => label && setLabel(label.text, c.color)}
              />
            ))}
            <input
              className="input mono label-hex"
              aria-label="Label colour, #rrggbb"
              placeholder="#rrggbb"
              disabled={!label}
              aria-invalid={!!labelHex && !HEX_COLOR_RE.test(labelHex.trim())}
              value={labelHex}
              onChange={(e) => setLabelHex(e.target.value)}
              onBlur={commitHex}
              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
            />
            {label && <LabelTag label={label} />}
          </div>
        </div>

        <div className="tp-sep" />

        <div className="tp-section">
          <div className="seclabel-row">
            <span className="seclabel" id={instructionsLabelId}>INSTRUCTIONS</span>
            <InfoDot
              text={
                'What to watch, what to raise, and what to leave out. A scope you delete may come back on a ' +
                'later run — exclude what you never want raised here (or at the source).'
              }
            />
          </div>
          <textarea
            aria-labelledby={instructionsLabelId}
            className="draft-prompt"
            rows={8}
            value={prompt}
            disabled={!template}
            onChange={(e) => setPrompt(e.target.value)}
            onBlur={() => {
              if (template && prompt !== template.startPrompt)
                window.gurt.sessionEditPrompt(template.id, prompt).catch(logErr('sessionEditPrompt'))
            }}
          />
        </div>

        <div className="tp-sep" />

        <div className="tp-section">
          <div className="seclabel-row">
            <span className="seclabel">RUN CONFIGURATION</span>
            <InfoDot text="Each run is a copy of this. MCP servers are its sources; repos are read-only context." />
          </div>
          {snapshot && tree ? (
            <ConfigTab tree={tree} snapshot={snapshot} />
          ) : (
            <div className="tp-empty" role="status">{template ? 'Loading…' : 'The template session is missing'}</div>
          )}
        </div>

        <div className="tp-sep" />

        <div className="tp-section">
          <div className="seclabel-row">
            <span className="seclabel">RAISED SCOPES</span>
            {scopes.length > 0 && (
              <span className="dim pa-now">
                {waiting} waiting · {scopes.length - waiting} in progress
              </span>
            )}
            <InfoDot text="Scopes this agent raised that still exist. Deleting a scope closes it." />
          </div>
          {!scopes.length && <div className="tp-dashed">Nothing waiting or in progress</div>}
          {scopes.slice(0, scopesShown).map((t) => {
            const pending = isPendingScope(t.sessions)
            return (
              <div key={t.name} className="queue-row pa-scope">
                <Dot tone={pending ? 'accent' : 'green'} hollow={!pending} />
                <button type="button" className="btn-link queue-title clickable" onClick={() => onSelectTask(ws, t.name)}>
                  {t.origin?.title ?? t.name}
                </button>
                <span className="dim mono">{t.name}</span>
                <span className="spacer" />
                <span className={pending ? 'pa-state' : 'pa-state dim'}>{pending ? 'waiting for you' : 'in progress'}</span>
              </div>
            )
          })}
          {scopes.length > scopesShown && (
            <button type="button" className="btn-link pa-more" onClick={() => setScopesShown((n) => n + PAGE * 2)}>
              show more ({scopes.length - scopesShown})
            </button>
          )}
        </div>

        <div className="tp-sep" />

        <div className="tp-section">
          <div className="seclabel-row">
            <span className="seclabel">HISTORY</span>
            <InfoDot text="Runs whose sessions are no longer kept, newest first. Skipped slots in a row are one line, and so are an event producer's quiet runs (finished, and published, raised and attached nothing). The runs still kept are listed under the agent in the sidebar." />
          </div>
          {!history.length && <div className="tp-dashed">Nothing yet</div>}
          <ul className="pa-runs">
            {history.slice(0, runsShown).map((r) => {
              const folded = !!r.quiet || r.outcome === 'skipped'
              const text = runText(r, Date.now())
              return (
                <li key={r.id} className={`queue-row pa-run${folded ? ' folded' : ''}`}>
                  <Dot tone={r.quiet ? 'faint' : OUTCOME_TONE[r.outcome]} pulse={r.outcome === 'running'} hollow={folded} />
                  <span className="mono dim pa-run-time">{runTime(r.quiet ? (r.endedAt ?? r.startedAt) : r.startedAt)}</span>
                  <span className="pa-run-text" title={text}>
                    {text}
                  </span>
                </li>
              )
            })}
          </ul>
          {history.length > runsShown && (
            <button type="button" className="btn-link pa-more" onClick={() => setRunsShown((n) => n + PAGE * 2)}>
              show more ({history.length - runsShown})
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
