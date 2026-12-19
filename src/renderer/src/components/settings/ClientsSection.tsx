import {
  clientConfigPath,
  parseClientConfig,
  clientConfigExample
} from '../../../../shared/clientConfig'
import { useEffect, useId, useRef, useState } from 'react'
import type { AgentInstance, AgentsFile } from '../../../../shared/types'
import { agentCredentials, type CredentialEntry } from '../../../../shared/credentials'
import { AGENT_MANIFESTS, DEFAULT_AGENT_KIND, agentDef, agentPlugin } from '../../../../shared/agents'
import {
  LIMIT_DEFAULT_PERCENT,
  LIMIT_THRESHOLD_MAX,
  LIMIT_THRESHOLD_MIN,
  cleanHoldPercent,
  cleanSessionCap
} from '../../../../shared/planUsage'
import { refreshAgents } from '../../useAgents'
import { focusMenuItem, keepFocus, useBusy, useCarriedFocus, useOutsideClose } from '../../hooks'
import { confirmDialog } from '../../dialog'
import { AgentIcon, Icon } from '../icons'
import { MenuPopup } from '../RowContextMenu'
import { AgentTag } from '../tags'
import { run } from '../../async'
import { CredentialPick, FieldProblem, problemAria, useSaveCheck } from './shared'
import type { NewCredentialSpec } from './NewCredentialForm'
import { errorText } from '../../errorText'

// ---- Clients (#4c) — agent instances ----

/** Temp-keyed rows are new instances whose id is minted from the label on save. */
const isTemp = (id: string) => id.startsWith('__new__:')
/** The carried-focus key of "+ New client" — no client id looks like it. */
const ADD_FOCUS = '+add'

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')

function uniqueId(label: string, kind: string, taken: Set<string>): string {
  const base = slug(label) || kind
  let id = base
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`
  return id
}

/** Serialize/parse the extra-env map as `KEY=VALUE` lines for the textarea. */
const envToText = (env?: Record<string, string>) =>
  Object.entries(env ?? {}).map(([k, v]) => `${k}=${v}`).join('\n')

function textToEnv(text: string): Record<string, string> | undefined {
  const env: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    const eq = t.indexOf('=')
    if (eq <= 0) continue
    env[t.slice(0, eq).trim()] = t.slice(eq + 1).trim()
  }
  return Object.keys(env).length ? env : undefined
}

export function ClientsSection() {
  const [agents, setAgents] = useState<AgentsFile | null>(null)
  const [credentials, setCredentials] = useState<CredentialEntry[]>([])
  const [open, setOpen] = useState<string | null>(null)
  /** Draft of the expanded card, editable without touching the saved file. */
  const [draft, setDraft] = useState<AgentInstance | null>(null)
  const [draftEnv, setDraftEnv] = useState('')
  const [draftConfig, setDraftConfig] = useState('')
  /** The two limits as typed — empty = the default (unlimited / 90%). */
  const [draftCap, setDraftCap] = useState('')
  const holdAtLabelId = useId()
  const [draftHoldAt, setDraftHoldAt] = useState('')
  const [error, setError] = useState('')
  // A save or delete of the open card is in flight. The card stays as it is
  // until it settles: Save, Delete and Cancel are disabled, and nothing else
  // opens or closes it.
  const [busy, during] = useBusy<'save' | 'delete'>()
  // docs/design-forms.md: Save stays enabled and checks the open card; the
  // messages show under their fields once it was tried.
  const check = useSaveCheck()
  const problemId = useId()
  // Keyboard focus follows the open card's trigger as rows expand and collapse
  // (the row and the card are different elements), and lands on "+ New
  // client" when the row goes away.
  const focus = useCarriedFocus()
  const cardRef = useRef<HTMLDivElement>(null)

  const load = () => {
    window.gurt.getAgents().then(setAgents).catch((e: unknown) => setError(errorText(e)))
    window.gurt.getCredentials().then((f) => setCredentials(f.credentials)).catch(() => {})
  }
  useEffect(load, [])

  const tokens = agentCredentials(credentials)
  const entries = Object.entries(agents ?? {})

  const expand = (id: string, inst: AgentInstance) => {
    if (busy) return
    setOpen(id)
    setDraft({ ...inst })
    setDraftEnv(envToText(inst.env))
    setDraftConfig(inst.config ? JSON.stringify(inst.config, null, 2) : '')
    setDraftCap(inst.maxConcurrentSessions ? String(inst.maxConcurrentSessions) : '')
    setDraftHoldAt(inst.holdAtPercent !== undefined ? String(inst.holdAtPercent) : '')
    setError('')
    check.reset()
  }

  const collapse = () => {
    if (open) focus.carry(isTemp(open) ? ADD_FOCUS : open, cardRef.current)
    setOpen(null)
    setDraft(null)
    setError('')
    check.reset()
    // Drop an unsaved new row when its card is dismissed.
    setAgents((prev) => {
      if (!prev) return prev
      const next = { ...prev }
      for (const id of Object.keys(next)) if (isTemp(id)) delete next[id]
      return next
    })
  }

  const add = () => {
    if (busy) return
    const key = `__new__:${crypto.randomUUID()}`
    const inst: AgentInstance = { kind: DEFAULT_AGENT_KIND, label: '' }
    setAgents((prev) => ({ ...(prev ?? {}), [key]: inst }))
    expand(key, inst)
  }

  const persist = async (next: AgentsFile) => {
    await window.gurt.setAgents(next)
    refreshAgents()
    setAgents(next)
  }

  // The open card's problems, recomputed as it is typed in.
  const capText = draftCap.trim()
  const cap = capText ? cleanSessionCap(Number(capText)) : undefined
  const holdText = draftHoldAt.trim()
  const holdAt = holdText ? Number(holdText) : undefined
  const usesConfig = !!draft && !!clientConfigPath(draft.kind) && (!!draftConfig.trim() || draft.config !== undefined)
  const problems = {
    label: draft && !draft.label.trim() ? 'Enter a label' : null,
    cap:
      capText && (cap === undefined || String(cap) !== capText)
        ? 'Enter max sessions as a whole number of at least 1, or leave it empty for no limit'
        : null,
    holdAt:
      holdAt !== undefined && cleanHoldPercent(holdAt) !== holdAt
        ? `Enter the hold threshold as a whole number from ${LIMIT_THRESHOLD_MIN} to ${LIMIT_THRESHOLD_MAX}, or leave it empty for ${LIMIT_DEFAULT_PERCENT}%`
        : null,
    config: (() => {
      if (!usesConfig) return null
      try {
        parseClientConfig(draftConfig)
        return null
      } catch (e) {
        return `Invalid config: ${errorText(e)}`
      }
    })()
  }
  const shown = (field: keyof typeof problems) => check.tried && problems[field]
  const pid = (field: keyof typeof problems) => `${problemId}-${field}`

  const saveDraft = async () => {
    if (!agents || !open || !draft) return
    const env = textToEnv(draftEnv)
    const inst: AgentInstance = { ...draft, ...(env ? { env } : {}) }
    if (!env) delete inst.env
    if (cap) inst.maxConcurrentSessions = cap
    else delete inst.maxConcurrentSessions
    if (holdAt !== undefined) inst.holdAtPercent = holdAt
    else delete inst.holdAtPercent
    // Checked before Save got here (problems.config).
    if (usesConfig) inst.config = parseClientConfig(draftConfig)
    else delete inst.config
    const out: AgentsFile = {}
    const taken = new Set(Object.keys(agents).filter((id) => !isTemp(id) && id !== open))
    const finalId = isTemp(open) ? uniqueId(inst.label, inst.kind, taken) : open
    for (const [id, a] of Object.entries(agents)) {
      if (id === open) {
        out[finalId] = inst
      } else if (!isTemp(id)) {
        out[id] = a
      }
    }
    try {
      await persist(out)
      focus.carry(finalId, cardRef.current)
      setOpen(null)
      setDraft(null)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const save = () => check.passes(...Object.values(problems)) && during('save', saveDraft)

  const remove = async (id: string, label: string) => {
    if (busy) return
    if (
      !(await confirmDialog(`Delete client "${label || id}"?`, {
        title: 'Delete client',
        confirmText: 'Delete',
        danger: true
      }))
    )
      return
    if (isTemp(id)) {
      collapse()
      return
    }
    const next = { ...(agents ?? {}) }
    delete next[id]
    await during('delete', async () => {
      try {
        await persist(next)
        if (open === id) {
          collapse()
          focus.carry(ADD_FOCUS, cardRef.current)
        }
      } catch (e) {
        setError(errorText(e))
      }
    })
  }

  const count = entries.filter(([id]) => !isTemp(id)).length

  return (
    <>
      <div className="set-head">
        <div className="set-title-wrap">
          <span className="set-title">Clients</span>
          <span className="set-count mono">{count} configured</span>
        </div>
        <span className="spacer" />
        <button className="btn btn-primary" ref={focus.target(ADD_FOCUS)} onClick={add}>
          + New client
        </button>
      </div>
      <div className="set-list">
        {entries.map(([id, cfg]) => {
          const kindLabel = agentDef(cfg.kind)?.label ?? cfg.kind
          // The draft kind's placeholders, else the default kind's.
          const hints = (draft && agentDef(draft.kind)?.instanceHints) ?? agentDef(DEFAULT_AGENT_KIND)?.instanceHints
          const example = draft && agentDef(draft.kind)?.clientConfig?.example
          if (open !== id)
            return (
              <button
                type="button"
                key={id}
                ref={focus.target(id)}
                className="set-row clickable"
                aria-expanded={false}
                onClick={(e) => {
                  focus.carry(id, e.currentTarget)
                  expand(id, cfg)
                }}
              >
                <span className="set-row-label">{cfg.label || 'unnamed'}</span>
                <AgentTag kind={cfg.kind} name={kindLabel} />
                <span className="spacer" />
                <Icon name="chevron" size={12} className="faint chev-closed" />
              </button>
            )
          return (
            <div key={id} ref={cardRef} className="set-card">
              <div
                className="set-card-head"
                onClick={() => {
                  if (!busy) collapse()
                }}
              >
                {/* The head holds the delete button, so it can't be a button
                    itself; the title part is the keyboard trigger. It has no
                    handler of its own — its click bubbles to the head's. */}
                <button type="button" ref={focus.target(id)} className="set-card-toggle" aria-expanded={true}>
                  <span className="set-row-label">{draft?.label || cfg.label || 'new client'}</span>
                  <AgentTag
                    kind={draft?.kind ?? cfg.kind}
                    name={agentDef(draft?.kind ?? cfg.kind)?.label ?? cfg.kind}
                  />
                  <span className="spacer" />
                </button>
                <button
                  className="btn-danger-text sm"
                  disabled={!!busy}
                  onClick={(e) => {
                    e.stopPropagation()
                    void remove(id, cfg.label)
                  }}
                >
                  {busy === 'delete' ? 'Deleting…' : 'delete'}
                </button>
                <Icon name="chevron" size={12} className="faint" />
              </div>
              {draft && (
                <div className="set-card-body" aria-busy={!!busy} ref={check.ref}>
                  <label className="fld narrow">
                    <span className="fld-head">
                      <span className="seclabel">LABEL</span>
                      <span className="fld-hint">required</span>
                    </span>
                    <input
                      className="input"
                      autoFocus={isTemp(id)}
                      placeholder={hints?.label}
                      aria-required
                      {...problemAria(shown('label'), pid('label'))}
                      value={draft.label}
                      onChange={(e) => setDraft({ ...draft, label: e.target.value })}
                    />
                    <FieldProblem id={pid('label')} problem={shown('label')} />
                  </label>
                  <ProviderCombo
                    value={draft.kind}
                    onPick={(kind) => {
                      if (kind === draft.kind) return
                      const next = { ...draft, kind }
                      delete next.config
                      setDraft(next)
                      setDraftConfig('')
                    }}
                  />
                  <div className="fld narrow">
                    <div className="fld-head">
                      <span className="seclabel">CREDENTIAL</span>
                      <span className="fld-hint">— which secret this client authenticates with</span>
                    </div>
                    <CredentialPick
                      tokens={tokens}
                      value={draft.credentialId}
                      onPick={(credentialId) => setDraft({ ...draft, credentialId })}
                      create={agentCredentialSpec(draft.kind, draft.label)}
                      onCreated={(entry) => setCredentials((prev) => [...prev, entry])}
                    />
                    {(() => {
                      // What this credential cannot do with this kind — e.g.
                      // claude.ai connectors with a setup-token.
                      const linked = tokens.find((t) => t.id === draft.credentialId)
                      const note = linked && agentPlugin(draft.kind)?.credentialNote?.(linked)
                      return note ? <div className="fld-hint">{note}</div> : null
                    })()}
                  </div>
                  <label className="fld narrow">
                    <span className="seclabel">SECRET ENV VAR</span>
                    <input
                      className="input mono"
                      value={draft.secretEnv ?? agentDef(draft.kind)?.secretEnv ?? ''}
                      placeholder={agentDef(draft.kind)?.secretEnv}
                      onChange={(e) => setDraft({ ...draft, secretEnv: e.target.value })}
                    />
                  </label>
                  <label className="fld narrow">
                    <span className="seclabel">EXTRA ENV</span>
                    <textarea
                      className="input mono"
                      rows={2}
                      placeholder={hints?.env}
                      value={draftEnv}
                      onChange={(e) => setDraftEnv(e.target.value)}
                    />
                  </label>
                  <label className="fld narrow">
                    <div className="fld-head">
                      <span className="seclabel">MAX SESSIONS AT ONCE</span>
                      <span className="fld-hint">— across all scopes, on top of each scope&apos;s own limit</span>
                    </div>
                    <input
                      className="input input-num"
                      type="number"
                      min={1}
                      step={1}
                      placeholder="unlimited"
                      {...problemAria(shown('cap'), pid('cap'))}
                      value={draftCap}
                      onChange={(e) => setDraftCap(e.target.value)}
                    />
                    <FieldProblem id={pid('cap')} problem={shown('cap')} />
                  </label>
                  <div className="fld narrow">
                    <div className="fld-head">
                      <span className="seclabel" id={holdAtLabelId}>HOLD NEW WORK AT</span>
                      <span className="fld-hint">— % of the plan used</span>
                    </div>
                    <div className="fld-inline">
                      <input
                        aria-labelledby={holdAtLabelId}
                        className="input input-num"
                        type="number"
                        min={LIMIT_THRESHOLD_MIN}
                        max={LIMIT_THRESHOLD_MAX}
                        step={1}
                        placeholder={String(LIMIT_DEFAULT_PERCENT)}
                        {...problemAria(shown('holdAt'), pid('holdAt'))}
                        value={draftHoldAt}
                        onChange={(e) => setDraftHoldAt(e.target.value)}
                      />
                      <span className="faint">% used</span>
                    </div>
                    <FieldProblem id={pid('holdAt')} problem={shown('holdAt')} />
                    <div className="fld-hint">
                      Once any plan window of this client&apos;s account is this full, nothing new
                      starts on this client — queued sessions and queued messages wait for the
                      reset, and a session the limit cut off sends “continue” on its own
                      afterwards. Extra usage / credits lift the hold. Empty = {LIMIT_DEFAULT_PERCENT}%.
                    </div>
                  </div>
                  {clientConfigPath(draft.kind) && (
                    <div className="fld">
                      <label className="seclabel" htmlFor="client-config-json">CONFIG JSON</label>
                      <textarea
                        id="client-config-json"
                        className="input mono"
                        rows={10}
                        spellCheck={false}
                        placeholder="{}"
                        {...problemAria(shown('config'), pid('config'))}
                        value={draftConfig}
                        onChange={(e) => setDraftConfig(e.target.value)}
                      />
                      <FieldProblem id={pid('config')} problem={shown('config')} />
                      <div className="fld-hint">
                        Native client settings. Applied on the next session start or restart.
                        Clear to reset. Keep API keys in Credentials.
                        {example?.secretEnv && ` For ${example.label}, set Secret env var to ${example.secretEnv}.`}
                      </div>
                      {!draftConfig.trim() && example && (
                        <button className="btn" type="button" onClick={() => {
                          setDraftConfig(JSON.stringify(clientConfigExample(draft.kind), null, 2))
                          if (example.secretEnv) setDraft({ ...draft, secretEnv: example.secretEnv })
                        }}>
                          {`Example: ${example.label}`}
                        </button>
                      )}
                    </div>
                  )}
                  {error && <div className="error" role="alert">{error}</div>}
                  <div className="set-card-foot">
                    <span className="spacer" />
                    <button className="btn" disabled={!!busy} onClick={collapse}>
                      Cancel
                    </button>
                    <button className="btn btn-primary" disabled={!!busy} onClick={run(save)}>
                      {busy === 'save' ? 'Saving…' : 'Save'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )
        })}
        {count === 0 && open === null && (
          <div className="tp-dashed">No clients yet — add one and link its token</div>
        )}
      </div>
    </>
  )
}

/** What "+ New credential" offers for an agent of `kind`: the kind's own
 *  sign-in when its CLI has one, and a pasted key either way. */
function agentCredentialSpec(kind: string, label: string): NewCredentialSpec {
  const def = agentDef(kind)
  const name = label.trim() || def?.label || kind
  return def?.oauthProvider
    ? { kinds: ['oauth', 'agent-token'], label: name, data: { providerId: def.oauthProvider } }
    : { kinds: ['agent-token'], label: `${name} key` }
}

/** Provider combobox with search (#4c): field row → filterable menu of the
 *  registry's agent kinds, each with its vendor. The search box takes focus as
 *  the menu opens; ArrowDown moves on to the items, Enter picks the first, Tab
 *  closes the menu. */
function ProviderCombo({ value, onPick }: { value: string; onPick: (kind: string) => void }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const buttonId = useId()
  useOutsideClose(open, ref, () => setOpen(false))

  const cur = agentDef(value)
  const q = query.trim().toLowerCase()
  const filtered = AGENT_MANIFESTS.filter(
    (d) => !q || d.label.toLowerCase().includes(q) || d.vendor.toLowerCase().includes(q)
  )

  return (
    <div className="fld narrow">
      <span className="seclabel">PROVIDER</span>
      <div className="pick-wrap" ref={ref}>
        <button
          type="button"
          id={buttonId}
          ref={buttonRef}
          className={`pick-row provider-row ${open ? 'focus' : ''}`}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => {
            setOpen((o) => !o)
            setQuery('')
          }}
        >
          <AgentIcon kind={value} size={13} className="faint icon-fixed" />
          <span className="pick-value">{cur?.label ?? value}</span>
          <span className="spacer" />
          <Icon name="chevron" size={12} className="faint icon-fixed" />
        </button>
        {open && (
          <MenuPopup
            menuRef={menuRef}
            className="menu pick-menu combo-menu"
            labelledBy={buttonId}
            onClose={() => setOpen(false)}
          >
            <div className="combo-search">
              <Icon name="search" size={12} className="faint" />
              <input
                aria-label="Search providers"
                autoFocus
                className="cmp-input"
                placeholder="Search providers…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  const first = filtered[0]
                  if (e.key === 'Enter' && first) {
                    onPick(first.id)
                    setOpen(false)
                  } else if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    focusMenuItem(menuRef.current)
                  } else if (e.key === 'Tab') {
                    // As from an item (useMenuKeys): the menu closes and Tab
                    // moves on from the row, not from a field that is gone.
                    buttonRef.current?.focus()
                    setOpen(false)
                  }
                }}
              />
            </div>
            {filtered.map((d) => (
              <button
                type="button"
                role="menuitemradio"
                aria-checked={d.id === value}
                tabIndex={-1}
                key={d.id}
                className={`menu-item ${d.id === value ? 'active' : ''}`}
                onMouseDown={keepFocus}
                onClick={() => {
                  onPick(d.id)
                  setOpen(false)
                }}
              >
                <AgentIcon kind={d.id} size={13} className="faint" />
                <span className={d.id === value ? 'strong' : undefined}>{d.label}</span>
                <span className="menu-meta mono">{d.vendor}</span>
              </button>
            ))}
            {filtered.length === 0 && <div className="menu-empty">No matching providers</div>}
          </MenuPopup>
        )}
      </div>
    </div>
  )
}
