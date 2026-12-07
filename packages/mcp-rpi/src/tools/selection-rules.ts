import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { RpiApiError, type RPIApiClient } from "../client/rpi-api.js";
import type { components, SpecBody } from "../client/rpi-types.js";
import { createToolRegistrar } from "../tool-categories.js";
import { targetUrlOf } from "./generated-shared.js";
import { searchFileInfos, enrichMatchesWithFullPath } from "../client/search.js";
import { pollUntilTerminal } from "../client/polling.js";
import {
  filterByNameContains,
  filterByNameExact,
  paginate,
} from "./audiences.js";
import { mapResultsToCards } from "./response-shapes.js";
import { DELETE_VERIFY, deleteCallTimeoutMs, deleteDeadline, verifyReadTimeoutMs } from "./delete-budget.js";
import { isTimeout, TIMEOUT_TEXT } from "./timeout-text.js";
import {
  currentFileId,
  resolveFolderByName as sharedResolveFolderByName,
  resolveParentFolder as sharedResolveParentFolder,
  resolveRuleByName as sharedResolveRuleByName,
} from "./rpi-resolvers.js";

type ClientJobSummary =
  components["schemas"]["ClientJobSummaryJsonResponseMessage"];
type SelectionRuleCountResults =
  components["schemas"]["SelectionRuleCountResultsJsonResponseMessage"];
type WaterfallResults =
  components["schemas"]["SelectionRuleWaterfallResultsJsonResponseMessage"];

// TIMEOUT INVARIANT (do not break): this tool poll budget must be the
// SMALLEST of the three timeouts in the path so a too-long job fails as a
// CLEAN tool-timeout error, not a transport socket/abort kill:
//   this 220s  <  the MCP client's transport 240s (the RedpointAI orchestrator's
//   apps/server/src/mcp/patched-transport.ts, on the headless line)  <  this
//   server's Bun.serve idleTimeout 255s (Bun's hard ceiling — the binding constraint).
// Was 300 ("matches Java RPI-MCPServer 5 min"): that EXCEEDED both transport
// timeouts, so a long poll was killed by the transport (silent socket death)
// instead of erroring cleanly. Do NOT raise back to 300 without first raising
// the two transport layers — Bun caps idleTimeout at 255s, so 300 is
// structurally impossible to honor here.
const DEFAULT_TIMEOUT_SECONDS = 220;

const SELECTION_RULE_FILE_TYPE = "Selection Rule";

// ---------------------------------------------------------------------------
// Shared input schemas
// ---------------------------------------------------------------------------

const verboseSchema = z
  .boolean()
  .default(false)
  .describe(
    "Return the full unfiltered RPI response. Default false strips verbose metadata ($jsonType, $jsonTypeID, data, fileInfo) to save tokens.",
  );

const clientIdSchema = z
  .string()
  .optional()
  .describe(
    "RPI client ID (tenant/workspace) for this call. Normally injected by the agent; leave unset to use the server default (RPI_DEFAULT_CLIENT_ID).",
  );

const pageNumberSchema = z
  .number()
  .int()
  .min(1)
  .default(1)
  .describe("1-based page number");

const pageSizeSchema = z
  .number()
  .int()
  .min(5)
  .max(255)
  .default(10)
  .describe("Results per page — keep at the default 10 (the standard list view). Do NOT set this; lists always return the first 10 (or fewer if fewer match).");

const subTypeSchema = z
  .enum(["Basic", "Standard"])
  .optional()
  .describe(
    "Optional selection rule subtype filter. 'Basic' = document-database-decision; 'Standard' = standard-selection-rule. Omit to list both.",
  );

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

function jsonContent(body: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }],
  };
}

function errorContent(label: string, error: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: `${label}: ${error instanceof Error ? error.message : String(error)}`,
      },
    ],
    isError: true,
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

type JsonResponseMessage = components["schemas"]["JsonResponseMessage"];

// Write POC — hand-authored CREATE/DELETE for Standard selection rules.
// The generator is GET-only by design, so writes are hand-authored here. The
// $jsonTypeID discriminators are the RPI 7.8 spec defaults, verified against
// rpi-api.generated.ts (SelectionRulePostJsonRequestMessage @70094,
// SelectionEntireRulePostJsonRequestMessage @69664,
// CriterionAttributeInListSelectionRuleJsonRequestMessage @38565).
const SELECTION_RULE_POST_TYPE_ID = "88626807-8736-452d-b9d8-93e7c9c2eb12";
const SELECTION_ENTIRE_RULE_POST_TYPE_ID = "e7613444-75cb-454b-bba9-4be69d07afb0";
const CRITERION_ATTR_IN_LIST_TYPE_ID = "1b7b6473-36e1-47f8-8b77-a73014eda2bc";
// Increment A: AttributeConstant (scalar-operator) criterion + its
// nested value message. $jsonTypeIDs confirmed against the live instance's
// advance-entire-rule/types-and-id catalog (2026-09-17).
const CRITERION_ATTR_CONST_TYPE_ID = "ddbf9bbf-fd54-477e-a84d-626023fc50e5";
const ATTRIBUTE_CONSTANT_POST_TYPE_ID = "61858b17-c2ec-43b3-8e13-38b20c177b0e";
// Increment B: three more criterion types — $jsonTypeIDs confirmed
// against the live types-and-id catalog (2026-09-17). These have NO broken-SQL
// operators (unlike AttributeConstant's string/date ops).
const CRITERION_STRING_SEARCH_TYPE_ID = "e10f2092-09f4-4690-a5b4-c3ac3314e13a";
const CRITERION_DATE_COMP_TYPE_ID = "e2871027-a896-42b7-b60f-2d5b5b2fec27";
const CRITERION_IN_RANGE_TYPE_ID = "1043d0df-0111-4959-9fc3-13eed189a5e4";
// NULL criterion: IS NULL / IS NOT NULL. No operator, no value — the
// direction rides inclusionRule (Include = IS NULL, Exclude = IS NOT NULL),
// live-probed on a dev tenant (Gender is-null 0 + is-not-null 970,023 = total).
const CRITERION_NULL_TYPE_ID = "2f549210-ed3f-4d70-ab83-32d4683066f5";
// Increment C: a criteria group (parenthesized boolean precedence).
// ONE level only — RPI silently no-ops a group nested inside a group.
const CRITERIA_LIST_TYPE_ID = "50efa64c-c0d8-421d-bef3-f3db10db5559";
// StartsWith/EndsWith/Contains only work via the StringSearch criterion (they
// emit broken SQL on AttributeConstant). EqualTo/NotEqualTo exist on both, so a
// String attribute routes '='/'<>' to StringSearch too (dataType-driven).
const STRING_PATTERN_OPERATORS = ["StartsWith", "EndsWith", "Contains"] as const;

// The RPI selection-rule create/delete round-trip is slow server-side. Give write
// calls a hard per-call AbortSignal well above that — WITHOUT touching the global
// read/poll timeout budgets. Exported for the budget-lock test.
export const WRITE_CALL_TIMEOUT_MS = 120_000;

// DELETE is the slowest write on this API — measured 25–90s historically and
// >120–180s under load, and RPI COMPLETES the delete server-side even after the
// client aborts. The old 120s budget was too short: a >120s delete aborted the
// fetch and surfaced a FALSE timeout while RPI finished the job. Give delete its
// OWN longer budget, sitting UNDER the transport ceiling — tool 210s < patched
// transport 240s < Bun idleTimeout 255s (same invariant as the count/waterfall
// poll budget). Paired with fire-and-verify below so the reported outcome is the
// TRUE state, never a premature timeout.
export const DELETE_CALL_TIMEOUT_MS = 210_000;

// A create whose folder already resolved and still gets a 404 from RPI: the one
// reference RPI resolves itself is the resolution level (or a folder passed by id).
// RPI says only "404 Not Found"; name what to check.
function levelNotFound(error: unknown, level: string): unknown {
  return error instanceof RpiApiError && error.status === 404
    ? new Error(
        `RPI found no resolution level '${level}' (or no parent folder with that ID). Check the level's name with list_resolution_levels.`,
      )
    : error;
}

// A create call succeeds when RPI returns an id AND an OK/Created status.
function assertCreated(
  label: string,
  resp: JsonResponseMessage,
): { id: string; statusCode: string | null | undefined; message: string | null | undefined } {
  const ok = resp.statusCode === "OK" || resp.statusCode === "Created";
  if (!ok || !resp.id) {
    throw new Error(
      `${label}: RPI did not confirm creation (statusCode=${resp.statusCode ?? "none"}, id=${resp.id ?? "none"}${resp.message ? `, message=${resp.message}` : ""})`,
    );
  }
  return { id: resp.id, statusCode: resp.statusCode, message: resp.message };
}

// ---------------------------------------------------------------------------
// Shared input schemas
// ---------------------------------------------------------------------------

const returnCountSchema = z
  .boolean()
  .optional()
  .describe(
    "When true, also run the count on the just-written rule and return its real name + count in this same call (deterministic 'edit and count'). Adds a few seconds. Default false.",
  );

const criterionLeafShape = {
  attributeColumnID: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Attribute GUID — a real Attribute file on the resolution level's table. Provide this OR attributeName for a leaf criterion; omit both for a group.",
    ),
  attributeName: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Attribute NAME (alternative to attributeColumnID) — resolved internally to its GUID + data type via SearchAttributes. Exact, case-insensitive; 0 matches → not-found error, >1 → ambiguous error (use attributeColumnID). Use this OR attributeColumnID, not both. To find attribute names, browse the RPI\\Attributes folders with list_folders + list_folder_content (the Attribute files are its fileStorageItems); attribute lists and cached attributes (list_attribute_lists, list_cached_attributes) are different objects and don't resolve here.",
    ),
  inListValues: z
    .array(z.union([z.string(), z.number(), z.boolean()]))
    .optional()
    .describe("IN-LIST shape: the values the attribute must be one of."),
  operator: z
    .enum([
      "EqualTo",
      "NotEqualTo",
      "GreaterThan",
      "GreaterThanEqualTo",
      "LessThan",
      "LessThanEqualTo",
      "StartsWith",
      "EndsWith",
      "Contains",
    ])
    .optional()
    .describe(
      "COMPARISON shape (with `value`): =, <>, <, <=, >, >= or text ops StartsWith/EndsWith/Contains. Routed to the right criterion type automatically.",
    ),
  value: z
    .union([z.string(), z.number(), z.boolean()])
    .optional()
    .describe("COMPARISON value (with `operator`); dates as 'yyyy-MM-dd'."),
  rangeLow: z
    .union([z.string(), z.number()])
    .optional()
    .describe("RANGE shape (with `rangeHigh`): inclusive lower bound."),
  rangeHigh: z
    .union([z.string(), z.number()])
    .optional()
    .describe("RANGE shape (with `rangeLow`): inclusive upper bound."),
  relativeDate: z
    .object({
      within: z
        .enum(["IsWithin", "IsWithinBefore", "IsWithinAfter"])
        .describe(
          "IsWithinBefore = the last N units before the reference; IsWithinAfter = the next N; IsWithin = ± N either side.",
        ),
      unit: z.enum([
        "Seconds",
        "Minutes",
        "Hours",
        "Days",
        "Months",
        "Year",
        "DaysIgnoreTime",
      ]),
      count: z.number().int().describe("Number of units (N)."),
      referenceDate: z
        .string()
        .optional()
        .describe("Reference date 'yyyy-MM-dd'. Defaults to today."),
    })
    .optional()
    .describe("RELATIVE-DATE shape (for a date attribute)."),
  isNull: z
    .boolean()
    .optional()
    .describe(
      "NULL shape: true = the attribute IS NULL, false = IS NOT NULL. No operator/value. Use for 'has no email', 'phone is not null', etc.",
    ),
  inclusion: z
    .enum(["Include", "Exclude"])
    .optional()
    .describe("Include (default) or Exclude the matching records."),
  andOr: z
    .enum(["And", "Or"])
    .optional()
    .describe(
      "How this criterion joins the PREVIOUS one (And = intersection, Or = union). Ignored on the first item at its level.",
    ),
};
const criterionAtomSchema = z.object({
  ...criterionLeafShape,
  group: z
    .array(z.unknown())
    .optional()
    .describe("NOT allowed here — groups are single-level."),
});
const criterionElementSchema = z.object({
  ...criterionLeafShape,
  group: z
    .array(criterionAtomSchema)
    .optional()
    .describe(
      "GROUP shape: parenthesize these inner leaf criteria, e.g. A AND (B OR C). Single level (atoms may not be groups). The group's own `andOr` joins it to sibling criteria.",
    ),
});

function writeErrorContent(label: string, error: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: `${label}: ${isTimeout(error) ? TIMEOUT_TEXT : error instanceof Error ? error.message : String(error)}`,
      },
    ],
    isError: true,
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

// Shared criteria[] element schema. A "leaf" is one atomic criterion
// (in-list | comparison | range | relative-date); an "element" is a leaf OR a
// group of leaves. Atoms inside a group carry an (illegal) `group` field only so
// a nested group can be rejected with a clear error — RPI silently no-ops it.
export function registerSelectionRuleTools(
  server: McpServer,
  rpiClient: RPIApiClient,
) {
  const registerTool = createToolRegistrar(server, "selection-rules");

  registerTool(
    "list_selection_rules",
    {
      _meta: { endpoints: ["/client/file-system/search-file-infos"] },
      title: "List Selection Rules",
      description:
        "Search selection rules (both Basic and Standard subtypes) in the RPI instance. Uses POST /client/file-system/search-file-infos with fileTypeFilters=[\"Selection Rule\"]. Returns a card view `{id, name, description, parentFolderName, subTypeName}` per item by default — subTypeName lets you route to get_basic_selection_rule_by_id vs get_standard_selection_rule_by_id. Pass `verbose: true` to get the full RPI response.",
      inputSchema: {
        pageNumber: pageNumberSchema,
        pageSize: pageSizeSchema,
        nameFilter: z
          .string()
          .optional()
          .describe("Substring filter on rule name (case-insensitive via RPI search)"),
        folderId: z
          .string()
          .optional()
          .describe("Restrict the search to a specific folder ID"),
        subType: subTypeSchema,
        clientId: clientIdSchema,
        verbose: verboseSchema,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (
      { pageNumber, pageSize, nameFilter, folderId, subType, clientId, verbose },
      extra,
    ) => {
      const userToken = extra.authInfo?.token;
      try {
        const raw = await searchFileInfos(
          rpiClient,
          userToken,
          {
            fileTypes: [SELECTION_RULE_FILE_TYPE],
            subTypes: subType ? [subType] : undefined,
            searchString: nameFilter && nameFilter.length > 0 ? nameFilter : "*",
            pageNumber,
            pageSize,
            folderId,
          },
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        const shaped = verbose
          ? raw
          : mapResultsToCards(raw, "results", [
              "parentFolderName",
              "subTypeName",
            ]);
        return jsonContent(shaped);
      } catch (error) {
        return errorContent("Error listing selection rules", error);
      }
    },
  );

  registerTool(
    "get_selection_rule_by_name",
    {
      _meta: { endpoints: ["/client/file-system/search-file-infos"] },
      title: "Get Selection Rule by Name",
      description:
        "Find selection rules by exact (case-insensitive) name. Uses POST /client/file-system/search-file-infos. Returns `{found: false, name}` when no match, or `{found: true, matches: [...]}` when 1+ — `matches` is always an array (length 1 is common; 2+ means the same name exists in multiple folders, surface `fullPath` (the full folder path, resolved per match) and ask the user to pick). Each match carries `fullPath`, `parentFolderName`, and `subTypeName` so you can chain to get_basic_selection_rule_by_id or get_standard_selection_rule_by_id with `matches[i].id`.",
      inputSchema: {
        name: z.string().min(1).describe("Exact rule name (case-insensitive match)"),
        folderId: z
          .string()
          .optional()
          .describe("Restrict the search to a specific folder ID"),
        subType: subTypeSchema,
        clientId: clientIdSchema,
        verbose: verboseSchema,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name, folderId, subType, clientId, verbose }, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const search = await searchFileInfos<{
          results?: Array<{ id?: string | null; name?: string | null }>;
        }>(
          rpiClient,
          userToken,
          {
            fileTypes: [SELECTION_RULE_FILE_TYPE],
            subTypes: subType ? [subType] : undefined,
            searchString: name,
            pageNumber: 1,
            pageSize: 255,
            folderId,
          },
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        const matches = filterByNameExact(search?.results ?? [], name);
        if (matches.length === 0) {
          return jsonContent({ found: false, name });
        }
        const enriched = await enrichMatchesWithFullPath(
          rpiClient,
          userToken,
          matches,
          { clientId, verbose: true, baseUrl: targetUrlOf(extra) },
        );
        return jsonContent({ found: true, matches: enriched });
      } catch (error) {
        return errorContent("Error getting selection rule by name", error);
      }
    },
  );

  registerTool(
    "get_basic_selection_rule_by_id",
    {
      _meta: { endpoints: ["/client/files/document-database-decision"] },
      title: "Get Basic Selection Rule by ID",
      description:
        "Fetch a Basic selection rule's full detail by its RPI ID via GET /client/files/document-database-decision. In RPI, Basic selection rules are represented as document-database-decisions.",
      inputSchema: {
        selectionRuleId: z
          .string()
          .min(1)
          .describe("The RPI ID of the Basic selection rule"),
        clientId: clientIdSchema,
        verbose: verboseSchema,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ selectionRuleId, clientId, verbose }, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const result = await rpiClient.get(
          userToken,
          "/client/files/document-database-decision",
          { ID: selectionRuleId },
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        return jsonContent(result);
      } catch (error) {
        return errorContent(
          "Error getting basic selection rule by ID",
          error,
        );
      }
    },
  );

  registerTool(
    "get_standard_selection_rule_by_id",
    {
      _meta: { endpoints: ["/client/files/standard-selection-rule"] },
      title: "Get Standard Selection Rule by ID",
      description:
        "Fetch a Standard selection rule's full detail by its RPI ID via GET /client/files/standard-selection-rule.",
      inputSchema: {
        selectionRuleId: z
          .string()
          .min(1)
          .describe("The RPI ID of the Standard selection rule"),
        clientId: clientIdSchema,
        verbose: verboseSchema,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ selectionRuleId, clientId, verbose }, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const result = await rpiClient.get(
          userToken,
          "/client/files/standard-selection-rule",
          { ID: selectionRuleId },
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        return jsonContent(result);
      } catch (error) {
        return errorContent(
          "Error getting standard selection rule by ID",
          error,
        );
      }
    },
  );

  // =========================================================================
  // Lifecycle tools: start a job, poll status until terminal, return results.
  // Job status enum from RPI: "WaitingExecution" | "Executing" | "Completed" | "Failed".
  // =========================================================================

  const timeoutSecondsSchema = z
    .number()
    .int()
    .min(5)
    .max(3600)
    .default(DEFAULT_TIMEOUT_SECONDS)
    .describe(
      `Max seconds to wait for the job to finish (default ${DEFAULT_TIMEOUT_SECONDS}s). The tool polls every 1s. The ceiling is the MCP transport, not this tool: raising it past ~240s means the transport kills the call before this budget is reached.`,
    );

  // Authoritative columnDataType lookup. SearchAttributes
  // (POST /client/files/attributes) returns each attribute's real dataType, but
  // its filter is a text searchString — NOT an id — so page through and map the
  // ids we need, early-exiting once all are found. NO value-type inference: a
  // numeric-looking String code (ZIP, phone) must never be mistyped as Integer.
  async function lookupAttributeDataTypes(
    userToken: string | undefined,
    ids: string[],
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<Map<string, string>> {
    const need = new Set(ids);
    const found = new Map<string, string>();
    const PAGE_SIZE = 250;
    const MAX_PAGES = 20; // 1646 attrs / 250 ≈ 7 pages today; cap well above.
    for (let page = 1; page <= MAX_PAGES && found.size < need.size; page++) {
      const resp = await rpiClient.post<{
        results?: Array<{ id?: string | null; dataType?: string | null }>;
        numberOfPages?: number;
      }>(
        userToken,
        "/client/files/attributes",
        {
          pageNumber: page,
          pageSize: PAGE_SIZE,
          searchString: "",
          resultsOrder: "TypeAndName",
          templateFilter: "NoFilter",
        },
        {
          clientId,
          verbose: true,
          baseUrl,
          signal: AbortSignal.timeout(WRITE_CALL_TIMEOUT_MS),
        },
      );
      for (const a of resp.results ?? []) {
        if (a.id && need.has(a.id) && a.dataType) found.set(a.id, a.dataType);
      }
      if (page >= (resp.numberOfPages ?? page)) break;
    }
    return found;
  }

  // Attribute NAME → {id, dataType, tableName} resolution. The SearchAttributes endpoint filters server-side on
  // `searchString`, so we query PER NAME (`searchString: <name>`) and keep only
  // exact case-insensitive matches — instead of paging all ~1500 attributes with
  // an empty filter (which cost ~48s). Still returns EVERY exact match WITH its
  // tableName, so the caller preserves table-scoping and the 0/>1 ambiguity-error
  // contract. Deterministic — never a silent fuzzy pick.
  async function lookupAttributesByName(
    userToken: string | undefined,
    names: string[],
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<
    Map<
      string,
      Array<{ id: string; dataType: string; name: string; tableName: string }>
    >
  > {
    const byName = new Map<
      string,
      Array<{ id: string; dataType: string; name: string; tableName: string }>
    >();
    const PAGE_SIZE = 250; // RPI rejects pageSize > 250 with 400 Bad Request.
    const MAX_PAGES = 5; // a name filter returns few rows — cap well above need.
    for (const rawName of new Set(names.map((n) => n.trim()))) {
      const key = rawName.toLowerCase();
      const matches: Array<{
        id: string;
        dataType: string;
        name: string;
        tableName: string;
      }> = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const resp = await rpiClient.post<{
          results?: Array<{
            id?: string | null;
            name?: string | null;
            dataType?: string | null;
            tableName?: string | null;
          }>;
          numberOfPages?: number;
        }>(
          userToken,
          "/client/files/attributes",
          {
            pageNumber: page,
            pageSize: PAGE_SIZE,
            // Server-side name filter (contains). We still exact-match below.
            searchString: rawName,
            resultsOrder: "TypeAndName",
            templateFilter: "NoFilter",
          },
          {
            clientId,
            verbose: true,
            baseUrl,
            signal: AbortSignal.timeout(WRITE_CALL_TIMEOUT_MS),
          },
        );
        for (const a of resp.results ?? []) {
          if (
            a.id &&
            a.name &&
            a.dataType &&
            a.name.trim().toLowerCase() === key
          ) {
            matches.push({
              id: a.id,
              dataType: a.dataType,
              name: a.name,
              tableName: a.tableName ?? "",
            });
          }
        }
        if (page >= (resp.numberOfPages ?? page)) break;
      }
      if (matches.length) byName.set(key, matches);
    }
    return byName;
  }

  // Authoritative resolutionTableName for a criteria group.
  // A group carries the resolution level's table; source it from the level detail
  // (GetResolutionLevels → the matching level's defaultTable.tableName), matched
  // by id OR name. Never LLM-passed, never inferred.
  async function lookupResolutionTableName(
    userToken: string | undefined,
    idOrName: string,
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<string | null> {
    const resp = await rpiClient.get<{
      objects?: Array<{
        id?: string | null;
        name?: string | null;
        defaultTable?: { tableName?: string | null } | null;
      }>;
    }>(
      userToken,
      "/client/configuration/resolution-levels",
      undefined,
      {
        clientId,
        verbose: true,
        baseUrl,
        signal: AbortSignal.timeout(WRITE_CALL_TIMEOUT_MS),
      },
    );
    const want = idOrName.trim().toLowerCase();
    for (const lvl of resp.objects ?? []) {
      if (
        (lvl.id && lvl.id.toLowerCase() === want) ||
        (lvl.name && lvl.name.toLowerCase() === want)
      ) {
        return lvl.defaultTable?.tableName ?? null;
      }
    }
    return null;
  }

  // Resolve a parent folder by NAME or PATH → its GUID.
  //
  // FAST PATH: get_folder_by_full_path with a NORMALIZED path (one call, ~0.1s).
  // RPI's by-fullpath wants no leading/trailing separator + '\' separators — we
  // normalize exactly that (the format traps that made us avoid it originally).
  // It matches EXACTLY: a bare name → the root-level folder of that name; a path
  // → that nested folder. No fuzzy/top-level pick (a bare name that exists only
  // nested returns 404, not a wrong folder).
  //
  // FALLBACK (on 404/miss): the full tree walk — handles a nested name not
  // addressable as a root full-path, and DETECTS duplicate-name ambiguity
  // (0 → not-found, >1 → error listing candidate paths). Never a silent pick.
  // Thin wrappers → shared resolvers in ./rpi-resolvers.ts. Bodies were
  // moved there VERBATIM so the audience-authoring tools reuse the exact same
  // contract; these wrappers preserve the closure signatures (rpiClient bound)
  // so every call-site and test in this file is unchanged.
  async function resolveFolderByName(
    userToken: string | undefined,
    nameOrPath: string,
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<{ id: string } | { error: string }> {
    return sharedResolveFolderByName(rpiClient, userToken, nameOrPath, clientId, baseUrl);
  }

  async function resolveParentFolder(
    userToken: string | undefined,
    id: string | undefined,
    nameOrPath: string | undefined,
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<{ id: string } | { error: string }> {
    return sharedResolveParentFolder(rpiClient, userToken, id, nameOrPath, clientId, baseUrl);
  }

  // Fire-and-verify for delete. RPI completes a slow delete server-side
  // even after the client aborts, so a delete that "timed out" may actually have
  // succeeded. After the DELETE returns OR aborts, poll get-by-id to establish the
  // TRUE state: gone (confirmed) vs still-present (in progress / unconfirmed).
  // Returns true once the rule is gone. First check is immediate (fast path: a
  // completed delete confirms with no wait); then a bounded poll. Timing is env-
  // overridable (tests set it tiny) with sane production defaults; the whole verify
  // window stays well under the remaining transport headroom.
  async function verifyRuleGone(
    userToken: string | undefined,
    id: string,
    clientId: string | undefined,
    baseUrl: string | undefined,
    deadline: number,
    checks?: number,
  ): Promise<"gone" | "present" | "unknown"> {
    const intervalMs = DELETE_VERIFY.intervalMs;
    const maxChecks = checks ?? DELETE_VERIFY.maxChecks;
    // "present" only when a read-back actually saw the object; every check failing = "unknown".
    let sawPresent = false;
    for (let i = 0; i < maxChecks; i++) {
      if (i > 0) {
        if (Date.now() + intervalMs >= deadline) break;
        await new Promise((r) => setTimeout(r, intervalMs));
      }
      const readMs = verifyReadTimeoutMs(deadline);
      if (!readMs) break;
      try {
        const r = await rpiClient.get<{ id?: string | null }>(
          userToken,
          "/client/files/standard-selection-rule",
          { ID: id },
          { clientId, baseUrl, signal: AbortSignal.timeout(readMs) },
        );
        // A 200 with the rule → still present (a read by an earlier id returns the current
        // version, so its id may differ). A missing/empty body → gone.
        const stillThere =
          !!r &&
          typeof r === "object" &&
          typeof r.id === "string" &&
          r.id.length > 0;
        if (!stillThere) return "gone";
        sawPresent = true;
      } catch (e) {
        // FSINotFound (404/409) on read-back = gone (confirmed). Any other error
        // (network/timeout) is inconclusive — keep polling, then report unconfirmed.
        if (e instanceof RpiApiError && (e.status === 404 || e.status === 409))
          return "gone";
      }
    }
    return sawPresent ? "present" : "unknown";
  }

  // Shared leaf type for the criteria[] vocabulary (create-entire, update, append).
  type CriterionShape =
    | "inList"
    | "comparison"
    | "range"
    | "relativeDate"
    | "null";
  type CriterionLeaf = {
    attributeColumnID?: string;
    attributeName?: string;
    inListValues?: (string | number | boolean)[];
    operator?: string;
    value?: string | number | boolean;
    rangeLow?: string | number;
    rangeHigh?: string | number;
    relativeDate?: {
      within: string;
      unit: string;
      count: number;
      referenceDate?: string;
    };
    isNull?: boolean;
    inclusion?: "Include" | "Exclude";
    andOr?: "And" | "Or";
    group?: unknown[];
  };
  const criterionShapeOf = (c: CriterionLeaf): CriterionShape | null => {
    const set: CriterionShape[] = [];
    if (Array.isArray(c.inListValues) && c.inListValues.length > 0)
      set.push("inList");
    if (c.operator !== undefined && c.value !== undefined) set.push("comparison");
    if (c.rangeLow !== undefined && c.rangeHigh !== undefined) set.push("range");
    if (c.relativeDate !== undefined) set.push("relativeDate");
    if (c.isNull !== undefined) set.push("null");
    return set.length === 1 ? set[0] : null;
  };

  // Shared criteria[] → criteriaRuleItems[] assembly. Used by create-entire
  // (POST advance-entire-rule) AND update (PATCH advance-criteria-rule-items) so both
  // speak the identical criterion vocabulary: all leaf shapes, single-level groups,
  // attributeName resolution (table-scoped), authoritative columnDataType, and the
  // internal $jsonTypeID assembly. Returns the assembled items OR a plain error
  // string for the caller to surface. The model never sees a $jsonTypeID.
  async function assembleCriteriaItems(
    userToken: string | undefined,
    criteria: unknown[],
    resolutionLevelIDOrName: string,
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<{ items: unknown[] } | { error: string }> {
    const today = new Date().toISOString().slice(0, 10);
    const elements = criteria as unknown as CriterionLeaf[];
    const allLeaves: CriterionLeaf[] = [];
    let hasGroup = false;
    const validateLeaf = (
      leaf: CriterionLeaf,
      where: string,
    ): string | null => {
      const s = criterionShapeOf(leaf);
      if (!s)
        return `${where}: set EXACTLY ONE shape — inListValues, or (operator + value), or (rangeLow + rangeHigh), or relativeDate, or isNull`;
      const hasId = !!leaf.attributeColumnID;
      const hasName = !!leaf.attributeName;
      if (hasId && hasName)
        return `${where}: set attributeColumnID OR attributeName, not both`;
      if (!hasId && !hasName)
        return `${where}: attributeColumnID or attributeName is required`;
      allLeaves.push(leaf);
      return null;
    };
    for (const [i, el] of elements.entries()) {
      if (Array.isArray(el.group) && el.group.length > 0) {
        hasGroup = true;
        if (
          el.attributeColumnID ||
          el.attributeName ||
          el.inListValues ||
          el.operator !== undefined ||
          el.value !== undefined ||
          el.rangeLow !== undefined ||
          el.rangeHigh !== undefined ||
          el.relativeDate !== undefined ||
          el.isNull !== undefined
        ) {
          return {
            error: `criteria[${i}]: a group element sets only \`group\` (+ optional andOr/inclusion), not leaf fields`,
          };
        }
        for (const [j, atom] of (el.group as CriterionLeaf[]).entries()) {
          if (atom.group !== undefined) {
            return {
              error: `criteria[${i}].group[${j}]: nested groups are not supported (single level only)`,
            };
          }
          const e = validateLeaf(atom, `criteria[${i}].group[${j}]`);
          if (e) return { error: e };
        }
      } else {
        const e = validateLeaf(el, `criteria[${i}]`);
        if (e) return { error: e };
      }
    }

    const dataTypes = new Map<string, string>();
    const namedLeaves = allLeaves.filter((l) => l.attributeName);
    let resolutionTableName: string | null = null;
    if (hasGroup || namedLeaves.length) {
      resolutionTableName = await lookupResolutionTableName(
        userToken,
        resolutionLevelIDOrName,
        clientId,
        baseUrl,
      );
      if (!resolutionTableName)
        return {
          error: `could not resolve the table for resolution level '${resolutionLevelIDOrName}' (needed to resolve attribute names / build a criteria group)`,
        };
    }
    if (namedLeaves.length) {
      const names = [...new Set(namedLeaves.map((l) => l.attributeName!))];
      const byName = await lookupAttributesByName(
        userToken,
        names,
        clientId,
        baseUrl,
      );
      for (const name of names) {
        const all = byName.get(name.trim().toLowerCase()) ?? [];
        const onTable = all.filter((m) => m.tableName === resolutionTableName);
        if (all.length === 0)
          return {
            error: `attribute named '${name}' was not found via SearchAttributes (it must be a real Attribute file on the resolution level's table)`,
          };
        if (onTable.length === 0)
          return {
            error: `attribute named '${name}' exists but not on the '${resolutionLevelIDOrName}' level's table (${resolutionTableName}); pass attributeColumnID, or a name that lives on that table`,
          };
        if (onTable.length > 1)
          return {
            error: `attribute name '${name}' is ambiguous — ${onTable.length} attributes share it on the level's table; pass attributeColumnID instead`,
          };
        const m = onTable[0];
        dataTypes.set(m.id, m.dataType);
        for (const l of namedLeaves)
          if (l.attributeName === name) l.attributeColumnID = m.id;
      }
    }
    const typedIds = [
      ...new Set(
        allLeaves
          .filter((l) => {
            const s = criterionShapeOf(l);
            return s === "comparison" || s === "range";
          })
          .map((l) => l.attributeColumnID!)
          .filter((id) => !dataTypes.has(id)),
      ),
    ];
    if (typedIds.length) {
      const fetched = await lookupAttributeDataTypes(
        userToken,
        typedIds,
        clientId,
        baseUrl,
      );
      for (const [id, dt] of fetched) dataTypes.set(id, dt);
    }
    for (const id of typedIds) {
      if (!dataTypes.has(id))
        return {
          error: `attributeColumnID ${id} was not found via SearchAttributes — cannot resolve its data type (it must be a real Attribute file on the resolution level's table)`,
        };
    }

    const attrConst = (value: unknown, columnDataType: string) => ({
      displayName: String(value),
      value,
      columnDataType,
      $jsonTypeID: ATTRIBUTE_CONSTANT_POST_TYPE_ID,
      $jsonType: "AttributeConstantPostJsonRequestMessage",
    });
    const isPattern = (op: string) =>
      (STRING_PATTERN_OPERATORS as readonly string[]).includes(op);
    const buildLeaf = (c: CriterionLeaf, andOr: string | undefined) => {
      const base = {
        attributeColumnID: c.attributeColumnID,
        ...(c.inclusion ? { inclusionRule: c.inclusion } : {}),
        ...(andOr ? { andOr } : {}),
      };
      switch (criterionShapeOf(c)!) {
        case "inList":
          return {
            ...base,
            constantValueList: c.inListValues,
            $jsonTypeID: CRITERION_ATTR_IN_LIST_TYPE_ID,
            $jsonType: "CriterionAttributeInListSelectionRuleJsonRequestMessage",
          };
        case "range":
          return {
            ...base,
            lowerValue: attrConst(c.rangeLow, dataTypes.get(c.attributeColumnID!)!),
            higherValue: attrConst(c.rangeHigh, dataTypes.get(c.attributeColumnID!)!),
            $jsonTypeID: CRITERION_IN_RANGE_TYPE_ID,
            $jsonType: "CriterionAttributeInRangeSelectionRuleJsonRequestMessage",
          };
        case "relativeDate": {
          const rd = c.relativeDate!;
          return {
            ...base,
            operator: rd.within,
            timeInterval: rd.unit,
            noOfIntervals: rd.count,
            comparisonAttribute: attrConst(rd.referenceDate ?? today, "Date"),
            $jsonTypeID: CRITERION_DATE_COMP_TYPE_ID,
            $jsonType: "CriterionDateComparisonSelectionRuleJsonRequestMessage",
          };
        }
        case "null":
          return {
            ...base,
            inclusionRule: c.isNull ? "Include" : "Exclude",
            $jsonTypeID: CRITERION_NULL_TYPE_ID,
            $jsonType: "CriterionNullSelectionRuleJsonRequestMessage",
          };
        case "comparison":
        default: {
          const op = c.operator!;
          const dt = dataTypes.get(c.attributeColumnID!)!;
          const useStringSearch =
            isPattern(op) ||
            ((op === "EqualTo" || op === "NotEqualTo") && dt === "String");
          if (useStringSearch) {
            return {
              ...base,
              searchString: String(c.value),
              operator: op,
              $jsonTypeID: CRITERION_STRING_SEARCH_TYPE_ID,
              $jsonType: "CriterionStringSearchSelectionRuleJsonRequestMessage",
            };
          }
          return {
            ...base,
            criterionOperator: op,
            attributeConstant: attrConst(c.value, dt),
            $jsonTypeID: CRITERION_ATTR_CONST_TYPE_ID,
            $jsonType: "CriterionAttributeConstantSelectionRuleJsonRequestMessage",
          };
        }
      }
    };
    const items = elements.map((el, i) => {
      const andOr = i === 0 ? undefined : (el.andOr ?? "And");
      if (Array.isArray(el.group) && el.group.length > 0) {
        return {
          displayName: "group",
          resolutionTableName,
          inclusionRule: el.inclusion ?? "Include",
          ...(andOr ? { andOr } : {}),
          criteriaListItems: (el.group as CriterionLeaf[]).map((atom, j) =>
            buildLeaf(atom, j === 0 ? undefined : (atom.andOr ?? "And")),
          ),
          $jsonTypeID: CRITERIA_LIST_TYPE_ID,
          $jsonType: "CriteriaListJsonRequestMessage",
        };
      }
      return buildLeaf(el, andOr);
    });
    return { items };
  }

  // Resolve a Standard selection rule by NAME → its id. Exact
  // case-insensitive match via search-file-infos; 0 → not-found, >1 → ambiguous
  // (lists candidate folders). Never a silent pick — mirrors the folder/attr contract.
  async function resolveRuleByName(
    userToken: string | undefined,
    name: string,
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<{ id: string } | { error: string }> {
    return sharedResolveRuleByName(rpiClient, userToken, name, clientId, baseUrl);
  }

  // returnCount support — deterministic "edit and count" in ONE tool call.
  // After a write, read the rule's ACTUAL stored name (get-by-id = ground truth,
  // never the prompt) and run the count on the write's OWN returned id. Returns
  // {name, count}, or {name, countError} if the count job fails (the write already
  // succeeded). This is what makes identity + count tool-sourced, not LLM-derived.
  async function readNameAndCount(
    userToken: string | undefined,
    ruleId: string,
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<{ name: string | null; count?: number; countError?: string }> {
    let name: string | null = null;
    try {
      const rule = await rpiClient.get<{ name?: string | null }>(
        userToken,
        "/client/files/standard-selection-rule",
        { ID: ruleId },
        { clientId, baseUrl, signal: AbortSignal.timeout(30_000) },
      );
      name = rule?.name ?? null;
    } catch {
      /* name read is best-effort; the count is the point */
    }
    try {
      const job = await runSelectionRuleJob<SelectionRuleCountResults>(
        userToken,
        "/client/jobs/start/selection-rule-count",
        "/client/jobs/results/selection-rule-count-results",
        ruleId,
        300,
        clientId,
        false,
        baseUrl,
      );
      return { name, count: (job.results as { count?: number })?.count };
    } catch (e) {
      return {
        name,
        countError: e instanceof Error ? e.message : String(e),
      };
    }
  }

  async function runSelectionRuleJob<TResults>(
    userToken: string | undefined,
    startPath: string,
    resultsPath: string,
    selectionRuleId: string,
    timeoutSeconds: number,
    clientId: string | undefined,
    verbose: boolean,
    baseUrl: string | undefined,
  ): Promise<{ jobId: number; status: ClientJobSummary; results: TResults }> {
    // 1. Kick off the job — RPI returns a ClientJobSummary with the assigned jobID.
    const startResp = await rpiClient.post<ClientJobSummary>(
      userToken,
      startPath,
      { id: selectionRuleId },
      { clientId, verbose: true, baseUrl },
    );
    const jobId = startResp.jobID;
    if (jobId === undefined || jobId === null) {
      throw new Error(
        `RPI did not return a jobID when starting ${startPath}. Response: ${JSON.stringify(startResp)}`,
      );
    }

    // 2. Poll /jobs/job/status every 1s until Completed or Failed.
    const finalStatus = await pollUntilTerminal<ClientJobSummary>(
      () =>
        rpiClient.get<ClientJobSummary>(
          userToken,
          "/client/jobs/job/status",
          { ID: String(jobId) },
          { clientId, verbose: true, baseUrl },
        ),
      {
        intervalMs: 1000,
        timeoutMs: timeoutSeconds * 1000,
        isTerminal: (s) =>
          s.status === "Completed"
            ? "completed"
            : s.status === "Failed"
              ? "failed"
              : "pending",
        isNotStarted: (s) => s.status === "WaitingExecution",
        failureReason: (s) => s.errorMessage ?? s.lastStatusMessage ?? undefined,
      },
    );

    // 3. Fetch results. Count and waterfall jobs persist to *different*
    //    endpoints with different shapes — the caller supplies resultsPath.
    //    Results are keyed by (ID, PageNumber); PageNumber is range-validated
    //    1..2147483647 and omitting it 404s (API-ClientJobResultsNotFound).
    //    Both result sets are single-page (waterfall: isPagingSupported=false;
    //    count: one persisted collection), so page 1 is always complete.
    const results = await rpiClient.get<TResults>(
      userToken,
      resultsPath,
      { ID: String(jobId), PageNumber: "1" },
      { clientId, verbose, baseUrl },
    );

    return { jobId, status: finalStatus, results };
  }

  registerTool(
    "run_selection_rule_count",
    {
      _meta: { endpoints: ["/client/jobs/start/selection-rule-count"] },
      title: "Run Selection Rule Count",
      description:
        "Start a selection-rule count job, poll until complete, and return the count. Counts a STANDARD selection rule. A Basic (document-database) rule can't be counted with this tool: RPI's count job fails for it (\"not based on an SQL definition\"). Combines POST /client/jobs/start/selection-rule-count → poll GET /client/jobs/job/status → GET /client/jobs/results/selection-rule-count-results. Returns `{jobId, status, results}`. Fails with a timeout error if the job does not finish within `timeoutSeconds` (default 300s).",
      inputSchema: {
        selectionRuleId: z
          .string()
          .min(1)
          .describe("The RPI ID of the Standard selection rule"),
        timeoutSeconds: timeoutSecondsSchema,
        clientId: clientIdSchema,
        verbose: verboseSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ selectionRuleId, timeoutSeconds, clientId, verbose }, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const out = await runSelectionRuleJob<SelectionRuleCountResults>(
          userToken,
          "/client/jobs/start/selection-rule-count",
          // Selection-rule count jobs persist to the DEDICATED
          // selection-rule-count-results endpoint — NOT the generic
          // /client/jobs/results/count-results (that 404s with
          // ClientJobResultsNotFound even with a valid ID+PageNumber).
          // Exact parallel to the waterfall endpoint distinction.
          "/client/jobs/results/selection-rule-count-results",
          selectionRuleId,
          timeoutSeconds,
          clientId,
          verbose,
          targetUrlOf(extra),
        );
        return jsonContent(out);
      } catch (error) {
        return errorContent("Error running selection rule count", error);
      }
    },
  );

  registerTool(
    "run_selection_rule_waterfall",
    {
      _meta: { endpoints: ["/client/jobs/start/selection-rule-waterfall"] },
      title: "Run Selection Rule Waterfall",
      description:
        "Start a selection-rule waterfall job (step-by-step count breakdown), poll until complete, and return the results. Same lifecycle as run_selection_rule_count but against POST /client/jobs/start/selection-rule-waterfall. Runs on a STANDARD selection rule; a Basic (document-database) rule isn't SQL-based and can't be run with this tool. Returns `{jobId, status, results}`.",
      inputSchema: {
        selectionRuleId: z
          .string()
          .min(1)
          .describe("The RPI ID of the Standard selection rule"),
        timeoutSeconds: timeoutSecondsSchema,
        clientId: clientIdSchema,
        verbose: verboseSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ selectionRuleId, timeoutSeconds, clientId, verbose }, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const out = await runSelectionRuleJob<WaterfallResults>(
          userToken,
          "/client/jobs/start/selection-rule-waterfall",
          "/client/jobs/results/selection-rule-waterfall-results",
          selectionRuleId,
          timeoutSeconds,
          clientId,
          verbose,
          targetUrlOf(extra),
        );
        return jsonContent(out);
      } catch (error) {
        return errorContent("Error running selection rule waterfall", error);
      }
    },
  );

  registerTool(
    "get_selection_rule_sql_count_query",
    {
      _meta: { endpoints: ["/client/files/standard-selection-rule/sqlCountQuery"] },
      title: "Get Selection Rule SQL Count Query",
      description:
        "Fetch the generated SQL COUNT(*) query that RPI would execute for a Standard selection rule, without running a job. GET /client/files/standard-selection-rule/sqlCountQuery. Use this to preview the SQL or debug query generation.",
      inputSchema: {
        selectionRuleId: z
          .string()
          .min(1)
          .describe("The RPI ID of the Standard selection rule"),
        clientId: clientIdSchema,
        verbose: verboseSchema,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ selectionRuleId, clientId, verbose }, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const result = await rpiClient.get(
          userToken,
          "/client/files/standard-selection-rule/sqlCountQuery",
          { ID: selectionRuleId },
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        return jsonContent(result);
      } catch (error) {
        return errorContent(
          "Error getting selection rule SQL count query",
          error,
        );
      }
    },
  );

  registerTool(
    "list_basic_selection_rule_document_definitions",
    {
      _meta: { endpoints: ["/client/files/document-database-decision/document-definitions"] },
      title: "List Basic Selection Rule Document Definitions",
      description:
        "List the document definitions available for Basic selection rules (document-database-decisions) in the current tenant. The RPI endpoint takes no query params — returns all available definitions; this tool applies client-side name filtering and pagination. Returns a card view `{id, name, description}` per item by default; pass `verbose: true` to get the full RPI response.",
      inputSchema: {
        pageNumber: pageNumberSchema,
        pageSize: pageSizeSchema,
        nameFilter: z
          .string()
          .optional()
          .describe("Case-insensitive substring filter on definition name"),
        clientId: clientIdSchema,
        verbose: verboseSchema,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ pageNumber, pageSize, nameFilter, clientId, verbose }, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const all = await rpiClient.get<Record<string, unknown>>(
          userToken,
          "/client/files/document-database-decision/document-definitions",
          undefined,
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        // RPI returns { definitions: [...] } from this endpoint (verified
        // against the live instance); fall back to other envelope keys
        // defensively for forward-compat.
        const rawItems =
          (all?.definitions as unknown[] | undefined) ??
          (all?.objects as unknown[] | undefined) ??
          (all?.results as unknown[] | undefined) ??
          (all?.documentDefinitions as unknown[] | undefined) ??
          [];
        const items = rawItems as Array<{
          id?: string | null;
          name?: string | null;
        }>;
        const filtered =
          nameFilter && nameFilter.length > 0
            ? filterByNameContains(items, nameFilter)
            : items;
        const page = paginate(filtered, pageNumber, pageSize);
        const body = {
          pageNumber,
          pageSize,
          totalCount: filtered.length,
          results: page,
        };
        const shaped = verbose ? body : mapResultsToCards(body, "results");
        return jsonContent(shaped);
      } catch (error) {
        return errorContent(
          "Error listing basic selection rule document definitions",
          error,
        );
      }
    },
  );

  // ===== Write tools (RPI 7.9) — gated by disableWriteTools; RPI_WRITE_TOOLS_ENABLED lets the curated ones through =====


  // -------------------------------------------------------------------------
  // Write POC — CREATE / DELETE for Standard selection rules.
  // Registered with readOnlyHint:false → gated by disableWriteTools unless the
  // name is in WRITE_TOOLS_ALLOWED (server.ts). Per-call AbortSignal only; no
  // global timeout is touched.
  // -------------------------------------------------------------------------

  registerTool(
    "create_selection_rule",
    {
      _meta: { endpoints: ["/client/files/standard-selection-rule"] },
      title: "Create Selection Rule (empty)",
      description:
        "Create a new EMPTY Standard selection rule (no criteria yet) via POST /client/files/standard-selection-rule. Prereqs: a writable parent folder — parentFolderID (GUID) OR parentFolderName (name/path, resolved internally) — and resolutionLevelIDOrName (the level NAME or its GUID). Returns `{id, statusCode, message}` with the new rule id. To create a rule WITH a criterion in one call, use create_entire_selection_rule instead. WRITE.",
      inputSchema: {
        name: z.string().min(1).describe("Name for the new selection rule"),
        description: z
          .string()
          .optional()
          .describe("Optional description"),
        parentFolderID: z
          .string()
          .min(1)
          .optional()
          .describe("GUID of the writable parent folder. Provide this OR parentFolderName."),
        parentFolderName: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Parent folder NAME or PATH (alt to parentFolderID), resolved internally to its GUID via list_folders — exact case-insensitive; a nested folder uses a path with '\\\\' or '/' separators (e.g. \"Parent\\\\Child\"). Errors on 0 or >1 matches.",
          ),
        resolutionLevelIDOrName: z
          .string()
          .min(1)
          .describe(
            "Resolution level (target audience level) — accepts the level NAME or its GUID",
          ),
        clientId: clientIdSchema,
        verbose: verboseSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (
      { name, description, parentFolderID, parentFolderName, resolutionLevelIDOrName, clientId, verbose },
      extra,
    ) => {
      const userToken = extra.authInfo?.token;
      try {
        const baseUrl = targetUrlOf(extra);
        const folder = await resolveParentFolder(
          userToken,
          parentFolderID,
          parentFolderName,
          clientId,
          baseUrl,
        );
        if ("error" in folder)
          return writeErrorContent("Error creating selection rule", new Error(folder.error));
        const body: components["schemas"]["SelectionRulePostJsonRequestMessage"] =
          {
            name,
            ...(description ? { description } : {}),
            parentFolderID: folder.id,
            resolutionLevelIDOrName,
            overrideResolutionLevel: false,
            // Structurally-required nullable keys — send explicit nulls (the
            // spec marks these required-but-nullable; only meaningful when
            // overrideResolutionLevel is true, which the POC never sets).
            overrideResolutionDatabaseID: null,
            overrideResolutionTableName: null,
            overrideResolutionColumnName: null,
            $jsonTypeID: SELECTION_RULE_POST_TYPE_ID,
            $jsonType: "SelectionRulePostJsonRequestMessage",
          };
        const resp = await rpiClient.post<JsonResponseMessage>(
          userToken,
          "/client/files/standard-selection-rule",
          body,
          {
            clientId,
            verbose,
            baseUrl: targetUrlOf(extra),
            signal: AbortSignal.timeout(WRITE_CALL_TIMEOUT_MS),
          },
        );
        return jsonContent(assertCreated("create_selection_rule", resp));
      } catch (error) {
        return writeErrorContent("Error creating selection rule", levelNotFound(error, resolutionLevelIDOrName));
      }
    },
  );

  registerTool(
    "create_entire_selection_rule",
    {
      _meta: {
        endpoints: ["/client/files/standard-selection-rule/advance-entire-rule"],
      },
      title: "Create Selection Rule with criteria (one-shot)",
      description:
        "Create a Standard selection rule with ONE OR MORE criteria in a single call via POST /client/files/standard-selection-rule/advance-entire-rule. Each criteria[] element is a LEAF (attributeColumnID + exactly one shape) or a GROUP (`group`: inner leaves, parenthesized). LEAF shapes: IN-LIST (`inListValues`); COMPARISON (`operator` + `value` — EqualTo, NotEqualTo, GreaterThan, GreaterThanEqualTo, LessThan, LessThanEqualTo, StartsWith, EndsWith, Contains); RANGE (`rangeLow` + `rangeHigh`, inclusive); RELATIVE DATE (`relativeDate`); IS-NULL (`isNull`: true = IS NULL, false = IS NOT NULL, no value). A GROUP element sets `group` (an array of leaves) + optional `andOr` — it parenthesizes its inner leaves, enabling e.g. A AND (B OR C). Groups are SINGLE-LEVEL (an atom inside a group cannot itself be a group). Everything combines LEFT-TO-RIGHT by each item's `andOr` (And=intersection, Or=union); the FIRST item's andOr is ignored (at each level). The tool routes '=' correctly and resolves columnDataType + the group's resolution table AUTHORITATIVELY — you pass no types. Each leaf identifies its attribute by attributeColumnID (GUID) OR attributeName (resolved internally to the GUID via SearchAttributes; exact case-insensitive, errors on 0 or >1 matches). NotEqualTo also matches NULL rows. Prereqs: a writable parent folder — parentFolderID (GUID) OR parentFolderName (name/path, resolved internally) — and resolutionLevelIDOrName (NAME or GUID); each attribute must be a real Attribute file on the level's table. Returns `{id, statusCode, message}`. Set returnCount:true to ALSO run the count and return `{id, name, statusCode, count}` in this same call (deterministic create-and-count). WRITE.",
      inputSchema: {
        name: z.string().min(1).describe("Name for the new selection rule"),
        description: z.string().optional().describe("Optional description"),
        parentFolderID: z
          .string()
          .min(1)
          .optional()
          .describe("GUID of the writable parent folder. Provide this OR parentFolderName."),
        parentFolderName: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Parent folder NAME or PATH (alt to parentFolderID), resolved internally to its GUID via list_folders — exact case-insensitive; a nested folder uses a path with '\\\\' or '/' separators (e.g. \"Parent\\\\Child\"). Errors on 0 or >1 matches.",
          ),
        resolutionLevelIDOrName: z
          .string()
          .min(1)
          .describe("Resolution level — the level NAME or its GUID"),
        criteria: z
          .array(criterionElementSchema)
          .min(1)
          .describe(
            "One or more criteria. Each element is a LEAF ((attributeColumnID OR attributeName) + one of inListValues | operator+value | rangeLow+rangeHigh | relativeDate | isNull) OR a GROUP (`group`: [leaves]).",
          ),
        returnCount: returnCountSchema,
        clientId: clientIdSchema,
        verbose: verboseSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (
      { name, description, parentFolderID, parentFolderName, resolutionLevelIDOrName, criteria, returnCount, clientId, verbose },
      extra,
    ) => {
      const userToken = extra.authInfo?.token;
      try {
        const baseUrl = targetUrlOf(extra);
        const folder = await resolveParentFolder(
          userToken,
          parentFolderID,
          parentFolderName,
          clientId,
          baseUrl,
        );
        if ("error" in folder)
          return writeErrorContent(
            "Error creating entire selection rule",
            new Error(folder.error),
          );
        const resolvedParentFolderID = folder.id;

        const assembled = await assembleCriteriaItems(
          userToken,
          criteria,
          resolutionLevelIDOrName,
          clientId,
          baseUrl,
        );
        if ("error" in assembled)
          return writeErrorContent(
            "Error creating entire selection rule",
            new Error(assembled.error),
          );
        const items = assembled.items;
        const body: components["schemas"]["SelectionEntireRulePostJsonRequestMessage"] =
          {
            name,
            ...(description ? { description } : {}),
            parentFolderID: resolvedParentFolderID,
            resolutionLevelIDOrName,
            overrideResolutionLevel: false,
            overrideResolutionDatabaseID: null,
            overrideResolutionTableName: null,
            overrideResolutionColumnName: null,
            criteriaRuleItems:
              items as components["schemas"]["ISelectionRuleCriteriaItemCollectionJsonRequestMessage"][],
            $jsonTypeID: SELECTION_ENTIRE_RULE_POST_TYPE_ID,
            $jsonType: "SelectionEntireRulePostJsonRequestMessage",
          };
        const resp = await rpiClient.post<JsonResponseMessage>(
          userToken,
          "/client/files/standard-selection-rule/advance-entire-rule",
          body,
          {
            clientId,
            verbose,
            baseUrl,
            signal: AbortSignal.timeout(WRITE_CALL_TIMEOUT_MS),
          },
        );
        const created = assertCreated("create_entire_selection_rule", resp);
        if (returnCount) {
          const cn = await readNameAndCount(userToken, created.id, clientId, baseUrl);
          return jsonContent({ ...created, ...cn });
        }
        return jsonContent(created);
      } catch (error) {
        return writeErrorContent("Error creating entire selection rule", levelNotFound(error, resolutionLevelIDOrName));
      }
    },
  );

  registerTool(
    "delete_selection_rule",
    {
      _meta: { endpoints: ["/client/files/standard-selection-rule"] },
      title: "Delete Selection Rule",
      description:
        "Delete a Standard selection rule by its RPI ID via DELETE /client/files/standard-selection-rule. Slow server-side (often >120s under load) and RPI completes the delete even if the client wait elapses, so this uses a long budget AND verifies removal by read-back: it returns `{deleted, id, confirmed}` reflecting the TRUE state — `confirmed:true` once the rule is gone (`alreadyGone:true` if it was already gone). If RPI has not deleted it by the end of the tool's time it returns `{deleted:false, confirmed:false, status:\"still_present\"}` with the next step: RPI never deletes a rule an audience uses, and may not say so — remove the rule from that audience first. A refused delete is an error. Idempotent. WRITE / DESTRUCTIVE.",
      inputSchema: {
        selectionRuleId: z
          .string()
          .min(1)
          .describe("The RPI ID of the Standard selection rule to delete"),
        clientId: clientIdSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ selectionRuleId: selectionRuleIdArg, clientId }, extra) => {
      const deadline = deleteDeadline(Date.now());
      const userToken = extra.authInfo?.token;
      const baseUrl = targetUrlOf(extra);
      // RPI re-ids a rule on every save: delete the CURRENT version, not an earlier id.
      const selectionRuleId = await currentFileId(rpiClient, userToken, "/client/files/standard-selection-rule", selectionRuleIdArg, clientId, baseUrl);
      let deleteReturned = false;
      try {
        await rpiClient.delete(
          userToken,
          "/client/files/standard-selection-rule",
          { ID: selectionRuleId },
          {
            clientId,
            baseUrl,
            // DELETE gets its own long budget (not the 120s create budget), within
            // the tool's deadline (./delete-budget.ts).
            signal: AbortSignal.timeout(deleteCallTimeoutMs(DELETE_CALL_TIMEOUT_MS, deadline)),
          },
        );
        deleteReturned = true;
      } catch (error) {
        // RPI answers 409 both for a rule that is already gone (FSINotFound) and for
        // a delete it refuses (the rule has dependent files, e.g. an audience filter
        // references it): one read-back tells them apart.
        if (error instanceof RpiApiError && error.status === 409) {
          if ((await verifyRuleGone(userToken, selectionRuleId, clientId, baseUrl, deadline, 1)) === "gone")
            return jsonContent({
              deleted: true,
              id: selectionRuleId,
              alreadyGone: true,
              confirmed: true,
            });
          return writeErrorContent(
            "Error deleting selection rule",
            new Error(
              "RPI refused the delete (409 Conflict) and the rule still exists — another file depends on it (an audience that references it); delete that first",
            ),
          );
        }
        // Not allowed (401/403): RPI's answer is final — nothing to verify.
        if (error instanceof RpiApiError && (error.status === 401 || error.status === 403)) {
          return writeErrorContent("Error deleting selection rule", error);
        }
        // Timeout/abort or transient: RPI may still be completing the delete
        // server-side. Do NOT fail here — verify the true state by read-back.
      }

      // Fire-and-verify: confirm the rule is actually gone (it deletes eventually
      // even when the client call aborted). The reported outcome is the TRUE state.
      const state = await verifyRuleGone(userToken, selectionRuleId, clientId, baseUrl, deadline);
      if (state === "unknown") {
        // No read-back could read the rule: its state is unknown — never reported as present or deleting.
        return writeErrorContent(
          "Error deleting selection rule",
          new Error(
            `the delete ${deleteReturned ? "returned" : "did not complete"} and no check afterwards could read the rule, so whether it was deleted is unknown. Check with get_standard_selection_rule_by_id.`,
          ),
        );
      }
      if (state === "gone") {
        return jsonContent({
          deleted: true,
          id: selectionRuleId,
          confirmed: true,
          ...(deleteReturned
            ? {}
            : { note: "delete completed server-side after the client wait" }),
        });
      }

      // Not confirmed gone within the budget.
      if (deleteReturned) {
        // Unusual: the DELETE returned OK but the rule still reads back.
        return jsonContent({
          deleted: false,
          id: selectionRuleId,
          confirmed: false,
          status: "unconfirmed",
          note: "delete call returned but the rule still reads back — re-check with get/list shortly",
        });
      }
      // The rule is still there and RPI never answered: it may still be deleting
      // (live: a held delete that finished minutes later), or it refused without
      // saying so (live: RPI held the DELETE of a rule an audience uses for the full
      // wait, then kept the rule). The note names both, never "did not delete".
      return jsonContent({
        deleted: false,
        id: selectionRuleId,
        confirmed: false,
        status: "still_present",
        note:
          "RPI did not confirm the delete in time. It may still be finishing, or an audience uses the rule. Check again in a minute with get_standard_selection_rule_by_id; if it's still there, remove it from that audience first, then delete again.",
      });
    },
  );

  // -------------------------------------------------------------------------
  // UPDATE — replace ALL criteria on a saved rule. PATCH
  // advance-criteria-rule-items with the SAME criteria[] vocabulary as
  // create_entire_selection_rule. Fast (~1.4s) — no count job in the write.
  // -------------------------------------------------------------------------
  registerTool(
    "update_selection_rule",
    {
      _meta: {
        endpoints: [
          "/client/files/standard-selection-rule/advance-criteria-rule-items",
        ],
      },
      title: "Update Selection Rule criteria (replace all)",
      description:
        "REPLACE all criteria on an existing Standard selection rule in one call via PATCH /client/files/standard-selection-rule/advance-criteria-rule-items. Identify the rule by selectionRuleId (GUID) OR ruleName (resolved internally; exact case-insensitive, errors on 0/ambiguous). `criteria` uses the EXACT same vocabulary as create_entire_selection_rule — LEAF ((attributeColumnID OR attributeName) + one of inListValues | operator+value | rangeLow+rangeHigh | relativeDate | isNull) or a GROUP (`group`: [leaves]); attributeName + the group table resolve internally, scoped to resolutionLevelIDOrName (the rule's level — required for name/group resolution). This REPLACES the whole criteria set (not append — use append_selection_rule_criterion to add one). Returns `{updated, id}`. Set returnCount:true to ALSO run the count and return `{id, name, statusCode, count}` in this same call — the deterministic way to 'update X and give me the count' (name + count come from the tool, never re-resolved by name). WRITE.",
      inputSchema: {
        selectionRuleId: z
          .string()
          .min(1)
          .optional()
          .describe("GUID of the rule to update. Provide this OR ruleName."),
        ruleName: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Name of the rule to update (alt to selectionRuleId), resolved internally; errors on 0 or >1 matches.",
          ),
        resolutionLevelIDOrName: z
          .string()
          .min(1)
          .describe(
            "The rule's resolution level (NAME or GUID) — needed to resolve attributeName and build groups.",
          ),
        criteria: z
          .array(criterionElementSchema)
          .min(1)
          .describe(
            "The NEW full criteria set (replaces existing). Same shapes as create_entire_selection_rule.",
          ),
        returnCount: returnCountSchema,
        clientId: clientIdSchema,
        verbose: verboseSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (
      { selectionRuleId, ruleName, resolutionLevelIDOrName, criteria, returnCount, clientId, verbose },
      extra,
    ) => {
      const userToken = extra.authInfo?.token;
      try {
        const baseUrl = targetUrlOf(extra);
        if (selectionRuleId && ruleName)
          return writeErrorContent(
            "Error updating selection rule",
            new Error("set selectionRuleId OR ruleName, not both"),
          );
        let ruleId = selectionRuleId;
        if (!ruleId) {
          if (!ruleName)
            return writeErrorContent(
              "Error updating selection rule",
              new Error("selectionRuleId or ruleName is required"),
            );
          const r = await resolveRuleByName(userToken, ruleName, clientId, baseUrl);
          if ("error" in r)
            return writeErrorContent("Error updating selection rule", new Error(r.error));
          ruleId = r.id;
        }
        const assembled = await assembleCriteriaItems(
          userToken,
          criteria,
          resolutionLevelIDOrName,
          clientId,
          baseUrl,
        );
        if ("error" in assembled)
          return writeErrorContent(
            "Error updating selection rule",
            new Error(assembled.error),
          );
        const resp = await rpiClient.patch<JsonResponseMessage>(
          userToken,
          "/client/files/standard-selection-rule/advance-criteria-rule-items",
          // criteriaRuleItems: each item is built per criterion kind (with its own $jsonTypeID) by assembleCriteriaItems.
          { id: ruleId, criteriaRuleItems: assembled.items },
          {
            clientId,
            verbose,
            baseUrl,
            signal: AbortSignal.timeout(WRITE_CALL_TIMEOUT_MS),
          },
        );
        // RPI may reassign the file id on a criteria rewrite — use the response id.
        const newId = resp?.id ?? ruleId;
        const out: Record<string, unknown> = {
          updated: true,
          id: newId,
          statusCode: resp?.statusCode,
          message: resp?.message,
        };
        if (returnCount)
          Object.assign(out, await readNameAndCount(userToken, newId, clientId, baseUrl));
        return jsonContent(out);
      } catch (error) {
        return writeErrorContent("Error updating selection rule", error);
      }
    },
  );

  // -------------------------------------------------------------------------
  // APPEND — add ONE criterion to a saved rule. Per-type PATCH
  // append/criterion-* (the URL IS the type — no $jsonTypeID in the body). We
  // classify the flat leaf with the shared assembly, then route to the matching
  // endpoint. Fast (~1.3s). Groups are not appendable (single leaf only).
  // -------------------------------------------------------------------------
  registerTool(
    "append_selection_rule_criterion",
    {
      _meta: {
        endpoints: [
          "/client/files/standard-selection-rule/append/criterion-attribute-in-list",
          "/client/files/standard-selection-rule/append/criterion-attribute-constant",
          "/client/files/standard-selection-rule/append/criterion-string-search",
          "/client/files/standard-selection-rule/append/criterion-attribute-in-range",
          "/client/files/standard-selection-rule/append/criterion-date-comparison",
          "/client/files/standard-selection-rule/append/criterion-null-selection",
        ],
      },
      title: "Append one criterion to a Selection Rule",
      description:
        "Add ONE criterion to an existing Standard selection rule (joined by andOr, default And) via the matching PATCH /client/files/standard-selection-rule/append/criterion-* endpoint — the tool routes by shape, you pass no type. Identify the rule by selectionRuleId (GUID) OR ruleName. The criterion is ONE leaf: (attributeColumnID OR attributeName) + exactly one of inListValues | operator+value | rangeLow+rangeHigh | relativeDate | isNull (same as a create leaf; groups are NOT appendable). attributeName resolves internally, scoped to resolutionLevelIDOrName. Append REASSIGNS the rule's file id — the returned `id` is the NEW one. Set returnCount:true to ALSO run the count on that new id and return `{id, name, statusCode, count}` in this same call (deterministic append-and-count; no name re-resolve needed). Returns `{appended, id}`. WRITE.",
      inputSchema: {
        selectionRuleId: z
          .string()
          .min(1)
          .optional()
          .describe("GUID of the rule to append to. Provide this OR ruleName."),
        ruleName: z
          .string()
          .min(1)
          .optional()
          .describe("Name of the rule (alt to selectionRuleId), resolved internally."),
        resolutionLevelIDOrName: z
          .string()
          .min(1)
          .describe("The rule's resolution level (NAME or GUID) — for attributeName resolution."),
        ...criterionLeafShape,
        returnCount: returnCountSchema,
        clientId: clientIdSchema,
        verbose: verboseSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const baseUrl = targetUrlOf(extra);
        const {
          selectionRuleId,
          ruleName,
          resolutionLevelIDOrName,
          returnCount,
          clientId,
          verbose,
          ...leaf
        } = args as Record<string, unknown>;
        if (selectionRuleId && ruleName)
          return writeErrorContent(
            "Error appending criterion",
            new Error("set selectionRuleId OR ruleName, not both"),
          );
        let ruleId = selectionRuleId as string | undefined;
        if (!ruleId) {
          if (!ruleName)
            return writeErrorContent(
              "Error appending criterion",
              new Error("selectionRuleId or ruleName is required"),
            );
          const r = await resolveRuleByName(
            userToken,
            ruleName as string,
            clientId as string | undefined,
            baseUrl,
          );
          if ("error" in r)
            return writeErrorContent("Error appending criterion", new Error(r.error));
          ruleId = r.id;
        }
        if ((leaf as { group?: unknown }).group !== undefined)
          return writeErrorContent(
            "Error appending criterion",
            new Error("append takes a single leaf criterion, not a group"),
          );
        // Reuse the shared assembly on a 1-element criteria[] to classify + resolve
        // the leaf exactly like create/update, then route to the per-type endpoint.
        const assembled = await assembleCriteriaItems(
          userToken,
          [leaf],
          resolutionLevelIDOrName as string,
          clientId as string | undefined,
          baseUrl,
        );
        if ("error" in assembled)
          return writeErrorContent("Error appending criterion", new Error(assembled.error));
        const item = assembled.items[0] as Record<string, unknown>;
        const ENDPOINT: Record<string, string> = {
          CriterionAttributeInListSelectionRuleJsonRequestMessage:
            "criterion-attribute-in-list",
          CriterionAttributeConstantSelectionRuleJsonRequestMessage:
            "criterion-attribute-constant",
          CriterionStringSearchSelectionRuleJsonRequestMessage:
            "criterion-string-search",
          CriterionAttributeInRangeSelectionRuleJsonRequestMessage:
            "criterion-attribute-in-range",
          CriterionDateComparisonSelectionRuleJsonRequestMessage:
            "criterion-date-comparison",
          CriterionNullSelectionRuleJsonRequestMessage:
            "criterion-null-selection",
        };
        const endpoint = ENDPOINT[item.$jsonType as string];
        if (!endpoint)
          return writeErrorContent(
            "Error appending criterion",
            new Error(`this criterion shape has no append endpoint (${item.$jsonType})`),
          );
        // The append body carries the rule id + the criterion's own fields; the
        // endpoint IS the type, so drop the discriminators.
        const { $jsonType, $jsonTypeID, ...fields } = item;
        void $jsonType;
        void $jsonTypeID;
        const resp = await rpiClient.patch<JsonResponseMessage>(
          userToken,
          `/client/files/standard-selection-rule/append/${endpoint}`,
          { id: ruleId, ...fields },
          {
            clientId: clientId as string | undefined,
            verbose: verbose as boolean | undefined,
            baseUrl,
            signal: AbortSignal.timeout(WRITE_CALL_TIMEOUT_MS),
          },
        );
        // NOTE: append REASSIGNS the rule's file id — use the response id (the NEW
        // id) so a follow-on count/edit uses it, not the now-stale input id.
        const newId = resp?.id ?? ruleId!;
        const out: Record<string, unknown> = {
          appended: true,
          id: newId,
          statusCode: resp?.statusCode,
          message: resp?.message,
        };
        if (returnCount)
          Object.assign(
            out,
            await readNameAndCount(
              userToken,
              newId,
              clientId as string | undefined,
              baseUrl,
            ),
          );
        return jsonContent(out);
      } catch (error) {
        return writeErrorContent("Error appending criterion", error);
      }
    },
  );
}
