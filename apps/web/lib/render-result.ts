/**
 * How the chat's tool-UIs read a render tool's RESULT (apps/server/src/agents/render-*.ts).
 * A render_chart / render_stats call the server refused returns a message string naming
 * what was rejected; render_view_dashboard returns the assembled spec (an object) on
 * success and a message string on any failure.
 */

/** A render call the server refused: its result is the "… rejected — …" message. */
export function isRejectedRender(result: unknown): boolean {
  return typeof result === "string" && / rejected — /.test(result);
}

/** A dashboard result the UI can draw: an object with a panels array (never a failure message). */
export function isDashboardSpec<T extends { panels: unknown[] }>(result: unknown): result is T {
  return typeof result === "object" && result !== null && Array.isArray((result as { panels?: unknown }).panels);
}
