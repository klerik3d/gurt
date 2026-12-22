import { useId, useState } from 'react'
import { eventLine, sourceText, type TurnEvents } from '../../../shared/agentEvents'
import { clockText } from '../../../shared/watchers'
import { Icon } from './icons'

/** Events a compact card lists before "and N more". */
const COMPACT = 3

/**
 * The events that rode one orchestrator turn (docs/requirements-agent-events.md
 * §8.4), under that turn's prompt — an event wake's and a typed message's
 * alike. Compact: a line per event, the first few. "Show JSON" opens the JSON
 * lines exactly as the agent got them in its event block.
 */
export function TurnEventsCard({ events, at }: { events: TurnEvents; at?: number | undefined }) {
  const [json, setJson] = useState(false)
  const bodyId = useId()
  // Clock times read against the turn's own day, as the block said them.
  const now = at ?? Date.now()
  const listed = events.events
  const unlisted = events.total - listed.length
  const hidden = json ? 0 : Math.max(0, listed.length - COMPACT)
  const n = events.total
  return (
    <div className="turn-events" role="group" aria-label={`${n} event${n === 1 ? '' : 's'} rode this turn`}>
      <div className="turn-events-head">
        <Icon name="mail" size={12} className="faint icon-fixed" />
        <span>
          {n} event{n === 1 ? '' : 's'} rode this turn
        </span>
        <span className="spacer" />
        <button
          type="button"
          className="btn-link"
          aria-expanded={json}
          aria-controls={bodyId}
          title={json ? 'Back to one line per event' : 'The JSON lines of the event block, as the agent got them'}
          onClick={() => setJson((v) => !v)}
        >
          {json ? 'Hide JSON' : 'Show JSON'}
        </button>
      </div>
      {json ? (
        <pre id={bodyId} className="turn-events-json mono">
          {listed.map((e) => eventLine(e, now)).join('\n')}
        </pre>
      ) : (
        <ul id={bodyId} className="turn-events-list">
          {listed.slice(0, COMPACT).map((e) => (
            <li key={e.id} title={`#${e.id} · from ${sourceText(e.from)}${e.refs?.length ? `\n${e.refs.join('\n')}` : ''}`}>
              <span className="mono faint">{clockText(e.at, now)}</span>
              <span className="mono turn-events-topic">{e.topic}</span>
              <span className="turn-events-text">{e.text}</span>
            </li>
          ))}
        </ul>
      )}
      {(hidden > 0 || unlisted > 0) && (
        <div className="turn-events-more">
          {hidden > 0 && `and ${hidden} more`}
          {hidden > 0 && unlisted > 0 && ' · '}
          {unlisted > 0 &&
            `${unlisted} not listed in the block (up to #${events.upTo}) — the orchestrator reads them with read_events`}
        </div>
      )}
    </div>
  )
}
