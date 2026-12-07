/**
 * Chain accuracy tests (v1.1.3) — name-prompted list → get-by-name flows.
 *
 * Each scenario prompts the agent with a record name discovered via
 * pre-flight cache, then asserts the agent (a) dispatched to the
 * expected skill, (b) returned text mentioning that name, and (c) the
 * sub-agent issued an MCP tool call matching `get_<entity>_by_(name|id)`
 * with the cached name as an arg value. Path (c) is the Bug-D-class
 * rigorous assertion enabled by v1.4 `subAgentToolCalls` telemetry.
 *
 * Env-gated identically to the routing test. One-tier suite: N=1
 * (2026-05-28 terminal reverse-port).
 *
 * Workspace-portable: name is discovered dynamically. Empty workspace
 * (zero records of an entity type) → scenario skips, never fails.
 */
import { afterAll, beforeAll, describe, it, expect } from "bun:test";
import {
  accuracyEvaluationEnvOk,
  buildChainCache,
  getAllDispatches,
  getChainCache,
  getFinalText,
  getSubAgentToolCalls,
  isWorkspaceUsable,
  percentiles,
  resolveWorkspaceIdByName,
  runN,
  runPrompt,
} from "./helpers.js";
import { selectChainScenarios } from "./scenarios.js";
// Relative, not the workspace alias — tests/ is not a workspace package.
import { WORKSPACE_NAMES } from "../../packages/shared/src/index.js";
import {
  recordScenario,
  recordSkipped,
  recordSuiteError,
  registerRetry,
  retryFailedScenarios,
  printRunSummary,
  resolveEvalWorkspace,
} from "./eval-run.js";

const envCheck = accuracyEvaluationEnvOk();
const shouldSkip = !envCheck.ok;

const THRESHOLD = Number(process.env.ACCURACY_EVALUATION_THRESHOLD || "0.8");

// Flat 1h runaway safety net (2026-05-28 terminal reverse-port). See
// routing.test.ts for the full rationale.
const TEST_TIMEOUT_MS = 60 * 60 * 1000;

describe.skipIf(shouldSkip)(`LLM accuracy — chains`, () => {
  if (shouldSkip) {
    console.log(`[accuracy-evaluation/chains] skipped: ${envCheck.reason}`);
    return;
  }
  const { scenarios, n } = selectChainScenarios();
  console.log(
    `[accuracy-evaluation/chains] running ${scenarios.length} scenarios × N=${n} (threshold=${THRESHOLD})`,
  );

  let drhWorkspaceId: string | null = null;

  beforeAll(
    async () => {
      // Resolve the benchmark workspace by name first — fail-loud (RED) on a
      // missing target instead of skip-to-green. Must precede any runPrompt /
      // trace call, which read the resolved id.
      try {
        await resolveEvalWorkspace();
        // One round-trip per cacheKey, sequential. Provider rate-limits
        // concurrent multi-step calls per workspace, so parallel pre-flight
        // risks 429s for marginal wall-time gain. Cache is single-shot;
        // this hook runs once per test-file invocation.
        await buildChainCache([...new Set(scenarios.map((s) => s.cacheKey))]);
        // The DRH chains run in the Data Readiness Hub workspace, and only when it is
        // usable (mcp-drh reachable) — as the routing suite's Data Readiness Hub block.
        if (scenarios.some((s) => s.workspace === "drh")) {
          const id = await resolveWorkspaceIdByName(WORKSPACE_NAMES.drh);
          drhWorkspaceId = id && (await isWorkspaceUsable(id)) ? id : null;
        }
      } catch (err) {
        recordSuiteError("chains: setup", err);
        // The chain scenarios can't run without their cache — each one is a
        // failure of this run, with the setup error as its reason.
        const why = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        for (const s of scenarios) recordScenario(`chain:${s.id}`, false, `suite setup failed — ${why}`);
        throw err;
      }
    },
    TEST_TIMEOUT_MS,
  );
  afterAll(async () => {
    await retryFailedScenarios();
    printRunSummary();
  }, TEST_TIMEOUT_MS);

  for (const sc of scenarios) {
    it(
      `[${sc.id}]`,
      async () => {
        const cache = getChainCache(sc.cacheKey);
        if (cache.error) {
          // This key's setup failed (e.g. a read the eval's login may not make): this
          // scenario fails with that reason; the other chains still run.
          recordScenario(`chain:${sc.id}`, false, `setup failed — ${cache.error}`);
          throw new Error(`chain setup for ${sc.cacheKey}: ${cache.error}`);
        }
        if (!cache.name) {
          recordSkipped(`chain:${sc.id}`, `no ${sc.cacheKey} records in workspace`);
          console.log(
            `  ${sc.id}: SKIP — no ${sc.cacheKey} records in workspace`,
          );
          return;
        }
        if (sc.workspace === "drh" && !drhWorkspaceId) {
          recordSkipped(`chain:${sc.id}`, "Data Readiness Hub not reachable");
          console.log(`  ${sc.id}: SKIP — Data Readiness Hub not reachable`);
          return;
        }
        const prompt = sc.promptTemplate(cache.name);
        const runOpts = sc.workspace === "drh" ? { workspaceId: drhWorkspaceId! } : undefined;

        const failFactory = (err: unknown) => ({
          passed: false,
          routingOk: false,
          textNameOk: false,
          toolCallOk: false,
          allDispatches: [] as string[],
          durationMs: 0,
          finalText: "",
          parentText: "",
          traceEvents: [] as Awaited<ReturnType<typeof runPrompt>>["traceEvents"],
          streamStats: {
            totalBytes: 0,
            frameCountsByType: {} as Record<string, number>,
            headSnapshot: "",
          },
          subAgentToolCalls: [] as Array<{ toolName: string; args: unknown }>,
          error: err instanceof Error ? err.message : String(err),
        });

        const attempt = (runs: number, label: string) => runN(
          runs,
          async () => {
          const { traceEvents, durationMs, parentText, streamStats } =
            await runPrompt(prompt, runOpts);
          const allDispatches = getAllDispatches(traceEvents);
          const finalText = getFinalText(traceEvents);
          const subAgentToolCalls = getSubAgentToolCalls(traceEvents);

          const routingOk = allDispatches.includes(sc.expectedSkill);

          // Text-level proof: agent mentioned the cached name somewhere
          // (either in the sub-agent's result OR the parent's final text).
          // Lower-case compare for resilience.
          const nameLower = cache.name!.toLowerCase();
          const textNameOk =
            finalText.toLowerCase().includes(nameLower) ||
            parentText.toLowerCase().includes(nameLower);

          // Path A: sub-agent tool-call inspection. The agent must have
          // issued a matching tool call with the cached name embedded
          // somewhere in args. A matchId chain (DRH: no by-name tools) is
          // judged on the property that matters — no invented id: every by-id
          // call carries the cached record's exact id, or (no by-id call) the
          // record was read from its list. A by-id call with any other id fails.
          const carriesId = (tc: { args: unknown }) =>
            !!cache.id &&
            Object.values((tc.args ?? {}) as Record<string, unknown>).some(
              (v) => (typeof v === "string" || typeof v === "number") && String(v) === cache.id,
            );
          const byIdCalls = subAgentToolCalls.filter((tc) => sc.expectedToolNamePattern.test(tc.toolName));
          const toolCallOk = sc.matchId
            ? byIdCalls.length > 0
              ? byIdCalls.every(carriesId)
              : subAgentToolCalls.some((tc) => sc.listToolPattern!.test(tc.toolName))
            : byIdCalls.some((tc) =>
                Object.values((tc.args ?? {}) as Record<string, unknown>).some(
                  (v) =>
                    typeof v === "string" &&
                    v.toLowerCase().includes(nameLower),
                ),
              );

          const passed = routingOk && toolCallOk && (sc.outcomeAgnostic === true || textNameOk);
          return {
            passed,
            routingOk,
            textNameOk,
            toolCallOk,
            allDispatches,
            durationMs,
            finalText,
            parentText,
            traceEvents,
            streamStats,
            subAgentToolCalls,
            error: undefined as string | undefined,
          };
        },
          failFactory,
          label,
        );
        registerRetry(`chain:${sc.id}`, async () =>
          (await attempt(1, `retry:chain:${sc.id}`)).passRate >= THRESHOLD,
        );
        const { results, passRate, latencies, errors } = await attempt(n, `chain:${sc.id}`);

        const { p50, p95 } = percentiles(latencies);
        console.log(
          `  ${sc.id}: ${(passRate * 100).toFixed(0)}% pass (${results.filter((r) => r.passed).length}/${n}) ` +
            `· p50=${p50}ms p95=${p95}ms · cachedName="${cache.name}"` +
            (sc.note ? ` · ${sc.note}` : ""),
        );

        // Per-failure diagnostic: surface which of the three checks failed
        // and dump the sub-agent calls so the regression class is obvious.
        const failed = results.filter((r) => !r.passed);
        for (let i = 0; i < failed.length; i++) {
          const f = failed[i];
          console.log(
            `    [fail ${i + 1}/${failed.length}] routing=${f.routingOk} text-name=${f.textNameOk} tool-call=${f.toolCallOk} ` +
              `dispatches=${JSON.stringify(f.allDispatches)}` +
              (f.error ? ` error=${JSON.stringify(f.error)}` : ""),
          );
          console.log(
            `    [fail ${i + 1}/${failed.length}] subAgentToolCalls=${JSON.stringify(
              f.subAgentToolCalls.map((tc) => ({
                toolName: tc.toolName,
                argKeys: Object.keys((tc.args ?? {}) as object),
              })),
            )}`,
          );
        }

        const f0 = failed[0];
        recordScenario(
          `chain:${sc.id}`,
          passRate >= THRESHOLD,
          f0?.error ?? `routing=${f0?.routingOk} text-name=${f0?.textNameOk} tool-call=${f0?.toolCallOk} dispatches=${JSON.stringify(f0?.allDispatches ?? [])}`,
        );
        expect(
          passRate,
          `${sc.id} pass-rate ${(passRate * 100).toFixed(0)}% < threshold ${(THRESHOLD * 100).toFixed(0)}%`,
        ).toBeGreaterThanOrEqual(THRESHOLD);
      },
      TEST_TIMEOUT_MS,
    );
  }
});
