/**
 * THE routing-eval judges — one scenario's verdict from one run's trace, for the RPI
 * workspace (judgeScenario) and the Data Readiness Hub workspace (judgeDrhScenario).
 * Moved verbatim out of routing.test.ts; shared with the opt-in robustness eval
 * (tests/robustness-eval/), so both apply exactly the same rules. The inline-answer
 * branch (expectInlineAnswer / orDispatchTo / textMatches) is the orchestrator line's
 * (its tests/integration/judge.ts): answered inline, or by ONLY the product's domain
 * expert whose body carries the same facts, every grounded pattern matched. Pure.
 */
import type { TelemetryEvent } from "@redpoint-ai/shared";
import {
  getAllDispatches,
  getDispatchArgs,
  getFinalText,
  getOrchestratorToolCalls,
  getRoutedSkill,
  getSubAgentToolCalls,
  looksClarifying,
} from "./helpers.js";
import { menuGapTrips, type Scenario } from "./scenarios.js";

/** Each skill's Pattern A operation menus (skill name → op → tools). */
export type SkillOperations = Parameters<typeof menuGapTrips>[2];

export interface Verdict {
  passed: boolean;
  routed: string | null;
  allDispatches: string[];
  subAgentToolCalls: Array<{ toolName: string; args: unknown }>;
  finalText: string;
  firstDispatchDeviation: boolean;
  menuGaps: string[];
}

/** The RPI workspace's judge. */
export function judgeScenario(sc: Scenario, run: { traceEvents: TelemetryEvent[]; parentText: string }, SKILL_OPERATIONS: SkillOperations): Verdict {
  const { traceEvents, parentText } = run;
  const routed = getRoutedSkill(traceEvents);
  const allDispatches = getAllDispatches(traceEvents);
  const subAgentToolCalls = getSubAgentToolCalls(traceEvents);
  const finalText = getFinalText(traceEvents);

  let passed: boolean;
  // firstDispatchDeviation = TRUE iff the agent dispatched the
  // wrong skill first AND self-corrected to the right one later
  // in the chain. Tracked as a side metric (not gating) so we
  // see LLM-typo-class flakes without false-positive routing
  // failures. See the assertion-shape comment block below.
  let firstDispatchDeviation = false;
  let menuGaps: string[] = [];
  if (sc.expectedOrchestratorToolPattern) {
    // Phase 2 orchestrator-tool routing: a dashboard prompt routes
    // to render_view_dashboard DIRECTLY (no execute_skill). Assert the parent
    // called the expected tool with the expected viewId — the routing DECISION.
    const orch = getOrchestratorToolCalls(traceEvents);
    passed = orch.some(
      (t) =>
        sc.expectedOrchestratorToolPattern!.test(t.toolName) &&
        (!sc.expectedViewId ||
          (t.args as { viewId?: string } | undefined)?.viewId ===
            sc.expectedViewId),
    );
  } else if (sc.expectInlineAnswer) {
    // Foundation house-style: answered INLINE from an inlined foundation
    // body — NO execute_skill dispatch — or, when the scenario names one
    // (orDispatchTo), by that domain expert alone, whose body carries the same
    // facts; either way the answer matches every grounded pattern
    // (scenarios.ts expectInlineAnswer / orDispatchTo / textMatches).
    const text = `${parentText} ${finalText}`;
    const routeOk =
      allDispatches.length === 0 ||
      (!!sc.orDispatchTo && allDispatches.every((d) => d === sc.orDispatchTo));
    passed =
      routeOk &&
      !!sc.textMatches?.length &&
      sc.textMatches.every((p) => p.test(text));
  } else if (sc.expectedSkill === null) {
    // Ambiguous: must NOT dispatch any execute_skill AND parent must
    // have spoken (a silent crash should not green via "zero dispatch").
    passed = looksClarifying(traceEvents, parentText);
  } else {
    // Routing assertion measures INTENT + DELIVERY, not first-
    // keystroke purity. `allDispatches.includes(expected)` passes
    // when the agent eventually landed on the right skill — even
    // if it typo'd the skill name first and self-corrected (a real
    // class observed in the full tier 2026-05-26 on `list-selection-rules`).
    const routingOk = allDispatches.includes(sc.expectedSkill);
    if (routingOk && routed !== sc.expectedSkill) {
      firstDispatchDeviation = true;
    }
    const textOk =
      !sc.textNonEmpty || (finalText && finalText.length > 0);
    const containsOk =
      !sc.textContains ||
      finalText.toLowerCase().includes(sc.textContains.toLowerCase());
    // Tool-hit guard: when a scenario pins expectedToolNamePattern,
    // the sub-agent must have called that exact (namespaced) MCP tool —
    // proves the description routed to the right tool, not just the skill.
    // Backward-compatible: undefined pattern → toolHitOk true (the existing
    // 14 scenarios are unaffected). Mirrors the DRH block below.
    const argsOk = (t: { args: unknown }) =>
      !sc.expectedToolArgs || sc.expectedToolArgs((t.args ?? {}) as Record<string, unknown>);
    const hits = sc.expectedToolNamePattern
      ? subAgentToolCalls.filter((t) => sc.expectedToolNamePattern!.test(t.toolName))
      : [];
    // everyToolCall: EVERY call of the tool must pass the args check (not just one).
    const toolHitOk =
      !sc.expectedToolNamePattern ||
      (sc.everyToolCall ? hits.length > 0 && hits.every(argsOk) : hits.some(argsOk));
    // With expectedSkill, textMatches holds the final text (e.g. a count's number).
    const matchesOk = !sc.textMatches?.length || sc.textMatches.every((p) => p.test(finalText));
    const noFalseClaimOk =
      !sc.textNotMatches || !sc.textNotMatches.some((p) => p.test(`${parentText} ${finalText}`));
    // Negative tool-hit guard: a forbidden tool must NOT have been called
    // (e.g. a plain connection check must not invoke the cluster-admin
    // health tool). Undefined pattern → true (unaffected).
    const forbiddenToolOk =
      !sc.forbiddenToolNamePattern ||
      !subAgentToolCalls.some((t) =>
        sc.forbiddenToolNamePattern!.test(t.toolName),
      );
    // Menu-gap tripwire: the router passed an operation whose menu hides the
    // required tool (scenarios.ts menuGapTrips) — fails the run and names the op.
    menuGaps = menuGapTrips(sc, getDispatchArgs(traceEvents), SKILL_OPERATIONS);
    passed = !!(
      routingOk &&
      menuGaps.length === 0 &&
      textOk &&
      containsOk &&
      toolHitOk &&
      matchesOk &&
      noFalseClaimOk &&
      forbiddenToolOk
    );
  }
  return { passed, routed, allDispatches, subAgentToolCalls, finalText, firstDispatchDeviation, menuGaps };
}

export interface DrhVerdict {
  passed: boolean;
  allDispatches: string[];
  toolNames: string[];
  leaked: string[];
  toolHitOk: boolean;
  finalText: string;
  menuGaps: string[];
}

/** The Data Readiness Hub workspace's judge. */
export function judgeDrhScenario(sc: Scenario, run: { traceEvents: TelemetryEvent[]; parentText: string }, SKILL_OPERATIONS: SkillOperations): DrhVerdict {
  const { traceEvents, parentText } = run;
  const allDispatches = getAllDispatches(traceEvents);
  const subAgentToolCalls = getSubAgentToolCalls(traceEvents);
  const finalText = getFinalText(traceEvents);
  if (sc.expectInlineAnswer) {
    const toolNames = subAgentToolCalls.map((t) => t.toolName);
    const text = `${parentText} ${finalText}`;
    const routeOk =
      allDispatches.length === 0 ||
      (!!sc.orDispatchTo && allDispatches.every((d) => d === sc.orDispatchTo));
    const passed =
      routeOk &&
      !!sc.textMatches?.length &&
      sc.textMatches.every((p) => p.test(text));
    return { passed, allDispatches, toolNames, leaked: toolNames.filter((nm) => /^rpi__/.test(nm)), toolHitOk: true, finalText, menuGaps: [] };
  }
  const toolNames = subAgentToolCalls.map((t) => t.toolName);

  const routingOk = allDispatches.includes(sc.expectedSkill!);
  const textOk = !sc.textNonEmpty || (finalText && finalText.length > 0);
  const containsOk =
    !sc.textContains ||
    finalText.toLowerCase().includes(sc.textContains.toLowerCase());
  // Tool-hit guard: routing accuracy isn't just which skill — it's
  // that the sub-agent actually reached the stub tool. Deterministic
  // proof we hit the mcp-drh server, not merely dispatched the skill.
  const argsOk = (t: { args: unknown }) =>
    !sc.expectedToolArgs || sc.expectedToolArgs((t.args ?? {}) as Record<string, unknown>);
  const hits = sc.expectedToolNamePattern
    ? subAgentToolCalls.filter((t) => sc.expectedToolNamePattern!.test(t.toolName))
    : [];
  // everyToolCall: EVERY call of the tool must pass the args check (not just one).
  const toolHitOk =
    !sc.expectedToolNamePattern ||
    (sc.everyToolCall ? hits.length > 0 && hits.every(argsOk) : hits.some(argsOk));
  // With expectedSkill, textMatches holds the final text (e.g. a count's number).
  const matchesOk = !sc.textMatches?.length || sc.textMatches.every((p) => p.test(finalText));
  const noFalseClaimOk =
    !sc.textNotMatches || !sc.textNotMatches.some((p) => p.test(finalText));
  // Cross-workspace isolation: a Data Readiness Hub turn must call NO rpi__ tool.
  const leaked = toolNames.filter((nm) => /^rpi__/.test(nm));
  // Menu-gap tripwire (scenarios.ts menuGapTrips), as in the main block.
  const menuGaps = menuGapTrips(sc, getDispatchArgs(traceEvents), SKILL_OPERATIONS);
  const passed = !!(
    routingOk &&
    textOk &&
    containsOk &&
    toolHitOk &&
    matchesOk &&
    noFalseClaimOk &&
    leaked.length === 0 &&
    menuGaps.length === 0
  );
  return { passed, allDispatches, toolNames, leaked, toolHitOk, finalText, menuGaps };
}
