/**
 * The words to show a user for a caught error: the message without the prefix
 * Electron's IPC adds (`Error invoking remote method 'api:<method>': Error: `),
 * and without the `Error: ` a nested error can leave once or twice.
 *
 * A copy of src/renderer/src/errorText.ts — this manager may not import the
 * renderer (scripts/lib/pm-boundaries.mjs). Keep the copies in step;
 * scripts/error-text.test.mjs runs one suite over all of them.
 */
export function errorText(e: unknown): string {
  const text = (e instanceof Error ? e.message : String(e))
    .replace(/^Error invoking remote method '[^']*': /, '')
    .replace(/^Error:(?:\s+|$)/, '')
    .replace(/^Error:(?:\s+|$)/, '')
    .trim()
  return text || 'Something went wrong'
}
