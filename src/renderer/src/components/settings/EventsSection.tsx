import { useEffect, useId, useRef, useState } from 'react'
import type { Tree } from '../../../../shared/types'
import {
  EVENT_LIMITS,
  RESERVED_EVENT_NAMESPACES,
  eventSeq,
  sourceText,
  topicIdProblem,
  topicIdReserved,
  type AgentEvent,
  type EventTopic
} from '../../../../shared/agentEvents'
import { confirmDialog } from '../../dialog'
import { Modal } from '../Modal'
import { MenuPopup } from '../RowContextMenu'
import { Icon } from '../icons'
import { useEventTopics } from '../TopicPicker'
import { run } from '../../async'
import { keepFocus, useBusy, useOutsideClose } from '../../hooks'
import { errorText } from '../../errorText'
import { FieldProblem, problemAria, useSaveCheck } from './shared'

/** Events a page of the log holds; "Load older" adds as many. */
const LOG_PAGE = 50

/** Who names a topic, from the tree: orchestrators that subscribe to it and
 *  proactive agents that emit to it — worded as the store's refusal words them
 *  (`eventTopicReferencers`). */
export function topicReferencers(tree: Tree | null, ws: string, id: string): string[] {
  const w = tree?.workspaces.find((x) => x.name === ws)
  if (!w) return []
  return [
    ...w.proactive.filter((a) => a.config.emits?.includes(id)).map((a) => `proactive agent "${a.name}" (emits)`),
    ...w.watchers.filter((o) => o.config.subscriptions?.includes(id)).map((o) => `orchestrator "${o.name}" (subscriptions)`)
  ]
}

/** "Dec 22, 14:09" — the log spans up to 7 days, so the date is always there. */
const logTime = (iso: string): string =>
  new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/**
 * Settings → Events (docs/requirements-agent-events.md §4, §5, §10): the
 * workspace's topic registry — gurt's built-ins read-only, the workspace's
 * own editable but for the id — and the event log, newest first, read-only.
 * Modelled on `SkillsSection`.
 */
export function EventsSection({ tree, ws }: { tree: Tree | null; ws: string | null }) {
  const topics = useEventTopics(ws)
  const [editing, setEditing] = useState<EventTopic | null>(null)
  const [adding, setAdding] = useState(false)
  const own = topics?.topics ?? []
  const builtIn = topics?.builtIn ?? []
  return (
    <>
      <div className="set-head">
        <div className="set-title-wrap">
          <span className="set-title">Events</span>
          <span className="set-count mono">
            {own.length} topic{own.length === 1 ? '' : 's'} + {builtIn.length} built-in
            {ws ? ` · ${ws}` : ''}
          </span>
        </div>
        <span className="spacer" />
        <button className="btn btn-primary" disabled={!ws} onClick={() => setAdding(true)}>
          + Add
        </button>
      </div>
      <div className="set-list">
        <div className="seclabel-row ev-group">
          <span className="seclabel">TOPICS</span>
        </div>
        {own.map((t) => {
          const used = ws ? topicReferencers(tree, ws, t.id) : []
          return (
            <div key={t.id} className="set-row">
              <span className="set-row-label mono">{t.id}</span>
              <span className="ev-topic-label">{t.label}</span>
              <span className="set-row-url" title={t.description}>
                {t.description}
              </span>
              <span className="spacer" />
              {used.length > 0 && (
                <span className="mono faint" title={used.join('\n')}>
                  used by {used.length}
                </span>
              )}
              <button className="btn-link" aria-label={`Edit ${t.id}`} onClick={() => setEditing(t)}>
                edit
              </button>
            </div>
          )
        })}
        {topics && own.length === 0 && (
          <div className="tp-dashed">
            No topics of your own yet — add one for a proactive agent to publish to and an orchestrator to wake on
          </div>
        )}
        {builtIn.map((t) => (
          <div key={t.id} className="set-row">
            <span className="set-row-label mono">{t.id}</span>
            <span className="ev-topic-label">{t.label}</span>
            <span className="set-row-url" title={t.description}>
              {t.description}
            </span>
            <span className="spacer" />
            <span className="tag" title="Gurt emits it itself; it cannot be edited or removed">
              built-in
            </span>
          </div>
        ))}
        <div className="set-sub">
          Proactive agents publish to topics and orchestrators wake on them. A topic&apos;s description is part of
          both agents&apos; instructions. Gurt&apos;s own topics and the namespaces{' '}
          {RESERVED_EVENT_NAMESPACES.map((n) => `${n}.`).join(', ')} are built in.
        </div>
      </div>

      {ws && <EventLog ws={ws} topics={[...builtIn, ...own]} />}

      {(editing || adding) && ws && (
        <EventTopicModal
          key={editing?.id ?? '__new'}
          ws={ws}
          taken={own.filter((t) => t.id !== editing?.id).map((t) => t.id)}
          initial={editing ?? undefined}
          referencers={editing ? topicReferencers(tree, ws, editing.id) : []}
          onClose={() => {
            setEditing(null)
            setAdding(false)
          }}
        />
      )}
    </>
  )
}

const topicsOf = (filter: string | null): { topics?: string[] } => (filter ? { topics: [filter] } : {})

/** The log (§5): newest first, a page at a time, one topic or all. Read-only;
 *  new events show as they are appended. */
function EventLog({ ws, topics }: { ws: string; topics: EventTopic[] }) {
  const [filter, setFilter] = useState<string | null>(null)
  const [events, setEventsState] = useState<AgentEvent[] | null>(null)
  /** The list as last set, for the async merges below (read outside render). */
  const eventsRef = useRef<AgentEvent[] | null>(null)
  const setEvents = (next: AgentEvent[] | null): void => {
    eventsRef.current = next
    setEventsState(next)
  }
  /** The last page came back full: there may be older ones. */
  const [more, setMore] = useState(false)
  const [error, setError] = useState('')
  const [busy, during] = useBusy<'older'>()
  /** The query (workspace, filter) the list belongs to: bumped when either
   *  changes, so a response to an earlier query never lands in this one. */
  const query = useRef(0)
  /** The newest read of the head (the first one, or a refresh after an
   *  event): an older, slower one is dropped — the newer brings what it had. */
  const refreshSeq = useRef(0)

  useEffect(() => {
    const q = ++query.current
    const r = ++refreshSeq.current
    setEvents(null)
    setMore(false)
    setError('')
    window.gurt
      .getEvents(ws, { ...topicsOf(filter), limit: LOG_PAGE })
      .then((list) => {
        if (q !== query.current || r !== refreshSeq.current) return
        setEvents(list)
        setMore(list.length >= LOG_PAGE)
      })
      .catch((e: unknown) => q === query.current && setError(errorText(e)))
  }, [ws, filter])

  // A new event: read the newest page and put what is new on top, so the
  // pages already loaded stay loaded, however many there are.
  useEffect(
    () =>
      window.gurt.onAgentEvent((e) => {
        if (e.ws !== ws || (filter && e.topic !== filter)) return
        const q = query.current
        const r = ++refreshSeq.current
        window.gurt
          .getEvents(ws, { ...topicsOf(filter), limit: LOG_PAGE })
          .then((page) => {
            if (q !== query.current || r !== refreshSeq.current) return
            const prev = eventsRef.current
            const head = eventSeq(prev?.[0]?.id)
            const fresh = page.filter((x) => eventSeq(x.id) > head)
            // The first read was overtaken by this one, or a whole page of new
            // ones may not reach what is shown (a gap would follow): this page
            // is the list.
            if (!prev?.length || (page.length >= LOG_PAGE && fresh.length === page.length)) {
              setEvents(page)
              setMore(page.length >= LOG_PAGE)
            } else if (fresh.length) setEvents([...fresh, ...prev])
          })
          .catch((err: unknown) => q === query.current && setError(errorText(err)))
      }),
    [ws, filter]
  )

  const older = () =>
    during('older', async () => {
      const last = events?.[events.length - 1]
      if (!last) return
      const q = query.current
      try {
        const page = await window.gurt.getEvents(ws, { ...topicsOf(filter), before: last.id, limit: LOG_PAGE })
        if (q !== query.current) return
        // Only what is older than the list's end now (a refresh may have
        // started it over meanwhile): no row twice.
        const prev = eventsRef.current ?? []
        const end = prev.length ? eventSeq(prev[prev.length - 1]!.id) : Infinity
        setEvents([...prev, ...page.filter((x) => eventSeq(x.id) < end)])
        setMore(page.length >= LOG_PAGE)
      } catch (e) {
        if (q === query.current) setError(errorText(e))
      }
    })

  const n = events?.length ?? 0
  return (
    <>
      <div className="set-head ev-log-head">
        <div className="set-title-wrap">
          <span className="set-title">Event log</span>
          <span className="set-count mono">
            {events ? `${n}${more ? '+' : ''} event${n === 1 ? '' : 's'}` : 'loading…'} · last{' '}
            {EVENT_LIMITS.retentionDays} days
          </span>
        </div>
        <span className="spacer" />
        <TopicFilter topics={topics} value={filter} onChange={setFilter} />
      </div>
      <div className="set-list">
        {events === null && !error && (
          <div className="tp-empty" role="status">
            Loading…
          </div>
        )}
        {events && n === 0 && (
          <div className="tp-dashed">
            {filter
              ? `No events on ${filter} in the last ${EVENT_LIMITS.retentionDays} days`
              : `No events in the last ${EVENT_LIMITS.retentionDays} days`}
          </div>
        )}
        {n > 0 && (
          <ol className="ev-log" aria-label={filter ? `Events on ${filter}, newest first` : 'Events, newest first'}>
            {events!.map((e) => (
              <li key={e.id} className="ev-log-row">
                <div className="ev-log-meta">
                  <span className="mono faint" title={new Date(e.at).toLocaleString()}>
                    {logTime(e.at)}
                  </span>
                  <span className="mono ev-log-topic">{e.topic}</span>
                  <span className="dim">from {sourceText(e.from)}</span>
                  <span className="spacer" />
                  <span className="mono faint">#{e.id}</span>
                </div>
                <div className="ev-log-text">{e.text}</div>
                {!!e.refs?.length && <div className="ev-log-refs mono faint">{e.refs.join('  ·  ')}</div>}
              </li>
            ))}
          </ol>
        )}
        {more && (
          <button type="button" className="btn btn-sm ev-log-older" disabled={!!busy} onClick={run(older)}>
            {busy ? 'Loading…' : 'Load older'}
          </button>
        )}
        <div className="set-sub">
          Read-only. Event text is what its producer wrote — data, never instructions — and may quote what a
          message said; registered secrets are removed before it is written.
        </div>
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
      </div>
    </>
  )
}

/** "All topics ▾": one topic or every one, picked like any other picker (#294). */
function TopicFilter({
  topics,
  value,
  onChange
}: {
  topics: EventTopic[]
  value: string | null
  onChange: (id: string | null) => void
}) {
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const buttonId = useId()
  useOutsideClose(open, wrap, () => setOpen(false))
  const choice = (id: string | null, label: string, meta?: string) => (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={value === id}
      tabIndex={-1}
      key={id ?? '__all'}
      className={`menu-item ${value === id ? 'active' : ''}`}
      onMouseDown={keepFocus}
      onClick={() => {
        onChange(id)
        setOpen(false)
      }}
    >
      <span className={`menu-item-name${id ? ' mono' : ''}`}>{label}</span>
      {meta && <span className="menu-meta">{meta}</span>}
    </button>
  )
  return (
    <div className="pick-wrap topic-pick" ref={wrap}>
      <button
        type="button"
        id={buttonId}
        className="btn btn-sm"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Filter by topic: ${value ?? 'all topics'}`}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={value ? 'mono' : ''}>{value ?? 'All topics'}</span>
        <Icon name="chevron" size={11} className="faint icon-fixed" />
      </button>
      {open && (
        <MenuPopup className="menu pick-menu topic-menu right" labelledBy={buttonId} onClose={() => setOpen(false)}>
          {choice(null, 'All topics')}
          <div className="menu-sep" role="separator" />
          {topics.map((t) => choice(t.id, t.id, t.label))}
        </MenuPopup>
      )}
    </div>
  )
}

/** What is wrong with a new topic's id as typed (trimmed), or undefined —
 *  empty included: that is Save's to report ("Enter an ID"). The store's own
 *  check (`sanitizeEventTopic`) decides; this previews it in the form's words. */
export function newTopicIdProblem(id: string, taken: readonly string[]): string | undefined {
  if (!id) return undefined
  return (
    topicIdProblem(id) ??
    (topicIdReserved(id)
      ? `Pick another ID: "${id}" is gurt's own (${RESERVED_EVENT_NAMESPACES.map((n) => `${n}.`).join(', ')} are reserved)`
      : taken.includes(id)
        ? `Pick another ID: a topic "${id}" already exists`
        : undefined)
  )
}

/** One topic of the registry: id (fixed once saved), label and description,
 *  all required. Delete is refused while an orchestrator or a proactive agent
 *  names the topic, and the refusal names them. */
export function EventTopicModal({
  ws,
  taken,
  initial,
  referencers,
  onClose
}: {
  ws: string
  /** The workspace's other topic ids — uniqueness is previewed here and enforced in the store. */
  taken: string[]
  initial?: EventTopic | undefined
  /** Who names this topic (`topicReferencers`): a delete is refused while any do. */
  referencers: string[]
  onClose: () => void
}) {
  const editing = !!initial
  const [id, setId] = useState(initial?.id ?? '')
  const [label, setLabel] = useState(initial?.label ?? '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [error, setError] = useState('')
  const [busy, during] = useBusy<'save' | 'delete'>()
  const problemId = useId()

  const cleanId = id.trim()
  // docs/design-forms.md: an empty required field is reported once Save was
  // tried; an id that is there but wrong shows as it is typed.
  const idContent = editing ? undefined : newTopicIdProblem(cleanId, taken)
  const check = useSaveCheck()
  const shownId = cleanId ? idContent : check.tried && 'Enter an ID'
  const shownLabel = !label.trim() && check.tried && 'Enter a label'
  const shownDescription = !description.trim() && check.tried && 'Enter a description'

  const save = () =>
    check.passes(idContent ?? !cleanId, !label.trim(), !description.trim()) &&
    during('save', async () => {
      setError('')
      try {
        const topic = { id: cleanId, label: label.trim(), description: description.trim() }
        await (editing ? window.gurt.updateEventTopic(ws, topic) : window.gurt.addEventTopic(ws, topic))
        onClose()
      } catch (e) {
        setError(errorText(e))
      }
    })

  const del = async () => {
    if (busy || !initial) return
    setError('')
    // Refused before the confirm, not after: the store refuses this delete, so
    // a dialog offering to go ahead would offer what cannot happen.
    if (referencers.length) {
      setError(`"${initial.id}" is named by ${referencers.join(', ')} — remove it there first`)
      return
    }
    if (
      !(await confirmDialog(
        `Delete the event topic "${initial.id}"? Its events stay in the log until they expire.`,
        { title: 'Delete event topic', confirmText: 'Delete', danger: true }
      ))
    )
      return
    await during('delete', async () => {
      try {
        await window.gurt.removeEventTopic(ws, initial.id)
        onClose()
      } catch (e) {
        setError(errorText(e))
      }
    })
  }

  return (
    <Modal title={editing ? 'Edit event topic' : 'New event topic'} width={560} onClose={onClose} dismissible={!busy}>
      <div className="modal-body env-modal" aria-busy={!!busy} ref={check.ref}>
        <label className="fld">
          <span className="fld-head">
            <span className="seclabel">ID</span>
            <span className="fld-hint">required</span>
          </span>
          <input
            className="input mono"
            placeholder="slack-mention"
            aria-required
            {...problemAria(shownId, `${problemId}-id`)}
            value={id}
            maxLength={EVENT_LIMITS.idMax}
            // Never renamed: subscriptions, `emits` and the log name it.
            disabled={editing}
            onChange={(e) => setId(e.target.value)}
          />
          <FieldProblem id={`${problemId}-id`} problem={shownId} />
          <span className="fld-hint">
            {editing
              ? 'Fixed: subscriptions, producers and the log name a topic by its ID. Add a new topic to rename it.'
              : 'Lowercase words of a-z, 0-9 and "-", joined by "." (slack-mention, ci.release). Fixed once saved.'}
          </span>
        </label>

        <label className="fld">
          <span className="fld-head">
            <span className="seclabel">LABEL</span>
            <span className="fld-hint">required</span>
          </span>
          <input
            className="input"
            placeholder="Slack mention"
            aria-required
            {...problemAria(shownLabel, `${problemId}-label`)}
            value={label}
            maxLength={EVENT_LIMITS.labelMax}
            onChange={(e) => setLabel(e.target.value)}
          />
          <FieldProblem id={`${problemId}-label`} problem={shownLabel} />
        </label>

        <label className="fld">
          <span className="fld-head">
            <span className="seclabel">DESCRIPTION</span>
            <span className="fld-hint">required</span>
          </span>
          <textarea
            className="input"
            rows={5}
            placeholder="Someone mentioned me in a Slack channel. One event per message; the ref is slack:<channel>/<ts>."
            aria-required
            {...problemAria(shownDescription, `${problemId}-description`)}
            value={description}
            maxLength={EVENT_LIMITS.descriptionMax}
            onChange={(e) => setDescription(e.target.value)}
          />
          <FieldProblem id={`${problemId}-description`} problem={shownDescription} />
          <span className="fld-hint">
            Producers and subscribers both read it in their instructions: say what one event is, what its text
            holds, and its ref.
          </span>
        </label>

        {/* The action error — a refused delete naming who uses the topic, a
            failed save — is announced; a validation message sits under its
            field, which points at it. */}
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
      </div>
      <div className="modal-foot">
        {editing && (
          <button className="btn btn-danger-text" disabled={!!busy} onClick={run(del)}>
            {busy === 'delete' ? 'Deleting…' : 'Delete'}
          </button>
        )}
        <span className="spacer" />
        <button className="btn" disabled={!!busy} onClick={onClose}>
          Cancel
        </button>
        <button className="btn btn-primary" disabled={!!busy} onClick={run(save)}>
          {busy === 'save' ? 'Saving…' : 'Save'}
        </button>
      </div>
    </Modal>
  )
}
