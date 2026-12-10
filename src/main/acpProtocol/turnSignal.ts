import type { TurnEnd } from './types'

/** One turn waiting for its end. `end` settles it once; later calls are no-ops. */
export interface OpenTurn {
  readonly sessionId: string
  readonly done: Promise<TurnEnd>
  /** Whether `end` was called (the turn's end is decided). */
  readonly ended: boolean
  end(end: TurnEnd): void
}

/**
 * The turns of one connection that have not ended yet — the one place a
 * "turn ended" signal is raised, whatever reports it: v1 ends the turn its own
 * `session/prompt` response belongs to (`OpenTurn.end`), a v2 `idle` update
 * ends the session's turn (`endSession`), and the adapter's death ends them
 * all (`closeAll`). Each turn ends exactly once.
 */
export class TurnSignal {
  private open = new Set<OpenTurn>()

  begin(sessionId: string): OpenTurn {
    let settle!: (end: TurnEnd) => void
    const done = new Promise<TurnEnd>((resolve) => (settle = resolve))
    let ended = false
    const turn: OpenTurn = {
      sessionId,
      done,
      get ended() {
        return ended
      },
      end: (end) => {
        if (!this.open.delete(turn)) return
        ended = true
        settle(end)
      }
    }
    this.open.add(turn)
    return turn
  }

  /** End every open turn of `sessionId`. */
  endSession(sessionId: string, end: TurnEnd): void {
    for (const t of [...this.open]) if (t.sessionId === sessionId) t.end(end)
  }

  /** End every open turn with `err` — the adapter is gone. */
  closeAll(err: Error): void {
    for (const t of [...this.open]) t.end({ error: err })
  }
}
