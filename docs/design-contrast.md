# Text contrast: WCAG 2.2 AA on every surface

## Decision

**APPROVED — option A** (lift `--faint`), with the status-colour fixes and the
four opacity replacements below. Applied in `src/renderer/src/styles.css` and
`TERMINAL_THEME` in `TerminalSidebar.tsx`; checked by
`scripts/design-contrast.test.mjs`. The tables under "Where it failed"
and "Options" record the state before the change and the options considered.

Rules:

- A text token (`--text`, `--dim`, `--faint`, `--accent`, `--code`, `--green`,
  `--yellow`, `--red`) reaches **4.5:1** (SC 1.4.3) on every surface token it
  can sit on: `--app`, `--surface`, `--panel`, `--hover`. `--hover` counts:
  every row that carries meta text also has a hover fill. The large-text 3:1
  exception does not apply in practice — `--faint` text is 10–13px.
- Button size classes (`.btn-xs`, `.btn-sm`) control geometry and type.
  Keep muted compact text scoped to neutral buttons. Primary and danger
  buttons keep `--on-accent` and `--on-red` respectively at every size,
  including on hover.
- Non-text UI that has to be seen to be used (status dots, focus and input
  borders, icons that stand next to text) reaches **3:1** (SC 1.4.11).
  Decoration (scrollbar thumbs, the resizer grip, hover-only dashed borders) is
  not bound.
- No `opacity` below 1 on a row or element that carries readable text.
  Opacity fades the text and its background together, so a token that passes
  on its own drops under AA inside it. Use a colour token instead.
- Exempt: disabled controls dimmed by `--op-disabled` (docs/design-disabled.md).
  SC 1.4.3 excludes inactive components.

Check:

```sh
node --test scripts/design-contrast.test.mjs
```

It reads both palette blocks from `styles.css`, measures every text token on
every surface, and asserts every pair is ≥ 4.5:1. It also requires that the
rows below set no opacity, that size classes leave button colours alone,
that primary and danger pairs pass at rest and on hover, that explicit
hex palette token pairs declared together in a rule pass, and that `TERMINAL_THEME` mirrors the palette
(`background`=`--app`, `foreground`=`--text`, the status colours, and the
dark `brightBlack`=`--faint`). There are no `todo` entries: a regression fails
the suite.

## Where it failed (before this change)

Ratios are WCAG 2.x relative-luminance contrast, measured from `styles.css`.

| Theme | Token | Value | `--app` | `--surface` | `--panel` | `--hover` |
|---|---|---|---|---|---|---|
| dark | `--text` | #eae8e4 | 15.66 | 14.36 | 13.62 | 12.18 |
| dark | `--dim` | #a3a099 | 7.34 | 6.73 | 6.39 | 5.71 |
| dark | `--faint` | #726e66 | **3.77** | **3.46** | **3.28** | **2.94** |
| dark | `--red` | #e5544b | 5.20 | 4.77 | 4.53 | **4.05** |
| light | `--text` | #1d1c1a | 17.03 | 15.76 | 14.70 | 13.55 |
| light | `--dim` | #57534c | 7.64 | 7.07 | 6.60 | 6.09 |
| light | `--faint` | #858076 | **3.93** | **3.63** | **3.39** | **3.13** |
| light | `--accent` | #1a6ccc | 5.17 | 4.79 | **4.46** | **4.12** |
| light | `--code` | #0e7568 | 5.58 | 5.16 | 4.82 | **4.44** |
| light | `--green` | #2b7f41 | 4.98 | 4.61 | **4.30** | **3.97** |
| light | `--yellow` | #946000 | 5.34 | 4.94 | 4.61 | **4.25** |
| light | `--red` | #c4362c | 5.37 | 4.97 | 4.63 | **4.27** |

Every other dark status colour passes everywhere (lowest: `--accent` 5.68 on
`--hover`).

Opacity on text rows (effective ratio of the text inside):

| Rule | Opacity | dark | light |
|---|---|---|---|
| `.notif-row.read` (`--text` / `--dim` / `--faint` on `--surface`) | 0.55 | 5.16 / **2.93** / **1.92** | **3.75** / **2.53** / **1.89** |
| `.wc-row.wc-pending` (label and detail `--dim`, `--surface` row on `--app`) | 0.45 | **2.3** | **2.05** |
| `.rpm-n` (filter count, `--dim` on `--surface`) | 0.75 | **4.35** | **3.85** |
| `.dpm-tab-preview .dpm-card-next` (`--text` / `--dim` / `--faint` on `--surface`) | 0.75 | 8.5 / **4.35** / **2.5** | 7.1 / **3.85** / **2.5** |

`--faint` is the colour of ~100 text rules: `.set-note`, `.notif-ts`,
`.file-breadcrumb`, `.file-statusbar`, `.archive-meta dt`, `.archive-empty`,
`.terminal-empty`, `.rpm-st-off`, `.dash-meter-toggle`, the `.faint` utility
the DPM/RPM views use for meta, the code editor gutter (`codeEditor.ts`), and
the sidebar row meta and empty states of docs/design-sidebar-rows.md.

## Options for `--faint`

Chosen: **(A)**. With it the scrollbar thumbs, the resizer grip and the dashed
hover borders are lighter than before — that is the accepted cost.

**(A) Lift `--faint` to an AA value.** The smallest step from today's value
toward `--dim` (a straight sRGB mix) that passes on `--hover`:

| Theme | Now | Proposed | `--app` | `--surface` | `--panel` | `--hover` | vs `--dim` |
|---|---|---|---|---|---|---|---|
| dark | #726e66 | **#918d86** | 5.80 | 5.32 | 5.05 | 4.51 | 1.27 (now 1.94) |
| light | #858076 | **#6b665e** | 5.70 | 5.27 | 4.91 | 4.53 | 1.34 (now 1.95) |

One line per theme, no other edits. Cost: everything else painted with
`--faint` lightens too — scrollbar thumbs, the sidebar resizer grip, the
dashed hover borders — so the chrome gets louder, not only the text.

**(B) Split: a text-safe `--faint` plus a decorative `--faint-deco`.**
`--faint` takes the (A) values; a new `--faint-deco` keeps today's values
(#726e66 / #858076) for pure decoration only:

| Selector | Use | Proposed token |
|---|---|---|
| `::-webkit-scrollbar-thumb`, `:hover` | scrollbar thumb (40% / 60% mix) | `--faint-deco` |
| `.sidebar-resizer::before` | resizer grip dots | `--faint-deco` |
| `.chip-dashed.clickable:hover` | dashed border on hover | `--faint-deco` |

State marks are non-text UI bound by 3:1, and the old value gives 2.94 on
dark `--hover`. They stay on the text-safe `--faint` (≥ 4.5 everywhere):

| Selector | Use | Why it cannot be decoration |
|---|---|---|
| `.terminal-exited` | exited-terminal dot | the only visible exit marker: the tab keeps its title, the dot carries the title/aria-label |
| `.dot-faint` | grey status dot (idle, pending, ended) | the state in many rows is shown by the dot alone |
| `.diff-repo-dot` | "no changes" repo dot | state otherwise only in its tooltip |
| `.dpm-stage-mark` border | ring of a stage not yet reached | `aria-hidden`; the ring is how the stage reads as pending |

These marks lighten exactly as under (A); the difference between (A) and (B)
is the scrollbar, the grip and the dashed hover border.

All ~100 text rules keep `var(--faint)` and need no edit — the name keeps
meaning "the quietest text", as docs/design-sidebar-rows.md already uses it.
`TERMINAL_THEME.dark.brightBlack` follows `--faint` (it is terminal text). The
light terminal's `brightBlack` is already #6b675f, a hair from the proposed
light `--faint` #6b665e (1.01:1) — the terminal reached the same value on its
own.

**(C) Leave it and document an exemption.** Declare `--faint` "incidental"
text and keep 2.94–3.93. Cheapest, but it is not an exemption WCAG offers:
timestamps, breadcrumbs, file status, empty states and settings notes carry
content. docs/design-mobile-app.md §5.7 already asks for AA on `--faint`.

### Recommendation was (B); the owner chose (A)

- It fixes the text (SC 1.4.3) and the state marks (SC 1.4.11), and leaves
  the purely decorative chrome as the owner tuned it. (A) also brightens
  scrollbars, the grip and dashed borders, which no rule asks for.
- It is cheap: one new token, three selector edits; the ~100 text rules
  and the docs that name `--faint` stay as they are.
- The hierarchy `--text` > `--dim` > `--faint` stays ordered (the check
  asserts it on every surface), but the `--dim`/`--faint` step narrows to
  1.27:1 (dark) and 1.34:1 (light). That is the price of AA on `--hover`: the
  floor is 4.5 and `--dim` sits at 5.71. It stays readable as a step because
  `--faint` text is also smaller (10–11px, often mono) than `--dim` text
  (12–13px). If the owner finds it too close on screen, the optional second
  step is to lift `--dim` too:

  | Theme | `--dim` now | optional | `--dim` vs `--text` | `--dim` vs new `--faint` |
  |---|---|---|---|---|
  | dark | #a3a099 | #aaa7a0 | 1.96 (now 2.13) | 1.38 |
  | dark | #a3a099 | #b0ada6 | 1.83 | 1.47 |
  | light | #57534c | #4f4b45 | 1.97 (now 2.23) | 1.52 |
  | light | #57534c | #4a4640 | 1.82 | 1.65 |

## Status colours

The smallest darkening (light) or lightening (dark) that passes on all four
surfaces; hue kept.

| Theme | Token | Now | Proposed | `--app` / `--surface` / `--panel` / `--hover` |
|---|---|---|---|---|
| light | `--accent` | #1a6ccc | #1866c0 | 5.67 / 5.25 / 4.90 / 4.52 |
| light | `--code` | #0e7568 | #0e7467 | 5.66 / 5.23 / 4.88 / 4.50 |
| light | `--green` | #2b7f41 | #28753c | 5.68 / 5.25 / 4.90 / 4.52 |
| light | `--yellow` | #946000 | #8e5c00 | 5.70 / 5.28 / 4.92 / 4.54 |
| light | `--red` | #c4362c | #bc342a | 5.73 / 5.30 / 4.95 / 4.56 |
| dark | `--red` | #e5544b | #e8655d | 5.88 / 5.40 / 5.12 / 4.58 |

Light `--on-accent` (#fff) stays fine on the new accent (5.67). Dark `--red`
is also the fill of the danger buttons, where `--on-red` (#fff) is already
**3.68** and would drop to 3.26 on #e8655d; with the lift, `--on-red` should
become #0c0b0a (6.04, the dark `--on-accent`) and `--red-hover` move off
#ec6a62 (1.05 from the new red) to about #ef7a72. The light block does not
declare `--on-red` today and inherits it from `:root`, so the same change has
to add `--on-red: #fff` to `:root[data-theme='light']`. White on the light
fills gives 5.73 on #bc342a and 6.81 on `--red-hover` #a82e25; the inherited
#0c0b0a would give 3.43 and 2.89. `TERMINAL_THEME` mirrors
these colours and has to follow — the check fails if it does not.

## Opacity on text rows

Applied. `.notif-row.read` also draws its dot hollow, so read vs unread is
detail colour plus the dot. `.wc-row.wc-pending` keeps the hollow `dot-faint`
the wizard already drew.

| Rule | Now | Proposed |
|---|---|---|
| `.notif-row.read` | `opacity: 0.55` | drop the opacity; `.notif-row.read .notif-detail { color: var(--dim) }`. Read vs unread is then the detail colour (`--text` → `--dim`) plus the dot. `--dim` on `--surface`/`--hover`: 6.73/5.71 dark, 7.07/6.09 light. |
| `.wc-row.wc-pending` | `opacity: 0.45` | drop the opacity; label stays `--dim`, `.wc-row.wc-pending .wc-row-detail { color: var(--faint) }`, and the row's border stays `--border` (the answered states colour theirs). |
| `.rpm-n` | `opacity: 0.75` | drop it; `color: var(--faint)` on the count, `.chip-btn.on .rpm-n { color: inherit }` (on the accent fill). |
| `.dpm-tab-preview .dpm-card-next` | `opacity: 0.75` | drop it; mark the preview with a dashed `--border2` outline and keep its text on its own tokens (`--text` / `--dim` / `--faint`), undimmed. |

## Not covered here

- `--border`/`--border2` as input borders (1.06–1.74:1): SC 1.4.11 asks 3:1
  for a control boundary when it is the only thing that identifies the
  control. Most inputs here also have a fill or a label; a separate pass.
- Text on fills (`--on-accent`, `--on-red`, badges, `.chip-btn.on`) beyond the
  dark `--on-red` note above.
- The mobile app (docs/design-mobile-app.md) inherits the decision but is
  checked in its own repository.
