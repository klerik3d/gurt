// Seed config surface per agent *kind* (`AgentManifest.id`) — used only until a
// live session reports its own configOptions/commands. A kind's plugin may
// declare one (`seedConfig`) so the New Session modal and the composer offer a
// pick before the agent has ever run and populated the cache; every other kind
// gets nothing — a hardcoded guess for those would drift from (and could
// misrepresent) what the agent actually offers.
import type { AgentConfig, AgentOptionView, SessionConfigOption } from './agentPlugin'
import { agentDef, agentPlugin } from './agents'
import { agentVocabulary, isBlanketMode } from './agentVocabulary'

export type { AgentOptionView }

export function defaultAgentConfig(kind: string): AgentConfig {
  const seed = agentDef(kind)?.seedConfig
  // A copy: the seed is the manifest's own data, and a caller owns what it gets.
  return seed ? structuredClone(seed) : { configOptions: [], commands: [] }
}

const neutral: AgentOptionView = {
  selectOptions: (opt) => opt.options ?? [],
  activeValue: (opt) => opt.currentValue
}

/**
 * How an agent kind's config options are *presented* (`AgentOptionView`).
 * Kinds with reporting quirks bring a view in their plugin; everyone else gets
 * the neutral pass-through, so callers dispatch by kind without knowing any
 * kind exists.
 */
export const agentOptionView = (kind?: string): AgentOptionView =>
  agentPlugin(kind)?.optionView ?? neutral

/**
 * Overlay a session's own picks (`SessionInfo.configValues`) on the agent's
 * live report, for display.
 *
 * An agent that echoes a concrete choice back is the truth and is left alone.
 * When it does not — an adapter that answers `session/set_config_option` and
 * then keeps reporting `currentValue: "default"` (claude-code's does) — the
 * pick is the truth, and it has to win: the `default` entry describes the
 * *account* fallback, so a session explicitly started on one model would
 * otherwise be shown (and read) as whatever that fallback is. A pick no chip
 * offers is ignored rather than asserted.
 */
export function withPickedValues(
  options: SessionConfigOption[],
  values: Record<string, string | boolean> | undefined,
  kind?: string
): SessionConfigOption[] {
  if (!values) return options
  const view = agentOptionView(kind)
  return options.map((o) => {
    const picked = values[o.id]
    if (o.type !== 'select' || typeof picked !== 'string') return o
    const chips = view.selectOptions(o)
    if (chips.some((c) => c.value === o.currentValue)) return o
    return chips.some((c) => c.value === picked) ? { ...o, currentValue: picked } : o
  })
}

/**
 * What a picker for a session that has not started yet shows as an option's
 * value: the pick (`values`), else what an unpicked option starts on.
 *
 * The cached report it falls back to (`AgentConfig`) is the *last* live
 * session's state — after a session of this agent switched model or effort,
 * its `currentValue` is that session's choice, not what a fresh start without
 * a pick gets. An agent that lists its own fallback as a `default` entry
 * (claude-code's) starts an unpicked option there, so that is what is shown;
 * any other report is the best there is.
 */
export function pickerValue(
  opt: SessionConfigOption,
  values: Record<string, string | boolean> | undefined
): string | boolean {
  const picked = values?.[opt.id]
  if (picked !== undefined) return picked
  if (opt.type === 'select' && opt.options?.some((o) => o.value === 'default')) return 'default'
  return opt.currentValue
}

/**
 * The model and effort a session runs on, by their chip names — what its
 * Config tab highlights: the live report with the session's own picks laid
 * over it (`withPickedValues`), read through the kind's view (claude-code's
 * `default` resolves to the model it names). A value no chip names is given
 * as is.
 */
export function modelAndEffort(
  options: SessionConfigOption[] | undefined,
  values: Record<string, string | boolean> | undefined,
  kind?: string
): { model?: string; effort?: string } {
  const view = agentOptionView(kind)
  const out: { model?: string; effort?: string } = {}
  for (const o of withPickedValues(options ?? [], values, kind)) {
    const key = o.category === 'model' ? 'model' : o.category === 'thought_level' ? 'effort' : undefined
    if (!key || out[key] !== undefined) continue
    const v = view.activeValue(o)
    const name = o.type === 'select' ? o.options?.find((x) => x.value === v)?.name : undefined
    out[key] = name ?? String(v)
  }
  return out
}

/**
 * The config options a live session's settings show. An agent may report its
 * mode as a config option too (`category: 'mode'`); where the session has
 * modes, the mode group renders them, so that option is left out. A session
 * without modes (`modeless`, ACP v2) has no mode group: its mode-like option
 * is shown like the others — without the blanket-bypass values, which the
 * mode group hides too (`isBlanketMode`).
 */
export function shownConfigOptions(
  options: SessionConfigOption[],
  modeless: boolean | undefined,
  kind?: string
): SessionConfigOption[] {
  if (!modeless) return options.filter((o) => o.category !== 'mode')
  const words = agentVocabulary(kind).modes
  return options.map((o) =>
    o.category === 'mode' && o.type === 'select'
      ? { ...o, options: (o.options ?? []).filter((v) => !isBlanketMode({ id: v.value, name: v.name }, words)) }
      : o
  )
}
