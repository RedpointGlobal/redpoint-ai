# Providers

RedpointAI is BYOM (Bring Your Own Model). The provider comes from the root `.env`: at every boot the seed writes it to each workspace, picking the first key that is set — Azure OpenAI, then Anthropic, then OpenAI. There is no in-app provider switcher.

## Supported Providers

### Anthropic

```env
ANTHROPIC_API_KEY=sk-ant-...
```

Models: `claude-sonnet-4-6`, `claude-opus-4-7`, `claude-haiku-4-5-20251001`

Selected when `ANTHROPIC_API_KEY` is set and no Azure key is; `ANTHROPIC_MODEL` overrides the model (default `claude-sonnet-4-6`).

### OpenAI

```env
OPENAI_API_KEY=sk-...
```

Models: `gpt-5`, `gpt-4o`, `gpt-4o-mini`, `gpt-4-turbo`, `o1`, `o3-mini`

### Google

```env
GOOGLE_GENERATIVE_AI_API_KEY=...
```

Models: `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.0-flash`

The provider factory supports Google, but the seed doesn't select it from `.env`: a seeded workspace uses it only after a change to `apps/server/src/store/seed.ts`.

### Azure OpenAI

```env
AZURE_OPENAI_API_KEY=...
AZURE_OPENAI_RESOURCE_NAME=your-resource-name
AZURE_OPENAI_API_VERSION=2024-10-01-preview
```

The resource name is used to build the endpoint URL (`https://{resourceName}.openai.azure.com`). RedpointAI uses the Chat Completions API (`azureProvider.chat()`), not the Responses API. The default API version is `2024-10-01-preview`. The `model` field in workspace config is used as the deployment name. Use `azureDeployment` to override if the deployment name differs from the model name.

`AZURE_OPENAI_DEPLOYMENT_ID` names your deployment. **Each Azure deployment has its own tokens-per-minute quota**: a busy shared deployment can return 429s while another sits idle, so pointing the workspace at a less busy deployment is a config change, not a model downgrade. Reasoning-model deployments add latency, which routing-bound workloads feel.

### Ollama

No API key required -- runs locally.

```env
# No env vars: the provider factory supports Ollama, but the seed doesn't select it
```

A seeded workspace uses it only after a change to `apps/server/src/store/seed.ts`, with a provider config like:

```json
{
  "type": "ollama",
  "model": "llama3.1"
}
```

Models: any model pulled into your local Ollama instance.

## Workspace Provider Config

A workspace's config carries its provider (the seed sets it from the environment on every boot):

```json
{
  "provider": {
    "type": "anthropic",
    "model": "claude-sonnet-4-6"
  }
}
```

| Field | Required | Description |
|-------|----------|-------------|
| `type` | Yes | Provider identifier |
| `model` | Yes | Model name |
| `apiKey` | No | OpenAI and Azure OpenAI only: a `${ENV_VAR}` reference; a literal key is rejected by the schema |
| `azureDeployment` | No | Azure OpenAI deployment name |

## Choosing a provider

The provider is derived from the environment at boot and written into the seeded
workspaces: `pickDefaultProvider()` picks Azure, then Anthropic, then OpenAI, by
which API key is present. On Azure the model is pinned in code (gpt-6-luna,
version 2026-09-22 — `apps/server/src/config/model-pin.ts`): `AZURE_OPENAI_DEPLOYMENT_ID`
names your deployment of it, and the server checks at startup that the deployment runs
that version (it refuses to start otherwise, naming both). Anthropic and OpenAI take
`ANTHROPIC_MODEL` / `OPENAI_MODEL`, falling back to the shipped defaults.

**Edit `.env` (or the key vault, when hosted) and restart — that is the switch.**
The seed rewrites workspace config on every boot, so a provider changed through
`PUT /api/v1/workspaces/:id` is reverted on the next restart; that endpoint is
not the way to change models.

## Available Providers API

```
GET /api/v1/providers
```

Returns each provider with whether its key is configured on the server (`configured`, plus `missingEnvVar` when it isn't).
