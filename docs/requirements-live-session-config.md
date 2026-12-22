# Requirements: changing a running session's repositories and MCP servers

Status: phases 1–4 implemented, live checks pending (§11) · Target: gurt
Electron MVP (this repo)

This document is a work order. Read `requirements-session-container.md` (the
1:1 container model), `requirements-repo-mounts.md` (mount modes, clone
claims, the anchor), `requirements-acp-v2.md` §3 "Live MCP" and
`requirements-agent-history.md` (the agent's history on the host) first.

> **Changes** the workdir rule of `requirements-repo-mounts.md` §2.3: the
> workdir is always `/workspaces` (§3), and that document's §2 ("modes are
> structural … fixed once it has run"): a started session's repos and modes
> change between turns (§5).
> **Extends** `requirements-acp-v2.md` §3 "Live MCP" to every session.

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
2. **MCP has two paths.** ACP v2 with an adapter that applies it: in place.
   Otherwise: reconnect the agent (§4). The container is never recreated for
   MCP.
3. **The workdir is always `/workspaces`** (§3), whatever the repo count, so
   a repo change never moves the agent's cwd.
4. **codex keeps its history across a recreation** (agent-history phase 3,
   §7). This is a mandatory part of phase 4, not a follow-up.
5. **Some conditions make the repo change unavailable.** The list is fixed
   and known in advance (§6). Each one is shown as a reason.
6. **A repo, or a mode, whose clone is busy is shown but disabled**, with a
   hint naming why (the session holding it or waiting for it).
7. **Losing the container's own state is expected.** Packages installed
   outside the repos, running processes and terminals go away with the old
   container; the setup script runs again. The UI says so before applying.
8. **Repos change only in gurt's turn, never under an attached agent.** The
   change is made between turns, by the user. Apply on a session whose
   container is up first stops it through the ordinary stop path (the one
   auto-stop uses), then changes the record; the container is replaced at
   the next wake. There is no hot replacement of a container an agent is
   attached to. *This replaces an earlier design that replaced the container
   while the agent was attached; its review showed that holding two claim
   sets, rolling back after a reattach and fencing wakes around every write
   added more failure windows than the feature was worth.*
9. **What a review finding must be fixed for:** data loss, a security hole,
   or a feature that does not work. A failure window that needs a crash or a
   Docker timeout at one exact moment is written down (§10) and left for
   later, unless it loses data.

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
- codex: with the 2.7.0 pin, its app server kept its MCP configuration on an
  open thread (not re-run at the 2.15.0 pin). A fresh process does not have
  that problem, so codex goes
  through reconnect instead of being disabled. `acpV2LiveMcpUnavailable`
  stops meaning "disabled" and starts meaning "reconnect".
- As built: the reconnect path keeps the new list out of the record
  (`Session.pendingMcp`) until the adapter has resumed with it, compares what
  actually attached with the selection, and goes back to the old list (record,
  scope and adapter) if a server is missing or the record cannot be written.
  A sleeping session's change blocks wakes while it is written (`draining`,
  `mcpApplying`) and is undone in memory if the write fails.

## 5. Repos and modes (phase 4)

### 5.1 Applying a change

The change is made between turns (decision 8). Apply:

1. Checks §6, including the claims the new set takes.
2. If the session's container is up: stops it through
   `ContainerManager.stop` — adapter detached, container stopped, its clones
   released — exactly as auto-stop does. The session is now asleep.
3. Writes the new repos and modes into the record and persists it. A write
   that fails is undone in memory.
4. Posts one chat line ("Repositories changed: + api (read), − web. Applies
   with the next message.") and sets `s.preface` to a note with the new
   paths, so the agent hears about the change in its next turn.

Nothing else happens until the next wake, which goes through the normal
start gate: it claims the new clones, or waits in the queue for them.

### 5.2 The wake that replaces the container

`ensure` compares the container's mount list with the record (`sameMounts`:
repos, their order and which are read-only). On a mismatch it replaces the
container:

1. The old container is stopped (unconditionally — `docker stop` of a stopped
   container is a no-op) and kept.
2. The new one is created with the new mounts; the setup script runs unless
   the anchor is read-only. A kind on carry-over (§7) gets its history copied
   from the old container here.
3. **Commit:** one awaited record write names the new container and keeps the
   old record as `SessionContainer.retiring`. Before it, the record names the
   old container; after a crash before it, the next `ensure` removes the new
   one as unnamed.
4. The agent is reattached (`session/load` / `session/resume`, cwd
   `/workspaces`). On success the `retiring` container is removed and the
   link cleared.
5. A failure before the commit removes the new container and leaves the old
   one named, with the error. The record keeps the new repos, so the next
   wake tries again; the user can change the repos back (the session is
   asleep, so §6 allows it).

`read` ↔ `read-locked` is the same mount: `sameMounts` does not count it, the
wake restarts the container in place, and only the claim changes.

A container record from before `readonlyRepos` existed reads as matching any
read-only set. The first change stamps the mounts it was created with (its
current read-only set) before the record changes.

As built, beside the steps above:

- Before step 1, `ensure` asks the daemon whether the old container is
  there (`dockerContainerPresence`). `absent`: there is nothing to keep or
  carry, and a fresh container is created. A daemon that does not answer
  fails the wake with nothing changed, rather than create a replacement
  without the history.
- `retiring` stays linked across later wakes, restarts and re-creations of
  its successor until an agent has resumed after it (`connection.ts` calls
  `retireReplacedContainer` after a successful `session/load` /
  `session/resume`). The sweep of unnamed containers in `ensure` skips it.
  A second replacement before that names the newer old container as
  `retiring` and removes the older one after its commit.
- The boot `reconcile` sees one container per session label. When the
  record has a `retiring` link, it looks the named container up by id. If
  only the old one is left, the record goes back to it (its own repos), so
  the next wake replaces it again and carries its history.

### 5.3 Known limit

`dockerRemove` swallows its errors, so a refused removal of the `retiring`
container still drops the link (review finding F4, deferred by the owner).
The container then stays in Docker, unlinked, with the agent's private
history in it, until the session is deleted (its teardown removes by label)
or the boot reconcile reaps it.

## 6. When it is unavailable

Repos (`liveRepoBlock`, shown on the disabled control):

| condition | reason shown |
|---|---|
| the agent kind keeps no history across a recreation (`historyPaths` empty and no carry-over: gemini, opencode, pi) | "<Agent> keeps its conversation inside the container; changing repositories would lose it." |
| this session's history is not on the host (a container from before the history bind, and an empty host history dir), or, for a carry-over kind, no container is recorded to copy from | "This session started before its conversation was kept outside the container; changing repositories would lose it." |
| the session's role mounts everything `read` (proactive, watcher, reviewer), or RPM holds its clones for a review | "This session's repositories are set by gurt." |
| a turn, start, recovery, permission prompt, queued prompt, background work, or a container coming up without an agent (`building`/`post`) is in progress | "Repositories can be changed between turns." |

Per option, shown disabled with a hint, never hidden:

| option | disabled when | hint |
|---|---|---|
| adding a repo, in any mode | another active session holds a claim that conflicts with `read-locked` (an active writer), or a queued session waits for it with a conflicting claim | "Used by <session>" / "<session> is waiting for it" |
| a mode of a repo already in the session | the same, for that mode | the same |
| any change | it would change the anchor, or whether the anchor is read-only | "The environment is built from <anchor>; this would change it" |
| removing or demoting a repo | the role needs it (`missingRepoReason`) | that reason |

The *anchor* is the repo the image is built from, whose setup script runs and
whose git identity is used: the first `write` repo, or the first repo when
none is writable.

MCP (`mcpEditBlock`): between turns (`canEditMcp` when attached,
`canEditAsleep` when not), plus no background work on the reconnect path.

## 7. codex history (phase 3)

Mechanism B, carry-over, is what is built (`carryOverHistory`,
`carryOverScript` in `provision.ts`). Mechanism A (links into the host bind)
needs a live check of SQLite over a Docker Desktop bind mount and the
version-named index files; B needs neither.

- `AgentManifest.historyCarryOver: { dir: '.codex', exclude: ['auth.json'] }`.
- In §5.2 step 2: `docker cp <old>:$HOME/.codex -` piped into `docker cp -
  <new>:/tmp/gurt-carry`; a root `sh` in the new container replaces each
  top-level entry of `~/.codex` with the carried one, skips `auth.json`,
  hands the directory to the agent user (`chown -R`), and removes the stage.
  Nothing is written on the host's disk.
- The old container is stopped first, so the SQLite files and their
  `-wal`/`-shm` are at rest. An old container without `~/.codex` carries
  nothing; any other failure fails the replacement (§5.2 step 5).
- Not yet done: re-verify the codex pin (the table in
  `requirements-agent-history.md` §3 was taken on 1.11.0; the pin is 2.15.0),
  and run the live check of §9. The check also covers a codex thread
  started in an older container whose cwd was `/workspaces/<repo>`: the
  replacement resumes it with cwd `/workspaces`.
- Rejected: pointing `CODEX_HOME` into the bind (it would put `auth.json` on
  the host's disk).

## 8. UI

- **MCP:** the chat header's MCP control is shown on every started session
  and says how a change applies: on the open connection, by reconnecting the
  agent, or when the session wakes.
- **Repos (phase 4):** the Config tab of a started session lists every repo
  of the workspace with its mode controls. Edits are staged and applied with
  **Apply**, which says what it costs: "Stops the session now; the container
  is recreated with the next message — packages installed outside the
  repositories are lost." Disabled options carry their reason. Staged edits
  belong to one session and are dropped when another is shown.

## 9. Phases and acceptance

1. **Workdir** (§3) — *implemented.* Check live: a single-repo claude-code
   session applies the repo's `CLAUDE.md` and `.claude/settings.json` through
   the links, and a codex session its `AGENTS.md`.
2. **MCP** (§4) — *implemented.* Check live: a v1 claude-code session and a
   v2 codex session gain a newly added server and keep their conversation; a
   sleeping session applies the new selection on wake.
3. **codex history** (§7) — *implemented.* Check live on Linux and Docker
   Desktop for macOS: a codex session, one turn, a repo change, the next
   message; `session/load` succeeds and the agent answers a question about
   the first turn; `auth.json` is not carried.
4. **Repo change** (§5, §6, §8) — *implemented.* Unit tests for the stop-then-
   change flow, the option reasons, `sameMounts`, the replacement on wake
   (kept old container, commit, failure before the commit), and the
   carry-over; live: a claude-code and a codex session each get a repo added
   and keep their conversation.

`npm run typecheck`, `npm run build` and `scripts/*.test.mjs` pass at every
phase.

## 10. Out of scope

- Replacing the container of a session whose agent is attached (decision 8).
- Changing the env, the agent kind or the anchor of a started session.
- Migrating history out of a container created before its kind's history
  moved to the host.
- Keeping the container's own state (installed packages, processes) across
  recreation.
- Repo changes for kinds without host history.
- Failure windows that need a crash or a Docker timeout at one exact moment
  (decision 9), unless they lose data; F4 (§5.3) is one. Known others:
  - Apply's stop fails (a Docker timeout): the adapter is already detached
    and the record is unchanged; the next message reattaches to the same
    container.
  - The claims are checked at Apply. Another session may take a clone before
    the next wake; that wake then waits for it, as any start does.
  - The successor of a codex container is removed outside gurt (by hand, or
    the daemon losing it) after the commit and before an agent resumed: the
    next wake creates a fresh container without carrying the history over.
    The old one stays linked as `retiring`, so nothing is deleted, but the
    agent cannot resume until it is carried by hand.
  - The retention sweep (`gcStopped`) removes a stopped codex container with
    its history, as before this change; after that the repos of that
    session cannot change (§6).

## 11. As built, and what is not verified

Key code:

- Workdir (§3): `src/main/containers.ts` (`containerLayout`,
  `projectPathsOf`, the scripts' `scriptDir`, the link call in `ensure`),
  `src/main/provision.ts` (`projectLinkScript`, `linkProjectPaths`,
  `scriptDir` in `createContainer` and `restartContainer`),
  `src/main/mcp/gurtServer.ts` (the workdir line in the instructions),
  `src/plugins/agents/*/manifest.ts` (`projectPaths`).
- MCP (§4): `src/main/sessions/start.ts` (`setLiveMcp`, `reconnectWithMcp`,
  `dropAdapter`), `src/main/sessions/pure.ts` (`canEditAsleep`,
  `mcpApplyPath`, `mcpEditBlock`, `liveMcpOf`),
  `src/renderer/src/components/ChatSessionControls.tsx`.
- Repos (§5, §6): `src/main/sessions/liveRepos.ts` (`liveRepoBlock`,
  `optionBlock`, `liveRepoOptions`, `setLiveRepos`); `src/main/containers.ts`
  (`sameMounts`, `readonlyReposOf`, the replacement in `ensure`,
  `retireReplaced`, `reconcile`); `src/main/sessions/connection.ts` (the
  retire after a resume); `SessionContainer.readonlyRepos`, `history`,
  `retiring` in `src/shared/types.ts`; the `LiveRepos` block in
  `src/renderer/src/components/ConfigTab.tsx`.
- codex history (§7): `AgentManifest.historyCarryOver`,
  `src/plugins/agents/codex/manifest.ts`, `carryOverHistory` and
  `carryOverScript` in `src/main/provision.ts`.

Tested without Docker or a real agent: `scripts/docker-runtime.test.mjs`
(layout, scripts in the anchor directory, project links, `sameMounts`, the
replacement kept as `retiring` and retired, a failed setup and a failed
commit write, read ↔ read-locked restarted in place, the codex carry-over
and its failure, a daemon that does not answer, `reconcile` with a
`retiring` container), `scripts/live-repos.test.mjs` (the reasons of §6, the
stop-then-change flow, a failed write, the stamp of an old record, no wake
during the write, the retire after a resume and not after a failed one),
`scripts/operator-role.test.mjs` (layout), `scripts/acp-v2-polish.test.mjs`
(MCP in place, reconnect, a missing server, a failed write, asleep).

Not verified live (no Docker daemon or agent where this was built): all of
§9's live checks, items 1–4.

The first implementation of phases 3–4 (hot replacement under an attached
agent) is not part of this change; it is kept outside the repository for
reference.
