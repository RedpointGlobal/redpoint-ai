/**
 * The delete tools' time budget. A delete is resolve → DELETE → read-back, and
 * the WHOLE call has to answer before the MCP client's transport gives up (240 s
 * is typical) and Bun's 255 s idle ceiling — the same invariant as the count and
 * waterfall polls (220 s). A 210 s DELETE plus three 15 s read-backs ran to
 * 229–269 s live, so the client saw a transport timeout instead of the result.
 *
 * Every delete takes one deadline at its start: the DELETE call gets what is left
 * of the budget less a reserve for the read-back, and the read-back stops at the
 * deadline.
 */

/** The whole delete tool, start to answer. */
export const DELETE_TOOL_BUDGET_MS = 215_000;
/** Kept back from the DELETE call for the read-back after it. */
export const DELETE_VERIFY_RESERVE_MS = 25_000;
/** One read-back request. */
export const VERIFY_READ_TIMEOUT_MS = 15_000;

/** The deadline for a delete that started at `startedAt`. */
export function deleteDeadline(startedAt: number): number {
  return startedAt + DELETE_TOOL_BUDGET_MS;
}

/** The DELETE call's timeout: its own ceiling, or what the budget leaves after the read-back reserve. */
export function deleteCallTimeoutMs(ceilingMs: number, deadline: number, now: number = Date.now()): number {
  return Math.max(1_000, Math.min(ceilingMs, deadline - DELETE_VERIFY_RESERVE_MS - now));
}

/** A read-back request's timeout, or 0 when the deadline leaves no room for one. */
export function verifyReadTimeoutMs(deadline: number, now: number = Date.now()): number {
  const left = deadline - now;
  return left < 1_000 ? 0 : Math.min(VERIFY_READ_TIMEOUT_MS, left);
}

/**
 * The read-back after a DELETE: how often it re-checks that the object is gone, and how
 * many times. Not an env setting (nothing a deployment tunes); tests lower it in-process.
 */
export const DELETE_VERIFY = { intervalMs: 6_000, maxChecks: 3 };
