/**
 * What a tool tells the rep when RPI did not answer in time. The raw forms —
 * "The operation timed out." (the call's own deadline) and "RPI API request timed
 * out after 120s" (the upstream bound) — say nothing about what happened. A write
 * that times out has often been applied anyway (live: remove_audience_block timed
 * out and the block was gone), so the one next step is to read before retrying.
 */
export const TIMEOUT_TEXT =
  "RPI did not answer in time. If this was a change, it may still have been made: read it again before you try again.";

/** The call ran out of time (its own deadline, or the upstream bound). */
export function isTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" || /^RPI API request timed out after \d+s$/.test(error.message))
  );
}
