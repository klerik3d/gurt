import { useCallback, useEffect, useId, useRef, useState, type JSX } from 'react'
import {
  BASE_ENV_NAME,
  DEFAULT_BASE_IMAGE,
  type EnvConfig,
  type RepoConfig,
  type Tree
} from '../../../../shared/types'
import type { EnvImageStatus } from '../../../../shared/api'
import { formatEnvLines, parseEnvLines, validateEnvConfig } from '../../../../shared/envConfig'
import { keepFocus, useBusy, useOutsideClose } from '../../hooks'
import { confirmDialog } from '../../dialog'
import { Icon } from '../icons'
import { Modal } from '../Modal'
import { MenuPopup } from '../RowContextMenu'
import { run } from '../../async'
import { FieldProblem, problemAria, stripProtocol, useSaveCheck } from './shared'
import { errorText } from '../../errorText'

// ---- Environments (#4a) — the workspace's env definitions ----

export function EnvironmentsSection({ tree, ws }: { tree: Tree | null; ws: string | null }) {
  const [editing, setEditing] = useState<EnvConfig | null>(null)
  const [adding, setAdding] = useState(false)
  const [operatorError, setOperatorError] = useState('')
  const [baseImage, setBaseImage] = useState(DEFAULT_BASE_IMAGE)
  const baseImageLabelId = useId()
  const [baseDraft, setBaseDraft] = useState(DEFAULT_BASE_IMAGE)
  const [statuses, setStatuses] = useState<Record<string, EnvImageStatus>>({})
  const [building, setBuilding] = useState<Set<string>>(new Set())
  const [buildLogs, setBuildLogs] = useState<Record<string, string[]>>({})
  const [buildErrors, setBuildErrors] = useState<Record<string, string>>({})
  const wsData = tree?.workspaces.find((w) => w.name === ws)
  const envs = wsData?.envs ?? []
  const repos = wsData?.repos ?? []

  useEffect(() => {
    void window.gurt.getBaseImage().then((v) => {
      setBaseImage(v)
      setBaseDraft(v)
    })
  }, [])

  const setDefault = (env: string | undefined): Promise<void> =>
    window.gurt
      .setDefaultEnv(ws ?? '', env)
      .then(() => setOperatorError(''))
      .catch((e: unknown) => setOperatorError(errorText(e)))

  // These maps are keyed by env *name*, which is only unique within one
  // workspace — switching workspaces must drop them, and a reply that raced
  // the switch must not land under the new workspace's same-named env.
  const wsRef = useRef(ws)
  useEffect(() => {
    wsRef.current = ws
    setStatuses({})
    setBuildLogs({})
    setBuildErrors({})
  }, [ws])

  // Memoized on `ws` alone — the only thing it closes over — so the effect
  // below can name it as a dependency instead of suppressing it.
  const loadStatus = useCallback(
    (env: string) => {
      if (!ws) return
      window.gurt
        .envImageStatus(ws, env)
        .then((s) => {
          if (wsRef.current === ws) setStatuses((prev) => ({ ...prev, [env]: s }))
        })
        .catch(() => {})
    },
    [ws]
  )

  // Badges load lazily when the section opens; refreshed per-env after a build.
  // `envNames` is a joined string, not the array: the env list is rebuilt on
  // every render, and only its *contents* should re-trigger the load.
  const envNames = envs.map((e) => e.name).join('\n')
  useEffect(() => {
    for (const name of envNames ? envNames.split('\n') : []) loadStatus(name)
  }, [envNames, loadStatus])

  // Build-log tail: main streams `provision.log` with key `env-build:<ws>/<env>`.
  useEffect(() => {
    if (!ws) return
    const prefix = `env-build:${ws}/`
    return window.gurt.onProvisionLog(({ key, line }) => {
      if (!key.startsWith(prefix)) return
      const env = key.slice(prefix.length)
      setBuildLogs((prev) => ({ ...prev, [env]: [...(prev[env] ?? []).slice(-20), line] }))
    })
  }, [ws])

  const build = async (env: string) => {
    if (!ws) return
    setBuilding((prev) => new Set(prev).add(env))
    setBuildLogs((prev) => ({ ...prev, [env]: [] }))
    setBuildErrors((prev) => ({ ...prev, [env]: '' }))
    try {
      await window.gurt.envBuildImage(ws, env)
      setBuildLogs((prev) => ({ ...prev, [env]: [] }))
    } catch (e) {
      setBuildErrors((prev) => ({
        ...prev,
        [env]: errorText(e)
      }))
    } finally {
      setBuilding((prev) => {
        const next = new Set(prev)
        next.delete(env)
        return next
      })
      loadStatus(env)
    }
  }

  return (
    <>
      <div className="set-head">
        <div className="set-title-wrap">
          <span className="set-title">Environments</span>
          <span className="set-count mono">
            {envs.length} env{envs.length === 1 ? '' : 's'}
            {ws ? ` · ${ws}` : ''}
          </span>
        </div>
        <span className="spacer" />
        <button className="btn btn-primary" disabled={!ws} onClick={() => setAdding(true)}>
          + New environment
        </button>
      </div>
      <div className="set-list">
        {/* The base image: one app-level setting, the default of every new
            session. Not editable per workspace; replace it here. */}
        <div className="set-row" title="The image new sessions run on unless an env is picked">
          <span className="set-row-label" id={baseImageLabelId}>{BASE_ENV_NAME}</span>
          <input
            aria-labelledby={baseImageLabelId}
            className="input mono grow"
            value={baseDraft}
            spellCheck={false}
            onChange={(ev) => setBaseDraft(ev.target.value)}
            placeholder={DEFAULT_BASE_IMAGE}
          />
          <button
            className="btn-link"
            disabled={baseDraft.trim() === baseImage}
            onClick={() =>
              void window.gurt
                .setBaseImage(baseDraft)
                .then(() => window.gurt.getBaseImage())
                .then((v) => {
                  setBaseImage(v)
                  setBaseDraft(v)
                  setOperatorError('')
                })
                .catch((e: unknown) => setOperatorError(errorText(e)))
            }
          >
            save
          </button>
          {baseImage !== DEFAULT_BASE_IMAGE && (
            <button
              className="btn-link"
              onClick={() =>
                void window.gurt
                  .setBaseImage(undefined)
                  .then(() => {
                    setBaseImage(DEFAULT_BASE_IMAGE)
                    setBaseDraft(DEFAULT_BASE_IMAGE)
                  })
                  .catch((e: unknown) =>
                    setOperatorError(errorText(e))
                  )
              }
            >
              reset
            </button>
          )}
          {!wsData?.defaultEnv && <span className="tag tag-green">default</span>}
          {wsData?.defaultEnv && ws && (
            <button
              className="btn-link"
              onClick={() => void setDefault(undefined)}
            >
              make default
            </button>
          )}
        </div>
        {operatorError && <div className="error">{operatorError}</div>}
        {envs.map((e) => {
          const st = statuses[e.name]
          const isBuilding = building.has(e.name)
          const tail = buildLogs[e.name] ?? []
          const buildError = buildErrors[e.name]
          return (
            <div key={e.name}>
              <div className="set-row">
                <span className="set-row-label">{e.name}</span>
                <span className="set-row-url mono">
                  {e.repo ? e.repo : 'no default repo'}
                  {e.dockerfile
                    ? ` · Dockerfile${e.dockerfilePath ? `: ${e.dockerfilePath}` : ''}`
                    : e.image
                      ? ` · ${e.image}`
                      : ''}
                </span>
                {st?.state === 'exists' && (
                  <span className="tag tag-green">image ✓ {st.tag}</span>
                )}
                {st?.state === 'missing' && <span className="tag tag-red">image ✗ {st.tag}</span>}
                {st?.state === 'no-repo' && (
                  <span className="env-image-hint mono">no repo to build from</span>
                )}
                {st?.state === 'invalid' && (
                  <span className="env-image-hint mono">invalid config</span>
                )}
                {(st?.state === 'missing' || st?.state === 'exists') &&
                  (isBuilding ? (
                    <span className="env-building mono">building…</span>
                  ) : (
                    <button className="btn-link" onClick={() => void build(e.name)}>
                      build
                    </button>
                  ))}
                {wsData?.defaultEnv === e.name ? (
                  <span className="tag tag-green">default</span>
                ) : (
                  <button className="btn-link" onClick={() => void setDefault(e.name)}>
                    make default
                  </button>
                )}
                <button className="btn-link" onClick={() => setEditing(e)}>
                  edit
                </button>
              </div>
              {(isBuilding || buildError) && (tail.length > 0 || buildError) && (
                <div className="env-build-log mono">
                  {tail.slice(-5).map((l, i) => (
                    <div key={i}>{l}</div>
                  ))}
                  {buildError && <div className="error">{buildError}</div>}
                </div>
              )}
            </div>
          )
        })}
        {envs.length === 0 && (
          <div className="tp-dashed">No environments yet — add one to run sessions</div>
        )}
      </div>
      {(editing || adding) && ws && (
        <EnvModal
          key={editing?.name ?? '__new'}
          ws={ws}
          repos={repos}
          initial={editing ?? undefined}
          onClose={() => {
            setEditing(null)
            setAdding(false)
            // The config may have changed — recompute the badges.
            for (const e of envs) loadStatus(e.name)
          }}
        />
      )}
    </>
  )
}

// ---- Edit environment popup (#4b) — name, default repo, image or Dockerfile, scripts ----

export function EnvModal({
  ws,
  repos,
  initial,
  onClose
}: {
  ws: string
  repos: RepoConfig[]
  initial?: EnvConfig | undefined
  onClose: () => void
}) {
  const editing = !!initial
  const [name, setName] = useState(initial?.name ?? '')
  const [repo, setRepo] = useState<string | null>(initial?.repo ?? null)
  const [repoMenu, setRepoMenu] = useState(false)
  const [error, setError] = useState('')
  const [busy, during] = useBusy<'save' | 'delete'>()
  const repoRef = useRef<HTMLDivElement>(null)
  const repoBtnId = useId()
  useOutsideClose(repoMenu, repoRef, () => setRepoMenu(false))

  // The source: an image to run, or a Dockerfile gurt builds. Exactly one.
  const [source, setSource] = useState<'image' | 'dockerfile'>(
    initial?.dockerfile ? 'dockerfile' : 'image'
  )
  const [image, setImage] = useState(initial?.image ?? '')
  const dockerfileLabelId = useId()
  const buildArgsLabelId = useId()
  const envLabelId = useId()
  const setupLabelId = useId()
  const startLabelId = useId()
  const [dockerfile, setDockerfile] = useState(initial?.dockerfile ?? '')
  const [dockerfilePath, setDockerfilePath] = useState(initial?.dockerfilePath ?? '')
  const [buildContext, setBuildContext] = useState(initial?.build?.context ?? '')
  const [buildArgs, setBuildArgs] = useState(formatEnvLines(initial?.build?.args))
  const [buildTarget, setBuildTarget] = useState(initial?.build?.target ?? '')
  const [dockerfileCandidates, setDockerfileCandidates] = useState<
    { path: string; content: string }[] | null
  >(null)
  const [dockerfileMenu, setDockerfileMenu] = useState(false)
  const [detectingDockerfiles, setDetectingDockerfiles] = useState(false)
  const [dockerfileMsg, setDockerfileMsg] = useState('')
  const dockerfileRef = useRef<HTMLDivElement>(null)
  const dockerfileBtnId = useId()
  useOutsideClose(dockerfileMenu, dockerfileRef, () => setDockerfileMenu(false))

  const [envText, setEnvText] = useState(formatEnvLines(initial?.env))
  const [setup, setSetup] = useState(initial?.setup ?? '')
  const [start, setStart] = useState(initial?.start ?? '')

  const envVars = parseEnvLines(envText)
  // Build args are only saved with a Dockerfile, so with Image picked they are
  // neither checked nor kept: a hidden field must not block Save.
  const argVars = source === 'dockerfile' ? parseEnvLines(buildArgs) : { vars: {} }
  const build: NonNullable<EnvConfig['build']> = {
    ...(buildContext.trim() ? { context: buildContext.trim() } : {}),
    ...('vars' in argVars && Object.keys(argVars.vars).length ? { args: argVars.vars } : {}),
    ...(buildTarget.trim() ? { target: buildTarget.trim() } : {})
  }
  // Built by spread rather than by writing `undefined`: this is the record that
  // gets saved, and a key carrying nothing would be stored as one.
  const draft: EnvConfig = {
    name: name.trim(),
    ...(source === 'image'
      ? { image: image.trim() }
      : {
          dockerfile,
          ...(dockerfilePath ? { dockerfilePath } : {}),
          ...(Object.keys(build).length ? { build } : {})
        }),
    ...('vars' in envVars && Object.keys(envVars.vars).length ? { env: envVars.vars } : {}),
    ...(setup.trim() ? { setup } : {}),
    ...(start.trim() ? { start } : {}),
    ...(repo ? { repo } : {})
  }
  const cfgError =
    ('error' in envVars ? `environment: ${envVars.error}` : null) ??
    ('error' in argVars ? `build args: ${argVars.error}` : null) ??
    validateEnvConfig(draft)
  // The field the config error is about, so the message sits under that field,
  // which carries aria-invalid and points at it. Found by re-validating without
  // the suspect part, not by reading the message, so a reworded error still
  // lands on its field. The validator reports only its first problem, so a part
  // is at fault when taking it out changes the error — it need not make the
  // whole draft valid.
  const cfgField = ((): 'source' | 'context' | 'buildArgs' | 'env' | null => {
    if ('error' in envVars) return 'env'
    if ('error' in argVars) return 'buildArgs'
    if (cfgError === null) return null
    if (!(source === 'image' ? image : dockerfile).trim()) return 'source'
    const { context: _context, ...withoutContext } = build
    if (
      draft.build?.context !== undefined &&
      validateEnvConfig({ ...draft, build: withoutContext }) !== cfgError
    )
      return 'context'
    const { env: _env, ...withoutEnv } = draft
    if (validateEnvConfig(withoutEnv) !== cfgError) return 'env'
    return null
  })()
  // docs/design-forms.md: an empty required field is reported once Save was
  // tried; a problem with what a field holds shows as it is typed. The empty
  // source is the one config error that is about an empty field, so the
  // editor's own message takes its place.
  const check = useSaveCheck()
  const nameProblem = name.trim() ? null : 'Enter a name'
  // From the field itself, not from cfgField: an env parse error is reported
  // before the config check, and must not hide the empty source.
  const sourceProblem = (source === 'image' ? image : dockerfile).trim()
    ? null
    : source === 'image'
      ? 'Enter an image'
      : 'Enter a Dockerfile'
  const shown = {
    name: check.tried && nameProblem,
    source: check.tried && sourceProblem,
    context: cfgField === 'context' && cfgError,
    buildArgs: cfgField === 'buildArgs' && cfgError,
    env: cfgField === 'env' && cfgError
  }
  const formProblem = check.tried && cfgField === null && cfgError
  const problemId = useId()
  const pid = (field: keyof typeof shown) => `${problemId}-${field}`
  const cfgAria = (field: keyof typeof shown) => ({
    invalid: !!shown[field],
    describedBy: shown[field] ? pid(field) : undefined
  })
  const repoUrl = repo ? repos.find((r) => r.name === repo)?.url : undefined

  const detectDockerfiles = async () => {
    if (!repo) return
    setDockerfileMsg('')
    setDetectingDockerfiles(true)
    try {
      const found = await window.gurt.discoverDockerfiles(ws, repo)
      setDockerfileCandidates(found)
      const [single] = found
      if (found.length === 0) setDockerfileMsg('no Dockerfile found in repo')
      else if (single && found.length === 1) {
        setDockerfilePath(single.path)
        setDockerfile(single.content)
        setDockerfileMsg(`loaded ${single.path}`)
      } else {
        setDockerfileMsg(`${found.length} candidates — pick one below`)
      }
    } catch (e) {
      setDockerfileMsg(errorText(e))
    } finally {
      setDetectingDockerfiles(false)
    }
  }

  const save = () =>
    check.passes(nameProblem, sourceProblem, cfgError) &&
    during('save', async () => {
      setError('')
      try {
        await (editing ? window.gurt.updateEnv(ws, draft) : window.gurt.addEnv(ws, draft))
        onClose()
      } catch (e) {
        setError(errorText(e))
      }
    })

  const del = async () => {
    if (busy) return
    if (
      !(await confirmDialog(`Delete environment "${initial!.name}"?`, {
        title: 'Delete environment',
        confirmText: 'Delete',
        danger: true
      }))
    )
      return
    await during('delete', async () => {
      try {
        await window.gurt.removeEnv(ws, initial!.name)
        onClose()
      } catch (e) {
        setError(errorText(e))
      }
    })
  }

  return (
    <Modal
      title={editing ? 'Edit environment' : 'New environment'}
      width={500}
      onClose={onClose}
      dismissible={!busy}
    >
      <div className="modal-body env-modal" aria-busy={!!busy} ref={check.ref}>
        <label className="fld">
          <span className="fld-head">
            <span className="seclabel">NAME</span>
            <span className="fld-hint">required</span>
          </span>
          <input
            className="input"
            autoFocus={!editing}
            placeholder="web-app"
            aria-required
            {...problemAria(shown.name, pid('name'))}
            value={name}
            disabled={editing}
            onChange={(e) => setName(e.target.value)}
          />
          <FieldProblem id={pid('name')} problem={shown.name} />
        </label>

        <div className="fld">
          <span className="seclabel">DEFAULT REPOSITORY</span>
          <div className="pick-wrap" ref={repoRef}>
            <button
              type="button"
              id={repoBtnId}
              className="pick-row"
              aria-haspopup="menu"
              aria-expanded={repoMenu}
              onClick={() => setRepoMenu((o) => !o)}
            >
              <span className={`pick-value ${repo ? '' : 'faint'}`}>
                {repo ?? 'no repository'}
              </span>
              {repoUrl && <span className="pick-meta mono">{stripProtocol(repoUrl)}</span>}
              <span className="spacer" />
              <Icon name="chevron" size={12} className="faint icon-fixed" />
            </button>
            {repoMenu && (
              <MenuPopup className="menu pick-menu" labelledBy={repoBtnId} onClose={() => setRepoMenu(false)}>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={repo == null}
                  tabIndex={-1}
                  className={`menu-item ${repo == null ? 'active' : ''}`}
                  onMouseDown={keepFocus}
                  onClick={() => {
                    setRepo(null)
                    setRepoMenu(false)
                  }}
                >
                  no repository
                </button>
                {repos.map((r) => (
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={r.name === repo}
                    tabIndex={-1}
                    key={r.name}
                    className={`menu-item ${r.name === repo ? 'active' : ''}`}
                    onMouseDown={keepFocus}
                    onClick={() => {
                      setRepo(r.name)
                      setRepoMenu(false)
                    }}
                  >
                    <Icon name="branch" size={11} className="faint" />
                    {r.name}
                    <span className="menu-meta mono">{stripProtocol(r.url)}</span>
                  </button>
                ))}
                {repos.length === 0 && (
                  <div className="menu-empty">No repos — add one in Settings → Repos</div>
                )}
              </MenuPopup>
            )}
          </div>
          <span className="fld-hint">seeds the repo of new sessions on this env; changeable per session</span>
        </div>

        <div className="fld">
          <div className="fld-head">
            <span className="seclabel">SOURCE</span>
          </div>
          <div className="seg">
            <button
              type="button"
              className={`seg-btn ${source === 'image' ? 'active' : ''}`}
              onClick={() => setSource('image')}
            >
              Image
            </button>
            <button
              type="button"
              className={`seg-btn ${source === 'dockerfile' ? 'active' : ''}`}
              onClick={() => setSource('dockerfile')}
            >
              Dockerfile
            </button>
          </div>
        </div>

        {source === 'image' && (
          <label className="fld">
            <span className="fld-head">
              <span className="seclabel">IMAGE</span>
              <span className="fld-hint">required</span>
            </span>
            <input
              className="input mono"
              placeholder="node:22-trixie"
              aria-required
              {...problemAria(shown.source, pid('source'))}
              value={image}
              onChange={(e) => setImage(e.target.value)}
            />
            <FieldProblem id={pid('source')} problem={shown.source} />
            <span className="fld-hint">
              pulled when it is not on this machine; a Debian/Ubuntu (glibc) image — Alpine is not
              supported
            </span>
          </label>
        )}

        {source === 'dockerfile' && (
          <div className="fld">
            <div className="fld-head">
              <span className="seclabel" id={dockerfileLabelId}>DOCKERFILE</span>
              <span className="fld-hint mono">
                {dockerfile
                  ? dockerfilePath
                    ? `from ${dockerfilePath}`
                    : 'custom'
                  : 'required'}
              </span>
              <span className="spacer" />
              <button
                className="btn-link mono"
                disabled={!repoUrl || detectingDockerfiles}
                title={!repoUrl ? 'Set a default repository first' : undefined}
                onClick={run(detectDockerfiles)}
              >
                {detectingDockerfiles ? 'detecting…' : '⤢ detect Dockerfiles in repo'}
              </button>
            </div>
            {dockerfileCandidates && dockerfileCandidates.length > 1 && (
              <div className="pick-wrap" ref={dockerfileRef}>
                <button
                  type="button"
                  id={dockerfileBtnId}
                  className="pick-row"
                  aria-haspopup="menu"
                  aria-expanded={dockerfileMenu}
                  onClick={() => setDockerfileMenu((o) => !o)}
                >
                  <span className={`pick-value mono ${dockerfilePath ? '' : 'faint'}`}>
                    {dockerfilePath || 'choose a Dockerfile'}
                  </span>
                  <span className="spacer" />
                  <Icon name="chevron" size={12} className="faint icon-fixed" />
                </button>
                {dockerfileMenu && (
                  <MenuPopup
                    className="menu pick-menu"
                    labelledBy={dockerfileBtnId}
                    onClose={() => setDockerfileMenu(false)}
                  >
                    {dockerfileCandidates.map((c) => (
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={c.path === dockerfilePath}
                        tabIndex={-1}
                        key={c.path}
                        className={`menu-item ${c.path === dockerfilePath ? 'active' : ''}`}
                        onMouseDown={keepFocus}
                        onClick={() => {
                          setDockerfilePath(c.path)
                          setDockerfile(c.content)
                          setDockerfileMsg(`loaded ${c.path}`)
                          setDockerfileMenu(false)
                        }}
                      >
                        {c.path}
                      </button>
                    ))}
                  </MenuPopup>
                )}
              </div>
            )}
            <CodeEditor
              labelledBy={dockerfileLabelId}
              required
              {...cfgAria('source')}
              value={dockerfile}
              onChange={setDockerfile}
              placeholder={'FROM node:22\nWORKDIR /app\nCOPY . .\nRUN npm ci'}
            />
            <FieldProblem id={pid('source')} problem={shown.source} />
            {dockerfileMsg && <div className="fld-hint mono">{dockerfileMsg}</div>}
            <div className="fld-hint">
              gurt builds this Dockerfile in a temporary snapshot of the repo at HEAD; the image
              is cached and reused until the Dockerfile, the build options, or the repo's
              committed content change.
            </div>
            <details>
              <summary className="fld-hint mono">advanced — build context, args, target</summary>
              <label className="fld">
                <span className="seclabel">CONTEXT</span>
                <input
                  className="input mono"
                  placeholder=". (repo root)"
                  {...problemAria(shown.context, pid('context'))}
                  value={buildContext}
                  onChange={(e) => setBuildContext(e.target.value)}
                />
                <FieldProblem id={pid('context')} problem={shown.context} />
                <span className="fld-hint">relative to the repo root, inside it</span>
              </label>
              <div className="fld">
                <span className="seclabel" id={buildArgsLabelId}>BUILD ARGS</span>
                <CodeEditor
                  labelledBy={buildArgsLabelId}
                  {...cfgAria('buildArgs')}
                  value={buildArgs}
                  onChange={setBuildArgs}
                  placeholder={'NODE_VERSION=22'}
                />
                <FieldProblem id={pid('buildArgs')} problem={shown.buildArgs} />
                <span className="fld-hint">KEY=VALUE per line</span>
              </div>
              <label className="fld">
                <span className="seclabel">TARGET</span>
                <input
                  className="input mono"
                  value={buildTarget}
                  onChange={(e) => setBuildTarget(e.target.value)}
                />
              </label>
            </details>
          </div>
        )}

        <div className="fld">
          <span className="seclabel" id={envLabelId}>ENVIRONMENT</span>
          <CodeEditor
            labelledBy={envLabelId}
            {...cfgAria('env')}
            value={envText}
            onChange={setEnvText}
            placeholder={'KEY=VALUE'}
          />
          <FieldProblem id={pid('env')} problem={shown.env} />
          <span className="fld-hint">container environment variables, KEY=VALUE per line</span>
        </div>

        <div className="fld">
          <span className="seclabel" id={setupLabelId}>SETUP SCRIPT</span>
          <CodeEditor
            labelledBy={setupLabelId}
            value={setup}
            onChange={setSetup}
            placeholder={'npm ci'}
          />
          <span className="fld-hint">
            runs once when the container is created, in the repo, with network access; skipped for
            read-only roles
          </span>
        </div>

        <div className="fld">
          <span className="seclabel" id={startLabelId}>START SCRIPT</span>
          <CodeEditor
            labelledBy={startLabelId}
            value={start}
            onChange={setStart}
            placeholder={'service postgresql start'}
          />
          <span className="fld-hint">runs every time the container starts</span>
        </div>

        {/* A config error no field owns. A failed Save focuses it; the
            save/delete error below is announced. */}
        {formProblem && (
          <div className="error" tabIndex={-1} data-form-problem>
            {formProblem}
          </div>
        )}
        {error && <div className="error" role="alert">{error}</div>}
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

/** Line-numbered code editor with an optional highlight overlay behind a
 *  transparent textarea — plain text when `highlight` is omitted. */
function CodeEditor({
  value,
  onChange,
  highlight,
  labelledBy,
  placeholder,
  required,
  invalid,
  describedBy
}: {
  value: string
  onChange: (v: string) => void
  highlight?: (src: string) => JSX.Element[]
  labelledBy: string
  placeholder?: string
  required?: boolean
  /** Set with {@link describedBy} when a validation message is about this editor. */
  invalid?: boolean
  describedBy?: string | undefined
}) {
  const taRef = useRef<HTMLTextAreaElement>(null)
  const hlRef = useRef<HTMLPreElement>(null)
  const gutRef = useRef<HTMLDivElement>(null)
  const lines = value ? value.split('\n').length : 1

  const sync = () => {
    const ta = taRef.current
    if (!ta) return
    if (hlRef.current) {
      hlRef.current.style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`
    }
    if (gutRef.current) gutRef.current.style.transform = `translateY(${-ta.scrollTop}px)`
  }

  return (
    <div className="jsoned">
      <div className="jsoned-gutter">
        <div ref={gutRef} className="jsoned-gutter-inner mono">
          {Array.from({ length: lines }, (_, i) => (
            <div key={i}>{i + 1}</div>
          ))}
        </div>
      </div>
      <div className="jsoned-area">
        <pre ref={hlRef} className="jsoned-hl mono" aria-hidden>
          {highlight ? highlight(value) : value}
          {'\n'}
        </pre>
        <textarea
          aria-labelledby={labelledBy}
          aria-required={required}
          aria-invalid={invalid}
          aria-describedby={describedBy}
          data-problem={invalid ? '' : undefined}
          ref={taRef}
          className="jsoned-input mono"
          spellCheck={false}
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onScroll={sync}
        />
      </div>
    </div>
  )
}
