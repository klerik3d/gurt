# UI microcopy: one casing rule

Decision (agreed with the owner): every short piece of UI text is written in
sentence case: the first word capitalised, the rest lowercase except proper
names. That covers `title=` tooltips, `aria-label`, `CopyButton title`,
`<InfoDot text>`, button and menu-item text, chip values, `<Modal title>`,
`confirmDialog({ title, confirmText, cancelText })`, command-palette titles, and the empty, loading
and not-found notes that stand in for a pane's or list's content.
A full stop only appears when the text is more than one sentence.

| Kind | Case | Full stop | Example |
|---|---|---|---|
| Button, menu item, chip value | Sentence case | Never | `Commit & push`, `Make default`, `Open in terminal`, `On` |
| `aria-label` | Sentence case | Never | `Move ${q.item} up`, `Cron schedule` |
| Short tooltip (names the action) | Sentence case | Never | `Close`, `Copy message`, `Delete workspace` |
| Hint, one sentence (tooltip, `InfoDot`) | Sentence case | No | `Sent by gurt once the plan limit resets — cancel it to resume by hand` |
| Hint, several sentences | Sentence case | After every sentence, the last one too | `Hold the queue: no update or merge starts. Running steps finish.` |
| Modal title, dialog title, palette entry | Sentence case | Never | `Delete proactive agent`, `New session…` |
| Dialog buttons (`confirmText`, `cancelText`) | Sentence case | Never | `Delete`, `Discard changes`, `Keep editing` |
| Empty, loading and not-found note | Sentence case | None for one sentence; after every sentence when there are several | `No runs yet`, `Loading diff…`, `Select a scope to browse its files` |

Rules:

- **Proper names keep their capitals anywhere in the text.** That means products and brands (`GitHub`,
  `Docker Desktop`, `Jenkins`), acronyms (`PR`, `CI`, `MCP`, `URL`, `API`, `HEAD`, `OAuth`), and gurt's own
  places and controls named by their label (`the Review tab`, `the Diff view`,
  `Settings → Environments`, `Merge into main`). Generic nouns stay lowercase:
  `Open in terminal`, `Commit & create PR`, `own URL`.
- **Some words keep their case even as the first word.** The product name `gurt` (`gurt pushes the branch`),
  and code: identifiers, files, commands and flags (`complete`, `workspace.json`, `npm package`,
  `uvx, docker, …`, `--signoff`). Put code in backticks when the text renders it as code. Only `gurt`
  should start a sentence on purpose; for other lowercase words, rewrite the sentence.
- **Text that starts with a value** (`${f.status} ${f.path}`, `${c.name} — click to remove`) takes its first
  letter from the data. The words after it follow the rule as a continuation (lowercase after `—`, `·`, `:`).
- **The full stop.** Text with one sentence has no full stop, even a full clause with `:` or `—`. Text with
  several sentences ends every sentence with one, including the last. `…` (an action that asks more) and
  `?` are part of the words and stay.
- **One action, one wording.**
  - The tooltip of an icon button uses the same words as the dialog it opens. For example, `Delete orchestrator`
    on the icon and `Delete orchestrator` as the confirm title, not `delete this orchestrator`.
  - `aria-label` uses the title's words. It may name the object (`Close ${path}`, `Move ${q.item} up`). The
    title may add the shortcut (`Close · ⌘W`).
  - A toggle with `aria-pressed` names its "on" state in `aria-label` (`Overlay usage and time bars`).
  - The `aria-label` never drops information the title has (`Shell exited (1)`, not `Exited`).
- **Hints are written to stand on their own.** A hint that is also joined into a longer title
  (`` `${role} session — ${info.hint}` `` in `tags.tsx`) is still capitalised. The composite joins with a line
  break (`` `${role} session\n${info.hint}` ``), as `tags.tsx` already does for repository lists.
- **Notes stand in for content that is empty, still loading or gone.** That covers the
  `sb-empty`, `tp-empty`, `tp-dashed`, `menu-empty`, `cmp-menu-empty`, `pane-note`, `diff-files-empty`,
  `archive-empty`, `terminal-empty` and `dash-col-empty` texts, `PickerField`'s `emptyText` and its
  fallbacks, and the main-pane `.placeholder-text` hints (`Select a session on the left, or press ⌘K to
  get started`). A note with several sentences ends each one with a full stop (`No orchestrators yet. An
  orchestrator is … “+” to add one.`). A note that starts with a value (`` `${id} · loading…` ``) takes its first
  letter from the data, like any other text.
- **Not covered:**
  - Status words of the one status grammar stay lowercase. That is `SESSION_DOT`/`FLOW_DOT`/`CONTAINER_DOT`
    labels in `status.ts`, `statusMark` shorts, `configSummary`, and role, access and network names
    (`needs you`, `queued`, `executor`, `internal`). They are values, shown inline in row meta as well as on a
    dot's hover.
  - Uppercase section labels (`.seclabel`, see `design-type.md` letter-spacing).
  - Dialog message bodies and inline prose (problems, hints under a switch). They are ordinary sentences and
    follow ordinary prose.
- **Where it comes from:**
  - Apple HIG, *Offering help → tooltips*: "Use sentence case … omit ending punctuation" on complete
    sentences.
  - Microsoft Writing Style Guide, *Capitalization*: capitalize the first word of a UI label and proper
    nouns, lowercase the rest; "Don't use all lowercase as a design choice".
  - Material (writing guide): sentence case for labels and menu items; no full stop on a single sentence
    in labels and hover text, full stops when there are several.
  - GNOME HIG agrees on full stops (only when several sentences are needed). But it prescribes header
    capitalisation for buttons and tooltips, so it supports the full-stop rule, not the casing.
- **Why not "sentence case for actions, lowercase for long hints":**
  - It needs a boundary nobody can see. Many tooltips switch between an action and a hint in one ternary
    (`a run is going` / `start one run now, whatever the schedule says`), so one control would change
    register between states.
  - It splits neighbours: `Remove image` next to `remove this message and everything after it…` in the
    same chat toolbar.
  - It saves nothing. It changes 229 strings against 235, because `dpm/ui` and the `InfoDot` texts, 80 hints
    in all, are already capitalised sentences and would have to be lowercased.
  - A grep can't check it, because "long" isn't something a regex can see.
  - It goes against all four guides above (Microsoft explicitly).

Check (allows lowercase starts with `gurt`, `npm`, `uvx`, `docker`, a backtick and `--`). The
third command also reports the five inline prose hints in `NotificationsSection.tsx`, which render
as field descriptions:

```sh
W='(gurt|npm|uvx|docker)\b|`|--'
git grep -nIE '(title|aria-label)="[a-z]' -- 'src/renderer/*.tsx' 'src/dpm/ui/*.tsx' | grep -vE "=\"($W)"
git grep -nIE "(title|aria-label)=\{['\`][a-z]|(title|aria-label)=\{[^}]*\? *['\`][a-z]" -- 'src/renderer/*.tsx' 'src/dpm/ui/*.tsx' | grep -vE "['\`]($W)"
git grep -nIE "\b(title|confirmText|cancelText|hint)(: | = )['\`][a-z]" -- 'src/renderer/*.ts' 'src/renderer/*.tsx' 'src/dpm/ui/*.ts' 'src/dpm/ui/*.tsx' | grep -vE "['\`]($W)"
N='placeholder-text|(tp|sb|menu|cmp-menu|diff-files|archive|terminal|dash-col)-empty|archive-empty-list|tp-dashed|pane-note'
git grep -nIE "className=\"($N)( [a-z-]+)*\"[^>]*>(\{[^}]*[?:&] *['\`])?[a-z]|emptyText=\"[a-z]" -- 'src/renderer/*.tsx' 'src/dpm/ui/*.tsx' 'src/rpm/ui/*.tsx' | grep -vE ">($W)|=\"($W)"
git grep -nIE -A1 "className=\"($N)( [a-z-]+)*\"[^>]*>$" -- 'src/renderer/*.tsx' 'src/dpm/ui/*.tsx' 'src/rpm/ui/*.tsx' | grep -E "^[^ ]+-[0-9]+-\s*(\{[^}]*[?:&] *['\`])?[a-z]" | grep -vE -- "-[0-9]+-\s*($W)"
```

The first line covers static `title`, `aria-label` and `CopyButton title`. The second covers one-line
dynamic ones (`` title={`…`} ``, `title={x ? '…' : '…'}`). The third covers `title:` / `hint:` in tables
(`deliveryLabels.ts`, the palette, `tags.tsx`), `confirmDialog` options and the `CopyButton` default.
The last two cover notes: the first of them finds a note whose text, or a `cond ? '…' : '…'` /
`` cond && `…` `` in it, starts on the line of its `className`, plus `emptyText="…"`. The second finds
one whose text starts on the next line (the `.placeholder-text` hints, the longer `sb-empty` notes).

grep is line-based. It doesn't see:

- a `title={…}` whose strings sit on later lines (`Chat.tsx`, the send button);
- button and menu-item text (the JSX children are on their own lines);
- chip values built by a helper (`dpm/ui/Settings.tsx`);
- a note whose ternary spans lines (`PickerField`'s `Nothing matches …` / `Everything is already picked`
  fallbacks), and notes outside the classes above (the `faint` `Loading…` spans in `DeliveryTab.tsx` and
  `ReviewTab.tsx`, the `No logs yet` and `No output yet` placeholders in log boxes);
- full stops.

Review those by eye. The status words are `label:` in `status.ts` and are not matched on purpose.
