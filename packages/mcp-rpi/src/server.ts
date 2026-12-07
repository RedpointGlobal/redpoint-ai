import { writeToolsEnabled } from "./write-flag.js";
import { MCP_RPI_VERSION } from "./version.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RPIApiClient } from "./client/rpi-api.js";
import type { RPIAuthService } from "./client/rpi-auth.js";
import { registerAudienceTools } from "./tools/audiences.js";
import { registerAdminTools } from "./tools/admin.js";
import { registerAuthTools } from "./tools/auth.js";
import { registerClientTools } from "./tools/clients.js";
import { registerFileSystemTools } from "./tools/file-system.js";
import { registerFolderTools } from "./tools/folders.js";
import { registerInteractionTools } from "./tools/interactions.js";
import { registerSelectionRuleTools } from "./tools/selection-rules.js";
import { registerSeedAndSnapshotWriteTools } from "./tools/seed-and-snapshot-writes.js";
import type { OidcVerifier } from "./client/oidc-discovery.js";
import type { RPIServerConfig } from "./config.js";
import { installToolFilter } from "./tool-filter.js";
import { normalizeEndpoint } from "./endpoint-path.js";
import { registerGeneratedTools } from "./tools/generated/index.js";
import { ADMIN_TOOLS, initAuthScope } from "./auth-scope.js";
import { tenantPinned } from "./tenant-pin.js";

/**
 * The most array elements plus object members one tools/call `arguments` payload may
 * carry. Without a ceiling, a single request inside the body limit could exhaust memory
 * during validation (GHSA-46jr-4wx8-v453 / CVE-2026-111768); the SDK's check is opt-in.
 * Far above any real call (the largest, selection-rule criteria, run to hundreds) and
 * cheap: the count stops at the ceiling plus one.
 */
export const MAX_TOOL_INPUT_ELEMENTS = 10_000;

export function createRPIMcpServer(
  rpiConfig: RPIServerConfig,
  authService: RPIAuthService,
  oidcVerifier?: OidcVerifier | null,
  // The running instance's served endpoint-set (normalized), fetched once at boot.
  // null → fail-open: don't mask, the full compiled-in superset stays registered.
  instanceEndpoints?: Set<string> | null,
) {
  const server = new McpServer(
    {
      name: "rpi-mcp-server",
      version: MCP_RPI_VERSION,
    },
    { maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS },
  );

  const rpiClient = new RPIApiClient(
    rpiConfig.integrationApiUrl,
    authService,
    rpiConfig.defaultClientId,
  );

  // Wire the central per-tool auth-scoping decision (auth-scope.resolveToolAuth,
  // applied by every createToolRegistrar handler) to this instance's proxy-token
  // source. MUST precede tool registration below.
  initAuthScope(authService);

  // Register all tool domains rewritten against real RPI API paths.
  // Fictional-path domains (campaigns, content, profiles, channels, reporting,
  // realtime) were deleted; rebuild them on demand against verified endpoints.
  registerAudienceTools(server, rpiClient);
  registerAdminTools(server, rpiClient);
  registerAuthTools(server, rpiClient, authService, oidcVerifier);
  registerClientTools(server, rpiClient);
  registerFileSystemTools(server, rpiClient);
  registerFolderTools(server, rpiClient);
  registerInteractionTools(server, rpiClient);
  registerSelectionRuleTools(server, rpiClient);
  registerSeedAndSnapshotWriteTools(server, rpiClient);
  // Generated (spec-derived) read-only tools. Additive to the 47 above;
  // masked + write-gated by the same sweeps below.
  registerGeneratedTools(server, rpiClient);

  disableWriteTools(server);
  // Pinned to one tenant: the cluster-wide, all-tenants reads go too (they'd read
  // across tenants the server doesn't serve). Before the mask and installToolFilter.
  disableCrossTenantTools(server, tenantPinned());
  // Mask AFTER the write-gate and BEFORE installToolFilter: installToolFilter
  // snapshots per-category counts at install, so any disable must precede it.
  const maskedCount = disableUnservedTools(server, instanceEndpoints ?? null);
  installToolFilter(server);

  return { server, rpiClient, maskedCount };
}

// ---------------------------------------------------------------------------
// Write-tool enforcement — fail-closed by annotation; one env flag lets the curated writes through.
//
// The standalone MCP binaries expose the raw registered tool surface to any
// authenticated MCP client: no skills, no mcpToolFilter, so the orchestrator's
// read-only posture is bypassed entirely and an authenticated caller can invoke
// any registered tool. This sweep disables every tool that declares itself a
// write (annotations.readOnlyHint === false) so it is absent from tools/list AND
// rejected on tools/call by the SDK's CallTool handler
// (`if (!tool.enabled) throw McpError(InvalidParams, "Tool X disabled")`).
//
// RPI_WRITE_TOOLS_ENABLED (default off; only the exact value "true" turns it on) lets
// the curated authoring writes (WRITE_TOOLS_ENABLED_BY_FLAG) through this sweep. A write
// runs as the authenticated caller and RPI authorizes it, so the flag decides only
// whether a deployment offers writes — it can't grant a caller more than their own RPI
// login allows. Off, the listed surface is exactly the read surface.
//
// Fail-closed by annotation, NOT a name denylist — any write tool added later is
// gated automatically until it is named here: always-on in WRITE_TOOLS_ALLOWED, or
// behind the flag in WRITE_TOOLS_ENABLED_BY_FLAG. A write named in neither (e.g. the
// interaction/test-workflow activations, the seed and snapshot writes) stays disabled
// even with the flag on. The tool stays fully registered (schema/handler/description
// intact); this only ungates it.
//
// ACCEPTED RISK (not verified-safe): run_selection_rule_count / _waterfall DO
// start server-side jobs (POST /client/jobs/start/…); their RPI-internal effects
// aren't visible from this repo. They are kept because count/waterfall are a core
// rep workflow — accepted risk pending an SME verdict, NOT cleared.
export const WRITE_TOOLS_ALLOWED: readonly string[] = [
  "run_selection_rule_count",
  "run_selection_rule_waterfall",
];

/** The authoring writes RPI_WRITE_TOOLS_ENABLED=true lets through (each grounded in the RPI 7.9 spec). */
export const WRITE_TOOLS_ENABLED_BY_FLAG: readonly string[] = [
  // Selection rules
  "create_selection_rule",
  "create_entire_selection_rule",
  "update_selection_rule",
  "append_selection_rule_criterion",
  "delete_selection_rule",
  // Audiences
  "create_audience",
  "create_entire_audience",
  "add_audience_filter",
  "add_audience_multi_filter",
  "add_audience_suppression",
  "add_audience_split",
  "add_audience_split_outputs",
  "update_audience_split_output",
  "remove_audience_split_output",
  "replace_audience_filter",
  "edit_audience_suppressions",
  "remove_audience_block",
  "run_audience_count",
  "delete_audience",
];

export { writeToolsEnabled } from "./write-flag.js";

/**
 * Pinned to one tenant (../tenant-pin.ts): disable the cluster-wide, all-tenants reads —
 * exactly auth-scope.ts ADMIN_TOOLS (the client directory, cluster users / plugins / logs /
 * system tasks / auxiliary databases, cluster health). Gone from tools/list AND refused
 * on tools/call (the SDK rejects a disabled tool). The pinned tenant's own reads (the
 * client-ops category) and get_user_client_list stay. Unpinned: nothing changes.
 * Returns the names disabled.
 */
export function disableCrossTenantTools(server: McpServer, pinned: boolean): string[] {
  if (!pinned) return [];
  const registered = (server as unknown as { _registeredTools: Record<string, { enabled: boolean; disable: () => void }> })._registeredTools;
  const disabled: string[] = [];
  for (const [name, tool] of Object.entries(registered)) {
    if (ADMIN_TOOLS.has(name) && tool.enabled) {
      tool.disable();
      disabled.push(name);
    }
  }
  console.error(`[mcp-rpi] tenant pin: disabled ${disabled.length} cross-tenant cluster tool(s)` + (disabled.length ? `: ${disabled.sort().join(", ")}` : ""));
  return disabled;
}

function disableWriteTools(server: McpServer): void {
  const registered = (
    server as unknown as {
      _registeredTools: Record<
        string,
        { annotations?: { readOnlyHint?: boolean }; disable: () => void }
      >;
    }
  )._registeredTools;

  const allowed = writeToolsEnabled() ? [...WRITE_TOOLS_ALLOWED, ...WRITE_TOOLS_ENABLED_BY_FLAG] : WRITE_TOOLS_ALLOWED;
  const disabled: string[] = [];
  for (const [name, tool] of Object.entries(registered)) {
    if (
      tool.annotations?.readOnlyHint === false &&
      !allowed.includes(name)
    ) {
      tool.disable();
      disabled.push(name);
    }
  }

  // console.error (never console.log) — stdout is the stdio MCP transport.
  console.error(
    `[mcp-rpi] write-tool enforcement: disabled ${disabled.length} write tool(s)` +
      (disabled.length ? `: ${disabled.sort().join(", ")}` : ""),
  );
}

// ---------------------------------------------------------------------------
// Runtime endpoint mask — superset-at-build / mask-at-runtime.
//
// The server ships a curated GET-tool superset compiled in. At boot the host
// fetches the RUNNING instance's OpenAPI spec (fetchInstanceSpec) and passes
// the served, normalized endpoint-set in here; this disables any tool whose
// declared endpoint(s) the instance doesn't serve, so an older/newer instance
// only ever sees tools it can actually satisfy. One artifact fits every instance.
//
// Fail-open: instanceEndpoints === null (spec unreachable) → no-op, full superset
// stays (the caller surfaces maskStatus:"unreachable"). Cheap no-op on an empty
// diff (customer built against their own instance → nothing to hide). A tool with
// no _meta.endpoints is KEPT (can't diff). Shares the ONE normalizer with the
// build-time stamps so both layers agree on what "exists" means.
export function disableUnservedTools(
  server: McpServer,
  instanceEndpoints: Set<string> | null,
): number {
  if (instanceEndpoints === null) return 0;

  const registered = (
    server as unknown as {
      _registeredTools: Record<
        string,
        {
          enabled: boolean;
          _meta?: { endpoints?: string[] };
          disable: () => void;
        }
      >;
    }
  )._registeredTools;

  const disabled: string[] = [];
  for (const [name, tool] of Object.entries(registered)) {
    if (!tool.enabled) continue; // already gated (write-tool sweep) — skip
    const endpoints = tool._meta?.endpoints;
    if (!endpoints || endpoints.length === 0) continue; // no declaration → keep
    const anyServed = endpoints.some((e) =>
      instanceEndpoints.has(normalizeEndpoint(e)),
    );
    if (!anyServed) {
      tool.disable();
      disabled.push(name);
    }
  }

  console.error(
    `[mcp-rpi] endpoint mask: disabled ${disabled.length} tool(s) not served by the instance` +
      (disabled.length ? `: ${disabled.sort().join(", ")}` : ""),
  );
  return disabled.length;
}
