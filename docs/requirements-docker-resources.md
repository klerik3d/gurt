# Requirements: machine resources — leases for host checks, throttling for agents

Status: implemented (MVP) · Target: gurt Electron MVP (this repo)

Many agents plus RPM's own checks used to hang the machine. The number of
sessions is not the problem: twenty agents waiting for their model cost almost
nothing, while two or three agents running tests plus one RPM check is enough.
So gurt limits **heavy work**, not sessions. Heavy work comes in two kinds,
handled differently:

- **started by the host** (an RPM check): it can be *held back* until the
  machine has room — a **lease** from the broker's queue;
- **started by an agent inside its container** (`npm test` and the like): gurt
  cannot hold it back, only **slow it down** — **throttling** with
  `docker update --cpus`.

Key code: `src/main/resources/` (`policy.ts` — the pure decisions;
`broker.ts` — the stateful broker over injected docker and disk; `docker.ts` —
the docker CLI and the files; `index.ts` — the app's broker),
`src/shared/resources.ts` (settings, snapshot), `src/main/rpmPorts/check.ts`
(the check port behind a lease), `src/rpm/main/engine.ts` (`CheckLive`,
`runCheck`, `pauseLocked`, `checkSettled`), `src/rpm/core/checkProgress.ts`,
`src/rpm/ui/CheckView.tsx`. Tests: `scripts/resources.test.mjs`, the check
cases in `scripts/rpm-engine.test.mjs`, `rpm-ports.test.mjs`,
`rpm-chat-ui.test.mjs`; the docker-free end-to-end run is
`scripts/smoke-rpm-check.mjs` over a fake docker host.

## 1. Budget and samples

- **Budget** = the Docker daemon's machine (`docker info`: `NCPU`, `MemTotal`)
  minus a reserve for the host and the UI. Defaults: **1 core** and **20 %** of
  memory (never below half a core / 0.5 GiB). `docker info` is asked again every
  minute — Docker Desktop's size can change without a restart.
- **Samples**: every **5 s**, one `docker ps` (label `gurt.session`) and one
  `docker stats --no-stream` over those containers → CPU (cores) and memory per
  session. Single-flight, bounded (20 s). Docker unreachable: the sample fails,
  the broker keeps the last one, and nothing throws (Settings shows the error).
- Only gurt's session containers are measured. Load outside them (the host, the
  proxies, other projects) is what the reserve is for.

## 2. Leases

`acquire({ kind, session, key, weight?, priority?, label, onWait })` →
`{ granted: Promise<boolean>, cancel(), release(), wait() }`.

- **Grant rule.** The head of the queue is granted when
  *measured load + what granted leases have not shown yet + its weight* fits the
  budget, CPU and memory both. "Not shown yet": a granted lease counts its
  container as `max(measured, weight)`, so a check that has just started (or is
  between heavy phases) is not counted as free room.
- **One lease is always granted** when none is held, whatever the budget or the
  agents' load says — otherwise a check heavier than the machine, or a machine
  kept busy by agents, would wait forever. Agents' load alone therefore never
  queues a check; it gets throttled instead (§3).
- **FIFO within a priority, no starvation**: only the head can be granted, so a
  small lease never overtakes a large one that waits. Higher priority first
  (every RPM check is priority 0 today).
- **A waiting lease knows** its place, how many wait, since when, which resource
  is short, the numbers (in use / budget / needed) and **what holds the
  machine** — each session with load, as "the check of …" or "the agent of …",
  the largest first (its own agent is left out).
- Before `docker info` has answered (the first seconds after start, while RPM's
  recovery may already start checks), there is no budget: leases are granted
  **one at a time**.
- Re-evaluated on every sample, acquire, release and cancel. `onWait` is called
  with the new place each time; the holder throttles what it does with it.

### Weights

A check's weight is the **heaviest of its repo's last 5 peaks** (key
`<workspace>/<repo>`), else the default **2 cores / 2 GiB**, never more than the
budget. The peak is the check's container's CPU and memory, maximum over the
samples taken while it held the lease, recorded on release — the broker sees it
itself, nothing in the container reports anything. Stored in
`~/.gurt/resource-history.json`.

## 3. Throttling

- **Hot**: an agent container above **1.5 cores** on **3 samples in a row**.
- **Pressure**: the measured load is over the CPU budget, **or** a lease waits.
- Under pressure every hot container is limited with
  `docker update --cpus 1` (setting: the throttled limit).
- **Never throttled**: a container whose session holds a granted lease (its
  check runs there), and one that already gets a lease is given its limit back
  at once. A container whose env set its own `--cpu-quota`/`--cpu-period` is
  left alone (`--cpus` would conflict). One already at or under the limit too.
- **Hysteresis**: limits go back only after **3 calm samples in a row** (load
  under **70 %** of the budget, nothing waiting), **one container per sample,
  the oldest first** — an agent that heats up again ends the calm before the
  next one is let go.
- **Memory is never throttled** (it cannot be without killing); it only counts
  in admission. No `--memory`, no `docker pause`.

### The way back survives a crash

`docker update` **outlives a container restart**, so a limit gurt forgets would
stay forever. Before each update the container's original
`HostConfig.NanoCpus` (an env's `runArgs` may have set it) is written to
`~/.gurt/resource-throttle.json`; the entry is removed only after the limit has
been given back. The limit goes back:

1. when the pressure is gone (above);
2. when the session's container stops or the session is deleted
   (`container.status` ≠ running, `session.deleted`); a container that no longer
   exists is just forgotten;
3. **at the next start of the app**, before the first sample: every entry left
   in the file is given back (after the boot restore, so Docker is reconciled).

Cases 2 and 3 — and a container that gets a lease, and throttling switched
off — are limits that **must** go back: one that meets a down daemon stays
due and **every sample tries again**, whatever the load (the calm rule of
case 1 does not apply to it).

A throttle is decided on a sample and applied after an inspect and a disk
write; just before `docker update` the broker looks again, and a session that
got a lease meanwhile is not throttled. Nor is a session whose container
stopped after the sample the decision was made on: the stop's restore runs
behind any throttle already on its way, and drops it.

**Docker cannot unset a CPU limit**: the daemon ignores `--cpus 0` (moby's
`UpdateContainer` only applies a non-zero `NanoCPUs`). A container that had no
limit gets back `--cpus <all of the daemon's cores>`, which is no limit in
effect; `docker inspect` then shows that number instead of 0 until the
container is recreated.

## 4. RPM checks behind a lease

- The check port (`createCheckPort`) takes a lease per command before
  `CheckRunner.run`, and gives it back when the command ends — finished, timed
  out, stopped, failed to run. Its container's peak goes into the history.
- **Waiting is neither a failure nor an attempt.** Nothing is journaled while a
  check waits; `redStreak` does not move; `CHECK_TIMEOUT_MS` (20 min) counts from
  the command's actual start. The `check` entry's runs carry `waitedMs`.
- **Skip check, Stop and Pause work while it waits**: they cancel the lease —
  no exec, no `docker stop`. Skip and Stop end the step as before. **Pause** on a
  waiting check ends the step `fail interrupted` ("paused while the check waited
  for resources") so the queue slot is freed; Resume checks again. Pause on a
  running check changes nothing (as for any step).
- **Restart while a check waits**: nothing new in the journal model. Recovery
  treats the open `check` step like any interrupted check (confirmed container
  stop, `fail interrupted`), decides again, and the new check queues again.
  The broker's queue is memory only.

## 5. What you see

One `CheckProgress` (built by the engine, never journaled; once done, rebuilt
from the `check`/`fail`/`end` entry) feeds both places:

- **The executor's chat**: one check line per check step (`RpmChatLine.kind
  'check'`), written when the step starts and **patched in place** (a session
  log `patch` record) as it waits, runs and ends:
  - *waiting for resources* · `repo · command` · "2nd of 2 in queue" · a ticking
    clock · the short resource and what holds it;
  - *running* · `repo · command` · a ticking clock · the last 20 output lines
    (CheckRunner's throttled `onProgress`: once a second at first, every 10 s
    after five minutes);
  - *passed / failed* · exit code · time · "waited … for resources" · the output
    (the failing command's) behind ▾; *skipped / stopped / could not run* with
    why. A restart's recovery patches the line it left behind.
  - **Skip check** and **Stop** right on the line while it waits or runs.
- **The Review tab**: the status line says "Check waits for resources · next in
  queue" / "Running check · repo"; under it the same block. "check passed ▸"
  opens the last check's commands with code, time, wait and output.
- The session's mark shows a waiting check as **queued** (`SessionInfo.flow`),
  a running one as checking, as before.
- **Settings → Docker → Machine resources**: the switches and numbers of §6,
  and the broker now — load vs budget, the checks running and waiting, the
  agents throttled.

## 6. Settings and defaults

`~/.gurt/resources.json` (Settings → Docker → Machine resources):

| setting | default | |
| --- | --- | --- |
| `enabled` | on | off: every lease is granted at once, nothing is throttled, limits go back |
| `reserveCpus` | 1 | cores kept for the host |
| `reserveMemoryPercent` | 20 | memory kept for the host |
| `throttle` | on | off: leases only, limits go back |
| `throttleCpus` | 1 | the limit a hot agent gets |
| `hotCpus` | 1.5 | hot above this, 3 samples in a row |

Not settings: the 5 s sample (`GURT_RESOURCES_TICK_MS` shortens it for the
smoke), 3 hot / 3 calm samples, the 70 % calm line, 5 peaks kept, the 2 cores /
2 GiB default weight.

## 7. Limits and next steps

- Out of scope, untouched: the session scheduler, `maxConcurrentSessions`,
  idle-stop and GC; container starts and image builds are not leased.
- Agents' own heavy work is only throttled, never queued: a `run_heavy` MCP tool
  and parallelism hints in the container env (`MAKEFLAGS`…) are next steps, as
  is PSI (pressure stall) instead of `docker stats`.
- Memory pressure from agents is not acted on; it only delays checks.
- The load outside gurt's session containers is not measured.
- A multi-repo check takes one lease per command: another check may run
  between its repos.
- Throttling picks containers by CPU alone; one busy agent may be squeezed
  while several medium ones are not.
- The unset-limit caveat of §3 (`--cpus <NCPU>` instead of 0).
