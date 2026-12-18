// Named settings presets (workspace data): a saved set of values for one of
// three surfaces — a draft's chat config, an executor's review (RPM) settings,
// its delivery (DPM) settings. Picking one applies its values; nothing binds
// the session to it afterwards. Which preset is "on" is never stored: a chip is
// on when the current values match it (`presetMatches`).
//
// Pure TS, used on both sides: main sanitizes what `workspace.json` holds with
// it, the renderer captures, compares and applies with it.
import { sanitizeSessionNetwork, USER_SESSION_ROLES, type McpSelection, type SessionNetwork, type SessionRole, type SkillSelection } from './types'
import type { RpmConfig, Severity } from '../rpm/core'
import type { DpmConfig } from '../dpm/core'

export type PresetKind = 'chat' | 'review' | 'delivery'
export const PRESET_KINDS: readonly PresetKind[] = ['chat', 'review', 'delivery']

/** A draft's config minus what belongs to the task: env and repos are never
 *  part of a preset (they are picked per task). Every field optional: a preset
 *  sets what it names and leaves the rest. */
export interface ChatPresetValues {
  role?: SessionRole
  agent?: string
  /** The agent's config-option picks (model, effort, …), the whole set. */
  configValues?: Record<string, string | boolean>
  autoAllow?: boolean
  network?: SessionNetwork
  mcp?: McpSelection[]
  skills?: SkillSelection[]
  acpVersion?: 1 | 2
}
export type ReviewPresetValues = Partial<RpmConfig>
export type DeliveryPresetValues = Partial<DpmConfig>

export interface PresetValuesOf {
  chat: ChatPresetValues
  review: ReviewPresetValues
  delivery: DeliveryPresetValues
}

export interface Preset<V> {
  name: string
  values: V
}

/** `WorkspaceFile.presets`: one list per surface, in the order they were made. */
export interface WorkspacePresets {
  chat?: Preset<ChatPresetValues>[]
  review?: Preset<ReviewPresetValues>[]
  delivery?: Preset<DeliveryPresetValues>[]
}

/** The built-in preset every surface has; it cannot be renamed or deleted,
 *  and no saved preset may take its name. */
export const DEFAULT_PRESET_NAME = 'Default'
export const PRESET_NAME_MAX = 40

/** Why a name cannot be a saved preset's, or undefined when it can. */
export function presetNameProblem(name: string): string | undefined {
  const clean = name.trim()
  if (!clean) return 'Give the preset a name'
  if (clean.length > PRESET_NAME_MAX) return `A preset name is at most ${PRESET_NAME_MAX} characters`
  if (clean.toLowerCase() === DEFAULT_PRESET_NAME.toLowerCase()) return `"${DEFAULT_PRESET_NAME}" is the built-in preset`
  return undefined
}

export const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

// --- sanitizing (what main accepts and what it reads back from disk) ---------------

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function sanitizeOptions(raw: unknown): Record<string, string | boolean> | undefined {
  if (!isObj(raw)) return undefined
  const out: Record<string, string | boolean> = {}
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' || typeof v === 'boolean') out[k] = v
  return out
}

function sanitizeChat(raw: Record<string, unknown>): ChatPresetValues {
  const out: ChatPresetValues = {}
  // Only a role a user picks for a draft: proactive, watcher and reviewer are
  // gurt's, and a draft given one could not be given another back.
  if (typeof raw['role'] === 'string' && USER_SESSION_ROLES.includes(raw['role'] as SessionRole)) out.role = raw['role'] as SessionRole
  if (typeof raw['agent'] === 'string') out.agent = raw['agent']
  const cv = sanitizeOptions(raw['configValues'])
  if (cv) out.configValues = cv
  if (typeof raw['autoAllow'] === 'boolean') out.autoAllow = raw['autoAllow']
  const network = sanitizeSessionNetwork(raw['network'])
  if (network) out.network = network
  if (Array.isArray(raw['mcp']))
    out.mcp = raw['mcp'].flatMap((m): McpSelection[] =>
      isObj(m) && typeof m['id'] === 'string' && (m['mode'] === 'read-only' || m['mode'] === 'full') ? [{ id: m['id'], mode: m['mode'] }] : []
    )
  if (Array.isArray(raw['skills']))
    out.skills = raw['skills'].flatMap((k): SkillSelection[] => (isObj(k) && typeof k['name'] === 'string' ? [{ name: k['name'] }] : []))
  if (raw['acpVersion'] === 1 || raw['acpVersion'] === 2) out.acpVersion = raw['acpVersion']
  return out
}

const SEVERITY_VALUES: readonly Severity[] = ['blocker', 'major', 'minor', 'nit']
const REVIEWS_VALUES = [1, 2, 3, 5, 10]
const inRange = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 5

function sanitizeReview(raw: Record<string, unknown>): ReviewPresetValues {
  const out: ReviewPresetValues = {}
  if (typeof raw['enabled'] === 'boolean') out.enabled = raw['enabled']
  const r = raw['reviewer']
  if (isObj(r) && typeof r['agent'] === 'string') out.reviewer = { agent: r['agent'], options: sanitizeOptions(r['options']) ?? {} }
  if (SEVERITY_VALUES.includes(raw['threshold'] as Severity)) out.threshold = raw['threshold'] as Severity
  if (inRange(raw['attempts'])) out.attempts = raw['attempts']
  if (REVIEWS_VALUES.includes(raw['reviews'] as number)) out.reviews = raw['reviews'] as number
  if (raw['afterReview'] === 'continue' || raw['afterReview'] === 'hold') out.afterReview = raw['afterReview']
  return out
}

function sanitizeDelivery(raw: Record<string, unknown>): DeliveryPresetValues {
  const out: DeliveryPresetValues = {}
  for (const k of ['deliver', 'draft', 'autoMerge'] as const) if (typeof raw[k] === 'boolean') out[k] = raw[k]
  const req = raw['requires']
  if (isObj(req) && typeof req['review'] === 'boolean' && typeof req['approve'] === 'boolean')
    out.requires = { review: req['review'], approve: req['approve'] }
  if (inRange(raw['fixAttempts'])) out.fixAttempts = raw['fixAttempts']
  // §3: nothing is merged without a mark — a preset that says otherwise would be refused on every apply.
  if (out.autoMerge && out.requires && !out.requires.review && !out.requires.approve) delete out.autoMerge
  return out
}

/** Known fields with the right types only; anything else is dropped. */
export function sanitizePresetValues<K extends PresetKind>(kind: K, raw: unknown): PresetValuesOf[K] {
  const obj = isObj(raw) ? raw : {}
  const out = kind === 'chat' ? sanitizeChat(obj) : kind === 'review' ? sanitizeReview(obj) : sanitizeDelivery(obj)
  return out
}

/** What `workspace.json` holds, read leniently: a hand-edited entry that does
 *  not parse is dropped rather than failing the workspace, and so is a second
 *  entry under a name already taken. Undefined when nothing survives. */
export function sanitizeWorkspacePresets(raw: unknown): WorkspacePresets | undefined {
  if (!isObj(raw)) return undefined
  const out: WorkspacePresets = {}
  for (const kind of PRESET_KINDS) {
    const list = raw[kind]
    if (!Array.isArray(list)) continue
    const kept: Preset<unknown>[] = []
    for (const p of list) {
      if (!isObj(p) || typeof p['name'] !== 'string' || presetNameProblem(p['name'])) continue
      const name = p['name'].trim()
      if (kept.some((k) => sameName(k.name, name))) continue
      kept.push({ name, values: sanitizePresetValues(kind, p['values']) })
    }
    if (kept.length) (out as Record<PresetKind, unknown>)[kind] = kept
  }
  return Object.keys(out).length ? out : undefined
}

// --- comparing -------------------------------------------------------------------------

/** JSON with sorted keys and no `undefined`, so two equal values compare equal as strings. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (isObj(v))
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(',')}}`
  return JSON.stringify(v) ?? 'null'
}

const setOf = (items: readonly string[]): string => [...new Set(items)].sort().join('\u0000')

/** Field by field, the way the field means it: lists of picks are sets, the
 *  network is a value, `acpVersion` absent is 1. */
function sameField(kind: PresetKind, key: string, a: unknown, b: unknown): boolean {
  if (kind === 'chat') {
    if (key === 'mcp')
      return setOf(((a as McpSelection[] | undefined) ?? []).map((m) => `${m.id}=${m.mode}`)) ===
        setOf(((b as McpSelection[] | undefined) ?? []).map((m) => `${m.id}=${m.mode}`))
    if (key === 'skills')
      return setOf(((a as SkillSelection[] | undefined) ?? []).map((k) => k.name)) === setOf(((b as SkillSelection[] | undefined) ?? []).map((k) => k.name))
    if (key === 'configValues') return canonical(a ?? {}) === canonical(b ?? {})
    if (key === 'acpVersion') return (a ?? 1) === (b ?? 1)
    if (key === 'network') {
      // An empty allow list restricts nothing more than no policy at all (the
      // list emptied by hand, against a Default that names none).
      const n = (v: unknown): SessionNetwork => {
        const net = sanitizeSessionNetwork(v) ?? { internal: false }
        return net.policy?.allow.length ? net : { internal: net.internal === true }
      }
      return canonical(n(a)) === canonical(n(b))
    }
  }
  if (kind === 'review' && key === 'reviewer') {
    // The client and its whole option set: a preset applies its options as the
    // whole set (`replaceOptions`), so an option picked since moves away from it.
    const p = a as RpmConfig['reviewer'] | undefined
    const c = b as RpmConfig['reviewer'] | undefined
    if (!p || !c) return p === c
    return p.agent === c.agent && canonical(p.options) === canonical(c.options)
  }
  return canonical(a) === canonical(b)
}

/** Whether the current values are what the preset sets: every field it names
 *  holds, fields it does not name are free. */
export function presetMatches<K extends PresetKind>(kind: K, preset: PresetValuesOf[K], current: PresetValuesOf[K]): boolean {
  const p = preset as Record<string, unknown>
  const c = current as Record<string, unknown>
  return Object.keys(p)
    .filter((k) => p[k] !== undefined)
    .every((k) => sameField(kind, k, p[k], c[k]))
}

/** The values a preset applies, without the fields `skip` names (a proactive
 *  template's role, which no draft may change). */
export function withoutFields<V extends object>(values: V, skip: readonly (keyof V)[]): V {
  const out = { ...values }
  for (const k of skip) delete out[k]
  return out
}
