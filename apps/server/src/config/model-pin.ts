/**
 * The exact Azure OpenAI model version this build was evaluated on (the routing eval's
 * stamp records it) — the seeded workspaces' Azure `model`, and what the deployment must
 * report at boot (./model-check.ts). The deployment name stays a deployment fact
 * (AZURE_OPENAI_DEPLOYMENT_ID); the MODEL is code: a model change is a new pin, eval-gated,
 * never an environment setting. Its request tuning is keyed by this id (./model-tuning.ts).
 * The orchestrator line pins the same way (its orchestrator/profile.ts).
 */
export const PINNED_MODEL_VERSION = "gpt-6-luna-2026-09-22";
