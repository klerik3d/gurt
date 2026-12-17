/**
 * The words to show a user for a caught error.
 *
 * Every API call crosses IPC as `ipcRenderer.invoke('api:<method>')`
 * (src/preload/index.ts). When the main side throws, Electron rejects the
 * renderer's promise with a new Error whose message wraps the original:
 * `Error invoking remote method 'api:<method>': Error: <real message>`. That
 * prefix is plumbing, not something to show; this strips it — and the
 * `Error: ` a nested error can leave once or twice — down to the real message.
 *
 * Copies of the same stripping live in src/rpm/ui/errorText.ts and
 * src/dpm/ui/errorText.ts (the managers may not import the renderer); keep the
 * three in step — scripts/error-text.test.mjs runs one suite over all of them.
 */
export function errorText(e: unknown): string {
  const text = (e instanceof Error ? e.message : String(e))
    .replace(/^Error invoking remote method '[^']*': /, '')
    .replace(/^Error:(?:\s+|$)/, '')
    .replace(/^Error:(?:\s+|$)/, '')
    .trim()
  return text || 'Something went wrong'
}
