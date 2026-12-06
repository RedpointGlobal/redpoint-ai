/**
 * Per-model request tuning, keyed by the model a build is pinned to (the orchestrator's
 * PINNED_MODEL_VERSION, passed as provider.model). Tuning is code, retuned and
 * eval-gated per model — never configuration: the environment carries only the
 * deployment's name.
 *
 * A model with no entry is called exactly as the SDK calls it by default (gpt-4.1).
 *
 * gpt-6-luna is a reasoning model that the SDK does not recognize as one (it keys
 * reasoning models on the model id's prefix, and an Azure call's model id is the
 * deployment name). Run as a chat model:
 *   - reasoning_effort "none": function tools on chat/completions need it (any other
 *     effort is refused), and it re-admits temperature 0, the routing determinism lever;
 *   - max_completion_tokens instead of max_tokens (max_tokens is refused at every effort).
 * temperature, tools, prompt_cache_retention and the system role pass through unchanged.
 */
import type { LanguageModelMiddleware } from "ai";

export interface ModelTuning {
  /** Sent as reasoning_effort. */
  reasoningEffort: "none";
  /** Send the output budget as max_completion_tokens (the model refuses max_tokens). */
  maxTokensAs: "max_completion_tokens";
}

export const MODEL_TUNING: Readonly<Record<string, ModelTuning>> = {
  "gpt-6-luna-2026-09-22": { reasoningEffort: "none", maxTokensAs: "max_completion_tokens" },
};

/** The tuning for a model id — own entries only (never an inherited key like "constructor"). */
export function tuningFor(model: string): ModelTuning | undefined {
  return Object.hasOwn(MODEL_TUNING, model) ? MODEL_TUNING[model] : undefined;
}

/**
 * The tuning as a middleware. Never mutates the call's params: every call shares
 * module-level providerOptions (cachingOptions), so the options are rebuilt fresh —
 * a mutation would leak this model's settings into another model's calls.
 */
export function tuningMiddleware(tuning: ModelTuning): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",
    transformParams: async ({ params }) => {
      const { maxOutputTokens, ...rest } = params;
      const openai = {
        ...(params.providerOptions?.openai ?? {}),
        reasoningEffort: tuning.reasoningEffort,
        ...(maxOutputTokens !== undefined ? { maxCompletionTokens: maxOutputTokens } : {}),
      };
      return { ...rest, providerOptions: { ...(params.providerOptions ?? {}), openai } };
    },
  };
}
