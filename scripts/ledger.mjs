#!/usr/bin/env node
// Reads the AIM journal (docs/requirements-invocations.md) and prints it, one
// line per event, oldest first:
//
//   ts  type  session  invocation/turn  actor  correlation  step  data
//
//   node scripts/ledger.mjs [--root <GURT_ROOT>] [--session <id>] [--invocation <id>] [--since 2d]
//
// `--root` defaults to $GURT_ROOT, then ~/.gurt. `--since` takes a number and a
// unit: m(inutes), h(ours), d(ays), w(eeks). No dependencies; a torn last line
// of a file is skipped, as the app's own reader does.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }

/** `2d` → ms; undefined when it is not a duration. */
export function parseSince(text) {
  const m = /^(\d+(?:\.\d+)?)([mhdw])$/.exec(String(text).trim())
  return m ? Number(m[1]) * UNITS[m[2]] : undefined
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const key = /^--(root|session|invocation|since)$/.exec(a)?.[1]
    if (!key) throw new Error(`unknown argument: ${a}`)
    const v = argv[++i]
    if (v === undefined) throw new Error(`${a} needs a value`)
    out[key] = v
  }
  return out
}

/** The journal's events under `root`, oldest first, filtered. */
/** @param {string} root @param {{ session?: string, invocation?: string, sinceMs?: number }} [filter] */
export function readEvents(root, { session, invocation, sinceMs } = {}) {
  const dir = path.join(root, 'ledger')
  /** @type {string[]} */
  let names
  try {
    names = fs.readdirSync(dir).filter((n) => /^\d{4}-\d{2}\.jsonl$/.test(n)).sort()
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (!line.trim()) continue
      let e
      try {
        e = JSON.parse(line)
      } catch {
        continue // a torn line
      }
      if (typeof e?.ts !== 'string' || typeof e?.type !== 'string') continue
      if (sinceMs !== undefined && Date.parse(e.ts) < sinceMs) continue
      if (session && e.subject?.session !== session) continue
      if (invocation && e.subject?.invocation !== invocation) continue
      out.push(e)
    }
  }
  // By the stamp (a clock set back mid-month); the sort is stable, so equal stamps keep their file order.
  return out.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
}

const actorText = (a) => (a?.kind === 'process' ? `${a.id}(${a.instance})` : a?.kind === 'agent' ? `agent(${a.session})` : (a?.kind ?? '?'))
const dataText = (d) =>
  Object.entries(d ?? {})
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
    .join(' ')

/** One event as one line. */
export function formatEvent(e) {
  const at = [e.subject?.invocation, e.subject?.turn?.replace(/^.*\//, '#')].filter(Boolean).join('')
  return [
    e.ts,
    e.type,
    e.subject?.session ?? '-',
    at || '-',
    actorText(e.actor) + (e.legacy ? '*' : ''),
    e.cause?.correlation ?? '-',
    e.cause?.step ?? '-',
    dataText(e.data)
  ].join('  ')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2))
    const span = args.since === undefined ? undefined : parseSince(args.since)
    if (args.since !== undefined && span === undefined) throw new Error(`--since: not a duration: ${args.since} (like 90m, 12h, 2d)`)
    const root = args.root ?? process.env.GURT_ROOT ?? path.join(os.homedir(), '.gurt')
    const events = readEvents(root, { session: args.session, invocation: args.invocation, sinceMs: span === undefined ? undefined : Date.now() - span })
    for (const e of events) console.log(formatEvent(e))
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exitCode = 2
  }
}
