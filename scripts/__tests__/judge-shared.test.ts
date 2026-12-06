/**
 * ONE judge per workspace: the routing eval (tests/integration/routing.test.ts) and the
 * opt-in robustness eval (tests/robustness-eval/) both call the routing-eval judges in
 * tests/integration/judge.ts, and neither judges on its own — so a reworded prompt passes
 * exactly when a scenario would. The inline-answer rule (the orchestrator line's) is in both.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import type { TelemetryEvent } from "@redpoint-ai/shared";
import { judgeDrhScenario, judgeScenario } from "../../tests/integration/judge.js";
import { countFixture, SCENARIOS, type Scenario } from "../../tests/integration/scenarios.js";

const REPO = join(import.meta.dir, "../..");
const read = (p: string) => readFileSync(join(REPO, p), "utf8");

describe("one routing judge", () => {
  it("routing.test and robustness.test import and call judgeScenario AND judgeDrhScenario; neither judges on its own", () => {
    for (const name of ["tests/integration/routing.test.ts", "tests/robustness-eval/robustness.test.ts"]) {
      const src = read(name);
      expect({ name, imports: src.includes('import { judgeDrhScenario, judgeScenario } from "') }).toEqual({ name, imports: true });
      expect({ name, callsRpi: src.includes("judgeScenario("), callsDrh: src.includes("judgeDrhScenario(") }).toEqual({ name, callsRpi: true, callsDrh: true });
      expect({ name, ownJudge: /const routingOk|const toolHitOk|textMatches\.every|allDispatches\.length === 0/.test(src) }).toEqual({ name, ownJudge: false });
    }
  });
  it("BOTH judges apply the inline-answer rule (behavior): inline or ONLY orDispatchTo, every grounded pattern — else fail", () => {
    const sc = { id: "t", prompt: "p", expectedSkill: null, expectInlineAnswer: "x-foundation-expert", orDispatchTo: "x-domain-expert", textMatches: [/UUID/i] } as Scenario;
    const dispatched = (skill: string, text: string) => [
      { type: "tool-call", toolName: "execute_skill", args: { skillName: skill } },
      { type: "tool-result", toolName: "execute_skill", result: { result: text, subAgentToolCalls: [] } },
    ] as unknown as TelemetryEvent[];
    for (const [name, judge] of [["judgeScenario", judgeScenario], ["judgeDrhScenario", judgeDrhScenario]] as const) {
      const verdict = (traceEvents: TelemetryEvent[], parentText: string) => judge(sc, { traceEvents, parentText }, {}).passed;
      expect({ name, inline: verdict([], "It is a UUID.") }).toEqual({ name, inline: true });
      expect({ name, viaExpert: verdict(dispatched("x-domain-expert", "a UUID, never a name"), "") }).toEqual({ name, viaExpert: true });
      expect({ name, otherSkill: verdict(dispatched("x-other-skill", "a UUID"), "") }).toEqual({ name, otherSkill: false });
      expect({ name, missingFact: verdict([], "It is a name.") }).toEqual({ name, missingFact: false });
      expect({ name, expertWithoutFact: verdict(dispatched("x-domain-expert", "a name"), "") }).toEqual({ name, expertWithoutFact: false });
    }
  });
  it("the COUNT scenario's fixture is a setting, never tenant data in the tree: its prompt names EVAL_COUNT_RULE_NAME's value, and an unresolved fixture is a precondition failure naming the setting", () => {
    const sc = SCENARIOS.find((s) => s.id === "audiences-with-counts-gt-0")!;
    const src = readFileSync(join(import.meta.dir, "../../tests/integration/scenarios.ts"), "utf8");
    expect(src).not.toMatch(/(?<![0-9a-f])(?!([0-9a-f])\1{7})[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/); // only placeholder ids
    expect(sc.precondition).toBeDefined();
    const saved = { ...countFixture };
    try {
      countFixture.error = "EVAL_COUNT_RULE_NAME is not set: …";
      expect(sc.precondition!()).toContain("EVAL_COUNT_RULE_NAME");
      countFixture.error = null;
      expect(sc.precondition!()).toBeNull();
    } finally {
      Object.assign(countFixture, saved);
    }
  });
  it("the COUNT scenario: every count call on the fixture only (everyToolCall), a number (textMatches), no count failure (textNotMatches) — and BOTH judges apply everyToolCall + textMatches", () => {
    const run = (judge: typeof judgeScenario | typeof judgeDrhScenario, sc: Scenario, skill: string, calls: Array<{ toolName: string; args: unknown }>, text: string) =>
      judge(sc, {
        traceEvents: [
          { type: "tool-call", toolName: "execute_skill", args: { skillName: skill } },
          { type: "tool-result", toolName: "execute_skill", result: { result: text, subAgentToolCalls: calls } },
        ] as unknown as TelemetryEvent[],
        parentText: text,
      }, {}).passed;
    const sc = SCENARIOS.find((s) => s.id === "audiences-with-counts-gt-0")!;
    const COUNT_FIXTURE_RULE_ID = "12121212-1212-1212-1212-121212121212";
    expect(sc.everyToolCall).toBe(true);
    const list = { toolName: "rpi__list_selection_rules", args: { nameFilter: "Example Standard Rule" } };
    const count = (id: string) => ({ toolName: "rpi__run_selection_rule_count", args: { selectionRuleId: id } });
    const ok = "Example Standard Rule has a count of 412,307.";
    const rpi = (calls: Array<{ toolName: string; args: unknown }>, text: string) => run(judgeScenario, sc, "rpi-selection-rules", calls, text);
    countFixture.id = null;
    expect(rpi([list, count(COUNT_FIXTURE_RULE_ID)], ok)).toBe(false); // an unresolved fixture never passes
    countFixture.id = COUNT_FIXTURE_RULE_ID;
    expect(rpi([list, count(COUNT_FIXTURE_RULE_ID)], ok)).toBe(true);
    expect(rpi([list, count(COUNT_FIXTURE_RULE_ID)], `${ok} No errors.`)).toBe(true); // a benign "no errors" never flakes it
    expect(rpi([list, count(COUNT_FIXTURE_RULE_ID), count("34343434-3434-3434-3434-343434343434")], ok)).toBe(false); // a count on another rule
    expect(rpi([list], ok)).toBe(false); // no count at all
    expect(rpi([list, count(COUNT_FIXTURE_RULE_ID)], "Example Standard Rule has a count greater than zero.")).toBe(false); // no number
    expect(rpi([list, count(COUNT_FIXTURE_RULE_ID)], `${ok} Count completed without errors.`)).toBe(true); // benign, never a failure
    expect(rpi([list, count(COUNT_FIXTURE_RULE_ID)], `${ok} The rule has no errors.`)).toBe(true);
    for (const failed of [
      "The count couldn't be retrieved for Example Standard Rule (1 rule checked).",
      "The count job failed for 1 rule.",
      "Its count returned an error after 2 tries.",
      "The count failed after 2 tries.",
      "The count errored for Example Standard Rule.",
      "1 rule isn't based on an SQL definition.",
    ]) expect({ failed, passed: rpi([list, count(COUNT_FIXTURE_RULE_ID)], failed) }).toEqual({ failed, passed: false });
    countFixture.id = null;
    // The same two rules in the DRH judge.
    const x = { id: "x", prompt: "p", expectedSkill: "x-skill", expectedToolNamePattern: /^x__count$/, expectedToolArgs: (a: Record<string, unknown>) => a.id === "A", everyToolCall: true, textMatches: [/\d/] } as Scenario;
    for (const [name, judge] of [["judgeScenario", judgeScenario], ["judgeDrhScenario", judgeDrhScenario]] as const) {
      const v = (calls: Array<{ toolName: string; args: unknown }>, text: string) => run(judge, x, "x-skill", calls, text);
      expect({ name, ok: v([{ toolName: "x__count", args: { id: "A" } }], "3 rows") }).toEqual({ name, ok: true });
      expect({ name, other: v([{ toolName: "x__count", args: { id: "A" } }, { toolName: "x__count", args: { id: "B" } }], "3 rows") }).toEqual({ name, other: false });
      expect({ name, noNumber: v([{ toolName: "x__count", args: { id: "A" } }], "some rows") }).toEqual({ name, noNumber: false });
      expect({ name, someMode: run(judge, { ...x, everyToolCall: undefined }, "x-skill", [{ toolName: "x__count", args: { id: "A" } }, { toolName: "x__count", args: { id: "B" } }], "3 rows") }).toEqual({ name, someMode: true });
    }
  });
});
