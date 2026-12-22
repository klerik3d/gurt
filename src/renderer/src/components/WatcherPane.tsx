import { useEffect, useId, useState, type ReactNode } from 'react'
import type { SessionSnapshot, Tree } from '../../../shared/types'
import {
  WATCHER_BOUNDS,
  clockText,
  formatCountdown,
  watcherActive,
  watcherStatusOf,
  type ActiveWatch,
  type WatcherConfig
} from '../../../shared/watchers'
import { LabelTag } from './tags'
import { alertDialog, confirmDialog } from '../dialog'
import { errorText } from '../errorText'
import { logErr } from '../log'
import { run } from '../async'
import { ConfigTab } from './ConfigTab'
import type { ComposerNote } from './Chat'
import { Dot, Icon, InfoDot } from './icons'
import { WATCHER_TONE } from './WatcherSidebar'
import { TopicPicker, useEventTopics, useLastEvent } from './TopicPicker'
import { orchestratorStartText } from '../../../shared/agentEvents'

/** "Watching `cmd` every 60 s for exit0 · 21 checks · last "RUNNING" 14:31 · times out in 12:00" (§5.3). */
function watchLine(watch: ActiveWatch, now: number): string {
  const cmd = watch.command.length > 60 ? `${watch.command.slice(0, 59)}…` : watch.command
  const last = watch.last
    ? ` · last ${last0(watch.last)} ${clockText(watch.last.at, now)}`
    : ''
  if (watch.fired) return `Watch fired (${watch.fired.reason}) ${clockText(watch.fired.at, now)} — waiting to wake the agent`
  return (
    `Watching \`${cmd}\` every ${watch.everySeconds} s for ${watch.wakeWhen} · ${watch.polls} checks${last}` +
    ` · times out in ${formatCountdown(Date.parse(watch.timeoutAt) - now)}`
  )
}

const last0 = (l: NonNullable<ActiveWatch['last']>): string => {
  if (l.exit === null) return 'failed'
  const first = l.out.trim().split('\n').pop() ?? ''
  const short = first.length > 24 ? `${first.slice(0, 23)}…` : first
  return short ? `"${short}"` : `exit ${l.exit}`
}

type NumberKey = keyof typeof WATCHER_BOUNDS
const NUMBER_KEYS = Object.keys(WATCHER_BOUNDS) as NumberKey[]

/** One watcher (docs/requirements-watchers.md §12): its header — the state as
 *  a phrase, the actions and the settings as a phrase — above the ordinary
 *  session view. A draft shows its instructions and the Config tab instead. */
export function WatcherPane({
  tree,
  ws,
  name,
  snapshots,
  renderSession,
  onDeleted,
  onDuplicated,
  onStale
}: {
  tree: Tree | null
  ws: string
  name: string
  snapshots: Record<string, SessionSnapshot>
  /** The watcher's session in the ordinary session view. */
  renderSession: (sessionId: string, composerNote: readonly ComposerNote[]) => ReactNode
  onDeleted: () => void
  /** The copy's name, to open it. */
  onDuplicated: (name: string) => void
  /** The tree's view of it is behind its session (the event position moved):
   *  re-read the tree. */
  onStale?: () => void
}) {
  const view = tree?.workspaces.find((w) => w.name === ws)?.watchers.find((w) => w.name === name)
  const sessionId = view?.sessionId
  const [fetched, setFetched] = useState<SessionSnapshot | undefined>(undefined)
  useEffect(() => {
    setFetched(undefined)
    if (!sessionId) return
    let live = true
    window.gurt
      .sessionSnapshot(sessionId)
      .then((s) => live && setFetched(s))
      .catch(logErr('sessionSnapshot'))
    return () => {
      live = false
    }
  }, [sessionId])
  const snapshot = (sessionId && snapshots[sessionId]) || fetched

  // Countdowns and "due" phrases tick.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  const [numbers, setNumbers] = useState<Record<NumberKey, string>>({} as Record<NumberKey, string>)
  const configKey = view ? JSON.stringify(view.config) : ''
  useEffect(() => {
    if (!view) return
    setNumbers(Object.fromEntries(NUMBER_KEYS.map((k) => [k, String(view.config[k])])) as Record<NumberKey, string>)
    // Re-seeded whenever the stored config changes, and only then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configKey])
  const instructionsLabelId = useId()
  const [prompt, setPrompt] = useState(snapshot?.info.startPrompt ?? '')
  const [limitsOpen, setLimitsOpen] = useState(false)
  useEffect(() => setPrompt(snapshot?.info.startPrompt ?? ''), [snapshot?.info.startPrompt])

  // Agent events (docs/requirements-agent-events.md §8): the topics on offer,
  // the newest event on its subscriptions, and its pending count — which the
  // tree carries (`WatcherView.events`) but a take or Dismiss does not
  // announce there, only on the session: re-read the tree when they disagree.
  const topics = useEventTopics(ws)
  const subscriptions = view?.config.subscriptions ?? []
  const lastEvent = useLastEvent(ws, subscriptions)
  const snapPosition = snapshot?.info.watcher?.events?.position
  const viewPosition = view?.events?.position
  useEffect(() => {
    if (snapPosition !== undefined && snapPosition !== viewPosition) onStale?.()
    // Only a change of either position re-asks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapPosition, viewPosition])

  if (!view) return <div className="pane-note">Orchestrator not found</div>
  const info = snapshot?.info ?? view.session
  const config = view.config
  const w = info?.watcher
  const active = watcherActive(w)
  const draft = !info || info.state === 'draft'
  const phrase = info ? watcherStatusOf(info, config, now) : { status: 'draft' as const, tone: 'hollow' as const, text: 'not started' }
  const wake = info?.wake
  const watch = w?.watch

  const guard = (p: Promise<unknown>): void => void p.catch((e: unknown) => alertDialog(errorText(e)))
  const update = (patch: Partial<WatcherConfig>): void => guard(window.gurt.watcherUpdate(ws, name, patch))
  const commitNumber = (key: NumberKey): void => {
    const n = Number(numbers[key])
    if (!Number.isFinite(n) || numbers[key].trim() === '') {
      setNumbers((prev) => ({ ...prev, [key]: String(config[key]) }))
      return
    }
    if (n !== config[key]) update({ [key]: n })
  }
  const numberInput = (key: NumberKey, label: string) => (
    <input
      type="number"
      className="tp-cap-input"
      aria-label={label}
      min={WATCHER_BOUNDS[key][0]}
      max={WATCHER_BOUNDS[key][1]}
      step={key === 'maxHours' ? 0.25 : 1}
      value={numbers[key] ?? ''}
      onChange={(e) => setNumbers((prev) => ({ ...prev, [key]: e.target.value }))}
      onBlur={() => commitNumber(key)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
      }}
    />
  )

  /** Start and Re-arm are one act: the user approving the watcher's own wake turns (§8). */
  const approve = async (rearm: boolean): Promise<void> => {
    const at = Date.now()
    const newDeadline = !!w && Date.parse(w.deadlineAt) <= at + config.minDelayMinutes * 60_000
    // §9's text: the turns it may run (on a Re-arm, the ones left) and until when.
    const ok = await confirmDialog(
      orchestratorStartText({
        maxWakeups: rearm && w ? Math.max(0, config.maxWakeups - w.wakeups) : config.maxWakeups,
        deadlineAt:
          rearm && w && !newDeadline ? w.deadlineAt : new Date(at + config.maxHours * 3_600_000).toISOString(),
        now: at
      }),
      { title: rearm ? 'Re-arm orchestrator' : 'Start orchestrator', confirmText: rearm ? 'Re-arm' : 'Start' }
    )
    if (!ok) return
    if (rearm) await window.gurt.watcherRearm(ws, name, newDeadline ? { maxHours: config.maxHours } : {})
    else await window.gurt.watcherStart(ws, name)
  }
  const stop = async (): Promise<void> => {
    const ok = await confirmDialog(
      `Stop "${name}"? It cancels the turn in flight, drops the wakeup and finishes the orchestrator.`,
      { title: 'Stop orchestrator', confirmText: 'Stop', danger: true }
    )
    if (ok) await window.gurt.watcherStop(ws, name)
  }
  const duplicate = async (): Promise<void> => {
    onDuplicated(await window.gurt.watcherDuplicate(ws, name))
  }
  const del = async (): Promise<void> => {
    const ok = await confirmDialog(`Delete the orchestrator "${name}"? Its conversation and container go with it.`, {
      title: 'Delete orchestrator',
      confirmText: 'Delete',
      danger: true
    })
    if (!ok) return
    await window.gurt.removeTask(ws, name)
    onDeleted()
  }

  const stateLine = (): string => {
    if (!w) return phrase.text
    if (w.end) return `Finished · ${w.end.outcome} — ${w.end.summary}`
    if (!config.wakeups) return wake ? `Paused — wakeup was due ${clockText(wake.at, now)}` : watch ? 'Paused — watch kept' : 'Paused'
    if (watch) return watchLine(watch, now)
    if (wake) {
      const left = Date.parse(wake.at) - now
      return `${left > 0 ? `Sleeping until ${clockText(wake.at, now)} (in ${formatCountdown(left)})` : `Wake due ${clockText(wake.at, now)}`} — ${wake.note}`
    }
    return phrase.text
  }

  /** The row above the composer (§5.3): Wake now / Check now / Cancel, Resume —
   *  only while one of them can be pressed; the state itself is in the header. */
  const actions: NonNullable<ComposerNote['actions']> = !active
    ? []
    : !config.wakeups
      ? [{ label: 'Resume', onClick: () => update({ wakeups: true }) }]
      : [
          {
            label: 'Wake now',
            title: "Wake it now instead of at the wakeup's time",
            disabled: !!w?.final,
            onClick: () => guard(window.gurt.watcherWakeNow(ws, name))
          },
          ...(watch && !watch.fired
            ? [
                {
                  label: 'Check now',
                  title: 'Poll the command now, without waking the agent',
                  onClick: () => guard(window.gurt.watcherCheckNow(ws, name))
                }
              ]
            : []),
          ...(wake || watch
            ? [
                {
                  label: 'Cancel',
                  title: watch ? 'Withdraw the watch' : 'Withdraw the pending wakeup',
                  onClick: () => guard(window.gurt.watcherCancelWake(ws, name))
                }
              ]
            : [])
        ]
  // A row of disabled buttons offers nothing to do (a final wake left only a
  // greyed Wake now): no row then.
  const stateNote: ComposerNote | undefined = actions.some((a) => !a.disabled)
    ? {
        text: phrase.text,
        title: stateLine(),
        hint: 'A typed message wakes the orchestrator early and leaves a pending wakeup or watch in place. Esc or Cancel withdraws it; Pause stops every unattended turn and every poll.',
        actions
      }
    : undefined
  // Its pending events (agent events §8.2, §8.4): when they go out, and Dismiss.
  const events = view.events
  const pending = active ? (events?.pending ?? 0) : 0
  const dueIn = events?.dueAt ? Date.parse(events.dueAt) - now : undefined
  const eventsWhen = !config.wakeups
    ? 'paused'
    : w?.final
      ? 'with your next message'
      : dueIn !== undefined && dueIn > 0 && !events?.queued
        ? `in ${formatCountdown(dueIn)}`
        : 'due now'
  const eventsNote: ComposerNote | undefined = pending
    ? {
        text: `📨 ${pending} event${pending === 1 ? '' : 's'} pending — ${eventsWhen}`,
        title:
          `${pending} event${pending === 1 ? '' : 's'} on ${subscriptions.join(', ')} since ` +
          `${events?.oldestAt ? clockText(events.oldestAt, now) : '—'}`,
        hint:
          'Events wake the orchestrator 30 s after the first of them, as one wake that counts like any wakeup. ' +
          'A turn that starts sooner takes them along, a message you type included. ' +
          'Dismiss sets them aside: they are not delivered.',
        actions: [
          {
            label: 'Dismiss',
            title: 'Set these events aside without waking the orchestrator',
            onClick: () => guard(window.gurt.watcherDismissEvents(ws, name).then(() => onStale?.()))
          }
        ]
      }
    : undefined
  const composerNote: ComposerNote[] = [eventsNote, stateNote].filter((n): n is ComposerNote => !!n)
  /** "3 events pending · last event 14:09" — the pane's word on its subscriptions. */
  const eventsTitle = subscriptions.length
    ? [
        active ? (pending ? `${pending} event${pending === 1 ? '' : 's'} pending` : 'No events pending') : '',
        lastEvent ? `last event ${clockText(lastEvent.at, now)}` : 'no event on these topics in the last 7 days'
      ]
        .filter(Boolean)
        .join(' · ')
        .replace(/^./, (c) => c.toUpperCase())
    : 'Subscribed to no topics'

  const headTitle = [
    stateLine(),
    w ? `wakeups ${w.wakeups}/${config.maxWakeups} · deadline ${clockText(w.deadlineAt, now)}` : '',
    subscriptions.length ? `wake on ${subscriptions.join(', ')} · ${eventsTitle}` : ''
  ]
    .filter(Boolean)
    .join('\n')
  const head = (
    <div className="chat-head">
      <span className="chat-title">
        <span className="dim">{ws} /</span> {name}
      </span>
      {config.label && <LabelTag label={config.label} />}
      <Dot tone={WATCHER_TONE[phrase.tone]} pulse={phrase.status === 'working'} hollow={phrase.tone === 'hollow'} />
      <span className="dim pa-head-status" title={headTitle}>
        {phrase.text}
      </span>
      {!draft && subscriptions.length > 0 && (
        <button
          type="button"
          className={`wp-events${pending ? ' on' : ''}`}
          title={`Wake on ${subscriptions.join(', ')}\n${eventsTitle}`}
          aria-label={`Wake on ${subscriptions.join(', ')}. ${eventsTitle}`}
          aria-expanded={limitsOpen}
          onClick={() => setLimitsOpen((o) => !o)}
        >
          <Icon name="mail" size={12} className="icon-fixed" />
          <span className="mono">{pending}</span>
        </button>
      )}
      <span className="spacer" />
      {draft && !w?.end && (
        <button className="btn btn-sm btn-primary" disabled={!snapshot} onClick={run(() => approve(false))}>
          Start
        </button>
      )}
      {active && (
        <>
          <button className="btn btn-sm" onClick={() => update({ wakeups: !config.wakeups })} title={config.wakeups ? 'No unattended turn of any kind until resumed' : 'Let it wake itself again'}>
            {config.wakeups ? 'Pause' : 'Resume'}
          </button>
          <button className="btn btn-sm" onClick={run(stop)}>
            Stop
          </button>
        </>
      )}
      {w?.end && (
        <button className="btn btn-sm btn-primary" onClick={run(() => approve(true))}>
          Re-arm
        </button>
      )}
      {!draft && (
        <button
          className={`icon-sq bordered${limitsOpen ? ' active' : ''}`}
          title="Limits and topics: wakeups, deadline, delay between looks, what wakes it"
          aria-pressed={limitsOpen}
          onClick={() => setLimitsOpen((o) => !o)}
        >
          <Icon name="sliders" size={13} />
        </button>
      )}
      <button className="icon-sq bordered" title="Duplicate: a new unstarted orchestrator with the same settings and start prompt" onClick={run(duplicate)}>
        <Icon name="copy" size={13} />
      </button>
      <button className="icon-sq bordered" title="Delete orchestrator" onClick={run(del)}>
        <Icon name="trash" size={13} />
      </button>
    </div>
  )

  const subscriptionsPhrase = (
    <div className="pa-phrase wp-settings">
      <span>Wake on</span>
      <TopicPicker
        label="Wake on"
        topics={topics}
        selected={subscriptions}
        title={eventsTitle}
        onChange={(next) => update({ subscriptions: next })}
      />
      {/* Pending only means something once it runs (Start begins at the head). */}
      {subscriptions.length > 0 && (active || lastEvent) && (
        <span className="dim pa-now" title={eventsTitle}>
          ({[active ? `${pending} pending` : '', lastEvent ? `last event ${clockText(lastEvent.at, now)}` : '']
            .filter(Boolean)
            .join(' · ')}
          )
        </span>
      )}
      <InfoDot
        text={
          'A new event on one of these topics wakes the orchestrator 30 s after it arrives — a burst is one wake, ' +
          'counted like any wakeup — and the events ride whatever turn starts first, a message you type included. ' +
          'Start and Re-arm begin at the newest event: nothing from before is delivered. Topics are defined in Settings → Events.'
        }
      />
    </div>
  )

  const settings = (
    <div className="pa-phrase wp-settings">
      <span>At most</span>
      {numberInput('maxWakeups', 'at most wakeups')}
      <span>wakeups</span>
      <span className="pa-dotsep">·</span>
      <span>until</span>
      {numberInput('maxHours', 'deadline, hours after start')}
      <span>h after start{w ? ` (${clockText(w.deadlineAt, now)})` : ''}</span>
      <span className="pa-dotsep">·</span>
      {numberInput('minDelayMinutes', 'minimum minutes between looks')}
      <span>–</span>
      {numberInput('maxDelayMinutes', 'maximum minutes between looks')}
      <span>min apart</span>
      <InfoDot
        text={
          'An orchestrator runs turns on its own, only while gurt is open: a wakeup that falls due while it is ' +
          'closed fires once at the next launch. Each wake is a full-context turn, so the caps bound the cost. ' +
          'At the last wakeup or the deadline it gets one final wake and must report.'
        }
      />
    </div>
  )

  if (draft) {
    return (
      <div className="task-pane">
        {head}
        <div className="tp-body">
          <div className="tp-section">
            <div className="seclabel-row">
              <span className="seclabel">LIMITS</span>
            </div>
            {settings}
          </div>
          <div className="tp-sep" />
          <div className="tp-section">
            <div className="seclabel-row">
              <span className="seclabel">EVENTS</span>
            </div>
            {subscriptionsPhrase}
          </div>
          <div className="tp-sep" />
          <div className="tp-section">
            <div className="seclabel-row">
              <span className="seclabel" id={instructionsLabelId}>INSTRUCTIONS</span>
              <InfoDot text="What to watch, how to look, when to call you. This is the first turn; further instructions are typed into the chat." />
            </div>
            <textarea
              aria-labelledby={instructionsLabelId}
              className="draft-prompt"
              rows={8}
              value={prompt}
              disabled={!snapshot}
              onChange={(e) => setPrompt(e.target.value)}
              onBlur={() => {
                if (snapshot && prompt !== snapshot.info.startPrompt)
                  window.gurt.sessionEditPrompt(snapshot.info.id, prompt).catch(logErr('sessionEditPrompt'))
              }}
            />
          </div>
          <div className="tp-sep" />
          <div className="tp-section">
            <div className="seclabel-row">
              <span className="seclabel">CONFIGURATION</span>
              <InfoDot text="MCP servers are its sources (Jenkins, a forge, a status page); repos are read-only. Allow the domains it needs in the network policy." />
            </div>
            {snapshot && tree ? <ConfigTab tree={tree} snapshot={snapshot} /> : <div className="tp-empty" role="status">Loading…</div>}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="task-pane">
      {head}
      {limitsOpen && (
        <div className="wp-settings-group">
          {settings}
          {subscriptionsPhrase}
        </div>
      )}
      <div className="wp-session">{sessionId && renderSession(sessionId, composerNote)}</div>
    </div>
  )
}
