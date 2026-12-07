# RedpointAI FAQ

The comprehensive guide for RPI customers looking to leverage AI and agentic capabilities. If your question isn't answered here, check the other [docs](../README.md#documentation) or contact support@redpointglobal.com.

---

## Table of Contents

1. [General / What Is This?](#1-general--what-is-this)
2. [Getting Started](#2-getting-started)
3. [Workspaces & Configuration](#3-workspaces--configuration)
4. [LLM Providers / BYOM](#4-llm-providers--byom)
5. [Skills & Skill Router](#5-skills--skill-router)
6. [MCP Tools & RPI Integration](#6-mcp-tools--rpi-integration)
7. [API & Integration](#7-api--integration)
8. [Authentication & Security](#8-authentication--security)
9. [Troubleshooting](#9-troubleshooting)

---

## 1. General / What Is This?

### Q: What is RedpointAI?

RedpointAI is an open-source AI agent platform built for Redpoint Interaction (RPI). It lets you build, compose, and run AI agents that operate against your RPI instance using your own LLM provider key (BYOM). The platform exposes RPI capabilities as standard MCP tools, groups them into domain-specific skills, and provides a chat-based UI for natural-language interaction with your marketing data and operations.

### Q: How does RedpointAI relate to RPI?

RedpointAI sits on top of your existing RPI instance. It wraps RPI's Integration API as Model Context Protocol (MCP) tools, making RPI capabilities available to AI agents. Your RPI instance handles the actual data operations (audiences, campaigns, profiles, etc.) while RedpointAI provides the AI orchestration layer. RedpointAI does not modify or replace any RPI functionality; it gives you a conversational interface to it.

### Q: What problems does it solve for RPI customers?

- **Natural-language access to RPI** -- ask questions like "How many VIP customers do we have?" instead of navigating the RPI UI
- **Multi-step workflow automation** -- chain together audience creation, campaign execution, and reporting in a single conversation
- **Domain expertise on demand** -- built-in expert skills for audience strategy, campaign design, data architecture, and realtime decisioning
- **Token-efficient orchestration** -- the skill router keeps costs low by exposing a compact catalog (~500 tokens) instead of every tool definition (the RPI MCP server lists 198)
- **Provider flexibility** -- use Anthropic, OpenAI, Google, Azure, or Ollama depending on your requirements and compliance needs

### Q: What is the licensing model?

See the [LICENSE](../LICENSE) file in the repository root for details.

### Q: What LLM providers are supported?

Three providers are selectable from the environment: **Azure OpenAI**, **Anthropic** (Claude), and **OpenAI** (GPT) — the seed picks by key presence (Azure → Anthropic → OpenAI). **Google** and **Ollama** are wired in the provider factory but are not part of the environment-driven selection. Provider and model come from the environment; there is no in-app switcher. See [Providers](providers.md) for details.

### Q: Is this production-ready?

RP_AI is an OSS source project for engineers. The codebase ships with JWT/OIDC authentication, Prometheus metrics, audit logging, and PostgreSQL support — but the OSS repo itself is not a supported production deployment vehicle. For production use, contact support@redpointglobal.com. At minimum, set `AUTH_REQUIRED=true` before exposing any instance beyond localhost.

---

## 2. Getting Started

### Q: What are the prerequisites?

Both paths start from a clone + `bun install`; the footprint differs from there:

- **Code contributor** (run the stack) — Bun ≥ 1.3.0, Node ≥ 22.6, an LLM API key, your RPI instance (sign-in and the RPI tools use it).
- **Agent developer** (build the MCP binary) — Bun to build; the compiled binary is self-contained (no Bun/Node needed to run it), plus an MCP client that can speak to `http://localhost:3002/mcp`.

### Q: How do I install and run locally?

Two paths, both from one clone — pick yours:

**Code contributor** (run the full stack):
```bash
curl -fsSL https://bun.sh/install | bash    # one-time, if Bun missing
git clone https://github.com/RedpointGlobal/redpoint-ai.git
cd redpoint-ai && bun install
cp .env.example .env    # set AUTH_SECRET (or AUTH_REQUIRED=false for local dev) and one LLM provider
bun run dev
```

**Agent developer** (build the standalone MCP binary): clone + `bun install`, then `cd packages/mcp-rpi && bun run build:all && bun run release:zip`, extract the zip for your OS, copy its `.env.example` to `.env` and fill it in, start the launcher, and point your MCP client at `http://localhost:3002/mcp`. See [Standalone MCP Server](rpi-mcp-server.md) for details.

In `.env`, fill in one LLM provider (Azure OpenAI, or `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`) and `AUTH_SECRET` (`openssl rand -base64 32`) — or set `AUTH_REQUIRED=false` for local dev; with auth on and no `AUTH_SECRET` the server refuses to start. The server lazy-bootstraps the SQLite schema and seeds default workspaces on first start. See [Getting Started](getting-started.md) for the full contributor walkthrough.

### Q: What environment variables are required?

At minimum, you need one LLM provider key. The root `.env.example` is the reference — its layout:

| Block | Variables | Notes |
|-------|-----------|-------|
| LLM provider (one required) | `AZURE_OPENAI_API_KEY` + `AZURE_OPENAI_RESOURCE_NAME` + `AZURE_OPENAI_DEPLOYMENT_ID` (optional: `AZURE_OPENAI_API_VERSION`) | Seed precedence: Azure → Anthropic → OpenAI. Single-key alternatives: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`. |
| App auth | `AUTH_REQUIRED` (default `true`; `false` for local dev), `AUTH_SECRET` | `AUTH_SECRET`: generate with `openssl rand -base64 32` |
| RPI | `RPI_INTEGRATION_API_URL`, `RPI_OAUTH_CLIENT_ID`/`_SECRET`, `RPI_DEFAULT_CLIENT_ID`, `RPI_PROXY_USER`/`_PASS` | Your RPI instance + tenant; the proxy login is your own, used when `AUTH_REQUIRED=false` |
| DRH | `DRH_API_URL`, `DRH_DEFAULT_CLIENT_ID`, `DRH_DEFAULT_DATABASE_ID`, `DRH_PROXY_USER`/`_PASS` | `DRH_API_URL` is also the provisioning switch — unset means no DRH card. The DRH login is shared: every user reaches DRH as it (the app doesn't pass a user's sign-in to DRH) |

Every other setting has a default; [Getting Started](getting-started.md#optional-settings) lists them.

### Q: How do I verify the platform is working?

The fastest path is `bun run check` (verifies install invariants — Bun version, lockfile, native bindings, schema apply, env-vars). Optional flag:

```bash
bun run check              # default
bun run check --running    # also curl the four live health endpoints (run after `bun run dev`)
```

For a more granular look, hit the underlying endpoints directly:

```bash
# Health check
curl http://localhost:3000/api/v1/health
# Expected: {"status":"ok","version":"7.200","runtime":"bun",...}

# With AUTH_REQUIRED=true (the default), the next two need -H "Authorization: Bearer <api key>"

# List providers
curl http://localhost:3000/api/v1/providers
# Expected: array of providers, each with configured true/false

# List workspaces (auto-seeded)
curl http://localhost:3000/api/v1/workspaces
# Expected: Redpoint Interaction, plus Data Readiness Hub when DRH_API_URL is set
```

Then open `http://localhost:3001` in your browser to access the chat UI.

### Q: How do I connect to my RPI instance?

Set `RPI_INTEGRATION_API_URL` to your on-premises RPI instance in `.env`:

```env
RPI_INTEGRATION_API_URL=https://rpi.your-company.com
RPI_OAUTH_CLIENT_ID=your-oauth-client-id
RPI_OAUTH_CLIENT_SECRET=your-oauth-client-secret
RPI_DEFAULT_CLIENT_ID=your-rpi-tenant-id
# Optional proxy user (native RPI service account fallback)
RPI_PROXY_USER=your-service-account
RPI_PROXY_PASS=your-service-account-password
RPI_MCP_HTTP_PORT=3002
```

Then start the MCP server (`bun run dev:mcp` or included in `bun run dev`). The seeded RPI workspace already connects to it. Without `RPI_INTEGRATION_API_URL` or the OAuth client pair (or `RPI_DEFAULT_CLIENT_ID` when `RPI_PIN_CLIENT_ID=true`), the MCP server starts in degraded mode: it registers no RPI tools and its `/health` lists the missing variables. Callers authenticate via Bearer token (native RPI or OIDC); the optional proxy user is used as a fallback when no per-user token is present — set `RPI_PROXY_ENABLED=false` to force-disable it.

### Q: What workspaces ship by default?

On first run the server seeds two product workspaces and keeps them authoritative: **Redpoint Interaction (RPI)** and **Data Readiness Hub (DRH)**. The DRH card appears only when `DRH_API_URL` is set (an RPI-only install sees just the RPI card); a card whose backend is missing a value or unreachable says so on the card.

Their configuration comes from the seed (code) plus the environment, and is rewritten on every boot. There is no supported way to create a workspace or edit one from the UI: anything outside the seeded set is removed on the next restart, so a hand-created workspace would not survive.

---

## 3. Workspaces & Configuration

### Q: What is a workspace?

A workspace is an isolated agent environment with its own model configuration, system prompt, MCP connections, skills, and suggested prompts. Think of it as a purpose-built AI agent -- one workspace might be a marketing operations agent, another might be a customer insights analyst.

### Q: How do I create a workspace?

You don't: the workspaces are seeded from code (see [What workspaces ship by default?](#q-what-workspaces-ship-by-default)). `POST /api/v1/workspaces` answers only in dev mode (`AUTH_REQUIRED=false`), and the seed removes any workspace outside the seeded set on the next restart.

### Q: What are the workspace configuration options?

| Field | Required | Description |
|-------|----------|-------------|
| `name` | Yes | Workspace name (1-255 chars) |
| `description` | No | What this workspace is for |
| `provider.type` | Yes | `anthropic`, `openai`, `google`, `azure-openai`, `ollama` |
| `provider.model` | Yes | Model identifier (e.g., `claude-sonnet-4-6`) |
| `provider.apiKey` | No | `${ENV_VAR}` reference only; literal keys are rejected |
| `agent.systemPrompt` | No | Agent instructions (default: "You are a helpful assistant.") |
| `agent.maxSteps` | No | Max tool-calling iterations, 1-100 (default: 20) |
| `mcp` | No | Array of MCP server connections |
| `skills` | No | Array of skill names to enable |
| `suggestions` | No | Suggested prompts shown in chat UI |

### Q: How do I switch between workspaces?

In the web UI, use the workspace selector. Via API, simply target a different workspace ID in your requests: `POST /api/v1/workspaces/:workspaceId/chat`.

### Q: What is the system prompt and how should I write one?

The system prompt (`agent.systemPrompt`) is the instruction set given to the LLM at the start of every conversation. It defines the agent's persona, capabilities, and behavioral guidelines. Tips:

- Be specific about the agent's role and domain
- List what the agent can and cannot do
- Include guidelines for handling sensitive operations (e.g., "Always confirm before executing workflows")
- Keep it concise -- every token in the system prompt is sent with every request
- Reference the skill catalog if using skills (the router appends this automatically)

### Q: How do workspace-level settings interact with global settings?

Workspace settings override global defaults. For example, an `openai` or `azure-openai` workspace uses `OPENAI_API_KEY` / `AZURE_OPENAI_API_KEY` from `.env` unless it points at a different env var via `provider.apiKey` (a `${ENV_VAR}` reference — literal keys are rejected, so a secret never lands in the database); the other providers always read their key from the environment. Similarly, the default system prompt is used unless the workspace provides its own `agent.systemPrompt`.

---

## 4. LLM Providers / BYOM

### Q: What does BYOM (Bring Your Own Model) mean?

BYOM means you bring your own LLM provider key. RedpointAI doesn't lock you into a single provider — set the key for the provider you want in `.env`, and the seed configures the workspaces from it on boot.

### Q: Which providers are supported?

| Provider | Env Variable | Selection |
|----------|-------------|-----------|
| Azure OpenAI | `AZURE_OPENAI_API_KEY` + `AZURE_OPENAI_RESOURCE_NAME` | env-selectable (first precedence) |
| Anthropic | `ANTHROPIC_API_KEY` | env-selectable |
| OpenAI | `OPENAI_API_KEY` | env-selectable |
| Google | `GOOGLE_GENERATIVE_AI_API_KEY` | wired in the provider factory; not part of the env-driven selection |
| Ollama | *(none — local daemon)* | wired in the provider factory; not part of the env-driven selection |

See [Providers](providers.md) for setup instructions for each.

### Q: How do I configure a provider?

Set exactly one provider's key in the root `.env` for a turnkey run (if multiple are set, Azure wins). On Azure, `AZURE_OPENAI_DEPLOYMENT_ID` names a deployment of gpt-6-luna (version 2026-09-22), which the server checks at startup; Anthropic and OpenAI take `ANTHROPIC_MODEL` / `OPENAI_MODEL` (sensible defaults when unset). The seed rewrites each workspace's provider/model from the environment on every boot — configuration is `.env` + seed, not the UI or the API.

### Q: Can I use different providers for different workspaces?

No. The seed derives one provider from the environment and applies it to the seeded workspaces on every boot. Changing provider = changing the key in `.env` and restarting.

### Q: How do I check which providers are configured?

```bash
curl http://localhost:3000/api/v1/providers
```

Returns an array of providers showing which ones have API keys configured.

---

## 5. Skills & Skill Router

### Q: What is a skill?

A skill is a domain-specific capability defined by a `SKILL.md` file. It packages a system prompt, optional MCP tool access, and behavioral guidelines into a reusable module. Skills come in three types:

| Type | Has Tools? | Use Case |
|------|-----------|----------|
| **action** | Yes | Direct RPI operations (create audiences, run campaigns) |
| **expert** | No | Domain knowledge and advice (no tool access) |
| **hybrid** | Yes | Knowledge + execution (consults expertise, then acts) |

### Q: What is the Skill Router and how does it work?

The Skill Router is a token-efficient orchestration pattern that uses a two-tier approach. Instead of giving the agent every MCP tool definition on each request, skills are handled based on type:

**Expert skills** (knowledge-only) are inlined directly into the system prompt as "Domain Knowledge" sections via `buildRouterSystemPrompt()`. The agent answers knowledge questions immediately without any tool call.

**Action/hybrid skills** appear in a compact catalog (~500 tokens) and are dispatched via `execute_skill`:

1. Presents a compact skill catalog listing action/hybrid skill names and descriptions
2. Exposes a single `execute_skill` meta-tool
3. For knowledge questions, the agent answers directly from inlined expert knowledge
4. For action requests, the agent calls `execute_skill(skillName, input)`
5. A sub-agent spawns with only that skill's MCP tools and domain instructions
6. The sub-agent executes the task and returns results to the router
7. The router relays results to the user

This reduces per-request token costs by ~97% compared to exposing all tools directly, and eliminates unnecessary tool-call round trips for knowledge questions.

### Q: What skills come pre-built?

Skills come in two roles: **action skills** define the *how* (each wraps one RPI domain's MCP tools), and **expert skills** define the *what* (domain knowledge, no tools). RedpointAI ships 28 skills across the two product workspaces: 24 action skills and 4 experts (RPI 21: 19 action + 2 experts; DRH 7: 5 action + 2 experts).

**Action skills (the *how* — entity operations via MCP tools):**

| Skill | Type | Description |
|-------|------|-------------|
| `rpi-audiences` | action | Audiences: list/get/metadata, audience definitions, test-workflow status and results |
| `rpi-interactions` | action | Marketing interactions: list/get, activity tree, workflow run status and history |
| `rpi-selection-rules` | action | Selection rules (Basic + Standard), count/waterfall/SQL-count runs |
| `rpi-clients` | action | Client (tenant/cluster) discovery |
| `rpi-folders` | action | Folder list |
| `rpi-admin` | action | System health, cluster error log, audit history |

**Expert skills (the *what* — domain knowledge, no tools):**

| Skill | Type | Description |
|-------|------|-------------|
| `rpi-foundation-expert` | expert | Cross-cutting essentials for every RPI tool call — client/tenant ID, folder lookups, terminology, display + error conventions. Inlined into every RPI conversation. |
| `rpi-domain-expert` | expert | Campaign-building domain knowledge — attributes, selection rules (segments), audiences, interactions, and the design strategy behind them. Dispatched on demand: loaded into a sub-agent only on a knowledge-intent hit. |

Four experts ship today, two per product: each foundation expert (`rpi-foundation-expert`, `drh-foundation-expert`) is **inlined** into every conversation in its workspace (cross-cutting essentials), while each domain expert (`rpi-domain-expert`, `drh-domain-expert`) is **dispatched** — its knowledge loads into a sub-agent on demand, costing the parent prompt nothing (see [skills](skills.md)).

### Q: How do I create a custom skill?

1. Create a directory: `mkdir skills/my-custom-skill`
2. Add a `SKILL.md` file with YAML frontmatter:

```markdown
---
name: my-custom-skill
title: My Custom Skill
description: Short description for the skill catalog
type: hybrid
mcpToolFilter:
  - list_audiences
  - get_audience_metadata
maxSteps: 15
tags: [custom]
---

# My Custom Skill

You are a specialist in...

## What You Can Do
- List and analyze audiences
- Provide audience counts

## Guidelines
- Always confirm before creating resources
```

3. Restart the server to load the new skill
4. Add `"my-custom-skill"` to its workspace's `skills` list in the seed (`apps/server/src/store/seed.ts`)

The `mcpToolFilter` controls which MCP tools the skill's sub-agent can access. Expert skills omit this field entirely.

### Q: How does the sub-agent architecture work?

When `execute_skill` is called, the platform spawns a fresh AI agent (sub-agent) with:

- **System prompt**: The SKILL.md body content
- **Tools**: Only the MCP tools listed in `mcpToolFilter` (filtered and namespaced)
- **Max steps**: The skill's `maxSteps` value (default: 10)
- **Same LLM provider**: Inherits the workspace's provider configuration

The sub-agent runs its task independently, makes tool calls as needed, and returns its final response to the router agent. The router then presents the result to the user.

### Q: What is token-efficient orchestration?

Without skills, every request sends every MCP tool definition to the LLM. With the skill router, each request only sends:

- The skill catalog: ~500 tokens (just names and descriptions)
- The `execute_skill` tool definition: ~100 tokens
- When a skill executes: only that skill's filtered tools (typically 3-10 tools)

This dramatically reduces input token costs, especially for conversations with many back-and-forth messages.

### Q: How do skills discover and use MCP tools?

Skills reference MCP tools by their base name (e.g., `list_audiences`, not `rpi__list_audiences`). The skill router matches these against available namespaced tools from all connected MCP servers. When a skill executes, its sub-agent receives only the matching tools, namespaced with the server name (e.g., `rpi__list_audiences`).

### Q: Can I disable or restrict specific skills?

Yes. The workspace `skills` array controls which skills are available (via `registry.filterByNames()`). Only skills listed in this array are loaded -- expert skills are inlined into the system prompt and action/hybrid skills appear in the router catalog. To disable a skill, remove it from the array. If `skills` is omitted or empty, all registered skills are loaded. To use raw MCP tools directly without skills, ensure no skills are registered.

---

## 6. MCP Tools & RPI Integration

### Q: What is MCP (Model Context Protocol)?

MCP is an open standard for connecting AI models to external tools and data sources. It defines a protocol for tool discovery, invocation, and result handling. RedpointAI uses MCP to wrap RPI's Integration API as standard tools that any MCP-compatible client can consume -- including Claude Desktop, Cursor, and RedpointAI itself.

### Q: What RPI capabilities are exposed via MCP?

The RPI MCP server (`packages/mcp-rpi`) exposes 198 tools: 45 hand-written plus 153 read tools generated from RPI's OpenAPI spec. For the live list, call `tools/list` on the server.

### Q: How do I connect the MCP server to my RPI instance?

Set these environment variables and start the MCP server:

```env
RPI_INTEGRATION_API_URL=https://rpi.your-company.com
RPI_OAUTH_CLIENT_ID=your-oauth-client-id
RPI_OAUTH_CLIENT_SECRET=your-oauth-client-secret
RPI_DEFAULT_CLIENT_ID=your-rpi-tenant-id
RPI_MCP_HTTP_PORT=3002
```

```bash
bun run dev:mcp   # Starts MCP server on port 3002
```

The seeded RPI workspace already connects to it.

### Q: Can I add custom MCP servers beyond RPI?

Yes. The `mcp` array in a workspace's config (set in the seed, `apps/server/src/store/seed.ts`) supports multiple servers. Each gets a unique name for tool namespacing. You can connect any MCP-compatible server:

```json
{
  "mcp": [
    { "name": "rpi", "transport": "http", "url": "http://localhost:3002/mcp" },
    { "name": "custom", "transport": "http", "url": "http://localhost:4000/mcp" },
    {
      "name": "local-tool",
      "transport": "stdio",
      "command": "node",
      "args": ["/path/to/server.js"],
      "env": { "API_KEY": "..." }
    }
  ]
}
```

### Q: How does tool namespacing work?

When tools are loaded from MCP servers, they're namespaced with the connection name using double underscores: `{connectionName}__{toolName}`. For example, `list_audiences` from a server named `rpi` becomes `rpi__list_audiences`. This prevents name collisions when multiple MCP servers are connected.

### Q: What is the MCP protocol handshake flow?

The MCP client follows this sequence when connecting to an MCP server:

1. **Initialize**: Send `initialize` request with client capabilities
2. **Notification**: Send `notifications/initialized` to confirm
3. **Tool Discovery**: Send `tools/list` to get available tools (requires `Accept: application/json, text/event-stream` header for HTTP transport)

Connections are cached per workspace+server combination and reused across requests.

### Q: How do I troubleshoot MCP connection issues?

Common issues and fixes:

- **0 tools returned**: Ensure the MCP server is running and the `Accept` header includes both `application/json` and `text/event-stream`
- **Connection refused**: Check `RPI_MCP_HTTP_PORT` matches the server's port and the URL in workspace config
- **Auth failures**: Verify `RPI_INTEGRATION_API_URL`, `RPI_OAUTH_CLIENT_ID`, `RPI_OAUTH_CLIENT_SECRET`, and `RPI_DEFAULT_CLIENT_ID` are correct; if using the proxy user, check `RPI_PROXY_USER`/`RPI_PROXY_PASS`
- **Timeout**: RPI instance may be unreachable -- check network connectivity and `RPI_INTEGRATION_API_URL`
- **Tool filtering**: If `allowedTools` is set in the MCP connection config, only those tools will be available


---

## 7. API & Integration

### Q: What API endpoints are available?

All endpoints are prefixed with `/api/v1` (except `/metrics`):

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/health` | Health check |
| `GET` | `/metrics` | Prometheus metrics |
| `GET` | `/api/v1/providers` | List configured providers |
| `GET/POST/PUT/DELETE` | `/api/v1/workspaces` | CRUD workspaces (writes: dev mode only) |
| `GET/POST/DELETE` | `/api/v1/workspaces/:id/threads` | CRUD threads |
| `GET/POST` | `/api/v1/workspaces/:wId/threads/:tId/runs` | Create and list runs |
| `POST` | `/api/v1/workspaces/:id/chat` | Chat (useChat-compatible) |
| `POST` | `.../runs/:rId/stream` | AG-UI event stream |
| `GET/POST/DELETE` | `/api/v1/auth/api-keys` | API key management |

See [API Reference](api.md) for full request/response schemas.

### Q: How does the AG-UI protocol work?

AG-UI (Agent-UI) is an open protocol for streaming agent responses to frontends. RedpointAI uses it over Server-Sent Events (SSE) on the AG-UI stream (`POST .../runs/:runId/stream`). The event flow:

1. `RUN_STARTED` -- agent begins processing
2. `TEXT_MESSAGE_START` -- assistant message begins
3. `TEXT_MESSAGE_CONTENT` -- streamed text chunks (multiple events)
4. `TEXT_MESSAGE_END` -- assistant message complete
5. If tools are called: `TOOL_CALL_START` -> `TOOL_CALL_ARGS` -> `TOOL_CALL_END`
6. `RUN_FINISHED` -- agent done (or `RUN_ERROR` on failure)

The chat endpoint (`POST /api/v1/workspaces/:id/chat`, which the web UI uses) is not AG-UI: it returns the AI SDK UI-message stream.

### Q: How do I integrate with external systems?

Three integration paths:

1. **Chat API** (`POST /api/v1/workspaces/:id/chat`): Compatible with the Vercel AI SDK `useChat` hook. Send UI messages, receive streaming responses. Best for building custom UIs.

2. **AG-UI streaming** (`POST .../runs/:runId/stream`): Raw SSE event stream. Best for third-party agent clients or custom streaming consumers.

3. **REST API**: Use workspace, thread, and run endpoints to programmatically manage conversations. Start a thread in a workspace, post runs, and poll for results.

### Q: Can I use RedpointAI without the web UI (API-only)?

Yes. The server (`apps/server`) runs independently. You can interact entirely via the REST and chat APIs:

```bash
# Find a workspace id
curl http://localhost:3000/api/v1/workspaces

# Chat with it
curl -X POST http://localhost:3000/api/v1/workspaces/<id>/chat \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"id":"msg-1","role":"user","parts":[{"type":"text","text":"Hello!"}]}]}'
```

The web UI (`apps/web`) is optional and can be deployed separately or not at all.

---

## 8. Authentication & Security

### Q: How does authentication work?

RedpointAI supports two authentication modes controlled by the `AUTH_REQUIRED` environment variable:

- **`AUTH_REQUIRED=true`** (default — anything but `"false"`): All API requests must carry an RPI user token in `X-RPI-Token`, or a valid `Authorization` header with an OIDC JWT token or a platform API key, and the server refuses to start without `AUTH_SECRET`.
- **`AUTH_REQUIRED=false`**: No authentication required. For local development and testing only.

The web UI uses NextAuth: users sign in to RPI with their native RPI credentials, or with SSO when RPI offers it; a platform API key also signs in to the app. The session is a JWT sent with every chat request.

### Q: What is `AUTH_REQUIRED` and when should I enable it?

Set `AUTH_REQUIRED=true` in any environment where the platform is accessible to multiple users or exposed to a network. This enables the auth middleware on all API endpoints. It is the default. In local development with a single user, you can set it to `false` for convenience.

### Q: How are API keys managed?

API keys are managed via the `/api/v1/auth/api-keys` endpoints:

```bash
# Create a key
curl -X POST http://localhost:3000/api/v1/auth/api-keys \
  -H "Content-Type: application/json" \
  -d '{"name":"My Key","workspaceId":"...","expiresInDays":90}'
# Returns the raw key (shown only once)

# List keys (without raw values)
curl http://localhost:3000/api/v1/auth/api-keys

# Revoke a key
curl -X DELETE http://localhost:3000/api/v1/auth/api-keys/<keyId>
```

A key can be scoped to one workspace; every key expires (`expiresInDays`: default 90, at most 365).

### Q: How does the JWT session flow work?

1. User enters their API key on the login page (`/login`)
2. NextAuth's credentials provider validates the key by calling `GET /api/v1/providers` with it
3. On success, a JWT is created containing the API key
4. The JWT callback stores the API key in the token
5. The session callback makes the API key available on the session object
6. The chat panel reads `session.apiKey` and includes it as `Authorization: Bearer <key>` on every request

### Q: What is route protection (proxy.ts)?

The `proxy.ts` file (Next.js 16's equivalent of `middleware.ts`) intercepts every request to the web UI. If the user isn't authenticated, it redirects them to `/login`. It allows `/login` and `/api/auth/*` routes through without authentication so the login flow can complete.

### Q: Should my agent use the proxy user or log in as a specific RPI user?

Two options for the *outbound* leg (how the MCP server authenticates to RPI when invoking a tool):

- **Proxy user (`RPI_PROXY_USER`/`RPI_PROXY_PASS`)** — a shared service account the MCP server logs in as once and reuses across all callers. Simple to set up; RPI sees every call as the same identity. Best for system-style automation, scheduled jobs, or agents that don't act on behalf of a specific human.

- **Per-user token (native RPI login)** — the agent logs the end user in via `POST {RPI_INTEGRATION_API_URL}/connect/token` (OAuth2 password grant) and forwards the resulting Bearer token in the `Authorization` header on every `/mcp` request. The MCP server threads it through to RPI, which applies that user's permissions. Best for interactive agents and anywhere RPI's RBAC needs to distinguish callers.

If both are configured, the per-user token wins — the proxy user is fallback only. **Recommendation**: use per-user tokens whenever the agent represents a known end user; reserve the proxy user for system contexts.

For the full walkthrough — login, token forwarding, refresh, logout, error handling, and a runnable TypeScript example — see [`rpi-mcp-server.md`](./rpi-mcp-server.md#authentication).

---

## 9. Troubleshooting

### Q: Chat returns 401 errors -- how do I fix auth issues?

- **If `AUTH_REQUIRED=false`**: 401s shouldn't happen. Check that the environment variable is actually set (restart the server after changes).
- **If `AUTH_REQUIRED=true`**: Ensure your request includes `Authorization: Bearer <key>` header. Verify the API key is valid via `GET /api/v1/auth/api-keys`.
- **In the web UI**: Make sure you're signed in. The chat panel reads the API key from the NextAuth session and sends it automatically. If the session expired, sign in again.
- **OIDC tokens**: Verify `OIDC_JWKS_URI`, `OIDC_ISSUER`, and `OIDC_AUDIENCE` are correct.

### Q: MCP server returns 0 tools -- what's wrong?

This usually means the MCP protocol handshake isn't completing properly. Check:

1. **MCP server is running**: `curl http://localhost:3002/mcp` should respond (not connection refused)
2. **URL is correct**: The workspace config `url` must match the MCP server's address including the `/mcp` path
3. **Accept header**: The MCP HTTP transport requires `Accept: application/json, text/event-stream`
4. **RPI connectivity**: If the MCP server can't reach your RPI instance, tools may fail to register. Check `RPI_INTEGRATION_API_URL` and network access.

### Q: Provider shows "Not Configured" -- what do I check?

The `/api/v1/providers` endpoint checks for specific environment variables:

- Anthropic: `ANTHROPIC_API_KEY`
- OpenAI: `OPENAI_API_KEY`
- Google: `GOOGLE_GENERATIVE_AI_API_KEY` or `GOOGLE_API_KEY`
- Azure: `AZURE_OPENAI_API_KEY` and `AZURE_OPENAI_RESOURCE_NAME`

Ensure the variable is set correctly (no trailing whitespace, no quotes around the value in `.env`). Restart the server after changing `.env` values.

### Q: Token usage seems high -- how do I optimize?

- **Enable the skill router**: This is the biggest win. Skill-based routing sends a ~500-token catalog instead of every raw tool schema.
- **Filter MCP tools per skill**: Use `mcpToolFilter` in SKILL.md to limit each skill to only the tools it needs.
- **Lower `maxSteps`**: Reduce `agent.maxSteps` to limit tool-calling loops (default: 20, try 10-15).
- **Use smaller models for simple tasks**: GPT-4o-mini or Gemini Flash for straightforward queries.
- **Write focused system prompts**: Shorter prompts = fewer input tokens per request.
- **Monitor with metrics**: Track `redpoint_ai_tokens_total` to identify high-consumption patterns.

### Q: How do I read audit logs?

Audit events are logged via the `logAudit` function in `apps/server/src/lib/audit.ts`. Events include:

- `run_start` -- when a chat run begins (includes workspaceId, runId)
- `run_end` -- when a run completes (includes duration, token usage)
- `error` -- when a run fails (includes error message)
- MCP tool calls are tracked via the `redpoint_ai_mcp_calls_total` metric

Each event is a row in the database's `audit_logs` table; filter by its `action` column.

---

