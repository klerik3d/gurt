// Text contrast of the renderer palette (docs/design-contrast.md): every text
// token must reach WCAG 2.2 AA, 4.5:1, on every surface token it can sit on.
// Reads the two palette blocks straight out of styles.css, so a colour change
// is measured the moment it lands — no copy of the palette lives here.
//
// Every pair is a hard assertion: option A of the doc (lift --faint, with the
// status colours) is applied, so a palette change that drops a text token under
// AA on any surface fails the suite.
//
//   node --test scripts/design-contrast.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const CSS = fs.readFileSync(path.join(ROOT, 'src/renderer/src/styles.css'), 'utf8')
const TERMINAL = fs.readFileSync(path.join(ROOT, 'src/renderer/src/components/TerminalSidebar.tsx'), 'utf8')

const AA_TEXT = 4.5
const SURFACES = ['app', 'surface', 'panel', 'hover']
const TEXT_TOKENS = ['text', 'dim', 'faint', 'accent', 'code', 'green', 'yellow', 'red']

/** The hex (#rgb or #rrggbb) custom properties declared directly in the first `selector {…}` block. */
function paletteBlock(selector) {
  const start = CSS.indexOf(`\n${selector} {`)
  assert.notEqual(start, -1, `${selector} block in styles.css`)
  const end = CSS.indexOf('\n}', start + 1)
  /** @type {Record<string, string>} */
  const vars = {}
  for (const m of CSS.slice(start, end).matchAll(/^\s*--([a-z0-9-]+):\s*#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\s*;/gm)) {
    const hex = m[2].toLowerCase()
    vars[m[1]] = '#' + (hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex)
  }
  return vars
}

const dark = paletteBlock(':root')
// The light block only overrides; what it does not name falls through from dark.
const PALETTES = { dark, light: { ...dark, ...paletteBlock(":root[data-theme='light']") } }

const channel = (hex, i) => parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16) / 255
const linear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
/** WCAG 2.x relative luminance of an sRGB `#rrggbb`. */
const luminance = (hex) => 0.2126 * linear(channel(hex, 0)) + 0.7152 * linear(channel(hex, 1)) + 0.0722 * linear(channel(hex, 2))
/** WCAG 2.x contrast ratio, 1…21. */
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

test('the contrast formula matches the WCAG reference points', () => {
  assert.equal(contrast('#000000', '#ffffff'), 21)
  assert.equal(contrast('#777777', '#777777'), 1)
  // #767676 on white is the well-known lightest grey that passes AA.
  assert.ok(contrast('#767676', '#ffffff') >= 4.5)
  assert.ok(contrast('#777777', '#ffffff') < 4.5)
})

test('both palettes declare every token this check measures', () => {
  for (const [theme, p] of Object.entries(PALETTES)) {
    for (const t of [...SURFACES, ...TEXT_TOKENS]) assert.match(p[t] ?? '', /^#[0-9a-f]{6}$/, `${theme} --${t}`)
  }
})

for (const [theme, p] of Object.entries(PALETTES)) {
  for (const token of TEXT_TOKENS) {
    for (const surface of SURFACES) {
      const name = `${theme} --${token} on --${surface}`
      const ratio = contrast(p[token], p[surface])
      test(`${name} ≥ ${AA_TEXT}:1`, (t) => {
        t.diagnostic(`${p[token]} on ${p[surface]}: ${ratio.toFixed(2)}:1`)
        assert.ok(ratio >= AA_TEXT, `${name}: ${p[token]} on ${p[surface]} is ${ratio.toFixed(2)}:1`)
      })
    }
  }
}

test('the text hierarchy stays ordered on every surface: --text > --dim > --faint', () => {
  for (const [theme, p] of Object.entries(PALETTES)) {
    for (const s of SURFACES) {
      const [text, dim, faint] = ['text', 'dim', 'faint'].map((t) => contrast(p[t], p[s]))
      assert.ok(text > dim && dim > faint, `${theme} on --${s}: text ${text.toFixed(2)}, dim ${dim.toFixed(2)}, faint ${faint.toFixed(2)}`)
    }
  }
})

// Opacity on a row fades its text and its background together, so a token that
// passes on its own drops below AA inside it. The rule: a colour token, never
// `opacity`, on rows that carry readable text.
const TEXT_ROW_OPACITY = ['.notif-row.read', '.wc-row.wc-pending', '.rpm-n', '.dpm-tab-preview .dpm-card.dpm-card-next']

/** Every innermost `selectors { declarations }` block of a stylesheet, comments
 *  stripped; rules nested in @media and the like are included. */
const parseRules = (css) =>
  [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
    selectors: sel.split(',').map((x) => x.trim().replace(/\s+/g, ' ')),
    body
  }))

test('button sizes leave foreground and fill to the variant', () => {
  for (const { selectors, body } of parseRules(CSS)) {
    if (selectors.some((s) => /^\.btn-(xs|sm)\b/.test(s))) {
      assert.doesNotMatch(body, /(?:^|;)\s*(?:color|background(?:-color)?)\s*:/, selectors.join(', '))
    }
  }
})

for (const [theme, p] of Object.entries(PALETTES)) {
  test(`${theme} filled buttons and badges meet AA, including hover`, () => {
    const pairs = new Set(['on-red/red', 'on-red/red-hover', 'on-accent/accent', 'on-accent/accent-hover'])
    // Include non-button elements declaring both colours in one rule.
    for (const { body } of parseRules(CSS)) {
      const fg = body.match(/(?:^|;)\s*color:\s*var\(--([\w-]+)\)/)?.[1]
      const bg = body.match(/(?:^|;)\s*background(?:-color)?:\s*var\(--([\w-]+)\)/)?.[1]
      if (fg && bg && p[fg] && p[bg]) pairs.add(`${fg}/${bg}`)
    }
    for (const pair of pairs) {
      const [fg, bg] = pair.split('/')
      const ratio = contrast(p[fg], p[bg])
      assert.ok(ratio >= AA_TEXT, `${theme} ${pair} is ${ratio.toFixed(2)}:1`)
    }
  })
}

/** The `opacity` values of every rule whose selector list names `selector`
 *  exactly — a later override counts as much as the first rule. */
function ruleOpacities(rules, selector) {
  const out = []
  for (const r of rules) {
    if (!r.selectors.includes(selector)) continue
    // The last declaration of a block may omit its semicolon.
    for (const o of r.body.matchAll(/(?:^|[;\s])opacity\s*:\s*([^;]+?)\s*(?=;|$)/g)) out.push(o[1].trim())
  }
  return out
}

const RULES = parseRules(CSS)

test('the opacity check sees later overrides, selector lists, @media and a missing semicolon', () => {
  const fixture = `
    .row.read { color: red; }
    .other { opacity: 0.2 }
    /* .row.read { opacity: 0.1 } is a comment */
    .row.read .child { opacity: 0.3 }
    .row.read { opacity: 0.55; }
    .a, .row.read { opacity: 0.6 }
    @media (min-width: 1px) { .row.read { transition: opacity 1s; opacity: 0.7 } }`
  assert.deepEqual(ruleOpacities(parseRules(fixture), '.row.read'), ['0.55', '0.6', '0.7'])
  assert.ok(RULES.some((r) => r.selectors.includes('.notif-row')), 'rules parsed from styles.css')
})

for (const selector of TEXT_ROW_OPACITY) {
  test(`${selector} carries text and sets no opacity below 1`, (t) => {
    // A renamed selector must not turn this check into a vacuous pass.
    assert.ok(RULES.some((r) => r.selectors.some((x) => x.startsWith(selector))), `${selector} has a rule in styles.css`)
    const values = ruleOpacities(RULES, selector)
    t.diagnostic(`opacity: ${values.join(', ') || '(none)'}`)
    // Anything that is not a plain number ≥ 1 (`0.55 !important`, `55%`) fails.
    const low = values.filter((v) => !(Number(v) >= 1))
    assert.deepEqual(low, [], `${selector} { opacity: ${low.join(' / ')} }`)
  })
}

test('the terminal theme mirrors the palette it shares with styles.css', () => {
  const block = (scheme) => {
    const m = TERMINAL.match(new RegExp(`\\b${scheme}: \\{([^}]*)\\}`))
    assert.ok(m, `TERMINAL_THEME.${scheme} in TerminalSidebar.tsx`)
    return Object.fromEntries([...m[1].matchAll(/(\w+): '(#[0-9a-fA-F]{6})'/g)].map(([, k, v]) => [k, v.toLowerCase()]))
  }
  const mirrors = { background: 'app', foreground: 'text', red: 'red', green: 'green', yellow: 'yellow', blue: 'accent', cyan: 'code' }
  for (const scheme of /** @type {const} */ (['dark', 'light'])) {
    const term = block(scheme)
    for (const [key, token] of Object.entries(mirrors)) assert.equal(term[key], PALETTES[scheme][token], `${scheme} ${key} = --${token}`)
  }
  // Dark only: the light terminal darkens its greys on purpose (white text on
  // a white page), so its brightBlack is not --faint; it just has to be AA too.
  assert.equal(block('dark').brightBlack, PALETTES.dark.faint, 'dark brightBlack = dark --faint')
  assert.ok(contrast(block('light').brightBlack, PALETTES.light.app) >= AA_TEXT, 'light brightBlack on --app')
})
