# Invocations and the journal (AIM, step 1)

Status: implemented. Tests: `scripts/aim-core.test.mjs`,
`scripts/invocation-door.test.mjs`, `scripts/aim-start-by.test.mjs`,
`scripts/aim-invocations.test.mjs`, `scripts/ledger-cli.test.mjs`.

## 1. Why

A prompt reaches a session's queue from many places, and each used to mark where
it came from in its own way (the growing `origin` union, `carry`, `continues`,
`ranOrigin`, `rpmTaken`…). "Why did the agent get this turn, who called it, how
did it end" could not be answered from the code or from the data.

Step 1 does two things and only two:

1. **One door.** All work Gurt puts into a session passes through one module,
   `src/main/sessions/invocations.ts`. Every submission says **who** (actor),
   **in the name of what** (cause: the process instance and its step) and
   **which kind of turn** it starts. The unit is an **Invocation**: one request
   to a session; inside it one or more turns (round-trips to the agent).
2. **A journal on disk.** Every event of the door and every turn is one line of
   JSONL with those fields. There is no UI — a file and a small reader script.

**Behaviour does not change.** The same texts reach the agent, in the same order,
through the same queue; reminders, limits and restarts are decided as before. The
new fields travel beside the old ones.

## 2. Terms

- **Invocation** — `inv:<sessionId>:<n>`, `n` from the session's own counter
  (`Session.invSeq`, persisted, never reset). Opened by a submission, it lives
  until its last turn ends; a limit cut or a restart keeps it open, and the
  continuation belongs to the same invocation.
- **Actor** — who asked: `user`; `process` (`rpm`, `dpm`, `watchers`,
  `proactive`; `id` is a string, not a union, with the process instance beside
  it); `agent` (reserved for `create_session` drafts, not produced yet);
  `unknown` (records written before step 1).
- **Cause** — what the work belongs to: `correlation` (the process instance, or
  the session itself for attended work) and the process's own `step` key, verbatim.
- **Turn kind** — `initial` (the first turn of an invocation), `nudge` (the
  turn-contract reminder), `continue` (after a plan limit), `resume` (after an
  application restart).
- **Via** — where in the code the work entered (`user`, `start`, `rpm`, `dpm`,
  `wake`, `limit-continue`, `restore-continue`, `restart-resume`). For debugging
  and counting; never branched on.

Correlation formats (spelled only in `src/shared/aim/cause.ts` and
`invocations.ts`; a test holds that):

| actor | correlation | step |
| --- | --- | --- |
| user | `session:<id>` | — |
| RPM | `rpm:<executor>#<run>` | the step key `<executor>:<run>:<step>` |
| DPM | `dpm:<ws>/<task>/<repo>#<n>` | the step key `<repo>:<n>:<step>` |
| watcher | `watcher:<ws>/<task>` | `wake:<setAt>` |
| proactive | `proactive:<ws>/<agent>` | — |

Step keys are parsed from the end (an executor id may hold `:`). A key that does
not parse is filed as `rpm:?` / `dpm:?` with the key verbatim, and logged
(`aim.cause.unparsed`); it never throws.

## 3. The door

`src/main/sessions/invocations.ts` is the **only** module that changes
`Session.pending` and the only one that mints invocation ids. Operations:

| operation | what it does |
| --- | --- |
| `submit` | a new invocation, queued (back or front); writes `invocation.submitted` |
| `submitStart` | the start prompt (not queued): mints the id, returns the tag `runPrompt` takes |
| `queueContinuation` | a `continue` / `resume` of the session's open invocation, queued; writes `invocation.continued`. With none open (a record from before step 1): a new legacy invocation, actor `unknown` |
| `takeNext` | the drain's take |
| `drop` | every removal, with a closed `DropReason`; writes `invocation.dropped` per removed item that carries a tag |
| `restoreQueue` | puts a queue back as it was (a rollback path); no events |

Each queued prompt carries `PendingPrompt.inv` (also persisted in
`sessions.json`); `runPrompt` opens the session's `openInv` from it before its
first await, `sendTurn` counts a round-trip in it, and `runPrompt`'s `finally`
closes it — keeping it open only while a continuation of it waits in the queue.

`scripts/invocation-door.test.mjs` enforces, over the parsed sources: the agent
is asked in exactly one place (`protocol.prompt(` in `turns.ts`); the queue is
changed only in `invocations.ts` (bar two named exceptions that normalize saved
records — see As built); correlation formats are spelled only in the two files.

`SessionInfo.started` (`{ actor, cause }`) records who queued or ran the session
last; `SessionManager.run`, `.enqueue` and `queue.startNowOrQueue` take it as a
required `by`. It is never copied by duplicate, recreate or branch.

## 4. The journal

`<GURT_ROOT>/ledger/<YYYY-MM>.jsonl`, one file per UTC month; kept 63 days (the
same as `usage.jsonl`), whole months dropped at start and at the first write of
a new month. Written by `src/main/aim/ledger.ts` through the store's
`appendLedger`; `readLedger` skips a torn line. A write **never rejects**: a
failure is logged (`ledger.write.fail`) and the turn goes on.

Envelope (`src/shared/aim/events.ts`, JSON Schema
`src/shared/aim/ledger.v1.schema.json`): `v`, `id`, `ts`, `type`, `actor`,
`cause`, `subject` (`session`, `workspace`, `task`, `invocation?`, `turn?` =
`<invocation>/<n>`), `data`, `legacy?`.

| event | written | awaited |
| --- | --- | --- |
| `session.started` | the session is up, before its first prompt | no |
| `invocation.submitted` | `submit`, `submitStart` (and a legacy invocation) | no |
| `invocation.continued` | `queueContinuation` | no |
| `invocation.dropped` | `drop` | no |
| `turn.started` | `sendTurn`, after the session's record is on disk, before the agent is asked | yes (never fails the turn) |
| `turn.ended` | `sendTurn`'s `finally`, right after the accounting record | no |
| `invocation.ended` | `runPrompt`'s `finally`, after the turn is settled | no |

**No texts.** Prompts, replies, tool output, `context` and `images` are never
written — only the metadata of the envelope. The one free-text field
(`stopReason`) passes the secret redactor.

Reading it: `node scripts/ledger.mjs [--root <GURT_ROOT>] [--session <id>]
[--invocation <id>] [--since 2d]` prints one line per event (`ts  type  session
invocation#turn  actor  correlation  step  data`; `*` after the actor marks a
legacy record). `TurnRecord` in `usage.jsonl` gains optional `invocation`,
`turn`, `turnKind`, `actor`, `correlation`, `step`; the dashboard is unchanged
and older records stay valid.

## 5. Not in step 1

Types of work and what a turn must produce; permissions for autonomous work;
priority classes; the full state machine of an invocation (`queued`, `held`,
`needs-attention`…) — only events in the journal; removing or reworking
`origin`, `carry`, `continues`, `ranOrigin`, `resumeOnBoot`, `rpmTaken`,
`dpmTaken`, `dpmInFlight`, `startLine`, `turnOriginOf`, `keptWhenTyping`; any
change of prompt texts, order, queue or start conditions; UI; new dependencies.

## 6. As built

Where things are:

| what | where |
| --- | --- |
| types, factories, event envelope, JSON Schema | `src/shared/aim/` (`types.ts`, `cause.ts`, `events.ts`, `ledger.v1.schema.json`) |
| the door | `src/main/sessions/invocations.ts` |
| journal writer; storage | `src/main/aim/ledger.ts`; `appendLedger` / `readLedger` / `pruneLedger` in `src/main/store.ts`; `Kernel.ledger`, handed to the session manager as `SessionEvents.ledger` |
| open invocation, round-trip counting, closing | `Session.openInv`, `Session.invTurn` (memory), `runPrompt` / `sendTurn` in `src/main/sessions/turns.ts` |
| who started a session | `SessionInfo.started`; `userStartBy` in `src/shared/aim/cause.ts` |
| reader | `scripts/ledger.mjs` |

Queue sites translated (each keeps its order and condition): typed message →
`submit` (`prompts.ts`); the user-typing filters → `drop 'user-typed'`; Stop →
`drop 'cleared'`; one row's cancel → `drop 'cancelled'`; withdrawing a wakeup →
`drop 'wake-withdrawn'`; RPM / DPM messages → `submit` (`rpm.ts`, `dpm.ts`); a
watcher's wake → `submit` (the `wakeWriting` barrier is kept), its failed write →
`drop 'write-failed'`; Pause → `drop 'paused'`; the end of a watcher → `drop
'watcher-ended'`; a limit's continue → `queueContinuation` (`'continue'`,
`'limit-continue'`; front for a role with a logical turn, back otherwise); the
restore-time continue → `'restore-continue'`; the restart resume → `'resume'`,
`'restart-resume'`, rolled back with `restoreQueue`; the drain → `takeNext`.

Drop reasons: `user-typed` (`prompts.prompt`), `cleared` (`clearPending`),
`cancelled` (`cancelPending`), `wake-withdrawn` (`dropAuto`), `paused`
(`holdWakes`), `watcher-ended` (`endWatcher`), `write-failed` (the wake's failed
write).

Exceptions to "only the door changes the queue", by file and function in the
test: `restore` in `persistence.ts` (a proactive run of a previous app life has
its *saved* queue emptied before any live session exists) and
`dropRemovedLoopData` in `store.ts` (migration of old saved records).

Deviations from the first draft of this step:

- `SessionManager.run` does not set `started` itself: it hands over to
  `startNowOrQueue`, which does (as does `enqueue`) — after the guards, so a
  session that is already running or that is refused keeps its record.
- An invocation's outcome for a role without a logical turn looks at a limit
  *before* "threw": a limit often surfaces as a thrown error, and the invocation
  must read `limited`.
- `drop` closes the session's open invocation when the dropped item was the
  only continuation waiting for it and no turn runs (typing over an automatic
  `continue`); `restore` also closes an invocation that nothing continues
  (not interrupted, nothing queued for it, no limit hold).
- The existing tests call `run` / `enqueue` without `by`; the manager tolerates
  that at run time (`started` stays unset) — only the TypeScript signature
  requires it.
- `sendTurn`'s new last parameter `turnKind` defaults to `initial`, so direct
  calls from older tests are unchanged.
- `turn.ended`'s `stopReason` is the adapter's stop reason only; the error text
  that fed the limit detector (`detail`) is not journaled.
- A torn last line in a journal file (a crash mid-append) is skipped on
  reading, and the next append starts on a fresh line, so the new event
  survives. Reads return events by timestamp (stable for equal stamps), since
  a clock set back can leave a file out of order.
- `ledger` is a reserved workspace name (the journal's directory shares the
  data root with workspaces), and `removeWorkspaceDir` refuses it for a
  workspace made before the reservation.
- At boot the kernel raises each restored session's `invSeq` to the highest
  invocation number the journal holds for it (`ledgerInvocationFloor`), so an id
  that reached the journal before its counter reached `sessions.json` is never
  issued twice.
