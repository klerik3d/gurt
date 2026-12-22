import { useEffect, useId, useRef, useState } from 'react'
import type { AgentEvent, EventTopic } from '../../../shared/agentEvents'
import { keepFocus, useOutsideClose } from '../hooks'
import { logErr } from '../log'
import { MenuPopup } from './RowContextMenu'
import { Icon } from './icons'

/** A workspace's event topics (docs/requirements-agent-events.md §4): gurt's
 *  built-ins and the registry's own, re-read when the registry changes.
 *  null until the first read (or with no workspace). */
export function useEventTopics(ws: string | null): { builtIn: EventTopic[]; topics: EventTopic[] } | null {
  const [topics, setTopics] = useState<{ builtIn: EventTopic[]; topics: EventTopic[] } | null>(null)
  useEffect(() => {
    setTopics(null)
    if (!ws) return
    let live = true
    const load = (): void => {
      window.gurt
        .getEventTopics(ws)
        .then((t) => live && setTopics(t))
        .catch(logErr('getEventTopics'))
    }
    load()
    const off = window.gurt.onEventTopics((e) => e.ws === ws && load())
    return () => {
      live = false
      off()
    }
  }, [ws])
  return topics
}

/** The newest event of `ws` on one of `topics` (any, with none given), kept
 *  fresh as events arrive. undefined: none in the log (7 days), or not read yet. */
export function useLastEvent(ws: string | null, topics: readonly string[]): AgentEvent | undefined {
  const [last, setLast] = useState<AgentEvent | undefined>(undefined)
  const key = topics.join(',')
  useEffect(() => {
    setLast(undefined)
    if (!ws || !key) return
    const subs = key.split(',')
    let live = true
    const load = (): void => {
      window.gurt
        .getEvents(ws, { topics: subs, limit: 1 })
        .then((list) => live && setLast(list[0]))
        .catch(logErr('getEvents'))
    }
    load()
    const off = window.gurt.onAgentEvent((e) => e.ws === ws && subs.includes(e.topic) && load())
    return () => {
      live = false
      off()
    }
  }, [ws, key])
  return last
}

/**
 * Pick any number of event topics, inline in a settings phrase ("Wake on
 * [slack-mention, pr.merged]"). The trigger names what is picked; its menu is a
 * {@link MenuPopup} of `menuitemcheckbox` items, so it behaves like every other
 * picker (#294): it opens on the first checked topic, the arrows move, Enter or
 * Space toggles and the menu stays open for the next one, Escape or Tab close it
 * and hand focus back to the trigger.
 */
export function TopicPicker({
  label,
  topics,
  selected,
  onChange,
  builtIns = true,
  title,
  disabled
}: {
  /** What the picked topics are for — the trigger's and the menu's name ("Wake on"). */
  label: string
  topics: { builtIn: EventTopic[]; topics: EventTopic[] } | null
  selected: readonly string[]
  onChange: (next: string[]) => void
  /** Offer gurt's built-ins (a subscriber may name them, a producer may not). */
  builtIns?: boolean
  /** Hover text of the trigger, beside the picked topics' labels. */
  title?: string
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const buttonId = useId()
  useOutsideClose(open, wrap, () => setOpen(false))

  const all = [...(builtIns ? (topics?.builtIn ?? []) : []), ...(topics?.topics ?? [])]
  const labelOf = (id: string): string => all.find((t) => t.id === id)?.label ?? 'not in this workspace'
  const toggle = (id: string): void =>
    onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id])
  // A picked id the registry no longer offers (or a built-in where they are not
  // offered) stays listed, so it can be unpicked here.
  const stray = selected.filter((id) => !all.some((t) => t.id === id))

  const item = (t: { id: string; label: string }, stale = false) => {
    const on = selected.includes(t.id)
    return (
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={on}
        tabIndex={-1}
        key={t.id}
        // The check says "picked"; the highlight stays the focus's alone, or
        // several picked rows would all look like the one in hand.
        className="menu-item"
        onMouseDown={keepFocus}
        onClick={() => toggle(t.id)}
      >
        <span className="topic-check icon-fixed" aria-hidden>
          {on && <Icon name="check" size={12} />}
        </span>
        <span className="menu-item-name mono">{t.id}</span>
        <span className={`menu-meta${stale ? ' warn' : ''}`}>{t.label}</span>
      </button>
    )
  }

  const hover = [
    selected.length ? selected.map((id) => `${id} — ${labelOf(id)}`).join('\n') : 'No topics picked',
    title
  ]
    .filter(Boolean)
    .join('\n\n')
  return (
    <div className="pick-wrap topic-pick" ref={wrap}>
      <button
        type="button"
        id={buttonId}
        className="topic-pick-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${label}: ${selected.length ? selected.join(', ') : 'no topics'}`}
        title={hover}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
      >
        {selected.length ? (
          <span className="topic-pick-value mono">{selected.join(', ')}</span>
        ) : (
          <span className="topic-pick-value faint">no topics</span>
        )}
        <Icon name="chevron" size={11} className="faint icon-fixed" />
      </button>
      {open && (
        <MenuPopup className="menu pick-menu topic-menu" labelledBy={buttonId} onClose={() => setOpen(false)}>
          {builtIns && !!topics?.builtIn.length && (
            <>
              <div className="menu-head" aria-hidden>
                gurt&apos;s
              </div>
              {topics.builtIn.map((t) => item(t))}
              <div className="menu-sep" role="separator" />
            </>
          )}
          <div className="menu-head" aria-hidden>
            This workspace&apos;s
          </div>
          {topics?.topics.map((t) => item(t))}
          {stray.map((id) => item({ id, label: 'not in this workspace' }, true))}
          {!topics?.topics.length && !stray.length && (
            <div className="menu-empty">
              {topics ? 'No topics of your own yet — add one in Settings → Events' : 'Loading…'}
            </div>
          )}
        </MenuPopup>
      )}
    </div>
  )
}
