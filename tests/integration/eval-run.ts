/**
 * The routing eval's run record: every scenario (and every suite-level setup/cleanup
 * error) is recorded here as the eval runs; at the end of each suite, failed scenarios
 * are retried RETRIES more times, so a failure that passes a retry is reported as flaky
 * and one that fails every attempt as failing. printRunSummary() prints the counts.
 * (This line keeps no committed eval stamp.)
 */
import { getWorkspaceModel, resolveWorkspaceId } from "./helpers.js";

/** First attempt of a scenario (or a hook failure), plus its end-of-run retries. */
export type Outcome = {
  passed: boolean;
  reason?: string;
  knownIssue?: string;
  /** A setup/cleanup hook, not a scenario — never retried. */
  hook?: boolean;
  retries?: { passed: number; of: number };
};
const outcomes = new Map<string, Outcome>();
const retryFns = new Map<string, () => Promise<boolean>>();
/** Retries per failed scenario, run at the end of each suite (spaced from the first failure). */
export const RETRIES = 2;
const skips = new Map<string, string>(); // scenario id → why it was skipped
let model = "unknown";

/** Classify a failure the eval can't attribute to routing. */
function knownIssueOf(reason: string): string | undefined {
  if (/timed out|TimeoutError|timeout/i.test(reason)) return "latency";
  if (/no authenticated token|401|ECONNREFUSED|fetch failed/i.test(reason)) return "harness";
  return undefined;
}

export function setEvalModel(m: string): void {
  if (m) model = m;
}

/** Every eval file's first step: resolve the benchmark workspace (fail-loud) and label the run with its model. */
export async function resolveEvalWorkspace(): Promise<void> {
  await resolveWorkspaceId();
  setEvalModel(getWorkspaceModel());
}

export function recordScenario(id: string, passed: boolean, reason?: string): void {
  skips.delete(id);
  outcomes.set(id, passed ? { passed } : { passed, reason: reason ?? "failed", knownIssue: knownIssueOf(reason ?? "") });
}

/** A scenario that was not run, and why (e.g. mcp-drh down, no records to chain on). */
export function recordSkipped(id: string, reason: string): void {
  if (!outcomes.has(id)) skips.set(id, reason);
}

/** A setup/cleanup hook failed — recorded as its own failure entry. */
export function recordSuiteError(id: string, err: unknown): void {
  const reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  outcomes.set(id, { passed: false, reason, knownIssue: knownIssueOf(reason) ?? "harness", hook: true });
}

/** How to run a scenario once more (scored with its own threshold) — registered by each scenario. */
export function registerRetry(id: string, runOnce: () => Promise<boolean>): void {
  retryFns.set(id, runOnce);
}

/**
 * End-of-run retry pass: every scenario whose first attempt failed (and not yet
 * retried) runs RETRIES more times. The scenario's own test keeps its first-attempt
 * verdict; the retries only decide `failing` vs `flaky` in the stamp. Retries never
 * count toward coverage — coverage is decided by first attempts.
 */
export async function retryFailedScenarios(): Promise<void> {
  for (const [id, o] of outcomes) {
    if (o.passed || o.hook || o.retries) continue;
    const runOnce = retryFns.get(id);
    if (!runOnce) continue;
    let passed = 0;
    for (let i = 0; i < RETRIES; i++) {
      try {
        if (await runOnce()) passed++;
      } catch {
        /* a thrown retry counts as a failed retry */
      }
    }
    o.retries = { passed, of: RETRIES };
    console.log(`[accuracy-evaluation] retry ${id}: ${passed}/${RETRIES} passed → ${passed > 0 ? "flaky" : "failing"}`);
  }
}

/**
 * A test-injection setting that makes a run's results not the product's —
 * a stamp from such a run must never be written. Pure over the environment.
 */
export function testInjectionActive(env: Record<string, string | undefined>): string | null {
  if (env.ACCURACY_EVALUATION_FORCE_FAIL_ID) return `ACCURACY_EVALUATION_FORCE_FAIL_ID=${env.ACCURACY_EVALUATION_FORCE_FAIL_ID}`;
  const t = env.ACCURACY_EVALUATION_THRESHOLD;
  if (t !== undefined && t !== "" && Number(t) !== 0.8) return `ACCURACY_EVALUATION_THRESHOLD=${t}`;
  return null;
}

/**
 * Build the stamp from a run's outcomes — or report what's missing. Pure: the
 * stamp exists ONLY for a full run, every registered scenario attempted (ran, or

/** The run's counts: first-attempt passes, failing (every attempt) and flaky (a retry passed), with each non-pass named. */
export function printRunSummary(): void {
  const all = [...outcomes.entries()];
  const failing = all.filter(([, o]) => !o.passed && !(o.retries && o.retries.passed > 0));
  const flaky = all.filter(([, o]) => !o.passed && o.retries && o.retries.passed > 0);
  const passed = all.filter(([, o]) => o.passed).length;
  console.log(
    `[accuracy-evaluation] run summary (${model}): ${passed} pass / ${failing.length} failing / ${flaky.length} flaky / ${skips.size} skipped of ${all.length + skips.size}`,
  );
  for (const [id, o] of failing) console.log(`[accuracy-evaluation]   failing ${id}: ${o.reason ?? "failed"}${o.knownIssue ? ` (${o.knownIssue})` : ""}`);
  for (const [id, o] of flaky) console.log(`[accuracy-evaluation]   flaky ${id}: ${o.retries!.passed}/${o.retries!.of} retries passed`);
  for (const [id, why] of skips) console.log(`[accuracy-evaluation]   skipped ${id}: ${why}`);
}
