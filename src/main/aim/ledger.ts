// The AIM journal's writer (docs/requirements-invocations.md): events of the
// invocation door and of each turn, one JSONL line each, under
// `<GURT_ROOT>/ledger/<YYYY-MM>.jsonl`. Accounting only — a journal that
// cannot be written never stops a turn.
import type { AimEvent } from '../../shared/aim/events'

import { createLogger } from '../log'
import { redact } from '../redact'
import * as store from '../store'
import { USAGE_RETENTION_MS } from '../usage'

const log = createLogger('ledger')

/** How far back the journal is kept: the same as the usage ledger. */
export const LEDGER_RETENTION_MS = USAGE_RETENTION_MS

export interface Ledger {
  /** Never rejects: a failed write is logged (`ledger.write.fail`) and the caller goes on. */
  write(e: AimEvent): Promise<void>
  read(q?: { sinceMs?: number; session?: string }): Promise<AimEvent[]>
  /** Settles once the first prune ran. Never rejects. */
  ready: Promise<void>
}

/** The event as it goes to disk: the one free-text field (`stopReason`) passes
 *  the secret redactor. */
function scrubbed(e: AimEvent): AimEvent {
  const data = e.data as { stopReason?: unknown }
  if (typeof data.stopReason !== 'string') return e
  return { ...e, data: { ...e.data, stopReason: redact(data.stopReason) } } as AimEvent
}

export function createLedger(opts: { now?: () => number } = {}): Ledger {
  const now = opts.now ?? Date.now
  let prunedMonth = ''
  const prune = async (): Promise<void> => {
    prunedMonth = new Date(now()).toISOString().slice(0, 7)
    try {
      await store.pruneLedger(LEDGER_RETENTION_MS, now())
    } catch (e) {
      log.error('ledger.write.fail', { type: 'prune', err: e })
    }
  }
  const ready = prune()
  return {
    ready,
    async write(e) {
      try {
        // The first write of a new month prunes again, off the writer's path.
        if (e.ts.slice(0, 7) > prunedMonth) void prune()
        await store.appendLedger([scrubbed(e)])
      } catch (err) {
        log.error('ledger.write.fail', { type: e.type, err })
      }
    },
    read: (q) => store.readLedger(q)
  }
}

