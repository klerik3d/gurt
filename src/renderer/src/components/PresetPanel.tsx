// Settings presets over a settings form (shared/presets.ts): the presets as
// chips on top, the form folded under them with a one-line summary. A chip is
// on while the form holds its values — never stored, always compared — and the
// one picked last shows a dot once the form moves away from it. Saving,
// updating, renaming and deleting live in the open fold, under the form;
// right-click on a chip renames or deletes it without applying it first.
import { useEffect, useState, type ReactNode } from 'react'
import {
  DEFAULT_PRESET_NAME,
  PRESET_NAME_MAX,
  presetMatches,
  presetNameProblem,
  sameName,
  withoutFields,
  type Preset,
  type PresetKind,
  type PresetValuesOf
} from '../../../shared/presets'
import { confirmDialog } from '../dialog'
import { errorText } from '../errorText'
import { Icon } from './icons'
import { keepFocus } from '../hooks'
import { RowContextMenu } from './RowContextMenu'

export interface PresetPanelProps<K extends PresetKind> {
  ws: string
  kind: K
  /** The workspace's saved presets of this kind (the tree's). */
  presets: readonly Preset<PresetValuesOf[K]>[]
  /** What the built-in Default sets. */
  builtin: PresetValuesOf[K]
  /** The form's values as a preset holds them: what Save stores, what a chip is compared with. */
  current: PresetValuesOf[K]
  /** Fields neither applied nor compared here (a proactive template's role). */
  skip?: readonly (keyof PresetValuesOf[K])[]
  /** Why a preset cannot be applied now; the chip says so and takes no click. */
  blocked?: (values: PresetValuesOf[K]) => string | undefined
  onApply: (values: PresetValuesOf[K]) => Promise<void>
  /** The folded form in one line. */
  summary: string
  /** Open: there is something in the form to see (a problem). */
  attention?: boolean
  /** Whether `current` is what the form will hold: until then (a draft whose
   *  defaults are still being filled in) the fold stays shut and decides
   *  nothing — it opens or not once, when ready, by whether a preset matches. */
  ready?: boolean
  /** Shown between the chips and the fold, always (what no preset sets). */
  between?: ReactNode
  /** The fold's name. */
  label?: string
  children: ReactNode
}

type Editing = { mode: 'save' } | { mode: 'rename'; from: string }

export function PresetPanel<K extends PresetKind>({
  ws,
  kind,
  presets,
  builtin,
  current,
  skip = [],
  blocked,
  onApply,
  summary,
  attention,
  ready = true,
  between,
  label = 'Settings',
  children
}: PresetPanelProps<K>) {
  const all: (Preset<PresetValuesOf[K]> & { builtin?: true })[] = [
    { name: DEFAULT_PRESET_NAME, values: builtin, builtin: true },
    ...presets
  ]
  const matches = (p: Preset<PresetValuesOf[K]>): boolean =>
    presetMatches(kind, withoutFields(p.values, skip), withoutFields(current, skip))

  // Shut while something matches, open when nothing does or there is a problem
  // to see — decided once, when the values are ready, and the user's from then
  // on: a pick in the open form that happens to match a preset does not fold it.
  const auto = !!attention || !all.some(matches)
  const [openSet, setOpen] = useState<boolean>()
  const open = openSet ?? (ready ? auto : false)
  useEffect(() => {
    if (ready && openSet === undefined) setOpen(auto)
    // Only the moment it becomes ready.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready])
  useEffect(() => {
    if (attention) setOpen(true)
  }, [attention])

  const [lastPicked, setLastPicked] = useState<string>()
  // The values as they were when the last pick was sent: until they change, the
  // pick has not landed yet and is not "changed since".
  const currentKey = JSON.stringify(current)
  const [pickedFrom, setPickedFrom] = useState<string>()
  const [editing, setEditing] = useState<Editing>()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [menu, setMenu] = useState<{ x: number; y: number; name: string }>()

  const find = (n: string | undefined) => (n === undefined ? undefined : all.find((p) => sameName(p.name, n)))
  const last = find(lastPicked)
  // The one picked last wins a tie: two presets with the same values both
  // match, and the chip the user clicked is the one that should light up.
  const selected = last && matches(last) ? last : all.find(matches)
  const modified = !selected && last && pickedFrom !== currentKey ? last : undefined
  // The values moved: the pick has landed (or been refused) — no longer pending.
  useEffect(() => {
    if (pickedFrom !== undefined && pickedFrom !== currentKey) setPickedFrom(undefined)
  }, [pickedFrom, currentKey])
  // Whatever lit up last — picked here, or already on when the form opened — is
  // what a change moves away from ("changed since", Update). Not while a pick
  // is on its way: the chip still lit then is the one being left.
  const selectedName = selected?.name
  useEffect(() => {
    if (selectedName !== undefined && pickedFrom === undefined) setLastPicked(selectedName)
  }, [selectedName, pickedFrom])
  // What the manage buttons act on: a saved preset, on or picked and changed since.
  const target = (selected ?? modified)?.builtin ? undefined : (selected ?? modified)

  const run = async (fn: () => Promise<void>): Promise<boolean> => {
    setBusy(true)
    setError('')
    try {
      await fn()
      return true
    } catch (e) {
      setError(errorText(e))
      return false
    } finally {
      setBusy(false)
    }
  }

  const apply = (p: Preset<PresetValuesOf[K]>): void => {
    const from = currentKey
    void run(async () => {
      await onApply(withoutFields(p.values, skip))
      setLastPicked(p.name)
      setPickedFrom(from)
    })
  }

  const startEditing = (next: Editing): void => {
    setEditing(next)
    setName(next.mode === 'rename' ? next.from : '')
    setError('')
  }

  const submit = async (): Promise<void> => {
    if (!editing) return
    const clean = name.trim()
    const problem = presetNameProblem(clean)
    if (problem) {
      setError(problem)
      return
    }
    if (editing.mode === 'save') {
      const taken = presets.find((p) => sameName(p.name, clean))
      if (
        taken &&
        !(await confirmDialog(`A preset named “${taken.name}” already exists. Replace its settings with the current ones?`, {
          title: 'Replace preset',
          confirmText: 'Replace'
        }))
      )
        return
      const ok = await run(async () => {
        await window.gurt.savePreset(ws, kind, clean, withoutFields(current, skip))
        setLastPicked(clean)
        setPickedFrom(undefined)
      })
      if (ok) setEditing(undefined)
      return
    }
    const from = editing.from
    if (from === clean) {
      setEditing(undefined)
      return
    }
    const ok = await run(async () => {
      await window.gurt.renamePreset(ws, kind, from, clean)
      if (lastPicked && sameName(lastPicked, from)) setLastPicked(clean)
    })
    if (ok) setEditing(undefined)
  }

  const update = (p: Preset<PresetValuesOf[K]>): void => {
    // The fields this form does not set here (`skip`) keep what the preset had.
    void run(async () => {
      await window.gurt.savePreset(ws, kind, p.name, { ...p.values, ...withoutFields(current, skip) })
      setLastPicked(p.name)
      setPickedFrom(undefined)
    })
  }

  const remove = async (n: string): Promise<void> => {
    const ok = await confirmDialog(`Delete the preset “${n}”? Settings already applied from it stay as they are.`, {
      title: 'Delete preset',
      confirmText: 'Delete',
      danger: true
    })
    if (!ok) return
    await run(async () => {
      await window.gurt.deletePreset(ws, kind, n)
      if (lastPicked && sameName(lastPicked, n)) setLastPicked(undefined)
    })
  }

  return (
    <div className="preset-panel">
      <div className="chip-row preset-row" role="group" aria-label="Presets">
        {all.map((p) => {
          const on = p === selected
          const changed = p === modified
          const why = on ? undefined : blocked?.(p.values)
          return (
            <button
              key={p.name}
              type="button"
              className={`chip-btn preset-chip ${on ? 'on' : ''}`}
              aria-pressed={on}
              disabled={busy || !!why}
              title={why ?? (changed ? 'Changed since you picked it' : undefined)}
              onClick={() => !on && apply(p)}
              onContextMenu={
                p.builtin
                  ? undefined
                  : (e) => {
                      e.preventDefault()
                      setMenu({ x: e.clientX, y: e.clientY, name: p.name })
                    }
              }
            >
              {p.name}
              {changed && <span className="preset-dot" aria-label="Changed" />}
            </button>
          )
        })}
      </div>
      {menu && (
        <RowContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(undefined)}>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="menu-item"
            onMouseDown={keepFocus}
            onClick={() => {
              setOpen(true)
              startEditing({ mode: 'rename', from: menu.name })
              setMenu(undefined)
            }}
          >
            Rename…
          </button>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="menu-item danger"
            onMouseDown={keepFocus}
            onClick={() => {
              const n = menu.name
              setMenu(undefined)
              void remove(n)
            }}
          >
            Delete
          </button>
        </RowContextMenu>
      )}
      {between}
      <div className="preset-fold">
        <button type="button" className="subfold" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name="chevron" size={11} className={`icon-fixed ${open ? '' : 'chev-closed'}`} />
          {label}
        </button>
        {!open && <span className="preset-summary faint">{summary}</span>}
      </div>
      {open && (
        <>
          <div className="preset-body">{children}</div>
          <div className="preset-foot">
            {editing ? (
              <form
                className="preset-name-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  void submit()
                }}
              >
                <input
                  className="input preset-name"
                  aria-label="Preset name"
                  placeholder="Preset name"
                  maxLength={PRESET_NAME_MAX}
                  autoFocus
                  value={name}
                  disabled={busy}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.stopPropagation()
                      setEditing(undefined)
                      setError('')
                    }
                  }}
                />
                <button type="submit" className="btn btn-sm" disabled={busy || !name.trim()}>
                  {editing.mode === 'save' ? 'Save' : 'Rename'}
                </button>
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={busy}
                  onClick={() => {
                    setEditing(undefined)
                    setError('')
                  }}
                >
                  Cancel
                </button>
              </form>
            ) : (
              <>
                <button type="button" className="btn btn-sm" disabled={busy} onClick={() => startEditing({ mode: 'save' })}>
                  Save as preset…
                </button>
                {target && (
                  <>
                    {target === modified && (
                      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => update(target)}>
                        Update “{target.name}”
                      </button>
                    )}
                    <span className="spacer" />
                    <button
                      type="button"
                      className="btn btn-xs"
                      disabled={busy}
                      onClick={() => startEditing({ mode: 'rename', from: target.name })}
                    >
                      Rename…
                    </button>
                    <button type="button" className="btn btn-xs btn-danger-text" disabled={busy} onClick={() => void remove(target.name)}>
                      Delete
                    </button>
                  </>
                )}
              </>
            )}
          </div>
        </>
      )}
      {error && (
        <div className="error preset-error" role="alert">
          {error}
        </div>
      )}
    </div>
  )
}
