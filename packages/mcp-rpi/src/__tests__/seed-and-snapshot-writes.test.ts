/**
 * The RPI 7.9 seed + snapshot writes: declared as writes and DISABLED — even with
 * RPI_WRITE_TOOLS_ENABLED=true (they are in neither write list; a snapshot run can trigger
 * a real send). Each handler still sends the request its 7.9 operation takes — the PATCH
 * bodies carry only the fields given, the snapshot run POSTs to its id with no body.
 */
import { describe, expect, it } from "bun:test";
import { createRPIMcpServer } from "../server.js";
import { registerSeedAndSnapshotWriteTools } from "../tools/seed-and-snapshot-writes.js";

const WRITES = ["update_seed_definition_attribute", "update_seed_definition_seed_group", "run_audience_snapshot"];
const SEED = "11111111-1111-4111-8111-111111111111";
const ATTR = "22222222-2222-4222-8222-222222222222";
const GROUP = "33333333-3333-4333-8333-333333333333";
const SNAP = "44444444-4444-4444-8444-444444444444";

type Registered = Record<string, { enabled: boolean; annotations?: { readOnlyHint?: boolean } }>;

describe("the RPI 7.9 seed + snapshot writes", () => {
  it("are registered as writes and disabled, with RPI_WRITE_TOOLS_ENABLED off AND on", () => {
    const stubAuth = { proxyEnabled: false, getProxyToken: async () => "", validateToken: async () => false, getLoginSettings: async () => [] };
    const saved = process.env.RPI_WRITE_TOOLS_ENABLED;
    try {
      for (const flag of [undefined, "true"]) {
        if (flag === undefined) delete process.env.RPI_WRITE_TOOLS_ENABLED;
        else process.env.RPI_WRITE_TOOLS_ENABLED = flag;
        const { server } = createRPIMcpServer({ integrationApiUrl: "http://localhost:9", defaultClientId: undefined } as never, stubAuth as never);
        const tools = (server as unknown as { _registeredTools: Registered })._registeredTools;
        for (const name of WRITES) {
          expect([flag, name, tools[name]?.annotations?.readOnlyHint]).toEqual([flag, name, false]);
          expect([flag, name, tools[name]?.enabled]).toEqual([flag, name, false]);
        }
      }
    } finally {
      if (saved === undefined) delete process.env.RPI_WRITE_TOOLS_ENABLED;
      else process.env.RPI_WRITE_TOOLS_ENABLED = saved;
    }
  });

  describe("send the 7.9 request", () => {
    const calls: Array<{ method: string; path: string; body: unknown; token: unknown }> = [];
    const handlers: Record<string, (args: unknown, extra: unknown) => Promise<{ isError?: boolean }>> = {};
    const fakeServer = { registerTool: (name: string, _c: unknown, h: never) => { handlers[name] = h; return {}; } };
    const fakeClient = {
      patch: async (token: unknown, path: string, body: unknown) => { calls.push({ method: "PATCH", path, body, token }); return { ok: true }; },
      post: async (token: unknown, path: string, body: unknown) => { calls.push({ method: "POST", path, body, token }); return { workflowInstanceID: "w" }; },
    };
    registerSeedAndSnapshotWriteTools(fakeServer as never, fakeClient as never);
    const extra = { authInfo: { token: "user-token" }, signal: new AbortController().signal };
    const call = async (name: string, args: Record<string, unknown>) => {
      calls.length = 0;
      const res = await handlers[name]!(args, extra);
      expect(res.isError ?? false).toBe(false);
      expect(calls.length).toBe(1);
      return calls[0]!;
    };

    it("update_seed_definition_attribute: PATCH update-attribute, only the given fields", async () => {
      const c = await call("update_seed_definition_attribute", { seedDefinitionId: SEED, seedAttributeId: ATTR, description: "", order: 2 });
      expect(c).toEqual({
        method: "PATCH",
        path: "/client/configuration/seed-definition/update-attribute",
        body: { id: SEED, seedAttributeID: ATTR, description: "", order: 2 },
        token: "user-token",
      });
    });

    it("update_seed_definition_seed_group: PATCH update-seed-group, only the given fields", async () => {
      const c = await call("update_seed_definition_seed_group", { seedDefinitionId: SEED, seedGroupId: GROUP, name: "Group B" });
      expect(c).toEqual({
        method: "PATCH",
        path: "/client/configuration/seed-definition/update-seed-group",
        body: { id: SEED, seedGroupID: GROUP, name: "Group B" },
        token: "user-token",
      });
    });

    it("run_audience_snapshot: POST snapshots/{id}/run, no body", async () => {
      const c = await call("run_audience_snapshot", { snapshotId: SNAP });
      expect(c).toEqual({ method: "POST", path: `/client/operations/snapshots/${SNAP}/run`, body: undefined, token: "user-token" });
    });
  });
});
