/**
 * RPI_WRITE_TOOLS_ENABLED (server.ts): off by default, the listed surface is EXACTLY the 7.243
 * read surface (fixtures/surface-7.243.json — the enabled tools captured from the untouched
 * 7.243 build) + 7.245's one new READ tool, resolve_count_target. Only the exact value "true" turns it on; then the curated authoring writes
 * (WRITE_TOOLS_ENABLED_BY_FLAG) are added and nothing else — a write named in neither list
 * (the interaction/test-workflow activations, the seed and snapshot writes) stays disabled.
 */
import { describe, expect, it } from "bun:test";
import { createRPIMcpServer, WRITE_TOOLS_ALLOWED, WRITE_TOOLS_ENABLED_BY_FLAG, writeToolsEnabled } from "../server.js";
import golden7243 from "./fixtures/surface-7.243.json";

/** 7.245's read surface: 7.243's + the one new READ tool (in the surface whatever the flag). */
const NEW_READ_TOOLS = ["resolve_count_target"];
const golden = { enabled: [...golden7243.enabled, ...NEW_READ_TOOLS].sort() };

type Registered = Record<string, { enabled: boolean; annotations?: { readOnlyHint?: boolean } }>;
const stubAuth = { proxyEnabled: false, getProxyToken: async () => "", validateToken: async () => false, getLoginSettings: async () => [] };

function registered(flag: string | undefined): Registered {
  const saved = process.env.RPI_WRITE_TOOLS_ENABLED;
  if (flag === undefined) delete process.env.RPI_WRITE_TOOLS_ENABLED;
  else process.env.RPI_WRITE_TOOLS_ENABLED = flag;
  try {
    const { server } = createRPIMcpServer({ integrationApiUrl: "http://localhost:9", defaultClientId: undefined } as never, stubAuth as never, null, null);
    return (server as unknown as { _registeredTools: Registered })._registeredTools;
  } finally {
    if (saved === undefined) delete process.env.RPI_WRITE_TOOLS_ENABLED;
    else process.env.RPI_WRITE_TOOLS_ENABLED = saved;
  }
}
const enabled = (r: Registered) => Object.entries(r).filter(([, t]) => t.enabled).map(([n]) => n).sort();

describe("RPI_WRITE_TOOLS_ENABLED — flag OFF: the surface is exactly 7.243's + resolve_count_target", () => {
  for (const flag of [undefined, "", "false", "1", "yes", "TRUE", "True", " true"]) {
    it(`flag ${JSON.stringify(flag)} → the enabled tools are exactly 7.243's + resolve_count_target (${golden.enabled.length})`, () => {
      expect(enabled(registered(flag))).toEqual(golden.enabled);
    });
  }
  it("only the exact value \"true\" enables", () => {
    expect([undefined, "", "false", "1", "yes", "TRUE", " true", "true "].map((v) => writeToolsEnabled({ RPI_WRITE_TOOLS_ENABLED: v }))).toEqual(Array(8).fill(false));
    expect(writeToolsEnabled({ RPI_WRITE_TOOLS_ENABLED: "true" })).toBe(true);
  });
});

describe("RPI_WRITE_TOOLS_ENABLED=true — the curated writes are added, and nothing else", () => {
  const off = registered(undefined);
  const on = registered("true");
  it("every curated write is a registered write tool (annotated readOnlyHint:false), disabled with the flag off", () => {
    for (const name of WRITE_TOOLS_ENABLED_BY_FLAG) {
      expect({ name, registered: !!on[name], write: on[name]?.annotations?.readOnlyHint === false, offEnabled: off[name]?.enabled }).toEqual({
        name,
        registered: true,
        write: true,
        offEnabled: false,
      });
    }
  });
  it("the 7.243 fixture is the untouched capture (197) and resolve_count_target was not in it", () => {
    expect(golden7243.enabled.length).toBe(197);
    expect(golden7243.enabled).not.toContain("resolve_count_target");
  });
  it("flag on = 7.243's surface + resolve_count_target + exactly the curated writes", () => {
    expect(enabled(on)).toEqual([...golden.enabled, ...WRITE_TOOLS_ENABLED_BY_FLAG].sort());
  });
  it("a write named in neither list stays disabled with the flag on (e.g. interaction/test-workflow activations, seed + snapshot writes)", () => {
    const stillOff = Object.entries(on)
      .filter(([n, t]) => t.annotations?.readOnlyHint === false && !WRITE_TOOLS_ALLOWED.includes(n) && !WRITE_TOOLS_ENABLED_BY_FLAG.includes(n))
      .map(([n, t]) => [n, t.enabled]);
    expect(stillOff.length).toBeGreaterThan(0);
    for (const [n, isEnabled] of stillOff) expect([n, isEnabled]).toEqual([n, false]);
    for (const n of ["activate_interaction_workflow", "run_interaction_workflow", "run_audience_test_workflow", "update_seed_definition_attribute", "update_seed_definition_seed_group", "run_audience_snapshot"]) {
      expect([n, on[n]?.enabled]).toEqual([n, false]);
    }
  });
});
