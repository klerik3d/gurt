# Settings editors: one required-field rule

**Status: proposal, waiting for the owner's agreement.** Nothing below is
agreed yet. The code change that applies it is a separate commit, so either
half can be taken without the other.

## The problem

The six Settings editors (`src/renderer/src/components/settings/`) handle a
missing or wrong value in three different ways:

| Editor | What happens today |
|---|---|
| Environments (`EnvModal`) | Save is greyed out while the name is empty. Nothing says why, and the name is not marked required. The config check (`validateEnvConfig`) shows its message at the bottom from the moment the editor opens: a new environment opens with "an image or a Dockerfile is required". |
| Repos (`RepoModal`) | Save is greyed out while the name or the URL is empty. Nothing says why. |
| MCP servers (`McpServerModal`) | Save and Test are greyed out while the entry is invalid. The reason appears at the bottom only once the ID, URL, package or command has something in it (`filledIn`). |
| Skills (`SkillModal`) | Save is greyed out while the entry is invalid. The reason appears at the bottom at once, so a new skill opens with "a skill needs a name". |
| Clients (card) | Save stays enabled. The check runs on click, and the message ("label must not be empty") appears at the bottom of the card. |
| Credentials (card) | Same as Clients ("name must not be empty", "token must not be empty"). |

A greyed-out Save with no reason is a dead end: the user cannot tell what to
fix, a keyboard user cannot even reach the button, and a screen reader says
only "dimmed". A message shown before the user has typed anything tells them
off for something they have not done yet.

## Decision (proposed)

Save stays enabled. Clicking it checks the form. If something is wrong, the
message appears under the field it is about, focus moves to that field, and
nothing is sent.

Rules:

- **Save is never disabled because of what is in the form.** It is disabled
  only while the editor is busy (a save or delete in flight, `useBusy`) or
  still loading what it edits (the Skills editor fetching `SKILL.md`). The
  same goes for the MCP editor's Test: it checks the form the way Save does.
- **On a failed Save:**
  - every problem is shown under its own field, in a `.error` with an id;
  - the field gets `aria-invalid="true"` and `aria-describedby` pointing at
    that message;
  - focus moves to the first field with a message from this check, in the
    order they appear on screen (a closed `<details>` around it is opened
    first). Those fields carry `data-problem`; a field marked invalid for
    another reason (the MCP snippet box after a failed paste) does not take
    focus;
  - nothing is sent.

  The message is not a live region: focus lands on the field, and the screen
  reader reads the message as the field's description.
- **Only what is on screen is checked.** A value the user cannot see does
  not block Save: the Environments build args are checked only while the
  Dockerfile source is picked, because they are only saved with it.
- **A problem that is not about one field** (the MCP editor's "this credential
  does not resolve", a config error the editor cannot pin on a field) is shown
  in the form, above the action error, with `tabIndex={-1}` and
  `data-form-problem`. When no field is invalid, focus goes there.
- **Errors only the backend can produce** (the save or delete failed, a name
  is taken on disk, a credential could not be verified) stay where they are
  now: in the bottom `.error` with `role="alert"`, shown after the action.
- **Required fields say so.** Their label row carries a `required` hint
  (`<span className="fld-hint">required</span>` next to the `seclabel`, as the
  Dockerfile field already does), and the input carries
  `aria-required="true"`. A label wrapping the hint gives the input an
  accessible name like "NAME required". Only the required fields are marked:
  in these editors most fields are optional.
- **When messages may appear:**
  - A *required* field that is empty is reported only after the first Save
    (or Test). A new editor opens without any message.
  - A problem with *what is in* a field (a bad URL, a taken name, a malformed
    `KEY=VALUE` line) may show while the user types, but only once the field
    holds a value. A field holds a value only if the user typed it or it was
    loaded from the stored entry. This is the MCP `filledIn` idea, applied
    per field and in every editor that validates as you type. An editor that
    checks content only on Save (Clients, Credentials) is fine too.
  - After the first Save, every message updates as the user types, and goes
    away when the field is fixed.
  - A new attempt (opening another card, reopening the editor) starts again
    with no messages.
- **Messages follow [design-copy.md](design-copy.md).** They are in sentence
  case, have no full stop, and say what to do, naming the field: `Enter a
  name`, `Enter the repository URL`, `Choose a provider`. These are the
  messages each editor writes itself. Messages that come from a shared
  validator are shown as the validator words them (see "Not covered").

What each editor requires:

| Editor | Required | Message when empty |
|---|---|---|
| Environments | Name; Image or Dockerfile (whichever source is picked) | `Enter a name`, `Enter an image`, `Enter a Dockerfile` |
| Repos | Name; Repository URL (not for a new local repo) | `Enter a name`, `Enter the repository URL` |
| MCP servers | ID; Endpoint URL, Package or Command (by transport) | `Enter an ID`, `Enter the endpoint URL`, `Enter a package`, `Enter a command` |
| Skills | Name; SKILL.md | `Enter a name`, `Enter the SKILL.md document` |
| Clients | Label | `Enter a label` |
| Credentials | Name; a new entry's secret field (`token`, `token / api key`); a provider, for Sign in | `Enter a name`, `Enter the token`, `Choose a provider` |

## Where it comes from

- GOV.UK Design System, *Button*: "Avoid disabling buttons, as they can be
  confusing… If you disable a button, … explain why." *Error message* and
  *Error summary*: validate when the form is submitted, put the message next
  to the field, and move focus to the summary or the first field with an
  error. These editors have at most a handful of fields on screen, so focus
  goes to the field and there is no summary.
- Nielsen Norman Group, on disabled buttons: a disabled control has to say
  why it is disabled, or users don't know how to go on.
- WCAG 2.2 SC 3.3.1 *Error Identification*: the field in error is identified
  and the error is described in text. SC 3.3.2 *Labels or Instructions*:
  required fields are marked before the user submits.

## Not covered

- **Rewording the shared validators.** `validateEnvConfig`, `validateMcpEntry`
  and `skillNameProblem`/`validateSkillDoc` live in `src/shared/` and are also
  the store's own errors in main. Their messages (`url "xyz" is not a valid
  URL`, `env key "1X" is not a valid variable name`) start in lowercase and do
  not say what to do. Bringing them under design-copy.md is a follow-up.
  This proposal only puts the editors' own required-field checks in front of
  them, so the most common message reads `Enter a name` and not
  `id must not be empty`.
- **One problem at a time from a validator.** Those validators return only
  their first problem. While a required field is empty, a problem further
  down the form is not reported until the empty field is filled in. The
  editors' own required checks are not limited this way: they are reported
  together.
- **Existing `(optional)` marks.** The MCP editor's `NAME (OPTIONAL)` and the
  credential field labels `username (optional)` and `api key (optional)` say
  what is optional rather than what is required. They are not wrong, so they
  stay. The question for the owner: keep both conventions, or drop the
  `(optional)` marks now that the required fields are marked?
- **Buttons that need something the form does not have yet.** Examples are
  Detect Dockerfiles without a default repository and MCP Sign in without a
  URL. They are side actions, not the form's submit, and they stay disabled.
  Detect already explains why in its `title`; Sign in does not yet.
- **Other forms.** Only the six Settings editors are covered. Other forms are
  not: the new-credential form inside Repos and Clients (`NewCredentialForm`),
  the publish dialog, the masking and machine sections.

## Check

The six editors, for the commands below (bash):

```sh
F=(src/renderer/src/components/settings/{Environments,Repos,McpServers,Skills,Clients,Credentials}Section.tsx)
```

Save and Test are not disabled on what is in the form (should print nothing):

```sh
git grep -nE 'disabled=\{[^}]*(valid|invalid|Problem|credError)' -- "${F[@]}"
```

No editor writes its own "must not be empty" (should print nothing;
`NewCredentialForm.tsx` is not covered and still does):

```sh
git grep -nE "'[^']*must not be empty'" -- "${F[@]}"
```

Every required field is marked, so each of the six files prints a count of at
least 1:

```sh
git grep -c aria-required -- "${F[@]}"
```

grep cannot see whether a message sits under its field or whether focus moves
to it. `scripts/settings-a11y.test.mjs` checks that a shown message is tied
to its field, and that a new editor opens with no message and Save enabled.
Check the focus by hand in the app.
