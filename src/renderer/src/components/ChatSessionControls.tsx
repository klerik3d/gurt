import { useRef, useState, type ReactNode } from 'react'
import { isLocalMcpEntry, LOCAL_MCP_NOTICE, mcpHasModes, resolveMcpSelection } from '../../../shared/mcp'
import type { BackgroundTask, McpSelection, SessionInfo, SessionSnapshot } from '../../../shared/types'
import { useOutsideClose } from '../hooks'
import { useMcpEntries } from '../useMcp'
import { InfoDot } from './icons'
import { errorText } from '../errorText'

function HeaderPanel({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useOutsideClose(open, ref, () => setOpen(false))
  return (
    <div className="session-menu chat-control" ref={ref}>
      <button type="button" className="chip-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
        {label}
      </button>
      {open && <div className="menu session-menu-pop chat-control-panel">{children}</div>}
    </div>
  )
}

export function LiveMcp({ info, live }: { info: SessionInfo; live: NonNullable<SessionSnapshot['liveMcp']> }) {
  const offered = useMcpEntries(info.workspace)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState('')
  const selection = info.mcp ?? []
  const picked = resolveMcpSelection(selection, offered)
  const available = offered.filter(({ id }) => !selection.some((item) => item.id === id))
  const disabled = applying || live.applying || !live.editable
  const apply = async (next: McpSelection[]) => {
    setApplying(true)
    setError('')
    try {
      await window.gurt.sessionSetLiveMcp(info.id, next)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setApplying(false)
    }
  }

  const asleep = live.path === 'asleep'
  const count = asleep ? selection.length : live.connected.filter((id) => id !== 'gurt').length
  return (
    <HeaderPanel label={applying || live.applying ? 'Applying MCP…' : `MCP (${count})`}>
      <div className="seclabel">Session MCP servers</div>
      {(applying || live.applying) && <div className="chat-hint" role="status">Applying changes…</div>}
      {!live.editable && !live.applying && (
        <div className="chat-hint">{live.unavailable ?? 'Changes are available between turns.'}</div>
      )}
      {live.editable && asleep && <div className="chat-hint">Changes apply when the session wakes.</div>}
      {live.editable && live.path === 'reconnect' && (
        <div className="chat-hint">Changes reconnect the agent. The conversation is kept.</div>
      )}
      {error && <div className="chat-control-error" role="alert">{error}</div>}
      {picked.map(({ selection: item, entry }) => {
        const connected = live.connected.includes(item.id)
        return (
          <div className="chat-control-row" key={item.id}>
            <span>{entry?.label ?? item.id} <small>{asleep ? 'On wake' : connected ? 'Connected' : 'Unavailable'}</small></span>
            {entry && mcpHasModes(entry) && (['read-only', 'full'] as const).map((mode) => (
              <button key={mode} className={`chip-btn ${item.mode === mode ? 'on' : ''}`}
                aria-pressed={item.mode === mode} disabled={disabled || item.mode === mode}
                onClick={() => void apply(selection.map((old) => old.id === item.id ? { ...old, mode } : old))}>
                {mode}
              </button>
            ))}
            {!!entry && !connected && !asleep && <button className="chip-btn" disabled={disabled} onClick={() => void apply(selection)}>Retry</button>}
            <button className="chip-btn" disabled={disabled} onClick={() => void apply(selection.filter(({ id }) => id !== item.id))}>
              {connected && !asleep ? 'Disconnect' : 'Remove'}
            </button>
          </div>
        )
      })}
      <div className="seclabel">Available</div>
      {available.map((entry) => (
        <div className="chat-control-row" key={entry.id}>
          <span>{entry.label}</span>
          {entry.source === 'registry' && isLocalMcpEntry(entry.entry) && <InfoDot text={LOCAL_MCP_NOTICE} tone="warn" />}
          <button className="chip-btn" disabled={disabled}
            onClick={() => void apply([...selection, { id: entry.id, mode: entry.source === 'builtin' ? 'read-only' : 'full' }])}>
            Connect
          </button>
        </div>
      ))}
      {!available.length && <div className="chat-hint">No other servers in this workspace</div>}
    </HeaderPanel>
  )
}

export function BackgroundTasks({ sessionId, tasks }: { sessionId: string; tasks: BackgroundTask[] }) {
  const [pending, setPending] = useState<string[]>([])
  const [error, setError] = useState('')
  const stop = async (kind: string, id: string, key: string) => {
    setPending((items) => [...items, key])
    setError('')
    try {
      await window.gurt.sessionStopBackgroundTask(sessionId, kind, id)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setPending((items) => items.filter((item) => item !== key))
    }
  }

  return (
    <HeaderPanel label={`Background (${tasks.length})`}>
      <div className="seclabel">Background tasks</div>
      {error && <div className="chat-control-error" role="alert">{error}</div>}
      {tasks.map(({ kind, id, title, cancellable }, index) => {
        const key = `${kind}:${id ?? index}`
        return (
          <div className="chat-control-row" key={key}>
            <span>{title ?? id ?? 'Unknown task'} <small>{kind.replaceAll('_', ' ')}</small></span>
            {cancellable && id && (
              <button className="chip-btn" aria-label={`Stop ${title ?? id}`} disabled={pending.includes(key)}
                onClick={() => void stop(kind, id, key)}>Stop</button>
            )}
          </div>
        )
      })}
    </HeaderPanel>
  )
}
