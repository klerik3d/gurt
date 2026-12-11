import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { hostPath } from './hostPath'
import { createLogger } from './log'

// Named `procLog` because most functions here take a `log: LogSink` sink.
export const procLog = createLogger('proc')

/** Cap on the unterminated remainder buffered between chunks in `lineBuffer`. A
 *  process that never emits '\n' must not grow it without bound — matches the
 *  record truncation limit in log.ts. Well above any realistic secret length,
 *  but not a hard guarantee: a single line longer than this with no '\n' can
 *  still force a flush mid-secret, splitting it across two redacted records.
 *  Accepted as a rare edge case (real docker/git output does not run this
 *  long without a newline) — the unbounded-growth risk this cap prevents
 *  matters more than closing that last gap. */
const MAX_LINE_BUFFER = 32 * 1024

/**
 * Trace one child process. Container lifecycle steps are rare and slow enough
 * that they belong in the default log; frequent host probes (`git`,
 * `docker inspect`, `tar`) run several times per panel refresh, so they trace
 * at DBG — a failing one still surfaces at WRN. argv rides through the ctx
 * redactor, which scrubs `://user:pass@` URLs and every known secret value —
 * but that only catches known secrets, not free-form prose (a commit
 * message). A caller whose argv carries prose passes `opaqueArgv` so this
 * traces an argument count instead, never the values — the same treatment
 * `ipc.ts`'s `OPAQUE_ARGS` gives `changesCommit` at the IPC boundary; without
 * it that protection is defeated the moment the same call reaches a subprocess.
 */
export function traceProc(
  level: 'info' | 'debug',
  cmd: string,
  argv: string[],
  pid: number | undefined,
  opaqueArgv = false
): (code: number | null, ms: number, ok: boolean) => void {
  procLog[level]('proc.spawn', {
    cmd,
    argv: opaqueArgv ? `${argv.length} arg(s) [not logged]` : argv,
    pid
  })
  let done = false
  return (code, ms, ok) => {
    // An 'error' after a successful spawn is followed by 'close' — one
    // `proc.exit` per process, whichever event fires first wins.
    if (done) return
    done = true
    const record = { cmd, pid, code, ms }
    if (ok) procLog[level]('proc.exit', record)
    else procLog.warn('proc.exit', record)
  }
}

export type LogSink = (line: string) => void

/**
 * Line-buffer a child's output before it reaches a sink. Redaction runs per
 * line, so a chunk boundary must never split a line on its way out: half a
 * secret in one record and half in the next would defeat it. `flush` emits the
 * unterminated remainder when the process ends.
 */
export function lineBuffer(sink: LogSink): { push: (chunk: Buffer) => void; flush: () => void } {
  // A chunk boundary can land mid multi-byte UTF-8 sequence; decoding each
  // chunk on its own would turn both halves into U+FFFD. The decoder carries
  // the partial sequence across chunks, the same way `rest` carries the
  // partial line.
  const utf8 = new StringDecoder('utf8')
  let rest = ''
  return {
    push(chunk) {
      rest += utf8.write(chunk)
      const lines = rest.split('\n')
      rest = lines.pop() ?? ''
      for (const line of lines) if (line.trim()) sink(line)
      // A line-less stream must not buffer forever: flush the remainder as a
      // partial line once it passes the cap, and start over.
      if (rest.length > MAX_LINE_BUFFER) {
        sink(rest)
        rest = ''
      }
    },
    flush() {
      const last = rest + utf8.end()
      rest = ''
      if (last.trim()) sink(last)
    }
  }
}

/** Bounds the docker/git provisioning probes: a wedged daemon must surface as the
 *  probe's own failure value (false / null), not as an await that never
 *  settles — dockerVersion's comment states the hazard; this applies its
 *  answer to the rest. */
export const PROBE_TIMEOUT_MS = 30_000

/** SIGKILL `child` after `ms`. The caller's own 'close' handler then resolves
 *  through its failure path (a killed child never exits 0), so every probe
 *  keeps its "could not ask" semantics without new plumbing. */
export function killAfter(child: ChildProcess, ms: number): void {
  const timer = setTimeout(() => child.kill('SIGKILL'), ms)
  timer.unref?.()
  child.on('close', () => clearTimeout(timer))
  child.on('error', () => clearTimeout(timer))
}

interface RunOpts {
  cwd?: string
  env?: NodeJS.ProcessEnv
  /** Kill the child and reject if it hasn't exited within this many ms. */
  timeoutMs?: number
  /** Exit codes to treat as success (default [0]) — e.g. `git diff` exits 1 on differences. */
  okCodes?: number[]
  /** This argv carries prose (a commit message, …) — `proc.spawn` traces an
   *  argument count instead of the values. See `traceProc`. */
  opaqueArgv?: boolean
  /** Container lifecycle steps (build, pull, create, start) are rare, slow and
   *  usually the thing being diagnosed: they trace at INF. Probes stay DBG. */
  level?: 'info' | 'debug'
  /** Told the exit code before the promise settles — for a caller that accepts several `okCodes` and must
   *  tell them apart (`git merge-tree` exits 1 on a conflict). */
  exitCode?: (code: number | null) => void
}

/** Resolves with the child's stdout. */
export function run(cmd: string, args: string[], sink: LogSink, opts: RunOpts = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env })
    const exited = traceProc(opts.level ?? 'debug', cmd, args, child.pid, opts.opaqueArgv)
    // The last few lines are what a failure message quotes.
    const tail: string[] = []
    let stdout = ''
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          child.kill('SIGKILL')
          reject(new Error(`${cmd} ${args[0]} timed out after ${opts.timeoutMs}ms`))
        }, opts.timeoutMs)
      : undefined
    const emit = (line: string): void => {
      tail.push(line)
      if (tail.length > 3) tail.shift()
      sink(line)
    }
    const out = lineBuffer(emit)
    const err = lineBuffer(emit)
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString()
      out.push(d)
    })
    child.stderr.on('data', (d: Buffer) => err.push(d))
    child.on('error', (e) => {
      if (timer) clearTimeout(timer)
      out.flush()
      err.flush()
      exited(null, Date.now() - started, false)
      // A binary that is not there fails as `spawn docker ENOENT`, which names
      // neither the cause (a GUI app's PATH, see hostPath.ts) nor a remedy.
      // The PATH actually searched goes to the session log, not into the
      // message the session pane shows.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        sink(`${cmd} was not found on this machine — PATH searched: ${hostPath()}`)
        reject(new Error(`${cmd} is not installed, or is not on the PATH gurt searches`))
      } else reject(e)
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      out.flush()
      err.flush()
      const ok = (opts.okCodes ?? [0]).includes(code ?? -1)
      exited(code, Date.now() - started, ok)
      opts.exitCode?.(code)
      if (ok) resolve(stdout)
      else reject(new Error(`${cmd} ${args[0]} failed (${code}): ${tail.join(' | ')}`))
    })
  })
}
