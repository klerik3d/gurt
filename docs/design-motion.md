# Transition durations: two tokens

Decision (agreed with the owner): every `transition` in the renderer takes its
duration from two tokens defined in `:root` of
`src/renderer/src/styles.css`, next to the radii. Easing stays `ease`.

| Token | Value | Typical use |
|---|---|---|
| `--dur-fast` | 120ms | hover, colour, border, opacity fades |
| `--dur-base` | 200ms | movement and size: transform, width, slide-ins |

Rules:

- New transitions use only `var(--dur-*)`. No raw `ms` in a `transition`
  outside `:root`.
- Keyframe animations (`pulse`, `ts-pulse`, `diff-refresh`, `pinned-swap`)
  keep their own durations; only `transition` is covered.

Check (should print nothing; transitions can span several lines, hence the
second pattern, which also matches nothing else in the file today):

```sh
grep -nE "transition[^;]*[0-9]ms" src/renderer/src/styles.css
grep -nE "^\s+[a-z-]+ [0-9]+ms" src/renderer/src/styles.css
```

## Reduced motion

**Decision.** Honor the OS preference across the renderer with one
`@media (prefers-reduced-motion: reduce)` block near the motion tokens.

**Rules**

- Set `--dur-fast` and `--dur-base` to `0ms` in the block so transitions
  complete immediately.
- Disable the infinite animations on `.dot-pulse`, `.env-building`,
  `.diff-refreshing`, and `.ts-item.ts-running`, plus the pinned request text
  fade on `.pinned-req-text`.
- Keep a static cue for activity, such as status colour, the building label,
  or the disabled refresh button.

**Check.** The first command should print exactly one hit. Every selector
identified by the second command must appear in that block.

```sh
grep -n 'prefers-reduced-motion' src/renderer/src/styles.css
grep -nE 'animation:[^;]*infinite' src/renderer/src/styles.css
```
