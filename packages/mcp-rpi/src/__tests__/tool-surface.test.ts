/**
 * The exposed tool count is pinned (EXPOSED_TOOL_COUNT): the binary smoke asserts
 * it on the compiled binary, and this test holds the constant to the tools the
 * server actually registers and leaves enabled.
 */
import { afterAll, describe, it, expect } from "bun:test";
import { createRPIMcpServer } from "../server.js";
import { EXPOSED_TOOL_COUNT, EXPOSED_TOOL_COUNT_PINNED } from "../tool-surface.js";
import { ADMIN_TOOLS } from "../auth-scope.js";

// These tests assert the DEFAULT surface (write tools off): pin RPI_WRITE_TOOLS_ENABLED unset
// for this file, so a shell or CI that sets it can't change what they check.
const savedWriteFlag = process.env.RPI_WRITE_TOOLS_ENABLED;
delete process.env.RPI_WRITE_TOOLS_ENABLED;
afterAll(() => {
  if (savedWriteFlag !== undefined) process.env.RPI_WRITE_TOOLS_ENABLED = savedWriteFlag;
});


describe("the exposed tool surface", () => {
  it("the server lists exactly EXPOSED_TOOL_COUNT tools, with the write tools disabled", () => {
    const stubAuth = { proxyEnabled: false, getProxyToken: async () => "", validateToken: async () => false, getLoginSettings: async () => [] };
    const { server } = createRPIMcpServer({ integrationApiUrl: "http://localhost:9", defaultClientId: undefined } as never, stubAuth as never, null, null);
    const tools = Object.entries((server as unknown as { _registeredTools: Record<string, { enabled: boolean }> })._registeredTools);
    const enabled = tools.filter(([, t]) => t.enabled).map(([name]) => name);
    expect(enabled.length).toBe(EXPOSED_TOOL_COUNT);
    expect(enabled).not.toContain("create_folder");
    expect(tools.length).toBeGreaterThan(EXPOSED_TOOL_COUNT);
  });

  const stubAuth = { proxyEnabled: false, getProxyToken: async () => "", validateToken: async () => false, getLoginSettings: async () => [] };
  const enabledTools = () => {
    const { server } = createRPIMcpServer({ integrationApiUrl: "http://localhost:9", defaultClientId: "t-pinned" } as never, stubAuth as never, null, null);
    return Object.entries((server as unknown as { _registeredTools: Record<string, { enabled: boolean }> })._registeredTools)
      .filter(([, t]) => t.enabled)
      .map(([name]) => name);
  };
  const withPin = <T>(value: string | undefined, fn: () => T): T => {
    const saved = process.env.RPI_PIN_CLIENT_ID;
    if (value === undefined) delete process.env.RPI_PIN_CLIENT_ID;
    else process.env.RPI_PIN_CLIENT_ID = value;
    try {
      return fn();
    } finally {
      if (saved === undefined) delete process.env.RPI_PIN_CLIENT_ID;
      else process.env.RPI_PIN_CLIENT_ID = saved;
    }
  };
  it("PINNED: exactly EXPOSED_TOOL_COUNT_PINNED — every cross-tenant cluster read (ADMIN_TOOLS) gone, the tenant's own reads kept", () => {
    const pinned = withPin("true", enabledTools);
    const unpinned = withPin(undefined, enabledTools);
    expect(pinned.length).toBe(EXPOSED_TOOL_COUNT_PINNED);
    expect(unpinned.length).toBe(EXPOSED_TOOL_COUNT);
    // The difference is EXACTLY the enabled ADMIN_TOOLS — nothing else hidden.
    expect(unpinned.filter((n) => !pinned.includes(n)).sort()).toEqual(unpinned.filter((n) => ADMIN_TOOLS.has(n)).sort());
    for (const n of ADMIN_TOOLS) expect(pinned).not.toContain(n);
    // Kept: the caller's own tenants (the consumers' tenant gate lists through it) and the client-ops reads.
    expect(pinned).toContain("get_user_client_list");
    expect(pinned.length).toBe(EXPOSED_TOOL_COUNT - [...ADMIN_TOOLS].filter((n) => unpinned.includes(n)).length);
  });
  it("RPI_PIN_CLIENT_ID=false (explicitly multi-tenant) → the full surface", () => {
    expect(withPin("false", enabledTools).length).toBe(EXPOSED_TOOL_COUNT);
  });
});
