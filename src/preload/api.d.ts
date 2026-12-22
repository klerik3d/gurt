import type { GurtApi, GurtEvents } from '../shared/api'
import type { Level } from '../shared/log'
import type { ColorScheme } from '../shared/appearance'

declare global {
  interface Window {
    /** The preload bridge: every `GurtApi` method plus the event subscriptions. */
    gurt: GurtApi & {
      /** Fire-and-forget log record for the main-process log (see renderer/src/log.ts).
       *  `ts` is the renderer's `Date.now()` at the moment of the call, so a
       *  rate-limited or delayed IPC delivery doesn't skew the record's timestamp. */
      log(level: Level, scope: string, msg: string, ctx?: object, ts?: number): void
      /** Main's effective log threshold, mirrored at preload time — lets the
       *  renderer skip the IPC send for records main would filter anyway. */
      logLevel: Level
      /** The scheme in effect when the window opened (Settings → Appearance,
       *  resolved by main); follow `onColorScheme` for changes. */
      colorScheme: ColorScheme
      onTreeChanged(cb: () => void): () => void
      onArchiveProgress(cb: (event: GurtEvents['archive-progress']) => void): () => void
      onTerminalChanged(cb: (event: GurtEvents['terminal-changed']) => void): () => void
      onTerminalOutput(cb: (event: GurtEvents['terminal-output']) => void): () => void
      onSessionChanged(cb: (snapshot: GurtEvents['session-changed']) => void): () => void
      onSessionLog(cb: (event: GurtEvents['session-log']) => void): () => void
      onSessionTurn(cb: (event: GurtEvents['session-turn']) => void): () => void
      onProvisionLog(cb: (event: GurtEvents['provision-log']) => void): () => void
      /** One machine-checklist row settled — the checklist lights up in order
       *  instead of waiting for every probe. */
      onDoctorRow(cb: (event: GurtEvents['doctor-row']) => void): () => void
      onNotification(cb: (event: GurtEvents['notification']) => void): () => void
      onNotificationRead(cb: (event: GurtEvents['notification-read']) => void): () => void
      onUsageChanged(cb: () => void): () => void
      onBootProgress(cb: (event: GurtEvents['boot-progress']) => void): () => void
      onUpdateReady(cb: (event: GurtEvents['update-ready']) => void): () => void
      /** One session's observed proxy traffic changed (blocked/allowed hosts). */
      onProxyTraffic(cb: (event: GurtEvents['proxy-traffic']) => void): () => void
      onPiiTable(cb: (event: GurtEvents['pii-table']) => void): () => void
      /** A session's local (stdio) MCP servers that did not start, and why. */
      onMcpFail(cb: (event: GurtEvents['mcp-fail']) => void): () => void
      /** macOS's reserved ⌘`/⌘⇧` window-cycle, reclaimed by main and forwarded
       *  here — see `GurtEvents['hotkey-cycle-workspace']`. */
      onHotkeyCycleWorkspace(cb: (dir: GurtEvents['hotkey-cycle-workspace']) => void): () => void
      onColorScheme(cb: (scheme: GurtEvents['color-scheme']) => void): () => void
      /** An executor's review run changed (t3v2 §3.2): re-read `rpmState`. */
      onRpm(cb: (event: GurtEvents['rpm']) => void): () => void
      /** A delivery unit changed (docs/requirements-delivery.md §12): re-read `dpmState`. */
      onDpm(cb: (event: GurtEvents['dpm']) => void): () => void
      /** An event was appended to a workspace's log (docs/requirements-agent-events.md). */
      onAgentEvent(cb: (event: GurtEvents['agent-event']) => void): () => void
      /** A workspace's event-topic registry changed. */
      onEventTopics(cb: (event: GurtEvents['event-topics']) => void): () => void
    }
  }
}

export {}
