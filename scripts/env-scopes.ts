/**
 * env-scopes — single source of truth for per-artifact environment scoping.
 *
 * The root `.env` is the deployment's full-superset vault (gitignored; carries
 * real values). It is organized into `#@scope:` blocks that declare which
 * artifact each var belongs to. From those tags this module derives, with no
 * hand-maintained parallel list (kills drift):
 *
 *   1. the committed root `.env.example`  — ALL vars, tamed + commented, secret
 *      VALUES empty, hosts genericized (the deployer / OSS-reader artifact);
 *   2. the per-binary scoped templates      — mcp-rpi gets AUTH_REQUIRED + RPI_*,
 *      mcp-drh gets AUTH_REQUIRED + DRH_*, secrets empty (bundled in each zip);
 *   3. a build-check                         — orphan/leak/cross-scope guard.
 *
 * Secrets never reach a committed or shipped artifact: this module NEVER copies
 * a real value into an output. `.env.example` values come from EXAMPLE_VALUES
 * (authored generics / safe defaults / empty); binary templates reuse them.
 * The real root `.env` is read only for its STRUCTURE (keys, scope tags, order,
 * comments) — never its values — so a real secret cannot leak through here.
 *
 * The pure functions (parse / render / check) take text and return data, so the
 * full matrix is unit-testable with no filesystem or live deps. The CLI at the
 * bottom does the I/O and the code-read grep.
 */

/** Artifact scopes a var may be tagged with. `container` = docker-compose/runtime, not app code. */
export const ALLOWED_SCOPES = ["hosted-app", "mcp-rpi", "mcp-drh", "container"] as const;
export type Scope = (typeof ALLOWED_SCOPES)[number];

/** The 🔑 real secrets — their VALUE must never appear in any committed/shipped artifact. */
export const SECRET_KEYS = new Set([
  "AUTH_SECRET",
  "AZURE_OPENAI_API_KEY",
  "RPI_OAUTH_CLIENT_SECRET",
  "RPI_PROXY_PASS",
  "DRH_PROXY_PASS",
  "RPI_MCP_ENTRA_CLIENT_SECRET",
]);

/**
 * Keys consumed OUTSIDE the TS code (docker-compose / container runtime), so a
 * "no app-code read" check must NOT flag them as orphaned/removable.
 */
export const CONTAINER_CONSUMED_KEYS = new Set(["COMPOSE_PROJECT_NAME"]);

/**
 * Container VALUE-OVERRIDE keys — the ONLY keys the bundle docker-compose.yml is
 * allowed to set in a service `environment:` block that aren't already in the
 * root .env superset. Each is a genuine container-network delta: reach a peer by
 * its compose SERVICE NAME instead of localhost, a container port, or a
 * container filesystem path. Every one has a code default (so a local `bun run
 * dev`, which never loads this compose, is unaffected); the container overrides
 * the VALUE only. This map is the documented allowlist the build-check enforces:
 * compose may override these values, but it may introduce NO other key that isn't
 * in the superset — that is exactly how "AUTH_REQUIRED=false hidden in compose"
 * slipped in and diverged the container from the auth=true source of truth.
 */
export const COMPOSE_OVERRIDE_KEYS: Record<string, string> = {
  PORT: "server listen port inside the container",
  SEED_RPI_MCP_URL: "the RPI MCP server's URL (default http://localhost:3002/mcp: the composes share one namespace)",
  DRH_MCP_URL: "the DRH MCP server's URL (default http://localhost:3003/mcp: the composes share one namespace)",
  DB_FILE_NAME: "SQLite path on the named volume (/app/data/redpoint-ai.db)",
  INSTRUMENTATION_SINK_PATH: "instrumentation JSONL on the host bind-mount",
  NEXT_PUBLIC_API_URL: "web→server by compose service name (http://server:3000)",
  AUTH_TRUST_HOST: "NextAuth trusts the proxied Host for the callback origin",
  RPI_MCP_HTTP_PORT: "RPI MCP listen port inside the container",
  DRH_MCP_HTTP_PORT: "DRH MCP listen port inside the container",
};

/**
 * Authored example values for the generated `.env.example` + binary templates.
 * Secrets → "" (empty). Hosts/tenants/emails → genericized. Safe booleans /
 * versions / model / fixed identity → their non-sensitive default. A key absent
 * here renders empty. Real root values are NEVER used — this is the only source
 * of output values, so no live secret can leak.
 */
export const EXAMPLE_VALUES: Record<string, string> = {
  AUTH_REQUIRED: "true",
  AUTH_SECRET: "",
  AZURE_OPENAI_API_KEY: "",
  AZURE_OPENAI_RESOURCE_NAME: "your-resource-name",
  AZURE_OPENAI_DEPLOYMENT_ID: "gpt-6-luna",
  AZURE_OPENAI_API_VERSION: "2024-10-01-preview",
  COMPOSE_PROJECT_NAME: "redpointai",
  DRH_API_URL: "https://drh.example.com",
  DRH_DEFAULT_CLIENT_ID: "",
  DRH_DEFAULT_DATABASE_ID: "",
  DRH_PROXY_ENABLED: "true",
  DRH_PROXY_PASS: "",
  DRH_PROXY_USER: "",
  INSTRUMENTATION_ENABLED: "false",
  INSTRUMENTATION_USER_ID: "you@example.com",
  // Non-secret URL. Generic default = the standard localhost callback (OSS-safe).
  // It MUST equal the root .env value so the leak-gate's safe-generic exclusion
  // covers the http:// value (else the ^https?:// shape would false-flag it).
  RPI_AI_AGENT_REDIRECT_URL: "http://localhost:3001/api/auth/callback/sso",
  RPI_DEFAULT_CLIENT_ID: "",
  RPI_INTEGRATION_API_URL: "https://rpi.example.com",
  RPI_OAUTH_CLIENT_ID: "",
  RPI_OAUTH_CLIENT_SECRET: "",
  RPI_PROXY_ENABLED: "true",
  RPI_PROXY_USER: "",
  RPI_PROXY_PASS: "",
  RPI_URL_ALLOWLIST: "",
  RPI_PIN_CLIENT_ID: "false",
};

/**
 * Binary-template overrides. The standalone executables run in service-credential
 * mode (every call as the account in the file, no per-user sign-in), so their
 * AUTH_REQUIRED ships false — the hosted app's stays true (SSO). Same value and
 * wording as the standalone servers' own binary-env contract.
 */
export const BINARY_OVERRIDES: Partial<Record<Scope, Record<string, { value: string; comment: string }>>> = {
  "mcp-rpi": {
    AUTH_REQUIRED: {
      value: "false",
      comment: "false = every call runs as the RPI account below (no per-user sign-in); the server then answers this machine only (127.0.0.1)",
    },
  },
  "mcp-drh": {
    AUTH_REQUIRED: {
      value: "false",
      comment: "false = every call runs as the DRH account below (no per-user sign-in)",
    },
  },
};

// ---------------------------------------------------------------------------
// THE KEY TABLE — every env key the code reads, classified once. The committed
// .env.example files and the two binaries' templates are rendered from it.
//   example  — a deployment sets it: in .env.example (the minimal, accurate example)
//   optional — has a default most deployments keep: documented once, in
//              docs/getting-started.md's "Optional settings" table, not the example
//   internal — set by our own containers / tooling, or not a user setting
//   test     — read only by tests
// `binaryComment`: the line a standalone binary's template carries for the key.
// ---------------------------------------------------------------------------

export type EnvKind = "example" | "optional" | "internal" | "test";
export interface EnvKeyDef {
  kind: EnvKind;
  /** Artifacts that read it (scopes for the binaries' templates and the build-check). */
  scopes: Scope[];
  /** optional: the default and what it does (the docs table); example: unused (see EXAMPLE_LAYOUT). */
  doc?: string;
  /** The comment a standalone binary's template carries (mcp-* scoped keys only). */
  binaryComment?: string;
  /** A deployment can't run without it (held: required ⊆ example). */
  required?: boolean;
}

export const ENV_KEYS: Record<string, EnvKeyDef> = {
  // --- example: the deployment's settings ---
  AUTH_REQUIRED: { kind: "example", scopes: ["hosted-app", "mcp-rpi", "mcp-drh"], binaryComment: "Universal auth gate. true = callers must present a valid token/session; false = dev/eval, no login required (calls run with the credentials configured in .env). Required by all three services." },
  AUTH_SECRET: { kind: "example", scopes: ["hosted-app"] },
  AZURE_OPENAI_RESOURCE_NAME: { kind: "example", scopes: ["hosted-app"] },
  AZURE_OPENAI_DEPLOYMENT_ID: { kind: "example", scopes: ["hosted-app"] },
  AZURE_OPENAI_API_KEY: { kind: "example", scopes: ["hosted-app"] },
  ANTHROPIC_API_KEY: { kind: "example", scopes: ["hosted-app"] },
  OPENAI_API_KEY: { kind: "example", scopes: ["hosted-app"] },
  RPI_INTEGRATION_API_URL: { kind: "example", scopes: ["hosted-app", "mcp-rpi"], required: true, binaryComment: "RPI Integration API root URL (no /api/v2 suffix — the server appends it). Required for any RPI tool call." },
  RPI_OAUTH_CLIENT_ID: { kind: "example", scopes: ["hosted-app", "mcp-rpi"], required: true, binaryComment: "OAuth2 client id for the RPI /connect/token password grant." },
  RPI_OAUTH_CLIENT_SECRET: { kind: "example", scopes: ["hosted-app", "mcp-rpi"], required: true, binaryComment: "OAuth2 client secret for the RPI /connect/token password grant." },
  RPI_DEFAULT_CLIENT_ID: { kind: "example", scopes: ["hosted-app", "mcp-rpi"], binaryComment: "RPI tenant id sent as the X-ClientID header (tool calls may override per-call)." },
  RPI_PIN_CLIENT_ID: { kind: "example", scopes: ["mcp-rpi"] },
  RPI_PROXY_USER: { kind: "example", scopes: ["hosted-app", "mcp-rpi"], binaryComment: "" },
  RPI_PROXY_PASS: { kind: "example", scopes: ["mcp-rpi"], binaryComment: "" },
  DRH_API_URL: { kind: "example", scopes: ["hosted-app", "mcp-drh"], binaryComment: "DR Hub OP-ServicesAPI root URL. Also the provisioning switch: unset = no DRH card on the landing page." },
  DRH_DEFAULT_CLIENT_ID: { kind: "example", scopes: ["mcp-drh"], binaryComment: "DRH tenant id sent as the X-ClientId header (per-call override allowed)." },
  DRH_DEFAULT_DATABASE_ID: { kind: "example", scopes: ["mcp-drh"], binaryComment: "The database the database tools use when a call names none. Required for those tools." },
  DRH_PROXY_USER: { kind: "example", scopes: ["mcp-drh"], binaryComment: "DRH service account — Keycloak signon fallback when no per-user token is present." },
  DRH_PROXY_PASS: { kind: "example", scopes: ["mcp-drh"], binaryComment: "DRH service-account password." },
  COMPOSE_PROJECT_NAME: { kind: "example", scopes: ["container"] },

  // --- optional: a default most deployments keep (docs/getting-started.md, "Optional settings") ---
  AZURE_OPENAI_API_VERSION: { kind: "optional", scopes: ["hosted-app"], doc: "`2024-10-01-preview` — the Azure OpenAI API version." },
  ANTHROPIC_MODEL: { kind: "optional", scopes: ["hosted-app"], doc: "`claude-sonnet-4-6` — the model when Anthropic is the provider." },
  OPENAI_MODEL: { kind: "optional", scopes: ["hosted-app"], doc: "`gpt-4o` — the model when OpenAI is the provider." },
  RPI_PROXY_ENABLED: { kind: "optional", scopes: ["mcp-rpi"], doc: "on when `RPI_PROXY_USER` and `RPI_PROXY_PASS` are both set — `false` ignores them.", binaryComment: "BYO native login — set RPI_PROXY_USER / RPI_PROXY_PASS to your OWN native RPI\naccount. Every call is then attributed to you (your RBAC, your audit trail).\nNative-RPI users (isExternal:false) get per-user attribution via their own\ncreds here. SSO-only users: use the OAuth/SSO path (AUTH_REQUIRED=true) instead\n— don't put SSO creds here. No native RPI login? Get one provisioned." },
  DRH_PROXY_ENABLED: { kind: "optional", scopes: ["mcp-drh"], doc: "on when `DRH_PROXY_USER` and `DRH_PROXY_PASS` are both set — `false` ignores them.", binaryComment: "Service-account (proxy) credentials — ONLY for unattended/automated runs (eval, CI).\nInteractive users leave these blank; your own login token is used instead.\nfalse force-disables the proxy user even if creds are set (else presence of user+pass enables it)." },
  RPI_URL_ALLOWLIST: { kind: "optional", scopes: ["hosted-app", "mcp-rpi"], doc: "empty (off) — comma-separated RPI host domains a user may pick at sign-in (\"Environment Location\").", binaryComment: "Comma-separated RPI host domains allowed for the per-request \"Environment Location\" (X-RPI-URL). Empty = that feature is off (only RPI_INTEGRATION_API_URL is used)." },
  RPI_AI_AGENT_REDIRECT_URL: { kind: "optional", scopes: ["hosted-app"], doc: "unset: the sign-in callback follows the request's origin — the SSO callback URL to pin (`<origin>/api/auth/callback/sso`) when the web app sits behind a proxy or a public host." },
  AUTH_URL: { kind: "optional", scopes: ["hosted-app"], doc: "the origin of `RPI_AI_AGENT_REDIRECT_URL` when that is set, else the request's origin — the web app's public origin for sign-in callbacks." },
  KEYCLOAK_SSO_ISSUER: { kind: "optional", scopes: ["hosted-app"], doc: "empty — the SSO issuer when RPI doesn't advertise one (SSO is discovered from RPI's login settings)." },
  KEYCLOAK_SSO_CLIENT_ID: { kind: "optional", scopes: ["hosted-app"], doc: "empty — the SSO client id, with `KEYCLOAK_SSO_ISSUER`." },
  INSTRUMENTATION_ENABLED: { kind: "optional", scopes: ["hosted-app"], doc: "`false` — `true` records per-call token and model counts to a local JSONL file." },
  INSTRUMENTATION_USER_ID: { kind: "optional", scopes: ["hosted-app"], doc: "empty — the user id written with instrumentation records when no signed-in user is known." },
  INSTRUMENTATION_SINK_PATH: { kind: "optional", scopes: ["hosted-app"], doc: "`instrumentation-events.jsonl` at the repo root — the instrumentation JSONL file." },
  DATABASE_URL: { kind: "optional", scopes: ["hosted-app"], doc: "empty (SQLite) — a Postgres connection URL instead." },
  DB_FILE_NAME: { kind: "optional", scopes: ["hosted-app"], doc: "`redpoint-ai.db` in apps/server — the SQLite file." },
  LOG_LEVEL: { kind: "optional", scopes: ["hosted-app"], doc: "`info` — the server's log level." },
  PORT: { kind: "optional", scopes: ["hosted-app"], doc: "`3000` — the orchestration server's port." },
  NEXT_PUBLIC_API_URL: { kind: "optional", scopes: ["hosted-app"], doc: "`http://localhost:3000` — where the web app reaches the orchestration server." },
  A2A_ENABLED: { kind: "optional", scopes: ["hosted-app"], doc: "`false` — `true` starts the A2A server (docs/api.md)." },
  A2A_PORT: { kind: "optional", scopes: ["hosted-app"], doc: "`4100` — the A2A server's port." },
  A2A_WORKSPACE_ID: { kind: "optional", scopes: ["hosted-app"], doc: "none — the workspace A2A requests run in (required when `A2A_ENABLED=true`)." },
  A2A_AUTH_MODE: { kind: "optional", scopes: ["hosted-app"], doc: "none — how A2A callers authenticate (required when `A2A_ENABLED=true`; docs/api.md)." },
  A2A_BEARER_TOKEN: { kind: "optional", scopes: ["hosted-app"], doc: "none — the shared token A2A callers present, for the token mode." },
  OIDC_ISSUER: { kind: "optional", scopes: ["hosted-app"], doc: "none — the issuer for the server's OIDC bearer-token check." },
  OIDC_AUDIENCE: { kind: "optional", scopes: ["hosted-app"], doc: "none — the audience for the OIDC bearer-token check." },
  OIDC_JWKS_URI: { kind: "optional", scopes: ["hosted-app"], doc: "none — the JWKS URL for the OIDC bearer-token check." },
  RPI_MCP_HTTP_PORT: { kind: "optional", scopes: ["mcp-rpi"], doc: "`3002` — the RPI MCP server's port." },
  DRH_MCP_HTTP_PORT: { kind: "optional", scopes: ["mcp-drh"], doc: "`3003` — the DRH MCP server's port." },
  DRH_PIN_CLIENT_ID: { kind: "optional", scopes: ["mcp-drh"], doc: "`false` — `true` pins the DRH MCP server to `DRH_DEFAULT_CLIENT_ID`." },
  RPI_MCP_PUBLIC_URL: { kind: "optional", scopes: ["mcp-rpi"], doc: "the request's origin — the RPI MCP server's public URL when it differs." },
  DRH_CORS_ORIGINS: { kind: "optional", scopes: ["mcp-drh"], doc: "`http://localhost:3000,http://localhost:3001` — web origins allowed to call the DRH MCP server." },
  DRH_TOKEN_TTL_SECONDS: { kind: "optional", scopes: ["mcp-drh"], doc: "`300` — how long the DRH login's token is reused when DRH doesn't say." },
  DRH_TENANT_SCOPE: { kind: "optional", scopes: ["mcp-drh"], doc: "`pinned` — `per-call` lets a call made with the caller's token name another DRH tenant, for DRH to authorize." },
  RPI_WRITE_TOOLS_ENABLED: { kind: "optional", scopes: ["mcp-rpi"], doc: "`false` (read-only) — `true` offers the audience and selection-rule authoring tools; each runs as the caller and RPI authorizes it." },
  RPI_MCP_ENTRA_APP_ID: { kind: "optional", scopes: ["mcp-rpi"], doc: "empty (off) — for token mode on an Entra-backed RPI: the RPI MCP server's own app registration (On-Behalf-Of)." },
  RPI_MCP_ENTRA_CREDENTIAL: { kind: "optional", scopes: ["mcp-rpi"], doc: "empty — with `RPI_MCP_ENTRA_APP_ID`: that app's credential, `workloadIdentity` \\| `certificate` \\| `secret`." },
  RPI_MCP_ENTRA_CLIENT_SECRET: { kind: "optional", scopes: ["mcp-rpi"], doc: "empty — the app's client secret, for `RPI_MCP_ENTRA_CREDENTIAL=secret` (or `RPI_MCP_ENTRA_CLIENT_SECRET_FILE`)." },
  RPI_MCP_ENTRA_CLIENT_SECRET_FILE: { kind: "optional", scopes: ["mcp-rpi"], doc: "empty — a file holding the app's client secret." },
  RPI_MCP_ENTRA_CLIENT_CERTIFICATE_FILE: { kind: "optional", scopes: ["mcp-rpi"], doc: "empty — a PEM file with the app's certificate and key, for `RPI_MCP_ENTRA_CREDENTIAL=certificate`." },
  AZURE_CLIENT_ID: { kind: "optional", scopes: ["mcp-rpi"], doc: "injected by AKS workload identity — must be `RPI_MCP_ENTRA_APP_ID`, for `RPI_MCP_ENTRA_CREDENTIAL=workloadIdentity`." },
  AZURE_TENANT_ID: { kind: "optional", scopes: ["mcp-rpi"], doc: "injected by AKS workload identity — RPI's Entra tenant." },
  AZURE_FEDERATED_TOKEN_FILE: { kind: "optional", scopes: ["mcp-rpi"], doc: "injected by AKS workload identity — the federated token file." },
  RPI_OPENAPI_SPEC: { kind: "optional", scopes: ["mcp-rpi"], doc: "`<RPI_INTEGRATION_API_URL>/swagger/v1/swagger.json` — the spec the RPI type/tool generators read (development)." },
  DRH_OPENAPI_SPEC: { kind: "optional", scopes: ["mcp-drh"], doc: "the committed spec — the spec the DRH type generator reads (development)." },

  // --- internal: set by our own containers / tooling, or not a user setting ---
  SEED_RPI_MCP_URL: { kind: "internal", scopes: [] },
  DRH_MCP_URL: { kind: "internal", scopes: [] },
  MCP_HTTP_URL: { kind: "internal", scopes: [] },
  NODE_ENV: { kind: "internal", scopes: [] },
  PATH: { kind: "internal", scopes: [] },
  HOME: { kind: "internal", scopes: [] },
  GOOGLE_GENERATIVE_AI_API_KEY: { kind: "internal", scopes: [] },
  GOOGLE_API_KEY: { kind: "internal", scopes: [] },

  // --- test: read only by tests ---
  PROVIDER_TEST_KEY: { kind: "test", scopes: [] },
  EVAL_COUNT_RULE_NAME: { kind: "test", scopes: [] }, // the routing eval's count fixture, set on the command line
  RPI_LIVE_TESTS: { kind: "test", scopes: [] },
  TEST_KEY: { kind: "test", scopes: [] },
  AZURE_OPENAI_MODEL: { kind: "test", scopes: [] }, // a test holds that the seed ignores it (the Azure model is the pin)
};

/**
 * The root .env.example (and the bundle's), block by block: a comment, then its keys.
 * `value` overrides EXAMPLE_VALUES for this file; `commented` renders `# KEY=`.
 */
export const EXAMPLE_LAYOUT: ReadonlyArray<{ comment: string[]; keys: ReadonlyArray<{ key: string; value?: string; commented?: boolean }> }> = [
  { comment: ["true = every user signs in (native RPI login, or SSO when RPI offers it); false = local dev, no sign-in (calls run as the *_PROXY_* logins below). Default true."], keys: [{ key: "AUTH_REQUIRED" }] },
  { comment: ["Session signing secret, required when AUTH_REQUIRED=true. Generate: openssl rand -base64 32"], keys: [{ key: "AUTH_SECRET" }] },
  {
    comment: ["The model: Azure OpenAI. AZURE_OPENAI_DEPLOYMENT_ID is a deployment of gpt-6-luna (version 2026-09-22); the server checks it at startup."],
    keys: [{ key: "AZURE_OPENAI_RESOURCE_NAME" }, { key: "AZURE_OPENAI_DEPLOYMENT_ID", value: "your-deployment" }, { key: "AZURE_OPENAI_API_KEY" }],
  },
  {
    comment: ["Or instead of Azure (the first key set wins: Azure, then Anthropic, then OpenAI):"],
    keys: [{ key: "ANTHROPIC_API_KEY", commented: true }, { key: "OPENAI_API_KEY", commented: true }],
  },
  {
    comment: ["Redpoint Interaction (RPI): the Integration API root (no /api/v2), its OAuth2 client, your tenant id"],
    keys: [{ key: "RPI_INTEGRATION_API_URL" }, { key: "RPI_OAUTH_CLIENT_ID" }, { key: "RPI_OAUTH_CLIENT_SECRET" }, { key: "RPI_DEFAULT_CLIENT_ID" }],
  },
  {
    comment: ["false = users pick their RPI tenant (the active tenant); true = the RPI MCP server serves only RPI_DEFAULT_CLIENT_ID. With AUTH_REQUIRED=true it must be set"],
    keys: [{ key: "RPI_PIN_CLIENT_ID" }],
  },
  { comment: ["Your own native RPI login, used only when AUTH_REQUIRED=false"], keys: [{ key: "RPI_PROXY_USER" }, { key: "RPI_PROXY_PASS" }] },
  {
    comment: ["Data Readiness Hub (DRH): leave DRH_API_URL empty for an RPI-only install"],
    keys: [{ key: "DRH_API_URL", value: "" }, { key: "DRH_DEFAULT_CLIENT_ID" }, { key: "DRH_DEFAULT_DATABASE_ID" }],
  },
  { comment: ["A shared DRH login: every user reaches DRH as this account (the app doesn't pass a user's sign-in to DRH)"], keys: [{ key: "DRH_PROXY_USER" }, { key: "DRH_PROXY_PASS" }] },
  { comment: ["The Docker bundle's project name"], keys: [{ key: "COMPOSE_PROJECT_NAME" }] },
];

/** Render the committed root `.env.example` (the bundle's is the same file) from EXAMPLE_LAYOUT. Secrets are always empty. */
export function renderMinimalExample(): string {
  const header = [
    "# RedpointAI — the settings a deployment sets. Copy to .env and fill in.",
    '# Everything else has a default: docs/getting-started.md, "Optional settings".',
    "# Generated from scripts/env-scopes.ts (bun run gen:env).",
  ].join("\n");
  const body = EXAMPLE_LAYOUT.map((b) => {
    const lines = b.comment.map((c) => `# ${c}`);
    for (const k of b.keys) {
      const value = SECRET_KEYS.has(k.key) ? "" : (k.value ?? exampleValue(k.key));
      lines.push(`${k.commented ? "# " : ""}${k.key}=${value}`);
    }
    return lines.join("\n");
  }).join("\n\n");
  return `${header}\n\n${body}\n`;
}

/** The keys the build-check scopes from: every example / optional key with a scope. */
export function tableVars(): EnvVarDef[] {
  return Object.entries(ENV_KEYS)
    .filter(([, d]) => (d.kind === "example" || d.kind === "optional") && d.scopes.length > 0)
    .map(([key, d], i) => ({ key, scopes: d.scopes, comment: d.binaryComment ?? "", rawValue: "", lineNo: i + 1, secret: SECRET_KEYS.has(key) }));
}

/** The order the binaries' templates list their keys in. */
const BINARY_KEY_ORDER = [
  "AUTH_REQUIRED", "RPI_INTEGRATION_API_URL", "RPI_OAUTH_CLIENT_ID", "RPI_OAUTH_CLIENT_SECRET", "RPI_DEFAULT_CLIENT_ID",
  "RPI_URL_ALLOWLIST", "RPI_PROXY_ENABLED", "RPI_PROXY_USER", "RPI_PROXY_PASS",
  "DRH_API_URL", "DRH_DEFAULT_CLIENT_ID", "DRH_DEFAULT_DATABASE_ID", "DRH_PROXY_ENABLED", "DRH_PROXY_USER", "DRH_PROXY_PASS",
];

/** The keys a standalone binary's template carries: those with a `binaryComment`, in BINARY_KEY_ORDER. */
export function binaryVars(): EnvVarDef[] {
  const withComment = tableVars().filter((v) => ENV_KEYS[v.key]!.binaryComment !== undefined);
  const rank = (k: string) => (BINARY_KEY_ORDER.indexOf(k) + 1 || 999);
  return withComment.sort((a, b) => rank(a.key) - rank(b.key));
}

/** The table's holds: every code-read key is classified; required ⊆ example; every example / optional key is read (or compose-consumed). */
export function classificationProblems(codeReadKeys: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  for (const k of [...codeReadKeys].sort()) if (!(k in ENV_KEYS)) problems.push(`${k} is read by the code but not classified in ENV_KEYS`);
  for (const [k, d] of Object.entries(ENV_KEYS)) {
    if (d.required && d.kind !== "example") problems.push(`${k} is required but not in the example`);
    if ((d.kind === "example" || d.kind === "optional") && !codeReadKeys.has(k) && !CONTAINER_CONSUMED_KEYS.has(k)) problems.push(`${k} is classified ${d.kind} but no code reads it`);
    if (d.kind === "optional" && !d.doc) problems.push(`${k} is optional but has no docs line`);
  }
  const inLayout = EXAMPLE_LAYOUT.flatMap((b) => b.keys.map((k) => k.key));
  const exampleKeys = Object.entries(ENV_KEYS).filter(([, d]) => d.kind === "example").map(([k]) => k);
  if ([...inLayout].sort().join() !== [...exampleKeys].sort().join()) problems.push("EXAMPLE_LAYOUT's keys are not exactly the example keys");
  return problems;
}

/** The docs table's rows, rendered from the optional keys (docs/getting-started.md holds them). */
export function optionalSettingsRows(): string[] {
  return Object.entries(ENV_KEYS)
    .filter(([, d]) => d.kind === "optional")
    .map(([k, d]) => `| \`${k}\` | ${d.doc} |`);
}

export interface EnvVarDef {
  key: string;
  scopes: Scope[];
  /** One-line purpose comment (from the preceding `#` line or inline `# …`). */
  comment: string;
  /** Real value as read from the source — used ONLY for parity/leak checks, never rendered. */
  rawValue: string;
  lineNo: number;
  secret: boolean;
}

export interface ParseResult {
  vars: EnvVarDef[];
  errors: string[];
}

const KV_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const SCOPE_RE = /^#@scope:\s*(.*)$/;

/**
 * Parse scope-tagged env text. A `#@scope:` line sets the active scope list for
 * every var line that follows, until the next `#@scope:`. A var line with no
 * active scope is an ORPHAN error. Unknown scope names are errors. A preceding
 * plain `#` comment line (or an inline `# …`) becomes the var's comment.
 */
export function parseScopedEnv(text: string): ParseResult {
  const vars: EnvVarDef[] = [];
  const errors: string[] = [];
  let active: Scope[] | null = null;
  // Consecutive preceding `#` lines accumulate into one multi-line comment, so a
  // block note (e.g. the proxy "do I need this?" note) attaches to the var it
  // precedes and propagates to every rendered output.
  let pendingComments: string[] = [];
  const lines = text.split(/\r?\n/);

  lines.forEach((line, i) => {
    const lineNo = i + 1;
    const scopeM = line.match(SCOPE_RE);
    if (scopeM) {
      const names = scopeM[1].split(",").map((s) => s.trim()).filter(Boolean);
      const bad = names.filter((n) => !ALLOWED_SCOPES.includes(n as Scope));
      if (names.length === 0) errors.push(`line ${lineNo}: empty #@scope tag`);
      if (bad.length) errors.push(`line ${lineNo}: unknown scope(s): ${bad.join(", ")}`);
      active = names.filter((n) => ALLOWED_SCOPES.includes(n as Scope)) as Scope[];
      pendingComments = [];
      return;
    }
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) {
      // Accumulate consecutive comment lines into the next var's (multi-line) comment.
      pendingComments.push(trimmed.replace(/^#+\s?/, ""));
      return;
    }
    if (trimmed === "") {
      pendingComments = [];
      return;
    }
    const kv = line.match(KV_RE);
    if (!kv) return; // not a var line (defensive)
    const key = kv[1];
    let rest = kv[2];
    let inlineComment = "";
    const hashIdx = rest.indexOf(" #");
    if (hashIdx >= 0) {
      inlineComment = rest.slice(hashIdx + 2).trim();
      rest = rest.slice(0, hashIdx);
    }
    const comment = inlineComment || pendingComments.join("\n");
    pendingComments = [];
    if (active === null) {
      errors.push(`line ${lineNo}: var ${key} has no #@scope: block (orphan/untagged)`);
    }
    vars.push({
      key,
      scopes: active ?? [],
      comment,
      rawValue: rest.trim(),
      lineNo,
      secret: SECRET_KEYS.has(key),
    });
  });

  return { vars, errors };
}

/** The example (never-real) value a var renders with in any output. */
export function exampleValue(key: string): string {
  return EXAMPLE_VALUES[key] ?? "";
}

/** Commented alt-provider placeholders preserved verbatim in the generated root .env.example. */
export const ALT_PROVIDER_BLOCK = `# --- Alternative LLM providers (placeholders — the seed picks by key presence: Azure -> Anthropic -> OpenAI) ---
# Provider and model come from this file; the seed rewrites each workspace on every boot.
# ANTHROPIC_API_KEY=sk-ant-...          # ANTHROPIC_MODEL overrides the model (default claude-sonnet-4-6)
# OPENAI_API_KEY=sk-...                 # OPENAI_MODEL overrides the model (default gpt-4o)
# GOOGLE_GENERATIVE_AI_API_KEY=...      # wired in the provider factory but NOT env-selectable`;

const SECRET_MARKER = "  (secret — leave empty here)";

function renderVar(v: EnvVarDef, override?: { value: string; comment: string }): string {
  const lines: string[] = [];
  // Idempotent: strip any prior marker so re-rendering an already-rendered
  // template (binary templates are derived from the rendered .env.example)
  // never doubles it. Multi-line comments render one `#` line each; the secret
  // marker goes on the LAST line only.
  const comment = (override?.comment ?? v.comment).replace(/\s*\(secret — leave empty here\)/g, "").trimEnd();
  if (comment) {
    const cl = comment.split("\n");
    cl.forEach((ln, i) => {
      const last = i === cl.length - 1;
      lines.push(`# ${ln}${last && v.secret ? SECRET_MARKER : ""}`);
    });
  }
  lines.push(`${v.key}=${override?.value ?? exampleValue(v.key)}`);
  return lines.join("\n");
}

/**
 * Render the committed root `.env.example`: every var, grouped by its scope
 * block, comments preserved, secret values empty, hosts genericized, plus the
 * commented alt-provider block. Secret values are ALWAYS empty by construction.
 */
export function renderEnvExample(vars: EnvVarDef[]): string {
  const header = `# RedpointAI — environment template (generated from the tamed root .env by scripts/env-scopes.ts)
# Copy to .env and fill in your values. Secrets are 🔑 (shown empty here).
# #@scope: tags declare which artifact each block belongs to (hosted-app / mcp-rpi / mcp-drh / container).
# Regenerate with: bun run gen:env
`;
  // Group by identical scope-tag signature, preserving first-seen order.
  const blocks: { sig: string; scopes: Scope[]; vars: EnvVarDef[] }[] = [];
  for (const v of vars) {
    const sig = v.scopes.join(",");
    let b = blocks.find((x) => x.sig === sig);
    if (!b) {
      b = { sig, scopes: v.scopes, vars: [] };
      blocks.push(b);
    }
    b.vars.push(v);
  }
  const body = blocks
    .map((b) => `#@scope: ${b.scopes.join(", ")}\n${b.vars.map((v) => renderVar(v)).join("\n\n")}`)
    .join("\n\n");
  return `${header}\n${body}\n\n${ALT_PROVIDER_BLOCK}\n`;
}

/** Vars belonging to a given scope (multi-scope vars match each of their scopes). */
export function sliceForScope(vars: EnvVarDef[], scope: Scope): EnvVarDef[] {
  return vars.filter((v) => v.scopes.includes(scope));
}

/**
 * Render a per-binary scoped `.env.example` (bundled in the zip). Only the given
 * scope's vars, secrets empty, BINARY_OVERRIDES applied. Cross-scope keys are
 * absent by construction.
 */
export function renderBinaryTemplate(vars: EnvVarDef[], scope: Scope, title: string): string {
  const slice = sliceForScope(vars, scope);
  const header = `# ${title} — standalone distribution
# Copy this file to \`.env\` in the same folder as the binary, then fill in your values.
# This template carries ONLY the keys this server uses (least privilege); secrets are empty.
`;
  const overrides = BINARY_OVERRIDES[scope] ?? {};
  return `${header}\n${slice.map((v) => renderVar(v, overrides[v.key])).join("\n\n")}\n`;
}

// ---------------------------------------------------------------------------
// Build-check — pure logic, unit-testable. The CLI injects codeReads (grep).
// ---------------------------------------------------------------------------

export interface BuildCheckInput {
  /** Parsed scope source (root .env or committed .env.example). */
  vars: EnvVarDef[];
  parseErrors: string[];
  /** Rendered committed/shipped artifacts to scan for leaked secret values, keyed by name. */
  artifacts: Record<string, string>;
  /** Per-scope set of keys actually read by that artifact's code (from grep). Optional. */
  codeReads?: Partial<Record<Scope, Set<string>>>;
  /** The full superset key set expected (for union==superset). Defaults to vars' keys. */
  supersetKeys?: Set<string>;
  /**
   * Real SENSITIVE values from the gitignored vault (secrets, hosts, GUIDs,
   * emails) — injected at check-time by the CLI, never hardcoded in committed
   * source. The hard gate: none of these may appear ANYWHERE in a public
   * artifact. Safe literals (true/false/gpt-4.1/…) are excluded by the CLI.
   */
  sensitiveValues?: Set<string>;
}

export interface BuildCheckResult {
  errors: string[];
  warnings: string[];
}

/** A value that looks like a real secret (non-empty, not a known-safe placeholder). */
function looksLikeRealSecretValue(v: string): boolean {
  const t = v.trim();
  if (t === "") return false;
  return true; // any non-empty value for a SECRET key in an output is a leak
}

export function runBuildCheck(input: BuildCheckInput): BuildCheckResult {
  const errors: string[] = [...input.parseErrors];
  const warnings: string[] = [];

  // 1. Every var is tagged (parseScopedEnv already emits orphan errors); also
  //    every var must resolve to >=1 known scope.
  for (const v of input.vars) {
    if (v.scopes.length === 0) {
      errors.push(`var ${v.key} belongs to no #@scope block (orphan)`);
    }
  }

  // 2. No real secret VALUE baked into any committed/shipped artifact.
  //    Parse each artifact and assert every SECRET_KEYS line is empty.
  for (const [name, text] of Object.entries(input.artifacts)) {
    const parsed = parseArtifactKV(text);
    for (const [key, val] of parsed) {
      if (SECRET_KEYS.has(key) && looksLikeRealSecretValue(val)) {
        errors.push(`artifact ${name}: secret ${key} carries a VALUE (must be empty) — leak`);
      }
    }
  }

  // 2b. HARD GATE (defense-in-depth): no real sensitive VALUE from the vault may
  //     appear anywhere in a public artifact — catches leaked secrets AND hosts /
  //     GUIDs / emails, even if a value slipped past the empty-secret check.
  if (input.sensitiveValues) {
    for (const [name, text] of Object.entries(input.artifacts)) {
      for (const val of input.sensitiveValues) {
        if (val && text.includes(val)) {
          errors.push(`artifact ${name}: contains a real sensitive value from the vault — leak (redacted)`);
          break; // one report per artifact; never echo the value
        }
      }
    }
  }

  // 3. No cross-scope KEYS in a binary artifact. Enforced by naming convention:
  //    an artifact named "mcp-rpi*" must contain no DRH_/AZURE_/AUTH_SECRET keys;
  //    "mcp-drh*" no RPI_/AZURE_/AUTH_SECRET keys.
  for (const [name, text] of Object.entries(input.artifacts)) {
    const keys = parseArtifactKV(text).map(([k]) => k);
    const scopeOfArtifact: Scope | null = name.includes("mcp-rpi")
      ? "mcp-rpi"
      : name.includes("mcp-drh")
        ? "mcp-drh"
        : null;
    if (!scopeOfArtifact) continue;
    const allowed = new Set(
      sliceForScope(input.vars, scopeOfArtifact).map((v) => v.key),
    );
    for (const k of keys) {
      if (!allowed.has(k)) {
        errors.push(`artifact ${name}: contains cross-scope key ${k} (not in ${scopeOfArtifact} scope)`);
      }
    }
  }

  // 4. Under-scoping warning: code in an artifact reads a var its scope doesn't
  //    include. Container-consumed keys are whitelisted (no app-code read).
  if (input.codeReads) {
    for (const scope of ALLOWED_SCOPES) {
      const reads = input.codeReads[scope];
      if (!reads) continue;
      const inScope = new Set(sliceForScope(input.vars, scope).map((v) => v.key));
      for (const key of reads) {
        if (CONTAINER_CONSUMED_KEYS.has(key)) continue;
        if (!inScope.has(key)) {
          warnings.push(`under-scoped: ${scope} code reads ${key} but it is not tagged for ${scope}`);
        }
      }
    }
  }

  // 5. Container-consumed keys must NOT be flagged as orphans just for lacking a
  //    code read — they carry the `container` scope. Assert they are tagged.
  for (const key of CONTAINER_CONSUMED_KEYS) {
    const v = input.vars.find((x) => x.key === key);
    if (v && !v.scopes.includes("container") && !v.scopes.includes("hosted-app")) {
      warnings.push(`container/compose key ${key} should carry a container (or hosted-app) scope`);
    }
  }

  // 6. Invariant: union of scoped slices == the full superset (nothing dropped/invented).
  const superset = input.supersetKeys ?? new Set(input.vars.map((v) => v.key));
  const union = new Set<string>();
  for (const scope of ALLOWED_SCOPES) {
    for (const v of sliceForScope(input.vars, scope)) union.add(v.key);
  }
  for (const k of superset) {
    if (!union.has(k)) errors.push(`invariant: ${k} is in the superset but no scope slice contains it`);
  }
  for (const k of union) {
    if (!superset.has(k)) errors.push(`invariant: ${k} appears in a scope slice but not the superset`);
  }

  return { errors, warnings };
}

/**
 * Guard the bundle docker-compose.yml against config drift: every key set in a
 * service `environment:` block must be either in the .env superset (interpolated
 * / matched by name) or a documented COMPOSE_OVERRIDE_KEYS value-override. A key
 * that is NEITHER is config hidden only in compose — the exact failure that let
 * AUTH_REQUIRED=false diverge the container from the auth=true source of truth.
 * Also fails if compose hardcodes a key that the superset owns but that is NOT a
 * sanctioned value-override (e.g. re-introducing AUTH_REQUIRED here).
 */
/**
 * Per-service value overrides the bundle compose may set (and only to this value). The DRH
 * MCP server runs on its own account in every mode: the app never passes a user's sign-in
 * to DRH (apps/server/src/mcp/client.ts sends the caller's token to the RPI connection
 * only), so a DRH server in token mode could serve no one.
 */
export const SERVICE_OVERRIDE_KEYS: Record<string, Record<string, { value: string; reason: string }>> = {
  "mcp-drh": {
    AUTH_REQUIRED: { value: "false", reason: "the DRH MCP server runs on its account in every mode (no per-user DRH identity)" },
  },
};

export function checkComposeEnv(
  composeText: string,
  supersetKeys: Set<string>,
): string[] {
  const errors: string[] = [];
  // Pull `- KEY=...` lines that sit under an `environment:` block. The bundle
  // compose lists them as `- KEY=value`; we only need the KEY.
  const entries: Array<{ service: string; key: string; value: string }> = [];
  let inEnv = false;
  let service = "";
  for (const line of composeText.split(/\r?\n/)) {
    const svc = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (svc) { service = svc[1]; inEnv = false; continue; }
    if (/^\s{4}environment:\s*$/.test(line)) { inEnv = true; continue; }
    // A new same-or-shallower key ends the environment block.
    if (inEnv && /^\s{4}\S/.test(line) && !/^\s{6,}-/.test(line)) inEnv = false;
    if (inEnv) {
      const m = line.match(/^\s+-\s+([A-Za-z_][A-Za-z0-9_]*)=([^#]*)/);
      if (m) entries.push({ service, key: m[1], value: m[2].trim() });
    }
  }
  for (const { service: svcName, key: k, value } of entries) {
    const perService = SERVICE_OVERRIDE_KEYS[svcName]?.[k];
    if (perService) {
      if (value !== perService.value) {
        errors.push(
          `docker-compose.yml: ${svcName} sets ${k}=${value}, but its sanctioned override is ${k}=${perService.value} (${perService.reason})`,
        );
      }
      continue;
    }
    const sanctioned =
      k in COMPOSE_OVERRIDE_KEYS ||
      CONTAINER_CONSUMED_KEYS.has(k) ||
      supersetKeys.has(k);
    if (!sanctioned) {
      errors.push(
        `docker-compose.yml: environment key ${k} is not in the .env superset nor a documented COMPOSE_OVERRIDE_KEYS override — config hidden only in compose`,
      );
    }
    // A superset key hardcoded in compose that isn't a sanctioned value-override
    // is drift (it silently diverges from .env). AUTH_REQUIRED is the canonical
    // example — it must come from .env (env_file), never be hardcoded here.
    if (supersetKeys.has(k) && !(k in COMPOSE_OVERRIDE_KEYS)) {
      errors.push(
        `docker-compose.yml: environment key ${k} is a superset key hardcoded in compose (not a sanctioned override) — it must come from .env via env_file, not be pinned here`,
      );
    }
  }
  return errors;
}

/** Minimal KEY=VALUE extractor for scanning an already-rendered artifact. */
export function parseArtifactKV(text: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t === "" || t.startsWith("#")) continue;
    const m = line.match(KV_RE);
    if (!m) continue;
    let val = m[2];
    const hashIdx = val.indexOf(" #");
    if (hashIdx >= 0) val = val.slice(0, hashIdx);
    out.push([m[1], val.trim()]);
  }
  return out;
}

/**
 * Extract the SENSITIVE real values from a raw root .env text — secrets plus
 * anything shaped like a host / GUID / email — so the build-check can assert none
 * leak into a public artifact. Safe literals (booleans, versions, model names,
 * the fixed compose identity) are excluded because they legitimately appear.
 */
export function sensitiveValuesFrom(rawEnvText: string): Set<string> {
  const out = new Set<string>();
  const SENSITIVE_SHAPE = /(^https?:\/\/)|([0-9a-f]{8}-[0-9a-f]{4})|(@)/i;
  // A real value that equals a known-safe generic (e.g. INSTRUMENTATION_USER_ID
  // already set to you@example.com) is NOT a leak — exclude the generics so the
  // gate doesn't false-positive on them appearing (legitimately) in outputs.
  const safeGenerics = new Set(Object.values(EXAMPLE_VALUES).filter(Boolean));
  for (const [key, val] of parseArtifactKV(rawEnvText)) {
    if (!val || safeGenerics.has(val)) continue;
    if (SECRET_KEYS.has(key) || SENSITIVE_SHAPE.test(val)) out.add(val);
  }
  return out;
}

// ---------------------------------------------------------------------------
// CLI — I/O + grep (impure). `gen` writes the committed root .env.example;
// `check` runs the build-check gate. The pure functions above are import-safe.
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const { readFileSync, writeFileSync, existsSync } = await import("fs");
  const { join } = await import("path");
  const { execSync } = await import("child_process");

  const repoRoot = join(import.meta.dir, "..");
  const rootEnv = join(repoRoot, ".env");
  const rootExample = join(repoRoot, ".env.example");
  const bundleExample = join(repoRoot, "packaging", "docker-bundle", ".env.example");
  const gettingStarted = join(repoRoot, "docs", "getting-started.md");

  // Scope SSOT: the key table (ENV_KEYS). The operator's root .env is read only for
  // its sensitive VALUES (the leak gate), never for structure.
  const parsed = { vars: tableVars(), errors: [] as string[] };

  const cmd = process.argv[2];

  if (cmd === "gen") {
    const text = renderMinimalExample();
    writeFileSync(rootExample, text);
    writeFileSync(bundleExample, text);
    console.log(`[env-scopes gen] wrote .env.example + packaging/docker-bundle/.env.example (${parseArtifactKV(text).length} keys, secrets empty)`);
    process.exit(0);
  }

  if (cmd === "check") {
    // Rendered public artifacts to scan: the committed root .env.example + the
    // two binary templates (rendered in-memory = exactly what ships in the zips).
    const artifacts: Record<string, string> = {
      ".env.example": existsSync(rootExample) ? readFileSync(rootExample, "utf8") : "",
      "packaging/docker-bundle/.env.example": existsSync(bundleExample) ? readFileSync(bundleExample, "utf8") : "",
      "mcp-rpi/.env.example": renderBinaryTemplate(binaryVars(), "mcp-rpi", "RPI MCP Server"),
      "mcp-drh/.env.example": renderBinaryTemplate(binaryVars(), "mcp-drh", "DRH MCP Server"),
    };

    // Sensitive vault values (only when the real root .env is present).
    const sensitiveValues = existsSync(rootEnv)
      ? sensitiveValuesFrom(readFileSync(rootEnv, "utf8"))
      : undefined;

    // Per-scope code reads (best-effort grep; container keys whitelisted).
    const SCOPE_DIRS: Record<string, string[]> = {
      "hosted-app": ["apps"],
      "mcp-rpi": ["packages/mcp-rpi"],
      "mcp-drh": ["packages/mcp-drh"],
    };
    const codeReads: Partial<Record<Scope, Set<string>>> = {};
    for (const [scope, dirs] of Object.entries(SCOPE_DIRS)) {
      const reads = new Set<string>();
      for (const v of parsed.vars) {
        for (const dir of dirs) {
          try {
            const hit = execSync(
              `grep -rlE "process\\.env\\.${v.key}\\b|env\\.${v.key}\\b" ${dir} --include=*.ts --include=*.tsx 2>/dev/null | grep -vE "node_modules|/dist/|/\\.next/|__tests__|/tests/|copy-dist-templates|\\.test\\." || true`,
              { cwd: repoRoot, encoding: "utf8" },
            ).trim();
            if (hit) { reads.add(v.key); break; }
          } catch { /* grep miss */ }
        }
      }
      codeReads[scope as Scope] = reads;
    }

    const result = runBuildCheck({
      vars: parsed.vars,
      parseErrors: parsed.errors,
      artifacts,
      codeReads,
      sensitiveValues,
    });

    // The committed examples are exactly the table's render (regenerate: bun run gen:env).
    const rendered = renderMinimalExample();
    for (const [name, text] of [[".env.example", artifacts[".env.example"]], ["packaging/docker-bundle/.env.example", artifacts["packaging/docker-bundle/.env.example"]]] as const) {
      if (text !== rendered) result.errors.push(`${name} is not the render of ENV_KEYS — run bun run gen:env`);
    }
    // Every key the code reads is classified; required ⊆ example ⊆ read.
    const allReads = new Set(
      execSync(
        `grep -rhoE "(process\\.env|Bun\\.env)(\\.[A-Z][A-Z0-9_]+|\\[\"[A-Z][A-Z0-9_]+\"\\])|env\\.[A-Z][A-Z0-9_]{2,}\\b" apps packages --include=*.ts --include=*.tsx --include=*.mjs --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.next || true`,
        { cwd: repoRoot, encoding: "utf8" },
      ).match(/[A-Z][A-Z0-9_]{2,}/g) ?? [],
    );
    result.errors.push(...classificationProblems(allReads));
    // Every optional key has its row in the docs' "Optional settings" table.
    const docs = existsSync(gettingStarted) ? readFileSync(gettingStarted, "utf8") : "";
    for (const row of optionalSettingsRows()) if (!docs.includes(row)) result.errors.push(`docs/getting-started.md lacks the Optional settings row: ${row.slice(0, 60)}…`);

    // Guard the bundle compose against config drift (keys hidden only in compose,
    // or superset keys hardcoded here instead of coming from .env via env_file).
    const composePath = join(repoRoot, "packaging", "docker-bundle", "docker-compose.yml");
    if (existsSync(composePath)) {
      const supersetKeys = new Set(parsed.vars.map((v) => v.key));
      const composeErrors = checkComposeEnv(readFileSync(composePath, "utf8"), supersetKeys);
      result.errors.push(...composeErrors);
    }

    for (const w of result.warnings) console.warn(`[env-scopes check] WARN ${w}`);
    if (result.errors.length) {
      console.error("[env-scopes check] FAIL:\n  " + result.errors.join("\n  "));
      process.exit(1);
    }
    console.log(`[env-scopes check] OK — ${Object.keys(ENV_KEYS).length} keys classified, examples = render, no secret/host leak, compose env matches superset+overrides`);
    process.exit(0);
  }

  console.error("usage: bun run scripts/env-scopes.ts <gen|check>");
  process.exit(2);
}
