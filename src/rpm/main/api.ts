// RPM's public interface for the app (t3v2 §3.1, §4.3).
import type { SessionRole } from '../../shared/types'
import type { EntryChoice, ReviewMark, RpmBrief, RpmCommand, RpmConfig, RpmConfigPatch, RpmState, RpmToolDef, RunSummary, Severity, VerdictTo } from '../core'
import type { RpmPorts } from './ports'
import { createRpmImpl } from './rpm'

/** Time, injectable for tests. */
export interface Clock {
  /** ms since epoch */
  now(): number
  /** Call `fn` every `ms` until the returned function is called (the reviewer's plan-limit poll). */
  every(ms: number, fn: () => void): () => void
}

/** What RPM gives mcp/gurtServer (§4.3, §5). */
export interface RpmTools {
  /** The tools for a role: definitions come from rpm/core, gurtServer only registers them. */
  for(role: SessionRole): RpmToolDef[]
  /** Check a call against the current state. Refusal — throw (isError with the text).
   *  Success — what the session manager puts into the turn (`SettledTurn.tools`), and the model's answer text. */
  call(sessionId: string, name: string, input: unknown): { payload: unknown; text: string }
  /** A paragraph for the session's instructions. */
  instructions(role: SessionRole): string | undefined
}

/** Errors are `throw Error` with a text for the user («прогон закончен», «нет такой находки»…). */
export interface Rpm {
  // lifecycle (kernel)
  /** Read every journal after sessions are restored, before the scheduler's first pass. */
  load(): Promise<void>
  /** §8.2 */
  recover(): Promise<void>
  start(): void
  stop(): void

  // for IPC (§3.2): every method takes the executor session's id
  runs(executor: string): RunSummary[]
  /** run omitted = the last one. */
  state(executor: string, run?: number): RpmState | undefined
  /** Works for a draft too. */
  config(executor: string): RpmConfig
  /** Every executor's switch and last-run status at once — the scope rows'
   *  review slot, without a `state` read per executor. */
  overview(): RpmBrief[]
  setConfig(executor: string, patch: RpmConfigPatch): Promise<void>
  /** A draft executor's entry choice (requirements-rpm-review-entry §6.4); undefined = 'fix'. */
  entry(executor: string): EntryChoice | undefined
  /** Choose how the draft's review starts. Refused for anything but a draft executor. */
  setEntry(executor: string, patch: { start?: 'fix' | 'review'; pr?: string }): Promise<void>
  verdict(executor: string, id: string, to: VerdictTo, comment?: string): Promise<void>
  severity(executor: string, id: string, to: Severity, comment?: string): Promise<void>
  note(executor: string, text: string): Promise<void>
  /** `rebase` (requirements-rpm-review-entry §11) recomputes a review entry's bases and journals them as a
   *  `base` entry; it is refused while a step runs. */
  command(executor: string, cmd: RpmCommand): Promise<void>
  /** Catch-up: the review is on now, and the executor's last turn changed code while it was off — no run took it.
   *  `catchUp` opens the run that turn would have opened (from the first unreviewed turn); it throws when there
   *  is nothing to catch up. */
  catchUpPending(executor: string): boolean
  catchUp(executor: string): Promise<void>
  /** Publish findings of the live run `run` to its pull request as a GitHub review (requirements-rpm-review-entry
   *  §8.2): the `must` ones by default, every one not final with `findings: 'open'`. Resolves once the result is
   *  journaled (`published`, with the url or the error); throws only when refused. */
  publish(executor: string, run: number, opts?: { findings?: 'must' | 'open' }): Promise<void>

  // for other parts of the app
  /** §5: the model tools' handlers. */
  tools: RpmTools
  /** An RPM reviewer, or an executor with a live run. */
  owns(sessionId: string): boolean
  /** Its usual proposal/turn-ended notifications stay quiet (§11). */
  quiets(sessionId: string): boolean
  /** For the session manager at the start (§6.2): the entry id when this executor is a review entry that
   *  has not opened yet and review is on — its first message is the goal, not a task. Else undefined. */
  entryOf(sessionId: string): string | undefined
  /** Why RPM's copy of this draft's settings failed (`session.copied`); undefined when it landed. The session
   *  manager asks it right after the event and takes such a copy back. */
  copyProblem(sessionId: string): string | undefined
  /** Archiving refuses (§12). */
  stepRunning(ws: string, task: string): boolean
  /** For the Diff view now and DPM later. */
  marks(executor: string): ReviewMark[]
  /** The tree now matches the marked one. */
  markHolds(mark: ReviewMark): Promise<boolean>
  /** DPM (requirements-delivery.md §5.4): the run that the executor's turn started by message `key` opens reviews
   *  from these commits (per repo; other repos keep the usual base). Durable before it resolves; dropped once a
   *  turn with that key settles, whether or not it opened a run. */
  setBaseOverride(executor: string, key: string, base: { repo: string; commit: string }[]): Promise<void>
  onChange(fn: (e: { executor: string; run: number }) => void): () => void
}

export function createRpm(ports: RpmPorts, opts?: { clock?: Clock }): Rpm {
  return createRpmImpl(ports, opts)
}
