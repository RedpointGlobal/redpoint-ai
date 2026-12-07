/** The server's boot model check (config/boot-model-check.ts): Azure only, the pinned version or a named refusal. */
import { describe, expect, it } from "bun:test";
import { bootModelCheck } from "../config/boot-model-check.js";
import { PINNED_MODEL_VERSION } from "../config/model-pin.js";

const AZURE = { type: "azure-openai", model: PINNED_MODEL_VERSION, azureDeployment: "my-deployment" };
const reports = (modelId: string) => async () => ({ modelId });

describe("the boot model check", () => {
  it("an Azure deployment running the pinned version → ok", async () => {
    expect(await bootModelCheck({ AZURE_OPENAI_API_KEY: "k" }, AZURE, reports(PINNED_MODEL_VERSION))).toEqual({ ok: true, modelId: PINNED_MODEL_VERSION });
  });
  it("an Azure deployment running ANOTHER model → a named refusal (the server does not start)", async () => {
    const r = await bootModelCheck({ AZURE_OPENAI_API_KEY: "k" }, AZURE, reports("some-other-model"));
    expect("error" in r && r.error).toContain(`the deployment "my-deployment" runs model some-other-model, but this build was evaluated on ${PINNED_MODEL_VERSION}`);
  });
  it("an unreachable or refusing provider → a named refusal, never a silent start", async () => {
    const r = await bootModelCheck({ AZURE_OPENAI_API_KEY: "k" }, AZURE, async () => { throw new Error("boom"); });
    expect("error" in r).toBe(true);
  });
  it("no Azure key, or another provider → not checked (the seed must not hard-fail)", async () => {
    const never = async () => { throw new Error("must not be called"); };
    expect(await bootModelCheck({}, AZURE, never)).toEqual({ skipped: true });
    expect(await bootModelCheck({ AZURE_OPENAI_API_KEY: "k" }, { type: "anthropic", model: "claude-sonnet-4-6" }, never)).toEqual({ skipped: true });
  });
});

describe("checkModel: a deployment of another model is named, whatever way it refuses", () => {
  const { checkModel } = require("../config/model-check.js") as typeof import("../config/model-check.js");
  const { APICallError } = require("ai") as typeof import("ai");
  const refusal = (message: string) => async () => {
    throw new APICallError({ message, url: "https://example.openai.azure.com", requestBodyValues: {}, statusCode: 400 });
  };
  it("a 400 refusing the pinned model's tuning (reasoning_effort) → mismatch naming the deployment and the required model", async () => {
    const r = await checkModel({ pinned: "gpt-6-luna-2026-09-22", deployment: "gpt-4.1", probe: refusal("Unrecognized request argument supplied: reasoning_effort") });
    expect("error" in r && r.kind).toBe("mismatch");
    expect("error" in r && r.error).toContain('the deployment "gpt-4.1" refused the request for gpt-6-luna-2026-09-22');
    expect("error" in r && r.error).toContain("deploy gpt-6-luna-2026-09-22, or use ANTHROPIC_API_KEY / OPENAI_API_KEY instead");
  });
  it("another 400 stays a generic error (not called a mismatch)", async () => {
    const r = await checkModel({ pinned: "gpt-6-luna-2026-09-22", deployment: "d", probe: refusal("The prompt is too long") });
    expect("error" in r && r.kind).toBe("error");
  });
  it("a deployment that answers with another model → mismatch (unchanged)", async () => {
    const r = await checkModel({ pinned: "gpt-6-luna-2026-09-22", deployment: "d", probe: async () => ({ modelId: "gpt-4.1-2025-04-14" }) });
    expect("error" in r && r.kind).toBe("mismatch");
  });
});
