import { useRef, useState } from 'react'
import type { CredentialEntry } from '../../../../shared/credentials'
import { useOutsideClose } from '../../hooks'
import { Icon } from '../icons'
import { NewCredentialForm, type NewCredentialSpec } from './NewCredentialForm'

/** `https://github.com/acme/x.git` → `github.com/acme/x`. */
export function stripProtocol(url: string): string {
  return url.replace(/^[a-z+]+:\/\//, '').replace(/^git@/, '').replace(/\.git$/, '')
}

/** Credential picker for a CREDENTIAL field (an agent's, Masking's). With
 *  `create`, the menu also offers a new credential, made right here and
 *  picked as soon as it is stored. */
export function CredentialPick({
  tokens,
  value,
  onPick,
  noneLabel = 'none — adapter reports its own auth error',
  create,
  onCreated
}: {
  tokens: CredentialEntry[]
  value: string | undefined
  onPick: (id: string | undefined) => void
  noneLabel?: string
  create?: NewCredentialSpec | undefined
  /** The stored, masked entry — for the caller's own copy of the list. */
  onCreated?: (entry: CredentialEntry) => void
}) {
  const [open, setOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useOutsideClose(open, ref, () => setOpen(false))
  const cur = tokens.find((t) => t.id === value)
  return (
    <>
      <div className="pick-wrap" ref={ref}>
        <button type="button" className="pick-row" onClick={() => setOpen((o) => !o)}>
          <span className={`pick-value mono ${cur ? '' : 'faint'}`}>{cur ? cur.label : noneLabel}</span>
          {cur?.kind === 'oauth' && <span className="tag">oauth</span>}
          <span className="spacer" />
          <Icon name="chevron" size={12} className="faint icon-fixed" />
        </button>
        {open && (
          <div className="menu pick-menu">
            <div
              className="menu-item"
              onMouseDown={(e) => {
                e.preventDefault()
                onPick(undefined)
                setOpen(false)
              }}
            >
              {noneLabel}
            </div>
            {tokens.map((t) => (
              <div
                key={t.id}
                className={`menu-item ${t.id === value ? 'active' : ''}`}
                onMouseDown={(e) => {
                  e.preventDefault()
                  onPick(t.id)
                  setOpen(false)
                }}
              >
                <Icon name="key" size={11} className="faint" />
                {t.label}
              </div>
            ))}
            {create && (
              <>
                <div className="menu-sep" />
                <div
                  className="menu-item"
                  onMouseDown={(e) => {
                    e.preventDefault()
                    setCreating(true)
                    setOpen(false)
                  }}
                >
                  + New credential…
                </div>
              </>
            )}
          </div>
        )}
      </div>
      {create && !creating && tokens.length === 0 && (
        <button type="button" className="btn btn-sm new-cred-open" onClick={() => setCreating(true)}>
          + New credential
        </button>
      )}
      {create && creating && (
        <NewCredentialForm
          // A different spec is a different form: the agent's provider changed
          // under it, say, and a sign-in for the old one must not carry on.
          // The suggested name is left out — it follows the client's label as
          // it is typed, and must not wipe what the user entered.
          key={JSON.stringify([create.kinds, create.data ?? {}, create.hosts ?? [], create.locked ?? {}])}
          spec={create}
          onCancel={() => setCreating(false)}
          onCreated={(entry) => {
            setCreating(false)
            onCreated?.(entry)
            onPick(entry.id)
          }}
        />
      )}
    </>
  )
}
