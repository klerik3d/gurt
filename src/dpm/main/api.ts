// DPM's public interface for the app (docs/requirements-delivery.md §12).
import type { DeliveryView, DpmCommand, DpmConfig, DpmConfigPatch, DpmOverview, QueueView, UnitView } from '../core'
import { createDpmImpl } from './dpm'
import type { DpmPorts } from './ports'

/** Time, injectable for tests. */
export interface Clock {
  /** ms since epoch */
  now(): number
  /** Call `fn` once after `ms`, unless the returned function is called first (the poller, backoff). */
  after(ms: number, fn: () => void): () => void
}

/** Errors are `throw Error` with a text for the user. */
export interface Dpm {
  // lifecycle (kernel): after RPM's
  load(): Promise<void>
  recover(): Promise<void>
  start(): void
  stop(): void

  /** Works for a draft too. */
  config(session: string): DpmConfig
  /** Catch-up: Deliver is on now, and the session's last change (its last mark with RPM on, else its last turn
   *  with changes) was never taken — it came while Deliver was off. `catchUp` takes it as that source and decides;
   *  it throws when there is nothing to catch up. */
  catchUpPending(session: string): boolean
  catchUp(session: string): Promise<void>
  /** Refuses `autoMerge` without a mark (§3). */
  setConfig(session: string, patch: DpmConfigPatch): Promise<void>
  /** One per repo with any delivery. */
  units(ws: string, task: string): UnitView[]
  /** n omitted = the last delivery. */
  state(ws: string, task: string, repo: string, n?: number): DeliveryView | undefined
  /** Only while the unit is quiet and has something undelivered (§4.1). `tree` (T13): the working tree you were
   *  shown (`DeliveryView.tree`, the diff tip → tree); approving refuses when the clone is at another tree now. */
  approve(ws: string, task: string, repo: string, on: boolean, comment?: string, tree?: string): Promise<void>
  /** T14: `n`, the delivery the command was chosen for (the one on screen); refused when another one is open now,
   *  so a Stop confirmed after #1 merged never stops #2. */
  command(ws: string, task: string, repo: string, cmd: DpmCommand, comment?: string, n?: number): Promise<void>
  queue(ws: string): QueueView
  /** Every workspace: the executors with Deliver on and every open delivery (the scope rows' delivery slot). */
  overview(): DpmOverview
  /** `item` = `<task>#<n>`. */
  /** `by` (T14, review F6): move by that many places from where the item is *in the queue being written*, resolved
   *  in the same serialized write — `to` is then ignored. A move past an end stops at it; a gone item is refused. */
  queueMove(ws: string, repo: string, item: string, to: number, by?: number): Promise<void>
  queuePause(ws: string, repo: string, paused: boolean): Promise<void>
  /** Archiving refuses. */
  stepRunning(ws: string, task: string): boolean
  onChange(fn: (e: { ws: string; task: string; repo: string }) => void): () => void

  // the scope's lifecycle (kernel, T12)
  /** §4.3: the scope is deleted or archived. It is held still first: nothing of it starts any more, and the work
   *  already queued for its units is waited for. `archived` then refuses while a step runs (§12), ending nothing.
   *  `scope-deleted` cuts a running step as `stop` does: its effect finishes and its result is dropped. Every
   *  open delivery ends with `why`; a delivery waiting to open is dropped; the deliveries leave their queues.
   *  Nothing of the scope starts again until `forget`. Throws the first failure, after trying all. */
  endScope(ws: string, task: string, why: 'scope-deleted' | 'archived'): Promise<void>
  /** The scope's files were removed, moved or brought back (delete, archive, rename, restore): DPM drops what it
   *  keeps in memory and reads the scope from disk again, with the timers of what is open there. `task` omitted:
   *  the whole workspace, with its queue file. Not while a step of the scope runs: its result would be lost. */
  forget(ws: string, task?: string): void
  /** Why the scope may not be renamed now, or undefined (a quick check, before anything is stopped). A delivery
   *  that is open or waiting to open names the scope in its journal, its queue item and its PR's branch. */
  renameRefusal(ws: string, task: string): string | undefined
  /** Rename: the scope held still, then the same refusal as `renameRefusal`, decided after its units' queued work
   *  (a first delivery may be opening). Resolves with the function that lets the scope go on. */
  freezeScope(ws: string, task: string): Promise<() => void>
}

/** `warn`: where unreadable files are reported (default `console.warn`). */
export function createDpm(ports: DpmPorts, opts?: { clock?: Clock; warn?: (msg: string) => void }): Dpm {
  return createDpmImpl(ports, opts)
}
