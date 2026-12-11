// A fake `docker` host for the docker-free resource smoke (scripts/smoke-rpm-check.mjs):
// an executable first on PATH that answers what gurt asks a daemon at boot and
// while a review check runs — `ps`, `inspect`, `info`, `stats`, `update`, `stop`,
// `start` and `exec` — from a state file the smoke seeds and may rewrite.
//
// Containers are entries of `state.containers`: `{ id, session, running, nanoCpus,
// cpu, mem, mounts }`. `exec` runs the command on this machine, in the host
// directory its `-w` maps to (`mounts`), and while it runs the container reports
// `checkCpu` / `checkMem` on top of its own load. `stats` caps the CPU at the
// container's `--cpus` limit, so a throttle shows. `update --cpus 0` is ignored,
// as the real daemon ignores a zero NanoCPUs update. Every call is logged as one
// JSON line. Unknown subcommands exit 0 with no output.
//
//   const host = installFakeDockerHost(dir, { ncpu: 4, memTotal: 8 * GiB, containers: [...] })
//   host.state()             // the current state
//   host.patch((s) => …)     // rewrite it
//   host.calls()             // [{ args }, …]
import fs from 'node:fs'
import path from 'node:path'

const SCRIPT = String.raw`
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const STATE = process.env.FAKE_DOCKER_STATE
const LOG = process.env.FAKE_DOCKER_LOG
const RUN = STATE + '.execs'
const read = () => JSON.parse(fs.readFileSync(STATE, 'utf8'))
const write = (s) => {
  const tmp = STATE + '.' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1))
  fs.renameSync(tmp, STATE)
}
const a = process.argv.slice(2)
fs.appendFileSync(LOG, JSON.stringify({ at: Date.now(), args: a }) + '\n')
const out = (s) => process.stdout.write(s)
const s = read()
const find = (id) => s.containers.find((c) => id && (c.id === id || c.id.startsWith(id) || id.startsWith(c.id)))
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const execsOf = (c) => {
  try {
    return fs.readdirSync(RUN).filter((f) => f.startsWith(c.id + '.')).map((f) => Number(f.slice(c.id.length + 1))).filter(alive)
  } catch { return [] }
}
const opt = (name) => { const i = a.indexOf(name); return i < 0 ? undefined : a[i + 1] }
const sub = a[0]

if (sub === '--version') { out('Docker version 27.0.0-fake, build fake\n'); process.exit(0) }
if (sub === 'version') { out('27.0.0-fake\n'); process.exit(0) }
if (sub === 'info') {
  const info = { NCPU: s.ncpu, MemTotal: s.memTotal, ServerVersion: '27.0.0-fake' }
  const f = opt('--format') || opt('-f') || ''
  out((f.includes('json') ? JSON.stringify(info) : f.replace(/\{\{\.(\w+)\}\}/g, (_, k) => String(info[k] ?? ''))) + '\n')
  process.exit(0)
}
if (sub === 'ps') {
  const filters = []
  for (let i = 0; i < a.length; i++) if (a[i] === '--filter') filters.push(a[i + 1])
  const all = a.includes('-a')
  const sessionOnly = filters.some((f) => f === 'label=gurt.session')
  const other = filters.some((f) => f !== 'label=gurt.session' && !f.startsWith('label=gurt.session='))
  const bySession = filters.find((f) => f.startsWith('label=gurt.session='))?.slice('label=gurt.session='.length)
  const list = other || (!sessionOnly && !bySession && filters.length) ? [] : s.containers.filter((c) => (all || c.running) && (!bySession || c.session === bySession))
  const f = opt('--format')
  for (const c of list) {
    if (a.includes('-q')) out(c.id + '\n')
    else out((f || '{{.ID}}').replace(/\{\{\.ID\}\}/g, c.id).replace(/\{\{\.Label "gurt\.session"\}\}/g, c.session).replace(/\{\{\.Label "gurt\.runtime"\}\}/g, 'docker') + '\n')
  }
  process.exit(0)
}
if (sub === 'inspect') {
  const f = opt('--format') || opt('-f')
  const ids = a.slice(1).filter((x, i, xs) => !x.startsWith('-') && xs[i - 1] !== '--format' && xs[i - 1] !== '-f')
  let code = 0
  for (const id of ids) {
    const c = find(id)
    if (!c) { process.stderr.write('Error: No such object: ' + id + '\n'); code = 1; continue }
    const v = {
      '.State.Running': String(!!c.running),
      '.State.Status': c.running ? 'running' : 'exited',
      '.State.FinishedAt': c.finishedAt || '0001-01-01T00:00:00Z',
      '.Id': c.id,
      '.Image': 'sha256:fake',
      '.HostConfig.NanoCpus': String(c.nanoCpus || 0),
      '.HostConfig.CpuQuota': String(c.cpuQuota || 0),
      '.HostConfig.CpuPeriod': String(c.cpuPeriod || 0)
    }
    out(f ? f.replace(/\{\{\s*(\.[\w.]+)\s*\}\}/g, (_, k) => v[k] ?? '') + '\n' : JSON.stringify([{ Id: c.id, State: { Running: !!c.running }, HostConfig: { NanoCpus: c.nanoCpus || 0 } }]) + '\n')
  }
  process.exit(code)
}
if (sub === 'stats') {
  const f = opt('--format') || '{{.ID}}\t{{.CPUPerc}}\t{{.MemUsage}}'
  const ids = a.slice(1).filter((x, i, xs) => !x.startsWith('-') && xs[i - 1] !== '--format')
  const list = ids.length ? ids.map(find).filter(Boolean) : s.containers.filter((c) => c.running)
  for (const c of list) {
    const busy = c.running && execsOf(c).length > 0
    let cpu = c.running ? (c.cpu || 0) + (busy ? s.checkCpu || 0 : 0) : 0
    if (c.nanoCpus) cpu = Math.min(cpu, c.nanoCpus / 1e7)
    cpu = Math.min(cpu, s.ncpu * 100)
    const mem = c.running ? (c.mem || 0) + (busy ? s.checkMem || 0 : 0) : 0
    out(f.replace(/\{\{\.ID\}\}/g, c.id.slice(0, 12)).replace(/\{\{\.Container\}\}/g, c.id.slice(0, 12)).replace(/\{\{\.Name\}\}/g, c.id)
      .replace(/\{\{\.CPUPerc\}\}/g, cpu.toFixed(2) + '%')
      .replace(/\{\{\.MemUsage\}\}/g, (mem / 1048576).toFixed(1) + 'MiB / ' + (s.memTotal / 1073741824).toFixed(2) + 'GiB') + '\n')
  }
  process.exit(0)
}
if (sub === 'update') {
  const cpus = opt('--cpus')
  const c = find(a[a.length - 1])
  if (!c) { process.stderr.write('Error: No such container\n'); process.exit(1) }
  const n = Math.round(Number(cpus) * 1e9)
  if (n !== 0) c.nanoCpus = n // a zero NanoCPUs update is ignored by the daemon
  write(s)
  out(c.id + '\n')
  process.exit(0)
}
if (sub === 'stop' || sub === 'start' || sub === 'kill') {
  const c = find(a[a.length - 1])
  if (c) {
    c.running = sub === 'start'
    if (sub !== 'start') {
      c.finishedAt = new Date().toISOString()
      for (const pid of execsOf(c)) { try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch {} } }
    }
    write(s)
  }
  out((c ? c.id : '') + '\n')
  process.exit(0)
}
if (sub === 'exec') {
  let i = 1
  let cwd = '/'
  const env = { ...process.env }
  while (i < a.length && a[i].startsWith('-')) {
    const x = a[i]
    if (x === '-i' || x === '-t') i++
    else if (x === '-u') i += 2
    else if (x === '-w') { cwd = a[i + 1]; i += 2 }
    else if (x === '-e') { const [k, ...v] = a[i + 1].split('='); if (v.length) env[k] = v.join('='); i += 2 }
    else i++
  }
  const c = find(a[i])
  if (!c || !c.running) { process.stderr.write('Error response from daemon: container ' + a[i] + ' is not running\n'); process.exit(1) }
  const argv = a.slice(i + 1)
  let dir = cwd
  for (const [inside, host] of Object.entries(c.mounts || {})) {
    if (cwd === inside || cwd.startsWith(inside + '/')) dir = host + cwd.slice(inside.length)
  }
  if (!fs.existsSync(dir)) dir = process.cwd()
  fs.mkdirSync(RUN, { recursive: true })
  const child = spawn(argv[0], argv.slice(1), { cwd: dir, env, stdio: 'inherit', detached: true })
  const mark = path.join(RUN, c.id + '.' + child.pid)
  fs.writeFileSync(mark, '')
  const end = (code) => { try { fs.rmSync(mark) } catch {} ; process.exit(code) }
  child.on('exit', (code, sig) => end(code ?? (sig ? 137 : 1)))
  child.on('error', () => end(126))
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { try { process.kill(-child.pid, 'SIGKILL') } catch {} ; end(137) })
} else {
  process.exit(0)
}
`

/** Install the fake as `docker` in `dir/bin`; prepend `dir/bin` to PATH and pass
 *  `env()` to the app. */
export function installFakeDockerHost(dir, initial) {
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  const statePath = path.join(dir, 'docker-state.json')
  const logPath = path.join(dir, 'docker-calls.jsonl')
  fs.writeFileSync(path.join(bin, 'docker-fake.cjs'), SCRIPT)
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'docker-fake.cjs')}" "$@"\n`, { mode: 0o755 })
  fs.writeFileSync(statePath, JSON.stringify(initial, null, 1))
  fs.writeFileSync(logPath, '')
  const state = () => JSON.parse(fs.readFileSync(statePath, 'utf8'))
  return {
    bin,
    env: () => ({ FAKE_DOCKER_STATE: statePath, FAKE_DOCKER_LOG: logPath, PATH: `${bin}:${process.env.PATH ?? ''}` }),
    state,
    patch(fn) {
      const s = state()
      fn(s)
      const tmp = `${statePath}.w`
      fs.writeFileSync(tmp, JSON.stringify(s, null, 1))
      fs.renameSync(tmp, statePath)
    },
    calls: () =>
      fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  }
}
