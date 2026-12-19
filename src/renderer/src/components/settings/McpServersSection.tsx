import { useCallback, useEffect, useId, useRef, useState, type JSX } from 'react'
import {
  credentialKindLabel,
  mcpCredentials,
  liftLegacyMcpCredential,
  oauthBoundElsewhere,
  oauthSignedOut,
  resolveMcpSecret,
  signedOutError,
  type CredentialEntry
} from '../../../../shared/credentials'
import {
  LOCAL_MCP_NOTICE,
  canonicalMcpUrl,
  isEnvName,
  isHttpMcpEntry,
  isLocalMcpEntry,
  isMcpCredentialRef,
  mcpCredentialIds,
  mcpEntryDetail,
  mcpEntryKind,
  mcpEnvRecord,
  mcpEnvRows,
  mcpLabel,
  normalizeMcpEntry,
  parseMcpSnippet,
  pastedSecret,
  validateMcpEntry,
  type McpDef,
  type McpEntryDraft,
  type McpHttpEntryDraft,
  type McpEntryKind,
  type McpEnvRow,
  type McpProbeResult,
  type McpRegistryEntry,
  type McpSnippetResult,
  type McpValue,
  type McpValueDraft
} from '../../../../shared/mcp'
import { keepFocus, useBusy, useCarriedFocus, useOutsideClose } from '../../hooks'
import { confirmDialog } from '../../dialog'
import { Icon, InfoDot } from '../icons'
import { Modal } from '../Modal'
import { MenuPopup } from '../RowContextMenu'
import { run } from '../../async'
import { errorText } from '../../errorText'
import { FieldProblem, problemAria, useSaveCheck } from './shared'

// ---- MCP servers (docs/requirements-mcp-proxy.md §3, §11 ·
//      docs/requirements-mcp-stdio.md §3, §5, §8.2) ----

/** The three transports, in the order the picker offers them: what the
 *  ecosystem publishes first, the original remote shape second, the escape
 *  hatch last (docs/requirements-mcp-stdio.md §3). */
const MCP_KINDS: { kind: McpEntryKind; label: string; hint: string }[] = [
  { kind: 'npm', label: 'npm package', hint: 'gurt installs it and runs it on this machine' },
  { kind: 'http', label: 'Remote URL', hint: 'An http(s) endpoint the session proxy calls' },
  { kind: 'command', label: 'Command (advanced)', hint: 'uvx, docker, a script — run as written' }
]

/** argv as text: one argument per line, so a value containing a space needs no
 *  quoting rules of gurt's own invention. */
const argsToText = (args?: readonly string[]): string => (args ?? []).join('\n')
const textToArgs = (text: string): string[] =>
  text
    .split('\n')
    .map((a) => a.trim())
    .filter(Boolean)

/** The workspace's MCP registry, plus the built-ins listed read-only so both
 *  sources of the composer's picker are visible in one place (§11). */
export function McpServersSection({ ws }: { ws: string | null }) {
  const [servers, setServers] = useState<McpRegistryEntry[]>([])
  const [builtins, setBuiltins] = useState<McpDef[]>([])
  const [editing, setEditing] = useState<McpRegistryEntry | null>(null)
  /** The kind a `+ Add` pick chose, i.e. "a new entry of this shape". */
  const [adding, setAdding] = useState<McpEntryKind | null>(null)
  const [addMenu, setAddMenu] = useState(false)
  const [error, setError] = useState('')
  const addRef = useRef<HTMLDivElement>(null)
  const addBtnId = useId()
  const hintId = useId()
  useOutsideClose(addMenu, addRef, () => setAddMenu(false))

  const refresh = useCallback(() => {
    if (!ws) {
      setServers([])
      return
    }
    window.gurt
      .getMcpServers(ws)
      .then(setServers)
      .catch((e: unknown) => setError(errorText(e)))
  }, [ws])

  // Mutations elsewhere (another window, a workspace switch) announce over
  // tree.changed, the same signal the repo/env lists ride.
  useEffect(() => {
    refresh()
    return window.gurt.onTreeChanged(refresh)
  }, [refresh])

  useEffect(() => {
    window.gurt.getMcpDefs().then(setBuiltins).catch(() => {})
  }, [])

  return (
    <>
      <div className="set-head">
        <div className="set-title-wrap">
          <span className="set-title">MCP servers</span>
          <span className="set-count mono">
            {servers.length} server{servers.length === 1 ? '' : 's'}
            {ws ? ` · ${ws}` : ''}
          </span>
        </div>
        <span className="spacer" />
        {/* Three transports, so the transport is chosen before the form rather
            than as a field inside one shape's editor. */}
        <div className="pick-wrap" ref={addRef}>
          <button
            id={addBtnId}
            className="btn btn-primary"
            disabled={!ws}
            aria-haspopup="menu"
            aria-expanded={addMenu}
            onClick={() => setAddMenu((o) => !o)}
          >
            + Add
            <Icon name="chevron" size={11} />
          </button>
          {addMenu && (
            <MenuPopup className="menu pick-menu right mcp-add-menu" labelledBy={addBtnId} onClose={() => setAddMenu(false)}>
              {MCP_KINDS.map((k) => (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  key={k.kind}
                  className="menu-item"
                  aria-describedby={`${hintId}-${k.kind}`}
                  onMouseDown={keepFocus}
                  onClick={() => {
                    setAddMenu(false)
                    setAdding(k.kind)
                  }}
                >
                  {k.label}
                  <span className="menu-hint">
                    <InfoDot text={k.hint} popId={`${hintId}-${k.kind}`} />
                  </span>
                </button>
              ))}
            </MenuPopup>
          )}
        </div>
      </div>
      <div className="set-list">
        {servers.map((m) => (
          <div key={m.id} className="set-row">
            <span className="set-row-label">{mcpLabel(m)}</span>
            <span className="set-row-url mono">{mcpEntryDetail(m)}</span>
            {mcpCredentialIds(m).length > 0 && (
              <Icon name="key" size={11} className="icon-warn" />
            )}
            {/* Said here, in the editor and in the composer's picker — every
                surface that offers a local entry carries the same line, as
                visible text (docs/requirements-mcp-stdio.md §2). */}
            {isLocalMcpEntry(m) && <span className="mcp-local-note">{LOCAL_MCP_NOTICE}</span>}
            <button className="btn-link" onClick={() => setEditing(m)}>
              edit
            </button>
          </div>
        ))}
        {servers.length === 0 && (
          <div className="tp-dashed">
            No MCP servers yet — add one to offer it to this workspace&apos;s sessions
          </div>
        )}
        {builtins.length > 0 && (
          <>
            <div className="set-sub">Built-in · provided by gurt, not editable</div>
            {builtins.map((def) => (
              <div key={def.id} className="set-row faint">
                <span className="set-row-label">{def.label}</span>
                <span className="set-row-url" />
                <InfoDot text={def.description} />
              </div>
            ))}
          </>
        )}
        {error && <div className="error" role="alert">{error}</div>}
      </div>
      {(editing || adding) && ws && (
        <McpServerModal
          key={editing?.id ?? `__new:${adding}`}
          ws={ws}
          taken={servers.filter((m) => m.id !== editing?.id).map((m) => m.id)}
          initial={editing ?? undefined}
          initialKind={adding ?? 'npm'}
          onClose={() => {
            setEditing(null)
            setAdding(null)
            refresh()
          }}
        />
      )}
    </>
  )
}

/** A secret lifted out of a pasted value and held here until Save (§5): it goes
 *  into the credential store, never into `workspace.json`. Until then its row
 *  links it under a {@link PENDING_PREFIX} id, so the draft the user sees
 *  validated is the draft that will be written. */
interface PendingSecret {
  /** The header or variable it was found in — the credential's label on Save. */
  name: string
  value: string
}

/** Stands in for a credential Save is going to create. It never leaves this
 *  modal: Save swaps it for the real id, the probe for the value itself. */
const PENDING_PREFIX = '__pending__:'
const isPending = (credentialId: string): boolean => credentialId.startsWith(PENDING_PREFIX)

/** What a newly linked value is prefixed with: `Bearer ` for an
 *  `Authorization` header, which is nearly always what it wants, and nothing
 *  for anything else. Editable on the row either way. */
const defaultPrefix = (kind: 'header' | 'env', name: string): string =>
  kind === 'header' && /^authorization$/i.test(name.trim()) ? 'Bearer ' : ''

/** One header or environment row. Same shape for both — `McpHeader` and
 *  `McpEnvRow` differ only in where the value goes. */
type McpRow = McpEnvRow

/** An input of the MCP editor a validation message can be about. */
export type McpField =
  | 'id'
  | 'url'
  | 'package'
  | 'version'
  | 'command'
  | 'args'
  | `${'header' | 'env'}-${'name' | 'value'}-${number}`

/** Which half of a header or env row the modal's validation message is
 *  about, the message, and its id. */
interface McpRowProblem {
  part: 'name' | 'value'
  id: string
  message: string
}

/**
 * One header or environment variable: a name, and a value that is either typed
 * in — stored in workspace.json, sent verbatim — or linked to a credential,
 * resolved on this machine when it is used and never written to the workspace.
 */
export function McpValueRowEditor({
  kind,
  row,
  problem,
  credentials,
  pending,
  onChange,
  onLift,
  onUnlink,
  onRemove
}: {
  kind: 'header' | 'env'
  row: McpRow
  /** Set when the modal's validation message is about this row. */
  problem?: McpRowProblem | undefined
  credentials: CredentialEntry[]
  pending: Record<string, PendingSecret>
  onChange: (patch: Partial<McpRow>) => void
  onLift: () => void
  onUnlink: () => void
  onRemove: () => void
}): JSX.Element {
  const [menu, setMenu] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuBtnId = useId()
  useOutsideClose(menu, menuRef, () => setMenu(false))
  // Unlinking swaps the reference (and its ×) for the value input; focus on ×
  // moves to that input rather than falling to <body>. Only for a keyboard or
  // assistive-technology click (detail 0): .input:focus is styled, and a mouse
  // unlink should look as it always has.
  const focus = useCarriedFocus()
  const { name, value } = row
  const linked = isMcpCredentialRef(value) ? value : null
  const pend = linked && isPending(linked.credentialId) ? pending[linked.credentialId] : undefined
  const cred = linked ? credentials.find((c) => c.id === linked.credentialId) : undefined
  const lift = typeof value === 'string' ? pastedSecret(kind, name, value) : null
  const badName = kind === 'env' && !!name.trim() && !isEnvName(name.trim())
  const badNameId = useId()
  const options = mcpCredentials(credentials)

  const link = (credentialId: string) => {
    const prefix = linked ? (linked.prefix ?? '') : defaultPrefix(kind, name)
    onChange({ value: { credentialId, ...(prefix ? { prefix } : {}) } })
    setMenu(false)
  }

  return (
    <div>
      <div className="mcp-hdr">
        <input
          aria-label={kind === 'env' ? 'Environment variable name' : 'Header name'}
          aria-invalid={badName || problem?.part === 'name'}
          aria-describedby={
            badName ? badNameId : problem?.part === 'name' ? problem.id : undefined
          }
          data-problem={problem?.part === 'name' ? '' : undefined}
          className="input mono"
          placeholder={kind === 'env' ? 'KUBECONFIG' : 'X-Workspace'}
          value={name}
          onChange={(e) => onChange({ name: e.target.value })}
        />
        {linked ? (
          <div className="mcp-ref">
            <input
              aria-label={kind === 'env' ? 'Environment variable prefix' : 'Header prefix'}
              aria-invalid={problem?.part === 'value'}
              aria-describedby={problem?.part === 'value' ? problem.id : undefined}
              data-problem={problem?.part === 'value' ? '' : undefined}
              className="input mono mcp-prefix"
              placeholder="prefix"
              title="Sent in front of the secret, verbatim — “Bearer ” for most Authorization headers"
              value={linked.prefix ?? ''}
              onChange={(e) =>
                onChange({
                  value: {
                    credentialId: linked.credentialId,
                    ...(e.target.value ? { prefix: e.target.value } : {})
                  }
                })
              }
            />
            <span className="chip-tag mcp-ref-chip">
              <Icon name="key" size={11} className="icon-warn" />
              <span className="menu-item-name">
                {pend ? `new credential · ${pend.name}` : (cred?.label ?? 'missing credential')}
              </span>
              <button
                type="button"
                className="chip-x"
                aria-label={pend ? 'Keep it inline instead' : 'Unlink credential'}
                title={pend ? 'Keep it inline instead' : 'Unlink'}
                onClick={(e) => {
                  if (e.detail === 0) focus.carry('value', e.currentTarget)
                  onUnlink()
                }}
              >
                ×
              </button>
            </span>
          </div>
        ) : (
          <input
            aria-label={kind === 'env' ? 'Environment variable value' : 'Header value'}
            aria-invalid={problem?.part === 'value'}
            aria-describedby={problem?.part === 'value' ? problem.id : undefined}
              data-problem={problem?.part === 'value' ? '' : undefined}
            ref={focus.target('value')}
            className="input mono"
            placeholder="value"
            value={value as string}
            onChange={(e) => onChange({ value: e.target.value })}
          />
        )}
        <div className="pick-wrap" ref={menuRef}>
          <button
            id={menuBtnId}
            className="btn-link"
            title="Take the value from a credential"
            aria-haspopup="menu"
            aria-expanded={menu}
            onClick={() => setMenu((o) => !o)}
          >
            <Icon name="key" size={11} />
          </button>
          {menu && (
            <MenuPopup className="menu pick-menu right" labelledBy={menuBtnId} onClose={() => setMenu(false)}>
              {options.map((c) => (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  key={c.id}
                  className="menu-item"
                  onMouseDown={keepFocus}
                  onClick={() => link(c.id)}
                >
                  <Icon name="key" size={11} className="faint" />
                  {c.label} · {credentialKindLabel(c.kind)}
                </button>
              ))}
              {options.length === 0 && (
                <div className="menu-item faint">no mcp token — add one in Credentials</div>
              )}
            </MenuPopup>
          )}
        </div>
        <button
          className="btn-link"
          title={kind === 'env' ? 'Remove variable' : 'Remove header'}
          onClick={onRemove}
        >
          ×
        </button>
      </div>
      {badName && (
        <span className="error" id={badNameId}>
          {name.trim()} is not an environment variable name
        </span>
      )}
      {/* The row's own name check above already says it. */}
      {!(badName && problem?.part === 'name') && (
        <FieldProblem id={problem?.id ?? ''} problem={problem?.message} />
      )}
      {lift && (
        <span className="mcp-local-note">
          <InfoDot text="that value looks like a secret — workspace.json is a plain file" tone="warn" />{' '}
          <button className="btn-link" onClick={onLift}>
            store it as a credential
          </button>
        </span>
      )}
    </div>
  )
}

/**
 * The single input of the MCP editor an invalid entry's message is about, or
 * null when it is about none (or the entry is valid). The validator reports
 * the first problem in field order, so the entry is rebuilt one field at a
 * time — each step normalized as the real entry is — and the first field whose
 * arrival makes it fail is the one at fault. A header or env row is tried with
 * an empty value first: failing then is its name, failing only with its value
 * (or its link's prefix) is the value.
 */
export function mcpProblemField(
  form: {
    kind: McpEntryKind
    id: string
    url: string
    pkg: string
    version: string
    command: string
    cwd: string
    argsText: string
    /** The header rows as the draft carries them. */
    headers: readonly { name: string; value: McpValueDraft }[]
    envRows: readonly McpRow[]
  },
  taken: readonly string[]
): McpField | null {
  const { kind, id, url, pkg, version, command, cwd, headers, envRows } = form
  const args = textToArgs(form.argsText)
  let steps: [McpField, McpEntryDraft][]
  if (kind === 'http') {
    steps = [
      ['id', { id, url: 'https://example.com' }],
      ['url', { id, url }],
      ...headers.flatMap((row, i): [McpField, McpEntryDraft][] => [
        [`header-name-${i}`, { id, url, headers: [...headers.slice(0, i), { name: row.name, value: '' }] }],
        [`header-value-${i}`, { id, url, headers: headers.slice(0, i + 1) }]
      ])
    ]
  } else {
    const base: McpEntryDraft =
      kind === 'npm' ? { kind, id, package: pkg, version, args } : { kind, id, command, cwd, args }
    // Env is a record: a name keeps its first row's place and its last row's
    // value. So the steps walk the record the validator sees, in its order, and
    // each entry is the row that supplied its value.
    const envEntries = Object.entries(mcpEnvRecord(envRows))
    const envNames = envRows.map((r) => r.name.trim())
    steps = [
      ...(kind === 'npm'
        ? ([
            ['id', { kind, id, package: 'x' }],
            ['package', { kind, id, package: pkg }],
            ['version', { kind, id, package: pkg, version }]
          ] satisfies [McpField, McpEntryDraft][])
        : ([
            ['id', { kind, id, command: 'x' }],
            ['command', { kind, id, command, cwd }]
          ] satisfies [McpField, McpEntryDraft][])),
      ['args', base],
      ...envEntries.flatMap(([name, value], i): [McpField, McpEntryDraft][] => {
        const row = envNames.lastIndexOf(name)
        const before = Object.fromEntries(envEntries.slice(0, i))
        return [
          [`env-name-${row}`, { ...base, env: { ...before, [name]: '' } }],
          [`env-value-${row}`, { ...base, env: { ...before, [name]: value } }]
        ]
      })
    ]
  }
  const fails = (draft: McpEntryDraft) => validateMcpEntry(normalizeMcpEntry(draft), { takenIds: taken }) !== null
  return steps.find(([, draft]) => fails(draft))?.[0] ?? null
}

export function McpServerModal({
  ws,
  taken,
  initial,
  initialKind,
  onClose
}: {
  ws: string
  /** Ids of the other entries — id uniqueness is previewed here and enforced
   *  in the store validator (§3.3). */
  taken: string[]
  initial?: McpRegistryEntry | undefined
  /** Shape of a *new* entry, as the `+ Add` menu chose it. Ignored when editing:
   *  an existing entry's kind comes from the entry, and the picker below can
   *  still change it. */
  initialKind: McpEntryKind
  onClose: () => void
}) {
  const editing = !!initial
  const http = initial && isHttpMcpEntry(initial) ? initial : undefined
  const local = initial && isLocalMcpEntry(initial) ? initial : undefined
  const [kind, setKind] = useState<McpEntryKind>(initial ? mcpEntryKind(initial) : initialKind)
  const [id, setId] = useState(initial?.id ?? '')
  const [label, setLabel] = useState(initial?.label ?? '')
  const endpointLabelId = useId()
  const [url, setUrl] = useState(http?.url ?? '')
  const [headers, setHeaders] = useState<McpRow[]>(http?.headers?.map((h) => ({ ...h })) ?? [])
  const [pkg, setPkg] = useState(local?.kind === 'npm' ? local.package : '')
  const [version, setVersion] = useState((local?.kind === 'npm' && local.version) || '')
  const [command, setCommand] = useState(local?.kind === 'command' ? local.command : '')
  const [cwd, setCwd] = useState((local?.kind === 'command' && local.cwd) || '')
  const argsLabelId = useId()
  const [argsText, setArgsText] = useState(argsToText(local?.args))
  const [envRows, setEnvRows] = useState<McpRow[]>(mcpEnvRows(local?.env))
  /** An http entry's legacy single link, until the credentials arrive to lift
   *  it into the header row it means — kept in the draft until then, so a save
   *  in that instant does not drop it. */
  const [legacy, setLegacy] = useState(http?.credentialId ? http : undefined)
  const [pending, setPending] = useState<Record<string, PendingSecret>>({})
  const snippetLabelId = useId()
  const [snippet, setSnippet] = useState('')
  const [snippetError, setSnippetError] = useState('')
  const snippetErrorId = useId()
  const [credentials, setCredentials] = useState<CredentialEntry[]>([])
  const [probing, setProbing] = useState(false)
  /** The last probe, keyed by the entry it was run against — an edit made after
   *  it invalidates it, and a stale green tick is worse than none. */
  const [probed, setProbed] = useState<{ key: string; result: McpProbeResult } | null>(null)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const [busy, during] = useBusy<'save' | 'delete'>()
  const check = useSaveCheck()
  /** Credential id of the browser sign-in in flight, if any (§4: one pending
   *  attempt per entry). */
  const [signing, setSigning] = useState<string | null>(null)
  /** The scopes the user typed for the next sign-in; null = not touched, so the
   *  linked credential's own override (if it has one) is shown. */
  const [scopesText, setScopesText] = useState<string | null>(null)
  const signingRef = useRef<string | null>(null)
  signingRef.current = signing
  /** Credentials this editor minted by signing in. A sign-in stores its
   *  credential at once, independent of Save — so closing the editor without
   *  saving must take back what it made, or a live refresh token is left in
   *  the store for no server. */
  const mintedRef = useRef<Set<string>>(new Set())
  // Closing the editor mid-sign-in abandons the attempt: the loopback listener
  // closes with it instead of waiting out its timeout.
  /** Set once the editor is closing or gone: a sign-in that still lands (its
   *  token response was already on the wire) must not leave its credential. */
  const abandonedRef = useRef(false)
  /** The latest `dropMinted` — the unmount cleanup below outlives the render it
   *  was made in. */
  const dropMintedRef = useRef<(keep: readonly string[]) => Promise<void>>(async () => {})
  useEffect(() => {
    abandonedRef.current = false // (a StrictMode remount runs the cleanup once)
    return () => {
      abandonedRef.current = true
      if (signingRef.current) void window.gurt.oauthCancel(signingRef.current)
      // Unmounted without Save or Cancel (the settings page was left): whatever
      // this editor minted and Save has not claimed goes with it. Save empties
      // `mintedRef` of the credentials it keeps, so only the unsaved are left.
      void dropMintedRef.current([])
    }
  }, [])

  useEffect(() => {
    window.gurt
      .getCredentials()
      .then((f) => {
        setCredentials(f.credentials)
        if (!legacy) return
        // The form only ever saves the lifted shape: the header name and scheme
        // that used to live on the token become this entry's header row.
        setHeaders(
          (prev) => liftLegacyMcpCredential(f.credentials, { ...legacy, headers: prev }).headers ?? []
        )
        setLegacy(undefined)
      })
      .catch(() => {})
  }, [legacy])

  const isLocal = kind !== 'http'

  // The sign-in this server's headers already link, if any: the `mcp`-provider
  // `oauth` credential behind one of its header rows.
  const oauthCred = headers
    .flatMap((h) => (isMcpCredentialRef(h.value) ? [h.value.credentialId] : []))
    .map((cid) => credentials.find((c) => c.id === cid))
    .find((c) => c?.kind === 'oauth' && c.data['providerId'] === 'mcp')
  const signedIn = !!oauthCred && !!oauthCred.data['refresh'] && !oauthSignedOut(oauthCred)
  const boundUrl = oauthCred?.data['serverUrl'] ?? ''
  // Independent of signed-in: a signed-out credential keeps its binding too.
  const urlDrifted = !!oauthCred && oauthBoundElsewhere(oauthCred, url)

  /**
   * Run the browser sign-in for this server (docs/requirements-oauth-
   * credentials.md §3, §4) and link the result: an `oauth` credential for the
   * server URL, sent as `Authorization: Bearer …` — replacing a header row of
   * that name, since two would not both be sent. Main owns the whole flow
   * (discovery, client registration, the system browser, the loopback
   * listener) and stores the token set; this only starts it and links what it
   * made. A failure leaves the entry as it was, with the server's own sentence.
   */
  const signIn = async () => {
    setError('')
    setNote('')
    const server = canonicalMcpUrl(url)
    if (!server) {
      setError('enter the server URL first')
      return
    }
    // A credential signed in to another URL is not re-signed-in to this one:
    // it may be linked by other servers, which would then fail their binding
    // check. A drifted URL gets a credential of its own.
    const reuse = oauthCred && !urlDrifted ? oauthCred : undefined
    const credId = reuse?.id ?? crypto.randomUUID()
    const fresh = !reuse
    const scopes = (scopesText ?? reuse?.data['scopes'] ?? '').trim()
    setSigning(credId)
    try {
      await window.gurt.oauthSignIn({
        id: credId,
        label: reuse?.label ?? `${id.trim() || new URL(server).host} sign-in`,
        kind: 'oauth',
        hosts: [],
        data: { providerId: 'mcp', serverUrl: server, ...(scopes ? { scopes } : {}) }
      })
      if (fresh) mintedRef.current.add(credId)
      if (abandonedRef.current) {
        // The editor closed while the token exchange was in flight and the
        // sign-in landed anyway: take back what it just stored.
        await dropMinted([])
        return
      }
      setCredentials((await window.gurt.getCredentials()).credentials)
      setHeaders((prev) => {
        const link = { name: 'Authorization', value: { credentialId: credId, prefix: 'Bearer ' } }
        const at = prev.findIndex((h) => h.name.trim().toLowerCase() === 'authorization')
        return at < 0 ? [...prev, link] : prev.map((h, i) => (i === at ? link : h))
      })
    } catch (e) {
      const message = errorText(e)
      // Cancelled by the user (Cancel, or closing the editor) — not an error.
      // Matched on the flow's own whole sentence at the end of the message (the
      // IPC layer prefixes it), so a provider's error that merely mentions
      // "cancelled" is still shown.
      if (!/(^|: |Error: )sign-in cancelled$/.test(message)) setError(message)
    } finally {
      setSigning(null)
    }
  }

  /**
   * The entry the form currently describes.
   *
   * `inline` is the probe's version of it (§4.6): a lifted-but-unsaved secret
   * goes back into its row as text, because there is no credential to link to
   * until Save — and a probe that always failed on "linked credential no
   * longer exists" would be useless in exactly the flow it exists for.
   * `relink` is Save's: pending ids swapped for the credentials just created.
   */
  const buildDraft = ({
    inline = false,
    relink = {}
  }: { inline?: boolean; relink?: Record<string, string> } = {}): McpEntryDraft => {
    const resolve = (value: McpValue): McpValue => {
      if (!isMcpCredentialRef(value)) return value
      const secret = pending[value.credentialId]
      if (inline && secret) return `${value.prefix ?? ''}${secret.value}`
      const real = relink[value.credentialId]
      return real ? { ...value, credentialId: real } : value
    }
    const rows = (list: McpRow[]): McpRow[] => list.map((r) => ({ name: r.name, value: resolve(r.value) }))
    const tail = { id: id.trim(), label }
    const localTail = { args: textToArgs(argsText), env: mcpEnvRecord(rows(envRows)) }
    return kind === 'http'
      ? {
          ...tail,
          url,
          headers: rows(headers),
          ...(legacy?.credentialId ? { credentialId: legacy.credentialId } : {})
        }
      : kind === 'npm'
        ? { kind: 'npm', ...tail, ...localTail, package: pkg, version }
        : { kind: 'command', ...tail, ...localTail, command, cwd }
  }

  const entry = normalizeMcpEntry(buildDraft())
  const probeEntry = normalizeMcpEntry(buildDraft({ inline: true }))
  const probeKey = JSON.stringify(probeEntry)
  // The same validator the store runs — the modal only previews its verdict.
  const invalid = validateMcpEntry(entry, { takenIds: taken })
  // A pending secret has no stored credential to resolve yet; it is checked by
  // being created, at save time. The renderer holds masks only, so whether a
  // secret can be *carried* is main's check, on save.
  const credError = mcpCredentialIds(entry)
    .filter((cid) => !isPending(cid))
    .map((cid) => resolveMcpSecret(credentials, cid).error)
    .find(Boolean)

  const setRows = (k: 'header' | 'env') => (k === 'header' ? setHeaders : setEnvRows)
  const patchRow = (k: 'header' | 'env', i: number, patch: Partial<McpRow>) =>
    setRows(k)((prev) => prev.map((r, j) => (j === i ? { ...r, ...patch } : r)))

  /** Rows with every value that looks like a secret moved into a pending
   *  credential — nothing is written to the credential store by looking at a
   *  form; Save does that. */
  const liftRows = (k: 'header' | 'env', list: McpRow[]): McpRow[] => {
    const fresh: Record<string, PendingSecret> = {}
    const out = list.map((r) => {
      const found = typeof r.value === 'string' ? pastedSecret(k, r.name, r.value) : null
      if (!found) return r
      const pid = `${PENDING_PREFIX}${crypto.randomUUID()}`
      fresh[pid] = { name: r.name.trim(), value: found.secret }
      return { name: r.name, value: { credentialId: pid, ...(found.prefix ? { prefix: found.prefix } : {}) } }
    })
    setPending((prev) => ({ ...prev, ...fresh }))
    return out
  }

  const liftRow = (k: 'header' | 'env', i: number) => {
    const list = k === 'header' ? headers : envRows
    const row = list[i]
    if (!row) return
    const [lifted] = liftRows(k, [row])
    patchRow(k, i, { value: lifted!.value })
  }

  /** Unlink a row. A pending secret goes back where the paste had it — the
   *  user's call, and the only way back to an inline value; a stored credential
   *  just leaves an empty value to type into. */
  const unlinkRow = (k: 'header' | 'env', i: number) => {
    const row = (k === 'header' ? headers : envRows)[i]
    if (!row || !isMcpCredentialRef(row.value)) return
    const secret = pending[row.value.credentialId]
    patchRow(k, i, { value: secret ? `${row.value.prefix ?? ''}${secret.value}` : '' })
  }

  const rowEditor = (k: 'header' | 'env', row: McpRow, i: number) => (
    <McpValueRowEditor
      key={i}
      kind={k}
      row={row}
      problem={rowProblem(k, i)}
      credentials={credentials}
      pending={pending}
      onChange={(patch) => patchRow(k, i, patch)}
      onLift={() => liftRow(k, i)}
      onUnlink={() => unlinkRow(k, i)}
      onRemove={() => setRows(k)((prev) => prev.filter((_, j) => j !== i))}
    />
  )

  /**
   * A published snippet, straight into the form (§5). `parseMcpSnippet` does all
   * of the reading — the kind, the id, the package and version, the argv, the
   * env — so a `uvx` or `docker` snippet switches this form to `command` rather
   * than being refused. Its error is a sentence written for the user; it is
   * shown as it is.
   */
  const applySnippet = (text: string) => {
    if (!text.trim()) return
    const result: McpSnippetResult = parseMcpSnippet(text)
    if (!result.entry) {
      setSnippetError(result.error ?? 'that snippet could not be read')
      return
    }
    const parsed = result.entry
    setSnippetError('')
    setNote('')
    setKind(mcpEntryKind(parsed))
    // The id is a route segment and a selection key, so an existing entry keeps
    // the one its sessions already name.
    if (!editing) setId(parsed.id)
    if (parsed.label) setLabel(parsed.label)
    // A snippet's `env` and `headers` are where READMEs put a real token, and
    // `workspace.json` is a plain file meant to be shared and committed. So a
    // value that looks like a secret is lifted out here, by default, rather
    // than being saved inline and warned about afterwards (§5).
    if (isHttpMcpEntry(parsed)) {
      setUrl(parsed.url)
      setHeaders(liftRows('header', parsed.headers?.map((h) => ({ ...h })) ?? []))
      return
    }
    setPkg(parsed.kind === 'npm' ? parsed.package : '')
    setVersion((parsed.kind === 'npm' && parsed.version) || '')
    setCommand(parsed.kind === 'command' ? parsed.command : '')
    setCwd((parsed.kind === 'command' && parsed.cwd) || '')
    setArgsText(argsToText(parsed.args))
    setEnvRows(liftRows('env', mcpEnvRows(parsed.env)))
  }

  /** Store every pending secret the entry still links as an `mcp-token` and
   *  return pending id → real id. Written before the entry, so a failure here
   *  leaves no entry pointing at a credential that does not exist. Each one is
   *  its own `addCredential` — the store is never rewritten from this modal's
   *  copy of it — and whatever was stored is swapped into the rows at once,
   *  even when a later one fails, so a retry does not store it twice. */
  const createCredentials = async (): Promise<Record<string, string>> => {
    const used = mcpCredentialIds(entry).filter((cid) => isPending(cid) && pending[cid])
    if (!used.length) return {}
    const relink: Record<string, string> = {}
    const swap = (list: McpRow[]): McpRow[] =>
      list.map((r) =>
        isMcpCredentialRef(r.value) && relink[r.value.credentialId]
          ? { ...r, value: { ...r.value, credentialId: relink[r.value.credentialId]! } }
          : r
      )
    try {
      for (const pid of used) {
        const cid = crypto.randomUUID()
        await window.gurt.addCredential({
          id: cid,
          label: `${id.trim() || 'mcp'} ${pending[pid]!.name}`,
          kind: 'mcp-token',
          hosts: [],
          data: { secret: pending[pid]!.value }
        })
        relink[pid] = cid
      }
    } finally {
      if (Object.keys(relink).length) {
        setHeaders(swap)
        setEnvRows(swap)
        setCredentials((await window.gurt.getCredentials()).credentials)
      }
    }
    return relink
  }

  /** Remove sign-ins this editor minted that nothing links: all of them when
   *  closing without saving, and on Save the ones the saved entry no longer
   *  uses (an earlier sign-in replaced by one for a changed URL, or unlinked
   *  with ×). A sign-in stores its credential at once, so left alone each would
   *  stay in the store with a live refresh token for no server. */
  const dropMinted = async (keep: readonly string[]): Promise<void> => {
    const drop = [...mintedRef.current].filter((cid) => !keep.includes(cid))
    mintedRef.current.clear()
    if (!drop.length) return
    // One by one inside main's save chain — never a rewrite of the store from
    // a copy read here, which could drop an entry added meanwhile. A failure
    // leaves it listed in Credentials, unused, where it can be deleted.
    for (const cid of drop) await window.gurt.deleteCredential(cid).catch(() => {})
  }

  dropMintedRef.current = dropMinted

  const cancelEditor = async () => {
    abandonedRef.current = true
    // Settle a pending attempt first, so it cannot store anything after the
    // cleanup below has looked.
    if (signingRef.current) await window.gurt.oauthCancel(signingRef.current)
    await dropMinted([])
    onClose()
  }

  // The whole of it is one busy span: createCredentials mints credentials
  // before the entry is saved, so a second Save started meanwhile would mint
  // a second set that nothing links.
  const save = () =>
    check.passes(invalid, credError) &&
    during('save', async () => {
      setError('')
      try {
        const relink = await createCredentials()
        const saved = normalizeMcpEntry(buildDraft({ relink }))
        await (editing
          ? window.gurt.updateMcpServer(ws, saved)
          : window.gurt.addMcpServer(ws, saved))
        await dropMinted(mcpCredentialIds(saved))
        onClose()
      } catch (e) {
        setError(errorText(e))
      }
    })

  /**
   * Run it. For a local entry that means installing the package if it is not
   * installed, spawning the process on this machine, doing the MCP handshake,
   * listing what it offers and stopping it again (§4.6) — every failure the
   * static checks cannot see, moved to a button the user presses while the form
   * that caused it is still open.
   *
   * Only ever from here. Nothing about saving an entry runs it: a local entry
   * is third-party code with the user's privileges, which is what the notice
   * above this form says, and "I typed a package name" must not quietly mean
   * "I ran it" (§2).
   */
  const probe = async () => {
    if (!check.passes(invalid, credError)) return
    setError('')
    setNote('')
    setProbing(true)
    const key = probeKey
    try {
      setProbed({ key, result: await window.gurt.probeMcpServer(ws, probeEntry) })
    } catch (e) {
      // The probe answers rather than throws, so this is the call itself
      // failing — shown in the same place, so the button always resolves.
      setProbed({ key, result: { ok: false, kind, error: errorText(e) } })
    } finally {
      setProbing(false)
    }
  }

  /** Forget what is installed, so the next session start installs it again —
   *  the button behind a pinned `latest` (§4.2). A running process keeps
   *  running: gurt does not restart a local server under its holders (§10). */
  const reinstall = async () => {
    setError('')
    try {
      await window.gurt.reinstallMcpServer(ws, initial!.id)
      setNote('will be installed again the next time a session starts it')
    } catch (e) {
      setError(errorText(e))
    }
  }

  const del = async () => {
    if (busy) return
    if (
      !(await confirmDialog(`Delete MCP server "${mcpLabel(initial!)}"?`, {
        title: 'Delete MCP server',
        confirmText: 'Delete',
        danger: true
      }))
    )
      return
    await during('delete', async () => {
      try {
        await window.gurt.removeMcpServer(ws, initial!.id)
        onClose()
      } catch (e) {
        setError(errorText(e))
      }
    })
  }

  // docs/design-forms.md. The required fields are the editor's own check: an
  // empty one is reported once Save (or Test) was tried, in the editor's
  // words. The validator's message goes under the field it is about as it is
  // typed — unless that field is an empty required one, reported as above.
  const mainField: McpField = kind === 'http' ? 'url' : kind === 'npm' ? 'package' : 'command'
  const required: Partial<Record<McpField, string>> = {
    ...(id.trim() ? {} : { id: 'Enter an ID' }),
    ...((kind === 'http' ? url : kind === 'npm' ? pkg : command).trim()
      ? {}
      : {
          [mainField]:
            kind === 'http' ? 'Enter the endpoint URL' : kind === 'npm' ? 'Enter a package' : 'Enter a command'
        })
  }
  const problemId = useId()
  const pid = (field: McpField) => `${problemId}-${field}`
  const invalidField = !invalid
    ? null
    : mcpProblemField(
          {
            kind,
            id,
            url,
            pkg,
            version,
            command,
            cwd,
            argsText,
            headers: kind === 'http' ? ((buildDraft() as McpHttpEntryDraft).headers ?? []) : [],
            envRows
          },
          taken
        )
  const shownFor = (field: McpField): string | null => {
    const empty = required[field]
    if (empty) return check.tried ? empty : null
    return invalidField === field ? invalid : null
  }
  // A validator problem no field owns, once Save was tried.
  const formProblem = check.tried && invalidField === null && invalid
  const invalidAria = (field: McpField) => problemAria(shownFor(field), pid(field))
  const fieldProblem = (field: McpField) => <FieldProblem id={pid(field)} problem={shownFor(field)} />
  const rowProblem = (k: 'header' | 'env', i: number): McpRowProblem | undefined => {
    for (const part of ['name', 'value'] as const) {
      const field: McpField = `${k}-${part}-${i}`
      const message = shownFor(field)
      if (message) return { part, id: pid(field), message }
    }
    return undefined
  }

  return (
    <Modal
      title={editing ? 'Edit MCP server' : 'New MCP server'}
      width={520}
      onClose={run(cancelEditor)}
      dismissible={!busy}
    >
      <div className="modal-body env-modal" aria-busy={!!busy} ref={check.ref}>
        <div className="fld">
          <span className="seclabel">TRANSPORT</span>
          <div className="seg">
            {MCP_KINDS.map((k) => (
              <button
                key={k.kind}
                className={`seg-btn ${kind === k.kind ? 'active' : ''}`}
                title={k.hint}
                onClick={() => setKind(k.kind)}
              >
                {k.label}
              </button>
            ))}
          </div>
        </div>

        {/* Every surface that offers a local entry says this, in these words
            (docs/requirements-mcp-stdio.md §2) — as visible text, not a tooltip. */}
        {isLocal && (
          <div className="mcp-notice">
            <Icon name="key" size={12} />
            <span>
              {LOCAL_MCP_NOTICE} The session container still sees nothing but a proxy URL — this
              process does not run in it.
            </span>
          </div>
        )}

        {isLocal && (
          <div className="fld">
            <div className="fld-head">
              <span className="seclabel" id={snippetLabelId}>PASTE FROM README</span>
              <InfoDot text="The block a README gives you — `mcpServers`, `servers`, or the bare body. A `uvx` or `docker` invocation fills in the command form instead. Test then runs exactly what it filled in, so you can see what the snippet meant before saving it." />
              <span className="spacer" />
              <button className="btn-link" onClick={() => applySnippet(snippet)}>
                fill the form
              </button>
            </div>
            <textarea
              aria-labelledby={snippetLabelId}
              aria-invalid={!!snippetError}
              aria-describedby={snippetError ? snippetErrorId : undefined}
              className="input mono snippet-input"
              rows={4}
              spellCheck={false}
              placeholder={'{"mcpServers": {"kubernetes": {"command": "npx", "args": ["-y", "kubernetes-mcp-server@latest", "--read-only"]}}}'}
              value={snippet}
              onChange={(e) => setSnippet(e.target.value)}
              onPaste={(e) => {
                // Applied from the clipboard rather than from state: the paste
                // event fires before React has the new value.
                const text = e.clipboardData.getData('text')
                if (!text.trim()) return
                e.preventDefault()
                setSnippet(text)
                applySnippet(text)
              }}
            />
            {/* Set by a paste or "fill the form", never by typing — so it is
                announced as the result of that action. */}
            {snippetError && (
              <span className="error" id={snippetErrorId} role="alert">
                {snippetError}
              </span>
            )}
          </div>
        )}

        <div className="cred-grid">
          <label className="fld">
            <span className="fld-head">
              <span className="seclabel">ID</span>
              <span className="fld-hint">required</span>
            </span>
            <input
              className="input mono"
              autoFocus={!editing}
              placeholder="linear"
              aria-required
              {...invalidAria('id')}
              value={id}
              disabled={editing}
              onChange={(e) => setId(e.target.value)}
            />
            {fieldProblem('id')}
          </label>
          <label className="fld">
            <span className="seclabel">NAME (OPTIONAL)</span>
            <input
              className="input"
              placeholder={id.trim() || 'Linear'}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
        </div>

        {kind === 'http' && (
          <div className="fld">
            <span className="seclabel-row">
              <span className="seclabel" id={endpointLabelId}>ENDPOINT URL</span>
              <span className="fld-hint">required</span>
              <InfoDot text="A remote http(s) endpoint the session proxy calls — nothing runs on this machine." />
            </span>
            <input
              aria-labelledby={endpointLabelId}
              aria-required
              {...invalidAria('url')}
              className="input mono"
              placeholder="https://mcp.example.com/mcp"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
            {fieldProblem('url')}
          </div>
        )}

        {kind === 'npm' && (
          <div className="cred-grid">
            <label className="fld">
              <span className="seclabel-row">
                <span className="seclabel">PACKAGE</span>
                <span className="fld-hint">required</span>
                <InfoDot
                  text={`Installed once under ~/.gurt/mcp/${id.trim() || '<id>'} and pinned to what it resolved to — a version or dist-tag here, never name@version in the package field.`}
                />
              </span>
              <input
                className="input mono"
                placeholder="kubernetes-mcp-server"
                aria-required
                {...invalidAria('package')}
                value={pkg}
                onChange={(e) => setPkg(e.target.value)}
              />
              {fieldProblem('package')}
            </label>
            <label className="fld cred-type">
              <span className="seclabel">VERSION</span>
              <input
                className="input mono"
                placeholder="latest"
                {...invalidAria('version')}
                value={version}
                onChange={(e) => setVersion(e.target.value)}
              />
              {fieldProblem('version')}
            </label>
          </div>
        )}

        {kind === 'command' && (
          <div className="cred-grid">
            <label className="fld">
              <span className="seclabel-row">
                <span className="seclabel">COMMAND</span>
                <span className="fld-hint">required</span>
                <InfoDot text="A name is resolved against your PATH when this is saved, so a missing tool is an error here rather than an hour later; an absolute path is used as given." />
              </span>
              <input
                className="input mono"
                placeholder="uvx"
                aria-required
                {...invalidAria('command')}
                value={command}
                onChange={(e) => setCommand(e.target.value)}
              />
              {fieldProblem('command')}
            </label>
            <label className="fld cred-type">
              <span className="seclabel">WORKING DIR</span>
              <input
                className="input mono"
                placeholder="(optional)"
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
              />
            </label>
          </div>
        )}

        {isLocal && (
          <div className="fld">
            <span className="seclabel-row">
              <span className="seclabel" id={argsLabelId}>ARGUMENTS</span>
              <InfoDot text="One per line, passed verbatim. A server's own read-only flag lives here — gurt reports the argv, and does not claim to enforce what it means." />
            </span>
            <textarea
              aria-labelledby={argsLabelId}
              {...invalidAria('args')}
              className="input mono snippet-input"
              rows={3}
              spellCheck={false}
              placeholder={'--read-only'}
              value={argsText}
              onChange={(e) => setArgsText(e.target.value)}
            />
            {fieldProblem('args')}
          </div>
        )}

        {kind === 'http' && (
          <div className="fld">
            <div className="fld-head">
              <span className="seclabel">HEADERS</span>
              <InfoDot text="A typed value is stored in workspace.json and sent verbatim. A secret is taken from a credential (key icon) — the proxy adds it upstream; it is never written here and the container never sees it." />
              <span className="spacer" />
              <button
                className="btn-link"
                onClick={() => setHeaders((prev) => [...prev, { name: '', value: '' }])}
              >
                + header
              </button>
            </div>
            {headers.map((h, i) => rowEditor('header', h, i))}
          </div>
        )}

        {kind === 'http' && (
          <div className="fld">
            <span className="seclabel-row">
              <span className="seclabel">SIGN IN</span>
              <InfoDot text="For a server that asks for an OAuth sign-in (the MCP authorization spec) instead of a pasted key. Opens your browser; gurt keeps the tokens, never the container. Scopes default to what the server advertises — set them only to ask for more or less." />
            </span>
            {signing ? (
              <div className="set-card-foot start">
                <span className="fld-hint">waiting for the browser sign-in…</span>
                <button className="btn" onClick={() => void window.gurt.oauthCancel(signing)}>
                  Cancel
                </button>
              </div>
            ) : (
              <div className="set-card-foot start">
                <button
                  className="btn"
                  disabled={!canonicalMcpUrl(url)}
                  title="Discover how this server signs users in, then sign in in your browser"
                  onClick={run(signIn)}
                >
                  {signedIn && !urlDrifted ? 'Re-authenticate' : 'Sign in'}
                </button>
                <input
                  aria-label="OAuth scopes"
                  className="input mono"
                  placeholder="scopes (optional, space-separated)"
                  value={scopesText ?? oauthCred?.data['scopes'] ?? ''}
                  onChange={(e) => setScopesText(e.target.value)}
                />
              </div>
            )}
            {signedIn && !urlDrifted && (
              <span className="fld-hint">
                signed in as {oauthCred?.data['account'] || 'an unnamed account'} — the access token
                is renewed by gurt, also in a running session
              </span>
            )}
            {urlDrifted && (
              <div className="error">
                ⚠ the linked sign-in is for {boundUrl}, not this URL — Sign in makes a separate one for this server
              </div>
            )}
            {oauthCred && oauthSignedOut(oauthCred) && (
              <div className="error">⚠ {signedOutError(oauthCred)}</div>
            )}
          </div>
        )}

        {isLocal && (
          <div className="fld">
            <div className="fld-head">
              <span className="seclabel">ENVIRONMENT</span>
              <InfoDot text="A typed value is stored in workspace.json and given to the process verbatim. A secret is taken from a credential (key icon) — resolved on this machine when the process starts, never written here." />
              <span className="spacer" />
              <button
                className="btn-link"
                onClick={() => setEnvRows((prev) => [...prev, { name: '', value: '' }])}
              >
                + variable
              </button>
            </div>
            {envRows.map((row, i) => rowEditor('env', row, i))}
          </div>
        )}

        {Object.keys(pending).some((pid) => mcpCredentialIds(entry).includes(pid)) && (
          <InfoDot text="New credentials are saved to the credential store on Save, not to workspace.json." />
        )}
        {/* A failed Save or Test focuses it: it is about the form, not one field. */}
        {credError && (
          <div className="error" tabIndex={-1} data-form-problem>
            ⚠ {credError}
          </div>
        )}

        {/* Idle shows nothing: the probe has a button, and a form that
            volunteered a verdict it did not earn would read as one. */}
        {probing ? (
          <div className="mcp-probe">
            <span className="fld-hint">
              {isLocal
                ? 'starting it on this machine — an npm entry installs its package the first time…'
                : 'connecting to the endpoint…'}
            </span>
          </div>
        ) : (
          probed?.key === probeKey && <McpProbeReport result={probed.result} />
        )}
        {note && <div className="fld-hint">{note}</div>}
        {formProblem && (
          <div className="error" tabIndex={-1} data-form-problem>
            {formProblem}
          </div>
        )}
        {/* The action error is announced; a validation message sits under its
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
        {editing && local?.kind === 'npm' && kind === 'npm' && (
          <button
            className="btn btn-text"
            title="Forget what is installed, so the next start installs the package again"
            onClick={run(reinstall)}
          >
            Reinstall
          </button>
        )}
        <button
          className="btn btn-text"
          title={
            isLocal
              ? 'Start this server on your machine now, do the MCP handshake, list its tools and stop it again'
              : 'Do the MCP handshake against this endpoint, with the headers a session would send'
          }
          disabled={probing}
          onClick={run(probe)}
        >
          {probing ? 'Testing…' : 'Test'}
        </button>
        <span className="spacer" />
        <button className="btn" disabled={!!busy} onClick={run(cancelEditor)}>
          Cancel
        </button>
        <button
          className="btn btn-primary"
          disabled={!!busy}
          onClick={run(save)}
        >
          {busy === 'save' ? 'Saving…' : 'Save'}
        </button>
      </div>
    </Modal>
  )
}

/** Tool names shown before the list is cut short. A server with a hundred tools
 *  is a real thing; a dialog listing all hundred is not. What is dropped is
 *  counted out loud. */
const PROBE_TOOLS_SHOWN = 24

/**
 * What the probe found (§4.6) — the success and failure halves of the button's
 * four states; idle and in-flight are rendered by the caller.
 *
 * The tool list is here to be *read*. It narrows nothing: `mcpHasModes` still
 * says a registry entry has no read-only mode, because a name does not say
 * whether the tool writes (§3.3).
 */
function McpProbeReport({ result }: { result: McpProbeResult }): JSX.Element {
  // Open when it failed, because that is the question the reader now has;
  // folded when it worked, because then the answer is the line above it.
  const [openLog, setOpenLog] = useState(!result.ok)
  const launchLog = <McpProbeLog result={result} open={openLog} onToggle={() => setOpenLog((o) => !o)} />

  if (!result.ok)
    return (
      <div className="mcp-probe">
        <span className="error">
          {result.error || 'it did not come up, and said nothing about why'}
        </span>
        {launchLog}
      </div>
    )
  const tools = result.tools ?? []
  const shown = tools.slice(0, PROBE_TOOLS_SHOWN)
  return (
    <div className="mcp-probe">
      <span className="mcp-probe-head">
        <Icon name="plug" size={12} />
        {result.kind === 'http'
          ? 'the endpoint answered the MCP handshake'
          : 'it started and answered the MCP handshake'}
        {result.server ? ` · ${result.server}` : ''}
      </span>
      {result.tools &&
        (tools.length ? (
          <span className="mcp-probe-tools">
            {shown.map((t, i) => (
              // Keyed by position: nothing stops a server listing a name twice.
              <span key={`${t.name}:${i}`} className="mono" title={t.summary}>
                {t.name}
              </span>
            ))}
            {tools.length > shown.length && (
              <span className="faint">+{tools.length - shown.length} more</span>
            )}
          </span>
        ) : (
          <span className="fld-hint">it offers no tools</span>
        ))}
      {result.toolsError && (
        <span className="fld-hint">it did not list its tools — {result.toolsError}</span>
      )}
      <InfoDot
        text={
          result.kind === 'http'
            ? 'Checked from gurt, on this machine. A session reaches this endpoint through its own proxy, from the container — so this says the URL, the headers and the credential are right, not that a session can get there.'
            : 'Started and stopped again just now. The list is what the server offers; gurt does not know which of them write, so it reports them and does not restrict them.'
        }
      />
      {launchLog}
    </div>
  )
}

/**
 * The launch itself, line by line: what was installed, what argv was spawned,
 * what the process printed, which MCP calls were made, how it ended.
 *
 * This is the server's *own* output, shown where the person who started it is
 * standing. gurt keeps no copy of it — closing the dialog is the end of it (see
 * §4.6) — so **copy** is not a convenience here, it is the only way to carry it
 * into an issue.
 */
function McpProbeLog({
  result,
  open,
  onToggle
}: {
  result: McpProbeResult
  open: boolean
  onToggle: () => void
}): JSX.Element | null {
  const lines = result.transcript ?? []
  if (!lines.length) return null
  const text = lines.map((l) => `+${l.at}ms ${l.stream}\t${l.line}`).join('\n')
  return (
    <div className="mcp-probe-log">
      <div className="fld-head">
        <button className="btn-link" onClick={onToggle}>
          {open ? 'hide' : 'show'} launch log ({lines.length} lines)
        </button>
        <span className="spacer" />
        {open && (
          <button className="btn-link" onClick={() => void navigator.clipboard.writeText(text)}>
            copy
          </button>
        )}
      </div>
      {open && (
        <div className="mcp-probe-lines mono">
          {lines.map((l, i) => (
            <div key={i} className={`mcp-probe-row ${l.stream}`}>
              <span className="faint">+{l.at}ms</span>
              <span className="faint">{l.stream}</span>
              <span>{l.line}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
