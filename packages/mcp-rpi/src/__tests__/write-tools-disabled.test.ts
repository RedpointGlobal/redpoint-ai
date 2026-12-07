/**
 * Write tools are accounted for, not missing: every tool that declares itself a write
 * (readOnlyHint: false) is REGISTERED in full and DISABLED at boot by the write-tool
 * sweep — absent from tools/list, refused on tools/call — unless named in
 * WRITE_TOOLS_ALLOWED — or, with RPI_WRITE_TOOLS_ENABLED=true, in WRITE_TOOLS_ENABLED_BY_FLAG
 * (write-flag-surface.test.ts covers the flag on). These tests run with the flag off.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { createRPIMcpServer, WRITE_TOOLS_ALLOWED, WRITE_TOOLS_ENABLED_BY_FLAG } from "../server.js";
import { EXPOSED_TOOL_COUNT } from "../tool-surface.js";

// These tests assert the DEFAULT surface (write tools off): pin RPI_WRITE_TOOLS_ENABLED unset
// for this file, so a shell or CI that sets it can't change what they check.
const savedWriteFlag = process.env.RPI_WRITE_TOOLS_ENABLED;
delete process.env.RPI_WRITE_TOOLS_ENABLED;
afterAll(() => {
  if (savedWriteFlag !== undefined) process.env.RPI_WRITE_TOOLS_ENABLED = savedWriteFlag;
});


type Registered = Record<string, { enabled: boolean; annotations?: { readOnlyHint?: boolean } }>;
function registeredTools(): Registered {
  const stubAuth = { proxyEnabled: false, getProxyToken: async () => "", validateToken: async () => false, getLoginSettings: async () => [] };
  const { server } = createRPIMcpServer({ integrationApiUrl: "http://localhost:9", defaultClientId: undefined } as never, stubAuth as never, null, null);
  return (server as unknown as { _registeredTools: Registered })._registeredTools;
}

/** The writes the RPI 7.9 API added, born disabled. */
const NEW_7_9_WRITES = ["update_seed_definition_attribute", "update_seed_definition_seed_group", "run_audience_snapshot"];

/** The writes no flag ungates (the 5 earlier ones + the 7.9 three). */
const ALWAYS_DISABLED = [
  "activate_interaction_workflow",
  "control_workflow_instance",
  "create_folder",
  "run_audience_test_workflow",
  "run_interaction_workflow",
  ...NEW_7_9_WRITES,
];
/** Every disabled write the server registers with RPI_WRITE_TOOLS_ENABLED off: those + the 19 authoring writes. */
const DISABLED_WRITES = [...ALWAYS_DISABLED, ...WRITE_TOOLS_ENABLED_BY_FLAG].sort();

describe("write tools: registered, and disabled unless allow-listed", () => {
  const tools = registeredTools();

  it("the 7.9 writes are registered as writes, disabled, and not allow-listed", () => {
    for (const name of NEW_7_9_WRITES) {
      expect([name, !!tools[name]]).toEqual([name, true]);
      expect([name, tools[name]!.annotations?.readOnlyHint]).toEqual([name, false]);
      expect([name, tools[name]!.enabled]).toEqual([name, false]);
      expect(WRITE_TOOLS_ALLOWED).not.toContain(name);
    }
  });

  it("exactly these writes are disabled; every write is either disabled or allow-listed", () => {
    const writes = Object.entries(tools).filter(([, t]) => t.annotations?.readOnlyHint === false);
    expect(writes.filter(([, t]) => !t.enabled).map(([n]) => n).sort()).toEqual(DISABLED_WRITES);
    for (const [name, t] of writes) expect([name, t.enabled]).toEqual([name, WRITE_TOOLS_ALLOWED.includes(name)]);
  });

  it(`${EXPOSED_TOOL_COUNT} enabled; registered = enabled + the disabled writes`, () => {
    const all = Object.values(tools);
    expect(all.filter((t) => t.enabled).length).toBe(EXPOSED_TOOL_COUNT);
    expect(all.length).toBe(EXPOSED_TOOL_COUNT + DISABLED_WRITES.length);
  });
});
