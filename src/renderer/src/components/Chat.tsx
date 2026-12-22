import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type ComponentPropsWithoutRef,
  type KeyboardEvent as ReactKeyboardEvent
} from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { AnchorWithFileLink, CodeWithFileLink } from '../fileLinks'
import type {
  ChatEntry,
  ChatPermission,
  CommandInfo,
  PendingPromptInfo,
  PlanEntry,
  PromptCapabilities,
  PromptContext,
  PromptImage,
  SessionConfigOption,
  SessionModes,
  SessionNetwork,
  SessionSnapshot,
  Tree
} from '../../../shared/types'
import { agentOptionView, shownConfigOptions, withPickedValues } from '../../../shared/agentConfig'
import { agentVocabulary, isBlanketMode } from '../../../shared/agentVocabulary'
import { agentKind, useAgents } from '../useAgents'
import { useMcpFailures } from '../useMcp'
import { usePiiEntries, usePiiPlan, usePiiStatus, usePiiView, type PiiView } from '../usePii'
import { alertDialog, confirmDialog } from '../dialog'
import { errorText } from '../errorText'
import { createLogger, logErr } from '../log'
import { Icon, Dot, InfoDot } from './icons'
import { McpFailBanner } from './tags'
import { NetButton } from './Network'
import { ConfigTab } from './ConfigTab'
import { BackgroundTasks, LiveMcp } from './ChatSessionControls'
import { SessionMenu } from './SessionActions'
import { MenuPopup } from './RowContextMenu'
import { keepFocus } from '../hooks'
import { ToolStrip, type StripEntry } from './ToolStrip'
import { TabBar, deliveryOf, reviewOf, reviewerRun, useSessionTab } from './SessionTabs'
import { ReviewTab, RpmChatLine } from '../../../rpm/ui'
import { DeliveryTab, DpmChatLine } from '../../../dpm/ui'
import { ContainerTerminalButton } from './ContainerTerminalButton'
import { CopyButton } from './CopyButton'
import { run } from '../async'
import { stamp } from '../time'
import { clearChatJump, useChatJump } from '../chatJump'
import { clearReviewJump, useReviewJump } from '../reviewJump'
import { useHotkeys } from '../useHotkeys'
import { TurnEventsCard } from './TurnEvents'
import { bindingLabel, bindingMatchesEvent } from '../../../shared/hotkeys'

const log = createLogger('chat')

/** Don't ping the main process on every keystroke — once per this interval is enough
 *  to keep postponing the env's idle auto-stop while the user is composing. */
const ACTIVITY_PING_INTERVAL_MS = 5_000

/** Word count × an average tokens-per-word ratio — not the real tokenizer, just
 *  enough to animate the live thinking counter and the session size pill. */
function approxTokens(text: string): number {
  return Math.round(text.trim().split(/\s+/).filter(Boolean).length * 1.3)
}

const formatTokens = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`)

/** Height the pinned request bar overlays at the top of the feed — used both to
 *  decide when the real message counts as "scrolled out" and to clear the bar
 *  when jumping back to that message. */
const PIN_BAR_CLEARANCE = 36

/** Extra room left between the pinned bar and a message the bar's own click
 *  scrolled to. The message must land clearly *below* the "scrolled out" line:
 *  landing on it makes the bar flicker on the sub-pixel boundary. */
const PIN_LAND_GAP = 14

/** Within this distance of the bottom the feed counts as following the tail;
 *  past it, it does not — and the "back to latest" button shows. */
const STICK_PX = 40

/** Unsent composer text/context/images, kept outside React state so they survive
 *  the remount `key={sessionId}` forces on every session switch (that key exists
 *  to stop a *different* bug — stale text bleeding into the next session). Entries
 *  are dropped once a draft goes back to empty, so switching away after sending
 *  doesn't leak an entry per session for the life of the app. */
const composerDrafts = new Map<string, { text: string; chips: PromptContext[]; images: PromptImage[] }>()

/** Entry times the session log did not carry — a main process that predates
 *  stamping, or a session recorded before it. Entries that show up after this
 *  session was first loaded here are timed by when the renderer saw them; the
 *  ones already in the log stay untimed rather than claim a time they never had. */
const seenTimes = new Map<string, { at: number; endAt?: number; len: number; status?: string }>()
const baselines = new Map<string, number>()
function useEntryTimes(sessionId: string, raw: ChatEntry[] | undefined): ChatEntry[] {
  const entries = raw ?? []
  if (!raw) return entries
  if (!baselines.has(sessionId)) baselines.set(sessionId, entries.reduce((m, e) => Math.max(m, e.id), -1))
  const baseline = baselines.get(sessionId)!
  const now = Date.now()
  return entries.map((e) => {
    if (e.at != null || e.id <= baseline) return e
    const key = `${sessionId}:${e.id}`
    const len = 'text' in e ? e.text.length : 0
    const status = e.kind === 'tool' ? e.status : undefined
    const seen = seenTimes.get(key)
    if (!seen) seenTimes.set(key, { at: now, len, ...(status ? { status } : {}) })
    else {
      if (len !== seen.len) {
        seen.len = len
        seen.endAt = now
      }
      if (status !== seen.status) {
        seen.status = status as string
        if (status === 'completed' || status === 'failed' || status === 'cancelled') seen.endAt = now
      }
    }
    const t = seenTimes.get(key)!
    return { ...e, at: t.at, ...(t.endAt != null && e.endAt == null ? { endAt: t.endAt } : {}) }
  })
}

/** One compact line above the composer, its explanation behind an "i". */
export interface ComposerNote {
  text: string
  /** The full wording behind a shortened `text`, on hover. */
  title?: string
  hint: string
  /** Buttons at the end of the line (a watcher's Wake now / Cancel / Resume). */
  actions?: { label: string; title?: string; disabled?: boolean; onClick: () => void }[]
}

export function Chat({
  tree,
  snapshot,
  sessionId,
  log,
  composerNote,
  onSelect,
  onDeleted
}: {
  tree: Tree | null
  snapshot?: SessionSnapshot | undefined
  sessionId: string
  log: string[]
  /** One row above the composer, or several (an orchestrator's pending
   *  events above its wake controls). */
  composerNote?: ComposerNote | readonly ComposerNote[] | undefined
  /** Select another session — where a duplicate's fresh draft is handed to. */
  onSelect: (id: string) => void
  onDeleted: () => void
}) {
  const [activeTab, setActiveTab] = useSessionTab(sessionId, { review: !!(snapshot && reviewOf(snapshot.info)), delivery: !!(snapshot && deliveryOf(snapshot.info)) })
  const feedRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  /** Follow-the-tail flag: true until the user scrolls away from the bottom. */
  const stickRef = useRef(true)
  /** The feed is far enough from its bottom to offer the way back. */
  const [away, setAway] = useState(false)
  /** A smooth scroll to the bottom is under way: scroll events it causes must
   *  not read as the user leaving the tail. */
  const jumpingRef = useRef(false)
  const [pinnedId, setPinnedId] = useState<number | undefined>(undefined)
  const pinnedTextRef = useRef('')
  const agents = useAgents()
  // Up here with the other hooks: the snapshot guard below is an early return.
  const mcpFailures = useMcpFailures(sessionId)

  const hasSnapshot = !!snapshot
  // The timeline holds tokens; what the user sees is the view's call (open =
  // reals from the session's table, closed = what the agent sees).
  const pii = usePiiView(sessionId)
  const piiStatus = usePiiStatus(sessionId)
  const entries = usePiiEntries(useEntryTimes(sessionId, snapshot?.entries), pii)
  const plan = usePiiPlan(snapshot?.plan, pii)
  // Real usage (ACP `usage_update`) wins when the adapter sends it; otherwise fall
  // back to a rough word-count estimate over the log — not every adapter reports
  // usage yet (e.g. codex-acp).
  const usage = snapshot?.usage
  const sessionTokens = entries.reduce((sum, e) => {
    switch (e.kind) {
      case 'user':
      case 'agent':
      case 'thought':
      case 'system':
        return sum + approxTokens(e.text)
      case 'tool':
        return sum + approxTokens(`${e.title} ${e.detail ?? ''}`)
      case 'permission':
        return sum + approxTokens(e.title)
      default:
        return sum
    }
  }, 0)
  const sizeLabel = usage
    ? `${formatTokens(usage.used)}/${formatTokens(usage.size)} tokens`
    : `~${formatTokens(sessionTokens)} tokens`
  const userEntries = entries.filter(
    (e): e is ChatEntry & { kind: 'user' } => e.kind === 'user' && !!e.text.trim()
  )
  const lastUserEntry = userEntries[userEntries.length - 1]
  const lastUserId = lastUserEntry?.id
  const pinnedEntry = userEntries.find((e) => e.id === pinnedId)
  if (pinnedEntry) pinnedTextRef.current = pinnedEntry.text

  // Keep the feed glued to its bottom edge while it's following the tail. A
  // ResizeObserver catches every way the tail can move — text streaming into
  // the same entry, the live thinking row appearing, the composer or plan bar
  // resizing the viewport — which a discrete "new entry" effect misses.
  useLayoutEffect(() => {
    const feed = feedRef.current
    const inner = innerRef.current
    if (!feed || !inner) return
    stickRef.current = true
    setAway(false)
    feed.scrollTop = feed.scrollHeight
    const ro = new ResizeObserver(() => {
      if (stickRef.current) feed.scrollTop = feed.scrollHeight
    })
    ro.observe(inner)
    ro.observe(feed)
    return () => ro.disconnect()
    // activeTab: the feed is a fresh element every time the Chat tab comes back.
  }, [sessionId, hasSnapshot, activeTab])

  // Sending a prompt jumps to the tail even if the user had scrolled up.
  useLayoutEffect(() => {
    const feed = feedRef.current
    if (!feed || lastUserId === undefined) return
    stickRef.current = true
    setAway(false)
    feed.scrollTop = feed.scrollHeight
  }, [lastUserId])

  /** Re-arm tail-following once the user is back within reach of the bottom. */
  const onFeedScroll = () => {
    const el = feedRef.current
    if (!el) return
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    if (jumpingRef.current) {
      if (gap < STICK_PX) jumpingRef.current = false
      else return
    }
    // The button mirrors the follow flag exactly: whenever new output would
    // land out of sight, the way back is on screen — not only while scrolling.
    stickRef.current = gap < STICK_PX
    setAway(!stickRef.current)
  }

  /** Back to what is happening now: glide to the bottom and follow the tail again. */
  const jumpToLatest = () => {
    const feed = feedRef.current
    if (!feed) return
    stickRef.current = true
    jumpingRef.current = true
    setAway(false)
    feed.scrollTo({ top: feed.scrollHeight, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
    // The glide may end short (content grew under it) without a scroll event
    // at the bottom; the next user scroll must not be swallowed.
    window.setTimeout(() => {
      jumpingRef.current = false
      // Landed short (content grew under the glide): finish the trip — the
      // ResizeObserver only re-pins on the next growth.
      if (stickRef.current) feed.scrollTop = feed.scrollHeight
    }, 900)
  }

  // The jump-to-latest hotkey (Settings → Hotkeys), for the chat on screen.
  const hotkeys = useHotkeys()
  const jumpRef = useRef(jumpToLatest)
  jumpRef.current = jumpToLatest
  const chatOpen = activeTab === 'chat' && hasSnapshot
  useEffect(() => {
    if (!chatOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !bindingMatchesEvent(hotkeys.chatLatest, e)) return
      e.preventDefault()
      jumpRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [chatOpen, hotkeys])

  // The "your request" bar tracks whichever user message the current scroll
  // position has passed — like a scrollspy following section headings — so
  // scrolling back through history always shows the request that's "active"
  // for what's on screen, not just the very last one in the whole session.
  // Recomputed from live geometry on every scroll/resize rather than tracked
  // incrementally: an IntersectionObserver only fires when a node crosses the
  // visibility threshold, so a node that jumps straight from above-the-fold
  // to below-the-fold (a fast scrollbar drag, Home/End) never fires and its
  // last-known state goes stale.
  useEffect(() => {
    const feed = feedRef.current
    if (!feed || userEntries.length === 0) {
      setPinnedId(undefined)
      return
    }
    const nodes = userEntries
      .map((e) => ({ id: e.id, node: feed.querySelector<HTMLElement>(`.msg-user[data-eid="${e.id}"]`) }))
      .filter((n): n is { id: number; node: HTMLElement } => !!n.node)
    if (nodes.length === 0) {
      setPinnedId(undefined)
      return
    }

    const recompute = () => {
      const feedTop = feed.getBoundingClientRect().top
      let active: number | undefined
      for (const { id, node } of nodes) {
        const top = node.getBoundingClientRect().top - feedTop
        // A message resting closer to the feed's top than the bar is tall
        // (the opening request, with only the feed's padding above it) sits
        // "under the bar" even fully scrolled up, so it would never count as
        // back in view. Its line sits halfway to where it rests instead: at
        // the top of the feed it is plainly on screen and the bar leaves.
        const rest = top + feed.scrollTop
        if (top < Math.min(PIN_BAR_CLEARANCE, rest / 2)) active = id
      }
      setPinnedId(active)
    }
    recompute()
    feed.addEventListener('scroll', recompute, { passive: true })
    const ro = new ResizeObserver(recompute)
    ro.observe(feed)
    return () => {
      feed.removeEventListener('scroll', recompute)
      ro.disconnect()
    }
    // `userEntries` is a fresh array on every render — including it would tear
    // down and re-attach the scroll listener on every streamed chunk. The set of
    // user messages it reads only grows, and it grows exactly when `lastUserId`
    // changes, which is the dependency standing in for it here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, hasSnapshot, lastUserId])

  // Clicking the pinned bar jumps straight to the real message it's echoing,
  // clearing the same clearance the recompute above uses so the bar doesn't
  // immediately re-cover it.
  const scrollToPinned = (moveFocus: boolean) => {
    const feed = feedRef.current
    const id = pinnedId ?? lastUserId
    if (!feed || id === undefined) return
    const node = feed.querySelector<HTMLElement>(`.msg-user[data-eid="${id}"]`)
    if (!node) return
    if (moveFocus) node.focus({ preventScroll: true })
    // The message lands just under the bar, so the bar hands over to the
    // previous request (or leaves) through its own transition instead of
    // fighting the message for the same spot.
    feed.scrollTo({
      top: Math.max(0, node.offsetTop - PIN_BAR_CLEARANCE - PIN_LAND_GAP),
      behavior: prefersReducedMotion() ? 'auto' : 'smooth'
    })
  }

  // A link elsewhere (the Review tab's history) asked for this chat at an
  // entry: show the Chat tab, then scroll to it once it is rendered.
  const jump = useChatJump(sessionId)
  useEffect(() => {
    if (!jump) return
    if (activeTab !== 'chat') {
      setActiveTab('chat')
      return
    }
    const feed = feedRef.current
    const line = jump.line
    const eid =
      jump.entryId ??
      (line &&
        entries.find(
          (e) => e.kind === 'system' && e.rpm?.executor === line.executor && e.rpm.run === line.run && e.rpm.seq === line.seq
        )?.id)
    const node = eid === undefined ? null : feed?.querySelector<HTMLElement>(`[data-eid="${eid}"]`)
    if (!feed || !node) {
      // Not in the log (yet): the snapshot may still be on its way; drop it once it is here.
      if (hasSnapshot) clearChatJump(jump)
      return
    }
    stickRef.current = false
    feed.scrollTo({
      top: Math.max(0, node.offsetTop - PIN_BAR_CLEARANCE - PIN_LAND_GAP),
      behavior: prefersReducedMotion() ? 'auto' : 'smooth'
    })
    clearChatJump(jump)
    // setActiveTab is a fresh closure every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump, activeTab, hasSnapshot, entries.length])

  // A link elsewhere (an F-number, the badge, a notification) asked for this
  // executor's Review tab, focused: show the tab; ReviewTab takes the focus.
  const reviewJump = useReviewJump(sessionId)
  const hasReview = !!(snapshot && reviewOf(snapshot.info))
  useEffect(() => {
    if (!reviewJump) return
    if (hasReview) setActiveTab('review')
    else if (hasSnapshot) clearReviewJump(reviewJump)
    // setActiveTab is a fresh closure every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewJump, hasReview, hasSnapshot])

  // Esc stops the current turn while the agent is working (replaces the Stop
  // button). Ignore Esc raised from a text field (the composer excepted — focus stays there while the agent works) so it can close its own popup,
  // and while any modal/dialog is open — there Esc means "dismiss it", and both
  // listeners live on window, so this one must stand down explicitly.
  const busy = snapshot?.busy ?? false
  // ACP v2: the agent works on its own outside gurt's turn — background work,
  // or a cycle it started itself (`requires_action` with nothing to answer
  // included). Stop applies to it as to a turn.
  const agentActive = snapshot?.agentWorking ?? false
  const pending = snapshot?.pending ?? []
  const pendingCount = pending.length
  /** Text (and chips) handed back to the composer when a queued prompt is
   *  pulled out of the queue — bumped by `at` so the same text twice still
   *  registers as a second hand-back. */
  const [restore, setRestore] = useState<{ text: string; context: PromptContext[]; at: number } | null>(null)
  useEffect(() => {
    if (!busy && !pendingCount && !agentActive) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') && !t.classList.contains('composer-input')) return
      if (document.querySelector('.modal-backdrop, .cmp-menu, .gear-pop')) return
      e.preventDefault()
      // Stop means stop. Anything queued behind this turn would otherwise fire
      // the instant the turn it was waiting on ends, which is the opposite of
      // what the key was pressed for — so it comes back to the composer, where
      // the user can edit it, drop it, or send it again.
      window.gurt
        .sessionClearPending(sessionId)
        .then((dropped) => {
          if (!dropped.length) return
          setRestore({
            text: dropped.map((p) => p.text).join('\n\n'),
            context: dropped.flatMap((p) => p.context ?? []),
            at: Date.now()
          })
        })
        .catch(logErr('sessionClearPending'))
      // Stopping also stops the agent's own work (ACP v2): its foreground
      // cycle and, where the agent allows it, its background work.
      if (busy || agentActive) window.gurt.sessionCancel(sessionId).catch(logErr('sessionCancel'))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, pendingCount, agentActive, sessionId])

  if (!snapshot) return <div className="pane-note" role="status">Loading session…</div>

  const { info, modes, commands, configOptions, promptCapabilities } = snapshot

  const hasPlan = !!plan && plan.length > 0

  // The live tail indicator appears only when the tail itself shows no
  // activity: a pending permission card or a running tool row is already the
  // "what's happening" signal (and a streaming thought carries its own
  // "thinking…" header). While session/load is in flight it reads "resuming…".
  const lastEntry = entries[entries.length - 1]
  const tailBusy =
    (lastEntry?.kind === 'tool' &&
      (lastEntry.status === 'in_progress' || lastEntry.status === 'pending')) ||
    lastEntry?.kind === 'thought'
  const liveTail = !busy
    ? null
    : snapshot.resuming
      ? 'resuming session…'
      : info.awaitingInput || tailBusy
        ? null
        : 'thinking…'

  // Rewind needs an agent that is idle: the turn in flight, a queued message,
  // an unanswered permission or work the agent runs on its own (ACP v2:
  // background work, a cycle it started) would each be cut off mid-sentence. An ACP v2 agent
  // that cannot fork cannot be rewound at all: the action stays, disabled,
  // with the reason.
  const background = snapshot?.backgroundTasks ?? []
  const rewindUnavailable = snapshot?.rewindUnavailable
  const canRewind = info.state === 'started' && !snapshot?.liveMcp?.applying && !busy && !pendingCount && !info.awaitingInput && !agentActive
  const rewindTo = async (entryId: number) => {
    if (
      !(await confirmDialog(
        'Rewind to before this message? It and everything after it are removed from the conversation, and the agent forgets them too. Writable clones are restored to before this prompt when checkpoints are available. Current edits will be replaced; a safety checkpoint is saved for manual recovery. Old messages without checkpoints rewind only the conversation. Packages, databases, network effects and files outside the clones cannot be reverted. The message comes back in the composer.',
        { title: 'Rewind conversation', confirmText: 'Rewind', danger: true }
      ))
    )
      return
    try {
      const { text } = await window.gurt.sessionRewind(sessionId, entryId)
      setRestore({ text, context: [], at: Date.now() })
    } catch (e) {
      await alertDialog(errorText(e))
    }
  }
  const branchAt = async (entryId: number) => {
    try {
      onSelect((await window.gurt.sessionBranch(sessionId, entryId)).id)
    } catch (e) {
      await alertDialog(errorText(e))
    }
  }

  // The wait indicator is one more icon on the tail strip (a strip of its own
  // when the tail is a text) rather than a row that comes and goes.
  const blocks = feedBlocks(entries.filter((e) => !isCompleteEcho(e)))
  if (liveTail) {
    const standIn: StripEntry = {
      kind: 'thought',
      id: TAIL_ID,
      text: liveTail,
      at: tailSince(sessionId, liveTail, lastEntry)
    }
    const tail = blocks[blocks.length - 1]
    if (tail?.kind === 'strip') tail.entries.push(standIn)
    else blocks.push({ kind: 'strip', entries: [standIn] })
  }

  return (
    <div className="chat">
      <div className="chat-head">
        <TabBar active={activeTab} onChange={setActiveTab} review={reviewOf(info)} delivery={deliveryOf(info)} />
        <span className="spacer" />
        <span className="chat-pill">{sizeLabel}</span>
        {snapshot?.liveMcp && <LiveMcp key={sessionId} info={info} live={snapshot.liveMcp} />}
        {background.length > 0 && <BackgroundTasks key={sessionId} sessionId={sessionId} tasks={background} />}
        <ContainerTerminalButton info={info} />
        {/* A session already running is exactly where "this was set up wrong"
            is noticed — duplicate/delete belong on this header, not only on the
            draft pane the session has left behind. */}
        <SessionMenu info={info} onSelect={onSelect} onDeleted={onDeleted} />
        {/* ACP v2: the agent keeps work running on its own (terminals, detached
            tool calls, subagents) — the session is not idle, and Esc stops it. */}
        {!busy && agentActive && !background.length && (
          <span className="chat-hint mono">agent working on its own</span>
        )}
        {(busy || pendingCount > 0 || agentActive) && <span className="chat-hint mono">esc to stop</span>}
      </div>

      {/* A local MCP server that would not start does not fail the session
          (§6): without this the agent would simply be missing tools, and the
          reason would be in ~/.gurt/logs. */}
      <McpFailBanner failures={mcpFailures} />

      {activeTab === 'config' && <ConfigTab tree={tree} snapshot={snapshot} />}

      {activeTab === 'review' && (
        <ReviewTab
          // Per pane, not per loop: an executor and its reviewers show one
          // loop, but each opens on its own run with its own filter and row.
          key={sessionId}
          executor={reviewOf(info) ?? sessionId}
          focus={reviewJump}
          onFocused={() => reviewJump && clearReviewJump(reviewJump)}
          // A reviewer's tab shows its executor's loop, opened on the run it reviews.
          initialRun={reviewerRun(info)}
        />
      )}

      {activeTab === 'delivery' && <DeliveryTab key={sessionId} session={sessionId} />}

      {activeTab === 'logs' && (
        <pre className="env-log">{log.length ? log.join('\n') : 'No logs yet'}</pre>
      )}

      {activeTab === 'chat' && (
        <>
          <div className="feed-wrap">
            {lastUserEntry && (
              <PinnedRequest
                text={pinnedTextRef.current || lastUserEntry.text}
                visible={pinnedId !== undefined}
                onNavigate={scrollToPinned}
              />
            )}
            <button
              type="button"
              className={`jump-latest ${away ? '' : 'off'}`}
              onClick={jumpToLatest}
              tabIndex={away ? 0 : -1}
              aria-hidden={!away}
              title={`Back to the latest messages · ${bindingLabel(hotkeys.chatLatest)}`}
            >
              <Icon name="chevron" size={13} />
              <span>Latest</span>
              {busy && <Dot tone="accent" pulse size={6} />}
            </button>
            <div className="feed" ref={feedRef} onScroll={onFeedScroll}>
              <div className="feed-inner" ref={innerRef}>
                {blocks.map((b) =>
                  b.kind === 'strip' ? (
                    <div className="msg msg-tool" key={`s${b.entries[0]!.id}`}>
                      <MsgTime at={stripTime(b.entries)} />
                      <span className="msg-dot msg-dot-sm msg-dot-idle" />
                      <ToolStrip
                        entries={b.entries}
                        agentKind={agentKind(agents, info.agent)}
                        busy={busy}
                        liveId={busy ? (liveTail ? TAIL_ID : entries[entries.length - 1]?.id) : undefined}
                      />
                    </div>
                  ) : (
                    <Msg
                      key={b.entry.id}
                      entry={b.entry}
                      sessionId={sessionId}
                      {...(canRewind ? { onRewind: (id: number) => void rewindTo(id) } : {})}
                      {...(canRewind && rewindUnavailable ? { rewindDisabled: rewindUnavailable } : {})}
                      {...(snapshot.info.role !== 'watcher' ? { onBranch: (id: number) => void branchAt(id) } : {})}
                    />
                  )
                )}
              </div>
            </div>
          </div>

          {plan && plan.length > 0 && <PlanPinned plan={plan} />}

          <Composer
            key={sessionId}
            sessionId={sessionId}
            agentKind={agentKind(agents, info.agent)}
            network={info.network}
            busy={busy}
            pending={pending}
            pendingBlocked={snapshot.pendingBlocked}
            restore={restore}
            flush={!hasPlan}
            modes={modes}
            modeless={snapshot.modeless}
            commands={commands ?? []}
            configOptions={configOptions ?? []}
            configValues={info.configValues}
            promptCaps={promptCapabilities}
            pii={pii}
            piiNote={piiStatus?.ready ? undefined : `masking is off: ${piiStatus?.reason ?? 'reading masking settings…'}`}
            note={composerNote}
          />
        </>
      )}
    </div>
  )
}

const prefersReducedMotion = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches

type FeedBlock = { kind: 'strip'; entries: StripEntry[] } | { kind: 'entry'; entry: ChatEntry }

/** Id of the stand-in "thinking" icon shown while the agent works with nothing live on screen. */
const TAIL_ID = -1

/** End time of a strip, ignoring the stand-in icon. */
const stripTime = (es: StripEntry[]): number | undefined => {
  const real = es.filter((e) => e.id !== TAIL_ID)
  const last = real[real.length - 1]
  return last ? (last.endAt ?? last.at) : undefined
}

/** The log line the `complete` tool leaves ("complete: no_changes", …): bookkeeping
 *  the proposal UI already surfaces, and the call itself shows as a tool icon —
 *  so it stays in the log but not in the feed. */
const isCompleteEcho = (e: ChatEntry): boolean => e.kind === 'system' && e.text.startsWith('complete: ')

const isStripEntry = (e: ChatEntry): e is StripEntry =>
  (e.kind === 'tool' && e.toolKind !== 'subagent') || e.kind === 'thought'

/** Fold each run of consecutive tool calls / thoughts into one strip, so the
 *  feed reads as texts with a single icon row between them. */
function feedBlocks(entries: ChatEntry[]): FeedBlock[] {
  const out: FeedBlock[] = []
  for (const e of entries) {
    if (isStripEntry(e)) {
      const last = out[out.length - 1]
      if (last?.kind === 'strip') last.entries.push(e)
      else out.push({ kind: 'strip', entries: [e] })
    } else out.push({ kind: 'entry', entry: e })
  }
  return out
}

/** Sticky one-line echo of the user's last request. Shown only while the real
 *  message is scrolled out of view (`visible`); otherwise it slides away and
 *  the in-feed message takes over. Clicking it jumps to that message; the
 *  separate expand toggle (shown only when the preview is actually truncated)
 *  reveals the full text in place without leaving the current scroll spot. */
function PinnedRequest({
  text,
  visible,
  onNavigate
}: {
  text: string
  visible: boolean
  onNavigate: (moveFocus: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const textRef = useRef<HTMLSpanElement>(null)
  const [truncated, setTruncated] = useState(false)

  // Only re-measure while collapsed: expanded text wraps instead of
  // overflowing, so checking then would wrongly read as "not truncated"
  // and hide the toggle needed to collapse back.
  useLayoutEffect(() => {
    const el = textRef.current
    if (!el || open) return
    const check = (): void => setTruncated(el.scrollWidth > el.clientWidth)
    check()
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [text, open])

  return (
    <div
      className={`pinned-req has-copy ${open ? 'open' : ''} ${visible ? '' : 'off'}`}
      inert={!visible}
      onClick={() => onNavigate(false)}
    >
      <button
        type="button"
        className="pinned-req-jump"
        aria-label="Jump to your request"
        onClick={(event) => {
          event.stopPropagation()
          onNavigate(event.detail === 0)
        }}
      >
        <span className="seclabel">↑ YOUR REQUEST</span>
        <span className="pinned-req-text" ref={textRef} key={text}>
          {text}
        </span>
      </button>
      <CopyButton text={text} title="Copy request" className="copy-inline" />
      {truncated && (
        <button
          type="button"
          className="pinned-req-toggle mono"
          aria-expanded={open}
          onClick={(event) => {
            event.stopPropagation()
            setOpen((o) => !o)
          }}
        >
          {open ? 'collapse ▴' : 'expand ▾'}
        </button>
      )}
    </div>
  )
}

// ---- feed entries ----

/** Fenced code block from an agent message, with a hover-revealed button to
 *  copy its literal text — the whole reason someone reads a code block in a
 *  chat is usually to lift it out, and `<pre>` gives no way to do that. Reads
 *  from the rendered DOM node rather than the markdown AST so it copies
 *  exactly what's on screen, syntax quirks and all. */
function CodeBlock({ node: _node, ...rest }: ComponentPropsWithoutRef<'pre'> & { node?: unknown }) {
  const ref = useRef<HTMLPreElement>(null)
  return (
    <div className="code-block has-copy">
      <pre ref={ref} {...rest} />
      <CopyButton text={() => ref.current?.textContent ?? ''} title="Copy code" />
    </div>
  )
}

export function ArchiveChat({ entries, sessionId }: { entries: ChatEntry[]; sessionId: string }) {
  return <div className="chat archive-chat"><div className="feed"><div className="feed-inner">
    {feedBlocks(entries.filter((e) => !isCompleteEcho(e))).map((block) => block.kind === 'strip'
      ? <div className="msg msg-tool" key={`s${block.entries[0]!.id}`}>
        <MsgTime at={stripTime(block.entries)} />
        <ToolStrip entries={block.entries} busy={false} />
      </div>
      : <Msg key={block.entry.id} entry={block.entry} sessionId={sessionId} readOnly />)}
    {!entries.length && <div className="pane-note">No messages in this session</div>}
  </div></div></div>
}

function Msg({
  entry,
  sessionId,
  readOnly = false,
  onRewind,
  rewindDisabled,
  onBranch
}: {
  entry: ChatEntry
  sessionId: string
  readOnly?: boolean
  /** Offered on a user message while the session can be rewound. */
  onRewind?: (entryId: number) => void
  /** Why Rewind is shown disabled (an ACP v2 agent that cannot fork). */
  rewindDisabled?: string
  /** Offered on a user message: a new draft carrying the conversation before it. */
  onBranch?: (entryId: number) => void
}) {
  switch (entry.kind) {
    case 'user':
      return (
        <div className="msg msg-user has-copy" data-eid={entry.id} tabIndex={-1}>
          <CopyButton text={entry.text} title="Copy message" />
          <MsgTime at={entry.at} />
          <span className="msg-dot msg-dot-user" />
          <div className="msg-you seclabel">YOU</div>
          <div className="msg-text user">{entry.text}</div>
          {entry.events && <TurnEventsCard events={entry.events} at={entry.at} />}
          {!readOnly && (onRewind || onBranch) && (
            <div className="msg-actions">
              {onRewind && (
                <button
                  className="msg-action"
                  disabled={!!rewindDisabled}
                  title={rewindDisabled ?? 'Remove this message and everything after it, and let the agent forget them'}
                  onClick={() => onRewind(entry.id)}
                >
                  Rewind
                </button>
              )}
              {onBranch && (
                <button
                  className="msg-action"
                  title="Start a new draft from the conversation before this message"
                  onClick={() => onBranch(entry.id)}
                >
                  Branch
                </button>
              )}
            </div>
          )}
        </div>
      )
    case 'agent':
      return (
        <div className="msg has-copy">
          <CopyButton text={entry.text} title="Copy message" />
          <MsgTime at={entry.endAt ?? entry.at} />
          <span className="msg-dot msg-dot-accent" />
          <div className="msg-text markdown">
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ pre: CodeBlock, code: CodeWithFileLink, a: AnchorWithFileLink }}>
              {entry.text}
            </ReactMarkdown>
          </div>
        </div>
      )
    case 'subagent':
      return (
        <details className="msg subagent-card">
          <summary>
            <span>Subagent · {entry.title}</span>
            <span className="chat-hint mono">{entry.state.replaceAll('_', ' ')}</span>
          </summary>
          {feedBlocks(entry.entries).map((block) => block.kind === 'strip'
            ? <div className="msg msg-tool" key={`s${block.entries[0]!.id}`}>
                <ToolStrip entries={block.entries} busy={entry.state === 'running'} />
              </div>
            : <Msg key={block.entry.id} entry={block.entry} sessionId={sessionId} readOnly />)}
          {!entry.entries.length && <div className="msg-sys">No messages or tool calls yet</div>}
        </details>
      )
    case 'tool':
      if (entry.toolKind === 'subagent') {
        return <Msg entry={{
          kind: 'subagent', childSessionId: entry.toolCallId, id: entry.id, entries: [],
          title: entry.title.replace(/^Subagent: /, '').replace(/ — subagent view not implemented yet$/, ''),
          state: entry.status === 'completed' ? 'idle' : 'unknown'
        }} sessionId={sessionId} readOnly />
      }
      return null
    case 'thought':
      // Grouped into a `ToolStrip` by the feed.
      return null
    case 'permission':
      if (readOnly) return <div className="msg msg-tool"><MsgTime at={entry.at} />
        <div className="msg-sys mono">{entry.title}{entry.chosen ? ` · ${entry.chosen}` : ' · unanswered'}</div>
      </div>
      return <PermissionMsg entry={entry} sessionId={sessionId} />
    case 'system':
      // An RPM handoff (t3v2 §10.2, t2v3 C): a neutral dot like any service line.
      if (entry.rpm)
        return (
          <div className="msg msg-tool has-copy" data-eid={entry.id}>
            <CopyButton text={entry.rpm.text ?? entry.text} title="Copy message" />
            <MsgTime at={entry.at} />
            <span className="msg-dot msg-dot-sm msg-dot-idle" />
            <RpmChatLine line={entry.rpm} />
            {entry.events && <TurnEventsCard events={entry.events} at={entry.at} />}
          </div>
        )
      // A DPM line (docs/requirements-delivery.md §12): the same neutral dot. On a fix message the entry's text is
      // the message as the agent got it, behind ▾.
      if (entry.dpm)
        return (
          <div className="msg msg-tool has-copy" data-eid={entry.id}>
            <CopyButton text={entry.dpm.text ?? entry.text} title="Copy message" />
            <MsgTime at={entry.at} />
            <span className="msg-dot msg-dot-sm msg-dot-idle" />
            <DpmChatLine line={entry.dpm} entryText={entry.text} />
            {entry.events && <TurnEventsCard events={entry.events} at={entry.at} />}
          </div>
        )
      return (
        <div className="msg msg-tool has-copy" data-eid={entry.id}>
          <CopyButton text={entry.text} title="Copy message" />
          <MsgTime at={entry.at} />
          <span className="msg-dot msg-dot-sm msg-dot-idle" />
          <div className="msg-sys mono">{entry.text}</div>
          {entry.events && <TurnEventsCard events={entry.events} at={entry.at} />}
        </div>
      )
  }
}

/** When the agent started waiting on its next move: the last log timestamp, or
 *  — for logs without one — the first time this wait was seen here. Kept outside
 *  React so remounting (switching session or tab) does not restart the clock. */
const tailStarts = new Map<string, number>()
function tailSince(sessionId: string, label: string, last: ChatEntry | undefined): number {
  const stamped = last ? (last.endAt ?? last.at) : undefined
  if (stamped != null) return stamped
  const key = `${sessionId}:${label}`
  if (!tailStarts.has(key)) tailStarts.set(key, Date.now())
  return tailStarts.get(key)!
}

/** End time of an entry, in the gutter left of the rail. */
function MsgTime({ at }: { at?: number | undefined }) {
  if (at == null) return null
  const t = stamp(at)
  return (
    <span className="msg-time mono" title={new Date(at).toLocaleString()}>
      {t.time}
      {t.date && <span className="msg-date">{t.date}</span>}
    </span>
  )
}

function PermissionMsg({
  entry,
  sessionId
}: {
  entry: ChatPermission & { id: number; at?: number | undefined }
  sessionId: string
}) {
  const pending = !entry.chosen
  return (
    <div className="msg has-copy">
      <CopyButton
        title="Copy message"
        text={() => {
          const chosen = entry.chosen
            ? `→ ${entry.options.find((o) => o.optionId === entry.chosen)?.name ?? entry.chosen}${entry.chosen === 'auto' ? ' (auto)' : ''}`
            : entry.options.map((o) => o.name).join(' / ')
          return `${entry.title}\n${chosen}`
        }}
      />
      <MsgTime at={entry.at} />
      <span
        className={`msg-dot ${pending ? 'msg-dot-warn dot-pulse' : 'msg-dot-idle'}`}
      />
      <div className={`perm-card ${pending ? '' : 'settled'}`}>
        <div className="perm-head">
          <Icon name="lock" size={14} className="icon-warn" />
          <span className="perm-title">{entry.title}</span>
        </div>
        {entry.detail && <pre className="perm-detail mono">{entry.detail}</pre>}
        <div className="perm-foot">
          {entry.chosen ? (
            <span className="perm-chosen mono">
              → {entry.options.find((o) => o.optionId === entry.chosen)?.name ?? entry.chosen}
              {entry.chosen === 'auto' ? ' (auto)' : ''}
            </span>
          ) : (
            entry.options.map((o) => (
              <button
                key={o.optionId}
                className={o.kind?.startsWith('allow') ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
                onClick={run(() =>
                  window.gurt.sessionPermission(sessionId, entry.id, o.optionId).catch(logErr('sessionPermission'))
                )}
              >
                {o.name}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

// ---- pinned plan bar (bottom) ----

function PlanPinned({ plan }: { plan: PlanEntry[] }) {
  const [open, setOpen] = useState(false)
  const done = plan.filter((p) => p.status === 'completed').length
  const current = plan.find((p) => p.status === 'in_progress') ?? plan.find((p) => p.status !== 'completed')
  return (
    <div className="plan-pin">
      <button
        type="button"
        className="plan-pin-bar"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="seclabel">{open ? '▾' : '▸'} PLAN</span>
        <span className="plan-count mono">
          {done} / {plan.length}
        </span>
        {!open && current && <span className="plan-current">◪ {current.content}</span>}
      </button>
      {open && (
        <div className="plan-list">
          {plan.map((p, i) => (
            <div
              key={i}
              className={`plan-item ${
                p.status === 'completed' ? 'done' : p.status === 'in_progress' ? 'active' : ''
              }`}
            >
              <span className="pm mono">
                {p.status === 'completed' ? '✓' : p.status === 'in_progress' ? '›' : '·'}
              </span>
              {p.content}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ---- composer ----

const MAX_TA_HEIGHT = 220

/** Trailing-slash-tolerant basename, also handling `git:` pseudo-paths. */
const basename = (p: string): string => {
  if (p.startsWith('git:')) return p
  const cleaned = p.replace(/\/+$/, '')
  return cleaned.split('/').pop() || cleaned || p
}

const chipIcon = (path: string): 'branch' | 'folder' | 'file' =>
  path.startsWith('git:') ? 'branch' : path.endsWith('/') ? 'folder' : 'file'

/** Preview thumbnails for attached images, each with a remove button. */
export function ImageThumbs({ images, onRemove }: { images: PromptImage[]; onRemove: (i: number) => void }) {
  if (!images.length) return null
  return (
    <div className="composer-images">
      {images.map((img, i) => (
        <div key={`img-${img.name}-${i}`} className="img-thumb" title={img.name}>
          <img src={`data:${img.mimeType};base64,${img.data}`} alt={img.name} />
          <button className="img-x" title="Remove image" onClick={() => onRemove(i)}>
            <Icon name="x" size={10} />
          </button>
        </div>
      ))}
    </div>
  )
}

/** Image files out of a paste event, or an empty list. */
export function pastedImages(e: ReactClipboardEvent): File[] {
  return Array.from(e.clipboardData?.items ?? [])
    .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
    .map((it) => it.getAsFile())
    .filter((f): f is File => f != null)
}

/** Read image files into prompt images, skipping non-images and unreadable files. */
export async function readImages(files: File[]): Promise<PromptImage[]> {
  const out: PromptImage[] = []
  for (const f of files) {
    if (!f.type.startsWith('image/')) continue
    try {
      out.push({ name: f.name || 'pasted image', mimeType: f.type, data: await fileToBase64(f) })
    } catch (e) {
      log.warn('image attach failed', { name: f.name, err: e })
    }
  }
  return out
}

/** Read a File as bare base64 (no `data:...;base64,` prefix), for an ACP image block. */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    // readAsDataURL always yields a string; anything else is a reader that did
    // not do what was asked, not a file to attach.
    r.onload = () =>
      typeof r.result === 'string'
        ? resolve(r.result.replace(/^data:[^,]*,/, ''))
        : reject(new Error(`could not read "${file.name}"`))
    r.onerror = () => reject(r.error ?? new Error(`could not read "${file.name}"`))
    r.readAsDataURL(file)
  })
}

function Composer({
  sessionId,
  agentKind,
  network,
  busy,
  pending,
  pendingBlocked,
  restore,
  flush,
  modes,
  modeless,
  commands,
  configOptions,
  configValues,
  promptCaps,
  pii,
  piiNote,
  note
}: {
  sessionId: string
  /** The session agent's kind (`AgentManifest.id`) — scopes agent-specific UI fixups. */
  agentKind?: string | undefined
  /** The session's egress mode — what the network button on the bar reports (§8). */
  network?: SessionNetwork | undefined
  busy: boolean
  /** Prompts already sent that are waiting their turn, oldest first. */
  pending: PendingPromptInfo[]
  /** Why the queue is not moving with no turn running (a clone held elsewhere). */
  pendingBlocked?: string | undefined
  /** A queued prompt pulled back out of the queue upstream (Esc) — its text and
   *  chips land back in this composer. */
  restore?: { text: string; context: PromptContext[]; at: number } | null
  /** No plan bar above — the composer sits flush against the feed. */
  flush: boolean
  modes?: SessionModes | undefined
  /** The agent session has no modes (ACP v2): its mode-like config option
   *  is shown with the others (`shownConfigOptions`). */
  modeless?: boolean | undefined
  commands: CommandInfo[]
  configOptions: SessionConfigOption[]
  /** The picks this session was started (or last switched) with — what the gear
   *  highlights when the agent does not echo a choice back. */
  configValues?: Record<string, string | boolean> | undefined
  promptCaps?: PromptCapabilities | undefined
  /** The masking view switch. Display only: it never changes what the agent
   *  receives. */
  pii: PiiView
  /** Why masking is not (fully) active for this session, when it is not — shown
   *  on the switch, which stays visible so its absence is never the question. */
  piiNote?: string | undefined
  /** What the session can no longer do, said once above the composer (an
   *  ended proactive run's closed tools); an orchestrator's rows. */
  note?: ComposerNote | readonly ComposerNote[] | undefined
}) {
  const draft = composerDrafts.get(sessionId)
  const [text, setText] = useState(draft?.text ?? '')
  const [focused, setFocused] = useState(false)
  const [chips, setChips] = useState<PromptContext[]>(draft?.chips ?? [])
  const [images, setImages] = useState<PromptImage[]>(draft?.images ?? [])
  const [slashOpen, setSlashOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [gearOpen, setGearOpen] = useState(false)
  const [netOpen, setNetOpen] = useState(false)
  const [cmdQuery, setCmdQuery] = useState('')
  const [cmdIdx, setCmdIdx] = useState(0)
  /** null → the add-context item list; 'file'/'folder' → an inline path input. */
  const [addKind, setAddKind] = useState<'file' | 'folder' | null>(null)
  /** The path box Escape just left: its item takes focus back as the list
   *  returns (WAI-ARIA APG: a submenu's Escape goes back to its parent item). */
  const [addBack, setAddBack] = useState<'file' | 'folder' | null>(null)
  const addPathLabelId = useId()
  const addHeadId = useId()
  const addBtnRef = useRef<HTMLButtonElement>(null)
  const [addPath, setAddPath] = useState('')
  const [micOn, setMicOn] = useState(false)
  /** Last dictation failure, shown inline so the mic never fails silently (#audio). */
  const [micError, setMicError] = useState<string | null>(null)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const cmdRef = useRef<HTMLInputElement>(null)
  /** The keyboard-highlighted command row — kept scrolled into view. */
  const cmdActiveRef = useRef<HTMLDivElement>(null)
  /** Anchor spans wrapping each popup trigger button — the popup renders inside
   *  its anchor so it pops up over that button, and outside-click detection
   *  checks containment against the anchor (popup + button) alone. */
  const addAnchorRef = useRef<HTMLSpanElement>(null)
  const slashAnchorRef = useRef<HTMLSpanElement>(null)
  const gearAnchorRef = useRef<HTMLSpanElement>(null)
  const netAnchorRef = useRef<HTMLSpanElement>(null)
  const imgRef = useRef<HTMLInputElement>(null)
  const recogRef = useRef<{ stop: () => void } | null>(null)
  const lastActivityPingRef = useRef(0)

  /** Put a prompt that left the queue back where it was typed. Appended, never
   *  overwritten: the user may well have started composing the next one while
   *  it waited. */
  const takeBack = (text: string, context: PromptContext[]) => {
    setText((t) => (t.trim() ? `${t.replace(/\s+$/, '')}\n\n${text}` : text))
    if (context.length)
      setChips((c) => [...c, ...context.filter((x) => !c.some((y) => y.path === x.path))])
    setTimeout(() => taRef.current?.focus(), 0)
  }

  // Esc upstream emptied the queue — this is where its contents come home.
  useEffect(() => {
    if (!restore) return
    takeBack(restore.text, restore.context)
    // takeBack is stable enough for this: it only ever closes over setState.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restore?.at])

  const cancelPending = (id: string) => {
    window.gurt
      .sessionCancelPending(sessionId, id)
      .then((gone) => gone && takeBack(gone.text, gone.context ?? []))
      .catch(logErr('sessionCancelPending'))
  }

  const pingActivity = () => {
    const now = performance.now()
    if (now - lastActivityPingRef.current < ACTIVITY_PING_INTERVAL_MS) return
    lastActivityPingRef.current = now
    window.gurt.sessionActivity(sessionId).catch(logErr('sessionActivity'))
  }

  const autoGrow = () => {
    const el = taRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, MAX_TA_HEIGHT) + 'px'
  }

  // Re-fit whenever the value changes (send clears it, pickCommand extends it).
  useEffect(autoGrow, [text])

  // Mirror the draft into the module-level cache on every change, so it
  // survives this component's remount on session switch. An empty draft is
  // removed rather than stored, so a sent (or never-started) message doesn't
  // leave a dangling entry behind.
  useEffect(() => {
    if (!text && chips.length === 0 && images.length === 0) composerDrafts.delete(sessionId)
    else composerDrafts.set(sessionId, { text, chips, images })
  }, [sessionId, text, chips, images])

  // Close the open popup on any click outside it (mousedown on the trigger
  // button lands inside the anchor, so it falls through to the button's own
  // toggle instead of double-closing) and on Esc. The textarea/slash input
  // also handle their own Esc; this document listener covers the rest (e.g.
  // focus left on the button that opened the menu).
  useEffect(() => {
    if (!slashOpen && !addOpen && !gearOpen && !netOpen) return
    const anchorRef = slashOpen
      ? slashAnchorRef
      : addOpen
        ? addAnchorRef
        : gearOpen
          ? gearAnchorRef
          : netAnchorRef
    const onDown = (e: MouseEvent) => {
      const anchor = anchorRef.current
      if (anchor && !anchor.contains(e.target as Node)) closeMenus()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeMenus()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [slashOpen, addOpen, gearOpen, netOpen])

  // Stop any live dictation when the composer unmounts (session switch).
  useEffect(() => () => recogRef.current?.stop(), [])

  // Name matches outrank description matches (and prefix outranks substring),
  // so "clea" surfaces /clean before commands that only mention it in their
  // description. Ties keep the agent's original order — sort() is stable.
  const filteredCmds = (() => {
    const q = cmdQuery.trim().toLowerCase().replace(/^\//, '')
    if (!q) return commands
    const rank = (c: CommandInfo): number => {
      const name = c.name.toLowerCase()
      if (name.startsWith(q)) return 0
      if (name.includes(q)) return 1
      if ((c.description ?? '').toLowerCase().includes(q)) return 2
      return 3
    }
    return commands
      .map((c) => ({ c, r: rank(c) }))
      .filter(({ r }) => r < 3)
      .sort((a, b) => a.r - b.r)
      .map(({ c }) => c)
  })()
  const showSlash = slashOpen && commands.length > 0

  // Keep the highlighted command in range as the filtered list shrinks.
  useEffect(() => {
    if (cmdIdx >= filteredCmds.length) setCmdIdx(0)
  }, [filteredCmds.length, cmdIdx])

  // Arrow keys can walk past the visible slice of the scrolling list — follow
  // the highlight so it is always the row the user can see.
  useEffect(() => {
    cmdActiveRef.current?.scrollIntoView({ block: 'nearest' })
  }, [cmdIdx, showSlash])

  const closeMenus = () => {
    setSlashOpen(false)
    setAddOpen(false)
    setGearOpen(false)
    setNetOpen(false)
    setAddKind(null)
    setAddPath('')
  }

  const openSlash = (open: boolean) => {
    setAddOpen(false)
    setGearOpen(false)
    setNetOpen(false)
    setSlashOpen(open)
    setCmdQuery('')
    setCmdIdx(0)
    if (open) setTimeout(() => cmdRef.current?.focus(), 0)
  }

  const openAdd = (open: boolean) => {
    setSlashOpen(false)
    setGearOpen(false)
    setNetOpen(false)
    setAddKind(null)
    setAddBack(null)
    setAddPath('')
    setAddOpen(open)
  }

  const send = () => {
    const t = text.trim()
    if (!t && images.length === 0) return
    const context = chips.length ? chips : undefined
    const imgs = images.length ? images : undefined
    setText('')
    setChips([])
    setImages([])
    closeMenus()
    window.gurt.sessionPrompt(sessionId, t, context, imgs).catch(logErr('sessionPrompt'))
  }

  /** Unknown capabilities (draft, stopped agent) count as yes: only an agent that
   *  said it takes no images turns the affordance off. */
  const imageOk = !promptCaps || promptCaps.image !== false

  /** Read image files into attachment chips (shared by the picker and paste). */
  const addImageFiles = async (files: File[]) => {
    const added = await readImages(files)
    if (added.length) setImages((imgs) => [...imgs, ...added])
  }

  const pickImages = async (files: FileList | null) => {
    openAdd(false)
    if (files?.length) await addImageFiles(Array.from(files))
    setTimeout(() => taRef.current?.focus(), 0)
  }

  /** Paste an image straight into the composer (gated on the agent accepting images). */
  const onPaste = (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    if (!imageOk) return
    const files = pastedImages(e)
    if (files.length) {
      e.preventDefault()
      void addImageFiles(files)
    }
  }

  const removeImage = (i: number) => setImages((imgs) => imgs.filter((_, j) => j !== i))

  const pickCommand = (name: string) => {
    setText(`/${name} `)
    closeMenus()
    setTimeout(() => taRef.current?.focus(), 0)
  }

  const addChip = (ctx: PromptContext) => {
    setChips((c) => [...c, ctx])
    openAdd(false)
    setTimeout(() => taRef.current?.focus(), 0)
  }

  const commitAddPath = () => {
    const raw = addPath.trim()
    if (!raw) return
    const path = addKind === 'folder' && !raw.endsWith('/') ? `${raw}/` : raw
    addChip({ name: basename(path), path })
  }

  const removeChip = (i: number) => setChips((c) => c.filter((_, j) => j !== i))

  const onCmdKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setCmdIdx((i) => Math.min(i + 1, filteredCmds.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setCmdIdx((i) => Math.max(i - 1, 0))
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      // Tab completes like Enter: both drop the highlighted command into the
      // composer (with a trailing space for arguments) and return focus there.
      e.preventDefault()
      const c = filteredCmds[cmdIdx]
      if (c) pickCommand(c.name)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      setSlashOpen(false)
      taRef.current?.focus()
    }
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      send()
      return
    }
    if (e.key === 'Escape') closeMenus()
  }

  const toggleMic = () => {
    const SR =
      (window as unknown as { SpeechRecognition?: new () => SpeechRecognitionLike }).SpeechRecognition ??
      (window as unknown as { webkitSpeechRecognition?: new () => SpeechRecognitionLike })
        .webkitSpeechRecognition
    if (!SR) {
      setMicError('dictation is not available in this build')
      return
    }
    if (recogRef.current) {
      recogRef.current.stop()
      return
    }
    setMicError(null)
    const r = new SR()
    r.interimResults = false
    r.continuous = true
    r.onresult = (e: SpeechResultEvent) => {
      let add = ''
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i]
        if (res?.isFinal) add += res[0]?.transcript ?? ''
      }
      add = add.trim()
      if (add) setText((t) => (t && !t.endsWith(' ') ? `${t} ${add}` : `${t}${add}`))
    }
    r.onend = () => {
      recogRef.current = null
      setMicOn(false)
    }
    r.onerror = (e: SpeechErrorEvent) => {
      recogRef.current = null
      setMicOn(false)
      setMicError(speechErrorMessage(e?.error))
    }
    try {
      r.start()
      recogRef.current = r
      setMicOn(true)
    } catch (e) {
      recogRef.current = null
      setMicOn(false)
      setMicError(e instanceof Error ? e.message : 'could not start dictation')
    }
  }

  const canSend = text.trim().length > 0 || images.length > 0
  /** The send would join the queue rather than start a turn — a turn is running,
   *  something is already waiting, or the session's clone is elsewhere. */
  const queueing = busy || pending.length > 0 || !!pendingBlocked
  const hasGearContent = (!!modes && modes.availableModes.length > 0) || configOptions.length > 0

  return (
    <div className={`composer-wrap ${flush ? 'flush' : ''}`}>
      {/* What has been sent and is waiting. Visible and cancellable on purpose:
          a message that disappeared into an invisible queue is worse than a
          send button that refuses — which is what this replaces. */}
      {pending.length > 0 && (
        <div className={`pending-queue ${busy ? '' : 'waiting'}`}>
          {pending.map((p) => (
            <div className="pending-row" key={p.id}>
              {/* Blue only when this really is a queue: the session's own turn
                  is over and the prompt sits waiting for something else (the
                  clone's holder) to let go — the same grammar as a queued
                  session's dot. Piled onto a turn that is still running, it is
                  just the next thing to say, so it stays faint. */}
              {busy ? <Icon name="history" size={12} className="faint" /> : <Dot tone="accent" size={7} />}
              <span className="pending-text">{p.text}</span>
              {p.auto && (
                <span className="dim" title="Sent by gurt once the plan limit resets — cancel it to resume by hand">
                  auto
                </span>
              )}
              {p.images ? (
                <span className="dim" title="Images ride with it and are lost if you take it back">
                  {p.images} img
                </span>
              ) : null}
              <button
                className="icon-sq att"
                title={p.auto ? 'Do not continue automatically' : 'Take it back out of the queue (returns to the composer)'}
                onClick={() => cancelPending(p.id)}
              >
                <Icon name="x" size={12} />
              </button>
            </div>
          ))}
          <div className="pending-note">
            {pendingBlocked ?? 'sends when the current turn ends'}
          </div>
        </div>
      )}
      {(note === undefined ? [] : 'text' in note ? [note] : note).map((n, i) => (
        // By place, not text: a row's text ticks (a countdown), and a remount
        // would take focus off its button.
        <div className="composer-note" key={i}>
          <InfoDot text={n.hint} />
          <span className="composer-note-text" title={n.title ?? n.text}>
            {n.text}
          </span>
          {n.actions?.map((a) => (
            <button key={a.label} className="btn btn-sm" title={a.title} disabled={a.disabled} onClick={a.onClick}>
              {a.label}
            </button>
          ))}
        </div>
      ))}
      <div className={`composer ${focused ? 'focused' : ''}`}>
        <input
          ref={imgRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            void pickImages(e.target.files)
            e.target.value = ''
          }}
        />

        <ImageThumbs images={images} onRemove={removeImage} />

        <div className="composer-top">
          <textarea
            aria-label="Message to agent"
            ref={taRef}
            rows={1}
            className="composer-input"
            placeholder={
              busy
                ? 'agent is working — what you send now goes in the queue'
                : pendingBlocked
                  ? 'waiting — what you send now goes in the queue'
                  : 'Ask gurt to change your code…'
            }
            value={text}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onChange={(e) => {
              const v = e.target.value
              setText(v)
              if (v.trim() === '/' && !slashOpen) openSlash(true)
              else if (!v.startsWith('/')) setSlashOpen(false)
              pingActivity()
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />
          <button
            className={`mic-btn ${micOn ? 'on' : ''}`}
            title={micOn ? 'Stop dictation' : 'Dictate'}
            onClick={toggleMic}
          >
            <Icon name="mic" size={14} />
          </button>
        </div>

        <div className="composer-bar">
          <span className="pop-anchor" ref={addAnchorRef}>
            <button
              ref={addBtnRef}
              className={`icon-sq ${addOpen ? 'active' : ''}`}
              title="Add context"
              aria-haspopup="menu"
              aria-expanded={addOpen}
              onClick={() => openAdd(!addOpen)}
            >
              <Icon name="plus" size={14} />
            </button>
            {addOpen && addKind === null && (
              <MenuPopup
                className="cmp-menu add-menu"
                labelledBy={addHeadId}
                onClose={() => openAdd(false)}
                returnTo={() => addBtnRef.current}
              >
                <div className="cmp-menu-head seclabel" id={addHeadId}>
                  ADD CONTEXT
                </div>
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="menu-item"
                  onMouseDown={keepFocus}
                  autoFocus={addBack === 'file'}
                  onClick={() => setAddKind('file')}
                >
                  <Icon name="file" size={14} className="code" />
                  <span>File…</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="menu-item"
                  onMouseDown={keepFocus}
                  autoFocus={addBack === 'folder'}
                  onClick={() => setAddKind('folder')}
                >
                  <Icon name="folder" size={14} className="code" />
                  <span>Folder…</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="menu-item"
                  onMouseDown={keepFocus}
                  onClick={() => addChip({ name: 'git diff', path: 'git:diff' })}
                >
                  <Icon name="branch" size={14} className="code" />
                  <span>Git diff</span>
                </button>
                {imageOk && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className="menu-item"
                    onMouseDown={keepFocus}
                    onClick={() => imgRef.current?.click()}
                  >
                    <Icon name="image" size={14} className="code" />
                    <span>Image…</span>
                  </button>
                )}
              </MenuPopup>
            )}
            {addOpen && addKind !== null && (
              <div className="cmp-menu add-menu">
                <div className="cmp-menu-head seclabel" id={addPathLabelId}>
                  {addKind === 'file' ? 'ADD FILE' : 'ADD FOLDER'}
                </div>
                <input
                  aria-labelledby={addPathLabelId}
                  autoFocus
                  className="cmp-input add-path-input"
                  placeholder="path relative to repo root…"
                  value={addPath}
                  onChange={(e) => setAddPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      commitAddPath()
                    } else if (e.key === 'Escape') {
                      // Back to the list, not closed: the composer's document
                      // Escape listener must not see this one.
                      e.preventDefault()
                      e.stopPropagation()
                      setAddBack(addKind)
                      setAddKind(null)
                      setAddPath('')
                    } else if (e.key === 'Tab') {
                      // As from a menu item (useMenuKeys): the popup closes and
                      // Tab moves on from +, not from a field that is gone.
                      addBtnRef.current?.focus()
                      openAdd(false)
                    }
                  }}
                />
                <div className="add-path-hint">Enter to add · Esc to cancel</div>
              </div>
            )}
          </span>
          <span className="pop-anchor" ref={slashAnchorRef}>
            <button
              className={`icon-sq ${showSlash ? 'active' : ''}`}
              title="Commands"
              disabled={commands.length === 0}
              onClick={() => openSlash(!slashOpen)}
            >
              <Icon name="slash" size={14} />
            </button>
            {showSlash && (
              <div className="cmp-menu slash-menu">
                <div className="slash-filter-row">
                  <Icon name="search" size={13} className="faint" />
                  <input
                    aria-label="Filter commands"
                    ref={cmdRef}
                    className="cmp-input"
                    placeholder="Filter commands…"
                    value={cmdQuery}
                    onChange={(e) => {
                      setCmdQuery(e.target.value)
                      setCmdIdx(0)
                    }}
                    onKeyDown={onCmdKey}
                  />
                </div>
                <div className="slash-list">
                  {filteredCmds.length === 0 ? (
                    <div className="cmp-menu-empty">No matching commands</div>
                  ) : (
                    filteredCmds.map((c, i) => (
                      <div
                        key={c.name}
                        // Hover deliberately does not move the keyboard cursor:
                        // the pointer drifting over the list must not change
                        // which command Tab/Enter completes.
                        ref={i === cmdIdx ? cmdActiveRef : undefined}
                        className={`menu-item ${i === cmdIdx ? 'active' : ''}`}
                        onMouseDown={(e) => {
                          e.preventDefault()
                          pickCommand(c.name)
                        }}
                      >
                        <span className="cmd-name mono">/{c.name}</span>
                        {c.description && <span className="cmd-desc">{c.description}</span>}
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </span>
          {chips.map((c, i) => (
            <button
              key={`${c.path}-${i}`}
              className="icon-sq att"
              title={`${c.name} — click to remove`}
              onClick={() => removeChip(i)}
            >
              <Icon name={chipIcon(c.path)} size={13} />
            </button>
          ))}
          <span className="spacer" />
          {/* Always here: a missing switch cannot say *why* nothing is masked.
              With no tokens to show it is a dimmed button that explains. */}
          <button
            className={`icon-sq ${pii.open ? '' : 'active'}`}
            disabled={!pii.hasTokens && !!piiNote}
            title={
              !pii.hasTokens && piiNote
                ? piiNote
                : pii.open
                  ? 'Showing real values — click to show what the agent sees ([type:N] tokens)'
                  : 'Showing what the agent sees ([type:N] tokens) — click to show real values'
            }
            aria-pressed={!pii.open}
            onClick={() => pii.setOpen(!pii.open)}
          >
            <Icon name={pii.open ? 'eye' : 'eye-lock'} size={14} />
          </button>
          {/* What the session can reach, on the bar rather than above it: the
              icon is the mode, the click is the whole traffic ledger (§8). */}
          <span className="pop-anchor" ref={netAnchorRef}>
            <NetButton
              sessionId={sessionId}
              network={network}
              open={netOpen}
              onToggle={() => {
                setSlashOpen(false)
                setAddOpen(false)
                setGearOpen(false)
                setNetOpen((o) => !o)
              }}
            />
          </span>
          {hasGearContent && (
            <span className="pop-anchor" ref={gearAnchorRef}>
              <button
                className={`icon-sq ${gearOpen ? 'active' : ''}`}
                title="Session settings"
                onClick={() => {
                  setSlashOpen(false)
                  setAddOpen(false)
                  setNetOpen(false)
                  setGearOpen((o) => !o)
                }}
              >
                <Icon name="gear" size={14} />
              </button>
              {gearOpen && (
                <GearPopup
                  sessionId={sessionId}
                  agentKind={agentKind}
                  modes={modes}
                  modeless={modeless}
                  configOptions={configOptions}
                  configValues={configValues}
                />
              )}
            </span>
          )}
          {/* Never disabled by the session's state, only by an empty message:
              a blocked button over an input that accepts text is a dead end.
              What changes is what it promises — send now, or take a place in
              the queue. */}
          <button
            className={`send-btn ${queueing ? 'queued' : ''}`}
            disabled={!canSend}
            onClick={send}
            title={
              queueing
                ? (pendingBlocked ?? 'The agent is working — this goes to the queue and sends when it is free')
                : 'Send'
            }
          >
            <Icon name={queueing ? 'history' : 'send'} size={12} />
            {queueing ? 'queue' : 'send'}
          </button>
        </div>
      </div>
      {micError && (
        <div className="composer-mic-error">
          <div role="alert">{micError}</div>
          <button type="button" className="chip-x" aria-label="Dismiss" onClick={() => setMicError(null)}>
            ×
          </button>
        </div>
      )}
    </div>
  )
}

/** ⚙ popup (#1b): model / effort / mode chip groups. Commands live in the
 *  slash menu alone — this popup is for session settings. */
function GearPopup({
  sessionId,
  agentKind,
  modes,
  modeless,
  configOptions,
  configValues
}: {
  sessionId: string
  /** The session agent's kind — passed to the kind-scoped model resolver. */
  agentKind?: string | undefined
  modes?: SessionModes | undefined
  modeless?: boolean | undefined
  configOptions: SessionConfigOption[]
  configValues?: Record<string, string | boolean> | undefined
}) {
  const setMode = (id: string) =>
    window.gurt.sessionSetMode(sessionId, id).catch((e: unknown) => alertDialog(errorText(e)))
  const setConfig = (opt: SessionConfigOption, value: string | boolean) =>
    window.gurt.sessionSetConfigOption(sessionId, opt.id, value).catch((e: unknown) => alertDialog(errorText(e)))

  // Kind-specific presentation quirks (which chips, what's active) live behind
  // the view — this component renders whatever it hands back.
  const view = agentOptionView(agentKind)
  // The agent may surface Mode as a config option too; the dedicated mode group
  // already renders it, so drop the duplicate control — unless the session has
  // no modes (ACP v2), where that option is its mode (`shownConfigOptions`).
  // What the session itself picked is layered back on for the agents that
  // never echo a choice — see `withPickedValues`.
  const cfg = withPickedValues(shownConfigOptions(configOptions, modeless, agentKind), configValues, agentKind)
  const sectionTitle = (o: SessionConfigOption) =>
    o.category === 'model' ? 'MODEL' : o.category === 'thought_level' ? 'EFFORT' : o.name.toUpperCase()

  return (
    <div className="cmp-menu gear-pop">
      <div className="gear-groups">
        {cfg.map((opt) =>
          opt.type === 'select' ? (
            <div key={opt.id} className="gear-group">
              <div className="seclabel">{sectionTitle(opt)}</div>
              <div className="chip-row">
                {view.selectOptions(opt).map((o) => (
                  <button
                    key={o.value}
                    className={`chip-btn ${o.value === view.activeValue(opt) ? 'on' : ''}`}
                    title={o.description ?? undefined}
                    onClick={run(() => setConfig(opt, o.value))}
                  >
                    {o.name}
                  </button>
                ))}
              </div>
              {/* No chip claims the live value (a hidden "default" the view could
                  not resolve to a concrete entry) — state the truth in text
                  rather than showing nothing selected. */}
              {!view.selectOptions(opt).some((o) => o.value === view.activeValue(opt)) && (
                <div className="hc-note">
                  {(opt.options ?? []).find((o) => o.value === opt.currentValue)?.description ??
                    `current: ${String(opt.currentValue)}`}
                </div>
              )}
            </div>
          ) : (
            <div key={opt.id} className="gear-group">
              <div className="seclabel">{sectionTitle(opt)}</div>
              <div className="chip-row">
                <button
                  className={`chip-btn ${opt.currentValue === true ? 'on' : ''}`}
                  onClick={run(() => setConfig(opt, true))}
                >
                  on
                </button>
                <button
                  className={`chip-btn ${opt.currentValue === false ? 'on' : ''}`}
                  onClick={run(() => setConfig(opt, false))}
                >
                  off
                </button>
              </div>
            </div>
          )
        )}
        {modes && modes.availableModes.length > 0 && (
          <div className="gear-group">
            <div className="seclabel">MODE</div>
            <div className="chip-row">
              {modes.availableModes
                .filter((m) => !isBlanketMode(m, agentVocabulary(agentKind).modes))
                .map((m) => (
                  <button
                    key={m.id}
                    className={`chip-btn ${m.id === modes.currentModeId ? 'on' : ''}`}
                    onClick={run(() => setMode(m.id))}
                  >
                    {m.name}
                  </button>
                ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// Minimal typings for the Web Speech API (not in the DOM lib we target).
interface SpeechResultEvent {
  resultIndex: number
  results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>
}
interface SpeechErrorEvent {
  error?: string
}
interface SpeechRecognitionLike {
  interimResults: boolean
  continuous: boolean
  onresult: (e: SpeechResultEvent) => void
  onend: () => void
  onerror: (e: SpeechErrorEvent) => void
  start: () => void
  stop: () => void
}

/** Turn a Web Speech API error code into a legible, actionable message. */
function speechErrorMessage(code?: string): string {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'microphone blocked — allow mic access for gurt in your system settings'
    case 'no-speech':
      return 'no speech detected — try again'
    case 'audio-capture':
      return 'no microphone found'
    case 'network':
      // In Electron this usually means the build ships no speech backend
      // (missing service API key), not that the machine is offline.
      return 'could not reach the speech service — dictation may not be supported in this build'
    default:
      return `dictation error: ${code ?? 'unknown'}`
  }
}
