/**
 * The boot model check — one 1-token call through the same provider path the
 * turns use (createModelFromConfig), then an EXACT compare of the model the
 * deployment reports (response.modelId) with the pinned, evaluated version. Any
 * failure is a named refusal: the server does not start on it (Azure only), and the
 * routing eval writes no stamp on it.
 *
 * A 429 is already bounded by the provider's retry-after fetch (it waits the
 * deployment's reported retry-after within a fixed budget, then surfaces the
 * 429); the check itself makes ONE attempt, with the SDK's own retries off.
 */
import { APICallError, generateText } from "ai";
import { createModelFromConfig } from "./providers.js";
import type { ProviderConfig } from "@redpoint-ai/shared";

export type ModelCheckFailure = "mismatch" | "unauthorized" | "not-found" | "rate-limited" | "network" | "error";

export type ModelCheckResult = { ok: true; modelId: string } | { error: string; kind: ModelCheckFailure };

/** One call that returns the model the deployment reports. */
export type ModelProbe = () => Promise<{ modelId: string }>;

/** The real probe: a 1-token generateText through createModelFromConfig. */
export function providerModelProbe(provider: ProviderConfig): ModelProbe {
  return async () => {
    const model = createModelFromConfig({
      type: provider.type,
      model: provider.model,
      apiKey: provider.apiKey,
      baseUrl: provider.baseUrl,
      azureDeployment: provider.azureDeployment,
    });
    const result = await generateText({ model, prompt: "ok", maxOutputTokens: 16, maxRetries: 0 });
    return { modelId: result.response.modelId };
  };
}

export async function checkModel(opts: { pinned: string; deployment: string; probe: ModelProbe }): Promise<ModelCheckResult> {
  const { pinned, deployment, probe } = opts;
  let modelId: string;
  try {
    ({ modelId } = await probe());
  } catch (error) {
    return classify(error, deployment, pinned);
  }
  if (modelId !== pinned) {
    return {
      kind: "mismatch",
      error: `the deployment "${deployment}" runs model ${modelId}, but this build was evaluated on ${pinned} — deploy ${pinned}, or use a build evaluated on ${modelId}`,
    };
  }
  return { ok: true, modelId };
}

function classify(error: unknown, deployment: string, pinned: string): { error: string; kind: ModelCheckFailure } {
  const detail = error instanceof Error ? error.message : String(error);
  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    if (status === 401 || status === 403)
      return { kind: "unauthorized", error: `the model provider rejected the credentials (HTTP ${status}) — check AZURE_OPENAI_API_KEY` };
    if (status === 404)
      return {
        kind: "not-found",
        error: `deployment "${deployment}" was not found (HTTP 404) — check AZURE_OPENAI_RESOURCE_NAME and AZURE_OPENAI_DEPLOYMENT_ID`,
      };
    if (status === 429)
      return { kind: "rate-limited", error: `the deployment "${deployment}" is rate-limited (HTTP 429) and did not recover within the retry budget` };
    // The probe carries the pinned model's request tuning (reasoning_effort,
    // max_completion_tokens); a deployment of another model refuses those arguments.
    if (status === 400 && /reasoning_effort|max_completion_tokens|unsupported|unrecognized request argument/i.test(detail))
      return {
        kind: "mismatch",
        error: `the deployment "${deployment}" refused the request for ${pinned} (HTTP 400: ${detail}) — it is not a deployment of ${pinned}; deploy ${pinned}, or use ANTHROPIC_API_KEY / OPENAI_API_KEY instead`,
      };
    if (status === undefined)
      return { kind: "network", error: `the model provider could not be reached — check AZURE_OPENAI_RESOURCE_NAME and the network (${detail})` };
    return { kind: "error", error: `the model check failed (HTTP ${status}): ${detail}` };
  }
  return { kind: "network", error: `the model provider could not be reached — check AZURE_OPENAI_RESOURCE_NAME and the network (${detail})` };
}
