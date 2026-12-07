/**
 * Routing accuracy + consistency tests (v1).
 *
 * Env-gated — skipIf(!RUN_ACCURACY_EVALUATION). One-tier suite: every
 * scenario runs at N=1 (2026-05-28 terminal reverse-port; coverage > stochastic
 * confidence at this gate). Pass-rate threshold via
 * `ACCURACY_EVALUATION_THRESHOLD` (default 0.8 — at N=1, effectively 1.0
 * since 0/1=0.0 fails and 1/1=1.0 passes).
 *
 * Force-fail probe via `ACCURACY_EVALUATION_FORCE_FAIL_ID=<scenario id>` —
 * sets that scenario's threshold to >1, guaranteeing a clean fail without
 * touching `scenarios.ts`. Lets us exercise the failure-log path on demand.
 */
import { beforeAll, afterAll, describe, it, expect } from "bun:test";
import {
  accuracyEvaluationEnvOk,
  getAllDispatches,
  getFinalText,
  getRoutedSkill,
  getSubAgentToolCalls,
  getOrchestratorToolCalls,
  looksClarifying,
  percentiles,
  resolveCountFixture,
  resolveWorkspaceIdByName,
  isWorkspaceUsable,
  runN,
  runPrompt,
  getDispatchArgs,
} from "./helpers.js";
import { selectScenarios, selectDrhScenarios, DRH_SCENARIOS } from "./scenarios.js";
import { judgeDrhScenario, judgeScenario } from "./judge.js";
// Relative, not the workspace alias — tests/ is not a workspace package.
import { loadSkillsFromDirectory } from "../../packages/skills/src/loader.js";
import { fileURLToPath } from "url";
// Relative, not the workspace alias — tests/ is not a workspace package.
import { WORKSPACE_NAMES } from "../../packages/shared/src/index.js";
import {
  recordScenario,
  recordSkipped,
  registerRetry,
  retryFailedScenarios,
  resolveEvalWorkspace,
  printRunSummary,
} from "./eval-run.js";

// Each skill's Pattern A operations, from the same skills/ the server loads: the
// menu-gap tripwire checks the op the router passed against these menus.
const SKILL_OPERATIONS = Object.fromEntries(
  (await loadSkillsFromDirectory(fileURLToPath(new URL("../../skills/", import.meta.url)))).map((s) => [s.name, s.operations]),
);

const envCheck = accuracyEvaluationEnvOk();
const shouldSkip = !envCheck.ok;

// Data Readiness Hub scenarios only pass when mcp-drh is actually reachable
// (DRH workspace's MCP connection live with tools). The old design let them
// early-return green when it wasn't — a test with no expect(), which reads as a
// pass and makes the eval's exit code untrustworthy. Probe reachability HERE, at
// collection time (top-level await; the server is already healthy before the
// eval starts), and gate the whole block on a NATIVE describe.skipIf. Reachable
// → the block runs exactly as before; not reachable → bun reports 7 SKIPS, not 7
// silent passes, so pass-count == expect()-count. Auto-detect is preserved: any
// harness that DOES start mcp-drh still runs them. Probe only on the eval path
// (shouldSkip=false) so a normal `bun run test` never makes a network call here.
let drhUsable = false;
if (!shouldSkip) {
  try {
    const drhId = await resolveWorkspaceIdByName(WORKSPACE_NAMES.drh);
    drhUsable = !!(drhId && (await isWorkspaceUsable(drhId)));
  } catch {
    drhUsable = false;
  }
  if (!drhUsable) {
    for (const s of DRH_SCENARIOS) recordSkipped(`drh:${s.id}`, "mcp-drh not reachable");
    console.log(
      `[accuracy-evaluation] ${DRH_SCENARIOS.length} Data Readiness Hub scenarios SKIPPED (native): ` +
        `mcp-drh not reachable (server on :3003 down or workspace MCP not connected). ` +
        `Start mcp-drh with DRH configured to run them.`,
    );
  }
}

const THRESHOLD = Number(process.env.ACCURACY_EVALUATION_THRESHOLD || "0.8");
const FORCE_FAIL_ID = process.env.ACCURACY_EVALUATION_FORCE_FAIL_ID || "";

// Flat 1h runaway safety net (2026-05-28 terminal reverse-port). NOT a gate —
// work is bounded by skill.maxSteps + Azure client timeout + maxRetries: 2
// retry-after waits. The 1h cap only catches genuinely hung work that the
// natural bounds didn't catch.
const TEST_TIMEOUT_MS = 60 * 60 * 1000;

describe.skipIf(shouldSkip)(`LLM accuracy — routing`, () => {
  if (shouldSkip) {
    console.log(`[accuracy-evaluation] skipped: ${envCheck.reason}`);
    return;
  }
  const { scenarios, n } = selectScenarios();
  console.log(
    `[accuracy-evaluation] running ${scenarios.length} scenarios × N=${n} (threshold=${THRESHOLD})` +
      (FORCE_FAIL_ID ? ` [FORCE_FAIL_ID=${FORCE_FAIL_ID}]` : ""),
  );

  // Resolve the benchmark workspace by name. Fail-loud: a missing target throws
  // here (RED) rather than letting the suite skip-to-green.
  beforeAll(async () => {
    await resolveEvalWorkspace();
    if (scenarios.some((s) => s.precondition)) await resolveCountFixture();
  }, TEST_TIMEOUT_MS);

  // End of the suite: retry first-attempt failures, then print the run summary
  // (./eval-run.ts).
  afterAll(async () => {
    await retryFailedScenarios();
    printRunSummary();
  }, TEST_TIMEOUT_MS);

  for (const sc of scenarios) {
    it(
      `[${sc.id}] "${sc.prompt}" → ${
        sc.expectedSkill ??
        (sc.expectedOrchestratorToolPattern ? "orchestrator-tool" : "clarifying-question")
      }`,
      async () => {
        const failFactory = (err: unknown) => ({
          passed: false,
          routed: null,
          allDispatches: [] as string[],
          subAgentToolCalls: [] as Array<{ toolName: string; args: unknown }>,
          durationMs: 0,
          finalText: "",
          parentText: "",
          traceEvents: [] as Awaited<ReturnType<typeof runPrompt>>["traceEvents"],
          firstDispatchDeviation: false,
          streamStats: {
            totalBytes: 0,
            frameCountsByType: {} as Record<string, number>,
            headSnapshot: "",
          },
          error: err instanceof Error ? err.message : String(err),
        });

        const attempt = (runs: number, label: string) => runN(
          runs,
          async () => {
          const unmet = sc.precondition?.();
          if (unmet) throw new Error(unmet);
          const { traceEvents, durationMs, parentText, streamStats } =
            await runPrompt(sc.prompt);
          // Probe-pace gate fires BEFORE this body via runN's wrapper.
          const { passed, routed, allDispatches, subAgentToolCalls, finalText, firstDispatchDeviation, menuGaps } =
            judgeScenario(sc, { traceEvents, parentText }, SKILL_OPERATIONS);
          return {
            passed,
            routed,
            allDispatches,
            subAgentToolCalls,
            durationMs,
            finalText,
            parentText,
            traceEvents,
            firstDispatchDeviation,
            streamStats,
            error: (menuGaps.length ? `menu-gap tripwire: ${menuGaps.join("; ")}` : undefined) as string | undefined,
          };
        },
          failFactory,
          label,
        );
        // End-of-run retry (./eval-run.ts): the same attempt, once, against the same threshold.
        registerRetry(sc.id, async () =>
          (await attempt(1, `retry:routing:${sc.id}`)).passRate >= (FORCE_FAIL_ID === sc.id ? 1.01 : THRESHOLD),
        );
        const { results, passRate, latencies, errors } = await attempt(n, `routing:${sc.id}`);

        const { p50, p95 } = percentiles(latencies);
        const routedSet = new Set(results.map((r) => r.routed ?? "(none)"));
        const firstDispatchDeviations = results.filter(
          (r) => r.firstDispatchDeviation,
        ).length;
        console.log(
          `  ${sc.id}: ${(passRate * 100).toFixed(0)}% pass (${results.filter((r) => r.passed).length}/${n}) ` +
            `· p50=${p50}ms p95=${p95}ms · routed=${[...routedSet].join("|")}` +
            (firstDispatchDeviations > 0
              ? ` · firstDispatchDeviations=${firstDispatchDeviations}/${n}`
              : "") +
            (sc.note ? ` · ${sc.note}` : ""),
        );

        // On any failed run, dump diagnostic state — allDispatches surfaces
        // chained dispatches the headline `routed=` line hides; the trace
        // dump (truncated per-event payload) explains empty-text races and
        // orphan outputs. Bound to failures only so happy paths stay quiet.
        const failed = results.filter((r) => !r.passed);
        if (failed.length > 0) {
          for (let i = 0; i < failed.length; i++) {
            const f = failed[i];
            const trimmed = f.traceEvents.map((e) => {
              const o: Record<string, unknown> = {};
              for (const [k, v] of Object.entries(e as Record<string, unknown>)) {
                const s = typeof v === "string" ? v : JSON.stringify(v);
                if (s !== undefined && s.length > 200) {
                  o[k] = s.slice(0, 200) + "…";
                } else {
                  o[k] = v;
                }
              }
              return o;
            });
            console.log(
              `    [fail ${i + 1}/${failed.length}] dispatches=${JSON.stringify(f.allDispatches)} ` +
                `parentTextLen=${f.parentText.length} finalTextLen=${f.finalText.length}` +
                (f.error ? ` error=${JSON.stringify(f.error)}` : ""),
            );
            // 2026-05-28 terminal reverse-port (Item 7): surface what tool the
            // sub-agent actually called when a routing scenario fails.
            // Without this, debugging is shoot-in-the-dark — the agent's
            // text shape rarely tells you which underlying MCP call landed
            // (or didn't). Trimmed at 500 chars to keep happy paths quiet.
            const subAgentToolsJson = JSON.stringify(f.subAgentToolCalls);
            console.log(
              `    [fail ${i + 1}/${failed.length}] subAgentToolCalls=` +
                (subAgentToolsJson.length > 500
                  ? subAgentToolsJson.slice(0, 500) + "…"
                  : subAgentToolsJson),
            );
            // Stream-level stats — added v1.0.3 for silent-run instrumentation.
            // Always logged on failure (cheap signal) so frame-count breakdown
            // is visible even on non-silent failures. Empty-stream detection
            // (traceEvents.length===1 && parentText==="") additionally logs
            // the raw head snapshot to inspect unparseable content.
            console.log(
              `    [fail ${i + 1}/${failed.length}] streamStats=` +
                JSON.stringify({
                  totalBytes: f.streamStats.totalBytes,
                  frameCountsByType: f.streamStats.frameCountsByType,
                }),
            );
            const isEmptyStream =
              f.traceEvents.length === 1 && f.parentText === "";
            if (isEmptyStream) {
              console.log(
                `    [empty-stream ${i + 1}/${failed.length}] head=` +
                  JSON.stringify(f.streamStats.headSnapshot),
              );
            }
            console.log(
              `    [fail ${i + 1}/${failed.length}] trace=` +
                JSON.stringify(trimmed),
            );
          }
        }

        // Force-fail override — env-var-driven, never edits scenarios.ts.
        // Sets threshold above 1.0 for the named scenario so any pass-rate
        // fails. Revert == unset the env var; nothing committed changes.
        const effectiveThreshold =
          FORCE_FAIL_ID === sc.id ? 1.01 : THRESHOLD;
        const firstFail = failed[0];
        recordScenario(
          sc.id,
          passRate >= effectiveThreshold,
          firstFail?.error ??
            `routed=${[...routedSet].join("|")} dispatches=${JSON.stringify(firstFail?.allDispatches ?? [])} expected=${
              sc.expectedSkill ?? (sc.expectedOrchestratorToolPattern ? "orchestrator-tool" : "clarifying-question")
            }`,
        );

        expect(
          passRate,
          `${sc.id} pass-rate ${(passRate * 100).toFixed(0)}% < threshold ${(effectiveThreshold * 100).toFixed(0)}%`,
        ).toBeGreaterThanOrEqual(effectiveThreshold);
      },
      // Assertion-shape policy — DO NOT tighten `routingOk` back to a
      // first-dispatch identity check (`routed === sc.expectedSkill`).
      // The full tier run on 2026-05-26 surfaced a real flake class on
      // `list-selection-rules`: agent typo'd the skill name on the first
      // dispatch (`rpi-selection-rrules`), router rejected with "Unknown
      // skill," agent self-corrected on the next step, delivered the
      // right answer to the user. User-facing SUCCESS, harness saw it
      // as a FAILURE because the first dispatch didn't match.
      // `allDispatches.includes(expected)` measures intent + delivery,
      // which is what the gate metric should reflect. The typo-class
      // is preserved as `firstDispatchDeviations=N/N` in the per-scenario
      // log line — surfaces flake without false-positive routing fails.
      //
      // Timeout policy — flat 1h runaway safety (2026-05-28 terminal reverse-
      // port). The prior PER_RUN_CANCEL_MS / OUTER_TIMEOUT_PER_N_MS pair
      // was arbitrary; work is bounded by skill.maxSteps + Azure client
      // timeout + sub-agent maxRetries: 2 retry-after waits. The 1h cap
      // catches only genuinely hung work. Per-iteration error trap in
      // runN's failFactory keeps one timeout from killing remaining
      // iterations.
      TEST_TIMEOUT_MS,
    );
  }
});

// ---------------------------------------------------------------------------
// Data Readiness Hub two-layer routing. Skipped unless that workspace exists (seeded
// when Data Readiness Hub is configured — DRH_API_URL set + the mcp-drh server on :3003) — a
// normal single-workspace run never resolves it, so every scenario no-ops green.
// Proves, against a SECOND domain/workspace: WHAT → drh-domain-expert (which
// answers from the curated corpus (and refuses off-corpus via the shared
// GROUNDING_PREAMBLE) — injecting for a 2nd
// expert), HOW → drh-datasources calling a real drh__ tool, and — every Data Readiness Hub
// turn — NO rpi__ tool leak (cross-workspace tool isolation). The reverse (an RPI
// turn touching a drh__ tool) holds by construction: drh tools live only on the
// Data Readiness Hub workspace's mcp connection.
// ---------------------------------------------------------------------------
describe.skipIf(shouldSkip || !drhUsable)(`LLM accuracy — Data Readiness Hub two-layer routing`, () => {
  if (shouldSkip || !drhUsable) return;
  const { scenarios, n } = selectDrhScenarios();
  let drhWorkspaceId: string | null = null;

  beforeAll(async () => {
    // Gate on DRH being USABLE, not on the workspace existing. The seed now
    // creates that workspace unconditionally (so a missing DRH_API_URL can no
    // longer delete it), which means absence — the old skip signal — never
    // happens and these scenarios would run against an unconfigured DRH.
    const id = await resolveWorkspaceIdByName(WORKSPACE_NAMES.drh);
    drhWorkspaceId = id && (await isWorkspaceUsable(id)) ? id : null;
    if (drhWorkspaceId) {
      console.log(
        `[accuracy-evaluation] running ${scenarios.length} Data Readiness Hub scenarios × N=${n}`,
      );
    } else {
      // A skip must never read as a pass — name the cause and the count. Two
      // distinct causes now that the DRH card is gated on DRH_API_URL:
      //   id === null → workspace NOT LISTED (DRH_API_URL unset → card filtered
      //                 off GET /workspaces). This is the unprovisioned case.
      //   id !== null → listed but the mcp-drh server on :3003 isn't reachable
      //                 (down, or DRH_API_URL set but other DRH vars missing).
      const cause =
        id === null
          ? `workspace not listed (DRH_API_URL unset → Data Readiness Hub card gated off GET /workspaces)`
          : `workspace listed but not reachable (mcp-drh on :3003 down or partially configured)`;
      console.log(
        `[accuracy-evaluation] ${scenarios.length} Data Readiness Hub scenarios SKIPPED: ${cause}. ` +
          `Enable by configuring Data Readiness Hub (DRH_API_URL + DRH creds) with the mcp-drh server on :3003.`,
      );
    }
  }, TEST_TIMEOUT_MS);
  afterAll(async () => {
    await retryFailedScenarios();
    printRunSummary();
  }, TEST_TIMEOUT_MS);

  for (const sc of scenarios) {
    it(
      `[${sc.id}] "${sc.prompt}" → ${sc.expectedSkill}`,
      async () => {
        if (!drhWorkspaceId) {
          recordSkipped(`drh:${sc.id}`, "Data Readiness Hub not reachable");
          console.log(`  ${sc.id}: [skip — Data Readiness Hub not reachable]`);
          return;
        }
        const wsId = drhWorkspaceId;
        const failFactory = (err: unknown) => ({
          passed: false,
          allDispatches: [] as string[],
          toolNames: [] as string[],
          leaked: [] as string[],
          toolHitOk: false,
          finalText: "",
          error: err instanceof Error ? err.message : String(err),
        });

        const attempt = (runs: number, label: string) => runN(
          runs,
          async () => {
            const { traceEvents, parentText } = await runPrompt(sc.prompt, {
              workspaceId: wsId,
            });
            const { passed, allDispatches, toolNames, leaked, toolHitOk, finalText, menuGaps } =
              judgeDrhScenario(sc, { traceEvents, parentText }, SKILL_OPERATIONS);
            return {
              passed,
              allDispatches,
              toolNames,
              leaked,
              toolHitOk,
              finalText,
              error: (menuGaps.length ? `menu-gap tripwire: ${menuGaps.join("; ")}` : undefined) as string | undefined,
            };
          },
          failFactory,
          label,
        );
        registerRetry(`drh:${sc.id}`, async () =>
          (await attempt(1, `retry:drh:${sc.id}`)).passRate >= THRESHOLD,
        );
        const { results, passRate } = await attempt(n, `drh:${sc.id}`);

        const r0 = results[0];
        recordScenario(
          `drh:${sc.id}`,
          passRate >= THRESHOLD,
          r0.error ?? `dispatches=${JSON.stringify(r0.allDispatches)} toolHit=${r0.toolHitOk} leaked=${JSON.stringify(r0.leaked)}`,
        );
        console.log(
          `  ${sc.id}: ${(passRate * 100).toFixed(0)}% pass · dispatches=${JSON.stringify(r0.allDispatches)}` +
            (sc.expectedToolNamePattern
              ? ` · toolHit=${r0.toolHitOk ? "yes" : "NO"} tools=${JSON.stringify(r0.toolNames)}`
              : "") +
            (r0.leaked.length ? ` · RPI-LEAK=${JSON.stringify(r0.leaked)}` : "") +
            (sc.note ? ` · ${sc.note}` : ""),
        );

        expect(
          passRate,
          `${sc.id} pass-rate ${(passRate * 100).toFixed(0)}% < ${(THRESHOLD * 100).toFixed(0)}% ` +
            `(dispatches=${JSON.stringify(r0.allDispatches)}, toolHit=${r0.toolHitOk}, tools=${JSON.stringify(r0.toolNames)}, ` +
            `leaked=${JSON.stringify(r0.leaked)}, textLen=${r0.finalText.length})`,
        ).toBeGreaterThanOrEqual(THRESHOLD);
      },
      TEST_TIMEOUT_MS,
    );
  }
});
