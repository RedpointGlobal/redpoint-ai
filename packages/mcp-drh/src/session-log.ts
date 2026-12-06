/**
 * The log line for an MCP session opening or closing. A session id is a bearer of the
 * session (whoever holds it can resume it), so it is NEVER logged — only the event and how
 * many sessions are open.
 */
export function sessionLogLine(event: "opened" | "closed", open: number): string {
  return `Session ${event} (${open} open)`;
}
