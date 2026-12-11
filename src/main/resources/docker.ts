// The resource broker's Docker and disk adapters (`DockerPort`, `BrokerStore`):
// the docker CLI, bounded by timeouts, and the two state files under the gurt root.
import { run } from '../provision'
import * as store from '../store'
import type { BrokerStore, DockerPort } from './broker'
import { parseStats, type ContainerSample, type PeakHistory, type Throttled } from './policy'

/** A sample is two short calls; `stats --no-stream` itself waits about two seconds for its CPU delta. */
const SAMPLE_TIMEOUT_MS = 20_000
const CALL_TIMEOUT_MS = 15_000
const quiet = (): void => {}

const docker = (args: string[], timeoutMs = CALL_TIMEOUT_MS): Promise<string> => run('docker', args, quiet, { timeoutMs, level: 'debug' })

export const dockerPort: DockerPort = {
  async info() {
    const raw = JSON.parse(await docker(['info', '--format', '{{json .}}'])) as { NCPU?: unknown; MemTotal?: unknown }
    const cpu = Number(raw.NCPU)
    const mem = Number(raw.MemTotal)
    if (!(cpu > 0) || !(mem > 0)) throw new Error('docker info gave no NCPU/MemTotal')
    return { cpu, mem }
  },

  async sample() {
    const ps = await docker(['ps', '--no-trunc', '--filter', 'label=gurt.session', '--format', '{{.ID}} {{.Label "gurt.session"}}'], SAMPLE_TIMEOUT_MS)
    const sessions = new Map<string, string>()
    for (const line of ps.split('\n')) {
      const [id, session] = line.trim().split(/\s+/)
      if (id && session) sessions.set(id, session)
    }
    if (!sessions.size) return []
    const out = await docker(['stats', '--no-stream', '--format', '{{.ID}}\t{{.CPUPerc}}\t{{.MemUsage}}', ...sessions.keys()], SAMPLE_TIMEOUT_MS)
    const rows: ContainerSample[] = []
    for (const r of parseStats(out)) {
      // `stats` prints the short id: match it to the full one `ps` gave.
      const full = [...sessions.keys()].find((id) => id.startsWith(r.id) || r.id.startsWith(id))
      const session = full && sessions.get(full)
      if (full && session) rows.push({ id: full, session, cpu: r.cpu, mem: r.mem })
    }
    return rows
  },

  async cpuLimit(container) {
    let out: string
    try {
      out = await docker(['inspect', '--format', '{{.HostConfig.NanoCpus}} {{.HostConfig.CpuQuota}} {{.HostConfig.CpuPeriod}}', container])
    } catch (e) {
      if (/no such (object|container)/i.test(e instanceof Error ? e.message : String(e))) return null
      throw e
    }
    const [nano, quota, period] = out.trim().split(/\s+/).map(Number)
    return { nanoCpus: nano || 0, quota: quota && quota > 0 ? quota : 0, period: period || 0 }
  },

  async setCpus(container, cpus) {
    await docker(['update', '--cpus', String(Math.round(cpus * 100) / 100), container])
  }
}

const isUsage = (u: unknown): u is { cpu: number; mem: number } =>
  !!u && typeof u === 'object' && Number.isFinite((u as { cpu?: unknown }).cpu) && Number.isFinite((u as { mem?: unknown }).mem)

export const brokerStore: BrokerStore = {
  async readThrottled() {
    const raw = await store.readResourceState<unknown>('throttle', [])
    if (!Array.isArray(raw)) return []
    return raw.filter((t: unknown): t is Throttled => {
      const x = (t && typeof t === 'object' ? t : {}) as Partial<Record<keyof Throttled, unknown>>
      return typeof x.container === 'string' && typeof x.session === 'string' && Number.isFinite(x.cpus) &&
        Number.isFinite(x.original) && typeof x.since === 'string'
    })
  },
  writeThrottled: (list) => store.writeResourceState('throttle', list),
  async readHistory() {
    const raw = await store.readResourceState<unknown>('history', {})
    const out: PeakHistory = {}
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
    for (const [key, v] of Object.entries(raw as Record<string, unknown>)) {
      const { peaks, at } = (v && typeof v === 'object' ? v : {}) as { peaks?: unknown; at?: unknown }
      if (Array.isArray(peaks)) out[key] = { peaks: peaks.filter(isUsage), at: typeof at === 'string' ? at : '' }
    }
    return out
  },
  writeHistory: (h) => store.writeResourceState('history', h)
}
