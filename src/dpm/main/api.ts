// DPM's public interface for the app (docs/requirements-delivery.md §12).
import type { DeliveryView, DpmCommand, DpmConfig, QueueView, UnitView } from '../core'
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
  /** Refuses `autoMerge` without a mark (§3). */
  setConfig(session: string, patch: Partial<DpmConfig>): Promise<void>
  /** One per repo with any delivery. */
  units(ws: string, task: string): UnitView[]
  /** n omitted = the last delivery. */
  state(ws: string, task: string, repo: string, n?: number): DeliveryView | undefined
  /** Only while the unit is quiet and has something undelivered (§4.1). */
  approve(ws: string, task: string, repo: string, on: boolean, comment?: string): Promise<void>
  command(ws: string, task: string, repo: string, cmd: DpmCommand, comment?: string): Promise<void>
  queue(ws: string): QueueView
  /** `item` = `<task>#<n>`. */
  queueMove(ws: string, repo: string, item: string, to: number): Promise<void>
  queuePause(ws: string, repo: string, paused: boolean): Promise<void>
  /** Archiving refuses. */
  stepRunning(ws: string, task: string): boolean
  onChange(fn: (e: { ws: string; task: string; repo: string }) => void): () => void
}

/** `warn`: where unreadable files are reported (default `console.warn`). */
export function createDpm(ports: DpmPorts, opts?: { clock?: Clock; warn?: (msg: string) => void }): Dpm {
  return createDpmImpl(ports, opts)
}
