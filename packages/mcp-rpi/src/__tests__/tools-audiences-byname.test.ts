/**
 * Unit tests for audience NAME → id resolution. One shared resolver
 * (resolveAudienceByName → searchExactName): exact trimmed case-insensitive match
 * only; 0 → not found, >1 → ambiguous listing every match, never a silent pick.
 * Every audience tool takes audienceId OR audienceName and resolves BEFORE any
 * read or write.
 */
import { describe, it, expect, afterEach, beforeAll, afterAll, mock } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RPIApiClient } from "../client/rpi-api.js";
import { RPIAuthService } from "../client/rpi-auth.js";
import { registerAudienceTools } from "../tools/audiences.js";
import { resolveAudienceByName, resolveRuleByName } from "../tools/rpi-resolvers.js";
import { DELETE_VERIFY } from "../tools/delete-budget.js";

// delete_audience's read-back poll: one immediate check, no waits (restored after).
const savedVerify = { ...DELETE_VERIFY };
beforeAll(() => {
  DELETE_VERIFY.intervalMs = 1;
  DELETE_VERIFY.maxChecks = 1;
});
afterAll(() => {
  Object.assign(DELETE_VERIFY, savedVerify);
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
type Call = { method: string; url: string; body: string };
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

const hit = (id: string, name: string, folder: string) => ({ id, name, typeName: "Audience", parentFolderName: folder });
// Filter → Suppression (Males) → Split (A / B)
const detail = {
  id: "aud-1",
  initialProcessBlocks: [
    {
      id: "f1", name: "Filter 1", blockInput: null, filterID: "ruleF", filters: [], isMultiRuleBlock: false,
      outputs: [{ outputID: "of", sampleName: "Filter 1" }],
      children: [
        {
          id: "s1", name: "Suppression 1", blockInput: { outputID: "of" }, outputs: [{ outputID: "os", sampleName: "Suppression 1" }],
          suppressions: [{ suppressionRule: { id: "ruleM", name: "Males" } }],
          children: [
            {
              id: "sp1", name: "Split 1", blockInput: { outputID: "os" },
              outputs: [{ outputID: "oA", sampleName: "A" }, { outputID: "oB", sampleName: "B" }],
              splitDefinitions: [
                { name: "A", value: 50, percentVolume: "Percent", selectionRule: null },
                { name: "B", value: 50, percentVolume: "Percent", selectionRule: null },
              ],
              children: [],
            },
          ],
        },
      ],
    },
  ],
};

/** `audiences` = what the Audience name search returns (or a full search response body). */
function stub(audiences: unknown[] | { results: unknown[]; numberOfPages?: number; totalNumberOfFiles?: number }) {
  const calls: Call[] = [];
  globalThis.fetch = mock(async (url: any, init?: RequestInit) => {
    const u = url.toString();
    const m = init?.method ?? "GET";
    const b = (init?.body as string) ?? "";
    calls.push({ method: m, url: u, body: b });
    if (u.includes("/file-system/search-file-infos"))
      return json(Array.isArray(audiences) ? { results: audiences } : audiences);
    if (u.includes("/files/audience/metadata")) return json({ items: [] });
    if (m === "PATCH") return json({ statusCode: "OK", id: "aud-NEW" });
    if (m === "DELETE") return json({});
    if (u.includes("/files/audience") && m === "GET")
      return u.includes("aud-gone") ? json({}, 404) : json(detail);
    return json({});
  }) as any;
  return calls;
}
const isWrite = (c: Call) => c.method !== "GET" && !c.url.includes("search-file-infos");
const api = () =>
  new RPIApiClient("https://rpi.example.com", new RPIAuthService("https://rpi.example.com", "i", "s", "p", "pp"), "t");
async function call(name: string, args: Record<string, unknown>) {
  const server = new McpServer({ name: "t", version: "0" });
  registerAudienceTools(server, api());
  const h = (server.server as any)._requestHandlers.get("tools/call");
  const res = await h(
    { method: "tools/call", params: { name, arguments: args } },
    { signal: new AbortController().signal, sendRequest: () => Promise.resolve({}), authInfo: { token: "t", clientId: "c", scopes: [] } },
  );
  return { res, text: res.content[0].text as string };
}

describe("resolveAudienceByName (shared exact-name resolver)", () => {
  it("exactly one exact match → its id; searches Audience files at pageSize 255", async () => {
    const calls = stub([hit("aud-9", "Females Plus", "Scratch"), hit("aud-1", "Females", "Scratch")]);
    expect(await resolveAudienceByName(api(), "tok", "Females", "t", undefined)).toEqual({ id: "aud-1" });
    const sent = JSON.parse(calls[0]!.body);
    expect(sent.fileTypeFilters).toEqual(["Audience"]);
    expect(sent.pageSize).toBe(255);
  });
  it("trimmed + case-insensitive, never partial", async () => {
    stub([hit("aud-1", "Females", "Scratch")]);
    expect(await resolveAudienceByName(api(), "tok", "  fEMALES ", "t", undefined)).toEqual({ id: "aud-1" });
    stub([hit("aud-9", "Females Plus", "Scratch")]);
    expect(await resolveAudienceByName(api(), "tok", "Females", "t", undefined)).toEqual({
      error: "no audience named 'Females' was found",
    });
  });
  it(">1 exact → ambiguous, lists each match with folder + id, never picks", async () => {
    stub([hit("aud-1", "Females", "Scratch"), hit("aud-2", "females", "Other")]);
    const r = await resolveAudienceByName(api(), "tok", "Females", "t", undefined);
    expect("error" in r && r.error).toBe(
      "audience name 'Females' is ambiguous — 2 audiences match: Females (folder Scratch, id aud-1) | females (folder Other, id aud-2). Nothing was changed. Ask the user which one, then pass its audienceId.",
    );
  });
});

// Minimal valid args per tool (everything by id except the audience).
const TOOLS: Array<[string, Record<string, unknown>]> = [
  ["add_audience_filter", { selectionRuleId: "ruleX" }],
  ["add_audience_suppression", { suppressions: [{ selectionRuleId: "ruleX" }], addAsNewBlock: true }],
  ["add_audience_multi_filter", { mode: "And", filters: [{ selectionRuleId: "ruleX" }, { selectionRuleId: "ruleY" }] }],
  ["add_audience_split", { splits: [{ percent: 50 }, { percent: 50 }] }],
  ["run_audience_count", {}],
  ["remove_audience_block", { blockType: "split" }],
  ["edit_audience_suppressions", { changes: [{ operation: "Add", selectionRuleId: "ruleX" }] }],
  ["update_audience_split_output", { outputName: "A", percent: 40 }],
  ["replace_audience_filter", { selectionRuleId: "ruleX" }],
  ["delete_audience", {}],
];

describe("every audience tool takes audienceName and resolves it before any read or write", () => {
  for (const [tool, args] of TOOLS) {
    it(`${tool}: resolves the name first, then acts on the resolved id`, async () => {
      const calls = stub([hit("aud-1", "My Audience", "Scratch")]);
      await call(tool, { ...args, audienceName: "my audience" });
      expect(calls[0]!.url).toContain("search-file-infos");
      expect(JSON.parse(calls[0]!.body).fileTypeFilters).toEqual(["Audience"]);
      expect(calls.slice(1).some((c) => c.url.includes("aud-1") || c.body.includes("aud-1"))).toBe(true);
    });
    it(`${tool}: ambiguous name → error listing both, NO write`, async () => {
      const calls = stub([hit("aud-1", "Dup", "A"), hit("aud-2", "Dup", "B")]);
      const { res, text } = await call(tool, { ...args, audienceName: "Dup" });
      expect(res.isError).toBe(true);
      expect(text).toContain("is ambiguous — 2 audiences match");
      expect(calls.filter(isWrite)).toHaveLength(0);
      expect(calls.filter((c) => c.method === "GET")).toHaveLength(0); // not even a read
    });
    it(`${tool}: both or neither of audienceId / audienceName → error, no calls`, async () => {
      let calls = stub([]);
      let r = await call(tool, { ...args, audienceId: "aud-1", audienceName: "X" });
      expect(r.res.isError).toBe(true);
      expect(r.text).toContain("set audienceId OR audienceName, not both");
      expect(calls).toHaveLength(0);
      calls = stub([]);
      r = await call(tool, { ...args });
      expect(r.res.isError).toBe(true);
      expect(r.text).toContain("audienceId or audienceName is required");
      expect(calls).toHaveLength(0);
    });
  }
  it("delete_audience by a name with no exact match → refuses, no DELETE", async () => {
    const calls = stub([hit("aud-9", "Females Plus", "Scratch")]);
    const { res, text } = await call("delete_audience", { audienceName: "Females" });
    expect(res.isError).toBe(true);
    expect(text).toContain("no audience named 'Females' was found");
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
  });
});

describe("an incomplete search result set is an explicit error — never a not-found/unique/ambiguous answer", () => {
  const exact = hit("aud-1", "Females", "Scratch");
  const padding = (n: number) => Array.from({ length: n }, (_, i) => hit(`p${i}`, `Females ${i}`, "Scratch"));
  const CASES: Array<[string, { results: unknown[]; numberOfPages?: number; totalNumberOfFiles?: number }]> = [
    ["numberOfPages > 1", { results: [exact, ...padding(254)], numberOfPages: 2, totalNumberOfFiles: 300 }],
    ["totalNumberOfFiles > results returned", { results: [exact], numberOfPages: 1, totalNumberOfFiles: 256 }],
    ["no paging info and a full page", { results: [exact, ...padding(254)] }],
  ];
  const msg = "too many to resolve the name exactly. Pass the id, or a more specific name. Nothing was changed.";
  for (const [label, body] of CASES) {
    it(`${label}: resolveAudienceByName and resolveRuleByName both refuse`, async () => {
      stub(body);
      const a = await resolveAudienceByName(api(), "tok", "Females", "t", undefined);
      expect("error" in a && a.error).toContain(msg);
      stub(body);
      const r = await resolveRuleByName(api(), "tok", "Females", "t", undefined);
      expect("error" in r && r.error).toContain(msg);
    });
  }
  it("the error states how many files matched", async () => {
    stub({ results: [exact], numberOfPages: 2, totalNumberOfFiles: 300 });
    const a = await resolveAudienceByName(api(), "tok", "Females", "t", undefined);
    expect("error" in a && a.error).toBe(`300 files contain 'Females' — ${msg}`);
  });
  it("resolve_count_target refuses (no kind/id returned)", async () => {
    stub({ results: [exact], numberOfPages: 2, totalNumberOfFiles: 300 });
    const { res, text } = await call("resolve_count_target", { name: "Females" });
    expect(res.isError).toBe(true);
    expect(text).toContain(msg);
  });
  it("delete_audience by name refuses — the search is the only call, no read, no DELETE", async () => {
    const calls = stub({ results: [exact], numberOfPages: 2, totalNumberOfFiles: 300 });
    const { res, text } = await call("delete_audience", { audienceName: "Females" });
    expect(res.isError).toBe(true);
    expect(text).toContain(msg);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain("search-file-infos");
  });
  it("a complete page (numberOfPages 1, total = results) still resolves", async () => {
    stub({ results: [exact, hit("aud-9", "Females Plus", "Scratch")], numberOfPages: 1, totalNumberOfFiles: 2 });
    expect(await resolveAudienceByName(api(), "tok", "Females", "t", undefined)).toEqual({ id: "aud-1" });
  });
});
