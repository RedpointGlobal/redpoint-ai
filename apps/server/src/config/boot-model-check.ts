/**
 * The server's boot model check (Azure only — mirrors the orchestrator's): with an Azure
 * key and the seed's provider on Azure, one 1-token call through the turns' own provider
 * path (./model-check.ts) must report the pinned, evaluated model version
 * (./model-pin.ts), or the server does not start. Without an Azure key nothing is checked:
 * the seed then leaves Azure only as the documented default, or picks another provider.
 */
import { checkModel, providerModelProbe, type ModelProbe } from "./model-check.js";
import { PINNED_MODEL_VERSION } from "./model-pin.js";

export type BootModelCheck = { skipped: true } | { ok: true; modelId: string } | { error: string };

export async function bootModelCheck(
  env: Record<string, string | undefined>,
  provider: { type: string; model: string; azureDeployment?: string },
  probe?: ModelProbe,
): Promise<BootModelCheck> {
  if (!env.AZURE_OPENAI_API_KEY || provider.type !== "azure-openai") return { skipped: true };
  const checked = await checkModel({
    pinned: PINNED_MODEL_VERSION,
    deployment: provider.azureDeployment ?? "",
    probe: probe ?? providerModelProbe({ type: "azure-openai", model: provider.model, azureDeployment: provider.azureDeployment }),
  });
  return "error" in checked ? { error: `model check failed: ${checked.error}` } : { ok: true, modelId: checked.modelId };
}
