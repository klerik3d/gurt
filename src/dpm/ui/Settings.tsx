// The Delivery settings of an executor, in its Delivery tab (docs/requirements-delivery.md
// §3, §12 UI): the five settings as standard fields, each explained behind the
// label's "i", editable in every state of the session; under them the
// problems, and the effective-config hint when other executors write the same
// repos. The shape of rpm/ui's Settings.
import { useState, type ReactNode } from 'react'
import type { DpmConfig, DpmConfigPatch } from '../core'
import { useDpmHost, type DpmSession } from './host'
import {
  FIX_ATTEMPTS,
  INFO,
  OFF_HINT,
  autoMergeRefusal,
  configProblems,
  configSummary,
  effectiveHints,
  requireRefusal,
  type PeerConfig
} from './labels'
import { errorText, useDeliveries, useDpmConfig, useDpmConfigs } from './useDpm'

/** The block for one session; nothing for a session that is not an executor (§3). */
export function DeliverySettings({ session }: { session: string }) {
  const host = useDpmHost()
  const me = host.session(session)
  if (!me?.executor) return null
  return <DeliverySettingsOf key={session} me={me} />
}

function DeliverySettingsOf({ me }: { me: DpmSession }) {
  const { api, scopeSessions, Presets } = useDpmHost()
  const { config, rpmEnabled, error: readError, reload } = useDpmConfig(me.id)
  const [error, setError] = useState('')
  const peers = scopeSessions(me.ws, me.task).filter(
    (s) => s.id !== me.id && s.executor && s.writeRepos.some((r) => me.writeRepos.includes(r))
  )
  const peerConfigs = useDpmConfigs(peers.map((p) => p.id))
  const { views } = useDeliveries(me.ws, me.task, me.writeRepos)
  // §4.2: an open delivery waiting because a session of its chain does not deliver — this one.
  const blockedIn = views
    .filter((v) => !v.state.ended && v.coverage?.ok === false && v.coverage.why === 'blocked-by-session' && v.coverage.sessions.includes(me.id))
    .map((v) => v.state.repo)
  const patch = (p: DpmConfigPatch): void => {
    api.dpmSetConfig(me.id, p).then(
      () => {
        setError('')
        reload()
      },
      (e: unknown) => setError(errorText(e))
    )
  }
  if (!config) return readError ? <div className="error">{readError}</div> : null
  const problems = configProblems({ config, rpmEnabled, writeRepos: me.writeRepos, blockedIn })
  const view = (
    <DeliverySettingsView
      config={config}
      problems={problems}
      repos={me.writeRepos}
      peers={peers.flatMap((p): PeerConfig[] => {
        const c = peerConfigs[p.id]
        return c ? [{ title: p.title, config: c, repos: p.writeRepos.filter((r) => me.writeRepos.includes(r)) }] : []
      })}
      error={error || readError}
      onPatch={patch}
    />
  )
  if (!Presets) return view
  return (
    <Presets
      session={me.id}
      config={config}
      summary={configSummary(config)}
      attention={problems.length > 0}
      onApply={async (values) => {
        await api.dpmSetConfig(me.id, values)
        setError('')
        reload()
      }}
    >
      {view}
    </Presets>
  )
}

/** The block over what was read (exported for the tests). */
export function DeliverySettingsView({
  config: c,
  problems,
  repos,
  peers,
  error,
  onPatch
}: {
  config: DpmConfig
  problems: readonly string[]
  /** The repos this session writes: the hint is per repo (§3: a delivery is one repo's). */
  repos: readonly string[]
  peers: readonly PeerConfig[]
  error?: string | undefined
  onPatch: (patch: DpmConfigPatch) => void
}) {
  const { InfoDot } = useDpmHost()
  const hints = effectiveHints(c, peers, repos)
  const label = (text: string, info: string): ReactNode => (
    <div className="seclabel-row">
      <span className="seclabel">{text}</span>
      <InfoDot text={info} />
    </div>
  )
  /** A chip that is on or off by itself (the requirements). */
  const toggle = (name: string, on: boolean, pick: (on: boolean) => void, blocked?: string): ReactNode => (
    <button
      key={name}
      type="button"
      className={`chip-btn ${on ? 'on' : ''}`}
      aria-pressed={on}
      disabled={!!blocked}
      title={blocked}
      onClick={() => pick(!on)}
    >
      {name}
    </button>
  )
  const chips = <T extends string | number | boolean>(
    values: readonly T[],
    current: T,
    name: (v: T) => string,
    pick: (v: T) => void,
    blocked?: (v: T) => string | undefined
  ): ReactNode => (
    <div className="chip-row">
      {values.map((v) => (
        <button
          key={String(v)}
          type="button"
          className={`chip-btn ${v === current ? 'on' : ''}`}
          disabled={v !== current && !!blocked?.(v)}
          title={v !== current ? blocked?.(v) : undefined}
          onClick={() => v !== current && pick(v)}
        >
          {name(v)}
        </button>
      ))}
    </div>
  )
  return (
    <div className="rpm-col dpm-settings">
      {error && <div className="error dpm-error">{error}</div>}
      <div className="ns-section">
        {label('Deliver', INFO.deliver)}
        {chips([false, true], c.deliver, (v) => (v ? 'on' : 'off'), (deliver) => onPatch({ deliver }))}
        {!c.deliver && <div className="rpm-hint faint">{OFF_HINT}</div>}
      </div>
      <fieldset className="rpm-fields" disabled={!c.deliver}>
        <div className="ns-section">
          {label('Requires', INFO.requires)}
          <div className="chip-row">
            {toggle('review', c.requires.review, (review) => onPatch({ requires: { review } }), c.requires.review ? requireRefusal(c, 'review') : undefined)}
            {toggle('approval', c.requires.approve, (approve) => onPatch({ requires: { approve } }), c.requires.approve ? requireRefusal(c, 'approve') : undefined)}
          </div>
        </div>
        <div className="ns-section">
          {label('Pull request', INFO.pr)}
          {chips([false, true], c.draft, (v) => (v ? 'draft' : 'ready'), (draft) => onPatch({ draft }))}
        </div>
        <div className="ns-section">
          {label('Auto-merge', INFO.autoMerge)}
          {/* §3: refused without a mark — "on" says why instead of failing. */}
          {chips([false, true], c.autoMerge, (v) => (v ? 'on' : 'off'), (autoMerge) => onPatch({ autoMerge }), (v) => (v ? autoMergeRefusal(c) : undefined))}
        </div>
        <div className="ns-section">
          {label('Fix attempts', INFO.fixAttempts)}
          {chips(FIX_ATTEMPTS, c.fixAttempts as (typeof FIX_ATTEMPTS)[number], String, (fixAttempts) => onPatch({ fixAttempts }))}
        </div>
      </fieldset>
      {problems.map((p) => (
        <div key={p} className="dpm-problem">
          {p}
        </div>
      ))}
      {hints.map((h) => (
        <div key={h.repos.join('\n')} className="rpm-hint faint dpm-effective">
          {h.text}
        </div>
      ))}
    </div>
  )
}
