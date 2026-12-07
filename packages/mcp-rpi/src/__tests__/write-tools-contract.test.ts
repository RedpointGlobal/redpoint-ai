/**
 * The write tools' contract, uniformly for all 19 authoring writes (WRITE_TOOLS_ENABLED_BY_FLAG):
 *   1. RPI 7.9 route — the write each tool makes is a METHOD + path the generated 7.9 spec
 *      (client/rpi-api.generated.ts) declares, and the tool lists it in _meta.endpoints;
 *      across every write call site in src/tools, no route outside the spec;
 *   2. input validation — arguments that fail the tool's input rules are refused before any
 *      RPI call;
 *   3. RPI rejection — when RPI answers an error (500 / 403), the tool returns an error result
 *      (never a crash, never a claimed success);
 *   4. the gate — with RPI_WRITE_TOOLS_ENABLED off, a write is refused on tools/call.
 * Each tool's success paths are in its own test file (tools-audiences-*, tools-selection-rules).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RPIApiClient } from "../client/rpi-api.js";
import { RPIAuthService } from "../client/rpi-auth.js";
import { registerAudienceTools } from "../tools/audiences.js";
import { registerSelectionRuleTools } from "../tools/selection-rules.js";
import { createRPIMcpServer, WRITE_TOOLS_ENABLED_BY_FLAG } from "../server.js";
import { DELETE_VERIFY } from "../tools/delete-budget.js";

const SRC = join(import.meta.dir, "..");
const SPEC = readFileSync(join(SRC, "client/rpi-api.generated.ts"), "utf8");

/** The methods the 7.9 spec declares on a path (from the generated `paths` interface). */
function specMethods(path: string): string[] {
  const at = SPEC.indexOf(`\n    "/api/v2${path}": {`);
  if (at < 0) return [];
  const end = SPEC.indexOf("\n    };", at);
  const block = SPEC.slice(at, end);
  return ["get", "put", "post", "delete", "patch"].filter((m) => new RegExp(`\\n        ${m}: (?!never)`).test(block)).map((m) => m.toUpperCase());
}

/** Each write tool → the write it makes (RPI 7.9), and arguments that pass its input rules. */
const RULE = "11111111-1111-4111-8111-111111111111";
const AUD = "22222222-2222-4222-8222-222222222222";
const CRITERIA = [{ attributeColumnID: "33333333-3333-4333-8333-333333333333", inListValues: ["F"] }];
const TOOLS: Record<string, { method: string; path: string; args: Record<string, unknown> }> = {
  create_selection_rule: { method: "POST", path: "/client/files/standard-selection-rule", args: { name: "T", resolutionLevelIDOrName: "Customers", parentFolderID: AUD, verbose: false } },
  create_entire_selection_rule: { method: "POST", path: "/client/files/standard-selection-rule/advance-entire-rule", args: { name: "T", resolutionLevelIDOrName: "Customers", parentFolderID: AUD, criteria: CRITERIA, verbose: false } },
  update_selection_rule: { method: "PATCH", path: "/client/files/standard-selection-rule/advance-criteria-rule-items", args: { selectionRuleId: RULE, resolutionLevelIDOrName: "Customers", criteria: CRITERIA, verbose: false } },
  append_selection_rule_criterion: { method: "PATCH", path: "/client/files/standard-selection-rule/append/criterion-attribute-in-list", args: { selectionRuleId: RULE, resolutionLevelIDOrName: "Customers", attributeColumnID: CRITERIA[0]!.attributeColumnID, inListValues: ["F"], verbose: false } },
  delete_selection_rule: { method: "DELETE", path: "/client/files/standard-selection-rule", args: { selectionRuleId: RULE } },
  create_audience: { method: "POST", path: "/client/files/audience", args: { name: "T", audienceDefinitionNameOrID: AUD, parentFolderID: AUD, verbose: false } },
  create_entire_audience: { method: "POST", path: "/client/files/audience", args: { name: "T", audienceDefinitionNameOrID: AUD, parentFolderID: AUD, verbose: false } },
  add_audience_filter: { method: "PATCH", path: "/client/files/audience/add-filter", args: { audienceId: AUD, selectionRuleId: RULE } },
  add_audience_multi_filter: { method: "PATCH", path: "/client/files/audience/add-multi-filter", args: { audienceId: AUD, mode: "And", filters: [{ selectionRuleId: RULE }, { selectionRuleId: RULE }] } },
  add_audience_suppression: { method: "PATCH", path: "/client/files/audience/add-suppression", args: { audienceId: AUD, suppressions: [{ selectionRuleId: RULE }] } },
  add_audience_split: { method: "PATCH", path: "/client/files/audience/add-split", args: { audienceId: AUD, splits: [{ percent: 50 }, { percent: 50 }] } },
  add_audience_split_outputs: { method: "PATCH", path: "/client/files/audience/configure-split/add-outputs", args: { audienceId: AUD, outputs: [{ name: "C", percent: 20 }] } },
  update_audience_split_output: { method: "PATCH", path: "/client/files/audience/configure-split/update-output", args: { audienceId: AUD, outputName: "A", percent: 40 } },
  remove_audience_split_output: { method: "PATCH", path: "/client/files/audience/configure-split/remove-output", args: { audienceId: AUD, outputName: "A" } },
  replace_audience_filter: { method: "PATCH", path: "/client/files/audience/remove-block", args: { audienceId: AUD, selectionRuleId: RULE } },
  edit_audience_suppressions: { method: "PATCH", path: "/client/files/audience/configure-suppressions", args: { audienceId: AUD, changes: [{ operation: "Add", selectionRuleId: RULE }] } },
  remove_audience_block: { method: "PATCH", path: "/client/files/audience/remove-block", args: { audienceId: AUD, blockType: "split" } },
  run_audience_count: { method: "POST", path: "/client/workflows/audiences/activate-workflow-association-test", args: { audienceId: AUD, timeoutSeconds: 5, verbose: false } },
  delete_audience: { method: "DELETE", path: "/client/files/audience", args: { audienceId: AUD } },
};

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
// The delete tools' read-back: one immediate check, no waits (restored after).
const savedVerify = { ...DELETE_VERIFY };
beforeAll(() => {
  DELETE_VERIFY.intervalMs = 1;
  DELETE_VERIFY.maxChecks = 1;
});
afterAll(() => {
  Object.assign(DELETE_VERIFY, savedVerify);
});

/** Every tool registered and ENABLED (no write sweep): the tools' own behavior. */
function harness() {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  const auth = new RPIAuthService("https://rpi.example.com", "oauth-id", "oauth-secret", "proxy", "proxy-pass");
  const api = new RPIApiClient("https://rpi.example.com", auth, "tenant-default");
  registerAudienceTools(server, api);
  registerSelectionRuleTools(server, api);
  return server;
}
async function invoke(server: McpServer, name: string, args: Record<string, unknown>): Promise<{ content?: Array<{ text: string }>; isError?: boolean }> {
  const handler = (server.server as unknown as { _requestHandlers: Map<string, (req: unknown, extra: unknown) => Promise<unknown>> })._requestHandlers.get("tools/call")!;
  return (await handler(
    { method: "tools/call", params: { name, arguments: args } },
    { signal: new AbortController().signal, sendRequest: () => Promise.resolve({}), authInfo: { token: "user-token", clientId: "test", scopes: [] } },
  )) as { content?: Array<{ text: string }>; isError?: boolean };
}
const textOf = (r: { content?: Array<{ text: string }> }) => (r.content ?? []).map((c) => c.text).join("\n");

describe("the write tool table covers exactly the curated list", () => {
  it("one row per WRITE_TOOLS_ENABLED_BY_FLAG tool, no more", () => {
    expect(Object.keys(TOOLS).sort()).toEqual([...WRITE_TOOLS_ENABLED_BY_FLAG].sort());
  });
});

describe("1. RPI 7.9 routes", () => {
  const server = harness();
  const registered = (server as unknown as { _registeredTools: Record<string, { _meta?: { endpoints?: string[] } }> })._registeredTools;
  for (const [tool, { method, path }] of Object.entries(TOOLS)) {
    it(`${tool}: ${method} ${path} is in the 7.9 spec and in its _meta.endpoints`, () => {
      expect(specMethods(path)).toContain(method);
      const declared = registered[tool]?._meta?.endpoints ?? [];
      const family = path.replace(/\/append\/[a-z-]+$/, "/append");
      expect(declared.some((e) => e === path || e === family || path.startsWith(`${e}/`))).toBe(true);
    });
  }
  it("every RPI write call site in src/tools is a METHOD + path the 7.9 spec declares", () => {
    const missing: string[] = [];
    for (const file of ["audiences.ts", "selection-rules.ts", "folders.ts", "interactions.ts", "seed-and-snapshot-writes.ts"]) {
      const text = readFileSync(join(SRC, "tools", file), "utf8");
      for (const m of text.matchAll(/rpiClient\.(post|patch|put|delete)\s*(?:<[^>]*>)?\(/g)) {
        const seg = text.slice(m.index! + m[0].length, m.index! + m[0].length + 400);
        const p = seg.match(/[`"](\/(?:client|cluster|system|user)[^`"\s]*)[`"]/);
        if (!p) {
          // A path passed in (the count/waterfall job helper's startPath): every job-start
          // literal the file passes it must be in the spec.
          const starts = [...text.matchAll(/"(\/client\/jobs\/start\/[^"]+)"/g)].map((x) => x[1]!);
          if (starts.length === 0) missing.push(`${file}: a ${m[1]} call with no literal path`);
          for (const path of starts) if (!specMethods(path).includes(m[1]!.toUpperCase())) missing.push(`${file}: ${m[1]!.toUpperCase()} ${path}`);
          continue;
        }
        const method = m[1]!.toUpperCase();
        const paths = p[1]!.includes("${")
          ? // the dynamic append family: every member the tool can name
            [...text.matchAll(/"(criterion-[a-z-]+|criteria-list)"/g)].map((x) => p[1]!.replace(/\$\{[^}]+\}/, x[1]!))
          : [p[1]!.replace(/\$\{[^}]+\}/g, "{id}")];
        for (const path of paths) {
          const ok = specMethods(path).includes(method) || (path.includes("{id}") && specMethods(path).length === 0 && SPEC.includes(`"/api/v2${path}": {`));
          if (!ok) missing.push(`${file}: ${method} ${path}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

describe("2. input validation: refused before any RPI call", () => {
  for (const tool of Object.keys(TOOLS)) {
    it(`${tool}: no arguments → an error result, and RPI is never called`, async () => {
      const calls: string[] = [];
      globalThis.fetch = mock(async (url: string | URL) => {
        calls.push(String(url));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }) as never;
      let result: { isError?: boolean } | undefined;
      try {
        result = await invoke(harness(), tool, {});
      } catch {
        result = { isError: true }; // the SDK's own schema refusal
      }
      expect(result?.isError).toBe(true);
      expect(calls.filter((u) => !u.includes("/connect/token"))).toEqual([]);
    });
  }
});

describe("3. RPI rejection: an error result, never a claimed success", () => {
  for (const status of [500, 403]) {
    for (const [tool, { args }] of Object.entries(TOOLS)) {
      it(`${tool}: RPI answers ${status} → isError`, async () => {
        globalThis.fetch = mock(async (url: string | URL) => {
          if (String(url).includes("/connect/token")) {
            return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200, headers: { "Content-Type": "application/json" } });
          }
          return new Response(JSON.stringify({ message: "nope" }), { status, headers: { "Content-Type": "application/json" } });
        }) as never;
        const result = await invoke(harness(), tool, args);
        expect({ tool, isError: result.isError }).toEqual({ tool, isError: true });
        expect(textOf(result).length).toBeGreaterThan(0);
      });
    }
  }
});

describe("4. the gate: with RPI_WRITE_TOOLS_ENABLED off, a write is refused on tools/call", () => {
  it("every curated write is refused by the server built with the flag off", async () => {
    const saved = process.env.RPI_WRITE_TOOLS_ENABLED;
    delete process.env.RPI_WRITE_TOOLS_ENABLED;
    try {
      const stubAuth = { proxyEnabled: false, getProxyToken: async () => "", validateToken: async () => false, getLoginSettings: async () => [] };
      const { server } = createRPIMcpServer({ integrationApiUrl: "http://localhost:9", defaultClientId: undefined } as never, stubAuth as never, null, null);
      const calls: string[] = [];
      globalThis.fetch = mock(async (url: string | URL) => {
        calls.push(String(url));
        return new Response("{}", { status: 200 });
      }) as never;
      for (const [tool, { args }] of Object.entries(TOOLS)) {
        let refused = false;
        try {
          const r = await invoke(server as unknown as McpServer, tool, args);
          refused = r.isError === true && /disabled/i.test(textOf(r));
        } catch (e) {
          refused = /disabled/i.test(String(e));
        }
        expect({ tool, refused }).toEqual({ tool, refused: true });
      }
      expect(calls).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.RPI_WRITE_TOOLS_ENABLED;
      else process.env.RPI_WRITE_TOOLS_ENABLED = saved;
    }
  });
});

describe("5. the delete tools tell refused / unknown / still there apart", () => {
  const DELETES: Array<[string, Record<string, unknown>, string]> = [
    ["delete_audience", { audienceId: AUD }, "/client/files/audience"],
    ["delete_selection_rule", { selectionRuleId: RULE }, "/client/files/standard-selection-rule"],
  ];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const routed = (onDelete: () => Response | Promise<Response>, onRead: () => Response, calls: string[]) =>
    mock(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/connect/token")) return json({ access_token: "t", expires_in: 3600 });
      calls.push(`${init?.method ?? "GET"} ${u.replace("https://rpi.example.com/api/v2", "").split("?")[0]}`);
      return (init?.method ?? "GET") === "DELETE" ? onDelete() : onRead();
    }) as never;
  for (const [tool, args, path] of DELETES) {
    for (const status of [401, 403]) {
      it(`${tool}: the DELETE answered ${status} → an error at once, no read-back after it`, async () => {
        const calls: string[] = [];
        globalThis.fetch = routed(() => json({ message: "not allowed" }, status), () => json({ id: Object.values(args)[0] }), calls);
        const r = await invoke(harness(), tool, args);
        expect(r.isError).toBe(true);
        expect(textOf(r)).toContain(String(status));
        // the one GET before is the current-id read (RPI re-ids a file on every save)
        expect(calls).toEqual([`GET ${path}`, `DELETE ${path}`]);
      });
    }
    it(`${tool}: the DELETE fails and no read-back can read it → an error naming the state unknown (never still_present)`, async () => {
      const calls: string[] = [];
      globalThis.fetch = routed(() => json({ message: "boom" }, 500), () => json({ message: "boom" }, 500), calls);
      const r = await invoke(harness(), tool, args);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("unknown");
      expect(textOf(r)).not.toContain("still_present");
    });
    it(`${tool}: the DELETE fails but a read-back sees it → still_present (not an error: it may still be finishing)`, async () => {
      const calls: string[] = [];
      globalThis.fetch = routed(() => json({ message: "boom" }, 500), () => json({ id: Object.values(args)[0] }), calls);
      const r = await invoke(harness(), tool, args);
      expect(r.isError).toBeFalsy();
      expect(textOf(r)).toContain("still_present");
    });
    it(`${tool}: given an EARLIER id (RPI re-ids a file on every save) → the DELETE targets the current id, and a read-back of the current version is present, never gone`, async () => {
      const CURRENT = "33333333-3333-4333-8333-333333333333";
      const urls: string[] = [];
      globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        if (u.includes("/connect/token")) return json({ access_token: "t", expires_in: 3600 });
        urls.push(`${init?.method ?? "GET"} ${new URL(u).searchParams.get("ID")}`);
        // every read, by any of its ids, answers the current version (live 7.9 behavior)
        return (init?.method ?? "GET") === "DELETE" ? json({ message: "boom" }, 500) : json({ id: CURRENT });
      }) as never;
      const r = await invoke(harness(), tool, args);
      expect(urls[0]).toBe(`GET ${Object.values(args)[0]}`);
      expect(urls[1]).toBe(`DELETE ${CURRENT}`);
      expect(r.isError).toBeFalsy();
      expect(JSON.parse(textOf(r))).toMatchObject({ deleted: false, id: CURRENT, status: "still_present" });
    });
    it(`${tool}: given an EARLIER id, the delete succeeds → reported for the current id, confirmed by a 404 read-back`, async () => {
      const CURRENT = "33333333-3333-4333-8333-333333333333";
      let deleted = false;
      globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        if (u.includes("/connect/token")) return json({ access_token: "t", expires_in: 3600 });
        if ((init?.method ?? "GET") === "DELETE") {
          deleted = new URL(u).searchParams.get("ID") === CURRENT;
          return json({});
        }
        return deleted ? json({ message: "not found" }, 404) : json({ id: CURRENT });
      }) as never;
      const r = await invoke(harness(), tool, args);
      expect(r.isError).toBeFalsy();
      expect(JSON.parse(textOf(r))).toMatchObject({ deleted: true, id: CURRENT, confirmed: true });
    });
    it(`${tool}: the DELETE fails and a read-back finds it gone (404) → deleted, confirmed`, async () => {
      const calls: string[] = [];
      globalThis.fetch = routed(() => json({ message: "boom" }, 500), () => json({ message: "not found" }, 404), calls);
      const r = await invoke(harness(), tool, args);
      expect(r.isError).toBeFalsy();
      expect(JSON.parse(textOf(r))).toMatchObject({ deleted: true, confirmed: true });
    });
  }
});

describe("6. create_selection_rule (its own success path)", () => {
  it("POSTs the 7.9 SelectionRulePostJsonRequestMessage to /client/files/standard-selection-rule and returns the new id", async () => {
    const NEW = "44444444-4444-4444-8444-444444444444";
    const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
    globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/connect/token")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      const method = init?.method ?? "GET";
      const path = u.replace("https://rpi.example.com/api/v2", "").split("?")[0]!;
      calls.push({ method, path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (method === "POST" && path === "/client/files/standard-selection-rule")
        return new Response(JSON.stringify({ id: NEW, statusCode: "Created", message: "Created" }), { status: 200, headers: { "Content-Type": "application/json" } });
      // the parent-folder check: a writable folder with that id
      return new Response(JSON.stringify({ id: AUD, name: "Scratch", results: [{ id: AUD, name: "Scratch", isFolder: true }], totalCount: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as never;
    const r = await invoke(harness(), "create_selection_rule", { name: "T", resolutionLevelIDOrName: "55555555-5555-4555-8555-555555555555", parentFolderID: AUD, verbose: false });
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toContain(NEW);
    const post = calls.find((c) => c.method === "POST");
    expect(post?.path).toBe("/client/files/standard-selection-rule");
    expect(post?.body).toMatchObject({ name: "T", parentFolderID: AUD });
    expect(typeof post?.body?.$jsonTypeID).toBe("string");
    expect(specMethods("/client/files/standard-selection-rule")).toContain("POST");
  });
  it("an answer that doesn't confirm the creation (no id, or another statusCode) → an error, never a claimed id", async () => {
    for (const answer of [{ statusCode: "Created" }, { id: "x", statusCode: "BadRequest", message: "nope" }]) {
      globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
        if (String(url).includes("/connect/token")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
        if ((init?.method ?? "GET") === "POST") return new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } });
        return new Response(JSON.stringify({ id: AUD, name: "Scratch" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }) as never;
      const r = await invoke(harness(), "create_selection_rule", { name: "T", resolutionLevelIDOrName: "55555555-5555-4555-8555-555555555555", parentFolderID: AUD, verbose: false });
      expect({ answer, isError: r.isError }).toEqual({ answer, isError: true });
    }
  });
});

describe("7. resolve_count_target (a READ tool): its audience answer follows the flag", () => {
  const search = (items: Array<{ id: string; name: string; typeName: string }>) =>
    mock(async (url: string | URL) => {
      if (String(url).includes("/connect/token")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      return new Response(JSON.stringify({ results: items.map((i) => ({ ...i, subTypeName: null, parentFolderName: "F" })), totalCount: items.length, isComplete: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as never;
  const withFlag = async <T>(flag: string | undefined, fn: () => Promise<T>): Promise<T> => {
    const saved = process.env.RPI_WRITE_TOOLS_ENABLED;
    if (flag === undefined) delete process.env.RPI_WRITE_TOOLS_ENABLED;
    else process.env.RPI_WRITE_TOOLS_ENABLED = flag;
    try {
      return await fn();
    } finally {
      if (saved === undefined) delete process.env.RPI_WRITE_TOOLS_ENABLED;
      else process.env.RPI_WRITE_TOOLS_ENABLED = saved;
    }
  };
  it("its route, POST /client/file-system/search-file-infos, is in the 7.9 spec", () => {
    expect(specMethods("/client/file-system/search-file-infos")).toContain("POST");
  });
  it("writes OFF + an audience → says audience counts aren't enabled here (never points at the disabled run_audience_count)", async () => {
    globalThis.fetch = search([{ id: AUD, name: "Females", typeName: "Audience" }]);
    const body = JSON.parse(textOf(await withFlag(undefined, () => invoke(harness(), "resolve_count_target", { name: "Females" }))));
    expect(body).toMatchObject({ kind: "audience", audienceId: AUD });
    expect(body.next).toContain("aren't enabled on this server");
    expect(body.next).not.toContain("run_audience_count");
  });
  it("writes ON + an audience → count it with run_audience_count", async () => {
    globalThis.fetch = search([{ id: AUD, name: "Females", typeName: "Audience" }]);
    const body = JSON.parse(textOf(await withFlag("true", () => invoke(harness(), "resolve_count_target", { name: "Females" }))));
    expect(body).toMatchObject({ kind: "audience", audienceId: AUD });
    expect(body.next).toContain("run_audience_count");
  });
  for (const flag of [undefined, "true"]) {
    it(`flag ${JSON.stringify(flag)}: a selection rule → run_selection_rule_count (always offered); none → not_found; both types → ambiguous`, async () => {
      await withFlag(flag, async () => {
        globalThis.fetch = search([{ id: RULE, name: "Females", typeName: "Selection Rule" }]);
        const rule = JSON.parse(textOf(await invoke(harness(), "resolve_count_target", { name: "Females" })));
        expect(rule).toMatchObject({ kind: "selection_rule", selectionRuleId: RULE });
        expect(rule.next).toContain("run_selection_rule_count");
        globalThis.fetch = search([]);
        expect(JSON.parse(textOf(await invoke(harness(), "resolve_count_target", { name: "Females" }))).kind).toBe("not_found");
        globalThis.fetch = search([
          { id: AUD, name: "Females", typeName: "Audience" },
          { id: RULE, name: "Females", typeName: "Selection Rule" },
        ]);
        expect(JSON.parse(textOf(await invoke(harness(), "resolve_count_target", { name: "Females" }))).kind).toBe("ambiguous");
      });
    });
  }
});
