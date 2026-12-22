import { contextBridge, ipcRenderer } from 'electron'
import { API_METHODS, type GurtEvents } from '../shared/api'
import { isLevel, type Level } from '../shared/log'
import type { ColorScheme } from '../shared/appearance'

/** Named subscription wrapper over one `GurtEvents` channel. */
const subscribe =
  <K extends keyof GurtEvents>(channel: K) =>
  (cb: (payload: GurtEvents[K]) => void) => {
    const listener = (_e: unknown, payload: GurtEvents[K]) => cb(payload)
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  }

// Main's effective log threshold, fetched once, synchronously — preload runs
// after registerIpc(), and one sync roundtrip at window creation is cheaper
// than an IPC message per filtered-out record later. Fallback 'debug' means
// "filter nothing here"; main filters regardless.
const logLevel: Level = (() => {
  try {
    const level: unknown = ipcRenderer.sendSync('log:level')
    return isLevel(level) ? level : 'debug'
  } catch {
    return 'debug'
  }
})()

// The scheme to draw the first frame in — fetched synchronously for the same
// reason as the log level: a round trip after mount would paint the default
// palette first. Later changes arrive as `color-scheme` events.
const colorScheme: ColorScheme = (() => {
  try {
    return ipcRenderer.sendSync('appearance:scheme') === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
})()

const api: Record<string, unknown> = {
  // Fire-and-forget log record (`send`, not `invoke`): logging must never make
  // the renderer wait, and main validates + rate-limits everything it accepts.
  log: (level: Level, scope: string, msg: string, ctx?: object, ts?: number) =>
    ipcRenderer.send('log', level, scope, msg, ctx, ts),
  logLevel,
  colorScheme,
  onTreeChanged: subscribe('tree-changed'),
  onArchiveProgress: subscribe('archive-progress'),
  onTerminalChanged: subscribe('terminal-changed'),
  onTerminalOutput: subscribe('terminal-output'),
  onSessionChanged: subscribe('session-changed'),
  onSessionLog: subscribe('session-log'),
  onSessionTurn: subscribe('session-turn'),
  onProvisionLog: subscribe('provision-log'),
  onDoctorRow: subscribe('doctor-row'),
  onNotification: subscribe('notification'),
  onNotificationRead: subscribe('notification-read'),
  onUsageChanged: subscribe('usage-changed'),
  onBootProgress: subscribe('boot-progress'),
  onUpdateReady: subscribe('update-ready'),
  onProxyTraffic: subscribe('proxy-traffic'),
  onPiiTable: subscribe('pii-table'),
  onMcpFail: subscribe('mcp-fail'),
  onHotkeyCycleWorkspace: subscribe('hotkey-cycle-workspace'),
  onColorScheme: subscribe('color-scheme'),
  onRpm: subscribe('rpm'),
  onDpm: subscribe('dpm'),
  onAgentEvent: subscribe('agent-event'),
  onEventTopics: subscribe('event-topics')
}
for (const m of API_METHODS) api[m] = (...args: unknown[]) => ipcRenderer.invoke(`api:${m}`, ...args)

contextBridge.exposeInMainWorld('gurt', api)
