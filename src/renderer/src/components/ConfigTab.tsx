import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  BASE_ENV_NAME,
  REPO_MODES,
  USER_SESSION_ROLES,
  missingRepoReason,
  repoMode,
  roleForcesRead,
  sessionRole,
  type LiveRepoOptions,
  type McpMode,
  type RepoMode,
  type SessionConfigOption,
  type SessionInfo,
  type SessionModes,
  type SessionRole,
  type SessionSnapshot,
  type Tree
} from '../../../shared/types'
import type { SessionDraftPatch } from '../../../shared/api'
import {
  LOCAL_MCP_NOTICE,
  isLocalMcpEntry,
  mcpHasModes,
  resolveMcpSelection,
  type McpEntry
} from '../../../shared/mcp'
import { resolveSkillSelection, type SkillEntry } from '../../../shared/skills'
import { agentOptionView, pickerValue, shownConfigOptions, withPickedValues } from '../../../shared/agentConfig'
import { agentVocabulary, isBlanketMode } from '../../../shared/agentVocabulary'
import { agentDef } from '../../../shared/agents'
import { agentKind, agentName, useAgentConfig, useAgents } from '../useAgents'
import { useMcpEntries } from '../useMcp'
import { useSkillEntries } from '../useSkills'
import { usePiiStatus } from '../usePii'
import { NetworkPicker } from './Network'
import { PickerField } from './PickerField'
import { PresetPanel } from './PresetPanel'
import type { ChatPresetValues } from '../../../shared/presets'
import { keepFocus, useOutsideClose } from '../hooks'
import { MenuPopup } from './RowContextMenu'
import { alertDialog } from '../dialog'
import { errorText } from '../errorText'
import { AgentIcon, Icon, Dot, InfoDot } from './icons'
import {
  AgentMark,
  AgentTag,
  EnvTag,
  McpTag,
  NetTag,
  REPO_MODE_INFO,
  ROLE_INFO,
  RepoTag,
  RoleTag,
  SkillTag
} from './tags'
import { run } from '../async'

// Config tab (#1b/#2b): the session's whole configuration surface, moved here
// from the old New Session modal (git history) now that a session starts life
// as a bare draft instead of being configured up front. Fully editable while
// the session is a draft — every pick saves immediately via `sessionEditDraft`,
// there is no Save button — and read-only once it has queued or started, since
// most of this is fixed at that point (see `SessionInfo`/`SessionDraftPatch`).

/** Quiet select row: a field-styled button that opens a menu of options
 *  (WAI-ARIA APG Menu Button). The row says it opens a menu and whether it is
 *  open; the menu is a {@link MenuPopup}, so it opens on the current choice,
 *  the arrows move and Enter/Space pick, and focus comes back to the row when
 *  it closes with focus still in it (a choice made, Escape, Tab). `menu` is
 *  its items: `<button type="button" role="menuitemradio" aria-checked
 *  tabIndex={-1} onMouseDown={keepFocus} onClick>` for a choice; a note
 *  (`.menu-empty`) stays a plain, unfocusable div. */
export function PickRow({
  open,
  onToggle,
  onClose,
  menu,
  children
}: {
  open: boolean
  onToggle: () => void
  onClose: () => void
  menu: ReactNode
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const row = useRef<HTMLButtonElement>(null)
  const rowId = useId()
  useOutsideClose(open, ref, onClose)
  return (
    <div className="pick-wrap" ref={ref}>
      <button
        type="button"
        id={rowId}
        className="pick-row"
        ref={row}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={onToggle}
      >
        {children}
        <Icon name="chevron" size={13} className="faint icon-fixed" />
      </button>
      {open && (
        <MenuPopup className="menu pick-menu" labelledBy={rowId} onClose={onClose} returnTo={() => row.current}>
          {menu}
        </MenuPopup>
      )}
    </div>
  )
}

/** A picked MCP server, listed under the field. Picked is on; removing is off.
 *  A built-in with enforcement levels keeps its read-only/full switch — gurt
 *  knows which of *its own* tools write — while a registry entry has no such
 *  switch, because gurt knows nothing about an upstream's tools (§3.3). */
function McpSelectedRow({
  id,
  entry,
  mode,
  onChange
}: {
  id: string
  entry: McpEntry | undefined
  mode: McpMode | undefined
  onChange: (mode: McpMode | null) => void
}) {
  // An id the workspace no longer offers stays listed, and stays in the
  // selection until the user removes it: a start would report it unroutable,
  // which is a thing to see here rather than in the session log.
  const missing = !entry
  // Selecting this runs a process on the user's machine: the picked row's info
  // dot turns yellow and says so first (docs/requirements-mcp-stdio.md §2).
  const local = !!entry && entry.source === 'registry' && isLocalMcpEntry(entry.entry)
  return (
    <div className="sel-row-wrap">
      <div
        className="sel-row"
        title={
          missing
            ? `"${id}" is selected but this workspace no longer offers it — it is not a built-in and not in the registry`
            : entry.description
        }
      >
        <Dot tone={missing ? 'red' : 'green'} size={7} />
        <span className="mcp-name">{entry?.label ?? id}</span>
        {missing ? (
          <InfoDot text="unavailable — not a built-in, not in the registry" tone="error" />
        ) : local ? (
          <InfoDot text={entry.description ? `${LOCAL_MCP_NOTICE} ${entry.description}` : LOCAL_MCP_NOTICE} tone="warn">
            <span className="info-pop-note warn">{LOCAL_MCP_NOTICE}</span>
            {entry.description}
          </InfoDot>
        ) : (
          entry.description && <InfoDot text={entry.description} />
        )}
        {entry && mcpHasModes(entry) && (
          <div className="chip-row icon-fixed">
            {(['read-only', 'full'] as const).map((m) => (
              <button
                key={m}
                type="button"
                className={`chip-btn ${mode === m ? 'on' : ''}`}
                onClick={() => onChange(m)}
              >
                {m}
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          className="chip-x"
          title="Remove"
          aria-label={`Remove ${entry?.label ?? id}`}
          onClick={() => onChange(null)}
        >
          ×
        </button>
      </div>
    </div>
  )
}

/** A picked skill, listed under the field. A skill whose `SKILL.md` does not
 *  parse is still selectable: it says what is wrong instead of what it does,
 *  and Settings is where it gets fixed. A selected skill the workspace no
 *  longer holds stays listed (and selected) until removed, because a start
 *  would report it as not mounted. */
function SkillSelectedRow({
  name,
  entry,
  onRemove
}: {
  name: string
  entry: SkillEntry | undefined
  onRemove: () => void
}) {
  const missing = !entry
  const text = missing ? "unavailable — not in this workspace's skills" : (entry.problem ?? entry.description)
  return (
    <div className="sel-row-wrap">
      <div
        className="sel-row"
        title={
          missing
            ? `"${name}" is selected but this workspace no longer offers it — it is not in the skill registry`
            : text
        }
      >
        <Dot tone={missing || entry.problem ? 'red' : 'green'} size={7} />
        <span className="mcp-name">{name}</span>
        <InfoDot text={text} {...(missing || entry.problem ? { tone: 'error' as const } : {})} />
        <button
          type="button"
          className="chip-x"
          title="Remove"
          aria-label={`Remove ${name}`}
          onClick={() => onRemove()}
        >
          ×
        </button>
      </div>
    </div>
  )
}

/** `https://github.com/acme/checkout-web.git` → `acme/checkout-web`. */
/** Masking under ACP v2 (docs/requirements-pii-mask.md §9): v2 has no client
 *  file/terminal methods, so the barrier reaches the chat only. */
const V2_MASKING_NOTE =
  'Masking covers the chat only in ACP v2: the agent reads files and runs commands itself, so file and command access are not masked.'

function shortRepoUrl(url: string): string {
  const cleaned = url.replace(/\.git$/, '').replace(/\/+$/, '')
  return /[:/]([^:/]+\/[^:/]+)$/.exec(cleaned)?.[1] ?? cleaned
}

/** One agent option as chips — model, effort, a toggle — the same block for
 *  the session's own picks. `values` are
 *  the picks over what the agent reports; `kind` decides how the kind presents
 *  its options (`AgentOptionView`). */
export function OptionBlock({
  opt,
  values,
  kind,
  onPick
}: {
  opt: SessionConfigOption
  values: Record<string, string | boolean>
  kind: string | undefined
  onPick: (opt: SessionConfigOption, value: string | boolean) => void
}) {
  const view = agentOptionView(kind)
  const effective = view.activeValue({ ...opt, currentValue: pickerValue(opt, values) })
  const label =
    opt.category === 'model' ? 'MODEL' : opt.category === 'thought_level' ? 'EFFORT' : opt.name.toUpperCase()
  if (opt.type === 'select') {
    // The picked option's description rides the label's info dot, not a note
    // row — the hint is a hover away and the block stays one line of chips.
    const description = opt.options?.find((o) => o.value === effective)?.description ?? undefined
    return (
      <div className="hc-block">
        <div className="seclabel-row">
          <span className="seclabel">{label}</span>
          {description && <InfoDot text={description} />}
        </div>
        <div className="chip-row">
          {view.selectOptions(opt).map((o) => (
            <button
              key={o.value}
              type="button"
              className={`chip-btn ${effective === o.value ? 'on' : ''}`}
              title={o.description ?? undefined}
              onClick={() => onPick(opt, o.value)}
            >
              {o.name}
            </button>
          ))}
        </div>
      </div>
    )
  }
  return (
    <div className="hc-block">
      <div className="seclabel-row">
        <span className="seclabel">{label}</span>
        {opt.description && <InfoDot text={opt.description} />}
      </div>
      <div className="chip-row">
        <button
          type="button"
          className={`chip-btn ${effective === true ? 'on' : ''}`}
          onClick={() => onPick(opt, true)}
        >
          on
        </button>
        <button
          type="button"
          className={`chip-btn ${effective === false ? 'on' : ''}`}
          onClick={() => onPick(opt, false)}
        >
          off
        </button>
      </div>
    </div>
  )
}

export function ConfigTab({ tree, snapshot }: { tree: Tree | null; snapshot: SessionSnapshot }) {
  if (snapshot.info.state === 'draft' && tree) return <DraftConfig tree={tree} info={snapshot.info} />
  return <LiveConfig snapshot={snapshot} />
}

function DraftConfig({ tree, info }: { tree: Tree; info: SessionInfo }) {
  const agents = useAgents()
  const mcpOffered = useMcpEntries(info.workspace)
  const skillsOffered = useSkillEntries(info.workspace)
  const role = sessionRole(info)
  const repos = info.repos
  const mcp = info.mcp ?? []
  const skills = info.skills ?? []
  // Only for a record that predates the setting: a draft created now always
  // carries one (App.tsx), and it is internal. Absent reads as open everywhere
  // downstream (proxy/manager.ts), so an old draft keeps the mode it has been
  // running under instead of changing under it.
  const network = info.network ?? { internal: false }
  const autoAllow = info.autoAllow ?? true
  const configValues = info.configValues ?? {}
  // The chosen agent's cached config surface, so the model/effort/command
  // controls can be offered before the container is up.
  const agentConfig = useAgentConfig(info.agent)
  /** Global masking config; null until it loads. `ready` is what makes the
   *  chip usable at all (docs/requirements-pii-mask.md §5.2). */
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [picker, setPicker] = useState<'env' | 'client' | 'role' | null>(null)
  const [error, setError] = useState('')

  const wsData = tree.workspaces.find((w) => w.name === info.workspace)
  const envs = wsData?.envs ?? []
  const allRepos = wsData?.repos ?? []
  const deniedAgents = wsData?.deniedAgents ?? []
  const agentList = Object.entries(agents)
    .filter(([id]) => !deniedAgents.includes(id))
    .map(([id, a]) => ({ id, label: a.label, kind: a.kind }))

  const latest = useRef(info)
  latest.current = info
  const patch = (p: SessionDraftPatch): void => {
    window.gurt
      .sessionEditDraft(info.id, p)
      .catch((e: unknown) => setError(errorText(e)))
  }

  // A bare draft (App.tsx) names no agent up front — fill in the workspace's
  // default the first time one is offered, so the picker doesn't sit empty for
  // no reason. Never overrides an explicit pick, and never offers a denied one.
  useEffect(() => {
    if (info.agent || !wsData?.defaultAgent) return
    if (deniedAgents.includes(wsData.defaultAgent)) return
    patch({ agent: wsData.defaultAgent })
    // patch is a fresh closure every render; only the id it would set matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info.agent, wsData?.defaultAgent])

  // The workspace's default-on skills, seeded exactly once — `info.skills` is
  // absent only on a draft nobody has touched, so a user who turns them all off
  // gets `[]` and is not re-seeded (docs/requirements-skills.md §4.2). Seeded
  // here rather than at create time so the draft *shows* what it will mount
  // before Run is pressed. Names that no longer resolve come along and render
  // as error rows, which is the same thing the picker does for any other stale
  // selection.
  useEffect(() => {
    if (info.skills !== undefined || !wsData?.defaultSkills?.length) return
    patch({ skills: wsData.defaultSkills.map((name) => ({ name })) })
    // patch is a fresh closure every render; only the names it would set matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info.skills, wsData?.defaultSkills?.join('\u0000')])

  // Picking a (different) env re-seeds the session repo from that env's
  // default while the draft holds at most one — a hand-built list of several
  // is the user's, and an env pick never throws it away.
  const pickEnv = (name: string) => {
    // A proactive agent's template keeps its repos whatever env it runs on:
    // they are context it reads, not the clone an env is built from.
    if (role === 'proactive' || repos.length > 1) {
      patch({ env: name })
      setPicker(null)
      return
    }
    // The base image claims no repo — it exists for whatever repo is picked, a
    // freshly created one most of all — so picking it keeps the selection.
    if (name === BASE_ENV_NAME) {
      patch({ env: name })
      setPicker(null)
      return
    }
    const def = envs.find((e) => e.name === name)?.repo
    // The repo it replaces hands over its mode, so swapping the env of a
    // `write` draft keeps it writable.
    const [prev] = repos
    patch({
      env: name,
      repos: def ? [def] : [],
      ...(def && prev ? { repoModes: { [def]: repoMode(info, prev) } } : {})
    })
    setPicker(null)
  }

  // The role decides the tool set alone — it never touches the repos, their
  // modes or the env (docs/requirements-repo-mounts.md §4).
  const pickRole = (next: SessionRole) => {
    patch({ role: next })
    setPicker(null)
  }

  // Always multi-select: any session may hold any number of repos. A new pick
  // takes the default mode; the host fills it in.
  // Add and remove, not a toggle: both are idempotent, so a second click on
  // × before the snapshot lands cannot put the repo back.
  const setRepoPicked = (name: string, picked: boolean): void => {
    if (repos.includes(name) === picked) return
    patch({ repos: picked ? [...repos, name] : repos.filter((n) => n !== name) })
  }
  const setMode = (name: string, mode: RepoMode) => patch({ repoModes: { [name]: mode } })
  const repoGap = missingRepoReason(info)

  // A new local repo, made right here and picked at once — and, being new, it
  // has no env, so a draft with no env yet gets the base image. It is a workspace repo from then
  // on, offered to every later session like any other.
  // Resolves to whether it worked, so the field keeps the typed name on failure.
  // Resolves to whether the new repo ended up picked, so the field keeps the
  // typed name when it did not.
  const createRepo = async (typed: string): Promise<boolean> => {
    const name = typed.trim()
    if (!name) return false
    try {
      const created = await window.gurt.createLocalRepo(info.workspace, name)
      const now = latest.current
      await window.gurt.sessionEditDraft(info.id, {
        repos: now.repos.includes(created.name) ? now.repos : [...now.repos, created.name],
        ...(now.env ? {} : { env: BASE_ENV_NAME })
      })
      return true
    } catch (e) {
      setError(errorText(e))
      return false
    }
  }

  const mcpMode = (id: string): McpMode | undefined => mcp.find((m) => m.id === id)?.mode
  const setMcpMode = (id: string, mode: McpMode | null): void => {
    patch({
      mcp:
        mode == null
          ? mcp.filter((m) => m.id !== id)
          : mcp.some((m) => m.id === id)
            ? mcp.map((m) => (m.id === id ? { id, mode } : m))
            : [...mcp, { id, mode }]
    })
  }

  // The `mcpHasModes` rule again: gurt does not claim what it cannot deliver.
  // A kind whose pinned CLI reads no skills directory (`AgentManifest.skillsDir` is
  // null, agents.ts) gets a plain statement instead of pickers. The stored
  // selection is left exactly as it is — absent/[] semantics included — so
  // switching to a supporting agent and back loses nothing.
  const draftAgentDef = agentDef(agentKind(agents, info.agent) ?? '')
  const skillsUnsupported = !!draftAgentDef && draftAgentDef.skillsDir === null
  // ACP v2 (preview) is offered only for a kind whose pinned adapter serves it
  // (`AgentManifest.acpV2`). The pick is saved like any other draft setting
  // and read at the start: the session asks its adapter for v2 (and carries
  // on in v1, saying so in the chat, if the adapter refuses).
  const acpV2Supported = !!draftAgentDef?.acpV2
  const acpV2 = info.acpVersion === 2
  // v2 has no client file/terminal methods, so masking cannot reach the
  // agent's own file reads and commands there (docs/requirements-pii-mask.md
  // §9): only the chat is masked. Said where the pick is made.
  const piiStatus = usePiiStatus(info.id)
  const maskingOn = !!piiStatus?.settings.backend

  const setSkill = (name: string, on: boolean): void =>
    patch({
      skills: on
        ? skills.some((k) => k.name === name)
          ? skills
          : [...skills, { name }]
        : skills.filter((k) => k.name !== name)
    })

  // Only the option picked: main lays it over the stored ones (`configPicks`).
  // The whole set as this pane last read it would undo a pick made just
  // before whose refresh has not arrived yet (model, then effort, quickly).
  const setConfig = (opt: SessionConfigOption, value: string | boolean) =>
    patch({ configPicks: { [opt.id]: value } })
  const cfgOptions = (agentConfig?.configOptions ?? []).filter((o) => o.category !== 'mode')

  // MODEL/EFFORT are pulled out of `cfgOptions` into the always-visible
  // BEHAVIOR section below; whatever else an agent reports (rare) stays in
  // the collapsed panel with MCP and the rest.
  const behaviorOptions = cfgOptions.filter((o) => o.category === 'model' || o.category === 'thought_level')
  const advancedOptions = cfgOptions.filter((o) => o.category !== 'model' && o.category !== 'thought_level')
  const configBlock = (opt: SessionConfigOption): ReactNode => (
    <OptionBlock
      key={opt.id}
      opt={opt}
      values={configValues}
      kind={agentKind(agents, info.agent)}
      onPick={setConfig}
    />
  )

  // --- presets (shared/presets.ts): everything but env and repos ---
  const roleFixed = !USER_SESSION_ROLES.includes(role)
  const chatCurrent: ChatPresetValues = {
    role,
    ...(info.agent ? { agent: info.agent } : {}),
    configValues,
    autoAllow,
    network,
    mcp,
    skills,
    acpVersion: acpV2 ? 2 : 1
  }
  // A new draft's own values: what App.tsx creates it with, the workspace's
  // default client and skills, the Reset button's tool and network settings.
  const defaultAgent =
    wsData?.defaultAgent && !deniedAgents.includes(wsData.defaultAgent) ? wsData.defaultAgent : undefined
  const chatDefault: ChatPresetValues = {
    role: 'executor',
    ...(defaultAgent ? { agent: defaultAgent } : {}),
    configValues: {},
    autoAllow: true,
    network: { internal: true },
    mcp: [],
    skills: (wsData?.defaultSkills ?? []).map((name) => ({ name })),
    acpVersion: 1
  }
  const chatBlocked = (v: ChatPresetValues): string | undefined => {
    if (!v.agent || !Object.keys(agents).length) return undefined
    if (!agents[v.agent]) return `Its client "${v.agent}" is no longer configured`
    if (deniedAgents.includes(v.agent)) return `Its client ${agentName(agents, v.agent)} is denied in this workspace`
    return undefined
  }
  // The effects above fill in the workspace's default client and skills right
  // after a new draft first renders: compared before that, nothing would match.
  const chatReady = (!!info.agent || !defaultAgent) && (info.skills !== undefined || !wsData?.defaultSkills?.length)
  // Only what changes: the role it already has is not sent again.
  const applyChat = ({ role: next, ...v }: ChatPresetValues): Promise<void> =>
    window.gurt.sessionEditDraft(info.id, next === undefined || next === role ? v : { ...v, role: next })
  const draftKind = agentKind(agents, info.agent)
  const optionText = (opt: SessionConfigOption): string => {
    const value = agentOptionView(draftKind).activeValue({ ...opt, currentValue: pickerValue(opt, configValues) })
    if (typeof value === 'boolean') return `${opt.name.toLowerCase()} ${value ? 'on' : 'off'}`
    return opt.options?.find((o) => o.value === value)?.name ?? value
  }
  const chatSummary = [
    role,
    info.agent ? agentName(agents, info.agent) : 'no client',
    ...behaviorOptions.map(optionText),
    autoAllow ? 'auto' : 'manual',
    network.internal ? 'internal' : 'open',
    mcp.length ? `${mcp.length} MCP` : null,
    skills.length ? `${skills.length} ${skills.length === 1 ? 'skill' : 'skills'}` : null
  ]
    .filter((x): x is string => !!x)
    .join(' · ')

  return (
    <div className="ns-body">
      {/* Presets on top (shared/presets.ts); env and repos stay out of the
          fold — they are the task's, never a preset's. Under the fold the
          fields packed three-up, each explained behind its label's info dot
          rather than a note row. */}
      <PresetPanel
        ws={info.workspace}
        kind="chat"
        presets={wsData?.presets?.chat ?? []}
        builtin={chatDefault}
        current={chatCurrent}
        skip={roleFixed ? ['role'] : []}
        blocked={chatBlocked}
        onApply={applyChat}
        summary={chatSummary}
        ready={chatReady}
        between={
          <div className="cfg-grid">
            <div className="cfg-cell">
              <div className="seclabel-row">
                <span className="seclabel">ENVIRONMENT</span>
              </div>
              <PickRow
                open={picker === 'env'}
                onToggle={() => setPicker(picker === 'env' ? null : 'env')}
                onClose={() => setPicker(null)}
                menu={
                  <>
                    {/* The base image: always startable, runs any repo — a new one
                        with no env of its own included. */}
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={info.env === BASE_ENV_NAME}
                      tabIndex={-1}
                      className={`menu-item ${info.env === BASE_ENV_NAME ? 'active' : ''}`}
                      title="The base image (Settings → Environments)"
                      onMouseDown={keepFocus}
                      onClick={() => pickEnv(BASE_ENV_NAME)}
                    >
                      <Icon name="box" size={13} className="dim icon-fixed" />
                      {BASE_ENV_NAME}
                      <span className="menu-meta mono">base image</span>
                    </button>
                    {envs.length ? (
                      envs.map((e) => (
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={e.name === info.env}
                          tabIndex={-1}
                          key={e.name}
                          className={`menu-item ${e.name === info.env ? 'active' : ''}`}
                          onMouseDown={keepFocus}
                          onClick={() => pickEnv(e.name)}
                        >
                          <Icon name="box" size={13} className="dim icon-fixed" />
                          {e.name}
                          {e.repo && <span className="menu-meta mono">{e.repo}</span>}
                        </button>
                      ))
                    ) : null}
                  </>
                }
              >
                <Icon name="box" size={14} className="dim icon-fixed" />
                <span className="pick-value strong">{info.env || 'pick an environment'}</span>
                <span className="spacer" />
              </PickRow>
            </div>

            {/* session repositories — seeded from the env's default, changeable
                here, any number of them, each with its own mount mode
                (docs/requirements-repo-mounts.md §6). A repo goes by its name
                alone; its url is the tooltip. What blocks Run/Queue is said first
                behind the info dot, which turns yellow — not as a line under the
                field. Same field as MCP and skills — only what an item is differs. */}
            <PickerField
              label="REPOSITORIES"
              info="each repository is mounted the way its row says: write — read-write, holds the clone exclusively; read with a lock — read-only, the tree does not move while this session runs; read — read-only, blocks nobody"
              note={
                repoGap
                  ? {
                      text: repos.length
                        ? 'no repository mounted for write — an executor cannot Run/Queue until one is'
                        : 'no repository — Run/Queue disabled until you pick one',
                      tone: 'warn'
                    }
                  : role === 'proactive'
                    ? { text: 'optional — repos are read-only context for each run' }
                    : undefined
              }
              icon="branch"
              placeholder={repos.length ? 'add another repository' : 'pick a repository'}
              items={allRepos.map((r) => ({
                id: r.name,
                label: r.name
              }))}
              selected={repos}
              onPick={(name) => setRepoPicked(name, true)}
              emptyText="No repositories yet — type a name to create a local one"
              create={{
                label: (name) => `new local repository "${name}"`,
                title:
                  'A repository kept by gurt on this machine — no forge needed; publish it later from Settings → Repos',
                onCreate: createRepo
              }}
              // One row per picked repo: its name, its mode, its remove. A
              // proactive run's repos are always read — the control says so
              // instead of offering a choice.
              renderSelected={(name) => {
                const cfg = allRepos.find((r) => r.name === name)
                const mode = repoMode(info, name)
                return (
                  <div className="repo-mode-row" key={name}>
                    <div className="repo-mode-head">
                      <Icon name="branch" size={11} className="faint icon-fixed" />
                      <span
                        className="repo-mode-name"
                        title={cfg ? (cfg.local ? 'Local repository' : shortRepoUrl(cfg.url)) : undefined}
                      >
                        {name}
                      </span>
                      <span className="spacer" />
                      <button
              type="button"
              className="chip-x"
              title="Remove"
              aria-label={`Remove ${name}`}
              onClick={() => setRepoPicked(name, false)}
            >
              ×
            </button>
                    </div>
                    <div className="repo-mode-seg" role="radiogroup" aria-label={`${name} mount mode`}>
                      {REPO_MODES.map((m) => (
                        <button
                          type="button"
                          key={m}
                          role="radio"
                          data-mode={m}
                          aria-checked={mode === m}
                          className={`chip-btn ${mode === m ? 'on' : ''}`}
                          title={REPO_MODE_INFO[m].hint}
                          disabled={roleForcesRead(role)}
                          onClick={() => mode !== m && setMode(name, m)}
                        >
                          {REPO_MODE_INFO[m].locked && <Icon name="lock" size={10} className="icon-fixed" />}
                          {REPO_MODE_INFO[m].label}
                        </button>
                      ))}
                    </div>
                  </div>
                )
              }}
            />

          </div>
        }
      >
        <div className="cfg-grid">
          <div className="cfg-cell">
            <div className="seclabel-row">
              <span className="seclabel">ROLE</span>
              <InfoDot text={ROLE_INFO[role].hint} />
            </div>
            {!USER_SESSION_ROLES.includes(role) ? (
              // A proactive agent's template is that role for good: the agent
              // exists to copy it into runs (docs/design-proactive-agents.md §2).
              <button type="button" className="pick-row" disabled aria-disabled="true">
                <Icon name={ROLE_INFO[role].icon} size={14} className="dim icon-fixed" />
                <span className="pick-value strong">{ROLE_INFO[role].label}</span>
                <span className="spacer" />
              </button>
            ) : (
            <PickRow
              open={picker === 'role'}
              onToggle={() => setPicker(picker === 'role' ? null : 'role')}
              onClose={() => setPicker(null)}
              menu={USER_SESSION_ROLES.map((r) => (
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={r === role}
                  tabIndex={-1}
                  key={r}
                  className={`menu-item ${r === role ? 'active' : ''}`}
                  title={ROLE_INFO[r].hint}
                  onMouseDown={keepFocus}
                  onClick={() => pickRole(r)}
                >
                  <Icon name={ROLE_INFO[r].icon} size={12} className="faint" />
                  {ROLE_INFO[r].label}
                </button>
              ))}
            >
              <Icon name={ROLE_INFO[role].icon} size={14} className="dim icon-fixed" />
              <span className="pick-value strong">{ROLE_INFO[role].label}</span>
              <span className="spacer" />
            </PickRow>
            )}
          </div>

          {/* agent — which client/harness runs the session */}
          <div className="cfg-cell">
            <div className="seclabel-row">
              <span className="seclabel">AGENT</span>
            </div>
            <PickRow
              open={picker === 'client'}
              onToggle={() => setPicker(picker === 'client' ? null : 'client')}
              onClose={() => setPicker(null)}
              menu={
                agentList.length ? (
                  agentList.map((a) => (
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={a.id === info.agent}
                      tabIndex={-1}
                      key={a.id}
                      className={`menu-item ${a.id === info.agent ? 'active' : ''}`}
                      onMouseDown={keepFocus}
                      onClick={() => {
                        patch({ agent: a.id })
                        setPicker(null)
                      }}
                    >
                      <Dot tone="green" size={7} />
                      <AgentIcon kind={a.kind} size={12} className="faint" />
                      {a.label}
                    </button>
                  ))
                ) : (
                  <div className="menu-empty">No clients — add one in Settings → Clients</div>
                )
              }
            >
              {info.agent ? (
                <>
                  <Dot tone="green" size={7} />
                  <span className="pick-value strong">
                    <AgentMark kind={agentKind(agents, info.agent)} name={agentName(agents, info.agent)} />
                  </span>
                </>
              ) : (
                <span className="pick-value faint">pick a client</span>
              )}
              <span className="spacer" />
            </PickRow>
          </div>

          <PickerField
            label="MCP"
            info="servers the agent may call. Picked means on, not picked means off. A built-in can be limited to read-only; a registry entry is all or nothing — gurt cannot tell which of an upstream's tools write."
            icon="plug"
            placeholder={mcp.length ? 'add another server' : 'pick an MCP server'}
            items={mcpOffered.map((e) => ({
              id: e.id,
              label: e.label
            }))}
            selected={mcp.map((m) => m.id)}
            onPick={(id) => setMcpMode(id, 'full')}
            emptyText="No MCP servers in this workspace — add one in Settings → MCP"
            renderSelected={(id) => {
              const entry = mcpOffered.find((e) => e.id === id)
              return (
                <McpSelectedRow
                  key={id}
                  id={id}
                  entry={entry}
                  mode={mcpMode(id)}
                  onChange={(mode) => setMcpMode(id, mode)}
                />
              )
            }}
          />

          <PickerField
            label="SKILLS"
            info="skill directories mounted for the agent. Picked means on, not picked means off. A skill in the repository's own .claude/skills is the repo's and is not listed here."
            icon="sliders"
            placeholder={
              skillsUnsupported
                ? 'not supported by this agent'
                : skills.length
                  ? 'add another skill'
                  : 'pick a skill'
            }
            items={skillsOffered.map((e) => ({
              id: e.name,
              label: e.name
            }))}
            selected={skills.map((k) => k.name)}
            onPick={(name) => setSkill(name, true)}
            emptyText="No skills in this workspace — add one in Settings → Skills"
            disabled={skillsUnsupported}
            renderSelected={(name) => (
              <SkillSelectedRow
                key={name}
                name={name}
                entry={skillsOffered.find((e) => e.name === name)}
                onRemove={() => setSkill(name, false)}
              />
            )}
            footer={
              skillsUnsupported ? (
                <div className="hc-note">
                  {draftAgentDef?.label} does not support skills — nothing would be mounted.
                  {skills.length ? ' Your selection is kept and applies if you pick an agent that does.' : ''}
                </div>
              ) : null
            }
          />
        </div>

        {/* behavior — the fields changed most often (model/effort) plus the
            auto/manual safety toggle, always visible rather than a click away.
            No "BEHAVIOR" umbrella label: it rendered identically to the block
            labels under it and read as noise, and MODEL/EFFORT/MODE say enough
            on their own. */}
        <div className="ns-section">
          {behaviorOptions.map(configBlock)}
          <div className="hc-block">
            <div className="seclabel-row">
              <span className="seclabel">MODE</span>
              <InfoDot text="auto lets the agent's tool calls run without asking; manual stops to confirm each one." />
            </div>
            <div className="chip-row">
              <button
                className={`chip-btn ${autoAllow ? 'on' : ''}`}
                onClick={() => patch({ autoAllow: true })}
                title="Allow tool calls automatically"
              >
                auto
              </button>
              <button
                className={`chip-btn ${!autoAllow ? 'on' : ''}`}
                onClick={() => patch({ autoAllow: false })}
                title="Confirm each tool call"
              >
                manual
              </button>
            </div>
          </div>
        </div>

        {/* network — a capability boundary like MODE, not tuning, so it stays
            out of the collapsed panel. (Same umbrella-label removal as above:
            "PERMISSIONS" duplicated the block labels' style for no information.) */}
        <div className="ns-section">
          <NetworkPicker network={network} onChange={(next) => patch({ network: next })} />
        </div>


        {/* advanced — everything left: rare agent-reported options and
            reset. Same fold shape as the network
            section above — an inline subfold label, not a full-width button —
            and the opened content sits flat in the section, no card around it. */}
        <div className="ns-section">
          <div className="hc-block">
            <div className="seclabel-row">
              <button type="button" className="subfold" onClick={() => setAdvancedOpen((o) => !o)}>
                <Icon
                  name="chevron"
                  size={11}
                  className={`icon-fixed ${advancedOpen ? '' : 'chev-closed'}`}
                />
                advanced
              </button>
            </div>
          </div>
          {advancedOpen && (
            <>
              {advancedOptions.map(configBlock)}
              <div className="hc-block">
                <div className="seclabel-row">
                  <span className="seclabel">ACP V2 (PREVIEW)</span>
                  <InfoDot text="speak the preview version 2 of the Agent Client Protocol with this session's agent. Fixed once the session starts." />
                </div>
                <div className="chip-row">
                  <button
                    type="button"
                    className={`chip-btn ${acpV2 ? 'on' : ''}`}
                    disabled={!acpV2Supported}
                    onClick={() => patch({ acpVersion: 2 })}
                  >
                    on
                  </button>
                  <button
                    type="button"
                    className={`chip-btn ${!acpV2 ? 'on' : ''}`}
                    disabled={!acpV2Supported}
                    onClick={() => patch({ acpVersion: 1 })}
                  >
                    off
                  </button>
                </div>
                {!acpV2Supported && (
                  <div className="hc-note">
                    {draftAgentDef
                      ? `${draftAgentDef.label}'s adapter does not support ACP v2 yet.`
                      : 'Pick an agent first.'}
                  </div>
                )}
                {acpV2Supported && acpV2 && maskingOn && (
                  <div className="hc-note">{V2_MASKING_NOTE}</div>
                )}
              </div>
              <div className="hc-foot">
                <span className="spacer" />
                <button
                  className="btn btn-sm"
                  onClick={() =>
                    patch({ autoAllow: true, mcp: [], skills: [], network: { internal: true } })
                  }
                >
                  Reset
                </button>
              </div>
            </>
          )}
        </div>

      </PresetPanel>

      {error && <div className="error">{error}</div>}
    </div>
  )
}

/** A started session's repos, editable between turns
 *  (docs/requirements-live-session-config.md §5, §8). Edits are staged and
 *  applied together: Apply stops the session, and the next message recreates
 *  its container with the new mounts. What cannot be picked is shown disabled
 *  with its reason — never hidden. Staged edits belong to this session only
 *  (the caller keys the component by session id). */
function LiveRepos({ snapshot }: { snapshot: SessionSnapshot }) {
  const { info } = snapshot
  const [opts, setOpts] = useState<LiveRepoOptions | null>(null)
  const [staged, setStaged] = useState<{ repos: string[]; modes: Record<string, RepoMode> } | null>(null)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState('')
  const hintBase = useId()
  const current = { repos: info.repos, modes: Object.fromEntries(info.repos.map((r) => [r, repoMode(info, r)])) }
  const shown = staged ?? current
  // What the options depend on that the snapshot shows: the record, and
  // whether a turn runs. Other sessions take and release clones on their own,
  // so the options are also refreshed on a timer.
  const liveKey = `${info.repos.join(',')}|${JSON.stringify(current.modes)}|${info.container?.status ?? ''}|${snapshot.busy}|${snapshot.pending?.length ?? 0}`
  useEffect(() => {
    let live = true
    const load = () =>
      void window.gurt.sessionLiveRepoOptions(info.id).then((o) => { if (live) setOpts(o) }, () => undefined)
    load()
    const timer = setInterval(load, 5000)
    return () => { live = false; clearInterval(timer) }
  }, [info.id, liveKey])
  const optFor = (repo: string) => opts?.repos.find((r) => r.repo === repo)
  const unavailable = opts?.unavailable
  const locked = !opts || !!unavailable || applying || opts.applying
  const readonlyOf = (m: { repos: string[]; modes: Record<string, RepoMode> }) =>
    m.repos.filter((r) => m.modes[r] !== 'write').join(',')
  const changed = !!staged && (staged.repos.join(',') !== current.repos.join(',') ||
    staged.repos.some((r) => staged.modes[r] !== current.modes[r]))
  const recreates = !!staged && (staged.repos.join(',') !== current.repos.join(',') || readonlyOf(staged) !== readonlyOf(current))
  const edit = (next: { repos: string[]; modes: Record<string, RepoMode> }) => {
    setError('')
    setStaged(next)
  }
  const apply = async () => {
    if (!staged) return
    setApplying(true)
    setError('')
    try {
      await window.gurt.sessionSetLiveRepos(info.id, staged.repos, staged.modes)
      setStaged(null)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setApplying(false)
    }
  }
  const others = (opts?.repos ?? []).filter((r) => !shown.repos.includes(r.repo))
  return (
    <div className="cfg-live-repos">
      <div className="seclabel-row">
        <span className="seclabel">REPOSITORIES</span>
        <InfoDot text="write — read-write, holds the clone exclusively; read with a lock — read-only, the tree does not move while this session runs; read — read-only, blocks nobody. Changes apply between turns." />
      </div>
      {unavailable && <div className="hc-note">{unavailable}</div>}
      {(applying || opts?.applying) && <div className="hc-note" role="status">Applying…</div>}
      {shown.repos.map((name) => {
        const o = optFor(name)
        const fresh = !current.repos.includes(name)
        const mode = shown.modes[name] ?? 'read-locked'
        // Judged against the record, not the staged list: a repo staged for
        // adding can always be taken out again.
        const removeHint = fresh ? undefined : o?.blocked
        const hintId = `${hintBase}-${name}`
        const modeHints = REPO_MODES.filter((m) => m !== mode && o?.modes[m]).map((m) => `${REPO_MODE_INFO[m].label}: ${o!.modes[m]}`)
        return (
          <div className="repo-mode-row" key={name}>
            <div className="repo-mode-head">
              <Icon name="branch" size={11} className="faint icon-fixed" />
              <span className="repo-mode-name">{name}</span>
              <span className="spacer" />
              <button
                type="button"
                className="chip-x"
                title={removeHint ?? 'Remove'}
                aria-label={`Remove ${name}`}
                aria-describedby={removeHint ? hintId : undefined}
                disabled={locked || !!removeHint}
                onClick={() => {
                  const { [name]: _drop, ...modes } = shown.modes
                  edit({ repos: shown.repos.filter((r) => r !== name), modes })
                }}
              >
                ×
              </button>
            </div>
            <div className="repo-mode-seg" role="radiogroup" aria-label={`${name} mount mode`}>
              {REPO_MODES.map((m) => {
                const reason = m === mode ? undefined : o?.modes[m]
                return (
                  <button
                    type="button"
                    key={m}
                    role="radio"
                    data-mode={m}
                    aria-checked={mode === m}
                    aria-describedby={reason ? hintId : undefined}
                    className={`chip-btn ${mode === m ? 'on' : ''}`}
                    title={reason ?? REPO_MODE_INFO[m].hint}
                    disabled={locked || !!reason}
                    onClick={() => mode !== m && edit({ repos: shown.repos, modes: { ...shown.modes, [name]: m } })}
                  >
                    {REPO_MODE_INFO[m].locked && <Icon name="lock" size={10} className="icon-fixed" />}
                    {REPO_MODE_INFO[m].label}
                  </button>
                )
              })}
            </div>
            {(removeHint || modeHints.length > 0) && !unavailable && (
              <small className="hc-note" id={hintId}>{[removeHint, ...modeHints].filter(Boolean).join(' · ')}</small>
            )}
          </div>
        )
      })}
      {others.map((o) => {
        const hintId = `${hintBase}-add-${o.repo}`
        return (
          <div className="chat-control-row" key={o.repo}>
            <span>
              {o.repo}
              {o.blocked && !unavailable && <small id={hintId}>{o.blocked}</small>}
            </span>
            <button
              type="button"
              className="chip-btn"
              disabled={locked || !!o.blocked}
              aria-describedby={o.blocked && !unavailable ? hintId : undefined}
              aria-label={`Add ${o.repo}`}
              onClick={() => edit({ repos: [...shown.repos, o.repo], modes: { ...shown.modes, [o.repo]: 'read-locked' } })}
            >
              Add
            </button>
          </div>
        )
      })}
      {error && <div className="chat-control-error" role="alert">{error}</div>}
      {changed && (
        <div className="cfg-queued">
          <span className="hc-note">
            {recreates
              ? 'Stops the session now; the container is recreated with the next message — packages installed outside the repositories are lost.'
              : 'Stops the session now; the container restarts with the next message.'}
          </span>
          <button type="button" className="btn btn-sm" disabled={locked} onClick={() => void apply()}>
            Apply
          </button>
          <button type="button" className="btn btn-sm" disabled={applying} onClick={() => { setError(''); setStaged(null) }}>
            Cancel
          </button>
        </div>
      )}
    </div>
  )
}

/** Read-only once a session has queued or started — see `SessionDraftPatch`
 *  (main only accepts an edit while `state === 'draft'`). A started session
 *  still accepts a handful of live knobs through ACP itself (model, effort,
 *  mode), shown editable below the frozen summary. */
function LiveConfig({ snapshot }: { snapshot: SessionSnapshot }) {
  const { info } = snapshot
  const agents = useAgents()
  const mcpOffered = useMcpEntries(info.workspace)
  const skillsOffered = useSkillEntries(info.workspace)
  const mcp = resolveMcpSelection(info.mcp, mcpOffered)
  const skills = resolveSkillSelection(info.skills, skillsOffered)
  // Same honesty as the draft picker: a kind whose pinned CLI reads no skills
  // directory got no mount (containers.ts), so its selection must not appear
  // as active tags — the note below says what happened to it instead.
  const liveAgentDef = agentDef(agentKind(agents, info.agent) ?? '')
  const skillsUnsupported = !!liveAgentDef && liveAgentDef.skillsDir === null
  // The draft page's ACP v2 masking note, for a session that does speak v2
  // (negotiated, not just picked): masking may have been turned on since.
  const piiStatus = usePiiStatus(info.id)
  const v2Unmasked = snapshot.acpSessionVersion === 2 && !!piiStatus?.settings.backend
  return (
    <div className="ns-body">
      <div className="draft-settings">
        <RoleTag role={sessionRole(info)} />
        {info.env ? <EnvTag name={info.env} /> : <span className="tag">no env</span>}
        {info.repos.length ? (
          info.repos.map((r) => <RepoTag key={r} name={r} />)
        ) : (
          <RepoTag name="no repo" />
        )}
        {info.agent ? (
          <AgentTag kind={agentKind(agents, info.agent)} name={agentName(agents, info.agent)} />
        ) : (
          <span className="tag">no agent</span>
        )}
        <span className="tag">{info.autoAllow === false ? 'manual' : 'auto'}</span>
        {mcp.map((r) => (
          <McpTag key={r.selection.id} {...r} />
        ))}
        {/* Read-only, like everything else here, and for a reason of its own:
            the files are already bind-mounted into a running container, so
            there is nothing a picker could change (docs/requirements-skills.md
            §2). Not rendered at all for an agent that cannot see them — a tag
            here says "mounted", and for that kind nothing was. */}
        {!skillsUnsupported &&
          skills.map((r) => <SkillTag key={r.selection.name} {...r} />)}
        <NetTag network={info.network} />
        <InfoDot text="role, environment, skills and network are fixed once a session leaves draft — duplicate it to change them and start over. Repositories change below, MCP servers in the chat header." />
      </div>
      {skillsUnsupported && skills.length > 0 && (
        <div className="hc-note">
          {liveAgentDef?.label} does not support skills — the {skills.length} selected{' '}
          {skills.length === 1 ? 'skill was' : 'skills were'} not mounted
        </div>
      )}
      {v2Unmasked && <div className="hc-note">{V2_MASKING_NOTE}</div>}
      {/* A queued session has not started yet: everything here is still a
          draft's, one step away — taking it off the queue makes it editable
          in place (the pane follows the state, see main's `session.state`). */}
      {info.state === 'queued' && (
        <div className="cfg-queued">
          <span className="hc-note">Queued — the settings are locked while it waits for its start.</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={run(() => window.gurt.sessionCancelQueue(info.id).catch((e: unknown) => alertDialog(errorText(e))))}
          >
            Back to draft to edit
          </button>
        </div>
      )}
      {info.state === 'started' && <LiveRepos key={info.id} snapshot={snapshot} />}
      {info.state === 'started' && (
        <LiveHarness
          sessionId={info.id}
          agentKind={agentKind(agents, info.agent)}
          modes={snapshot.modes}
          modeless={snapshot.modeless}
          configOptions={snapshot.configOptions ?? []}
          configValues={info.configValues}
        />
      )}
    </div>
  )
}

/** The live model/effort/mode chips a started session still accepts, via the
 *  same ACP calls the composer's gear popup makes (Chat.tsx) — surfaced here
 *  too now that the config tab is where a session's settings live. */
function LiveHarness({
  sessionId,
  agentKind: kind,
  modes,
  modeless,
  configOptions,
  configValues
}: {
  sessionId: string
  agentKind?: string | undefined
  modes?: SessionModes | undefined
  /** No modes (ACP v2): the mode-like config option is shown with the others. */
  modeless?: boolean | undefined
  configOptions: SessionConfigOption[]
  /** The session's own picks — layered over an agent that never echoes a
   *  choice back, exactly as the composer's gear popup does (`withPickedValues`). */
  configValues?: Record<string, string | boolean> | undefined
}) {
  const setMode = (id: string) =>
    window.gurt.sessionSetMode(sessionId, id).catch((e: unknown) => alertDialog(errorText(e)))
  const setConfig = (opt: SessionConfigOption, value: string | boolean) =>
    window.gurt.sessionSetConfigOption(sessionId, opt.id, value).catch((e: unknown) => alertDialog(errorText(e)))
  const cfg = withPickedValues(shownConfigOptions(configOptions, modeless, kind), configValues, kind)
  const view = agentOptionView(kind)
  const sectionTitle = (o: SessionConfigOption) =>
    o.category === 'model' ? 'MODEL' : o.category === 'thought_level' ? 'EFFORT' : o.name.toUpperCase()
  // Blanket bypass modes are hidden, same as the composer's gear popup
  // (Chat.tsx) — see `isBlanketMode`.
  const modeWords = agentVocabulary(kind).modes
  const liveModes = modes ? modes.availableModes.filter((m) => !isBlanketMode(m, modeWords)) : []
  if (cfg.length === 0 && liveModes.length === 0) return null

  return (
    <div className="hc-body">
      {cfg.map((opt) =>
        opt.type === 'select' ? (
          <div key={opt.id} className="hc-block">
            <span className="seclabel">{sectionTitle(opt)}</span>
            <div className="chip-row">
              {view.selectOptions(opt).map((o) => (
                <button
                  key={o.value}
                  type="button"
                  className={`chip-btn ${o.value === view.activeValue(opt) ? 'on' : ''}`}
                  title={o.description ?? undefined}
                  onClick={run(() => setConfig(opt, o.value))}
                >
                  {o.name}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div key={opt.id} className="hc-block">
            <span className="seclabel">{sectionTitle(opt)}</span>
            <div className="chip-row">
              <button
                type="button"
                className={`chip-btn ${opt.currentValue === true ? 'on' : ''}`}
                onClick={run(() => setConfig(opt, true))}
              >
                on
              </button>
              <button
                type="button"
                className={`chip-btn ${opt.currentValue === false ? 'on' : ''}`}
                onClick={run(() => setConfig(opt, false))}
              >
                off
              </button>
            </div>
          </div>
        )
      )}
      {liveModes.length > 0 && modes && (
        <div className="hc-block">
          <span className="seclabel">MODE</span>
          <div className="chip-row">
            {liveModes.map((m) => (
              <button
                key={m.id}
                type="button"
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
  )
}
