// A DPM line in a session's chat (docs/requirements-delivery.md §12 UI, the
// pattern of rpm/ui's ChatLine): «delivery · app · committed 2 changes · PR #12»,
// «CI red → fix sent» with ▾ opening the message the agent received. The PR
// number opens the PR on the forge where the app gives a host.
import { useState } from 'react'
import { dpmChatLineSummary, type DpmChatLine as Line } from '../core'
import { useDpmHostOptional } from './host'

/** The full text behind ▾: the line's own (a call's reason), else the chat entry's when it is more than the
 *  summary — a fix message's entry carries the message as the agent got it, and its line drops `text` (T7). */
export function fullText(line: Line, entryText: string | undefined): string | undefined {
  const own = line.text?.trim() ? line.text : undefined
  if (own) return own
  return entryText?.trim() && entryText !== dpmChatLineSummary(line) ? entryText : undefined
}

/** The PR number in a label («· PR #12», «merged #12», «PR #12 closed»), if any. */
export function prOf(label: string): number | undefined {
  const m = /#(\d+)/.exec(label)
  return m ? Number(m[1]) : undefined
}

export function DpmChatLine({ line, entryText }: { line: Line; entryText?: string | undefined }) {
  const host = useDpmHostOptional()
  const [open, setOpen] = useState(false)
  const full = fullText(line, entryText)
  const pr = prOf(line.label)
  const openPr = (): void => {
    if (!host) return
    void host.api.dpmState(line.ws, line.task, line.repo, line.n).then((v) => {
      if (v?.pr) host.openUrl(v.pr.url)
    })
  }
  const label =
    pr !== undefined && host ? (
      <button type="button" className="btn-link rpm-link" title="open the pull request" onClick={openPr}>
        {line.label}
      </button>
    ) : (
      <span>{line.label}</span>
    )
  return (
    <div className={`rpm-line dpm-line dpm-line-${line.kind}`}>
      <div className="rpm-line-head">
        <span className="rpm-line-who">delivery</span>
        <span className="dim">{line.repo}</span>
        <span className="dpm-line-label">{label}</span>
        {full && (
          <button type="button" className="btn-link rpm-line-more" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? '▴' : '▾'}
          </button>
        )}
      </div>
      {open && full && <pre className="rpm-line-text">{full}</pre>}
    </div>
  )
}
