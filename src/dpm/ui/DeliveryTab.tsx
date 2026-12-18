// The Delivery tab of an executor (docs/requirements-delivery.md §12 UI), the
// sibling of the Review tab. Its own tab, not a block of the Config tab:
// delivery is something that happens over time, and this is where you watch it.
//
//   - Delivery off and nothing open: the settings come first, and under them
//     the plan a delivery would follow — what turning it on will do.
//   - Otherwise, per repo the session writes: the plan of its delivery (every
//     stage the settings call for, done, now and next), the status line with
//     its reason, the PR and checks, Approve, the commands and the journal —
//     or, before the first delivery and after the last one ended, the plan of
//     the next one, standing at the change. The settings fold at the bottom.
//
// `DeliveryTabBadge`: on the tab's label, how many of the session's deliveries
// wait for you.
import { useState, type ReactNode } from 'react'
import type { DeliveryView } from '../core'
import { DeliveryCard, DeliveryPlan } from './DeliveryViews'
import { unitTone } from './deliveryLabels'
import { useDpmHost, type DpmSession } from './host'
import { configSummary } from './labels'
import { DeliverySettings } from './Settings'
import { errorText, useDeliveries, useDpmConfig } from './useDpm'

const NO_REPO = 'Delivery needs an executor with a repository mounted for write (Config tab).'

export function DeliveryTab({ session }: { session: string }) {
  const me = useDpmHost().session(session)
  if (!me?.executor || !me.writeRepos.length)
    return (
      <div className="ns-body dpm-tab">
        <div className="rpm-hint faint">{NO_REPO}</div>
      </div>
    )
  return <DeliveryTabOf key={session} me={me} />
}

function DeliveryTabOf({ me }: { me: DpmSession }) {
  const { api, CatchUp, Presets } = useDpmHost()
  const { loaded, config, error: cfgError, reload } = useDpmConfig(me.id)
  const deliveries = useDeliveries(me.ws, me.task, me.writeRepos)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [error, setError] = useState('')
  if (!loaded || !deliveries.loaded) return <div className="ns-body"><span className="faint" role="status">Loading…</span></div>
  const open = deliveries.views.filter((v) => !v.state.ended)
  const off = !config?.deliver
  const err = error || cfgError || deliveries.error
  const turnOn = (): void => {
    api.dpmSetConfig(me.id, { deliver: true }).then(
      () => {
        setError('')
        reload()
      },
      (e: unknown) => setError(errorText(e))
    )
  }
  const repos = me.writeRepos.map((repo) => (
    <RepoDelivery key={repo} me={me} repo={repo} view={deliveries.views.find((v) => v.state.repo === repo)} off={off} />
  ))
  return (
    <div className="ns-body rpm-tab dpm-tab">
      {err && <div className="error dpm-error">{err}</div>}
      {CatchUp && <CatchUp session={me.id} />}
      {off && !open.length ? (
        <>
          {/* Off, with nothing open: the switch first, then what it would do. */}
          <DeliverySettings session={me.id} />
          <div className="dpm-tab-preview">
            <div className="seclabel">What delivery does</div>
            <div className="rpm-hint faint">
              After each turn of this session that changes {me.writeRepos.length === 1 ? 'the repo' : 'a repo'}, gurt takes the
              change through these stages by itself. It stops and asks you only where a stage needs you.
            </div>
            {repos}
          </div>
        </>
      ) : (
        <>
          {/* The app's presets stay on top, over the deliveries; without them the settings fold under them as before. */}
          {config && Presets && <DeliverySettings session={me.id} />}
          {off && (
            <div className="rpm-off">
              <span className="dim">Delivery is off for this session: the open delivery waits for changes of it.</span>
              <button type="button" className="btn btn-xs" onClick={turnOn}>
                Turn on
              </button>
            </div>
          )}
          {repos}
          {config && !Presets && (
            <Fold label="Settings" meta={configSummary(config)} open={settingsOpen} onToggle={() => setSettingsOpen(!settingsOpen)}>
              <DeliverySettings session={me.id} />
            </Fold>
          )}
        </>
      )}
    </div>
  )
}

/** One repo the session writes: its open delivery in full, or the plan of the next one. */
function RepoDelivery({ me, repo, view, off }: { me: DpmSession; repo: string; view: DeliveryView | undefined; off: boolean }) {
  const { repoMethod, openUrl } = useDpmHost()
  if (view && !view.state.ended) return <DeliveryCard ws={me.ws} task={me.task} view={view} />
  const method = view?.state.method ?? repoMethod(me.ws, repo)
  const last = view?.state
  return (
    <div className="dpm-card dpm-card-next" data-repo={repo}>
      <div className="dpm-card-head">
        <span className="dpm-card-repo">{repo}</span>
        {method === 'local' && <span className="tag mono">local</span>}
        <span className="dpm-card-status dim">
          {off
            ? 'the plan of a delivery, once it is on'
            : last
              ? `delivery ${last.n + 1} opens with the next change`
              : 'the first delivery opens with the next change'}
        </span>
      </div>
      <DeliveryPlan ws={me.ws} task={me.task} repo={repo} method={method} preview={off} />
      {last && view && (
        <div className="dpm-card-facts dim">
          <span>
            last: delivery {last.n} · {view.status.text}
          </span>
          {view.pr && (
            <button type="button" className="btn-link rpm-link mono" title={view.pr.url} onClick={() => openUrl(view.pr!.url)}>
              PR #{view.pr.number}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function Fold({ label, meta, open, onToggle, children }: { label: string; meta: string; open: boolean; onToggle: () => void; children: ReactNode }) {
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

/** The count on the tab's label: the session's open deliveries that wait for you (yellow) or broke (red). */
export function waitingCount(views: readonly DeliveryView[]): { n: number; tone: 'red' | 'yellow' | undefined } {
  let n = 0
  let red = false
  for (const v of views) {
    if (v.state.ended) continue
    const tone = unitTone({ status: v.status, method: v.state.method, pr: v.pr, ended: v.state.ended, called: v.state.called })
    if (tone === 'red' || tone === 'yellow') n++
    if (tone === 'red') red = true
  }
  return { n, tone: n ? (red ? 'red' : 'yellow') : undefined }
}

export function DeliveryTabBadge({ session }: { session: string }) {
  const me = useDpmHost().session(session)
  if (!me?.executor || !me.writeRepos.length) return null
  return <DeliveryTabBadgeOf me={me} />
}

function DeliveryTabBadgeOf({ me }: { me: DpmSession }) {
  const { views } = useDeliveries(me.ws, me.task, me.writeRepos)
  const { n, tone } = waitingCount(views)
  return n > 0 ? (
    <span className={`tab-badge dpm-tab-badge tone-${tone}`} title={`${n} ${n === 1 ? 'delivery waits' : 'deliveries wait'} for you`}>
      {n}
    </span>
  ) : null
}
