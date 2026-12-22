# Requirements: ACP v2 (preview), optional per session

Status: implemented (preview) · Target: gurt Electron MVP (this repo)

Key code: `src/main/acpProtocol/{types,index,negotiate,turnSignal,v1,v2}.ts`,
`src/main/acpV2.ts` (v2 schemas), `src/main/acp.ts` (v1 schemas),
`src/main/jsonrpc.ts`, `src/main/sessions/{connection,start,agentEvents,
prompts,drafts,pure,modes}.ts`, `src/shared/agentPlugin.ts`,
`src/plugins/agents/{claude-code,codex}/manifest.ts`,
`src/renderer/src/components/{ConfigTab,Chat}.tsx`. Tests:
`scripts/acp-protocol.test.mjs`, `scripts/acp-protocol-v2.test.mjs`,
`scripts/acp-v2-config.test.mjs`, `scripts/acp-v2-polish.test.mjs`.

Spec: <https://agentclientprotocol.com/rfds/v2/overview>, the Preview
announcement (2026-11-20), the v2 migration guide and JSON schema
(`@agentclientprotocol/sdk` ships it as `schema/v2/schema.json`).

## 1. Motivation

ACP v2 reshapes the protocol gurt drives every agent through: a turn is a
`state_update` lifecycle instead of one long `session/prompt` request,
messages and tool calls are upserts keyed by id, modes are gone (config
options only), the client `fs/*` / `terminal/*` methods are gone, resume
replaces load, subagents are first-class and agents may keep **background
work** running between turns. The pinned claude-code and codex adapters
already serve v2 next to v1. gurt needs to speak it before adapters drop v1,
without putting v1 sessions — the default — at any risk. So v2 is an opt-in
per session, behind a preview switch, normalized into gurt's own terms by a
per-connection protocol layer so the session manager does not care which
version is on the wire.

## 2. Decisions

Agreed with the owner before the work started; not reopened.

1. **Toggle.** Session Config tab switch "ACP v2 (preview)", default off.
   Editable only while the session is a draft, fixed at start. Persisted on
   `SessionInfo.acpVersion?: 1 | 2` (absent = 1); copies carry it.
2. **Availability.** `AgentManifest.acpV2` declares v2 support; set only for
   claude-code and codex (their pinned adapters serve v2). Other kinds: the
   switch is disabled with a short reason.
3. **Fallback.** An adapter refusing v2 (`-32022`, or an answer selecting
   version 1) does not fail the start: the session continues on v1 with one
   system chat line. The **negotiated** version is persisted separately from
   the pick (`acpSessionVersion`); a resume asks for the version the agent
   session was created under (`session/load` for v1, `session/resume` for v2).
4. **PII masking.** v2 has no client `fs/*` / `terminal/*`. With masking on
   and v2 picked: an informational notice on the Config page, nothing more.
   v2 advertises neither and installs no `acpClient`; the barrier covers chat
   only (§8).
5. **v2 must-haves:** `initialize` with `capabilities`/`info`; the turn via
   `state_update` (ends on `idle`, `stopReason` from it; `session/prompt`
   answers with `messageId` on insertion; an error on it = not inserted);
   `session/resume` without replay; tool-call upserts by `toolCallId` plus
   content chunks; message upserts and chunks by `messageId`; config options
   only (`configId`/`groupId`, `type` on `set_config_option`, always-array
   `configOptions`); the new permission shape (`title`, `subject`); patch
   semantics for `_meta`, `usage_update.cost`, `compaction_update.status`
   (claude's rate-limit state merges); `idempotencyKey` on every prompt;
   `mcpServers` with `type`; `availableCommands` from new/resume; statuses
   `cancelled` / `paused`.
6. **Background work.** `state_update.background` feeds auto-stop: a v2
   session with live background work is not idle. `requires_action` →
   `session.awaiting`.
7. **Subagents.** The root chat shows one expandable card per child with
   its title, state, messages and tool calls. The card is part of the chat log.
8. **Turn and queue semantics stay gurt's.** gurt never prompts a busy
   session. One internal "turn ended" signal, fed by the v1 prompt response
   or the v2 `idle`; the `complete` contract and its nudge, watcher wakes,
   `turnGuard`, limits/`limitedUntil`, `session.turn` and auto-stop work on
   both versions.
9. **Modes.** None in v2: `session/set_mode` is never called, the mode picker
   is hidden. Auto-allow keeps working: the plugin maps `autoAllow`/`modeId`
   onto the adapter's mode-like config option, else gurt answers
   `session/request_permission` with the allow option itself.
10. **Fork/rewind.** A v2 adapter that does not advertise fork: rewind is
    disabled for that session. No emulation.
11. **Implementation.** Own zod schemas in a separate module (`acpV2.ts`) and
    own `jsonrpc.ts`; `@agentclientprotocol/sdk/experimental/v2` is not
    adopted. Version branching lives in a per-connection protocol layer that
    normalizes v1/v2 traffic into internal events — no `if (v2)` across the
    manager. The negotiated version goes into `session.end` and the similar
    run logs; no other telemetry.

## 3. The protocol layer

`src/main/acpProtocol/` sits between one adapter connection and the session
manager. The manager never names an ACP method.

- **`AcpProtocol`** (`types.ts`), one per connection: `version` (the
  negotiated one), `capabilities` (`prompt`, `fork`, `modes`, `clientFs`,
  `clientTerminal`, `resumeReplays`), `fallback` (why v2 was refused),
  `initialize`, `newSession`, `resumeSession`, `forkSession`, `prompt`,
  `cancel`, `stopBackground`, `setMode`, `setConfigOption`, `close`.
- **`ProtocolSink`** — what the manager hands in: `onEvent(acpSessionId,
  AgentEvent)` and `onPermission(PermissionRequest) → PermissionAnswer`.
- **`AgentEvent`** — the normalized union: v1's `message_chunk`, `tool_call`,
  `tool_call_update`; v2's `message` (upsert/chunk by id), `tool_upsert`,
  `tool_content`, `subagent`, `replay_complete`, `state`, `compaction`; and
  `plan`, `commands`, `mode`, `config_options` (v1 wire shape — v2 maps
  `configId`→`id` in `v2.ts` `v1ConfigOptions`), `usage` (with `metaPatch`
  for v2), `other` (anything gurt does not handle — it still counts as the
  agent speaking).
- **The turn-ended signal** (`turnSignal.ts`): `prompt()` settles with a
  `TurnEnd { stopReason?, error?, inserted? }` and never rejects. v1 ends it
  with the `session/prompt` answer; v2 with the first `idle` transition after
  the prompt went out (an `idle` read before the answer is kept until the
  answer says "inserted"; an error answer wins). A cancelled turn on an idle
  session ends after `CANCEL_GRACE_MS`. Every turn-end reaction hangs off
  `sendTurn` awaiting it, so nothing else branches on the version.
- **No prompt into a busy v2 session:** `prompt()` holds the request while
  the session's last `state_update` is not `idle` (the agent's own cycle,
  `requires_action`, `unknown`, future states) and sends it on the next
  `idle`; a cancel drops a held prompt unsent (`inserted: false`, so a
  rewind's preface is still owed).
- **Background work** (`state` event): each root `state_update` reaches the
  manager as `{ type: 'state', state, background? }`. `background` is the
  agent's complete list (`terminal`, `tool_call`, `subagent`, or an unknown
  kind — still running work); absent means the agent does not report one.
  The manager keeps it on `Session.agentState` / `Session.background`:
  - `agentWorking(s)` (`pure.ts`) — foreground not `idle` (outside gurt's own
    turn: a cycle the agent started) or a non-empty list — makes
    `isSessionIdle` false and keeps the queue reaper away. Each change emits
    `session.agentWork`; the kernel's idle policy treats `working: false` as
    a turn end (`containers.noteIdle`) and `true` as activity.
  - The snapshot carries the count, the current list with cancellation controls,
    and `agentWorking`. The chat header opens the list with **Background (N)**.
    Each eligible row stops its own task. Main checks that the item is still
    listed and still advertises cancellation at the time of the request.
    Esc still stops the foreground and all cancellable background work from
    the chat. The list also remains available during a foreground turn.
  - `session/cancel` leaves the latest `background` list running (spec,
    `CancelSessionNotification`), so a Stop (Esc, `SessionManager.cancel`)
    and a delete also call `stopBackground`: `tool_call/cancel` and
    `terminal/cancel` for each listed item whose latest update advertises
    `capabilities.cancel` (patch semantics; a final status or `exitStatus`
    ends it), and `session/cancel` on a listed child whose `subagent_update`
    permits `cancel`. Refusals (`-32602`, already over) are ignored. Work
    that advertises nothing runs on. A permission prompt about a listed
    background tool call stays open through a Stop.
- **`requires_action` → `session.awaiting`**: "waiting on the user" is
  `awaitingUser(s)` = an open permission prompt **or** `Session.agentAwaiting`
  — a `requires_action` that lasted `REQUIRES_ACTION_GRACE_MS` (2 s). The
  grace exists because the agents report `requires_action` for every
  permission request, including the ones gurt answers itself at once (its own
  `mcp__gurt__*` tools, a gurt-answered auto-allow); without it each would
  flash "waiting" and fire a notification. Every place that changes either
  cause calls `syncAwaiting`, which emits only on a change of the combined
  value — one `true`, one `false`, whichever cause comes first or last.
- **Subagents** (`v2.ts`): `subagent_update` registers child→parent; every
  child event lands on the root as a `subagent` event. Message and tool ids
  are scoped to the child's card, and its streaming updates persist as log
  deltas. A child's permission request is shown on the root's timeline.
  A child's `idle` never ends the parent's turn.
- **Live MCP.** The chat header shows the session's selection and the workspace
  registry. Editing is available on a connected ACP v2 session between turns.
  gurt rebuilds the proxy scope through the existing MCP and credential
  resolution, then sends one `session/resume` with the same session id and
  working directory, its additional directories, and the complete server list.
  It omits `replayFrom` and keeps the existing timeline and child routing.
  Prompts received during application remain queued. The selection is persisted
  after success. On refusal, gurt restores the previous scope and resumes with
  the previous list when the adapter had received the change.

## 4. Negotiation and fallback

`index.ts` `createProtocol(peer, sink, { version, makeClient })`:

- Asked for **1** (the default; a v2 pick on a kind without `acpV2`): plain
  v1, exactly as before stage 1.
- Asked for **2** (`negotiate.ts`): `initialize` with `protocolVersion: 2`,
  `capabilities: {}` (gurt advertises no client capability) and `info`.
  - Answer selects 2 → `createV2Protocol` on the routed peer.
  - `-32022` whose `data.supported` includes 1 → the connection stays
    uninitialized (spec): `initialize` again with v1 params on the same
    connection. `-32022` ruling v1 out → the start fails.
  - Answer selects 1 → repeat `initialize` with v1 params on the same
    connection; if the adapter refuses the repeat, `RespawnAsV1` makes
    `connection.ts` spawn a fresh adapter asked for v1.
  - `session/update` and `session/request_permission` are registered once
    before `initialize` and routed (buffered in order) to whichever protocol
    won; v1's client methods register only when v1 wins, and the `AcpClient`
    is built only then (`makeClient`).
- A fallback posts one system line ("ACP v2 is not available (<why>) — this
  session speaks ACP v1.") and logs `acp.fallback`.
- **Persistence:** `acpSessionVersion` (`2` or absent) is the version the
  agent session was *created* under (start, rewind). `acpVersionToAsk`:
  starting → the pick (only with `acpV2`); reattaching → `acpSessionVersion`.
  A resume that falls back runs on v1 under a v2-created agent session (both
  pinned adapters resume across versions); the run's logs then say `acp: 1`
  (`Session.acpSpoken`).
- **Logs:** `session.end`, `agent.turn`, `turn.limited` and `acp.fallback`
  carry `acp` (the negotiated version). Nothing else records it.

## 5. Per-adapter specifics

Both pins were inspected and run against local test endpoints for live MCP
at `claude-agent-acp@0.108.1` and `codex-acp@2.7.0` (pre-Preview Draft v2
builds, published before 2026-11-20). The pins are now `0.117.1` and `2.15.0`
(both on ACP SDK 2.14): their bundles were re-read for the router, the `mode`
option, fork and `idempotencyKey`; the live-MCP row was not re-run.

| | claude-code (`claude-agent-acp@0.117.1`, SDK 2.14.0) | codex (`codex-acp@2.15.0`, SDK ~2.14.0) |
|---|---|---|
| v2 served | `dist/serve.js` router `withV1` + `withV2` | `dist/index.js` router `withV1(v1Agent).withV2(v2Agent)` |
| Auto-allow path | mode-like option `mode` (`category: mode`): `auto` = auto, `default` = manual; a saved `modeId` wins. Plugin-mapped (`ModeVocabulary.configOption: 'mode'`) | option `mode`: `agent` "Auto review" = auto; no value reads as manual (as v1). Plugin-mapped |
| Fork | `session.fork: {}` advertised; v2 `session/fork` runs the v1 fork, which reads the fork point from `_meta.jetbrains.air.fork` | same: `forkSessionV2` → the v1 `forkSession`, `_meta` fork point |
| Background work | reports `background` on every `state_update` (`v2/background.js`), advertises `cancel` on cancellable tool calls and terminals, serves `tool_call/cancel` / `terminal/cancel` | sends no `background` list (reads as "not reported"); advertises `cancel` on children (`subagent_update.capabilities`) |
| Live MCP | (0.108.1) A single open session accepted adding, removing, clearing and reapplying a list. A newly added server received initialization and tool discovery. The resume notifications contained no replay. | (2.7.0) The adapter acknowledged the same-connection resume, including after a turn against a local test model. The newly requested MCP endpoint received no connection. Not re-run at 2.15.0, so live editing stays routed through reconnect. |
| `idempotencyKey` | sent, honoured (since 0.109.0) | sent, honoured (since 2.8.0) |
| Known defect | — | — (2.7.0 cancelled an MCP tool approval that went to the user inside the adapter over v2; fixed in 2.13.0) |

- **Fork.** `session/fork` is UNSTABLE in the Preview, and its spec'd fork
  point is a cursor (`cursorId`); omitting it forks the whole session. The
  pinned adapters do not serve cursors; they read JetBrains' `_meta`
  convention on v2 as on v1, with the same message ids. gurt sends that
  `_meta`. An adapter that honoured only the spec would fork the whole
  session — a rewind would then keep what it should drop (the same risk v1
  has). `capabilities.fork` is the `session.fork` marker.
- **Rewind (decision 10).** A v2 connection without fork refuses the rewind
  with `REWIND_NEEDS_FORK`, before anything changes; it is remembered
  (`Session.forkless`, persisted as `acpForkless`), so the snapshot's
  `rewindUnavailable` disables the Rewind action with that reason even while
  the agent sleeps. With fork: the rewind forks at the last kept agent
  message, a failed fork is an error, and there is never a `session/new` +
  preface on v2 (only rewinding to before any agent reply starts a fresh
  agent session, which is exact). A rewind is also refused while the agent
  works in the background. v1 is unchanged (fork when it can, else a new
  session plus the kept conversation as a preface).
- **Branch, duplicate, recreate** are drafts copied from a transcript and
  `SessionInfo`; they work for v2 sessions (the pick comes along) and never
  touch the agent's own history.

## 6. Deferred

Not in any stage of this work:

- **Structured-diff rendering** — a v2 diff maps onto the v1 preview item
  (paths plus the `git_patch` text, or the operations).
- **Agent-owned terminal display** — `terminal` content, `terminal_update`
  and `terminal_output_chunk` are not shown (only whether a terminal can be
  stopped is kept).
- **v2's own prompt queueing** — gurt keeps its own queue and never prompts
  a busy session.

## 7. Plugin contract additions

- `AgentManifest.acpV2` — the pinned adapter serves v2 (decision 2).
- `ModeVocabulary.configOption` — the `configId` of the mode-like option
  (decision 9).
- `AgentMainPlugin.usageMeta(meta, prev?)` — with `prev` (v2) the reports
  patch each other; the hook merges and returns `prev` itself for "nothing
  changed".

See requirements-agent-plugins.md §10.8.

## 8. Known limitations

- **PII masking covers chat only in v2.** v2 has no client `fs/*` /
  `terminal/*`, so nothing the agent reads or runs passes the barrier (it
  does not in v1 either for adapters that ignore those methods, which today
  includes claude-code and codex). The Config tab shows a notice when masking
  is configured and v2 is picked (requirements-pii-mask.md §9.3).
- `$/cancel_request` withdraws a pending permission prompt; v1 has no such
  path.
- `requires_action` without an open prompt (an elicitation gurt does not
  advertise, say) marks the session as waiting with nothing to answer; Stop
  (Esc, offered whenever the agent works on its own) is the way out.
- Background work the agent does not report, or reports without a `cancel`
  control, cannot be stopped by gurt short of stopping the container; and an
  adapter that never reports `idle` again keeps its container up until the
  adapter exits.
- Adapter probes used isolated session directories, local MCP endpoints and no
  production credentials. Child card streaming and per-task background
  cancellation are covered by protocol and manager regression tests with
  simulated adapter events.
