/**
 * Per-model request tuning (config/model-tuning.ts) through the REAL model path —
 * createModelFromConfig → the Azure chat model → generateText — with fetch captured, so
 * the assertion is the exact chat/completions body Azure would receive.
 *
 *   - gpt-4.1 (no tuning entry): the body is byte-for-byte what it was before tuning
 *     existed (GPT41_BEFORE, captured from the tree without it).
 *   - gpt-6-luna: reasoning_effort "none", max_completion_tokens in place of max_tokens,
 *     and temperature 0, tools, prompt_cache_retention and the system role unchanged.
 *   - Luna THEN gpt-4.1 in one process, sharing the module-level cachingOptions: the
 *     tuning must never leak into another model's call (it rebuilds providerOptions,
 *     never mutates them).
 */
import { describe, expect, it, afterAll } from "bun:test";
import { generateText, jsonSchema, tool } from "ai";
import { cachingOptions } from "../../../../packages/skills/src/caching-options.js";
import { MODEL_TUNING, tuningFor } from "../config/model-tuning.js";

process.env.AZURE_OPENAI_RESOURCE_NAME = "golden";
process.env.AZURE_OPENAI_API_KEY = "golden-key";
process.env.AZURE_OPENAI_API_VERSION = "2024-10-01-preview";

const realFetch = globalThis.fetch;
const captured: { url: string; body: Record<string, unknown> }[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  captured.push({ url: String(input), body: JSON.parse(String(init?.body)) });
  return Response.json({
    id: "x",
    object: "chat.completion",
    created: 0,
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}) as typeof fetch;
afterAll(() => void (globalThis.fetch = realFetch));

const { createModelFromConfig } = await import("../config/providers.js");

const LUNA = "gpt-6-luna-2026-09-22";
const GPT41 = "gpt-4.1-2025-04-14";

/** One routing-shaped call exactly as the call sites make it: temperature 0, a 2000 budget, tools, cachingOptions. */
async function bodyFor(model: string, deployment: string): Promise<{ url: string; body: Record<string, unknown> }> {
  captured.length = 0;
  await generateText({
    model: createModelFromConfig({ type: "azure-openai", model, azureDeployment: deployment }),
    system: "route",
    prompt: "list audiences",
    temperature: 0,
    maxOutputTokens: 2000,
    maxRetries: 0,
    providerOptions: cachingOptions,
    tools: {
      list_audiences: tool({
        description: "List audiences.",
        inputSchema: jsonSchema({ type: "object", properties: { clientId: { type: "string", format: "uuid" } } }),
      }),
    },
  });
  expect(captured.length).toBe(1);
  return captured[0]!;
}

const TOOLS = [
  {
    type: "function",
    function: { name: "list_audiences", description: "List audiences.", parameters: { type: "object", properties: { clientId: { type: "string" } } } },
  },
];
const MESSAGES = [
  { role: "system", content: "route" },
  { role: "user", content: "list audiences" },
];

/** gpt-4.1's body, captured from the tree before model tuning existed. */
const GPT41_BEFORE = {
  model: "gpt-4.1",
  max_tokens: 2000,
  temperature: 0,
  prompt_cache_retention: "24h",
  messages: MESSAGES,
  tools: TOOLS,
  tool_choice: "auto",
};

describe("per-model request tuning — the exact chat/completions body", () => {
  it("gpt-4.1 (no tuning entry): byte-identical to before tuning existed", async () => {
    expect(tuningFor(GPT41)).toBeUndefined();
    const { url, body } = await bodyFor(GPT41, "gpt-4.1");
    expect(url).toBe("https://golden.openai.azure.com/openai/deployments/gpt-4.1/chat/completions?api-version=2024-10-01-preview");
    expect(JSON.stringify(body)).toBe(JSON.stringify(GPT41_BEFORE));
  });

  it("gpt-6-luna: reasoning_effort none, max_completion_tokens (no max_tokens); temperature 0, tools, cache retention, system role unchanged", async () => {
    const { body } = await bodyFor(LUNA, "gpt-6-luna");
    expect(body).toEqual({
      model: "gpt-6-luna",
      temperature: 0,
      max_completion_tokens: 2000,
      reasoning_effort: "none",
      prompt_cache_retention: "24h",
      messages: MESSAGES,
      tools: TOOLS,
      tool_choice: "auto",
    });
    expect(body).not.toHaveProperty("max_tokens");
  });

  it("Luna THEN gpt-4.1 in one process: no leak into gpt-4.1, and the shared cachingOptions are untouched", async () => {
    const before = JSON.stringify(cachingOptions);
    await bodyFor(LUNA, "gpt-6-luna");
    const { body } = await bodyFor(GPT41, "gpt-4.1");
    expect(JSON.stringify(body)).toBe(JSON.stringify(GPT41_BEFORE));
    expect(JSON.stringify(cachingOptions)).toBe(before);
  });

  it("the table: only Luna is tuned; a lookup never resolves an inherited key", () => {
    expect(Object.keys(MODEL_TUNING)).toEqual([LUNA]);
    expect(tuningFor(LUNA)).toEqual({ reasoningEffort: "none", maxTokensAs: "max_completion_tokens" });
    for (const k of ["constructor", "toString", "__proto__", "hasOwnProperty"]) expect(tuningFor(k)).toBeUndefined();
  });
});
