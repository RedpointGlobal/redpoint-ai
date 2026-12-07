/**
 * The number of tools the server lists (tools/list) with the full compiled-in
 * surface: every registered tool, less the write tools the server disables
 * (server.ts). The binary smoke (scripts/smoke-binary.ts) asserts exactly this
 * count, and src/__tests__/tool-surface.test.ts holds it to the registered tools,
 * so a registration regression fails both. A deliberate change to the surface
 * (a new or generated tool, a write tool allowed) updates it here.
 *
 * A running instance may list fewer: the runtime endpoint mask hides the tools
 * its own OpenAPI spec doesn't serve.
 */
// 7.245: 7.243's 197 + resolve_count_target (a READ tool). The 19 authoring writes are added only
// with RPI_WRITE_TOOLS_ENABLED=true (src/__tests__/write-flag-surface.test.ts).
export const EXPOSED_TOOL_COUNT = 198;

/**
 * The count a server PINNED to one tenant (RPI_PIN_CLIENT_ID — the hardened container
 * compiles it on) lists: EXPOSED_TOOL_COUNT less the cross-tenant cluster reads it
 * disables (server.ts disableCrossTenantTools — auth-scope.ts ADMIN_TOOLS). The hardened
 * container's smoke asserts it; src/__tests__/tool-surface.test.ts holds it to the server.
 */
export const EXPOSED_TOOL_COUNT_PINNED = 179;
