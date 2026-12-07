/**
 * Unit tests for the selection rules tools. Verifies each tool hits the
 * correct RPI path, that subTypeFilters passes through when provided, and
 * that the Basic vs Standard detail endpoints are distinct.
 */
import { describe, it, expect, afterEach, beforeEach, mock } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RPIApiClient } from "../client/rpi-api.js";
import { RPIAuthService } from "../client/rpi-auth.js";
import { DELETE_TOOL_BUDGET_MS, DELETE_VERIFY_RESERVE_MS, deleteCallTimeoutMs, deleteDeadline, verifyReadTimeoutMs } from "../tools/delete-budget.js";
import {
  registerSelectionRuleTools,
  WRITE_CALL_TIMEOUT_MS,
  DELETE_CALL_TIMEOUT_MS,
} from "../tools/selection-rules.js";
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
  const api = new RPIApiClient(
    "https://rpi.example.com",
    auth,
    "tenant-default",
  );
  registerSelectionRuleTools(server, api);
  return { server };
}

describe("selection rules tools", () => {
  afterEach(() => restoreFetch());

  // -------------------------------------------------------------------------
  // list_selection_rules
  // -------------------------------------------------------------------------
  describe("list_selection_rules", () => {
    it("POSTs search-file-infos with fileTypeFilters=['Selection Rule']", async () => {
      let capturedUrl = "";
      let capturedBody = "";
      stubFetch(async (url, init) => {
        capturedUrl = url.toString();
        capturedBody = init?.body as string;
        return jsonResponse({ results: [] });
      });
      const { server } = buildHarness();
      await invokeTool(server, "list_selection_rules", {
        pageNumber: 1,
        pageSize: 20,
      });
      expect(capturedUrl).toBe(
        "https://rpi.example.com/api/v2/client/file-system/search-file-infos",
      );
      expect(JSON.parse(capturedBody).fileTypeFilters).toEqual([
        "Selection Rule",
      ]);
    });

    it("returns card shape {id, name, description, parentFolderName, subTypeName} by default", async () => {
      stubFetch(async () =>
        jsonResponse({
          results: [
            {
              id: "r1",
              name: "Segment A",
              description: "desc",
              parentFolderName: "Segments",
              subTypeName: "Basic",
              dateModified: "2026-01-01",
              extra: "noise",
            },
          ],
        }),
      );
      const { server } = buildHarness();
      const result = await invokeTool(server, "list_selection_rules", {
        pageNumber: 1,
        pageSize: 20,
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.results[0]).toEqual({
        id: "r1",
        name: "Segment A",
        description: "desc",
        parentFolderName: "Segments",
        subTypeName: "Basic",
      });
      expect(parsed.results[0].dateModified).toBeUndefined();
      expect(parsed.results[0].extra).toBeUndefined();
    });

    it("does not include subTypeFilters when subType is omitted", async () => {
      let capturedBody = "";
      stubFetch(async (_url, init) => {
        capturedBody = init?.body as string;
        return jsonResponse({ results: [] });
      });
      const { server } = buildHarness();
      await invokeTool(server, "list_selection_rules", {
        pageNumber: 1,
        pageSize: 20,
      });
      expect(JSON.parse(capturedBody).subTypeFilters).toBeUndefined();
    });

    it("passes subType='Basic' through as subTypeFilters", async () => {
      let capturedBody = "";
      stubFetch(async (_url, init) => {
        capturedBody = init?.body as string;
        return jsonResponse({ results: [] });
      });
      const { server } = buildHarness();
      await invokeTool(server, "list_selection_rules", {
        pageNumber: 1,
        pageSize: 20,
        subType: "Basic",
      });
      expect(JSON.parse(capturedBody).subTypeFilters).toEqual(["Basic"]);
    });

    it("passes subType='Standard' through as subTypeFilters", async () => {
      let capturedBody = "";
      stubFetch(async (_url, init) => {
        capturedBody = init?.body as string;
        return jsonResponse({ results: [] });
      });
      const { server } = buildHarness();
      await invokeTool(server, "list_selection_rules", {
        pageNumber: 1,
        pageSize: 20,
        subType: "Standard",
      });
      expect(JSON.parse(capturedBody).subTypeFilters).toEqual(["Standard"]);
    });

    it("rejects invalid subType values (e.g. 'basic' lowercase)", async () => {
      stubFetch(() => jsonResponse({ results: [] }));
      const { server } = buildHarness();
      const result = await invokeTool(server, "list_selection_rules", {
        pageNumber: 1,
        pageSize: 20,
        subType: "basic", // should fail zod enum validation
      });
      expect(result.isError).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // get_selection_rule_by_name
  // -------------------------------------------------------------------------
  describe("get_selection_rule_by_name", () => {
    it("returns a single-entry matches[] with fullPath + subTypeName for one exact CI-name hit", async () => {
      stubFetch(async (url) => {
        if (url.toString().includes("search-file-infos")) {
          return jsonResponse({
            results: [
              { id: "r1", name: "Other", subTypeName: "Basic" },
              { id: "r2", name: "VIP Segment", subTypeName: "Standard" },
            ],
          });
        }
        const id = new URL(url).searchParams.get("ID");
        return jsonResponse({
          id,
          fullPath: id === "r2" ? "\\Segments\\VIP Segment" : "",
        });
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "get_selection_rule_by_name", {
        name: "vip segment",
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.found).toBe(true);
      expect(parsed.matches).toHaveLength(1);
      expect(parsed.matches[0].id).toBe("r2");
      expect(parsed.matches[0].subTypeName).toBe("Standard");
      expect(parsed.matches[0].fullPath).toBe("\\Segments\\VIP Segment");
    });

    it("returns ALL matches with fullPath when multiple share the exact name (different folders)", async () => {
      const PATHS: Record<string, string> = {
        r1: "\\Marketing\\Females",
        r2: "\\Archive\\Females",
      };
      stubFetch(async (url) => {
        if (url.toString().includes("search-file-infos")) {
          return jsonResponse({
            results: [
              { id: "r1", name: "Females", subTypeName: "Standard" },
              { id: "r2", name: "Females", subTypeName: "Basic" },
              { id: "r3", name: "Females Over 30", subTypeName: "Standard" },
            ],
          });
        }
        const id = new URL(url).searchParams.get("ID");
        return jsonResponse({ id, fullPath: PATHS[id!] ?? "" });
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "get_selection_rule_by_name", {
        name: "Females",
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.found).toBe(true);
      expect(parsed.matches).toHaveLength(2);
      const ids = parsed.matches.map((m: { id: string }) => m.id).sort();
      expect(ids).toEqual(["r1", "r2"]);
      // Full paths resolved per match so the LLM can disambiguate.
      const paths = parsed.matches
        .map((m: { fullPath: string }) => m.fullPath)
        .sort();
      expect(paths).toEqual(["\\Archive\\Females", "\\Marketing\\Females"]);
    });

    it("scopes the search when subType is provided", async () => {
      let capturedBody = "";
      stubFetch(async (_url, init) => {
        capturedBody = init?.body as string;
        return jsonResponse({ results: [] });
      });
      const { server } = buildHarness();
      await invokeTool(server, "get_selection_rule_by_name", {
        name: "VIP",
        subType: "Basic",
      });
      expect(JSON.parse(capturedBody).subTypeFilters).toEqual(["Basic"]);
    });

    it("returns found=false when no match", async () => {
      stubFetch(async () => jsonResponse({ results: [] }));
      const { server } = buildHarness();
      const result = await invokeTool(server, "get_selection_rule_by_name", {
        name: "does-not-exist",
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.found).toBe(false);
      expect(parsed.matches).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // get_basic_selection_rule_by_id
  // -------------------------------------------------------------------------
  describe("get_basic_selection_rule_by_id", () => {
    it("GETs document-database-decision with ID query", async () => {
      let capturedUrl = "";
      stubFetch((url) => {
        capturedUrl = url.toString();
        return jsonResponse({ id: "r1", name: "Basic" });
      });
      const { server } = buildHarness();
      await invokeTool(server, "get_basic_selection_rule_by_id", {
        selectionRuleId: "r1",
      });
      expect(capturedUrl).toBe(
        "https://rpi.example.com/api/v2/client/files/document-database-decision?ID=r1",
      );
    });
  });

  // -------------------------------------------------------------------------
  // get_standard_selection_rule_by_id
  // -------------------------------------------------------------------------
  describe("get_standard_selection_rule_by_id", () => {
    it("GETs standard-selection-rule with ID query (distinct from basic)", async () => {
      let capturedUrl = "";
      stubFetch((url) => {
        capturedUrl = url.toString();
        return jsonResponse({ id: "r2", name: "Standard" });
      });
      const { server } = buildHarness();
      await invokeTool(server, "get_standard_selection_rule_by_id", {
        selectionRuleId: "r2",
      });
      expect(capturedUrl).toBe(
        "https://rpi.example.com/api/v2/client/files/standard-selection-rule?ID=r2",
      );
    });
  });

  // -------------------------------------------------------------------------
  // list_basic_selection_rule_document_definitions
  // -------------------------------------------------------------------------
  describe("list_basic_selection_rule_document_definitions", () => {
    it("GETs the document-definitions endpoint with no query params", async () => {
      let capturedUrl = "";
      stubFetch((url) => {
        capturedUrl = url.toString();
        return jsonResponse({ objects: [] });
      });
      const { server } = buildHarness();
      await invokeTool(
        server,
        "list_basic_selection_rule_document_definitions",
        { pageNumber: 1, pageSize: 20 },
      );
      expect(capturedUrl).toBe(
        "https://rpi.example.com/api/v2/client/files/document-database-decision/document-definitions",
      );
    });

    it("filters by nameFilter (CI substring) client-side", async () => {
      stubFetch(() =>
        jsonResponse({
          objects: [
            { id: "1", name: "Customer Profile" },
            { id: "2", name: "Order History" },
            { id: "3", name: "customer preferences" },
          ],
        }),
      );
      const { server } = buildHarness();
      const result = await invokeTool(
        server,
        "list_basic_selection_rule_document_definitions",
        { pageNumber: 1, pageSize: 20, nameFilter: "CUSTOMER" },
      );
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.totalCount).toBe(2);
      expect(parsed.results.map((r: any) => r.id).sort()).toEqual(["1", "3"]);
    });

    it("paginates client-side (pageNumber=2, pageSize=5)", async () => {
      const objects = Array.from({ length: 12 }, (_, i) => ({
        id: String(i + 1),
        name: `Def${i + 1}`,
      }));
      stubFetch(() => jsonResponse({ objects }));
      const { server } = buildHarness();
      const result = await invokeTool(
        server,
        "list_basic_selection_rule_document_definitions",
        { pageNumber: 2, pageSize: 5 },
      );
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.totalCount).toBe(12);
      expect(parsed.results.map((r: any) => r.id)).toEqual([
        "6",
        "7",
        "8",
        "9",
        "10",
      ]);
    });

    it("falls back gracefully when RPI uses 'results' envelope key", async () => {
      stubFetch(() =>
        jsonResponse({
          results: [{ id: "1", name: "Def1" }],
        }),
      );
      const { server } = buildHarness();
      const result = await invokeTool(
        server,
        "list_basic_selection_rule_document_definitions",
        { pageNumber: 1, pageSize: 20 },
      );
      expect(JSON.parse(result.content[0].text).totalCount).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // X-ClientID plumbing (spot check one sub-resource)
  // -------------------------------------------------------------------------
  describe("X-ClientID header", () => {
    it("uses per-call clientId override on get_basic_selection_rule_by_id", async () => {
      let headers: Record<string, string> = {};
      stubFetch((_url, init) => {
        headers = (init?.headers as Record<string, string>) ?? {};
        return jsonResponse({ id: "r1" });
      });
      const { server } = buildHarness();
      await invokeTool(server, "get_basic_selection_rule_by_id", {
        selectionRuleId: "r1",
        clientId: "override-tenant",
      });
      expect(headers["X-ClientID"]).toBe("override-tenant");
    });

    it("uses defaultClientId on list when no override", async () => {
      let headers: Record<string, string> = {};
      stubFetch((_url, init) => {
        headers = (init?.headers as Record<string, string>) ?? {};
        return jsonResponse({ results: [] });
      });
      const { server } = buildHarness();
      await invokeTool(server, "list_selection_rules", {
        pageNumber: 1,
        pageSize: 20,
      });
      expect(headers["X-ClientID"]).toBe("tenant-default");
    });
  });

  // -------------------------------------------------------------------------
  // Verbose filtering
  // -------------------------------------------------------------------------
  describe("verbose filtering", () => {
    it("strips $jsonType from get_standard_selection_rule_by_id by default", async () => {
      stubFetch(() =>
        jsonResponse({
          $jsonType: "StandardRule",
          id: "r1",
          name: "VIP",
        }),
      );
      const { server } = buildHarness();
      const result = await invokeTool(
        server,
        "get_standard_selection_rule_by_id",
        { selectionRuleId: "r1" },
      );
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.$jsonType).toBeUndefined();
      expect(parsed.name).toBe("VIP");
    });

    it("preserves $jsonType when verbose=true", async () => {
      stubFetch(() =>
        jsonResponse({
          $jsonType: "StandardRule",
          id: "r1",
          name: "VIP",
        }),
      );
      const { server } = buildHarness();
      const result = await invokeTool(
        server,
        "get_standard_selection_rule_by_id",
        { selectionRuleId: "r1", verbose: true },
      );
      expect(JSON.parse(result.content[0].text).$jsonType).toBe("StandardRule");
    });
  });

  // -------------------------------------------------------------------------
  // Error handling
  // -------------------------------------------------------------------------
  describe("error handling", () => {
    it("returns isError=true on non-2xx response", async () => {
      stubFetch(() => new Response("boom", { status: 500 }));
      const { server } = buildHarness();
      const result = await invokeTool(server, "get_basic_selection_rule_by_id", {
        selectionRuleId: "r1",
      });
      expect(result.isError).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // parentFolderName resolution — resolves via list_folders' own
  // id, NOT get_folder_by_full_path (whose FullPath format 404'd in a live test).
  // -------------------------------------------------------------------------
  describe("create_entire_selection_rule — parentFolderName resolution", () => {
    // A two-node tree: root "Scratch Root" + child "Scratch Child", plus a
    // duplicate-named pair "Dup" under two parents for the ambiguity case.
    // by-fullpath is the FAST PATH (perf fix): it resolves exact paths; unknown
    // paths 404 and fall through to the tree-walk fallback (ambiguity/not-found).
    const BY_FULLPATH: Record<string, string> = {
      "Scratch Root": "root-guid",
      "Scratch Root\\Scratch Child": "child-guid",
    };
    function stubFolderTree(opts: {
      onCreate?: (body: any) => void;
      byFullPathHit?: (path: string) => void;
    } = {}) {
      stubFetch(async (rawUrl, init) => {
        const url = rawUrl.toString();
        if (url.includes("/folder/by-fullpath")) {
          const path = new URL(url).searchParams.get("FullPath") ?? "";
          opts.byFullPathHit?.(path);
          const id = BY_FULLPATH[path];
          return id
            ? jsonResponse({ id })
            : new Response("not found", { status: 404 });
        }
        if (url.includes("/folders/root-folders")) {
          return jsonResponse({
            folders: [
              { id: "root-guid", name: "Scratch Root", fullPath: "Scratch Root\\" },
              { id: "a-guid", name: "A", fullPath: "A\\" },
              { id: "b-guid", name: "B", fullPath: "B\\" },
            ],
          });
        }
        if (url.includes("/folders/subfolders")) {
          if (url.includes("root-guid"))
            return jsonResponse({
              folders: [
                {
                  id: "child-guid",
                  name: "Scratch Child",
                  fullPath: "Scratch Root\\Scratch Child\\",
                },
              ],
            });
          if (url.includes("a-guid"))
            return jsonResponse({
              folders: [{ id: "dup-a", name: "Dup", fullPath: "A\\Dup\\" }],
            });
          if (url.includes("b-guid"))
            return jsonResponse({
              folders: [{ id: "dup-b", name: "Dup", fullPath: "B\\Dup\\" }],
            });
          return jsonResponse({ folders: [] });
        }
        if (url.includes("/standard-selection-rule/advance-entire-rule")) {
          opts.onCreate?.(init?.body ? JSON.parse(String(init.body)) : {});
          return jsonResponse({ id: "new-rule", statusCode: "Created" });
        }
        return jsonResponse({});
      });
    }

    const inListCriteria = [{ attributeColumnID: "attr-guid", inListValues: ["F"] }];

    it("a bare NAME resolves via the by-fullpath fast path (no tree walk)", async () => {
      let createdBody: any = null;
      let walked = false;
      stubFetch(async (rawUrl, init) => {
        const url = rawUrl.toString();
        if (url.includes("/folders/")) walked = true; // root-folders/subfolders
        if (url.includes("/folder/by-fullpath")) {
          const path = new URL(url).searchParams.get("FullPath") ?? "";
          return path === "Scratch Root"
            ? jsonResponse({ id: "root-guid" })
            : new Response("not found", { status: 404 });
        }
        if (url.includes("advance-entire-rule")) {
          createdBody = init?.body ? JSON.parse(String(init.body)) : {};
          return jsonResponse({ id: "new-rule", statusCode: "Created" });
        }
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "create_entire_selection_rule", {
        name: "R",
        parentFolderName: "Scratch Root",
        resolutionLevelIDOrName: "Golden Record Summary",
        criteria: inListCriteria,
      });
      expect(result.isError).toBeUndefined();
      expect(createdBody.parentFolderID).toBe("root-guid");
      expect(walked).toBe(false); // fast path — no tree walk
    });

    it("a nested PATH resolves via by-fullpath (normalized: leading slash + '/' tolerated)", async () => {
      let createdBody: any = null;
      let seenPath = "";
      stubFolderTree({
        onCreate: (b) => (createdBody = b),
        byFullPathHit: (p) => (seenPath = p),
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "create_entire_selection_rule", {
        name: "R",
        parentFolderName: "/Scratch Root/Scratch Child",
        resolutionLevelIDOrName: "Golden Record Summary",
        criteria: inListCriteria,
      });
      expect(result.isError).toBeUndefined();
      expect(seenPath).toBe("Scratch Root\\Scratch Child"); // normalized
      expect(createdBody.parentFolderID).toBe("child-guid");
    });

    it("a soft-deleted by-fullpath hit falls through to the walk (the live folder's id is used)", async () => {
      let createdBody: any = null;
      stubFetch(async (rawUrl, init) => {
        const url = rawUrl.toString();
        if (url.includes("/folder/by-fullpath"))
          return jsonResponse({ id: "deleted-guid", name: "Scratch Root", isDeleted: true });
        if (url.includes("/folders/root-folders"))
          return jsonResponse({ folders: [{ id: "root-guid", name: "Scratch Root", fullPath: "Scratch Root\\" }] });
        if (url.includes("/folders/subfolders")) return jsonResponse({ folders: [] });
        if (url.includes("advance-entire-rule")) {
          createdBody = init?.body ? JSON.parse(String(init.body)) : {};
          return jsonResponse({ id: "new-rule", statusCode: "Created" });
        }
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "create_entire_selection_rule", {
        name: "R",
        parentFolderName: "Scratch Root",
        resolutionLevelIDOrName: "Golden Record Summary",
        criteria: inListCriteria,
      });
      expect(result.isError).toBeUndefined();
      expect(createdBody.parentFolderID).toBe("root-guid");
    });

    it("an ambiguous NAME (by-fullpath 404 → walk) errors + does NOT create", async () => {
      let created = false;
      stubFolderTree({ onCreate: () => (created = true) }); // "Dup" not in BY_FULLPATH → 404 → walk finds two
      const { server } = buildHarness();
      const result = await invokeTool(server, "create_entire_selection_rule", {
        name: "R",
        parentFolderName: "Dup",
        resolutionLevelIDOrName: "Golden Record Summary",
        criteria: inListCriteria,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text.toLowerCase()).toContain("ambiguous");
      expect(created).toBe(false);
    });

    it("a not-found NAME (by-fullpath 404 → walk 0) errors + does NOT create", async () => {
      let created = false;
      stubFolderTree({ onCreate: () => (created = true) });
      const { server } = buildHarness();
      const result = await invokeTool(server, "create_entire_selection_rule", {
        name: "R",
        parentFolderName: "No Such Folder",
        resolutionLevelIDOrName: "Golden Record Summary",
        criteria: inListCriteria,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text.toLowerCase()).toContain("not found");
      expect(created).toBe(false);
    });

    it("attributeName lookup uses a server-side searchString filter + table-scopes the match", async () => {
      let attrSearchString: string | undefined;
      let createdBody: any = null;
      stubFetch(async (rawUrl, init) => {
        const url = rawUrl.toString();
        if (url.includes("/folder/by-fullpath"))
          return jsonResponse({ id: "root-guid" });
        if (url.includes("/configuration/resolution-levels"))
          return jsonResponse({
            objects: [
              {
                id: "lvl-1",
                name: "Golden Record Summary",
                defaultTable: { tableName: "GRS_TABLE" },
              },
            ],
          });
        if (url.includes("/client/files/attributes")) {
          attrSearchString = init?.body
            ? JSON.parse(String(init.body)).searchString
            : undefined;
          // two "Gender Code" attrs on different tables — scope picks the level's
          return jsonResponse({
            results: [
              { id: "gc-other", name: "Gender Code", dataType: "String", tableName: "OTHER" },
              { id: "gc-grs", name: "Gender Code", dataType: "String", tableName: "GRS_TABLE" },
            ],
            numberOfPages: 1,
          });
        }
        if (url.includes("advance-entire-rule")) {
          createdBody = init?.body ? JSON.parse(String(init.body)) : {};
          return jsonResponse({ id: "new-rule", statusCode: "Created" });
        }
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "create_entire_selection_rule", {
        name: "R",
        parentFolderName: "Scratch Root",
        resolutionLevelIDOrName: "Golden Record Summary",
        criteria: [{ attributeName: "Gender Code", operator: "EqualTo", value: "F" }],
      });
      expect(result.isError).toBeUndefined();
      // server-side filter — NOT an empty full-scan
      expect(attrSearchString).toBe("Gender Code");
      // table-scoped to the level's table (GRS_TABLE), not the OTHER-table dup
      expect(createdBody.criteriaRuleItems[0].attributeColumnID).toBe("gc-grs");
    });

    it("passing BOTH parentFolderID and parentFolderName errors", async () => {
      stubFolderTree();
      const { server } = buildHarness();
      const result = await invokeTool(server, "create_entire_selection_rule", {
        name: "R",
        parentFolderID: "explicit-guid",
        parentFolderName: "Scratch Root",
        resolutionLevelIDOrName: "Golden Record Summary",
        criteria: inListCriteria,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text.toLowerCase()).toContain("not both");
    });

    it("parentFolderID still works unchanged (no folder lookup)", async () => {
      let createdBody: any = null;
      let listed = false;
      stubFetch(async (rawUrl, init) => {
        const url = rawUrl.toString();
        if (url.includes("/folders/")) listed = true;
        if (url.includes("advance-entire-rule")) {
          createdBody = init?.body ? JSON.parse(String(init.body)) : {};
          return jsonResponse({ id: "new-rule", statusCode: "Created" });
        }
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "create_entire_selection_rule", {
        name: "R",
        parentFolderID: "explicit-guid",
        resolutionLevelIDOrName: "Golden Record Summary",
        criteria: inListCriteria,
      });
      expect(result.isError).toBeUndefined();
      expect(createdBody.parentFolderID).toBe("explicit-guid");
      expect(listed).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // NULL criterion — IS NULL / IS NOT NULL leaf.
  // -------------------------------------------------------------------------
  describe("create_entire_selection_rule — NULL criterion", () => {
    function stubCreate(onCreate: (body: any) => void) {
      stubFetch(async (rawUrl, init) => {
        const url = rawUrl.toString();
        if (url.includes("/folder/by-fullpath")) return jsonResponse({ id: "root-guid" });
        if (url.includes("advance-entire-rule")) {
          onCreate(init?.body ? JSON.parse(String(init.body)) : {});
          return jsonResponse({ id: "new-rule", statusCode: "Created" });
        }
        return jsonResponse({});
      });
    }

    it("isNull:true → Null criterion type + inclusionRule Include (IS NULL), no operator/value", async () => {
      let body: any = null;
      stubCreate((b) => (body = b));
      const { server } = buildHarness();
      const result = await invokeTool(server, "create_entire_selection_rule", {
        name: "R",
        parentFolderName: "Scratch Root",
        resolutionLevelIDOrName: "Golden Record Summary",
        criteria: [{ attributeColumnID: "attr-guid", isNull: true }],
      });
      expect(result.isError).toBeUndefined();
      const item = body.criteriaRuleItems[0];
      expect(item.$jsonType).toBe("CriterionNullSelectionRuleJsonRequestMessage");
      expect(item.inclusionRule).toBe("Include");
      expect(item.operator).toBeUndefined();
      expect(item.attributeConstant).toBeUndefined();
      expect(item.constantValueList).toBeUndefined();
    });

    it("isNull:false → inclusionRule Exclude (IS NOT NULL)", async () => {
      let body: any = null;
      stubCreate((b) => (body = b));
      const { server } = buildHarness();
      const result = await invokeTool(server, "create_entire_selection_rule", {
        name: "R",
        parentFolderName: "Scratch Root",
        resolutionLevelIDOrName: "Golden Record Summary",
        criteria: [{ attributeColumnID: "attr-guid", isNull: false }],
      });
      expect(result.isError).toBeUndefined();
      const item = body.criteriaRuleItems[0];
      expect(item.$jsonType).toBe("CriterionNullSelectionRuleJsonRequestMessage");
      expect(item.inclusionRule).toBe("Exclude");
    });

    it("XOR guard: isNull + operator/value → EXACTLY ONE shape error, no create", async () => {
      let created = false;
      stubCreate(() => (created = true));
      const { server } = buildHarness();
      const result = await invokeTool(server, "create_entire_selection_rule", {
        name: "R",
        parentFolderName: "Scratch Root",
        resolutionLevelIDOrName: "Golden Record Summary",
        criteria: [
          { attributeColumnID: "attr-guid", isNull: true, operator: "EqualTo", value: "F" },
        ],
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text.toLowerCase()).toContain("exactly one shape");
      expect(created).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // delete_selection_rule — long budget + fire-and-verify.
  // RPI completes a slow delete server-side even after the client aborts, so the
  // tool verifies removal by read-back and reports the TRUE outcome.
  // -------------------------------------------------------------------------
  describe("delete_selection_rule — budget + fire-and-verify", () => {
    // Keep the verify poll fast in tests (production defaults are 6s × 3).
    const savedVerify = { ...DELETE_VERIFY };
    beforeEach(() => {
      DELETE_VERIFY.intervalMs = 1;
      DELETE_VERIFY.maxChecks = 2;
    });
    afterEach(() => {
      Object.assign(DELETE_VERIFY, savedVerify);
    });

    const RID = "rule-guid-1";
    // Route DELETE vs the verify GET on the same path by HTTP method.
    function stubDelete(opts: {
      onDelete: () => Response | Promise<Response> | never;
      getPresent: boolean; // true → read-back still returns the rule
    }) {
      stubFetch(async (rawUrl, init) => {
        const url = rawUrl.toString();
        const method = (init?.method || "GET").toUpperCase();
        if (url.includes("standard-selection-rule") && method === "DELETE") {
          return opts.onDelete();
        }
        if (url.includes("standard-selection-rule") && method === "GET") {
          return opts.getPresent
            ? jsonResponse({ id: RID, name: "R" })
            : new Response("not found", { status: 404 });
        }
        return jsonResponse({});
      });
    }

    it("delete uses the longer (~210s) budget, not the 120s create budget", () => {
      expect(DELETE_CALL_TIMEOUT_MS).toBe(210_000);
      expect(DELETE_CALL_TIMEOUT_MS).toBeGreaterThan(WRITE_CALL_TIMEOUT_MS);
    });

    it("DELETE returns then read-back is gone → deleted + confirmed", async () => {
      stubDelete({ onDelete: () => jsonResponse({ statusCode: "OK" }), getPresent: false });
      const { server } = buildHarness();
      const result = await invokeTool(server, "delete_selection_rule", {
        selectionRuleId: RID,
      });
      const body = JSON.parse(result.content[0].text);
      expect(result.isError).toBeUndefined();
      expect(body).toMatchObject({ deleted: true, id: RID, confirmed: true });
    });

    it("already-gone (409 on delete) → idempotent success, no false error", async () => {
      stubDelete({
        onDelete: () => new Response("gone", { status: 409 }),
        getPresent: false,
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "delete_selection_rule", {
        selectionRuleId: RID,
      });
      const body = JSON.parse(result.content[0].text);
      expect(result.isError).toBeUndefined();
      expect(body).toMatchObject({ deleted: true, alreadyGone: true, confirmed: true });
    });

    it("a refused delete (409, the rule still reads back) is an error, never a false success", async () => {
      stubDelete({
        onDelete: () => new Response("File has dependent files", { status: 409 }),
        getPresent: true,
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "delete_selection_rule", {
        selectionRuleId: RID,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("refused the delete");
      expect(result.content[0].text).not.toContain('"deleted": true');
    });

    it("DELETE aborts but server completed → confirmed via read-back, not a false timeout", async () => {
      stubDelete({
        onDelete: () => {
          // simulate the client-side abort/timeout of the DELETE fetch
          throw Object.assign(new Error("The operation timed out."), {
            name: "TimeoutError",
          });
        },
        getPresent: false, // RPI finished server-side → read-back gone
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "delete_selection_rule", {
        selectionRuleId: RID,
      });
      const body = JSON.parse(result.content[0].text);
      expect(result.isError).toBeUndefined();
      expect(body).toMatchObject({ deleted: true, confirmed: true });
      expect(String(body.note)).toContain("server-side");
    });

    it("DELETE aborts and read-back still present → still_present with the one next step, not a false success", async () => {
      stubDelete({
        onDelete: () => {
          throw Object.assign(new Error("The operation timed out."), {
            name: "TimeoutError",
          });
        },
        getPresent: true, // still deleting server-side
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "delete_selection_rule", {
        selectionRuleId: RID,
      });
      const body = JSON.parse(result.content[0].text);
      expect(result.isError).toBeUndefined();
      expect(body).toMatchObject({ deleted: false, confirmed: false, status: "still_present" });
      expect(body.note).toContain("RPI did not confirm the delete in time");
      expect(body.note).toContain("It may still be finishing");
      expect(body.note).not.toContain("did not delete");
      expect(body.note).toContain("remove it from that audience first");
      expect(body.note).not.toContain("likely still finishing");
      expect(body.note).toBe(
        "RPI did not confirm the delete in time. It may still be finishing, or an audience uses the rule. Check again in a minute with get_standard_selection_rule_by_id; if it's still there, remove it from that audience first, then delete again.",
      );
    });

    it("the read-back stops at the tool's deadline: a hung DELETE never runs the tool past its budget", async () => {
      // Live: a 210 s DELETE plus three read-backs ran 229–269 s, past the client's
      // 240 s and Bun's 255 s. With a 5-minute read-back interval, the old loop would
      // sleep through it; the deadline must cut it off.
      DELETE_VERIFY.intervalMs = 300_000;
      DELETE_VERIFY.maxChecks = 3;
      stubDelete({
        onDelete: () => {
          throw Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
        },
        getPresent: true,
      });
      const { server } = buildHarness();
      const realNow = Date.now;
      const t0 = realNow();
      // The DELETE "took" the whole call budget: the clock reads 200 s later once it returns.
      let deleted = false;
      Date.now = () => (deleted ? realNow() + 200_000 : realNow());
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method || "GET").toUpperCase() === "DELETE") deleted = true;
        return origFetch(input, init);
      }) as typeof fetch;
      try {
        const result = await invokeTool(server, "delete_selection_rule", { selectionRuleId: RID });
        expect(JSON.parse(result.content[0].text).status).toBe("still_present");
      } finally {
        Date.now = realNow;
        globalThis.fetch = origFetch;
      }
      expect(realNow() - t0).toBeLessThan(5_000);
    }, 20_000);
  });

  describe("a resolution level RPI does not know", () => {
    // Live: resolutionLevelIDOrName "Golden Record" (the level is "Golden Record
    // Summary") answered only "RPI API error: 404 Not Found".
    for (const tool of ["create_selection_rule"] as const) {
      it(`${tool}: a 404 from the create names the level and where to check it`, async () => {
        stubFetch(async (rawUrl, init) => {
          const method = (init?.method || "GET").toUpperCase();
          if (method === "POST" && rawUrl.toString().includes("standard-selection-rule"))
            return new Response("Not Found", { status: 404 });
          return jsonResponse({});
        });
        const { server } = buildHarness();
        const result = await invokeTool(server, tool, {
          name: "R",
          parentFolderID: "folder-guid",
          resolutionLevelIDOrName: "Golden Record",
        });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("RPI found no resolution level 'Golden Record'");
        expect(result.content[0].text).toContain("list_resolution_levels");
      });
    }
  });

  describe("the delete budget (./delete-budget.ts)", () => {
    it("DELETE + read-back reserve fit the tool budget, under the 220 s poll budget", () => {
      const start = 1_000_000;
      const deadline = deleteDeadline(start);
      expect(DELETE_TOOL_BUDGET_MS).toBeLessThanOrEqual(220_000);
      expect(deleteCallTimeoutMs(DELETE_CALL_TIMEOUT_MS, deadline, start) + DELETE_VERIFY_RESERVE_MS).toBeLessThanOrEqual(DELETE_TOOL_BUDGET_MS);
      // Time spent resolving before the DELETE comes out of the DELETE's share.
      expect(deleteCallTimeoutMs(DELETE_CALL_TIMEOUT_MS, deadline, start + 30_000)).toBe(DELETE_TOOL_BUDGET_MS - DELETE_VERIFY_RESERVE_MS - 30_000);
      expect(verifyReadTimeoutMs(deadline, deadline - 500)).toBe(0);
      expect(verifyReadTimeoutMs(deadline, start)).toBe(15_000);
    });
  });

  // -------------------------------------------------------------------------
  // UPDATE + APPEND write verbs — reuse the shared criteria assembly.
  // -------------------------------------------------------------------------
  describe("update_selection_rule + append_selection_rule_criterion", () => {
    it("update replaces criteria via PATCH advance-criteria-rule-items (assembled items)", async () => {
      let method = "", url = "", patchBody: any = null;
      stubFetch(async (rawUrl, init) => {
        url = rawUrl.toString();
        method = (init?.method || "GET").toUpperCase();
        if (url.includes("advance-criteria-rule-items") && method === "PATCH") {
          patchBody = init?.body ? JSON.parse(String(init.body)) : {};
          return jsonResponse({ statusCode: "OK", message: "updated" });
        }
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "update_selection_rule", {
        selectionRuleId: "rule-1",
        resolutionLevelIDOrName: "Golden Record Summary",
        criteria: [{ attributeColumnID: "attr-guid", inListValues: ["F"] }],
      });
      const out = JSON.parse(result.content[0].text);
      expect(result.isError).toBeUndefined();
      expect(method).toBe("PATCH");
      expect(patchBody.id).toBe("rule-1");
      expect(patchBody.criteriaRuleItems[0].$jsonType).toBe(
        "CriterionAttributeInListSelectionRuleJsonRequestMessage",
      );
      expect(out).toMatchObject({ updated: true, id: "rule-1" });
    });

    it("update resolves ruleName → id (exact match) then patches", async () => {
      let patchBody: any = null;
      stubFetch(async (rawUrl, init) => {
        const u = rawUrl.toString();
        const m = (init?.method || "GET").toUpperCase();
        if (u.includes("search-file-infos")) {
          return jsonResponse({
            results: [{ id: "resolved-id", name: "My Rule", subTypeName: "Standard" }],
          });
        }
        if (u.includes("advance-criteria-rule-items") && m === "PATCH") {
          patchBody = init?.body ? JSON.parse(String(init.body)) : {};
          return jsonResponse({ statusCode: "OK" });
        }
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "update_selection_rule", {
        ruleName: "My Rule",
        resolutionLevelIDOrName: "Golden Record Summary",
        criteria: [{ attributeColumnID: "attr-guid", inListValues: ["F"] }],
      });
      expect(result.isError).toBeUndefined();
      expect(patchBody.id).toBe("resolved-id");
    });

    it("append routes an in-list leaf to append/criterion-attribute-in-list with {id, attributeColumnID, constantValueList}", async () => {
      let url = "", body: any = null;
      stubFetch(async (rawUrl, init) => {
        url = rawUrl.toString();
        if (url.includes("/append/criterion-attribute-in-list") && (init?.method || "").toUpperCase() === "PATCH") {
          body = init?.body ? JSON.parse(String(init.body)) : {};
          return jsonResponse({ statusCode: "OK" });
        }
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "append_selection_rule_criterion", {
        selectionRuleId: "rule-1",
        resolutionLevelIDOrName: "Golden Record Summary",
        attributeColumnID: "attr-guid",
        inListValues: ["F"],
      });
      const out = JSON.parse(result.content[0].text);
      expect(result.isError).toBeUndefined();
      expect(url).toContain("/append/criterion-attribute-in-list");
      expect(body).toMatchObject({ id: "rule-1", attributeColumnID: "attr-guid", constantValueList: ["F"] });
      expect(body.$jsonType).toBeUndefined(); // discriminators stripped
      expect(out).toMatchObject({ appended: true, id: "rule-1" });
    });

    it("returnCount: update returns {id, name, count} — name from get-by-id readback, not input", async () => {
      stubFetch(async (rawUrl, init) => {
        const u = rawUrl.toString();
        const m = (init?.method || "GET").toUpperCase();
        if (u.includes("advance-criteria-rule-items") && m === "PATCH")
          return jsonResponse({ statusCode: "OK", id: "rule-1" });
        // name readback (get-by-id) — ground truth, NOT the prompt
        if (u.includes("standard-selection-rule") && u.includes("ID=") && m === "GET")
          return jsonResponse({ id: "rule-1", name: "Real Stored Name" });
        if (u.includes("jobs/start/selection-rule-count"))
          return jsonResponse({ jobID: 7 });
        if (u.includes("jobs/job/status"))
          return jsonResponse({ status: "Completed" });
        if (u.includes("selection-rule-count-results"))
          return jsonResponse({ count: 4242 });
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "update_selection_rule", {
        selectionRuleId: "rule-1",
        resolutionLevelIDOrName: "Golden Record Summary",
        criteria: [{ attributeColumnID: "attr-guid", inListValues: ["F"] }],
        returnCount: true,
      });
      const out = JSON.parse(result.content[0].text);
      expect(result.isError).toBeUndefined();
      expect(out).toMatchObject({
        updated: true,
        id: "rule-1",
        name: "Real Stored Name",
        count: 4242,
      });
    });

    it("returnCount: count-job failure → write result + countError (write still succeeded)", async () => {
      stubFetch(async (rawUrl, init) => {
        const u = rawUrl.toString();
        const m = (init?.method || "GET").toUpperCase();
        if (u.includes("advance-criteria-rule-items") && m === "PATCH")
          return jsonResponse({ statusCode: "OK", id: "rule-1" });
        if (u.includes("standard-selection-rule") && u.includes("ID=") && m === "GET")
          return jsonResponse({ id: "rule-1", name: "R" });
        if (u.includes("jobs/start/selection-rule-count"))
          return new Response("boom", { status: 500 });
        return jsonResponse({});
      });
      const { server } = buildHarness();
      const result = await invokeTool(server, "update_selection_rule", {
        selectionRuleId: "rule-1",
        resolutionLevelIDOrName: "Golden Record Summary",
        criteria: [{ attributeColumnID: "attr-guid", inListValues: ["F"] }],
        returnCount: true,
      });
      const out = JSON.parse(result.content[0].text);
      expect(result.isError).toBeUndefined();
      expect(out.updated).toBe(true);
      expect(out.count).toBeUndefined();
      expect(typeof out.countError).toBe("string");
    });

    it("append rejects a group input (single leaf only — no criterion appended)", async () => {
      let appended = false;
      stubFetch(async (rawUrl) => {
        if (rawUrl.toString().includes("/append/")) appended = true;
        return jsonResponse({});
      });
      const { server } = buildHarness();
      // `group` is not in the leaf schema, so it's stripped → the leaf has no shape
      // → rejected before any append call (append is single-leaf only, never a group).
      const result = await invokeTool(server, "append_selection_rule_criterion", {
        selectionRuleId: "rule-1",
        resolutionLevelIDOrName: "Golden Record Summary",
        group: [{ attributeColumnID: "a", inListValues: ["x"] }],
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text.toLowerCase()).toContain("shape");
      expect(appended).toBe(false);
    });
  });

  describe("where to find an attribute name", () => {
    it("every tool that takes attributeName points at the folder browse, not attribute lists", async () => {
      const { server } = buildHarness();
      const handlers = (server.server as unknown as {
        _requestHandlers: Map<string, (req: unknown, extra: unknown) => Promise<unknown>>;
      })._requestHandlers;
      const { tools } = (await handlers.get("tools/list")!(
        { method: "tools/list", params: {} },
        { signal: new AbortController().signal },
      )) as { tools: Array<{ name: string; inputSchema: unknown }> };
      const withName = tools.filter((t) => JSON.stringify(t.inputSchema).includes('"attributeName"'));
      expect(withName.map((t) => t.name).sort()).toEqual([
        "append_selection_rule_criterion",
        "create_entire_selection_rule",
        "update_selection_rule",
      ]);
      for (const t of withName) {
        const schema = JSON.stringify(t.inputSchema);
        expect(schema).toContain("To find attribute names, browse the RPI\\\\Attributes folders with list_folders + list_folder_content");
        expect(schema).toContain("list_attribute_lists, list_cached_attributes) are different objects and don't resolve here");
      }
    });
  });
});
