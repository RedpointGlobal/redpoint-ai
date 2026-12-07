# Getting Started

RP_AI is an OSS **source repository built for seasoned engineers**. Everything it produces — the running stack and the standalone MCP server binaries — is built from this source with `bun`. There are no prebuilt downloads; if you are not comfortable cloning and building, this repo is not the delivery vehicle for you (contact support@redpointglobal.com).

```bash
# 1. Clone + install (everything starts here)
git clone https://github.com/RedpointGlobal/redpoint-ai.git
cd redpoint-ai
bun install

# 2. Then pick the task you came for (each is independent):

#   A) Run the full stack — THE primary path; do this first even if you came for the binaries
cp .env.example .env    # then fill in the values it asks for (see Configuration below)
bun run dev
#      → open http://localhost:3001

#   B) Build the standalone MCP server binaries
(cd packages/mcp-rpi && bun run build:all && bun run release:zip)    # Redpoint Interaction (RPI) tool server
(cd packages/mcp-drh && bun run build:all && bun run release:zip)    # Data Readiness Hub (DRH) tool server
#      → Windows x64 + Linux x64 zips in packages/mcp-{rpi,drh}/dist/ — binary + launcher + .env.example + README
```

---

## Run the stack

> **Windows users**: this runs inside a **WSL2 Ubuntu shell, NOT PowerShell**. If you don't have WSL2 yet — in PowerShell as admin: `wsl --install`, reboot, then launch Ubuntu from the Start menu (first launch prompts for a UNIX username and password). Every command in this section runs inside that Ubuntu shell.

### Prerequisites

**Shell**: WSL2 Ubuntu (Windows) / Terminal (macOS) / shell (Linux).

- **Bun** ≥ 1.3.0 — [install](https://bun.sh)
- **Node.js** ≥ 22.6 — required for the Next.js frontend AND for running TypeScript hooks via `--experimental-strip-types`
- **LLM API key** — at least one provider (Azure OpenAI, Anthropic, or OpenAI)
- **RPI instance** — your RPI Integration API: sign-in and the RPI tools use it

Run `bun run check` after install to verify all of these (Bun version, Node version, lockfile integrity, native bindings, env-var presence; add `--running` after `bun run dev` to also probe the live health endpoints). It's a manual step — no setup script auto-runs it.

### Install

```bash
curl -fsSL https://bun.sh/install | bash    # one-time, if Bun missing
git clone https://github.com/RedpointGlobal/redpoint-ai.git
cd redpoint-ai && bun install
cp .env.example .env    # then fill in the values it asks for (see Configuration below)
bun run dev
```

`bun run dev` starts the app server, the web UI and the two MCP servers it uses, with hot-reload; the server creates its SQLite schema and seeds the workspaces on first start. Open http://localhost:3001 and sign in with your RPI login.

---

## Build the MCP server binaries

Self-contained tool servers you can hand to any MCP client — no Bun or Node on the target machine (Bun is needed to **build**, not to run). Running the full stack first (above) is the quickest way to see the whole platform working before you cut binaries from it.

**Platforms: Linux x64 and Windows x64.** macOS builds are intentionally disabled — unsigned compiled binaries trip Gatekeeper, and we don't ship signed ones. Mac engineers run the servers from source instead (`bun run dev` in the package directory).

1. Build the server for your platform (clone + `bun install` first — see top). From the package directory, `build:all` compiles the binary (Linux + Windows) **and** stages the launcher / `README.txt` / `.env.example`; `release:zip` then packages those into the per-platform zip. (`build:all` is required for a complete zip — `build:linux` alone compiles only the bare binary, so `release:zip` would omit the launcher and `.env.example`.)

   ```bash
   cd packages/mcp-rpi          # or packages/mcp-drh
   bun run build:all            # binary (Linux + Windows) + launcher + README + .env.example
   bun run release:zip          # packages the per-platform zip(s) in ./dist
   ```

   | Platform    | RPI zip (`packages/mcp-rpi/dist/`)          | DRH zip (`packages/mcp-drh/dist/`)          | Launcher                         |
   | ----------- | ------------------------------------------- | ------------------------------------------- | -------------------------------- |
   | Windows x64 | `_rp-rpi_mcp-server_windows-x64_<ver>.zip`  | `_rp-drh_mcp-server_windows-x64_<ver>.zip`  | `Start MCP Server (Windows).bat` |
   | Linux x64   | `_rp-rpi_mcp-server_linux-x64_<ver>.zip`    | `_rp-drh_mcp-server_linux-x64_<ver>.zip`    | `Start MCP Server (Linux).sh`    |


   **The build worked if you see the zips on disk** (each holds its binary; `release:zip` removes the staging folders):
   - RPI — `packages/mcp-rpi/dist/_rp-rpi_mcp-server_<platform>_<ver>.zip`
   - DRH — `packages/mcp-drh/dist/_rp-drh_mcp-server_<platform>_<ver>.zip`

2. Extract the zip on the target OS (Explorer right-click → Extract All on Windows; `unzip` on Linux). Entries are at the zip root, so you get one folder, not a nested pair.

3. Set up the zip's `.env`. The zip carries no secrets, only `.env.example` (its product's keys): copy it to `.env` beside the binary and fill in the credentials (see [Configuration](#configuration) below). The `.env` can also override the listen port (`RPI_MCP_HTTP_PORT`, default `3002`; DRH: `DRH_MCP_HTTP_PORT`, default `3003`).

4. Double-click the OS-named launcher.

5. **Confirm it's running** — open the health URL (or `curl` it):

   ```bash
   curl http://localhost:3002/health      # RPI  (DRH: :3003)
   ```

   - `{"status":"ok","server":"rpi-mcp-server","transport":"http"}` → running and configured.
   - `{"status":"ok",…,"mcp":"degraded","missing":[…]}` → running, but a value in `.env` is missing; the `missing` list names exactly which. Fix it and relaunch.
   - Nothing answers → the server isn't up; re-run the launcher and read its window.

6. Point your MCP client at `http://localhost:3002/mcp` (RPI) / `http://localhost:3003/mcp` (DRH).

> **Read-only by default.** `tools/list` leaves the write tools out (RPI 198 of 225; DRH 57 of 93), and a `tools/call` on one is rejected with `Tool <name> disabled`. See [architecture.md → Read-only enforcement](architecture.md#read-only-enforcement-standalone-servers).

### What's in each zip

- The platform binary (`rp-rpi-mcp-windows.exe`, `rp-rpi-mcp-linux` — names self-identify so a stray copy is never ambiguous)
- The OS-named launcher (banner + pre-flight checks + pause-on-exit so error messages stay readable)
- `.env.example` — its product's keys, each documented; copy it to `.env` and fill it in
- `README.txt` + `_rp-ai_quick-start_mcp-server.txt` — quick-start for the recipient

---

## Configuration

Both tasks read the same variables — the stack from the repo root `.env`; the binaries from the `.env` shipped inside each zip.

```bash
cp .env.example .env
```

`.env.example` lists the settings a deployment sets; each has a one-line comment there.

| Variable | Required | Description |
|---|---|---|
| `AUTH_REQUIRED` | optional | Default `true`: every user signs in (native RPI login, or SSO when RPI offers it). `false` = local development with no sign-in — every call then runs as the `RPI_PROXY_*` / `DRH_PROXY_*` logins |
| `AUTH_SECRET` | when `AUTH_REQUIRED=true` | Session signing secret; the server refuses to start without one. Generate with `openssl rand -base64 32` |
| `AZURE_OPENAI_RESOURCE_NAME` + `AZURE_OPENAI_DEPLOYMENT_ID` + `AZURE_OPENAI_API_KEY` | one LLM provider | Azure OpenAI (the default provider). The deployment must run gpt-6-luna (version 2026-09-22); the server checks it at startup — or use `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` instead |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | one LLM provider | Instead of Azure — the first key set wins (Azure, then Anthropic, then OpenAI); there is no in-app provider switcher |
| `RPI_INTEGRATION_API_URL` | yes | Root URL of your RPI Integration API (e.g. `https://rpi.your-company.com`, no `/api/v2` suffix) |
| `RPI_OAUTH_CLIENT_ID` / `RPI_OAUTH_CLIENT_SECRET` | yes | OAuth2 client credentials for the RPI `/connect/token` endpoint (native sign-in) |
| `RPI_DEFAULT_CLIENT_ID` | yes | Your RPI tenant id, sent as the `X-ClientID` header (a tool call can override it per call) |
| `RPI_PIN_CLIENT_ID` | when `AUTH_REQUIRED=true` | `false` (the example): users pick their RPI tenant (the active tenant); `true`: the RPI MCP server serves only `RPI_DEFAULT_CLIENT_ID`. With sign-in on, the RPI MCP server refuses to start until it is set |
| `RPI_PROXY_USER` / `RPI_PROXY_PASS` | when `AUTH_REQUIRED=false` | Your own native RPI login, used when no one signs in |
| `DRH_API_URL` | for DRH | Data Readiness Hub OP-Services API root. **Also the provisioning switch: when unset, the Data Readiness Hub workspace card does not appear** — RPI-only installs see only the RPI card. |
| `DRH_DEFAULT_CLIENT_ID` / `DRH_DEFAULT_DATABASE_ID` | for DRH | Tenant + database the DRH tools are scoped to (server-side; there is no runtime picker) |
| `DRH_PROXY_USER` / `DRH_PROXY_PASS` | for DRH | A shared DRH login: every user reaches DRH as this account (the app doesn't pass a user's sign-in to DRH; the DRH MCP server runs on this login in every mode) |
| `COMPOSE_PROJECT_NAME` | for the Docker bundle | Keep `redpointai` |

### Optional settings

Each has a default most deployments keep, so `.env.example` leaves it out. Set it in `.env` to change it.

| Variable | Default — what it does |
|---|---|
| `AZURE_OPENAI_API_VERSION` | `2024-10-01-preview` — the Azure OpenAI API version. |
| `ANTHROPIC_MODEL` | `claude-sonnet-4-6` — the model when Anthropic is the provider. |
| `OPENAI_MODEL` | `gpt-4o` — the model when OpenAI is the provider. |
| `RPI_PROXY_ENABLED` | on when `RPI_PROXY_USER` and `RPI_PROXY_PASS` are both set — `false` ignores them. |
| `DRH_PROXY_ENABLED` | on when `DRH_PROXY_USER` and `DRH_PROXY_PASS` are both set — `false` ignores them. |
| `RPI_URL_ALLOWLIST` | empty (off) — comma-separated RPI host domains a user may pick at sign-in ("Environment Location"). |
| `RPI_AI_AGENT_REDIRECT_URL` | unset: the sign-in callback follows the request's origin — the SSO callback URL to pin (`<origin>/api/auth/callback/sso`) when the web app sits behind a proxy or a public host. |
| `AUTH_URL` | the origin of `RPI_AI_AGENT_REDIRECT_URL` when that is set, else the request's origin — the web app's public origin for sign-in callbacks. |
| `KEYCLOAK_SSO_ISSUER` | empty — the SSO issuer when RPI doesn't advertise one (SSO is discovered from RPI's login settings). |
| `KEYCLOAK_SSO_CLIENT_ID` | empty — the SSO client id, with `KEYCLOAK_SSO_ISSUER`. |
| `INSTRUMENTATION_ENABLED` | `false` — `true` records per-call token and model counts to a local JSONL file. |
| `INSTRUMENTATION_USER_ID` | empty — the user id written with instrumentation records when no signed-in user is known. |
| `INSTRUMENTATION_SINK_PATH` | `instrumentation-events.jsonl` at the repo root — the instrumentation JSONL file. |
| `DATABASE_URL` | empty (SQLite) — a Postgres connection URL instead. |
| `DB_FILE_NAME` | `redpoint-ai.db` in apps/server — the SQLite file. |
| `LOG_LEVEL` | `info` — the server's log level. |
| `PORT` | `3000` — the orchestration server's port. |
| `NEXT_PUBLIC_API_URL` | `http://localhost:3000` — where the web app reaches the orchestration server. |
| `A2A_ENABLED` | `false` — `true` starts the A2A server (docs/api.md). |
| `A2A_PORT` | `4100` — the A2A server's port. |
| `A2A_WORKSPACE_ID` | none — the workspace A2A requests run in (required when `A2A_ENABLED=true`). |
| `A2A_AUTH_MODE` | none — how A2A callers authenticate (required when `A2A_ENABLED=true`; docs/api.md). |
| `A2A_BEARER_TOKEN` | none — the shared token A2A callers present, for the token mode. |
| `OIDC_ISSUER` | none — the issuer for the server's OIDC bearer-token check. |
| `OIDC_AUDIENCE` | none — the audience for the OIDC bearer-token check. |
| `OIDC_JWKS_URI` | none — the JWKS URL for the OIDC bearer-token check. |
| `RPI_MCP_HTTP_PORT` | `3002` — the RPI MCP server's port. |
| `DRH_MCP_HTTP_PORT` | `3003` — the DRH MCP server's port. |
| `DRH_PIN_CLIENT_ID` | `false` — `true` pins the DRH MCP server to `DRH_DEFAULT_CLIENT_ID`. |
| `RPI_MCP_PUBLIC_URL` | the request's origin — the RPI MCP server's public URL when it differs. |
| `DRH_CORS_ORIGINS` | `http://localhost:3000,http://localhost:3001` — web origins allowed to call the DRH MCP server. |
| `DRH_TOKEN_TTL_SECONDS` | `300` — how long the DRH login's token is reused when DRH doesn't say. |
| `DRH_TENANT_SCOPE` | `pinned` — `per-call` lets a call made with the caller's token name another DRH tenant, for DRH to authorize. |
| `RPI_WRITE_TOOLS_ENABLED` | `false` (read-only) — `true` offers the audience and selection-rule authoring tools; each runs as the caller and RPI authorizes it. |
| `RPI_MCP_ENTRA_APP_ID` | empty (off) — for token mode on an Entra-backed RPI: the RPI MCP server's own app registration (On-Behalf-Of). |
| `RPI_MCP_ENTRA_CREDENTIAL` | empty — with `RPI_MCP_ENTRA_APP_ID`: that app's credential, `workloadIdentity` \| `certificate` \| `secret`. |
| `RPI_MCP_ENTRA_CLIENT_SECRET` | empty — the app's client secret, for `RPI_MCP_ENTRA_CREDENTIAL=secret` (or `RPI_MCP_ENTRA_CLIENT_SECRET_FILE`). |
| `RPI_MCP_ENTRA_CLIENT_SECRET_FILE` | empty — a file holding the app's client secret. |
| `RPI_MCP_ENTRA_CLIENT_CERTIFICATE_FILE` | empty — a PEM file with the app's certificate and key, for `RPI_MCP_ENTRA_CREDENTIAL=certificate`. |
| `AZURE_CLIENT_ID` | injected by AKS workload identity — must be `RPI_MCP_ENTRA_APP_ID`, for `RPI_MCP_ENTRA_CREDENTIAL=workloadIdentity`. |
| `AZURE_TENANT_ID` | injected by AKS workload identity — RPI's Entra tenant. |
| `AZURE_FEDERATED_TOKEN_FILE` | injected by AKS workload identity — the federated token file. |
| `RPI_OPENAPI_SPEC` | `<RPI_INTEGRATION_API_URL>/swagger/v1/swagger.json` — the spec the RPI type/tool generators read (development). |
| `DRH_OPENAPI_SPEC` | the committed spec — the spec the DRH type generator reads (development). |

---

## First steps

On first run, the server seeds the product workspaces — each preloaded with its foundation + domain-knowledge experts. **Redpoint Interaction** always renders; the **Data Readiness Hub** card appears only when `DRH_API_URL` is set (see [Configuration](#configuration)). The landing page always shows the workspace picker; there is no "create workspace" flow (workspaces come from the seed, and config is env-based).

1. Open http://localhost:3001 in your browser.
2. Click a workspace card to enter its chat.
3. Start a conversation — try a suggestion chip or type your own prompt.

## Next Steps

- [Architecture](architecture.md) — understand the system design
- [Workspaces](workspaces.md) — the workspace model and how the seed provisions it
- [Skills](skills.md) — learn about the skill system
- [Providers](providers.md) — set up additional LLM providers
- [MCP RPI Server](rpi-mcp-server.md) — RPI tool surface + per-user auth model
- [MCP DRH Server](drh-mcp-server.md) — DRH tool surface, configuration and binary build
- [API Reference](api.md)
