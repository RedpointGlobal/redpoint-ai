/**
 * Unit tests for the audience AUTHORING (write) tools:
 * create_audience, add_audience_filter, create_entire_audience, delete_audience.
 *
 * Mock-fetch harness (mirrors tools-selection-rules.test.ts). Verifies each tool
 * hits the right RPI path/body, that folder + selection-rule NAME resolution runs,
 * that the required-metadata decision (b) returns `needsMetadata` instead of
 * guessing, that a supplied value becomes a metaItemOverride, that the one-shot
 * wrapper structurally reads back the filter→rule reference, and that delete
 * fire-and-verify confirms removal by read-back.
 */
import { describe, it, expect, afterEach, mock } from "bun:test";
import { isTimeout, TIMEOUT_TEXT } from "../tools/timeout-text.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RPIApiClient } from "../client/rpi-api.js";
import { RPIAuthService } from "../client/rpi-auth.js";
import { registerAudienceTools } from "../tools/audiences.js";
import { resolveRuleByName } from "../tools/rpi-resolvers.js";
import { DELETE_VERIFY } from "../tools/delete-budget.js";

const originalFetch = globalThis.fetch;
function stubFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  globalThis.fetch = mock(handler as any) as any;
}
function restoreFetch() {
  globalThis.fetch = originalFetch;
}
function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

type Call = { method: string; url: string; body: string };

async function invokeTool(
  server: McpServer,
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ text: string }>; isError?: boolean }> {
  const handlers = (
    server.server as unknown as {
      _requestHandlers: Map<
        string,
        (req: unknown, extra: unknown) => Promise<unknown>
      >;
    }
  )._requestHandlers;
  const handler = handlers.get("tools/call");
  if (!handler) throw new Error("tools/call handler not registered");
  return handler(
    { method: "tools/call", params: { name, arguments: args } },
    {
      signal: new AbortController().signal,
      sendRequest: () => Promise.resolve({}),
      authInfo: { token: "user-token", clientId: "test", scopes: [] },
    },
  ) as any;
}

function buildHarness() {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  const auth = new RPIAuthService(
    "https://rpi.example.com",
    "oauth-id",
    "oauth-secret",
    "proxy",
    "proxy-pass",
  );
  const api = new RPIApiClient("https://rpi.example.com", auth, "tenant-default");
  registerAudienceTools(server, api);
  return { server };
}

function parse(res: { content: Array<{ text: string }> }): any {
  return JSON.parse(res.content[0].text);
}

describe("audience authoring (write) tools", () => {
  afterEach(() => restoreFetch());

  describe("create_audience", () => {
    it("POSTs /files/audience with the resolved folder + definition + $jsonTypeID", async () => {
      const calls: Call[] = [];
      stubFetch(async (url, init) => {
        const u = url.toString();
        calls.push({ method: init?.method ?? "GET", url: u, body: (init?.body as string) ?? "" });
        if (u.includes("/file-system/folder/by-fullpath"))
          return jsonResponse({ id: "folder-guid" });
        if (u.includes("/files/audience"))
          return jsonResponse({ id: "aud-1", statusCode: "OK", message: null });
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "create_audience", {
        name: "My Audience",
        parentFolderName: "Scratch Root",
        audienceDefinitionNameOrID: "Golden Record BU Summary",
      });
      const body = parse(res);
      expect(body).toEqual({ id: "aud-1", statusCode: "OK", message: null });
      const post = calls.find((c) => c.method === "POST" && c.url.includes("/files/audience"));
      expect(post).toBeDefined();
      const sent = JSON.parse(post!.body);
      expect(sent.name).toBe("My Audience");
      expect(sent.parentFolderID).toBe("folder-guid");
      expect(sent.audienceDefinitionNameOrID).toBe("Golden Record BU Summary");
      expect(sent.$jsonTypeID).toBe("4c8ccd0b-0c32-4f30-9776-b6aa96336a0f");
    });
  });

  describe("add_audience_filter — required-metadata decision (b)", () => {
    it("returns needsMetadata (no PATCH) when a required-no-value field is unsupplied", async () => {
      const calls: Call[] = [];
      stubFetch(async (url, init) => {
        const u = url.toString();
        calls.push({ method: init?.method ?? "GET", url: u, body: (init?.body as string) ?? "" });
        if (u.includes("/files/audience/metadata"))
          return jsonResponse({
            items: [
              { id: "mi1", name: "Campaign Code", isRequired: true, value: "", defaultValue: "" },
            ],
          });
        return jsonResponse({ statusCode: "OK" });
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "add_audience_filter", {
        audienceId: "aud-1",
        selectionRuleId: "sr-guid",
      });
      const body = parse(res);
      expect(body.needsMetadata).toBe(true);
      expect(body.requiredMetadata[0].name).toBe("Campaign Code");
      // Decision (b): NO add-filter PATCH when a required value is missing.
      expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    });

    it("PATCHes add-filter with metaItemOverrides + selectionRuleID when the value is supplied", async () => {
      const calls: Call[] = [];
      stubFetch(async (url, init) => {
        const u = url.toString();
        calls.push({ method: init?.method ?? "GET", url: u, body: (init?.body as string) ?? "" });
        if (u.includes("/files/audience/metadata"))
          return jsonResponse({
            items: [
              { id: "mi1", name: "Campaign Code", isRequired: true, value: "", defaultValue: "" },
            ],
          });
        if (u.includes("/files/audience/add-filter"))
          return jsonResponse({ statusCode: "OK", id: "aud-1" });
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "add_audience_filter", {
        audienceId: "aud-1",
        selectionRuleId: "sr-guid",
        filterName: "My Filter",
        metadata: [{ name: "Campaign Code", value: "FALL2026" }],
      });
      const body = parse(res);
      expect(body.statusCode).toBe("OK");
      expect(body.selectionRuleId).toBe("sr-guid");
      const patch = calls.find((c) => c.method === "PATCH");
      expect(patch).toBeDefined();
      const sent = JSON.parse(patch!.body);
      expect(sent.selectionRuleID).toBe("sr-guid");
      expect(sent.name).toBe("My Filter");
      expect(sent.metaItemOverrides).toHaveLength(1);
      expect(sent.metaItemOverrides[0]).toMatchObject({
        id: "mi1",
        parameterName: "Campaign Code",
        parameterValue: "FALL2026",
      });
    });

    it("resolves selectionRuleName → id via search-file-infos", async () => {
      const calls: Call[] = [];
      stubFetch(async (url, init) => {
        const u = url.toString();
        calls.push({ method: init?.method ?? "GET", url: u, body: (init?.body as string) ?? "" });
        if (u.includes("/file-system/search-file-infos"))
          return jsonResponse({ results: [{ id: "sr-resolved", name: "My Rule" }] });
        if (u.includes("/files/audience/metadata")) return jsonResponse({ items: [] });
        if (u.includes("/files/audience/add-filter"))
          return jsonResponse({ statusCode: "OK" });
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "add_audience_filter", {
        audienceId: "aud-1",
        selectionRuleName: "My Rule",
      });
      const body = parse(res);
      expect(body.selectionRuleId).toBe("sr-resolved");
      const patch = calls.find((c) => c.method === "PATCH");
      expect(JSON.parse(patch!.body).selectionRuleID).toBe("sr-resolved");
    });
  });

  describe("create_entire_audience (one-shot)", () => {
    it("creates, adds the filter, and structurally reads back the filter→rule reference", async () => {
      const calls: Call[] = [];
      stubFetch(async (url, init) => {
        const u = url.toString();
        const method = init?.method ?? "GET";
        calls.push({ method, url: u, body: (init?.body as string) ?? "" });
        if (u.includes("/file-system/folder/by-fullpath"))
          return jsonResponse({ id: "folder-guid" });
        if (u.includes("/files/audience/metadata")) return jsonResponse({ items: [] });
        if (u.includes("/files/audience/add-filter"))
          return jsonResponse({ statusCode: "OK", id: "aud-1" });
        // read-back (GET) vs create (POST) on the bare /files/audience path
        if (u.includes("/files/audience") && method === "POST")
          return jsonResponse({ id: "aud-1", statusCode: "OK" });
        if (u.includes("/files/audience") && method === "GET")
          return jsonResponse({ id: "aud-1", blocks: [{ filterID: "sr-guid", blockInput: null }] });
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "create_entire_audience", {
        name: "One Shot Aud",
        parentFolderName: "Scratch Root",
        audienceDefinitionNameOrID: "Golden Record BU Summary",
        selectionRuleId: "sr-guid",
      });
      const body = parse(res);
      expect(body.audienceId).toBe("aud-1");
      expect(body.selectionRuleId).toBe("sr-guid");
      expect(body.filterReferencesSelectionRule).toBe(true);
      // create POST, add-filter PATCH, and a read-back GET all happened.
      expect(calls.some((c) => c.method === "POST" && c.url.includes("/files/audience"))).toBe(true);
      expect(calls.some((c) => c.method === "PATCH")).toBe(true);
      expect(
        calls.some((c) => c.method === "GET" && c.url.includes("/files/audience") && !c.url.includes("metadata")),
      ).toBe(true);
    });

    it("returns needsMetadata + audienceCreated when required metadata is missing (shell created, no filter)", async () => {
      const calls: Call[] = [];
      stubFetch(async (url, init) => {
        const u = url.toString();
        const method = init?.method ?? "GET";
        calls.push({ method, url: u, body: (init?.body as string) ?? "" });
        if (u.includes("/file-system/folder/by-fullpath"))
          return jsonResponse({ id: "folder-guid" });
        if (u.includes("/files/audience/metadata"))
          return jsonResponse({
            items: [{ id: "mi1", name: "Campaign Code", isRequired: true, value: "", defaultValue: "" }],
          });
        if (u.includes("/files/audience") && method === "POST")
          return jsonResponse({ id: "aud-1", statusCode: "OK" });
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "create_entire_audience", {
        name: "Needs Meta Aud",
        parentFolderName: "Scratch Root",
        audienceDefinitionNameOrID: "Golden Record BU Summary",
        selectionRuleId: "sr-guid",
      });
      const body = parse(res);
      expect(body.needsMetadata).toBe(true);
      expect(body.audienceCreated).toBe(true);
      expect(body.audienceId).toBe("aud-1");
      // The shell was created (POST) but NO add-filter PATCH fired.
      expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    });
  });

  describe("add_audience_suppression", () => {
    const filterOnly = {
      id: "aud-1",
      initialProcessBlocks: [
        { id: "fb1", name: "Filter", $jsonType: "BlockFilterJsonResponseMessage", outputs: [{ id: "o1" }], blockInput: null, filterID: "sr-filter", children: [] },
      ],
    };
    const afterSupp = {
      id: "aud-NEW",
      initialProcessBlocks: [
        {
          id: "fb1", name: "Filter", $jsonType: "BlockFilterJsonResponseMessage", outputs: [{ id: "o1" }], blockInput: null, filterID: "sr-filter",
          children: [
            { id: "sb1", name: "Suppression 1", $jsonType: "BlockSuppressionsJsonResponseMessage", outputs: [{ id: "o2" }], blockInput: { outputID: "o1" }, suppressions: [{ suppressionRule: { id: "sr-supp", name: "Males" } }] },
          ],
        },
      ],
    };

    it("auto-resolves the terminal block, wires by parentBlockID, and threads the reassigned id", async () => {
      const calls: Call[] = [];
      stubFetch(async (url, init) => {
        const u = url.toString();
        const m = init?.method ?? "GET";
        calls.push({ method: m, url: u, body: (init?.body as string) ?? "" });
        if (u.includes("/file-system/search-file-infos"))
          return jsonResponse({ results: [{ id: "sr-supp", name: "Males" }] });
        if (u.includes("/files/audience/add-suppression"))
          return jsonResponse({ statusCode: "OK", id: "aud-NEW" });
        if (u.includes("/files/audience") && m === "GET")
          return jsonResponse(u.includes("aud-NEW") ? afterSupp : filterOnly);
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "add_audience_suppression", {
        audienceId: "aud-1",
        suppressions: [{ selectionRuleName: "Males" }],
      });
      const body = parse(res);
      expect(body.audienceId).toBe("aud-NEW"); // reassigned id threaded
      expect(body.parentBlockId).toBe("fb1"); // terminal block auto-resolved
      expect(body.blockId).toBe("sb1");
      expect(body.suppressionRuleIds).toEqual(["sr-supp"]);
      expect(body.suppressionWired).toBe(true);
      const patch = calls.find((c) => c.method === "PATCH");
      const sent = JSON.parse(patch!.body);
      expect(sent.parentBlockID).toBe("fb1");
      expect(sent.suppressions[0].selectionRuleID).toBe("sr-supp");
      // RPI requires a non-empty Suppressions[].Name; with no explicit name the
      // tool defaults to the rule name the caller gave ("Males").
      expect(sent.suppressions[0].name).toBe("Males");
      expect(sent.$jsonTypeID).toBe("82a38eba-de0e-4435-903e-fa7b1f313264");
    });

    it("errors clearly when the audience has no block to attach to (add a filter first)", async () => {
      stubFetch(async (url, init) => {
        const u = url.toString();
        if (u.includes("/file-system/search-file-infos"))
          return jsonResponse({ results: [{ id: "sr-supp", name: "Males" }] });
        if (u.includes("/files/audience") && (init?.method ?? "GET") === "GET")
          return jsonResponse({ id: "aud-1", initialProcessBlocks: [] });
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "add_audience_suppression", {
        audienceId: "aud-1",
        suppressions: [{ selectionRuleName: "Males" }],
      });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("add a filter first");
    });

    it("defensive metadata: a 409 with an unset required field → needsMetadata (never guesses)", async () => {
      stubFetch(async (url, init) => {
        const u = url.toString();
        const m = init?.method ?? "GET";
        if (u.includes("/file-system/search-file-infos"))
          return jsonResponse({ results: [{ id: "sr-supp", name: "Males" }] });
        if (u.includes("/files/audience/metadata"))
          return jsonResponse({ items: [{ id: "mi1", name: "Campaign Code", isRequired: true, value: "", defaultValue: "" }] });
        if (u.includes("/files/audience/add-suppression"))
          return jsonResponse({ message: "Dynamic RPI Validation failed" }, 409);
        if (u.includes("/files/audience") && m === "GET") return jsonResponse(filterOnly);
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "add_audience_suppression", {
        audienceId: "aud-1",
        suppressions: [{ selectionRuleName: "Males" }],
      });
      const body = parse(res);
      expect(body.needsMetadata).toBe(true);
      expect(body.requiredMetadata[0].name).toBe("Campaign Code");
    });

    it("happy path needs NO metadata read (suppression inherits the parent's satisfied metadata)", async () => {
      // A suppression on a filtered audience commonly succeeds with no overrides. The
      // tool must NOT read audience-level metadata upfront (it over-reports Campaign
      // Code as required) — verified live. So on a 200 first PATCH, no metadata GET.
      const calls: Call[] = [];
      stubFetch(async (url, init) => {
        const u = url.toString();
        const m = init?.method ?? "GET";
        calls.push({ method: m, url: u, body: (init?.body as string) ?? "" });
        if (u.includes("/file-system/search-file-infos"))
          return jsonResponse({ results: [{ id: "sr-supp", name: "Males" }] });
        if (u.includes("/files/audience/add-suppression"))
          return jsonResponse({ statusCode: "OK", id: "aud-NEW" });
        if (u.includes("/files/audience") && m === "GET")
          return jsonResponse(u.includes("aud-NEW") ? afterSupp : filterOnly);
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "add_audience_suppression", {
        audienceId: "aud-1",
        suppressions: [{ selectionRuleName: "Males" }],
      });
      const body = parse(res);
      expect(body.audienceId).toBe("aud-NEW");
      expect(body.suppressionWired).toBe(true);
      // exactly ONE add-suppression PATCH, and NO metadata GET on the happy path.
      const patches = calls.filter((c) => c.method === "PATCH" && c.url.includes("add-suppression"));
      expect(patches.length).toBe(1);
      expect(calls.some((c) => c.url.includes("/files/audience/metadata"))).toBe(false);
    });
  });

  describe("add_audience_multi_filter", () => {
    const mfDetail = {
      id: "aud-NEW",
      initialProcessBlocks: [
        { id: "mfb1", name: "Multi Filter 1", $jsonType: "BlockFilterJsonResponseMessage", blockInput: null, isMultiRuleBlock: true, multiRuleAndOrMode: "And", filters: ["sr-f", "sr-m"], children: [] },
      ],
    };

    it("resolves rules, sends a root block with both filters + mode, threads the reassigned id", async () => {
      const calls: Call[] = [];
      stubFetch(async (url, init) => {
        const u = url.toString();
        const m = init?.method ?? "GET";
        const b = (init?.body as string) ?? "";
        calls.push({ method: m, url: u, body: b });
        if (u.includes("/file-system/search-file-infos"))
          return jsonResponse({ results: b.includes("Females") ? [{ id: "sr-f", name: "Females" }] : [{ id: "sr-m", name: "Males" }] });
        if (u.includes("/files/audience/add-multi-filter"))
          return jsonResponse({ statusCode: "OK", id: "aud-NEW" }); // add-multi-filter reassigns the id
        if (u.includes("/files/audience") && m === "GET")
          return jsonResponse(u.includes("aud-NEW") ? mfDetail : { id: "aud-1", initialProcessBlocks: [] });
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "add_audience_multi_filter", {
        audienceId: "aud-1",
        filters: [{ selectionRuleName: "Females" }, { selectionRuleName: "Males" }],
        mode: "And",
      });
      const body = parse(res);
      expect(body.audienceId).toBe("aud-NEW"); // reassigned id threaded
      expect(body.blockId).toBe("mfb1");
      expect(body.filterRuleIds).toEqual(["sr-f", "sr-m"]);
      expect(body.mode).toBe("And");
      expect(body.multiFilterWired).toBe(true);
      const patch = calls.find((c) => c.method === "PATCH");
      const sent = JSON.parse(patch!.body);
      expect(sent.filters).toEqual(["sr-f", "sr-m"]);
      expect(sent.multiRuleAndOrMode).toBe("And");
      expect(sent.name).toBe("Multi Filter 1");
      expect(sent.parentBlockID).toBeUndefined(); // root block, no wiring
      expect(sent.$jsonTypeID).toBe("146b2d6a-0363-4698-8b2b-90517fea9f5d");
    });

    it("defensive metadata: a 409 with an unset required field → needsMetadata", async () => {
      stubFetch(async (url, init) => {
        const u = url.toString();
        const m = init?.method ?? "GET";
        const b = (init?.body as string) ?? "";
        if (u.includes("/file-system/search-file-infos"))
          return jsonResponse({ results: b.includes("Females") ? [{ id: "sr-f", name: "Females" }] : [{ id: "sr-m", name: "Males" }] });
        if (u.includes("/files/audience/metadata"))
          return jsonResponse({ items: [{ id: "mi1", name: "Campaign Code", isRequired: true, value: "", defaultValue: "" }] });
        if (u.includes("/files/audience/add-multi-filter"))
          return jsonResponse({ message: "Dynamic RPI Validation failed" }, 409);
        if (u.includes("/files/audience") && m === "GET")
          return jsonResponse(u.includes("aud-NEW") ? mfDetail : { id: "aud-1", initialProcessBlocks: [] });
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "add_audience_multi_filter", {
        audienceId: "aud-1",
        filters: [{ selectionRuleName: "Females" }, { selectionRuleName: "Males" }],
        mode: "Or",
      });
      const body = parse(res);
      expect(body.needsMetadata).toBe(true);
      expect(body.requiredMetadata[0].name).toBe("Campaign Code");
    });

    it("upfront metadata (9.4): supplied required value → SINGLE PATCH carrying overrides, no 409 round-trip", async () => {
      const calls: Call[] = [];
      stubFetch(async (url, init) => {
        const u = url.toString();
        const m = init?.method ?? "GET";
        const b = (init?.body as string) ?? "";
        calls.push({ method: m, url: u, body: b });
        if (u.includes("/file-system/search-file-infos"))
          return jsonResponse({ results: b.includes("Females") ? [{ id: "sr-f", name: "Females" }] : [{ id: "sr-m", name: "Males" }] });
        if (u.includes("/files/audience/metadata"))
          return jsonResponse({ items: [{ id: "mi1", name: "Campaign Code", isRequired: true, value: "", defaultValue: "" }] });
        if (u.includes("/files/audience/add-multi-filter"))
          return jsonResponse({ statusCode: "OK", id: "aud-NEW" });
        if (u.includes("/files/audience") && m === "GET")
          return jsonResponse(u.includes("aud-NEW") ? mfDetail : { id: "aud-1", initialProcessBlocks: [] });
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "add_audience_multi_filter", {
        audienceId: "aud-1",
        filters: [{ selectionRuleName: "Females" }, { selectionRuleName: "Males" }],
        mode: "And",
        metadata: [{ name: "Campaign Code", value: "EVALV9" }],
      });
      const body = parse(res);
      expect(body.multiFilterWired).toBe(true);
      const patches = calls.filter((c) => c.method === "PATCH" && c.url.includes("add-multi-filter"));
      expect(patches.length).toBe(1); // single PATCH, no 409-then-retry
      const sent = JSON.parse(patches[0]!.body);
      expect(sent.metaItemOverrides[0]).toMatchObject({ id: "mi1", parameterName: "Campaign Code", parameterValue: "EVALV9" });
      const metaIdx = calls.findIndex((c) => c.url.includes("/files/audience/metadata"));
      const patchIdx = calls.findIndex((c) => c.method === "PATCH" && c.url.includes("add-multi-filter"));
      expect(metaIdx).toBeLessThan(patchIdx); // read upfront, before the write
    });
  });

  describe("add_audience_split", () => {
    const filterOnly = {
      id: "aud-1",
      initialProcessBlocks: [
        { id: "fb1", name: "Filter", $jsonType: "BlockFilterJsonResponseMessage", outputs: [{ id: "o1" }], blockInput: null, filterID: "sr-f", children: [] },
      ],
    };
    const afterSplit = {
      id: "aud-NEW",
      initialProcessBlocks: [
        {
          id: "fb1", name: "Filter", $jsonType: "BlockFilterJsonResponseMessage", outputs: [{ id: "o1" }], blockInput: null, filterID: "sr-f",
          children: [
            { id: "sb1", name: "Split 1", $jsonType: "BlockSplitRuleJsonResponseMessage", blockInput: { outputID: "o1" }, outputs: [{ id: "so1", sampleName: "Output 1" }, { id: "so2", sampleName: "Output 2" }], splitDefinitions: [{ name: "Output 1", value: 50, percentVolume: "Percent" }, { name: "Output 2", value: 50, percentVolume: "Percent" }] },
          ],
        },
      ],
    };

    it("50/50 percent → wired split under the terminal, reassigned id, 2 outputs", async () => {
      const calls: Call[] = [];
      stubFetch(async (url, init) => {
        const u = url.toString();
        const m = init?.method ?? "GET";
        calls.push({ method: m, url: u, body: (init?.body as string) ?? "" });
        if (u.includes("/files/audience/add-split")) return jsonResponse({ statusCode: "OK", id: "aud-NEW" });
        if (u.includes("/files/audience") && m === "GET") return jsonResponse(u.includes("aud-NEW") ? afterSplit : filterOnly);
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "add_audience_split", {
        audienceId: "aud-1",
        splits: [{ percent: 50 }, { percent: 50 }],
      });
      const body = parse(res);
      expect(body.audienceId).toBe("aud-NEW");
      expect(body.parentBlockId).toBe("fb1");
      expect(body.blockId).toBe("sb1");
      expect(body.splitOutputs).toEqual(["Output 1", "Output 2"]);
      expect(body.splitWired).toBe(true);
      const patch = calls.find((c) => c.method === "PATCH");
      const sent = JSON.parse(patch!.body);
      expect(sent.parentBlockID).toBe("fb1");
      expect(sent.splitDefinitions).toHaveLength(2);
      expect(sent.splitDefinitions[0]).toMatchObject({ name: "Output 1", value: 50, percentVolume: "Percent" });
      expect(sent.$jsonTypeID).toBe("c65609c0-b78b-48da-9aef-d1a0c70568d5");
    });

    it("under-100 percent is VALID (not enforced to ==100)", async () => {
      stubFetch(async (url, init) => {
        const u = url.toString();
        const m = init?.method ?? "GET";
        if (u.includes("/files/audience/add-split")) return jsonResponse({ statusCode: "OK", id: "aud-NEW" });
        if (u.includes("/files/audience") && m === "GET") return jsonResponse(u.includes("aud-NEW") ? afterSplit : filterOnly);
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "add_audience_split", { audienceId: "aud-1", splits: [{ percent: 30 }, { percent: 30 }] });
      expect(res.isError).toBeUndefined();
      expect(parse(res).statusCode).toBe("OK");
    });

    const rejects: Array<[string, any[], string]> = [
      ["a single percent > 100", [{ percent: 150 }], "cannot exceed 100"],
      ["percent-without-rule sum > 100", [{ percent: 60 }, { percent: 60 }], "exceeds 100"],
      ["two include-all/rest outputs", [{}, {}], "only one include-all/rest"],
      ["rest not last", [{}, { percent: 50 }], "must be the last"],
      ["duplicate names", [{ name: "X", percent: 50 }, { name: "X", percent: 50 }], "duplicate split name"],
      ["both percent and volume", [{ percent: 50, volume: 100 }], "both percent and volume"],
    ];
    for (const [label, splits, msg] of rejects) {
      it(`rejects ${label} BEFORE hitting RPI`, async () => {
        const calls: Call[] = [];
        stubFetch(async (url, init) => {
          calls.push({ method: init?.method ?? "GET", url: url.toString(), body: "" });
          return jsonResponse({});
        });
        const { server } = buildHarness();
        const res = await invokeTool(server, "add_audience_split", { audienceId: "aud-1", splits });
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain(msg);
        // rejected client-side → no add-split PATCH was sent
        expect(calls.some((c) => c.url.includes("add-split"))).toBe(false);
      });
    }
  });

  describe("resolve_count_target — object type decides the count branch", () => {
    const aud = { id: "aud-1", name: "Females", typeName: "Audience", subTypeName: "Relational Database", parentFolderName: "Scratch" };
    const rule = { id: "sr-1", name: "Females", typeName: "Selection Rule", subTypeName: "Standard", parentFolderName: "1105" };
    const other = { id: "aud-9", name: "Females Plus", typeName: "Audience", parentFolderName: "Scratch" }; // not an exact match
    async function resolve(results: unknown[]) {
      const calls: Call[] = [];
      stubFetch(async (url, init) => {
        calls.push({ method: init?.method ?? "GET", url: url.toString(), body: (init?.body as string) ?? "" });
        return jsonResponse({ results });
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "resolve_count_target", { name: "females" });
      return { body: parse(res), calls };
    }
    it("audience FILE only → kind audience (+ searches BOTH file types)", async () => {
      const { body, calls } = await resolve([aud, other]);
      expect(body.kind).toBe("audience");
      expect(body.audienceId).toBe("aud-1");
      expect(body.selectionRuleId).toBeUndefined();
      const sent = JSON.parse(calls[0]!.body);
      expect(sent.fileTypeFilters).toEqual(["Audience", "Selection Rule"]);
      expect(sent.pageSize).toBe(255);
    });
    it("resolveRuleByName searches at RPI's max page size (255)", async () => {
      const calls: Call[] = [];
      stubFetch(async (url, init) => {
        calls.push({ method: init?.method ?? "GET", url: url.toString(), body: (init?.body as string) ?? "" });
        return jsonResponse({ results: [rule] });
      });
      const api = new RPIApiClient("https://rpi.example.com", new RPIAuthService("https://rpi.example.com", "i", "s", "p", "pp"), "t");
      expect(await resolveRuleByName(api, "tok", "Females", "t", undefined)).toEqual({ id: "sr-1" });
      expect(JSON.parse(calls[0]!.body).pageSize).toBe(255);
    });
    it("selection rule only → kind selection_rule (the 'audience' wording is ignored)", async () => {
      const { body } = await resolve([rule]);
      expect(body.kind).toBe("selection_rule");
      expect(body.selectionRuleId).toBe("sr-1");
      expect(body.next).toContain("run_selection_rule_count");
    });
    it("name exists as BOTH types → ambiguous, lists all matches with type + folder", async () => {
      const { body } = await resolve([aud, rule]);
      expect(body.kind).toBe("ambiguous");
      expect(body.matches).toEqual([
        { id: "aud-1", name: "Females", type: "Audience", subType: "Relational Database", folder: "Scratch" },
        { id: "sr-1", name: "Females", type: "Selection Rule", subType: "Standard", folder: "1105" },
      ]);
      expect(body.next).toContain("never guess");
    });
    it("two audiences with the same name → ambiguous", async () => {
      const { body } = await resolve([aud, { ...aud, id: "aud-2", parentFolderName: "Other" }]);
      expect(body.kind).toBe("ambiguous");
      expect(body.matches).toHaveLength(2);
    });
    it("no exact match → not_found", async () => {
      const { body } = await resolve([other]);
      expect(body.kind).toBe("not_found");
      expect(body.matches).toEqual([]);
    });
  });

  describe("run_audience_count", () => {
    const countResults = {
      objects: [
        { blockInstanceID: "b1", results: { results: [{ name: "Output counts", rows: [{ label: "Filter", value: 254027 }] }] } },
        { blockInstanceID: "b2", results: { results: [{ name: "Output counts", rows: [{ label: "A", value: 127014 }, { label: "B", value: 127013 }] }] } },
      ],
    };

    it("a suppression's count is what it KEEPS; `dropped` is what it removed, from the output it reads", async () => {
      // Live: Filter 1 = 55,168, Suppression 1 = 40,069. The suppression REMOVED
      // 15,099; 40,069 is what it kept. The description once called the suppression
      // count its "drop-off", so a rep would have reported 40,069 as removed.
      const detail = {
        id: "aud-1",
        initialProcessBlocks: [
          {
            id: "f1", name: "Filter 1", filterID: "rule-a",
            outputs: [{ outputID: "o-f1", sampleName: "Filter 1" }],
            children: [
              {
                id: "s1", name: "Suppression 1", suppressions: [{ suppressionRule: { id: "rule-b" } }],
                blockInput: { outputID: "o-f1" },
                outputs: [{ outputID: "o-s1", sampleName: "Suppression 1" }],
                children: [
                  {
                    id: "p1", name: "Split 1", splitDefinitions: [{}, {}],
                    blockInput: { outputID: "o-s1" },
                    outputs: [{ outputID: "o-a", sampleName: "A" }, { outputID: "o-b", sampleName: "B" }],
                  },
                ],
              },
            ],
          },
        ],
      };
      const results = {
        objects: [
          { blockInstanceID: "b1", results: { results: [{ name: "Output counts", rows: [{ label: "Filter 1", value: 55168 }] }] } },
          { blockInstanceID: "b2", results: { results: [{ name: "Output counts", rows: [{ label: "Suppression 1", value: 40069 }] }] } },
          { blockInstanceID: "b3", results: { results: [{ name: "Output counts", rows: [{ label: "A", value: 20035 }, { label: "B", value: 20034 }] }] } },
        ],
      };
      stubFetch(async (url) => {
        const u = url.toString();
        if (u.includes("/activate-workflow-association-test"))
          return jsonResponse({ workflowAssociationID: "wa1", workflowAssociationInstanceID: 3997 });
        if (u.includes("/activity/status"))
          return jsonResponse({ dataflowInternalStatus: "Completed", activityID: "wa1" });
        if (u.includes("/blocks-instance-results")) return jsonResponse(results);
        if (u.includes("/client/files/audience")) return jsonResponse(detail);
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const body = parse(await invokeTool(server, "run_audience_count", { audienceId: "aud-1" }));
      expect(body.counts).toEqual([
        { output: "Filter 1", count: 55168 },
        { output: "Suppression 1", count: 40069, dropped: 15099, from: "Filter 1" },
        { output: "A", count: 20035 },
        { output: "B", count: 20034 },
      ]);
      const description = (server as unknown as { _registeredTools: Record<string, { description?: string }> })
        ._registeredTools.run_audience_count!.description!;
      expect(description).not.toContain("a suppression's drop-off");
      expect(description).toContain("the records it KEEPS");
    });

    it("starts a SANDBOX count, polls to Completed, returns per-output counts", async () => {
      const calls: Call[] = [];
      stubFetch(async (url, init) => {
        const u = url.toString();
        const m = init?.method ?? "GET";
        calls.push({ method: m, url: u, body: (init?.body as string) ?? "" });
        if (u.includes("/activate-workflow-association-test"))
          return jsonResponse({ workflowAssociationID: "wa1", workflowAssociationInstanceID: 3997 });
        if (u.includes("/activity/status"))
          return jsonResponse({ dataflowInternalStatus: "Completed", activityID: "wa1" });
        if (u.includes("/blocks-instance-results")) return jsonResponse(countResults);
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "run_audience_count", { audienceId: "aud-1" });
      const body = parse(res);
      expect(body.status).toBe("Completed");
      expect(body.counts).toEqual([
        { output: "Filter", count: 254027 },
        { output: "A", count: 127014 },
        { output: "B", count: 127013 },
      ]);
      // start is ALWAYS sandbox
      const start = calls.find((c) => c.url.includes("/activate-workflow-association-test"));
      expect(JSON.parse(start!.body)).toMatchObject({ id: "aud-1", isSandBox: true });
    });

    it("returns a clear failure when the count workflow reports Failed", async () => {
      stubFetch(async (url) => {
        const u = url.toString();
        if (u.includes("/activate-workflow-association-test"))
          return jsonResponse({ workflowAssociationID: "wa1", workflowAssociationInstanceID: 3997 });
        if (u.includes("/activity/status")) return jsonResponse({ dataflowInternalStatus: "Failed" });
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "run_audience_count", { audienceId: "aud-1" });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("Audience count failed");
    });

    it("surfaces a CLEAR timeout message (does not hang) when the count exceeds the budget", async () => {
      stubFetch(async (url) => {
        const u = url.toString();
        if (u.includes("/activate-workflow-association-test"))
          return jsonResponse({ workflowAssociationID: "wa1", workflowAssociationInstanceID: 3997 });
        if (u.includes("/activity/status")) return jsonResponse({ dataflowInternalStatus: "Executing" });
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "run_audience_count", { audienceId: "aud-1", timeoutSeconds: 5 });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("too large/slow to count in-line");
    }, 15000);
  });

  describe("a call RPI does not answer in time", () => {
    it("tells the rep in plain words that the change may have been made, and to read before retrying", async () => {
      // Live: remove_audience_block answered "The operation timed out." after 122 s,
      // and the block was in fact removed.
      const detail = {
        id: "aud-1",
        initialProcessBlocks: [
          {
            id: "f1", name: "Filter 1", filterID: "rule-a",
            outputs: [{ outputID: "o-f1", sampleName: "Filter 1" }],
            children: [
              {
                id: "p1", name: "Split 1", splitDefinitions: [{}, {}],
                blockInput: { outputID: "o-f1" },
                outputs: [{ outputID: "o-a", sampleName: "A" }, { outputID: "o-b", sampleName: "B" }],
              },
            ],
          },
        ],
      };
      stubFetch(async (url, init) => {
        if ((init?.method ?? "GET") === "PATCH")
          throw Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
        if (url.toString().includes("/client/files/audience")) return jsonResponse(detail);
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "remove_audience_block", { audienceId: "aud-1", blockType: "split" });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toBe(`Error removing audience block: ${TIMEOUT_TEXT}`);
    });

    it("the upstream bound's timeout reads the same way", () => {
      expect(isTimeout(new Error("RPI API request timed out after 120s"))).toBe(true);
      expect(isTimeout(Object.assign(new Error("The operation timed out."), { name: "TimeoutError" }))).toBe(true);
      expect(isTimeout(new Error("RPI API error: 404 Not Found"))).toBe(false);
      expect(isTimeout(new Error("Polling timed out after 5000ms"))).toBe(false);
    });
  });

  describe("delete_audience — fire-and-verify", () => {
    it("confirms removal by read-back (get-by-id 404 → gone)", async () => {
      stubFetch(async (url, init) => {
        const u = url.toString();
        const method = init?.method ?? "GET";
        if (method === "DELETE") return jsonResponse({ statusCode: "OK" });
        if (method === "GET" && u.includes("/files/audience"))
          return jsonResponse({ message: "not found" }, 404);
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "delete_audience", { audienceId: "aud-1" });
      const body = parse(res);
      expect(body.deleted).toBe(true);
      expect(body.confirmed).toBe(true);
      expect(body.id).toBe("aud-1");
    });

    it("reports alreadyGone on a 409 delete", async () => {
      stubFetch(async (url, init) => {
        if ((init?.method ?? "GET") === "DELETE")
          return jsonResponse({ message: "already gone" }, 409);
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "delete_audience", { audienceId: "aud-gone" });
      const body = parse(res);
      expect(body.deleted).toBe(true);
      expect(body.alreadyGone).toBe(true);
      expect(body.confirmed).toBe(true);
    });

    it("a refused delete (409, the audience still reads back) is an error, never a false success", async () => {
      stubFetch(async (url, init) => {
        if ((init?.method ?? "GET") === "DELETE")
          return jsonResponse({ message: "File has dependent files" }, 409);
        if (url.toString().includes("/files/audience")) return jsonResponse({ id: "aud-held" });
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const res = await invokeTool(server, "delete_audience", { audienceId: "aud-held" });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("refused the delete");
    });

    it("a hung DELETE with the audience still there → still_present with the one next step, inside the tool's deadline", async () => {
      // Live: RPI held a DELETE for the full wait and the tool then ran to 269 s,
      // past the client's 240 s. The read-back must stop at the deadline, and the
      // answer must not claim the delete is "likely still finishing".
      const saved = { ...DELETE_VERIFY };
      DELETE_VERIFY.intervalMs = 300_000;
      DELETE_VERIFY.maxChecks = 3;
      let deleted = false;
      stubFetch(async (url, init) => {
        if ((init?.method ?? "GET") === "DELETE") {
          deleted = true;
          throw Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
        }
        if (url.toString().includes("/files/audience")) return jsonResponse({ id: "aud-held" });
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const realNow = Date.now;
      const t0 = realNow();
      Date.now = () => (deleted ? realNow() + 200_000 : realNow());
      try {
        const body = parse(await invokeTool(server, "delete_audience", { audienceId: "aud-held" }));
        expect(body).toMatchObject({ deleted: false, confirmed: false, status: "still_present" });
        expect(body.note).toBe(
          "RPI did not confirm the delete in time. It may still be finishing, or an interaction uses the audience. Check again in a minute with get_audience_by_id; if it's still there, remove it from that interaction first, then delete again.",
        );
        expect(body.note).not.toContain("did not delete");
        expect(body.note).not.toContain("likely still finishing");
        expect(body.note).not.toContain("timed out");
      } finally {
        Date.now = realNow;
        Object.assign(DELETE_VERIFY, saved);
      }
      expect(realNow() - t0).toBeLessThan(5_000);
    }, 20_000);
  });
});
