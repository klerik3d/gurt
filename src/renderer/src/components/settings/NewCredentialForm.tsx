import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  CREDENTIAL_KINDS,
  OAUTH_PROVIDER_CHOICES,
  isGitKind,
  type CredentialEntry,
  type CredentialKind
} from '../../../../shared/credentials'

/** What a settings form lets the user create where a credential is linked —
 *  so linking one never means leaving for Credentials first. */
export interface NewCredentialSpec {
  /** Kinds offered, the first preselected. `oauth` is offered as a sign-in. */
  kinds: readonly CredentialKind[]
  /** Suggested name — editable. */
  label?: string
  /** Hosts a git kind matches, prefilled from where the form is used. */
  hosts?: string[]
  /** Prefilled non-secret fields: a detector's url, an oauth `providerId`.
   *  Only the keys the chosen kind declares are kept. */
  data?: Record<string, string>
  /** Keys of `data` the user may not change here, each with the reason shown
   *  under it — a value the linking config already decides (Masking's own
   *  analyzer URL overrides the credential's). */
  locked?: Readonly<Record<string, string>>
}

const kindDef = (kind: CredentialKind) => CREDENTIAL_KINDS.find((k) => k.kind === kind)

/** The fields `kind` stores, prefilled from the spec — nothing another kind
 *  declared survives a switch. */
const initialData = (kind: CredentialKind, data: Record<string, string> = {}): Record<string, string> => {
  const keys = [...(kindDef(kind)?.fields ?? []).map((f) => f.key), ...(kind === 'oauth' ? ['providerId'] : [])]
  return Object.fromEntries(keys.flatMap((k) => (data[k] ? [[k, data[k]]] : [])))
}

/**
 * Create one credential in place. A typed secret is stored by `addCredential`
 * (one entry, verified like any save — a git-token against its forge); an
 * `oauth` entry is stored by its browser sign-in. Either way the caller gets
 * the stored, masked entry back and links it; nothing here touches the config
 * that links it.
 */
export function NewCredentialForm({
  spec,
  onCreated,
  onCancel
}: {
  spec: NewCredentialSpec
  onCreated: (entry: CredentialEntry) => void
  onCancel: () => void
}) {
  const id = useRef(crypto.randomUUID()).current
  const [kind, setKind] = useState<CredentialKind>(spec.kinds[0] ?? 'agent-token')
  const [label, setLabel] = useState(spec.label ?? '')
  const [data, setData] = useState(() => initialData(kind, spec.data))
  const [hostsText, setHostsText] = useState((spec.hosts ?? []).join(', '))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [signingIn, setSigningIn] = useState(false)
  // Stored, but not yet read back: a retry must not add it a second time.
  const added = useRef(false)
  // A sign-in outlives nothing it was started from: closing the form cancels
  // it, and one that lands anyway (the token exchange was already in flight)
  // is taken back — nothing would ever link it.
  const alive = useRef(true)
  const signingRef = useRef(false)
  // Set on every mount, not just initialised: StrictMode mounts, unmounts and
  // mounts again in development, and a form left marked unmounted would drop
  // its own result.
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      if (signingRef.current) void window.gurt.oauthCancel(id)
    }
  }, [id])

  const def = kindDef(kind)
  const providerPreset = !!spec.data?.['providerId']

  const pickKind = (k: CredentialKind) => {
    setKind(k)
    setData(initialData(k, spec.data))
    setError('')
  }

  const stored = async (): Promise<CredentialEntry | undefined> =>
    (await window.gurt.getCredentials()).credentials.find((c) => c.id === id)

  const create = async (e?: FormEvent) => {
    e?.preventDefault()
    if (kind === 'oauth') return signIn()
    if (!label.trim()) return setError('name must not be empty')
    const missing = (def?.fields ?? []).find(
      (f) => f.secret && !f.hidden && !f.optional && !(data[f.key] ?? '').trim()
    )
    if (missing) return setError(`${missing.label} must not be empty`)
    setError('')
    setBusy(true)
    try {
      const hosts = isGitKind(kind) ? hostsText.split(',').map((h) => h.trim()).filter(Boolean) : []
      if (!added.current) {
        await window.gurt.addCredential({ id, label: label.trim(), kind, hosts, data })
        added.current = true
      }
      const entry = await stored()
      if (entry && alive.current) onCreated(entry)
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const signIn = async () => {
    if (!label.trim()) return setError('name must not be empty')
    if (!(data['providerId'] ?? '').trim()) return setError('choose a provider first')
    setError('')
    setSigningIn(true)
    signingRef.current = true
    try {
      await window.gurt.oauthSignIn({ id, label: label.trim(), kind: 'oauth', hosts: [], data })
      signingRef.current = false
      if (!alive.current) {
        // Main reads the store inside its own save chain — never a rewrite
        // from this form's copy, which could drop what was added meanwhile.
        await window.gurt.deleteCredential(id).catch(() => {})
        return
      }
      const entry = await stored()
      if (entry) onCreated(entry)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (alive.current && !/(^|: |Error: )sign-in cancelled$/.test(message)) setError(message)
    } finally {
      signingRef.current = false
      if (alive.current) setSigningIn(false)
    }
  }

  const cancel = () => {
    if (signingIn) void window.gurt.oauthCancel(id)
    onCancel()
  }

  const firstSecret = (def?.fields ?? []).find((f) => !f.hidden && !spec.locked?.[f.key])?.key

  return (
    <form className="set-card new-cred" onSubmit={(e) => void create(e)}>
      <div className="set-card-body">
        <span className="seclabel">NEW CREDENTIAL</span>
        {spec.kinds.length > 1 && (
          <div className="seg" role="group" aria-label="Credential type">
            {spec.kinds.map((k) => (
              <button
                key={k}
                type="button"
                className={`seg-btn ${kind === k ? 'active' : ''}`}
                aria-pressed={kind === k}
                disabled={signingIn}
                onClick={() => pickKind(k)}
              >
                {kindDef(k)?.label ?? k}
              </button>
            ))}
          </div>
        )}
        {def && <div className="fld-hint">{def.hint}</div>}
        <label className="fld">
          <span className="seclabel">NAME</span>
          <input
            className="input mono"
            autoFocus={!label}
            value={label}
            disabled={signingIn}
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        {(def?.fields ?? []).filter((f) => !f.hidden).map((f) => {
          const lockedWhy = spec.locked?.[f.key]
          return (
            <label key={`${kind}:${f.key}`} className="fld">
              <span className="seclabel">{f.label.toUpperCase()}</span>
              <input
                className="input mono"
                type={f.secret ? 'password' : 'text'}
                autoFocus={!!label && f.key === firstSecret}
                placeholder={f.placeholder}
                value={data[f.key] ?? ''}
                readOnly={!!lockedWhy}
                onChange={(e) => {
                  if (!lockedWhy) setData({ ...data, [f.key]: e.target.value })
                }}
              />
              {lockedWhy && <span className="fld-hint">{lockedWhy}</span>}
            </label>
          )
        })}
        {kind === 'oauth' && !providerPreset && (
          <div className="fld">
            <span className="seclabel">PROVIDER</span>
            <div className="seg" role="group" aria-label="Sign-in provider">
              {OAUTH_PROVIDER_CHOICES.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`seg-btn ${data['providerId'] === p.id ? 'active' : ''}`}
                  aria-pressed={data['providerId'] === p.id}
                  disabled={signingIn}
                  onClick={() => setData({ ...data, providerId: p.id })}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
        )}
        {isGitKind(kind) && (
          <label className="fld">
            <span className="seclabel">HOSTS</span>
            <input
              className="input mono"
              placeholder="github.com (comma-separated)"
              value={hostsText}
              onChange={(e) => setHostsText(e.target.value)}
            />
          </label>
        )}
        {error && <div className="error">{error}</div>}
        <div className="set-card-foot">
          {signingIn && <span className="fld-hint">waiting for the browser sign-in…</span>}
          <span className="spacer" />
          <button type="button" className="btn" onClick={cancel}>
            Cancel
          </button>
          {!signingIn && (
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {kind === 'oauth' ? 'Sign in' : busy ? 'Saving…' : 'Create'}
            </button>
          )}
        </div>
      </div>
    </form>
  )
}
