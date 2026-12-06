/**
 * The ROBUSTNESS eval — opt-in, advisory: does routing hold under REWORDED prompts?
 * (paraphrases.ts). The routing eval proves stability on fixed wording; this probes phrasing,
 * which a model can be sensitive to. Never part of the unit suite.
 *
 *   bun run test:robustness            (RUN_ROBUSTNESS_EVAL=1; skipped otherwise)
 *
 * Runs against the running stack (`bun run dev`, as the routing eval does) on the build's
 * PINNED model, each paraphrase in its product's workspace, ROBUSTNESS_RUNS times (3). Writes
 * .claude/qa/robustness-report.json. Judged by THE routing-eval judges
 * (tests/integration/judge.ts) — the very functions
 * routing.test.ts uses, so a paraphrase passes exactly when a scenario would.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";
import { resolveWorkspaceIdByName, runPrompt } from "../integration/helpers.js";
import { judgeDrhScenario, judgeScenario } from "../integration/judge.js";
import { loadSkillsFromDirectory } from "../../packages/skills/src/loader.js";
import { WORKSPACE_NAMES } from "../../packages/shared/src/index.js";
import { PARAPHRASES } from "./paraphrases.js";

const RUN = !!process.env.RUN_ROBUSTNESS_EVAL;
const ROBUSTNESS_RUNS = 3;
const REPO = join(import.meta.dir, "../..");
const REPORT = join(REPO, ".claude/qa/robustness-report.json");
// The same operation menus the routing eval checks (its menu-gap tripwire).
const SKILL_OPERATIONS = Object.fromEntries(
  (await loadSkillsFromDirectory(fileURLToPath(new URL("../../skills/", import.meta.url)))).map((s) => [s.name, s.operations]),
);
const results: Array<{ id: string; cls: string; rewords: string; prompt: string; run: number; passed: boolean; why: string }> = [];
const workspaceIds: Record<"rpi" | "drh", string | null> = { rpi: null, drh: null };

describe.skipIf(!RUN)("robustness eval — reworded prompts (opt-in, advisory)", () => {
  beforeAll(async () => {
    workspaceIds.rpi = await resolveWorkspaceIdByName(WORKSPACE_NAMES.rpi);
    workspaceIds.drh = await resolveWorkspaceIdByName(WORKSPACE_NAMES.drh);
    if (!workspaceIds.rpi || !workspaceIds.drh) throw new Error("robustness eval: the RPI and Data Readiness Hub workspaces must both be reachable (is the stack up?)");
  });
  afterAll(() => {
    const byId = new Map<string, number>();
    for (const r of results) byId.set(r.id, (byId.get(r.id) ?? 0) + (r.passed ? 1 : 0));
    mkdirSync(join(REPO, ".claude/qa"), { recursive: true });
    writeFileSync(REPORT, `${JSON.stringify({ evaluatedAt: new Date().toISOString(), runs: ROBUSTNESS_RUNS, passed: results.filter((r) => r.passed).length, total: results.length, byParaphrase: Object.fromEntries(byId), results }, null, 2)}\n`);
    console.log(`[robustness] ${results.filter((r) => r.passed).length}/${results.length} → .claude/qa/robustness-report.json`);
  });
  for (const p of PARAPHRASES)
    for (let run = 1; run <= ROBUSTNESS_RUNS; run++)
      it(`[${p.id}] #${run} "${p.prompt}"`, async () => {
        const { traceEvents, parentText } = await runPrompt(p.prompt, { workspaceId: workspaceIds[p.workspace]! });
        const v = p.workspace === "drh"
          ? judgeDrhScenario(p, { traceEvents, parentText }, SKILL_OPERATIONS)
          : judgeScenario(p, { traceEvents, parentText }, SKILL_OPERATIONS);
        const why = v.menuGaps.length ? `menu gap: ${v.menuGaps.join("; ")}` : `dispatch ${JSON.stringify(v.allDispatches)}`;
        results.push({ id: p.id, cls: p.cls, rewords: p.rewords, prompt: p.prompt, run, passed: v.passed, why });
        console.log(`[robustness] ${v.passed ? "PASS" : "FAIL"} ${p.id} #${run} — ${why}`);
        expect(v.passed).toBe(true);
      }, 600_000);
});
