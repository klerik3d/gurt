// `CheckPort` (t3v2 §4.2, §7) over the existing CheckRunner: the repo's check
// command in the executor's container, login shell, /workspaces/<repo>, tail
// ring 60 lines / 8 KB, 20-minute timeout. Killing a check is stopping the
// executor's container, confirmed by an inspect (CheckRunner does both).
//
// Behind the resource broker (docs/requirements-docker-resources.md): each
// command first takes a lease — it may wait in the broker's queue — and gives it
// back when it ends, however it ends; its container's peak goes into the weight
// history of `<ws>/<repo>`. The 20-minute timeout counts from the start, not
// from the wait. A stop while it waits only leaves the queue: nothing ran, so no
// container is stopped.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { CheckPort, CheckWatch } from '../../rpm/main'
import type { CheckRun, CheckWait } from '../../rpm/core'
import { CheckRunner, type CheckResult } from '../reviewCheck'
import type { ContainerManager } from '../containers'
import type { SessionManager } from '../sessions'
import type { ResourceBroker } from '../resources'
import { wsDir } from '../store'
import type { RepoConfig } from '../../shared/types'
import type { LeaseWait } from '../../shared/resources'

/** What the port needs of the resource broker. Absent: every check runs at once, as before the broker. */
export interface CheckResources {
  acquire: ResourceBroker['acquire']
  /** The executor's workspace and title: the weight history's key and the lease's label. */
  facts(executor: string): { ws: string; title: string } | undefined
}

/** A workspace's repos as configured now. Synchronous because `commands` is. */
export type ReposOf = (ws: string) => Pick<RepoConfig, 'name' | 'check'>[]

/** workspace.json read as `getWorkspace` reads it, minus everything but the repos. */
export const readReposSync: ReposOf = (ws) => {
  try {
    const raw = JSON.parse(readFileSync(path.join(wsDir(ws), 'workspace.json'), 'utf8')) as { repos?: unknown }
    return Array.isArray(raw.repos) ? (raw.repos as Pick<RepoConfig, 'name' | 'check'>[]) : []
  } catch {
    return []
  }
}

const toRun = (r: CheckResult, waitedMs: number): CheckRun => ({
  repo: r.repo,
  command: r.command,
  code: r.code,
  ms: r.ms,
  tail: r.tail,
  ...(r.timedOut ? { timedOut: true } : {}),
  ...(waitedMs >= 1000 ? { waitedMs } : {})
})

/** The broker's word for a waiting lease, as RPM shows it. */
export const toCheckWait = (w: LeaseWait): CheckWait => ({
  position: w.position,
  queued: w.queued,
  since: w.since,
  short: w.short,
  holders: w.holders.map((h) => ({ label: h.label, kind: h.kind, cpu: h.cpu, mem: h.mem })),
  used: w.used,
  ...(w.budget && { budget: w.budget }),
  need: w.need
})

const safe = (fn: () => void): void => {
  try {
    fn()
  } catch {
    // a live view must not break the check
  }
}

/**
 * `done` resolves with the run when the shell exited by itself, timed out
 * (`timedOut`, code -1; the container was stopped and confirmed) or was stopped
 * through `stop()` (code -1). It REJECTS when the check could not run (the
 * container would not come up, exec failed) or a stop could not be confirmed —
 * the engine writes `fail check-error` for that (t3v2 §7).
 */
export function createCheckPort(
  containers: Pick<ContainerManager, 'spawnExec' | 'stop' | 'isRunning' | 'status'>,
  sessions: Pick<SessionManager, 'ensureContainerUp'>,
  reposOf: ReposOf = readReposSync,
  resources?: CheckResources
): CheckPort {
  const runners = new Map<string, CheckRunner>()
  let seq = 0
  const runnerOf = (id: string): CheckRunner => {
    let r = runners.get(id)
    if (!r) {
      r = new CheckRunner({
        exec: (argv, cwd) => containers.spawnExec(id, argv, cwd),
        ensureContainerUp: async () => {
          if (containers.status(id) !== 'running') await sessions.ensureContainerUp(id)
        },
        stopContainer: () => containers.stop(id, 'idle', true),
        containerRunning: () => containers.isRunning(id)
      })
      // TODO(rpm): runners of deleted executors stay in the map until restart.
      runners.set(id, r)
    }
    return r
  }

  return {
    run(executor, repo, command, watch?: CheckWatch) {
      const runner = runnerOf(executor)
      const intent = `rpm.${++seq}`
      const facts = resources?.facts(executor)
      const lease = resources?.acquire({
        kind: 'check',
        session: executor,
        ...(facts && { key: `${facts.ws}/${repo}` }),
        label: facts?.title ?? executor,
        onWait: (w) => {
          if (w) safe(() => watch?.waiting?.(toCheckWait(w)))
        }
      })
      // waiting → running → over. A stop while waiting cancels the lease; the command never starts.
      let phase: 'waiting' | 'running' | 'over' = 'waiting'
      const asked = Date.now()
      const done = (async (): Promise<CheckRun> => {
        const granted = lease ? await lease.granted : true
        if (!granted || phase !== 'waiting') {
          phase = 'over'
          return { repo, command, code: -1, ms: 0, tail: [] }
        }
        // Synchronous from here to the runner's registration: a stop now finds the run.
        phase = 'running'
        const waited = Date.now() - asked
        safe(() => watch?.started?.(Date.now()))
        const run = await runner.run({ intent, repo, command, ...(watch?.progress && { onProgress: (lines: string[]) => safe(() => watch.progress?.(lines)) }) })
        phase = 'over'
        switch (run.status) {
          case 'finished':
          case 'stopped':
            return toRun(run.result, waited)
          case 'unconfirmed':
            // The engine keeps the clones held until a confirmed stop (task 9).
            throw Object.assign(new Error(run.detail), { unconfirmed: true })
          case 'failed-to-run':
            throw new Error(run.error)
        }
      })().finally(() => lease?.release())
      return {
        done,
        stop: async () => {
          if (phase === 'waiting') {
            phase = 'over'
            lease?.cancel()
            return { ok: true }
          }
          const s = await runner.cancel(intent)
          return s.ok ? { ok: true } : { ok: false, detail: s.detail }
        }
      }
    },

    stopContainer: (executor) => runnerOf(executor).stopContainer(),

    commands(ws, repos) {
      const config = reposOf(ws)
      const out: { repo: string; command: string }[] = []
      for (const repo of repos) {
        const command = config.find((r) => r.name === repo)?.check
        if (typeof command === 'string' && command.trim()) out.push({ repo, command: command.trim() })
      }
      return out
    }
  }
}
