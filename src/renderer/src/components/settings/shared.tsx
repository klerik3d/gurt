import { useId, useRef, useState } from 'react'
import type { CredentialEntry } from '../../../../shared/credentials'
import { keepFocus, useOutsideClose } from '../../hooks'
import { MenuPopup } from '../RowContextMenu'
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
  const buttonId = useId()
  useOutsideClose(open, ref, () => setOpen(false))
  const cur = tokens.find((t) => t.id === value)
  return (
    <>
      <div className="pick-wrap" ref={ref}>
        <button
          type="button"
          id={buttonId}
          className="pick-row"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          <span className={`pick-value mono ${cur ? '' : 'faint'}`}>{cur ? cur.label : noneLabel}</span>
          {cur?.kind === 'oauth' && <span className="tag">oauth</span>}
          <span className="spacer" />
          <Icon name="chevron" size={12} className="faint icon-fixed" />
        </button>
        {open && (
          <MenuPopup className="menu pick-menu" labelledBy={buttonId} onClose={() => setOpen(false)}>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={!cur}
              tabIndex={-1}
              className="menu-item"
              onMouseDown={keepFocus}
              onClick={() => {
                onPick(undefined)
                setOpen(false)
              }}
            >
              {noneLabel}
            </button>
            {tokens.map((t) => (
              <button
                type="button"
                role="menuitemradio"
                aria-checked={t.id === value}
                tabIndex={-1}
                key={t.id}
                className={`menu-item ${t.id === value ? 'active' : ''}`}
                onMouseDown={keepFocus}
                onClick={() => {
                  onPick(t.id)
                  setOpen(false)
                }}
              >
                <Icon name="key" size={11} className="faint" />
                {t.label}
              </button>
            ))}
            {create && (
              <>
                <div className="menu-sep" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="menu-item"
                  onMouseDown={keepFocus}
                  onClick={() => {
                    setCreating(true)
                    setOpen(false)
                  }}
                >
                  + New credential…
                </button>
              </>
            )}
          </MenuPopup>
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
