# Requirements: session roles (executor / researcher / reviewer)

Status: implemented · Target: gurt Electron MVP (this repo)

Key code: `src/shared/types.ts` (`SessionRole`, the role predicates,
`AgentSessionRequest`), `src/main/sessions.ts` (lock by role, turn contract by
role, `createAgentDraft`), `src/main/mcp/gurtServer.ts` (per-role instructions
and tool set, `create_session`), `src/main/containers.ts` +
`src/main/provision.ts` (read-only mounts), `src/main/store.ts` (migration),
`src/renderer/src/components/{Sidebar,tags,SessionPane,Chat}.tsx`.

Extends `requirements-turn-contract.md` (the `complete` tool) and
`requirements-multirepo-sessions.md` (discovery sessions). Relation to
`design-orchestration.md`: that file sketches a heavier pipeline model (typed
artifacts, `ReviewVerdict` schemas, stage bindings) and remains an unapproved
sketch; this document is the simpler path actually taken — roles are session
configuration, verdicts are plain chat text, and the only orchestration
primitive is "an agent drafts another session, the user launches it".

> **Superseded in part** by `requirements-repo-mounts.md`: the mounts,
> clone-lock and multi-repo columns of §2's table, §4, the reviewer role and
> the (role, repos) rule are gone — how each repo is mounted and locked is
> per-repo session configuration (`write` / `read-locked` / `read`), any
> session may hold any number of repos, and the role decides only the tool
> set. Drafts as approval (§3) and the turn contract by role (§5) stand.

> **Superseded in part** by `requirements-mcp-proxy.md` §10: the
> container-side git credential broker (`src/main/git/broker.ts`), the
> container shims, ssh git support and the `gitAccess` session flag are
> removed. Wherever this document treats those as live, read: the container
> holds no credentials at all, and authenticated git is exclusively the
> host-side github MCP tools. The host credential broker survives as
> `src/main/git/hostCredBroker.ts`.

> **Superseded in part** by `requirements-review-loop.md`: verdicts are no
> longer only plain chat text, and §6's "structured verdicts … explicitly not
> taken" is reversed — a review loop's `reviewer` delivers a typed
> `ReviewVerdict` through `submit_review`.

## 1. Motivation

Today a session's behavior is inferred: `repos.length > 1` makes it a
discovery session (read-only by convention, no lock, no git broker), one repo
makes it a read-write worker. Review work has no shape at all. Roles make the
intent explicit: a session is created *as* an executor, a researcher, or a
reviewer, and its tools, mounts, and locking follow from that — instead of
from repo count.

The philosophy stays "many small sessions": a role does one narrow job; work
fans out by creating new sessions (as drafts), not by growing one session.

## 2. The roles

The role is part of the session's configuration: chosen at creation,
immutable, like everything else about a session.

| role       | mounts     | clone lock | `complete` | `create_session` | multi-repo |
| ---------- | ---------- | ---------- | ---------- | ---------------- | ---------- |
| executor   | read-write | holds      | yes        | no               | no         |
| researcher | read-only  | none       | no         | yes              | only role allowed |
| reviewer   | read-only  | holds      | no         | yes (fixer only) | no         |

### Executor

Today's default session, unchanged. Input: requirements in the start prompt.
Output: changed files in the working tree, reported through `complete`
(`requirements-turn-contract.md`). Single repo, read-write clone, exclusive
lock, git broker per `gitAccess`.

**Fixer (tentative executor variant).** An executor created to fix review
findings on a clone that already carries another session's proposal. Proposal
lookup is already per-clone, last-wins (`latestProposal(ws, task, repo)`
prefills the Commit modal), so a fixer works out of the box by simply
overwriting. The variant, if wanted later: its `complete` *appends* to the
clone's existing proposal (subject kept, body extended) instead of replacing
it. Decide when the plain overwrite proves insufficient — not designed here.

### Researcher

Chat is the primary format; there is no deliverable and no turn contract —
the `complete` tool is not offered at all. All repos are mounted read-only;
no clone lock is taken, so a researcher never blocks (and is never blocked
by) other sessions. A multi-repo session is *always* a researcher — the
discovery session of `requirements-multirepo-sessions.md` becomes this role;
a researcher on a single repo is equally valid (read-only decouples from repo
count).

A researcher can fan work out: the `create_session` tool (see §3) drafts
executor or reviewer sessions, fully configured. Nothing flows back — the
researcher does not wait for, observe, or receive results of the sessions it
drafted.

### Reviewer

Input: a review prompt carrying the requirements and pointing at one clone.
The reviewer judges the clone's **uncommitted changes** against those
requirements. The repo was intended to be mounted read-only, with the reviewer
**holding the exclusive clone lock** so that while the review runs nothing may
mutate the working tree, exactly the way an executor excludes parallel writers
today. Read-only plus locked is the one new mount/lock combination this
document introduces.

*Stopgap, 2026-08-24:* the read-only mount left a reviewer unable to install
dependencies or run typecheck/tests against the diff it judges — a real loss
for the role's whole purpose, and there was no writable-scratch-mount
mechanism to give it deps without full write access (see §4). Until that
mechanism exists, the reviewer's mount is plain read-write, same as an
executor's; only researcher keeps the filesystem-level read-only bind. The
lock, the missing `complete`/git broker, and everything else about the role
are unchanged — this narrows one flag, not the role. Revisit once a writable
subpath (or similar) mechanism lets a read-only mount host installed deps.

The verdict is the reviewer's plain chat reply — no structured artifact, no
tool call, and it gates nothing: whether to commit anyway is always the
user's call. When fixes are needed the reviewer drafts a fixer executor via
`create_session`. The reviewer never waits for the fixer — drafting is
fire-and-forget; releasing the lock so the fixer can run is the user's job
(delete or stop the reviewer session), like all lock management.

## 3. Spawning: `create_session`, drafts as approval

`create_session` lives on the per-session gurt MCP server and is offered only
to researchers and reviewers. It creates a **draft** in the same task: role,
repo(s), agent kind, config values, start prompt — everything the New Session
modal takes, everything editable afterward. The draft never runs by itself:
the user reviewing and launching (or editing, or deleting) the draft *is* the
approval step. A different approval mechanism may replace drafts later.

The one thing a draft does **not** inherit is the environment. An omitted
`env` resolves to the *target repo's own* default — the env whose
`EnvConfig.repo` names `repos[0]`, the registry link read backwards
(`store.envsDefaultingToRepo`) — and not to the container the spawning session
happens to run in. Inheriting the spawner's env was silent drift: a researcher
sitting in some ad-hoc container handed that container to every session it
drafted, for any repo, and nothing in the request or the resulting draft said
so. Naming a different env stays possible but never implicit — it takes
`confirmNonDefaultEnv: true`, so the wrong container is always a decision and
never an oversight. Where the registry offers no default to speak of, the
caller names the env instead: a repo no env claims requires `env` (and then
takes it as-is — there is no default for it to contradict), a repo several
envs claim requires `env` from that set (any of them is a default, so no
confirmation is asked for; anything outside it still needs the flag).

A **researcher** (only) may aim the draft at another task via the optional
`task` field, created on the spot if missing. This serves the "that's out of
scope — spin it into its own task" moment mid-research: the tangent becomes a
task with a fully drafted session, and the current conversation stays on
topic. A reviewer has no `task` field at all — its draft exists to fix the
clone it holds, and that clone lives in the reviewer's own task.

No spawn-graph limits, no depth control, no flow management: since every
spawn is an inert draft, the user interrupts the flow at any moment by simply
not launching. Provenance ("created by session X") is not surfaced in the UI
this pass.

**Correcting a draft** (2026-11-26). A draft that came out wrong used to stay
wrong: the spawner could only draft a second one next to it. The draft now
records its spawner (`SessionInfo.draftedBy`, persisted, not carried by
copies), and the roles that have `create_session` also get `list_drafts` (the
drafts this session made, with their state) and `update_session` (edit one of
them: `create_session`'s fields, all optional, only the supplied ones change,
`repos` replaces the list). A new `task` moves the draft: a record lives
with its task, so the moved draft is a copy there under a new id, and the
original is deleted — nothing is lost, an unlaunched draft has no chat,
container or queue slot. The checks are `create_session`'s —
role gating, registered repos/env, a denied agent, the env following the
anchor repo — and the edit goes through the same `editDraft` path the user's
edits take. The env is re-resolved only when the update names it or re-points
the repos, so a prompt or role fix keeps a container the user picked by hand.
Two limits: only the spawner's **own** drafts (the binding is the session's
id, never one the agent names), and only **until the user first launches or
queues it** — from then on it is theirs (`SessionInfo.handedOff`, persisted,
never cleared), even when a failed start or a cancelled queue slot puts it
back in `draft`. `list_drafts` then reports it by id and state only: its
prompt, title and configuration may by now be what the user wrote, and are
not the agent's to read. Drafts made before `draftedBy` existed are not editable: no
record says who made them, and guessing would hand the agent drafts that are
not its own.

## 4. Mounts and locks

- Read-only is enforced at the mount level (Docker `readonly` bind mounts),
  not by convention — this closes the deferral recorded in
  `requirements-multirepo-sessions.md` §3 for researcher sessions.
  *(Since narrowed to researcher only, 2026-08-24 — see the reviewer stopgap
  in §2: reviewer's mount is plain read-write, no writable-subpath mechanism
  existing yet to give it deps without full write access.)* Executors keep
  plain read-write mounts.
- Reviewer needs the single-repo mount path a discovery session's wrapper
  mechanism generalized (today read-only thinking exists only in the
  multi-repo wrapper path) — but not, for now, its read-only mode (see above).
- A mounted session with exactly one repo gets its container-side
  `workspaceFolder` pointed at that repo's mount, not the wrapper root, so
  lifecycle hooks and `exec` land with the checkout as cwd
  (`provision.ts` `devcontainerUp`). A read-only mount (researcher) additionally
  has `onCreateCommand`/`updateContentCommand`/`postCreateCommand` stripped
  from its merged config before `up` — those hooks exist to prepare a writable
  checkout and would otherwise fail deterministically against the read-only
  bind, burning a retry `CREATE_HOOK_RE` cannot tell apart from a transient
  one. Reviewer runs its env's hooks unmodified.
- Locking is unchanged mechanically: the scheduler's exclusive clone lock is
  taken by executors (as today) and reviewers (new), skipped for researchers
  (as discovery sessions do today). Lifetimes are managed by the user.

## 5. Turn contract by role

The gurt MCP server is already per-session; its instructions and tool set
become a function of the role:

- **executor / fixer** — `complete` exactly as in
  `requirements-turn-contract.md`, plus nothing.
- **researcher** — no `complete`; `create_session`; instructions describe the
  read-only, fan-out-by-draft contract.
- **reviewer** — no `complete`; `create_session` restricted to fixer
  executors; instructions delivered via MCP init, like `GURT_INSTRUCTIONS`
  (the concrete wording lives with the implementation, not in this doc).

## 6. Non-goals (this pass)

- Structured verdicts / `ReviewVerdict` artifacts (see
  `design-orchestration.md` — explicitly not taken).
- Result routing from spawned sessions back to the spawner.
- Spawn-graph limits or automatic flow control.
- Automatic lock release on verdict; provenance in the UI.
- The fixer's append-to-proposal semantics (see §2, tentative).

## 7. Touchpoints

`src/shared/types.ts` (role on `SessionInfo`), `src/main/sessions.ts`
(lock by role, tool gating), `src/main/mcp/gurtServer.ts` (role-dependent
instructions and tool set, `create_session`), `src/main/provision.ts` /
`src/main/containers.ts` (read-only mounts, single-repo read-only mode),
`src/renderer/src/components/Sidebar.tsx` (role picker in the New Session
modal).

## 8. As built

Decisions taken while implementing the above — the parts a reader would
otherwise have to re-derive from the diff:

- **The role is read through one function, never off the field.**
  `sessionRole(info)` folds an absent `role` the way behaviour was inferred
  before: more than one repo → researcher, otherwise executor. Everything
  role-dependent (locks, mounts, tools) goes through it, and the four
  predicates (`roleIsReadOnly`, `roleLocksClone`, `roleHasTurnContract`,
  `roleAllowsMultiRepo`) plus `spawnableRoles` are the whole of §2's table in
  code. `readSessions` writes the same fold back to disk once, so the role
  stops being derived from repo count anywhere.
- **"Immutable" means immutable once it has run.** The role is editable while
  the session is a draft, exactly like its repos and env (`editDraft` ignores
  every non-draft session), and changing it releases a container a failed start
  may have left — the role decides whether that container's mounts are
  read-only, so it is as structural as the repo set. The one (role, repos) rule
  is enforced in `assertRoleFitsRepos` at every entrance: create, draft edit,
  `create_session`.
- **Read-only implies no git broker.** `gitAccess` is forced off for a
  researcher and a reviewer (at creation, at draft edit, and again in
  `resolveLaunch`), and the toggle is hidden in the modal. Not in §2's table,
  but a consequence of it: the clone refuses writes at the mount, so native
  git could only fail later and more confusingly.
- **One mount path for "not a plain read-write single repo".** The wrapper
  `--workspace-folder` the multi-repo case introduced is now used whenever the
  repos must be mounted explicitly — more than one, or any read-only role
  (`usesRepoMounts` in `containers.ts`) — and each mount carries
  `,readonly` for the read-only roles. So a single-repo reviewer's clone lands
  at `<workspaceFolder>/<repo>` rather than at the workspace folder itself, and
  an executor's path is byte-for-byte what it was. *(Delivery since changed,
  2026-08-17: `--mount` flags → the `mounts` array of the per-session merged
  config, and the sibling root is the env config's `workspaceFolder`, not
  `/workspaces/repos` — see the amended mount bullet in
  `requirements-multirepo-sessions.md` §2.)* The mounted workspace directory
  is `<session scratch dir>/repos`; its on-disk path keeps the `.multirepo` segment
  so containers already provisioned against it still resolve. A discovery
  session that already has a live container keeps it — and therefore its
  read-write mounts — until that container is recreated; only the mounts are
  affected, its lock and tool set follow the role from the first restore.
- **A reviewer's lock has the same lifetime as an executor's**, i.e. its
  container's: the idle grace period, or immediately when something is queued
  behind that clone (the queue handoff in `kernel.ts`). §4's "lifetimes are
  managed by the user" and §2's "releasing the lock is the user's job" are about
  *not* adding a verdict-triggered release — the existing container policy is
  untouched, which is what "unchanged mechanically" asks for.
- **No `complete` also means no nudge.** `postTurnDecision` takes
  `hasContract`; for a researcher/reviewer it returns `none` for every input,
  so a turn that ends without `complete` is simply the end of the turn — never
  a nudge for a tool their server does not expose, never an `incomplete` mark.
- **`create_session` narrows its own schema.** The offered `role` is a zod enum
  built from `spawnableRoles(spawner)`, so a reviewer's tool cannot even
  express anything but `executor`, and `repos` is exactly one entry (no
  draftable role may hold more). Everything else is optional and inherited from
  the spawning session (agent, MCP selection, auto-allow, config values) — the
  `env` excepted, which follows the target repo (§3) and whose `.describe()`
  text says so, with `confirmNonDefaultEnv` as the field that makes a
  non-default container impossible to reach by inattention.
  Host-side rules that a schema cannot carry — role gating, a repo or env the
  agent invented — come back as an `isError` result with the message, so the
  agent self-corrects at the tool layer instead of the user finding a broken
  draft later. The spawn is also pushed into the spawner's own timeline
  (`create_session: drafted <role> "<title>"`): the draft is a to-do for the
  user, and that feed is where they are looking.
- **Cross-task drafting narrows the same way.** The `task` field exists only in
  the researcher's schema (a reviewer cannot even express it), and the host
  gates it again in `createAgentDraft` — belt and braces, like the role enum.
  The target task materializes through the kernel's `ensureTask` *before* the
  draft is created: the session's first persist mkdir-p's its way into the task
  directory, so a missing `task.json` marker would leave a task invisible in
  the tree (the same invariant the IPC create boundary enforces). The name is
  agent input, so `createTask`'s `validateName` runs on it; an existing task is
  simply drafted into.
- **Agents name things short** (2026-12-21). Left alone, an agent names a task
  after the whole ticket. The `task` description asks for 2–4 kebab-case words,
  at most ~30 characters, no ticket prose (`csv-export`,
  `fix-login-redirect`), the researcher's and inspector's instructions say
  the same, and the session `title` asks for 2–5 words, at most ~40
  characters ("fix review findings"). The schema caps agent input only —
  `task` at 40 characters, `title` at 48, in `create_session`,
  `update_session` and `propose_scope`'s sessions — so an over-long name is an
  `isError` result saying the limit and what a good name looks like; the user's
  own limit for a scope name stays 100 (`SCOPE_NAME_MAX`). One consequence: an
  agent cannot draft into an existing task whose name is longer than 40. The timeline line appends `in task "<name>"` for a
  cross-task draft — the row it points at is not in this task's subtree.
- **Read-only is about the clone, not about the network.** An MCP server the
  user attaches (`github` in full mode, say) is untouched by the role: the
  instructions tell a researcher and a reviewer to ship nothing, but no mount
  can stop a forge API call. Gating MCP modes by role is not part of this pass.
- **UI.** The role picker sits above the repository picker in the New Session
  modal, because it governs it: multi-select is offered for a researcher and a
  pick *replaces* the selection for the other roles. The role is shown as a
  tag in the draft settings row and in the chat/session header pill (`ROLE_INFO`
  in `tags.tsx` is the single source of the labels, hints and glyphs).

## 9. Acceptance

1. `npm run typecheck` is clean (both projects).
2. `node scripts/draft-env-default.test.mjs` — the `create_session` env rule:
   omitted resolves to the repo's default (not the spawner's env), a matching
   explicit env passes, a mismatching one is rejected without
   `confirmNonDefaultEnv` and accepted with it, the no-default and
   ambiguous-default repos, and that the interactive path is untouched.
3. `node scripts/session-roles.test.mjs` — the role table, the (role, repos)
   rule, git access per role, reviewer-locks vs. researcher-locks-nothing
   (direct start *and* through the queue), draft role edits, the full
   `create_session` gating matrix, and the pre-roles migration.
4. `node scripts/gurt-mcp.test.mjs` — per-role tool sets over real HTTP
   (`complete` for an executor only, `create_session` for the other two with a
   per-spawner `role` enum), plus the `create_session` rejection matrix.
5. `node scripts/turn-contract.test.mjs` — the nudge matrix, including that a
   role without the contract never nudges and never marks `incomplete`.
6. `npm run build && node scripts/smoke-roles.mjs` — the real modal: default
   role, single vs. multi repo select, git access hidden for a read-only role,
   the role reaching `sessions.json` and the draft pane, and a draft's role
   being editable afterwards.
7. The rest of `scripts/*.test.mjs` passes unmodified.
8. **Not yet verified**: the `readonly` bind mounts against a real Docker
   daemon — this environment has none, the same gap
   `requirements-multirepo-sessions.md` §5.4 records for the wrapper-mount path
   it builds on. What to check on first real use: an agent in a researcher or
   reviewer session cannot write inside `/workspaces/repos/<repo>`, while the
   wrapper directory itself stays writable, and `devcontainer up` accepts the
   `,readonly` mount suffix.
