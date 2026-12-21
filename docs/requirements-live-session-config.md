# Requirements: changing a running session's repositories and MCP servers

Status: planned · Target: gurt Electron MVP (this repo)

This document is a work order. Read `requirements-session-container.md` (the
1:1 container model), `requirements-repo-mounts.md` (mount modes, clone
claims, the anchor), `requirements-acp-v2.md` §3 "Live MCP" and
`requirements-agent-history.md` (the agent's history on the host) first.
Key code: `src/main/containers.ts` (`containerLayout`, `sameRepos` → `sameMounts`, `ensure`),
`src/main/provision.ts` (setup/start scripts, history links),
`src/main/sessions/start.ts` (`attachMcp`, `setLiveMcp`, `resumeWithMcp`),
`src/main/sessions/connection.ts` (reattach), `src/main/sessions/pure.ts`
(`canEditMcp`), `src/main/sessions/queue.ts` (clone claims),
`src/main/sessions/drafts.ts` (`editDraft`, `s.preface`),
`src/shared/types.ts` (`anchorRepo`, `repoMode`, `missingRepoReason`),
`src/plugins/agents/{claude-code,codex}/`,
`src/renderer/src/components/{ConfigTab,ChatSessionControls}.tsx`.

> **Changes** `requirements-repo-mounts.md` §2 ("modes are structural …
> fixed once it has run") and the workdir rule of its §2.3: once this lands,
> repos and modes can be changed on a started session under the conditions
> of §6, and the workdir is always `/workspaces`. **Completes**
> `requirements-agent-history.md` §10 phase 3 (codex). **Extends**
> `requirements-acp-v2.md` §3 "Live MCP" to every session.

## 1. Motivation

Repositories, their modes and MCP servers are fixed when a session starts.
To give a running agent one more repo to read, or a server it turns out to
need, the user has to start a new session and lose the conversation.

Most of what that would take already exists:

- **MCP never lived in the container.** The agent gets proxy URLs
  (`http://gurt-proxy:8100/mcp/<token>/<id>`). The proxy re-reads its scope
  file, and stdio servers run on the host. The server list reaches the agent
  only in `session/new`, `session/load` or `session/resume`. Every wake from
  auto-stop already rebuilds the scope and sends `session/load` with the
  current selection (`connection.ts`). ACP v2 sessions can already change
  servers in place (`setLiveMcp`).
- **Repos are bind mounts**, and Docker cannot add a mount to a running
  container. A change means a new container. The 1:1 model already creates
  containers freely, and `ensure` already rebuilds on a repo-set change
  (today it can only happen to drafts).
- **The agent's history is the hard part.** A new container keeps the
  conversation only if the agent's own resume state lives on the host.
  claude-code's does (`historyPaths`, `CLAUDE_CODE_PROJECT_DIR_NAME`). codex's
  does not (`historyPaths: []`), so a recreated codex container answers
  `session/load` with "could not resume".

## 2. Decisions

Agreed with the owner:

1. **Repos and modes change by recreating the container.** Nothing tries to
   modify mounts in place.
2. **MCP has two paths.** ACP v2 with an adapter that applies it: in place,
   as today. Otherwise: reconnect the agent (§4). The container is never
   recreated for MCP.
3. **The workdir is always `/workspaces`** (§3), whatever the repo count, so
   a repo change never moves the agent's cwd.
4. **codex gets its history on the host** (agent-history phase 3, §7), so
   codex sessions survive recreation too. This is a **mandatory part of this
   work order**, not a follow-up. The work is done only when a live repo
   change keeps the conversation of a codex session as well as a claude-code
   one (§9). The live check in §7 chooses *how* codex keeps its history; it
   does not decide *whether* it does.
5. **Some conditions make the feature unavailable.** The list is fixed and
   known in advance (§6). Each one is shown as a reason, not discovered as a
   failure.
6. **A repo, or a mode, whose clone is busy is shown but disabled**, with a
   hint naming why (the session holding it or waiting for it).
7. **Losing the container's own state is expected.** Packages installed
   outside the repos, running processes and terminals go away with the old
   container; the setup script runs again. The UI says so before applying.

## 3. `/workspaces` as the only workdir (prerequisite)

- `containerLayout` returns `workdir: CONTAINER_ROOT` always. The cwd sent in
  `session/new`/`load`/`resume` is `/workspaces` for every new container.
- **The setup and start scripts run in `/workspaces/<anchor>`**, or in
  `/workspaces` for a session with no repos. An env belongs to its anchor
  repo (`requirements-repo-mounts.md` §2.2), and its scripts are written for
  that repo's root. *This also changes multi-repo sessions, whose scripts
  run in `/workspaces` today.*
- **The anchor's project files are linked into `/workspaces`.** Agents find
  their project instructions and settings from the cwd: claude-code reads
  `CLAUDE.md` and `.claude/` (settings, commands, agents) there, codex reads
  `AGENTS.md` and `.codex/`. With cwd off the repo, a single-repo session
  would silently stop seeing them. So after provisioning, gurt links each
  entry of a new per-kind manifest list (`AgentManifest.projectPaths`, the
  generalisation of the unused `instructionPaths`) from
  `/workspaces/<anchor>/<entry>` to `/workspaces/<entry>`. A single-repo
  session then sees exactly what it sees today. Other repos' instruction
  files are listed, with paths, in gurt's MCP instructions next to the mount
  table, so the agent knows to read them.
- **Existing containers keep their recorded workdir** (`ensure` already
  prefers `remoteWorkspaceFolder`). They move to `/workspaces` the next time
  they are recreated. claude-code is unaffected because its project dir is
  pinned to the session id. For other kinds without host history, recreation
  already loses history today.
- What moves with the cwd and is accepted: `/workspaces` is not a git repo,
  so agents no longer see a repo's git status automatically; they `cd` into
  the repo.

## 4. MCP on a running session

`setLiveMcp` gets one more path. Which path runs is decided by gurt, not the
user:

| session | path |
|---|---|
| asleep (container stopped) | save the selection; the next wake attaches it (the wake already does) |
| awake, ACP v2, adapter applies MCP in place | as today: rebuild the scope, `session/resume` on the same connection |
| awake, anything else (v1, or v2 with `acpV2LiveMcpUnavailable`) | **reconnect**: rebuild the scope, kill the adapter process (`detach`, the container stays up), spawn a fresh one, and send `session/load` (v1) or `session/resume` (v2) with the new list |

- The reconnect path reuses the reattach code of a wake; replayed history is
  dropped as it already is. It takes seconds and keeps the conversation.
- The rules for applying it are the same as today: only between turns
  (`canEditMcp`), queued prompts wait, the selection is persisted after
  success, and a failure restores the previous list. Reconnect also requires
  that no background work is reported (`Session.background` is empty):
  killing the adapter would end it.
- codex: with the 2.7.0 pin, its app server keeps its MCP configuration on an
  open thread. A fresh process does not have that problem, so codex goes
  through reconnect instead of being disabled. `acpV2LiveMcpUnavailable`
  stops meaning "disabled" and starts meaning "reconnect".

## 5. Repos and modes on a running session

### 5.1 Recording the change

- The repo list and per-repo modes are editable on a started session when
  §6 allows it. Edits are staged in the Config tab and applied with one
  explicit action. Recreation takes seconds to minutes, and the user should
  pay for it once per batch, not once per click.
- **A sleeping session** (container stopped): applying only updates the
  record. The next wake recreates the container under the normal start gate,
  and it does so through **the same replacement sequence as §5.2, steps 4–7**:
  keep the old container until the new record is committed, carry history
  over (§7, mechanism B) before the adapter starts, commit with `retiring`,
  then remove the old one. A failure before the commit leaves the old
  container and the old record, so the wake fails and the session stays as
  it was, asleep, with the error.
- **`ensure`'s repo-change branch changes accordingly.** Today it removes the
  old container *before* creating the new one (`containers.ts`, the
  `dockerRemove` under "a container this session owns but can no longer
  use"). For a repo or mode change it switches to the retire pattern that
  branch already uses for a stale adapters volume (`retireLater`): create the
  new container, then remove the old one once the record names the new one.
  This covers every path that applies a repo change (§5.2 and a wake) and
  every kind, not only those on mechanism B. A path that replaces a container
  without a repo change (a stale adapters volume) also carries history over
  for a kind on B. The only removal that skips the carry-over is a container
  removed outside gurt's control (§7, accepted).
- `SessionContainer.history?: boolean` records whether the container was
  created with the history bind, the same way `artifacts` records its bind.
  `ensure` sets it on every new container whose kind has `historyPaths`. It
  is what §6 checks per session: the manifest says the kind *can* keep its
  history on the host, the record says *this* session's history is there.
  Copying history out of an older container before recreating it is out of
  scope (§10).
- `SessionContainer.retiring?: string` holds the id of a replaced container
  until it has been removed (§5.2 step 6).
- `sameRepos` is renamed `sameMounts` and compares `(name, readonly)` pairs
  in order. Today a mode change alone would reuse the old container with the
  old mount flags. The comparison is about **mounts**, so it deliberately does
  not tell `read` from `read-locked`. Both are the same read-only bind; they
  differ only in the clone claim (`requirements-repo-mounts.md` §2), which
  the scheduler holds, not the container.
- **A change between `read` and `read-locked` is a claim change, not a
  recreation.** No container is replaced, the agent is not reconnected, and
  no preface is sent, because the agent sees exactly the same files. It is
  persisted, and one system line is posted in chat.
  - Awake session: `read` → `read-locked` takes the shared claim at once, in
    the same synchronous step as the §6 check (it is disabled while an active
    writer holds the clone, or a queued writer waits for it).
    `read-locked` → `read` releases the claim at once, and the scheduler
    re-runs, since a waiting writer may now start.
  - Sleeping session: only the record changes. The session holds no claims
    while asleep, and the wake's start gate claims the new set as usual.
  - Mixed with a readonly-changing change in one Apply: the whole batch goes
    through §5.2, and the claim part rides along in step 1 and step 6.3.

### 5.2 Applying to an awake session

1. Check §6 synchronously, together with the clone claims, and **take the
   new claims at once**. While the change is applied, the session claims the
   union of its old and new repo sets (`Session.pendingRepos` counted by the
   scheduler), so no other session can take a clone during the rebuild.
2. Set the session as draining, the same way `setLiveMcp` does. Prompts that
   arrive are queued.
3. `detach` the adapter. Stop the old container; do not remove it yet.
4. Create the new container with the new mounts. The image, env, network
   and proxy are unchanged. History, skills and artifacts are binds, so they
   come back as they were. A kind on carry-over (§7, mechanism B) gets its
   history copied from the old container here, before the adapter starts. The setup script runs, unless the anchor is
   read-only.
5. Reattach: `session/load` or `session/resume` with cwd `/workspaces` and
   the current MCP list. gurt's MCP server is rebuilt, so its instructions
   carry the new mount table.
6. On success, commit in this order. Nothing is removed before the record
   holding the new configuration is on disk:
   1. Write the record with the new container (`history: true`, §6), the
      new repos and modes, and `SessionContainer.retiring: <old id>`. This
      write is awaited, not `schedulePersist`ed. If it fails, go to step 7:
      the old container still exists and the record on disk still names it.
   2. Only then remove the old container, clear `retiring` and persist again.
      If the removal fails, `retiring` stays, and the next `ensure` or the
      boot `reconcile` removes it. A container the record names as `retiring`
      is never started or reattached.
   3. Release the claims that are no longer needed, and post a system line in
      chat ("Repositories changed: + api (read), − web. The container was
      recreated.").
   Set `s.preface` to a short note with the same list and the new paths. The
   conversation still contains the old paths, and the agent should hear
   about the change in its next turn, not discover it.
7. On failure at any step before 6.1 succeeds: remove the new container,
   start the old one, reattach with the old setup, drop the new claims, and
   show the error. Once 6.1 has succeeded, the change is committed and is
   never rolled back: a later failure is only cleanup of `retiring`.
   After a crash, the record on disk decides. If it still names the old
   container, the boot `reconcile` removes the new one as unnamed, as it
   does today. If it names the new one, `reconcile` removes the `retiring`
   one. If
   even that fails, the session is left disconnected with "Send a message to
   reconnect", as `setLiveMcp` does.

A removed `write` repo keeps its uncommitted changes. The clone outlives the
session, and its changes stay visible in the scope's Changes panel.

## 6. When it is unavailable

One predicate per feature, `liveRepoEdit(s)` and `liveMcpEdit(s)` in
`pure.ts`. Each returns either "available" or a reason. The UI shows the
reason on the disabled control, the same way `rewindUnavailable` does.

**Whole feature (repos):**

| condition | reason shown |
|---|---|
| the agent kind keeps no history across recreation (`historyPaths` empty and no carry-over, §7: gemini, opencode, pi). codex is in this row only until phase 3 lands inside this work order | "<Agent> keeps its conversation inside the container; changing repositories would lose it." |
| **this session's** history is not on the host: its container was created without the history bind (`SessionContainer.history` not `true`, e.g. a codex container from before §7), or it has run but has no container record left | "This session started before its conversation was kept outside the container; changing repositories would lose it." |
| the session runs a proactive template or a review | "This session's repositories are set by gurt." |
| awake: a turn, start, recovery, permission prompt, queued prompt or background work is in progress (`canEditMcp` plus `background` empty) | "Repositories can be changed between turns." |
| asleep: not `canEditAsleep` (below) | "Repositories can be changed between turns." |
| an MCP or repo change is being applied | "Applying the previous change." |

**Per option (repos), shown disabled with a hint, never hidden:**

| option | disabled when | hint |
|---|---|---|
| adding a repo (the whole row in the picker) | another active session holds a claim on that clone that conflicts with the default mode of a new pick (`read-locked`), i.e. an active writer | "Used by <session>" |
| same | a queued session waits for that clone with a conflicting claim (FIFO, as at start) | "<session> is waiting for it" |
| a mode of a repo already in the session (`read-locked`, `write`) | the same two conditions, judged for that mode | the same hints |
| any change | it would change the anchor (`anchorRepo`) or whether the anchor is read-only | "The environment is built from <anchor>; this would change it" |
| removing or demoting a repo | the role needs it (`missingRepoReason`: an executor's last `write` repo, a researcher's last repo) | that reason |

A busy repo is never added in a weaker mode behind the user's back: the row
stays visible and disabled until the clone is free (decision 6), and a new
pick starts in `read-locked` as everywhere else.

*Anchor:* the repo the session's image is built from, whose setup script
runs and whose git identity is used: the first `write` repo, or the first
repo when none is writable. Changing it would mean a different environment,
not a different set of mounts. That is a new session, not a live edit.

**MCP:** awake — `canEditMcp`, plus no background work on the reconnect
path; asleep — `canEditAsleep`. There is no agent-kind condition: the
reconnect path needs nothing from the container.

`canEditMcp` requires an attached adapter, so it is false for every sleeping
session by construction. A sleeping session gets its own check,
`canEditAsleep(s)` in `pure.ts`: the session is `started`, not `attached`,
and no start, wake, recovery or load is in flight (`!s.startInFlight &&
!s.recovering && !s.loading && !s.busy`), no queued prompt is waiting to wake
it (`!s.pending.length`), and its container is not running. It changes only
the record, so it needs nothing else; the wake that follows reads the record
under the normal start gate. Both the repo and the MCP predicates branch on
`s.attached` and use one check or the other.

The conditions live in the predicate. The agent-kind part reads the
manifest (`historyPaths`) and does not name a kind in the core.

## 7. codex history (agent-history phase 3) — mandatory

Part of this work order (decision 4). Without it the work is not done: the
§9 phase 4 acceptance includes codex. The steps below are an order of
attempts. The first mechanism that passes the live check ships; if none of
them passes, the work order is not complete.

1. **Re-verify the pin.** The table in `requirements-agent-history.md` §3
   was taken on codex-acp 1.11.0; the pin is now 2.7.0. Run the pinned
   binary under a scratch `HOME`, do one real turn, and list what appears
   under `~/.codex`. The index file names carry versions (`state_5`,
   `thread_history_1`) and may have changed. Record the result in that
   table. If 2.7.0 cannot resume a thread at all, bump the pin first. The
   bump to ≥ 2.13.0 is already owed for the MCP approval defect
   (`requirements-acp-v2.md` §5). After a bump, re-run this step.
2. **Mechanism A, links (preferred).** `historyPaths` names `.codex/sessions`
   (a directory) plus the index files as file entries. Dangling-symlink file
   entries already work (gemini's `projects.json`). That includes the SQLite
   `-wal`/`-shm` companions, unless the check shows SQLite resolves the link
   and writes them beside the target inside the bind. `auth.json` stays in
   the container, which is the boundary §6.2 of the history doc requires.
3. **Mechanism B, carry-over (mandatory fallback).** Use it if A fails the
   live check, for example because SQLite locking does not hold over a
   Docker Desktop bind mount. gurt copies codex's history from the old
   container into the new one at the only moment it needs to: while both
   containers exist and neither runs an adapter. That is step 4 of §5.2 for
   an awake session, and the same step inside `ensure` when a sleeping
   session wakes with a changed repo set (§5.1). It is
   `docker cp` of the same named entries (the rollouts, the index files and
   their `-wal`/`-shm`) from the stopped old container, through a 0700
   temporary directory on the host that is deleted right after, into the new
   container, before the adapter starts. The old container is stopped, so
   the SQLite files are consistent. Only named entries are copied, never
   `auth.json`. The manifest declares this with a new field
   (`AgentManifest.historyCarryOver: readonly string[]`). The §6 predicate
   accepts a kind that has either `historyPaths` or `historyCarryOver`. With
   B, the per-session condition of §6 is that the old container still
   exists, and `SessionContainer.history` is not needed for this kind.
   Containers removed outside gurt's control (the boot reconcile reaping an
   orphan) still lose the history with B. That is accepted and written into
   `requirements-agent-history.md` §8.
4. **Rejected:** pointing `CODEX_HOME` into the bind. Everything, `auth.json`
   included, would then live on host disk, and codex may rewrite that file on
   refresh.

- **The absolute `rollout_path`** stays valid because `$HOME` comes from the
  env's image, and the env cannot change on a live session (§6, anchor). The
  `threads.cwd` key stays valid because of §3. Both hold for A and for B.
- **The live check** is §9 item 3. It runs on Linux and on Docker Desktop
  for macOS, because SQLite locking over a bind mount is the risk there. A
  passes only if it passes on both platforms; otherwise B is implemented.

## 8. UI

- **MCP:** the chat header's MCP control (`LiveMcp`) appears for every
  started session. When the path is reconnect, it says "applies by
  reconnecting the agent". When the session is asleep, it says "applies when
  the session wakes".
- **Repos:** the Config tab's repo picker and mode controls become editable
  on a started session when `liveRepoEdit` allows it. Otherwise they stay
  read-only with the reason. Staged changes show an **Apply** button with
  one line on the cost: "Recreates the container: packages installed outside
  the repositories, running processes and terminals are lost." Disabled
  options follow `design-disabled.md`, and their hints are tied with
  `aria-describedby`.
- While a change is applied, the session row and chat header show it, the
  same way MCP does today (`liveMcp.applying`), and Rewind is disabled.

## 9. Phases and acceptance

1. **Workdir** (§3). `containerLayout` always returns `/workspaces`. Scripts
   run in the anchor's directory. `projectPaths` are linked for claude-code
   and codex. Check: a single-repo claude-code session still applies the
   repo's `CLAUDE.md` and `.claude/settings.json`, and a codex session its
   `AGENTS.md`. `session-repo-gate`, mount and provision tests are updated.
2. **MCP reconnect** (§4). Check: a v1 claude-code session and a v2 codex
   session each gain a newly added server (it receives `initialize` and
   `tools/list`) and keep their conversation. A sleeping session (no adapter
   attached) can be edited, and the wake applies the new selection. A
   failure restores the old list.
3. **codex history** (§7), mandatory. Pin re-verified and the table updated.
   The live check, on Linux and on Docker Desktop for macOS: a codex
   session, one turn, the container replaced through §5.2, `session/load`
   succeeds, and the agent answers a question about the first turn.
   Afterwards the host history directory (A) or the temporary carry-over
   directory (B, which must already be deleted) contains no `auth.json` and
   no token string. Mechanism A ships if it passes on both platforms;
   otherwise B is implemented and must pass the same check. The phase is
   not done with codex at `historyPaths: []` and no carry-over.
4. **Live repo change** (§5, §6, §8). Check:
   - adding a `read` repo to an idle claude-code session **and to an idle
     codex session** keeps the conversation, the agent sees the new path,
     and the next turn carries the preface;
   - a failing record write in 6.1 (simulated) leaves the old container in
     place, and the session comes back on it; a failing removal in 6.2
     leaves `retiring` set, and the next `ensure` or the boot `reconcile`
     removes that container;
   - a repo another active session writes is shown in the picker, disabled,
     with that session's name, and cannot be added in any mode;
   - a failed setup script leaves the old container running and the record
     unchanged;
   - no other session can claim a newly added clone while the change is
     applied;
   - a mode change that flips readonly (`read`/`read-locked` ↔ `write`)
     recreates the container, awake and on wake (`sameMounts`);
   - `read` ↔ `read-locked` does not recreate the container or reconnect the
     agent: an awake session takes or releases the claim at once (a waiting
     writer starts after a release), and a sleeping session claims the new
     set at its wake;
   - with mechanism A, a session whose container has no `history: true` (a
     codex session from before phase 3) shows the per-session reason, awake
     or asleep;
   - a sleeping session's repos can be edited, and the wake applies them;
   - **a sleeping codex session** (on whichever mechanism §7 shipped) gets a
     repo added, then a message: the wake replaces the container, and the
     agent answers a question about a turn before the change. With mechanism
     B, the old container is removed only after the carry-over and the
     record write. A wake whose new container fails its setup script leaves
     the old container and record in place.

`npm run typecheck`, `npm run build` and `scripts/*.test.mjs` pass at every
phase.

## 10. Out of scope

- Changing the env, the agent kind or the anchor of a started session.
- Migrating history out of a container created before its kind's history
  moved to the host (`docker cp` before recreation). Such sessions stay
  unavailable (§6).
- Adding a busy clone in a weaker mode than the default (`read` while another
  session writes it).
- Keeping the container's own state (installed packages, processes) across
  recreation, for example by `docker commit`.
- Live repo changes for kinds without host history, including an opt-in
  "lose the history" mode.
- Hot-adding mounts without recreation.
