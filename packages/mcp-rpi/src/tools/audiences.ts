import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { RpiApiError, type RPIApiClient } from "../client/rpi-api.js";
import type { components, SpecBody } from "../client/rpi-types.js";
import { writeToolsEnabled } from "../write-flag.js";
import { createToolRegistrar } from "../tool-categories.js";
import { targetUrlOf } from "./generated-shared.js";
import { searchFileInfos, enrichMatchesWithFullPath } from "../client/search.js";
import { pollUntilTerminal, PollingTimeoutError, JobFailedError, NotStartedError } from "../client/polling.js";
import { mapResultsToCards, stripNestedFields } from "./response-shapes.js";
import { createHash } from "node:crypto";
import { DELETE_VERIFY, deleteCallTimeoutMs, deleteDeadline, verifyReadTimeoutMs } from "./delete-budget.js";
import { isTimeout, TIMEOUT_TEXT } from "./timeout-text.js";
import {
  currentFileId,
  resolveAudienceByName,
  resolveParentFolder,
  resolveRuleByName,
  searchExactName,
} from "./rpi-resolvers.js";

type SearchResults =
  components["schemas"]["FileStorageItemJsonResponseMessageSearchResultsJsonResponseMessage"];
type AudienceDetail = components["schemas"]["DataflowTemplateJsonResponseMessage"];
type AudienceMetadata = components["schemas"]["MetaItemsJsonResponseMessage"];
type AudienceDefinitions =
  components["schemas"]["DataflowTemplateDefinitionsJsonResponseMessage"];
type AudienceDefinition =
  components["schemas"]["DataflowTemplateDefinitionJsonResponseMessage"];
type WorkflowInfo = components["schemas"]["WorkflowInfoJsonResponseMessage"];
type AudienceActivityStatus =
  components["schemas"]["AudienceActivityStatusJsonResponseMessage"];
type WorkflowsBlockInstancesResults =
  components["schemas"]["WorkflowsBlockInstancesResultsJsonResponseMessage"];
type DataflowResultRequest =
  components["schemas"]["DataflowResultRequestJsonResponseMessage"];
type DataflowTestInstances =
  components["schemas"]["DataflowTestInstancesJsonResponseMessage"];
type AudienceExecutionResults =
  components["schemas"]["AudienceExecutionResultsJsonResponseMessage"];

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

/** RPI file-type filter value for audience files. */
const AUDIENCE_FILE_TYPE = "Audience";

/** Pagination + verbose + clientId inputs shared by every audience tool. */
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

/** Case-insensitive substring match on `item.name`. */
function filterByNameContains<T extends { name?: string | null }>(
  items: T[],
  nameFilter: string,
): T[] {
  const needle = nameFilter.toLowerCase();
  return items.filter((i) => (i.name ?? "").toLowerCase().includes(needle));
}

/** Case-insensitive exact match on `item.id`. */
function findByIdExact<T extends { id?: string | null }>(
  items: T[],
  id: string,
): T | undefined {
  const needle = id.toLowerCase();
  return items.find((i) => (i.id ?? "").toLowerCase() === needle);
}

/** Case-insensitive exact match on `item.name`. */
function findByNameExact<T extends { name?: string | null }>(
  items: T[],
  name: string,
): T | undefined {
  const needle = name.toLowerCase();
  return items.find((i) => (i.name ?? "").toLowerCase() === needle);
}

/**
 * Case-insensitive exact match on `item.name` — returns ALL matches.
 * RPI permits same-named objects in different folders, so name lookups must
 * surface every collision (not just the first) for the caller to disambiguate.
 */
function filterByNameExact<T extends { name?: string | null }>(
  items: T[],
  name: string,
): T[] {
  const needle = name.toLowerCase();
  return items.filter((i) => (i.name ?? "").toLowerCase() === needle);
}

/** Slice an array by 1-based pageNumber + pageSize. */
function paginate<T>(items: T[], pageNumber: number, pageSize: number): T[] {
  const start = (pageNumber - 1) * pageSize;
  return items.slice(start, start + pageSize);
}

/** Wrap a result body in the standard MCP tool content response. */
function jsonContent(body: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }],
  };
}

/** Wrap a thrown error in the standard MCP tool error response. */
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

type JsonResponseMessage = components["schemas"]["JsonResponseMessage"];

// Audience authoring — hand-authored WRITE tools, siblings to the
// selection-rule authoring family. RPI builds audiences STEPWISE (there is no
// whole-audience POST): create the audience against a definition, then add a
// filter block that REFERENCES a pre-existing selection rule by id. The
// $jsonTypeID is the RPI 7.8 spec default (verified against rpi-api.generated.ts
// AudiencePostJsonRequestMessage @31875) and proven against a live instance.
const AUDIENCE_POST_TYPE_ID = "4c8ccd0b-0c32-4f30-9776-b6aa96336a0f";
// Suppression block-add — $jsonTypeIDs are the RPI 7.8 spec defaults
// (PatchAddSuppressionBlockJsonRequestMessage @63782, AddSuppressionJsonRequestMessage
// @28672) and were confirmed live. A suppression MUST be wired to an existing block
// via parentBlockID (without it RPI rejects with 409 "Orphaned blocks still exist");
// it lands as a CHILD of that block whose blockInput consumes the parent's output —
// i.e. it suppresses FROM the parent's set. add-suppression also REASSIGNS the
// audience file id (the response carries the new id — thread it forward).
const SUPPRESSION_BLOCK_POST_TYPE_ID = "82a38eba-de0e-4435-903e-fa7b1f313264";
const SUPPRESSION_ITEM_TYPE_ID = "037d5893-97f3-41b0-b2dc-1d3040c8a87c";
// Multi-filter block-add — a compound population "A AND/OR B …".
// $jsonTypeID is the RPI 7.8 spec default (PatchAddMultiFilterBlockJsonRequestMessage
// @63583), confirmed live. It is a ROOT block (blockInput=null, NO parentBlockID)
// like the single filter, but it REASSIGNS the audience file id (the response carries
// the new id; the old id still resolves via RPI versioning). It DOES hit the same
// required-metadata validation the single filter does.
const MULTI_FILTER_BLOCK_TYPE_ID = "146b2d6a-0363-4698-8b2b-90517fea9f5d";
// Split block-add — split a set into N outputs (random/percent/volume,
// optionally rule-gated). $jsonTypeIDs are the RPI 7.8 spec defaults
// (PatchAddSplitBlockJsonRequestMessage @63705, SplitDefinitionJsonRequestMessage
// @70988), confirmed live. DOWNSTREAM block (needs parentBlockID = terminal; a
// parentless split 200s but sits as a broken parallel root with blockInput=null),
// inherits the parent's metadata (409-defensive), and REASSIGNS the audience id.
const SPLIT_BLOCK_TYPE_ID = "c65609c0-b78b-48da-9aef-d1a0c70568d5";
const SPLIT_DEF_TYPE_ID = "66ddfc23-cfd3-4772-807d-58130b8dbac5";
// configure-split/add-outputs + remove-output request messages (9.21).
const SPLIT_OUTPUTS_PATCH_TYPE_ID = "09abdb18-1533-4d90-878f-d3a51202a33e";
const SPLIT_REMOVE_OUTPUT_TYPE_ID = "c328107e-8b7f-4981-bbb2-07b9a81eb4ef";
// Per-user write / delete budgets. Both stay under the transport ceiling (Bun
// idleTimeout 255s); a delete that finishes server-side past the wait is
// confirmed by read-back, not reported as a false timeout (mirrors SR delete).
const AUDIENCE_WRITE_TIMEOUT_MS = 120_000;
const AUDIENCE_DELETE_TIMEOUT_MS = 210_000;

/**
 * A metadata item as RPI returns it on an audience (GET /files/audience/metadata).
 * Permissive by design — we read only the few fields that decide "is this a
 * required field with no value?" and how to label it for the user.
 */
type MetaItem = {
  id?: string | null;
  name?: string | null;
  dbFieldName?: string | null;
  category?: string | null;
  value?: unknown;
  defaultValue?: unknown;
  isRequired?: boolean | null;
};

/** RPI's add-filter override shape ({id, parameterName, parameterValue}). */
type MetaItemOverride =
  components["schemas"]["AudienceAddMetaItemJsonRequestMessage"];

const isBlank = (v: unknown): boolean =>
  v === null ||
  v === undefined ||
  (typeof v === "string" && v.trim() === "");

/** A required field with neither a stored value nor a usable default. */
const requiredWithoutValue = (mi: MetaItem): boolean =>
  mi.isRequired === true && isBlank(mi.value) && isBlank(mi.defaultValue);

/** Stable human label for a metadata item (for prompting + matching). */
const metaLabel = (mi: MetaItem): string =>
  (mi.name && mi.name.trim()) ||
  (mi.dbFieldName && mi.dbFieldName.trim()) ||
  (mi.category && mi.category.trim()) ||
  (mi.id ?? "unnamed");

/**
 * Flatten RPI's audience-metadata response to a flat MetaItem[]. RPI nests items
 * either directly (`items`) or under `objects[].items` — handle both.
 */
function flattenMetaItems(meta: unknown): MetaItem[] {
  const m = meta as {
    items?: MetaItem[] | null;
    objects?: Array<{ items?: MetaItem[] | null }> | null;
  };
  const out: MetaItem[] = [];
  if (Array.isArray(m?.items)) out.push(...m.items);
  for (const o of m?.objects ?? []) if (Array.isArray(o?.items)) out.push(...o.items);
  return out;
}

/**
 * Match the rep-supplied metadata values against the audience's REQUIRED-no-value
 * fields. Returns the override list to send AND the list of required fields still
 * missing a value. Decision (b): never guess/placeholder a required value — if a
 * field is unmatched, it goes in `missing` so the agent can prompt the user.
 */
function buildMetaItemOverrides(
  metaItems: MetaItem[],
  supplied: Array<{ name: string; value: string }> | undefined,
): { overrides: MetaItemOverride[]; missing: Array<{ name: string; id: string }> } {
  const required = metaItems.filter(requiredWithoutValue);
  const overrides: MetaItemOverride[] = [];
  const missing: Array<{ name: string; id: string }> = [];
  for (const mi of required) {
    const label = metaLabel(mi);
    const hit = (supplied ?? []).find((s) => {
      const n = s.name.trim().toLowerCase();
      return (
        n === label.toLowerCase() ||
        (mi.dbFieldName != null &&
          n === mi.dbFieldName.trim().toLowerCase())
      );
    });
    if (hit && !isBlank(hit.value)) {
      overrides.push({
        id: mi.id ?? "",
        parameterName: label,
        parameterValue: hit.value,
      } as MetaItemOverride);
    } else {
      missing.push({ name: label, id: mi.id ?? "" });
    }
  }
  return { overrides, missing };
}

/**
 * Walk an audience detail's block tree (initialProcessBlocks + nested children).
 */
function flattenAudienceBlocks(detail: unknown): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const walk = (bs: unknown) => {
    for (const b of (bs as Array<Record<string, unknown>>) ?? []) {
      if (b && typeof b === "object") {
        out.push(b);
        walk(b.children);
      }
    }
  };
  walk((detail as { initialProcessBlocks?: unknown })?.initialProcessBlocks);
  return out;
}

/** An output no block consumes yet — where a new downstream block can attach. */
type OpenOutput = { blockId: string; blockName: string; outputId: string; outputName: string };

/**
 * The audience's OPEN outputs: every (block, output) whose output id
 * is not any block's blockInput.outputID. After a split each unconsumed split output
 * is its own open end, so attaching is output-level, not block-level.
 */
function openOutputs(detail: unknown): OpenOutput[] {
  const all = flattenAudienceBlocks(detail);
  const consumed = new Set<string>();
  for (const b of all) {
    const bi = b.blockInput as { outputID?: string } | null | undefined;
    if (bi && typeof bi === "object" && bi.outputID) consumed.add(bi.outputID.toLowerCase());
  }
  const out: OpenOutput[] = [];
  for (const b of all)
    for (const o of (b.outputs as Array<Record<string, unknown>>) ?? []) {
      const id = (o.outputID as string | undefined) ?? (o.id as string | undefined);
      if (id && !consumed.has(id.toLowerCase()))
        out.push({
          blockId: String(b.id),
          blockName: ((b.name as string) ?? "").trim(),
          outputId: id,
          outputName: ((o.sampleName as string) ?? "").trim(),
        });
    }
  return out;
}

/**
 * Pick the output a new downstream block attaches to. Exactly one open output →
 * that one. More than one → `attachToOutput` (an open output's NAME, exact, trimmed,
 * case-insensitive) is required. A consumed output is never a target. Every miss is
 * an error listing the open outputs — never a silent pick.
 */
function resolveAttachPoint(
  detail: unknown,
  attachToOutput: string | undefined,
): { target: OpenOutput } | { error: string } {
  if (flattenAudienceBlocks(detail).length === 0)
    return { error: "audience has no blocks to attach to — add a filter first" };
  const open = openOutputs(detail);
  const list = open.map((o) => `"${o.outputName}" (of ${o.blockName ? `"${o.blockName}"` : "a block"})`).join(", ");
  if (open.length === 0) return { error: "the audience has no open output to attach to. Nothing was changed." };
  if (attachToOutput == null) {
    if (open.length === 1) return { target: open[0]! };
    return {
      error: `this audience has ${open.length} open outputs — say which one to attach to with attachToOutput: ${list}. Nothing was changed.`,
    };
  }
  const want = normName(attachToOutput);
  const hits = open.filter((o) => normName(o.outputName) === want);
  if (hits.length === 1) return { target: hits[0]! };
  if (hits.length > 1)
    return { error: `ambiguous: ${hits.length} open outputs are named "${attachToOutput.trim()}". Nothing was changed.` };
  const consumedByName = flattenAudienceBlocks(detail).some((b) =>
    outputNamesOf(b).some((n) => normName(n) === want),
  );
  return {
    error: `${consumedByName ? `output "${attachToOutput.trim()}" already feeds another block` : `no open output named "${attachToOutput.trim()}"`}. Open outputs: ${list}. Nothing was changed.`,
  };
}

/** One caller-supplied split (percent OR volume; optional rule; random if absent). */
type SplitInput = {
  name?: string;
  percent?: number;
  volume?: number;
  selectionRuleId?: string;
  selectionRuleName?: string;
};
/** A split mapped to RPI's shape after defaulting + type resolution. */
type MappedSplit = {
  name: string;
  percentVolume: "Percent" | "Volume";
  value?: number;
  hasRule: boolean;
  hasValue: boolean;
  raw: SplitInput;
};

/**
 * Map caller splits to RPI's SplitDefinition shape and validate them,
 * mirroring DCC-UI's validateSplitBlockOutputs — reject BEFORE any RPI write:
 *   1. a single PERCENT split value cannot exceed 100;
 *   2. the sum of PERCENT splits WITHOUT a rule cannot exceed 100 (under-100 is fine —
 *      not enforced to ==100, no auto-fill);
 *   3. an include-all/rest split (no percent, no volume, no rule) — at most one, and it
 *      must be LAST;
 *   4. names are unique (each is defaulted to "Output N", so only collisions fail).
 * Names default to "Output N" (RPI rejects a null name), numbered audience-wide when
 * `numbering` is given. A split with neither percent
 * nor volume is a Volume "rest" (value omitted) — or, if it has a rule, "all matching".
 */
function mapAndValidateSplits(
  splits: SplitInput[],
  // Audience-wide output numbering (9.11): defaults continue past the audience's
  // existing split outputs and skip any name already in use.
  numbering?: { existingOutputs: number; used: ReadonlySet<string> },
): { mapped: MappedSplit[] } | { error: string } {
  const offset = numbering?.existingOutputs ?? 0;
  const taken = new Set<string>([
    ...(numbering?.used ?? []),
    ...splits.filter((s) => s.name && s.name.trim()).map((s) => normName(s.name!)),
  ]);
  let next = offset + 1;
  const mapped: MappedSplit[] = splits.map((s, i) => {
    let name: string;
    if (s.name && s.name.trim()) name = s.name.trim();
    else {
      let n = Math.max(next, offset + i + 1);
      while (taken.has(normName(`Output ${n}`))) n++;
      name = `Output ${n}`;
      taken.add(normName(name));
      next = n + 1;
    }
    const hasPercent = typeof s.percent === "number";
    const hasVolume = typeof s.volume === "number";
    const hasRule = !!(s.selectionRuleId || s.selectionRuleName);
    let percentVolume: "Percent" | "Volume";
    let value: number | undefined;
    if (hasPercent) {
      percentVolume = "Percent";
      value = s.percent;
    } else if (hasVolume) {
      percentVolume = "Volume";
      value = s.volume;
    } else {
      percentVolume = "Volume"; // a rest / all-matching output carries no value
      value = undefined;
    }
    return { name, percentVolume, value, hasRule, hasValue: hasPercent || hasVolume, raw: s };
  });
  for (const s of splits)
    if (typeof s.percent === "number" && typeof s.volume === "number")
      return { error: "a split cannot set both percent and volume — choose one per split" };
  for (const m of mapped)
    if (m.value != null && m.value < 0)
      return { error: `split "${m.name}": value cannot be negative (got ${m.value})` };
  // Rule 1: no single percent > 100.
  for (const m of mapped)
    if (m.percentVolume === "Percent" && m.value != null && m.value > 100)
      return { error: `split "${m.name}": a percent value cannot exceed 100 (got ${m.value})` };
  // Rule 2: sum of percent splits WITHOUT a rule cannot exceed 100 (strictly >100).
  const pctSum = mapped
    .filter((m) => m.percentVolume === "Percent" && !m.hasRule && m.value != null)
    .reduce((a, m) => a + (m.value as number), 0);
  if (pctSum > 100)
    return { error: `percent splits without a selection rule sum to ${pctSum}%, which exceeds 100%` };
  // Rule 3: include-all/rest (no value, no rule) — at most one, must be last.
  const restIdx = mapped.map((m, i) => (!m.hasValue && !m.hasRule ? i : -1)).filter((i) => i >= 0);
  if (restIdx.length > 1)
    return { error: "only one include-all/rest split (no percent, no volume, no rule) is allowed" };
  if (restIdx.length === 1 && restIdx[0] !== mapped.length - 1)
    return { error: "the include-all/rest split (no percent, no volume, no rule) must be the last split" };
  // Rule 4: unique names (case-insensitive).
  const lc = mapped.map((m) => m.name.toLowerCase());
  const dupAt = lc.findIndex((n, i) => lc.indexOf(n) !== i);
  if (dupAt >= 0)
    return { error: `duplicate split name "${mapped[dupAt].name}" — each split needs a unique name` };
  return { mapped };
}

/** Find the split block in an audience detail (has splitDefinitions / Split jsonType). */
function findSplitBlock(detail: unknown): Record<string, unknown> | undefined {
  return flattenAudienceBlocks(detail).find(
    (b) =>
      Array.isArray(b.splitDefinitions) ||
      (typeof b.$jsonType === "string" && (b.$jsonType as string).includes("Split")),
  );
}

/**
 * Shape RPI's blocks-instance-results into a flat per-output count breakdown
 *. Each block carries a "Output counts" ResultSet whose rows are
 * {label: <output name>, value: <count>} — e.g. Filter → "Filter", a split →
 * "A"/"B", a suppression → the records it KEEPS (not its drop-off; see
 * withSuppressionDropOff). Returns [{output, count}] across all blocks (NOT a
 * single number).
 */
function shapeAudienceCounts(blockResults: unknown): Array<{ output: string; count: number }> {
  const out: Array<{ output: string; count: number }> = [];
  const objs = ((blockResults as { objects?: unknown[] })?.objects ?? []) as Array<Record<string, unknown>>;
  for (const b of objs) {
    const sets = (((b.results as { results?: unknown[] })?.results ?? []) as Array<Record<string, unknown>>);
    for (const set of sets) {
      const rows = ((set.rows as Array<Record<string, unknown>>) ?? []);
      for (const row of rows) {
        const label = row.label as string | undefined;
        const value = row.value as number | undefined;
        if (label != null && typeof value === "number") out.push({ output: label, count: value });
      }
    }
  }
  return out;
}

type OutputCount = { output: string; count: number; dropped?: number; from?: string };

/**
 * A suppression's output count is the records it KEEPS. A rep asking "how many did
 * the suppression remove" needs the drop-off: the count of the output it reads from
 * (its blockInput) minus its own. Added as `dropped` + `from` on the suppression's
 * output; left off when a name is ambiguous or a count is missing — never guessed.
 */
function withSuppressionDropOff(counts: OutputCount[], detail: unknown): OutputCount[] {
  const blocks = flattenAudienceBlocks(detail);
  const nameOfOutput = new Map<string, string>();
  for (const b of blocks)
    for (const o of (b.outputs as AudienceBlock[]) ?? []) {
      const id = (o.outputID as string | undefined) ?? (o.id as string | undefined);
      if (id) nameOfOutput.set(id.toLowerCase(), ((o.sampleName as string) ?? "").trim());
    }
  const countOf = (name: string) => {
    const hits = counts.filter((c) => c.output === name);
    return hits.length === 1 ? hits[0]!.count : undefined;
  };
  const drop = new Map<string, { dropped: number; from: string }>();
  for (const b of blocks) {
    if (blockKind(b) !== "suppression") continue;
    const inputId = (b.blockInput as { outputID?: string } | null | undefined)?.outputID;
    const from = inputId ? nameOfOutput.get(inputId.toLowerCase()) : undefined;
    const outName = outputNamesOf(b)[0];
    if (!from || !outName) continue;
    const before = countOf(from);
    const after = countOf(outName);
    if (before === undefined || after === undefined) continue;
    drop.set(outName, { dropped: before - after, from });
  }
  return counts.map((c) => (drop.has(c.output) ? { ...c, ...drop.get(c.output)! } : c));
}

/** Collect every suppression-rule id referenced anywhere in the block tree. */
function suppressionRuleIdsInDetail(detail: unknown): Set<string> {
  const ids = new Set<string>();
  for (const b of flattenAudienceBlocks(detail)) {
    for (const s of (b.suppressions as Array<Record<string, unknown>>) ?? []) {
      const rid = (s?.suppressionRule as { id?: string } | undefined)?.id;
      if (rid) ids.add(rid.toLowerCase());
    }
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Block targeting for edits. Pure + deterministic: a user's "the
// suppression", "split A", "the filter" resolves against the persisted block tree
// by kind + block name / output name / referenced rule id, with a 0/>1 guard —
// never a silent pick. Kind is detected from the block's own fields (not
// $jsonType, which a non-verbose read-back strips).
// ---------------------------------------------------------------------------

type AudienceBlock = Record<string, unknown>;
type BlockKind = "filter" | "suppression" | "split" | "other";

function blockKind(b: AudienceBlock): BlockKind {
  if (Array.isArray(b.splitDefinitions)) return "split";
  if (Array.isArray(b.suppressions)) return "suppression";
  if (b.filterID || Array.isArray(b.filters) || b.isMultiRuleBlock != null) return "filter";
  return "other";
}

/** Every block beneath `b` (its whole subtree, depth-first). */
function blockDescendants(b: AudienceBlock): AudienceBlock[] {
  const out: AudienceBlock[] = [];
  const walk = (bs: unknown) => {
    for (const c of (bs as AudienceBlock[]) ?? []) {
      out.push(c);
      walk(c.children);
    }
  };
  walk(b.children);
  return out;
}

/**
 * Deterministic confirmation token for a cascading removal: derived from the target
 * block and the exact ids of every descendant. A confirming call must present the
 * token from a preview of the SAME subtree — so preview-first is enforced by
 * construction, and a subtree that changed since the preview is re-previewed
 * rather than removed.
 */
function cascadeToken(block: AudienceBlock, descendants: AudienceBlock[]): string {
  const ids = [String(block.id), ...descendants.map((d) => String(d.id)).sort()].join("|");
  return createHash("sha256").update(ids).digest("hex").slice(0, 16);
}

const outputNamesOf = (b: AudienceBlock): string[] =>
  ((b.outputs as AudienceBlock[]) ?? [])
    .map((o) => (o.sampleName as string) ?? "")
    .filter((n) => n);

/** Human description of a block: {type, name, outputs?}. */
function describeBlock(b: AudienceBlock): { type: BlockKind; name: string; outputs?: string[] } {
  const kind = blockKind(b);
  const name = ((b.name as string) ?? "").trim() || "(unnamed)";
  return kind === "split" ? { type: kind, name, outputs: outputNamesOf(b) } : { type: kind, name };
}

const refsRule = (b: AudienceBlock, ruleId: string): boolean => {
  const id = ruleId.toLowerCase();
  const kind = blockKind(b);
  if (kind === "filter")
    return (
      String(b.filterID ?? "").toLowerCase() === id ||
      ((b.filters as string[]) ?? []).some((f) => String(f).toLowerCase() === id)
    );
  if (kind === "suppression")
    return ((b.suppressions as AudienceBlock[]) ?? []).some(
      (s) => String((s.suppressionRule as { id?: string })?.id ?? "").toLowerCase() === id,
    );
  if (kind === "split")
    return ((b.splitDefinitions as AudienceBlock[]) ?? []).some(
      (d) => String((d.selectionRule as { id?: string })?.id ?? "").toLowerCase() === id,
    );
  return false;
};

// ---------------------------------------------------------------------------
// Audience-wide unique names. RPI keeps block names and output
// names in ONE audience-wide namespace (a filter's or suppression's output carries
// the block's name). Its duplicate check runs on add-suppression but NOT on
// add-split, and a duplicate that add-split lets through makes EVERY later
// add-suppression 409. So each add checks the resulting name set here, before any
// write, and unnamed blocks/outputs get numbered defaults that are free.
// ---------------------------------------------------------------------------

type NameKind = "Filter" | "Multi Filter" | "Suppression" | "Split";

const normName = (s: string): string => s.trim().toLowerCase();

function nameKindOf(b: AudienceBlock): NameKind | null {
  const kind = blockKind(b);
  if (kind === "suppression") return "Suppression";
  if (kind === "split") return "Split";
  if (kind === "filter")
    return b.isMultiRuleBlock === true || ((b.filters as unknown[]) ?? []).length > 1
      ? "Multi Filter"
      : "Filter";
  return null;
}

/** Every block + output name in use (normalized) → its display name and owner. */
type NamesInUse = Map<string, { name: string; owner: string }>;

function audienceNamesInUse(detail: unknown, excludeBlockId?: string): NamesInUse {
  const used: NamesInUse = new Map();
  const add = (name: string, owner: string) => {
    const k = normName(name);
    if (k && !used.has(k)) used.set(k, { name: name.trim(), owner });
  };
  for (const b of flattenAudienceBlocks(detail)) {
    if (excludeBlockId && String(b.id) === excludeBlockId) continue;
    const kind = blockKind(b);
    const bname = ((b.name as string) ?? "").trim();
    add(bname, `${kind} block "${bname}"`);
    const outs = [
      ...outputNamesOf(b),
      ...((b.splitDefinitions as AudienceBlock[]) ?? []).map((d) => (d.name as string) ?? ""),
    ];
    for (const o of outs) if (o.trim()) add(o, `output "${o.trim()}" of ${kind} block "${bname}"`);
  }
  return used;
}

/** Default block name: "<Kind> N", N = blocks of that kind + 1, bumped until free. */
function defaultBlockName(detail: unknown, kind: NameKind, used: NamesInUse): string {
  let n = flattenAudienceBlocks(detail).filter((b) => nameKindOf(b) === kind).length + 1;
  while (used.has(normName(`${kind} ${n}`))) n++;
  return `${kind} ${n}`;
}

/** Split outputs already in the audience — "Output N" numbering continues past them. */
function countSplitOutputs(detail: unknown): number {
  return flattenAudienceBlocks(detail)
    .filter((b) => blockKind(b) === "split")
    .reduce(
      (n, b) => n + Math.max(outputNamesOf(b).length, ((b.splitDefinitions as unknown[]) ?? []).length),
      0,
    );
}

/** The new names must be unique among themselves and unused in the audience. */
function checkNamesFree(used: NamesInUse, names: string[]): string | null {
  const seen = new Set<string>();
  for (const n of names) {
    const k = normName(n);
    if (seen.has(k))
      return `the name "${n.trim()}" appears twice in this request — block and output names must be unique across the audience. Nothing was changed.`;
    seen.add(k);
  }
  const clashes = names.filter((n) => used.has(normName(n)));
  if (clashes.length === 0) return null;
  return `${clashes
    .map((n) => `"${n.trim()}" is already used by the ${used.get(normName(n))!.owner}`)
    .join("; ")}. Block and output names must be unique across the audience (RPI rejects duplicates). Names in use: ${[
    ...used.values(),
  ]
    .map((u) => `"${u.name}"`)
    .join(", ")}. Nothing was changed — pick a different name, or omit it for a numbered default.`;
}

/**
 * Resolve ONE block of the audience by kind plus any of: block name, output name,
 * referenced rule id (all given criteria must match; names case-insensitive exact).
 * 0 → error listing what exists; >1 → ambiguous error listing the candidates.
 */
function resolveAudienceBlock(
  detail: unknown,
  q: { type: "filter" | "suppression" | "split"; name?: string; outputName?: string; ruleId?: string },
): { block: AudienceBlock } | { error: string } {
  const all = flattenAudienceBlocks(detail);
  const lc = (s: string) => s.trim().toLowerCase();
  const matches = all.filter(
    (b) =>
      blockKind(b) === q.type &&
      (q.name == null || lc(String(b.name ?? "")) === lc(q.name)) &&
      (q.outputName == null || outputNamesOf(b).some((n) => lc(n) === lc(q.outputName!))) &&
      (q.ruleId == null || refsRule(b, q.ruleId)),
  );
  const list = (bs: AudienceBlock[]) =>
    bs
      .map((b) => {
        const d = describeBlock(b);
        return `${d.type} "${d.name}"${d.outputs ? ` (outputs: ${d.outputs.join(", ")})` : ""}`;
      })
      .join("; ");
  const wanted = [
    q.type,
    q.name ? `named "${q.name}"` : "",
    q.outputName ? `with output "${q.outputName}"` : "",
    q.ruleId ? "referencing that rule" : "",
  ]
    .filter(Boolean)
    .join(" ");
  if (matches.length === 0)
    return {
      error: `no ${wanted} block found in this audience. Blocks present: ${list(all) || "none"}`,
    };
  if (matches.length > 1)
    return {
      error: `ambiguous: ${matches.length} ${wanted} blocks match — ${list(matches)}. Name the block (or output) to pick one.`,
    };
  return { block: matches[0] };
}

/** Mirror of the SR authoring create-assertion: require a confirmed id + OK/Created. */
function assertAudienceWrite(
  label: string,
  resp: JsonResponseMessage,
): { id: string | null | undefined; statusCode: string | null | undefined; message: string | null | undefined } {
  const ok = resp.statusCode === "OK" || resp.statusCode === "Created";
  if (!ok) {
    throw new Error(
      `${label}: RPI did not confirm the write (statusCode=${resp.statusCode ?? "none"}${resp.message ? `, message=${resp.message}` : ""})`,
    );
  }
  return { id: resp.id, statusCode: resp.statusCode, message: resp.message };
}

/** Pagination + verbose + clientId inputs shared by every audience tool. */
// The audience by NAME (alt to audienceId) — resolved by the shared exact-name
// resolver (rpi-resolvers.ts resolveAudienceByName); never a partial match.
const audienceNameSchema = z
  .string()
  .min(1)
  .optional()
  .describe(
    "The audience's exact NAME (alt to audienceId), resolved internally — exact, case-insensitive; 0 or >1 matches → an error listing them, nothing changed. Pass the name the user said HERE — never put a name in audienceId.",
  );

// Which open output a new downstream block attaches to.
const attachToOutputSchema = z
  .string()
  .min(1)
  .optional()
  .describe(
    "The NAME of the output to attach to — e.g. \"A\" for \"suppress Males from A\" — exact, case-insensitive, and it must be an output nothing is attached to yet. Required when the audience has more than one open output (after a split); omit when there is only one. A missing or unknown name → an error listing the open outputs, nothing changed.",
  );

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

export function registerAudienceTools(
  server: McpServer,
  rpiClient: RPIApiClient,
) {
  const registerTool = createToolRegistrar(server, "audiences");

  // ==========================================================================
  // File-system-backed audiences (server-side search + pagination)
  // ==========================================================================

  registerTool(
    "list_audiences",
    {
      _meta: { endpoints: ["/client/file-system/search-file-infos"] },
      title: "List Audiences",
      description:
        "Search audiences in the RPI instance. Uses POST /client/file-system/search-file-infos with fileTypeFilters=[\"Audience\"]. Returns a card view `{id, name, description, parentFolderName}` per item by default; pass `verbose: true` to get the full RPI response. Supports server-side pagination and name filtering.",
      inputSchema: {
        pageNumber: pageNumberSchema,
        pageSize: pageSizeSchema,
        nameFilter: z
          .string()
          .optional()
          .describe("Substring filter on audience name (case-insensitive via RPI search)"),
        folderId: z
          .string()
          .optional()
          .describe("Restrict the search to a specific folder ID"),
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
    async ({ pageNumber, pageSize, nameFilter, folderId, clientId, verbose }, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const raw = await searchFileInfos<SearchResults>(
          rpiClient,
          userToken,
          {
            fileTypes: [AUDIENCE_FILE_TYPE],
            searchString: nameFilter && nameFilter.length > 0 ? nameFilter : "*",
            pageNumber,
            pageSize,
            folderId,
          },
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        const shaped = verbose
          ? raw
          : mapResultsToCards(raw, "results", ["parentFolderName"]);
        return jsonContent(shaped);
      } catch (error) {
        return errorContent("Error listing audiences", error);
      }
    },
  );

  registerTool(
    "get_audience_by_id",
    {
      _meta: { endpoints: ["/client/files/audience"] },
      title: "Get Audience by ID",
      description:
        "Fetch a single audience's full detail by its RPI ID via GET /client/files/audience.",
      inputSchema: {
        audienceId: z.string().min(1).describe("The RPI ID of the audience"),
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
    async ({ audienceId, clientId, verbose }, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const result = await rpiClient.get<AudienceDetail>(
          userToken,
          "/client/files/audience",
          { ID: audienceId },
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        return jsonContent(result);
      } catch (error) {
        return errorContent("Error getting audience by ID", error);
      }
    },
  );

  registerTool(
    "get_audience_by_name",
    {
      _meta: { endpoints: ["/client/file-system/search-file-infos"] },
      title: "Get Audience by Name",
      description:
        "Find audiences by exact (case-insensitive) name. Uses POST /client/file-system/search-file-infos. Returns `{found: false, name}` when no match, or `{found: true, matches: [...]}` when 1+ — `matches` is always an array (length 1 is common; 2+ means the same name exists in multiple folders, surface `fullPath` (the full folder path, resolved per match) and ask the user to pick). Each match carries `fullPath` and `parentFolderName`; call get_audience_by_id with `matches[i].id` for full detail.",
      inputSchema: {
        name: z.string().min(1).describe("Exact audience name (case-insensitive match)"),
        folderId: z
          .string()
          .optional()
          .describe("Restrict the search to a specific folder ID"),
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
    async ({ name, folderId, clientId, verbose }, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const search = await searchFileInfos<SearchResults>(
          rpiClient,
          userToken,
          {
            fileTypes: [AUDIENCE_FILE_TYPE],
            searchString: name,
            pageNumber: 1,
            pageSize: 255,
            folderId,
          },
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        const results = (search.results ?? []) as Array<{
          id?: string | null;
          name?: string | null;
        }>;
        const matches = filterByNameExact(results, name);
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
        return errorContent("Error getting audience by name", error);
      }
    },
  );

  registerTool(
    "get_audience_metadata",
    {
      _meta: { endpoints: ["/client/files/audience/metadata"] },
      title: "Get Audience Metadata",
      description:
        "Fetch the metadata configuration for an audience by its RPI ID via GET /client/files/audience/metadata.",
      inputSchema: {
        audienceId: z.string().min(1).describe("The RPI ID of the audience"),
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
    async ({ audienceId, clientId, verbose }, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const result = await rpiClient.get<AudienceMetadata>(
          userToken,
          "/client/files/audience/metadata",
          { ID: audienceId },
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        return jsonContent(result);
      } catch (error) {
        return errorContent("Error getting audience metadata", error);
      }
    },
  );

  // ==========================================================================
  // Configuration-backed audience definitions (fetch-all + client-side filter)
  // ==========================================================================

  registerTool(
    "list_audience_definitions",
    {
      _meta: { endpoints: ["/client/configuration/audience-definitions"] },
      title: "List Audience Definitions",
      description:
        "List audience definitions (data-structure templates). RPI's configuration endpoint returns the full set on every call; this tool filters by name and paginates client-side. Returns a card view `{id, name, description}` per item by default; pass `verbose: true` to get the full audience-definition records (including oversize fields like offerHistoryAttributes, metadata.items, trainingSets).",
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
        const all = await rpiClient.get<AudienceDefinitions>(
          userToken,
          "/client/configuration/audience-definitions",
          undefined,
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        const items = ((all?.objects ?? []) as unknown) as Array<{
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
        return errorContent("Error listing audience definitions", error);
      }
    },
  );

  registerTool(
    "get_audience_definition_by_id",
    {
      _meta: { endpoints: ["/client/configuration/audience-definitions"] },
      title: "Get Audience Definition by ID",
      description:
        "Find a single audience definition by its RPI ID (case-insensitive equals). Fetches the full list and matches client-side — RPI's configuration endpoint has no by-id query. By default, strips oversize fields (offerHistoryAttributes, trainingSets, metadata.items) for token efficiency. Pass `verbose: true` to include them.",
      inputSchema: {
        audienceDefinitionId: z
          .string()
          .min(1)
          .describe("The RPI ID of the audience definition"),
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
    async ({ audienceDefinitionId, clientId, verbose }, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const all = await rpiClient.get<AudienceDefinitions>(
          userToken,
          "/client/configuration/audience-definitions",
          undefined,
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        const items = ((all?.objects ?? []) as unknown) as Array<{
          id?: string | null;
          name?: string | null;
        }>;
        const match = findByIdExact(items, audienceDefinitionId);
        if (!match) {
          return jsonContent({ found: false, audienceDefinitionId });
        }
        const shaped = verbose
          ? match
          : stripNestedFields(match, [
              "offerHistoryAttributes",
              "trainingSets",
              "metadata.items",
            ]);
        return jsonContent({ found: true, match: shaped });
      } catch (error) {
        return errorContent("Error getting audience definition by ID", error);
      }
    },
  );

  // ==========================================================================
  // Workflow lifecycle — start + wait + fetch (and lower-level helpers).
  // Audience workflows poll AudienceActivityStatus.dataflowInternalStatus with
  // values: "NotStarted" | "Playing" | "Paused" | "Stopped" | "Completed"
  // | "Stopping" | "Failed" | "Pausing".
  // ==========================================================================

  const timeoutSecondsSchema = z
    .number()
    .int()
    .min(5)
    .max(3600)
    .default(DEFAULT_TIMEOUT_SECONDS)
    .describe(
      `Max seconds to wait for the workflow to finish (default ${DEFAULT_TIMEOUT_SECONDS}s). The tool polls every 1s. The ceiling is the MCP transport, not this tool: raising it past ~240s means the transport kills the call before this budget is reached.`,
    );

  registerTool(
    "run_audience_test_workflow",
    {
      _meta: { endpoints: ["/client/workflows/audiences/activate-workflow-association-test"] },
      title: "Run Audience Test Workflow",
      description:
        "Start an audience's test workflow, poll the activity status until it terminates, then fetch the block instance results (record counts per block). Combines POST /client/workflows/audiences/activate-workflow-association-test → poll GET /client/workflows/audiences/activity/status → GET /client/workflows/audiences/blocks-instance-results. Returns `{workflowAssociationID, workflowAssociationInstanceID, activityID, status, blockResults}`. Port of the Java `audienceExecuteWorkflowAndWait` tool.",
      inputSchema: {
        audienceId: z.string().min(1).describe("The RPI ID of the audience"),
        isSandBox: z
          .boolean()
          .optional()
          .describe(
            "If true, run the workflow in sandbox mode (no production side effects)",
          ),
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
    async (
      { audienceId, isSandBox, timeoutSeconds, clientId, verbose },
      extra,
    ) => {
      const userToken = extra.authInfo?.token;
      try {
        // 1. Kick off the test workflow.
        const workflowInfo = await rpiClient.post<WorkflowInfo>(
          userToken,
          "/client/workflows/audiences/activate-workflow-association-test",
          isSandBox !== undefined
            ? { id: audienceId, isSandBox }
            : { id: audienceId },
          { clientId, verbose: true, baseUrl: targetUrlOf(extra) },
        );
        const waID = workflowInfo.workflowAssociationID;
        const waInstanceID = workflowInfo.workflowAssociationInstanceID;
        if (!waID || waInstanceID === undefined || waInstanceID === null) {
          throw new Error(
            `RPI did not return workflow IDs on activation. Response: ${JSON.stringify(workflowInfo)}`,
          );
        }

        // 2. Poll the activity status. RPI requires ActivityID on this endpoint,
        // and for an audience workflow ActivityID is the workflowAssociationID
        // (waID) — not a separate activity GUID. Omitting it fails the poll with
        // "ActivityID is required and can't be empty".
        const finalStatus = await pollUntilTerminal<AudienceActivityStatus>(
          () =>
            rpiClient.get<AudienceActivityStatus>(
              userToken,
              "/client/workflows/audiences/activity/status",
              {
                WorkflowAssociationInstanceID: String(waInstanceID),
                ActivityID: waID,
              },
              { clientId, verbose: true, baseUrl: targetUrlOf(extra) },
            ),
          {
            intervalMs: 1000,
            timeoutMs: timeoutSeconds * 1000,
            isTerminal: (s) => {
              const v = s.dataflowInternalStatus;
              if (v === "Completed") return "completed";
              if (v === "Failed" || v === "Stopped") return "failed";
              return "pending";
            },
            isNotStarted: (s) => s.dataflowInternalStatus === "NotStarted",
          },
        );
        // The blocks-instance-results (counts) endpoint requires a non-empty
        // ActivityID, but the audience status poll frequently omits activityID.
        // In RPI the audience counts request keys ActivityID to the
        // workflowAssociationID — so fall back to waID when the status carries
        // no activityID, otherwise the counts call fails with
        // "ActivityID is required and can't be empty".
        const activityID = finalStatus.activityID || waID;

        // 3. Fetch block instance results.
        const blockResults =
          await rpiClient.get<WorkflowsBlockInstancesResults>(
            userToken,
            "/client/workflows/audiences/blocks-instance-results",
            {
              ActivityID: activityID,
              WorkflowAssociationInstanceID: String(waInstanceID),
            },
            { clientId, verbose, baseUrl: targetUrlOf(extra) },
          );

        return jsonContent({
          workflowAssociationID: waID,
          workflowAssociationInstanceID: waInstanceID,
          activityID,
          status: finalStatus,
          blockResults,
        });
      } catch (error) {
        return errorContent("Error running audience test workflow", error);
      }
    },
  );

  registerTool(
    "get_audience_workflow_activity_status",
    {
      _meta: { endpoints: ["/client/workflows/audiences/activity/status"] },
      title: "Get Audience Workflow Activity Status",
      description:
        "One-shot status check for an audience workflow activity. GET /client/workflows/audiences/activity/status. Useful for custom polling or inspecting an already-running workflow without waiting for it.",
      inputSchema: {
        workflowAssociationInstanceId: z
          .number()
          .int()
          .describe("The workflow association instance ID (integer)"),
        activityId: z
          .string()
          .optional()
          .describe("Optional specific activity ID to scope the status check"),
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
      { workflowAssociationInstanceId, activityId, clientId, verbose },
      extra,
    ) => {
      const userToken = extra.authInfo?.token;
      try {
        const params: Record<string, string> = {
          WorkflowAssociationInstanceID: String(workflowAssociationInstanceId),
        };
        if (activityId) params.ActivityID = activityId;
        const result = await rpiClient.get<AudienceActivityStatus>(
          userToken,
          "/client/workflows/audiences/activity/status",
          params,
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        return jsonContent(result);
      } catch (error) {
        return errorContent(
          "Error getting audience workflow activity status",
          error,
        );
      }
    },
  );

  registerTool(
    "get_audience_workflow_block_results",
    {
      _meta: { endpoints: ["/client/workflows/audiences/blocks-instance-results"] },
      title: "Get Audience Workflow Block Results",
      description:
        "Fetch detailed block instance results for an audience workflow run. GET /client/workflows/audiences/blocks-instance-results. Returns record counts per block in the dataflow.",
      inputSchema: {
        workflowAssociationInstanceId: z
          .number()
          .int()
          .describe("The workflow association instance ID (integer)"),
        activityId: z
          .string()
          .min(1)
          .describe(
            "The activity ID within the workflow instance. For an audience counts request set this to the workflowAssociationID — RPI keys ActivityID to the workflowAssociationID here (it is not a separate activity GUID).",
          ),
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
      { workflowAssociationInstanceId, activityId, clientId, verbose },
      extra,
    ) => {
      const userToken = extra.authInfo?.token;
      try {
        const result = await rpiClient.get<WorkflowsBlockInstancesResults>(
          userToken,
          "/client/workflows/audiences/blocks-instance-results",
          {
            ActivityID: activityId,
            WorkflowAssociationInstanceID: String(workflowAssociationInstanceId),
          },
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        return jsonContent(result);
      } catch (error) {
        return errorContent(
          "Error getting audience workflow block results",
          error,
        );
      }
    },
  );

  registerTool(
    "get_audience_workflow_results",
    {
      _meta: { endpoints: ["/client/workflows/audiences/results"] },
      title: "Get Audience Workflow Results",
      description:
        "Fetch comprehensive audience workflow results — optionally including the dataflow template XML, the status summary, and the activity results. POST /client/workflows/audiences/results (this is a POST with query parameters, not a JSON body).",
      inputSchema: {
        workflowAssociationInstanceId: z
          .number()
          .int()
          .describe("The workflow association instance ID (integer)"),
        activityId: z
          .string()
          .min(1)
          .describe(
            "The activity ID within the workflow instance. For an audience counts/results request set this to the workflowAssociationID — RPI keys ActivityID to the workflowAssociationID here (it is not a separate activity GUID).",
          ),
        isDataflowTemplateRequired: z
          .boolean()
          .optional()
          .describe("Include the dataflow template XML in the response"),
        isDataflowStatusSummaryRequired: z
          .boolean()
          .optional()
          .describe("Include the status summary in the response"),
        areActivityResultsRequired: z
          .boolean()
          .optional()
          .describe("Include the activity-level results in the response"),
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
      {
        workflowAssociationInstanceId,
        activityId,
        isDataflowTemplateRequired,
        isDataflowStatusSummaryRequired,
        areActivityResultsRequired,
        clientId,
        verbose,
      },
      extra,
    ) => {
      const userToken = extra.authInfo?.token;
      try {
        const params: Record<string, string> = {
          WorkflowAssociationInstanceID: String(workflowAssociationInstanceId),
          ActivityID: activityId,
        };
        if (isDataflowTemplateRequired !== undefined) {
          params.IsDataflowTemplateRequired = String(isDataflowTemplateRequired);
        }
        if (isDataflowStatusSummaryRequired !== undefined) {
          params.IsDataflowStatusSummaryRequired = String(
            isDataflowStatusSummaryRequired,
          );
        }
        if (areActivityResultsRequired !== undefined) {
          params.AreActivityResultsRequired = String(areActivityResultsRequired);
        }
        const result = await rpiClient.post<DataflowResultRequest>(
          userToken,
          "/client/workflows/audiences/results",
          undefined,
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
          params,
        );
        return jsonContent(result);
      } catch (error) {
        return errorContent("Error getting audience workflow results", error);
      }
    },
  );

  registerTool(
    "list_audience_test_instances",
    {
      _meta: { endpoints: ["/client/workflows/audiences/test-instances"] },
      title: "List Audience Test Instances",
      description:
        "List the historical test workflow instances for an audience. GET /client/workflows/audiences/test-instances. Each entry corresponds to a past run of the audience's test workflow.",
      inputSchema: {
        audienceId: z.string().min(1).describe("The RPI ID of the audience"),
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
    async ({ audienceId, clientId, verbose }, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const result = await rpiClient.get<DataflowTestInstances>(
          userToken,
          "/client/workflows/audiences/test-instances",
          { ID: audienceId },
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        return jsonContent(result);
      } catch (error) {
        return errorContent("Error listing audience test instances", error);
      }
    },
  );

  registerTool(
    "get_audience_execution_results",
    {
      _meta: { endpoints: ["/client/workflows/audiences/execution-results"] },
      title: "Get Audience Execution Results",
      description:
        "Fetch historical execution results for an audience, with optional date range and scope filters. POST /client/workflows/audiences/execution-results (POST with query parameters — no JSON body). Use `workflowAssociationInstanceId` to scope to a specific past run.",
      inputSchema: {
        audienceId: z.string().min(1).describe("The RPI ID of the audience"),
        includeAudienceTests: z
          .boolean()
          .optional()
          .describe("Include results from audience test runs"),
        includeProductionInteractions: z
          .boolean()
          .optional()
          .describe("Include results from production interaction runs"),
        includeTestInteractions: z
          .boolean()
          .optional()
          .describe("Include results from test interaction runs"),
        minDateUtc: z
          .string()
          .optional()
          .describe("ISO-8601 lower bound (UTC) on result date"),
        maxDateUtc: z
          .string()
          .optional()
          .describe("ISO-8601 upper bound (UTC) on result date"),
        maxNumberOfResults: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Cap on the number of results returned"),
        workflowAssociationInstanceId: z
          .number()
          .int()
          .optional()
          .describe("Scope to a single workflow instance"),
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
      {
        audienceId,
        includeAudienceTests,
        includeProductionInteractions,
        includeTestInteractions,
        minDateUtc,
        maxDateUtc,
        maxNumberOfResults,
        workflowAssociationInstanceId,
        clientId,
        verbose,
      },
      extra,
    ) => {
      const userToken = extra.authInfo?.token;
      try {
        const params: Record<string, string> = { AudienceID: audienceId };
        if (includeAudienceTests !== undefined) {
          params["AudienceResultsSearchArgs.IncludeAudienceTests"] = String(
            includeAudienceTests,
          );
        }
        if (includeProductionInteractions !== undefined) {
          params["AudienceResultsSearchArgs.IncludeProductionInteractions"] =
            String(includeProductionInteractions);
        }
        if (includeTestInteractions !== undefined) {
          params["AudienceResultsSearchArgs.IncludeTestInteractions"] = String(
            includeTestInteractions,
          );
        }
        if (minDateUtc) {
          params["AudienceResultsSearchArgs.MinDateUTC"] = minDateUtc;
        }
        if (maxDateUtc) {
          params["AudienceResultsSearchArgs.MaxDateUTC"] = maxDateUtc;
        }
        if (maxNumberOfResults !== undefined) {
          params["AudienceResultsSearchArgs.MaxNumberOfResults"] = String(
            maxNumberOfResults,
          );
        }
        if (workflowAssociationInstanceId !== undefined) {
          params["AudienceResultsSearchArgs.WorkflowAssociationInstanceID"] =
            String(workflowAssociationInstanceId);
        }
        const result = await rpiClient.post<AudienceExecutionResults>(
          userToken,
          "/client/workflows/audiences/execution-results",
          undefined,
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
          params,
        );
        return jsonContent(result);
      } catch (error) {
        return errorContent("Error getting audience execution results", error);
      }
    },
  );

  registerTool(
    "get_audience_definition_by_name",
    {
      _meta: { endpoints: ["/client/configuration/audience-definitions"] },
      title: "Get Audience Definition by Name",
      description:
        "Find a single audience definition by its exact (case-insensitive) name. Fetches the full list and matches client-side. By default, strips oversize fields (offerHistoryAttributes, trainingSets, metadata.items) for token efficiency. Pass `verbose: true` to include them.",
      inputSchema: {
        name: z
          .string()
          .min(1)
          .describe("Exact audience definition name (case-insensitive match)"),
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
    async ({ name, clientId, verbose }, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const all = await rpiClient.get<AudienceDefinitions>(
          userToken,
          "/client/configuration/audience-definitions",
          undefined,
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        const items = ((all?.objects ?? []) as unknown) as Array<{
          id?: string | null;
          name?: string | null;
        }>;
        const match = findByNameExact(items, name);
        if (!match) {
          return jsonContent({ found: false, name });
        }
        const shaped = verbose
          ? match
          : stripNestedFields(match, [
              "offerHistoryAttributes",
              "trainingSets",
              "metadata.items",
            ]);
        return jsonContent({ found: true, match: shaped });
      } catch (error) {
        return errorContent("Error getting audience definition by name", error);
      }
    },
  );

  // resolve_count_target — a READ tool (in the read surface whatever the flag): what a named
  // thing to count is. Its audience answer follows RPI_WRITE_TOOLS_ENABLED (run_audience_count is a write).
  registerTool(
    "resolve_count_target",
    {
      _meta: { endpoints: ["/client/file-system/search-file-infos"] },
      title: "Resolve Count Target (audience vs selection rule)",
      description:
        "Before counting a thing the user NAMED, resolve what it actually is: an audience FILE or a selection rule (segment). Reps often say \"audience\" for a segment, so never infer the type from the wording — RPI's file type decides. One exact, case-insensitive name search over both Audience and Selection Rule files. Returns `{kind, matches:[{id, name, type, subType, folder}]}` where kind is `audience` (an audience file — counted with run_audience_count where this server offers audience counts; `next` says which), `selection_rule` (count it with run_selection_rule_count in rpi-selection-rules), `ambiguous` (several matches or the name exists as both types — list `matches` and ask the user which), or `not_found` (ask the user). READ-ONLY.",
      inputSchema: {
        name: z.string().min(1).describe("The exact name the user gave for the thing to count"),
        clientId: clientIdSchema,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name, clientId }, extra) => {
      const userToken = extra.authInfo?.token;
      try {
        const found = await searchExactName(
          rpiClient,
          userToken,
          name,
          { fileTypes: [AUDIENCE_FILE_TYPE, "Selection Rule"] },
          clientId,
          targetUrlOf(extra),
        );
        if ("error" in found)
          return errorContent("Error resolving count target", new Error(found.error));
        const matches = found.matches.map((m) => ({
          id: m.id,
          name: m.name,
          type: m.typeName,
          subType: m.subTypeName,
          folder: m.parentFolderName,
        }));
        const audiences = matches.filter((m) => (m.type ?? "").toLowerCase() === "audience");
        const rules = matches.filter((m) => (m.type ?? "").toLowerCase() === "selection rule");
        let kind: "audience" | "selection_rule" | "ambiguous" | "not_found";
        if (matches.length === 0) kind = "not_found";
        else if (audiences.length === 1 && rules.length === 0) kind = "audience";
        else if (rules.length === 1 && audiences.length === 0) kind = "selection_rule";
        else kind = "ambiguous";
        const next =
          kind === "audience"
            ? writeToolsEnabled()
              ? "Count it with run_audience_count using this audienceId."
              : "This is an audience. Audience counts aren't enabled on this server, so it can't be counted here."
            : kind === "selection_rule"
              ? "This is a selection rule (segment) — count it with run_selection_rule_count (rpi-selection-rules) using this selectionRuleId."
              : kind === "ambiguous"
                ? "The name matches more than one file (or both an audience and a selection rule). List the matches and ask the user which one to count — never guess."
                : "Nothing is named exactly that. Ask the user for the exact audience or selection-rule name.";
        return jsonContent({
          kind,
          name,
          ...(kind === "audience" ? { audienceId: audiences[0].id } : {}),
          ...(kind === "selection_rule" ? { selectionRuleId: rules[0].id } : {}),
          matches,
          next,
        });
      } catch (error) {
        return errorContent("Error resolving count target", error);
      }
    },
  );

  // ===== Write tools (RPI 7.9) — gated by disableWriteTools; RPI_WRITE_TOOLS_ENABLED lets the curated ones through =====


  // ==========================================================================
  // Audience authoring (WRITE). readOnlyHint:false → gated by
  // disableWriteTools unless the name is in WRITE_TOOLS_ALLOWED (server.ts).
  // Reuses the SR folder + rule name→id resolvers verbatim (./rpi-resolvers.ts).
  // ==========================================================================

  // Put a just-added downstream block on its TARGET output. RPI wires a
  // block whose parent is a split to the split's FIRST output, whatever was asked,
  // so: if the read-back shows it elsewhere, set-block-input to the target's output
  // id, then re-read. set-block-input answers 200 even when it changes nothing, so
  // the read-back is the only proof; if it still isn't on the target, the new block
  // (a leaf) is removed again — never left on the wrong branch.
  async function wireNewBlock(
    userToken: string | undefined,
    audienceId: string,
    readBack: AudienceDetail,
    kind: "suppression" | "split",
    blockName: string,
    target: OpenOutput,
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<
    | { ok: true; audienceId: string; detail: AudienceDetail; block: AudienceBlock; rewired: boolean }
    | { ok: false; audienceId: string; removed: boolean; reason: string }
  > {
    const find = (d: unknown) =>
      flattenAudienceBlocks(d).find(
        (b) => blockKind(b) === kind && normName(String(b.name ?? "")) === normName(blockName),
      );
    const inputOf = (b: AudienceBlock | undefined) =>
      String((b?.blockInput as { outputID?: string } | null | undefined)?.outputID ?? "").toLowerCase();
    const onTarget = (b: AudienceBlock | undefined) => !!b && inputOf(b) === target.outputId.toLowerCase();
    const outputName = (d: unknown, outputId: string) =>
      flattenAudienceBlocks(d)
        .flatMap((b) => (b.outputs as Array<Record<string, unknown>>) ?? [])
        .find((o) => String(o.outputID ?? o.id ?? "").toLowerCase() === outputId)?.sampleName;

    let block = find(readBack);
    if (!block)
      return { ok: false, audienceId, removed: false, reason: `the new ${kind} block "${blockName}" is not in the read-back` };
    if (onTarget(block)) return { ok: true, audienceId, detail: readBack, block, rewired: false };

    const landedOn = outputName(readBack, inputOf(block)) || "another output";
    const blockId = String(block.id);
    let id = audienceId;
    let detail: AudienceDetail = readBack;
    try {
      const resp = await rpiClient.patch<JsonResponseMessage>(
        userToken,
        "/client/files/audience/set-block-input",
        { id, blockID: blockId, outputNameOrID: target.outputId } satisfies SpecBody<"PatchBlockSetInputJsonRequestMessage">,
        { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
      );
      id = assertAudienceWrite("set-block-input", resp).id ?? id;
      detail = await readAudience(userToken, id, clientId, baseUrl);
      block = find(detail);
      if (onTarget(block)) return { ok: true, audienceId: id, detail, block: block!, rewired: true };
    } catch {
      // fall through to the compensating removal
    }
    // Compensate: the block is not on the target output — remove it (it has no children yet).
    let removed = false;
    try {
      const rm = await rpiClient.patch<JsonResponseMessage>(
        userToken,
        "/client/files/audience/remove-block",
        { id, blockID: blockId } satisfies SpecBody<"PatchRemoveBlockJsonRequestMessage">,
        { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
      );
      id = assertAudienceWrite("remove-block (compensate)", rm).id ?? id;
      removed = !find(await readAudience(userToken, id, clientId, baseUrl));
    } catch {
      removed = false;
    }
    return {
      ok: false,
      audienceId: id,
      removed,
      reason: `RPI put the new ${kind} on "${landedOn}" and did not move it to "${target.outputName}"`,
    };
  }

  // The answer when wireNewBlock could not put the block on its target output.
  function wrongOutputContent(
    kind: string,
    w: { audienceId: string; removed: boolean; reason: string },
  ) {
    return jsonContent({
      applied: false,
      removed: w.removed,
      audienceId: w.audienceId,
      state: w.removed
        ? `unchanged — the new ${kind} was removed again`
        : `the new ${kind} is still in the audience on the WRONG output — remove it with remove_audience_block`,
      note: `${w.reason}. ${w.removed ? "It was removed, so the audience is as it was." : "Removing it failed."}`,
    });
  }

  // Resolve the audience a tool acts on: an explicit id, or a NAME resolved by the
  // shared exact-name resolver (0/>1 → error). Exactly one is required — the same
  // contract as parentFolderID/parentFolderName and selectionRuleId/Name.
  async function resolveAudienceRef(
    userToken: string | undefined,
    audienceId: string | undefined,
    audienceName: string | undefined,
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<{ id: string } | { error: string }> {
    if (audienceId && audienceName) return { error: "set audienceId OR audienceName, not both" };
    if (audienceId) return { id: await currentFileId(rpiClient, userToken, "/client/files/audience", audienceId, clientId, baseUrl) };
    if (audienceName) return resolveAudienceByName(rpiClient, userToken, audienceName, clientId, baseUrl);
    return { error: "audienceId or audienceName is required" };
  }

  // Resolve a selection rule to its id: an explicit GUID, or a NAME resolved via
  // the shared SR resolver (0/>1 → error). Exactly one is required.
  async function resolveSrId(
    userToken: string | undefined,
    srId: string | undefined,
    srName: string | undefined,
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<{ id: string } | { error: string }> {
    if (srId && srName)
      return { error: "set selectionRuleId OR selectionRuleName, not both" };
    if (srId) return { id: await currentFileId(rpiClient, userToken, "/client/files/standard-selection-rule", srId, clientId, baseUrl) };
    if (srName) return resolveRuleByName(rpiClient, userToken, srName, clientId, baseUrl);
    return { error: "selectionRuleId or selectionRuleName is required" };
  }

  // UPFRONT metadata resolution — the canonical path shared by every
  // block-add tool (filter / suppression / multi-filter). Read the audience's
  // REQUIRED-no-value metaItems live, build overrides from the rep-supplied values
  // (field list tool-sourced, values user-supplied per decision (b) — never a
  // placeholder), and prompt-back { needsMetadata } if any required value is unset.
  // Doing this BEFORE the write means the normal path is a single PATCH — the 409
  // catch in each tool is only a true fallback for late/unexpected validation.
  async function prepareMetaOverrides(
    userToken: string | undefined,
    audienceId: string,
    supplied: Array<{ name: string; value: string }> | undefined,
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<
    | { needsMetadata: Array<{ name: string; id: string }> }
    | { overrides: MetaItemOverride[] }
  > {
    const meta = await rpiClient.get<AudienceMetadata>(
      userToken,
      "/client/files/audience/metadata",
      { ID: audienceId },
      { clientId, baseUrl, signal: AbortSignal.timeout(30_000) },
    );
    const { overrides, missing } = buildMetaItemOverrides(flattenMetaItems(meta), supplied);
    if (missing.length) return { needsMetadata: missing };
    return { overrides };
  }

  // Add a filter block (referencing a selection rule) to an existing audience.
  // Resolves required metadata UPFRONT (prepareMetaOverrides) then a single PATCH.
  async function addFilterToAudience(
    userToken: string | undefined,
    args: {
      audienceId: string;
      filterName: string;
      selectionRuleId: string;
      metadata: Array<{ name: string; value: string }> | undefined;
    },
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<
    | { needsMetadata: Array<{ name: string; id: string }> }
    | { ok: true; resp: JsonResponseMessage; overrides: MetaItemOverride[] }
  > {
    const prep = await prepareMetaOverrides(userToken, args.audienceId, args.metadata, clientId, baseUrl);
    if ("needsMetadata" in prep) return { needsMetadata: prep.needsMetadata };
    const overrides = prep.overrides;
    // Proven live body: id + name + selectionRuleID (+ required metaItemOverrides).
    // No $jsonType discriminator, no parentBlockID (a lone filter is terminal).
    const body = {
      id: args.audienceId,
      name: args.filterName,
      selectionRuleID: args.selectionRuleId,
      ...(overrides.length ? { metaItemOverrides: overrides } : {}),
    } as components["schemas"]["PatchAddFilterBlockJsonRequestMessage"];
    const resp = await rpiClient.patch<JsonResponseMessage>(
      userToken,
      "/client/files/audience/add-filter",
      body,
      { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
    );
    return { ok: true, resp, overrides };
  }

  // Structured, actionable "collect these first" response (decision b).
  function needsMetadataContent(
    audienceId: string,
    missing: Array<{ name: string; id: string }>,
    extra?: Record<string, unknown>,
  ) {
    return jsonContent({
      needsMetadata: true,
      audienceId,
      requiredMetadata: missing.map((m) => ({
        name: m.name,
        id: m.id,
        prompt: `Provide a value for the required metadata field "${m.name}".`,
      })),
      note: "This audience's definition requires these metadata fields (no default). Ask the user for each value, then re-call with metadata:[{name,value},…]. Never guess a value.",
      ...(extra ?? {}),
    });
  }

  // Fire-and-verify delete: RPI completes a slow audience delete server-side even
  // after the client wait elapses, so confirm the TRUE state by read-back.
  async function verifyAudienceGone(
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
          "/client/files/audience",
          { ID: id },
          { clientId, baseUrl, signal: AbortSignal.timeout(readMs) },
        );
        const stillThere =
          !!r &&
          typeof r === "object" &&
          typeof r.id === "string" &&
          r.id.length > 0; // the current version answers an earlier id too
        if (!stillThere) return "gone";
        sawPresent = true;
      } catch (e) {
        if (e instanceof RpiApiError && (e.status === 404 || e.status === 409))
          return "gone";
      }
    }
    return sawPresent ? "present" : "unknown";
  }

  registerTool(
    "create_audience",
    {
      _meta: { endpoints: ["/client/files/audience"] },
      title: "Create Audience (shell)",
      description:
        "Create a new audience against an audience DEFINITION via POST /client/files/audience. Prereqs: a writable parent folder — parentFolderID (GUID) OR parentFolderName (name/path, resolved internally) — and audienceDefinitionNameOrID (the definition NAME or its GUID; see list_audience_definitions — it sets the audience's resolution level and metadata). resolutionKeyOverrideID is optional — omit to inherit the definition's key. Returns `{id, statusCode, message}` with the new audience id. This creates the audience SHELL; add a filter that references a selection rule with add_audience_filter, or use create_entire_audience to do both in one call. WRITE.",
      inputSchema: {
        name: z.string().min(1).describe("Name for the new audience"),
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
            "Parent folder NAME or PATH (alt to parentFolderID), resolved internally to its GUID — exact case-insensitive; a nested folder uses a path with '\\\\' or '/' separators (e.g. \"Parent\\\\Child\"). Errors on 0 or >1 matches.",
          ),
        audienceDefinitionNameOrID: z
          .string()
          .min(1)
          .describe(
            "Audience definition — the NAME or its GUID (see list_audience_definitions). Sets the resolution level + available metadata.",
          ),
        deduplicationRule: z
          .enum([
            "NoDeduplication",
            "Random",
            "AscendingPriorityField",
            "DescendingPriorityField",
          ])
          .optional()
          .describe("Optional dedup rule; RPI defaults to Random when omitted."),
        resolutionKeyOverrideID: z
          .string()
          .min(1)
          .optional()
          .describe("Optional resolution-key override GUID; omit to inherit the definition's key."),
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
      {
        name,
        description,
        parentFolderID,
        parentFolderName,
        audienceDefinitionNameOrID,
        deduplicationRule,
        resolutionKeyOverrideID,
        clientId,
        verbose,
      },
      extra,
    ) => {
      const userToken = extra.authInfo?.token;
      try {
        const baseUrl = targetUrlOf(extra);
        const folder = await resolveParentFolder(
          rpiClient,
          userToken,
          parentFolderID,
          parentFolderName,
          clientId,
          baseUrl,
        );
        if ("error" in folder)
          return writeErrorContent("Error creating audience", new Error(folder.error));
        const body: components["schemas"]["AudiencePostJsonRequestMessage"] = {
          name,
          ...(description ? { description } : {}),
          parentFolderID: folder.id,
          audienceDefinitionNameOrID,
          ...(deduplicationRule ? { deduplicationRule } : {}),
          ...(resolutionKeyOverrideID ? { resolutionKeyOverrideID } : {}),
          $jsonTypeID: AUDIENCE_POST_TYPE_ID,
          $jsonType: "AudiencePostJsonRequestMessage",
        };
        const resp = await rpiClient.post<JsonResponseMessage>(
          userToken,
          "/client/files/audience",
          body,
          {
            clientId,
            verbose,
            baseUrl,
            signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS),
          },
        );
        return jsonContent(assertAudienceWrite("create_audience", resp));
      } catch (error) {
        return writeErrorContent("Error creating audience", error);
      }
    },
  );

  registerTool(
    "add_audience_filter",
    {
      _meta: {
        endpoints: [
          "/client/files/audience/add-filter",
          "/client/files/audience/metadata",
          "/client/files/audience",
        ],
      },
      title: "Add Filter to Audience",
      description:
        "Add a filter block to an existing audience that REFERENCES a selection rule, via PATCH /client/files/audience/add-filter. Identify the audience by audienceId and the rule by selectionRuleId (GUID) OR selectionRuleName (resolved internally; errors on 0/>1). If the audience's definition has REQUIRED metadata fields with no default, supply them in `metadata` ([{name, value}], matched by field name); if any required field is left unset the tool returns `{needsMetadata, requiredMetadata:[…]}` naming the fields to collect from the user — it NEVER guesses a value and NEVER fails cryptically. Returns `{statusCode, audienceId, selectionRuleId, filterName, appliedMetadata}` on success. The audience id is REASSIGNED by adding a filter; the returned `audienceId` is the new one. WRITE.",
      inputSchema: {
        audienceId: z.string().min(1).optional().describe("The RPI ID of the audience to add the filter to. Provide this OR audienceName."),
        audienceName: audienceNameSchema,
        selectionRuleId: z
          .string()
          .min(1)
          .optional()
          .describe("GUID of the selection rule to reference. Provide this OR selectionRuleName."),
        selectionRuleName: z
          .string()
          .min(1)
          .optional()
          .describe("NAME of the selection rule (alt to selectionRuleId), resolved internally — errors on 0 or >1 matches."),
        filterName: z
          .string()
          .min(1)
          .optional()
          .describe("Optional name for the filter block (default \"Filter N\"). Must not match any block or output name already in the audience."),
        metadata: z
          .array(
            z.object({
              name: z.string().min(1).describe("Required metadata field label, e.g. \"Campaign Code\""),
              value: z.string().describe("Value to set for this metadata field"),
            }),
          )
          .optional()
          .describe(
            "Values for the definition's REQUIRED metadata fields (those with no default), one entry per field, matched by name. Omit and the tool tells you which fields to collect — never guess.",
          ),
        clientId: clientIdSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (
      { audienceId: audienceIdArg, audienceName, selectionRuleId, selectionRuleName, filterName, metadata, clientId },
      extra,
    ) => {
      const userToken = extra.authInfo?.token;
      // Resolve the audience FIRST — before any read or write (exact name; 0/>1 → error).
      let audienceId: string;
      try {
        const ref = await resolveAudienceRef(userToken, audienceIdArg, audienceName, clientId, targetUrlOf(extra));
        if ("error" in ref) return writeErrorContent("Error adding audience filter", new Error(ref.error));
        audienceId = ref.id;
      } catch (error) {
        return writeErrorContent("Error adding audience filter", error);
      }
      try {
        const baseUrl = targetUrlOf(extra);
        const sr = await resolveSrId(userToken, selectionRuleId, selectionRuleName, clientId, baseUrl);
        if ("error" in sr)
          return writeErrorContent("Error adding audience filter", new Error(sr.error));
        const detail = await readAudience(userToken, audienceId, clientId, baseUrl);
        const used = audienceNamesInUse(detail);
        const name = filterName?.trim() || defaultBlockName(detail, "Filter", used);
        const clash = checkNamesFree(used, [name]);
        if (clash) return writeErrorContent("Error adding audience filter", new Error(clash));
        const r = await addFilterToAudience(
          userToken,
          { audienceId, filterName: name, selectionRuleId: sr.id, metadata },
          clientId,
          baseUrl,
        );
        if ("needsMetadata" in r) return needsMetadataContent(audienceId, r.needsMetadata);
        const written = assertAudienceWrite("add_audience_filter", r.resp);
        return jsonContent({
          ...written,
          // add-filter REASSIGNS the audience id (the old one still resolves via
          // versioning) — return the canonical new id for any follow-up.
          audienceId: written.id ?? audienceId,
          selectionRuleId: sr.id,
          filterName: name,
          appliedMetadata: r.overrides.map((o) => ({ name: o.parameterName })),
        });
      } catch (error) {
        return writeErrorContent("Error adding audience filter", error);
      }
    },
  );

  registerTool(
    "add_audience_suppression",
    {
      _meta: {
        endpoints: [
          "/client/files/audience/add-suppression",
          "/client/files/audience/set-block-input",
          "/client/files/audience/remove-block",
          "/client/files/audience",
          "/client/files/audience/metadata",
        ],
      },
      title: "Add Suppression to Audience",
      description:
        "Create a NEW suppression block on an audience — EXCLUDE people who match one or more selection rules — via PATCH /client/files/audience/add-suppression. Each suppression references a rule by selectionRuleId (GUID) OR selectionRuleName (resolved internally; errors on 0/>1). The suppression is wired to suppress FROM the audience's current set: the tool attaches the suppression to the audience's OPEN output — one no block consumes yet. If there is exactly one, that's it. After a split there are several: pass attachToOutput with the output's name (\"suppress Males from A\" → attachToOutput \"A\"), or the tool lists the open outputs and changes nothing. The block is verified to sit on that output by read-back (moved with set-block-input when RPI wires it elsewhere); if it can't be put there it is removed again and the tool returns applied:false. IMPORTANT: this operation REASSIGNS the audience file id; the returned `audienceId` is the NEW id — use it for any follow-up (read/delete). Returns `{statusCode, audienceId (new), parentBlockId, blockId, suppressionRuleIds, suppressionWired}` with a structural read-back confirming the persisted suppression references the resolved rule(s). The normal path needs no metadata (the filter already satisfied it); `metadata` is a defensive fallback only, surfaced as `needsMetadata` if RPI unexpectedly requires it. If the audience ALREADY has a suppression block, this refuses: to add a rule to (or remove one from) the existing suppression use edit_audience_suppressions; set addAsNewBlock:true only to deliberately add a second, separate suppression block. WRITE.",
      inputSchema: {
        audienceId: z.string().min(1).optional().describe("The RPI ID of the audience to add the suppression to. Provide this OR audienceName."),
        audienceName: audienceNameSchema,
        suppressions: z
          .array(
            z.object({
              selectionRuleId: z
                .string()
                .min(1)
                .optional()
                .describe("GUID of the selection rule to suppress by. Provide this OR selectionRuleName."),
              selectionRuleName: z
                .string()
                .min(1)
                .optional()
                .describe("NAME of the selection rule (alt to selectionRuleId), resolved internally — errors on 0 or >1."),
              name: z
                .string()
                .min(1)
                .optional()
                .describe("Optional per-suppression name (defaults from the rule when omitted)."),
            }),
          )
          .min(1)
          .describe("One or more rules to suppress by. Each names its rule by selectionRuleId OR selectionRuleName."),
        name: z
          .string()
          .min(1)
          .optional()
          .describe("Optional name for the suppression block (default \"Suppression N\"). Must not match any block or output name already in the audience."),
        metadata: z
          .array(
            z.object({
              name: z.string().min(1).describe("Required metadata field label"),
              value: z.string().describe("Value to set"),
            }),
          )
          .optional()
          .describe(
            "Defensive only: values for any REQUIRED metadata fields RPI unexpectedly demands (normally the filter already satisfied them). If a required field is unset the tool returns needsMetadata — never guesses.",
          ),
        addAsNewBlock: z
          .boolean()
          .optional()
          .describe("Set true ONLY to add a second, separate suppression block when one already exists. To change the rules of the existing suppression use edit_audience_suppressions."),
        attachToOutput: attachToOutputSchema,
        clientId: clientIdSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ audienceId: audienceIdArg, audienceName, suppressions, name, metadata, addAsNewBlock, attachToOutput, clientId }, extra) => {
      const userToken = extra.authInfo?.token;
      // Resolve the audience FIRST — before any read or write (exact name; 0/>1 → error).
      let audienceId: string;
      try {
        const ref = await resolveAudienceRef(userToken, audienceIdArg, audienceName, clientId, targetUrlOf(extra));
        if ("error" in ref) return writeErrorContent("Error adding audience suppression", new Error(ref.error));
        audienceId = ref.id;
      } catch (error) {
        return writeErrorContent("Error adding audience suppression", error);
      }
      try {
        const baseUrl = targetUrlOf(extra);

        // Resolve every suppression's rule id (by id or name). Each suppression
        // needs a NON-EMPTY name: RPI's model validation requires Suppressions[].Name
        // even though the OpenAPI schema marks it nullable. Default to the per-item
        // name, else the rule name the caller gave, else a positional label.
        const resolved: Array<{ srId: string; name: string }> = [];
        for (let i = 0; i < suppressions.length; i++) {
          const s = suppressions[i]!;
          const sr = await resolveSrId(userToken, s.selectionRuleId, s.selectionRuleName, clientId, baseUrl);
          if ("error" in sr)
            return writeErrorContent("Error adding audience suppression", new Error(sr.error));
          const itemName =
            (s.name && s.name.trim()) ||
            (s.selectionRuleName && s.selectionRuleName.trim()) ||
            `Suppression ${i + 1}`;
          resolved.push({ srId: sr.id, name: itemName });
        }

        // Auto-resolve the terminal block to attach the suppression to (decision a).
        const detail0 = await rpiClient.get<AudienceDetail>(
          userToken,
          "/client/files/audience",
          { ID: audienceId },
          { clientId, baseUrl, signal: AbortSignal.timeout(30_000) },
        );
        // Deterministic intent guard: "add rule X to the suppression" means the EXISTING
        // block. Creating a second block is only done when explicitly asked for.
        const existingSupp = flattenAudienceBlocks(detail0).filter((b) => blockKind(b) === "suppression");
        if (existingSupp.length > 0 && addAsNewBlock !== true)
          return writeErrorContent(
            "This audience already has a suppression block",
            new Error(
              `it already suppresses ${existingSupp
                .map((b) => `[${((b.suppressions as AudienceBlock[]) ?? []).map((x) => (x.suppressionRule as { name?: string })?.name ?? "?").join(", ")}] in "${((b.name as string) ?? "").trim() || "(unnamed)"}"`)
                .join("; ")}. Nothing was changed. To add these rule(s) to that existing suppression, call edit_audience_suppressions with changes: ${JSON.stringify(
                suppressions.map((x) => ({ operation: "Add", ...(x.selectionRuleName ? { selectionRuleName: x.selectionRuleName } : { selectionRuleId: x.selectionRuleId }) })),
              )} — that is the correct tool, no need to ask the user. Pass addAsNewBlock:true only if the user explicitly asked for a second, separate suppression block.`,
            ),
          );
        const attach = resolveAttachPoint(detail0, attachToOutput);
        if ("error" in attach)
          return writeErrorContent("Error adding audience suppression", new Error(attach.error));
        const target = attach.target;

        const used = audienceNamesInUse(detail0);
        const blockName = name?.trim() || defaultBlockName(detail0, "Suppression", used);
        const clash = checkNamesFree(used, [blockName]);
        if (clash) return writeErrorContent("Error adding audience suppression", new Error(clash));
        const buildBody = (overrides?: MetaItemOverride[]) => ({
          id: audienceId,
          name: blockName,
          parentBlockID: target.blockId,
          suppressions: resolved.map((r) => ({
            name: r.name, // always non-empty (RPI requires Suppressions[].Name)
            selectionRuleID: r.srId,
            $jsonTypeID: SUPPRESSION_ITEM_TYPE_ID,
            $jsonType: "AddSuppressionJsonRequestMessage",
          })),
          ...(overrides?.length ? { metaItemOverrides: overrides } : {}),
          $jsonTypeID: SUPPRESSION_BLOCK_POST_TYPE_ID,
          $jsonType: "PatchAddSuppressionBlockJsonRequestMessage",
        }) as components["schemas"]["PatchAddSuppressionBlockJsonRequestMessage"];

        // METADATA (9.4 note): suppression uses the 409-DEFENSIVE path, NOT the upfront
        // read the filter/multi-filter use. A suppression is a DOWNSTREAM block that
        // inherits its parent's (already-satisfied) metadata, so it commonly succeeds
        // with NO overrides — but /files/audience/metadata still reports the audience's
        // Campaign Code as "required, no value" (audience-level, not per-output). Reading
        // upfront would therefore FALSELY prompt for metadata the suppression doesn't
        // need (verified live: audience-level required=[Campaign Code], yet add-suppression
        // with no overrides → 200). So we only supply metadata when RPI actually rejects.
        let resp: JsonResponseMessage;
        try {
          resp = await rpiClient.patch<JsonResponseMessage>(
            userToken,
            "/client/files/audience/add-suppression",
            buildBody(),
            { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
          );
        } catch (err) {
          // A 409 may be RPI's required-metadata validation (e.g. on an unfiltered
          // audience with nothing to inherit from). Read the required-no-value fields
          // and either prompt-back {needsMetadata} or retry once with the overrides;
          // if nothing is required, the 409 is not metadata → surface it unmasked.
          if (!(err instanceof RpiApiError && err.status === 409)) throw err;
          const meta = await rpiClient.get<AudienceMetadata>(
            userToken,
            "/client/files/audience/metadata",
            { ID: audienceId },
            { clientId, baseUrl, signal: AbortSignal.timeout(30_000) },
          );
          const { overrides, missing } = buildMetaItemOverrides(flattenMetaItems(meta), metadata);
          if (missing.length === 0 && overrides.length === 0) throw err;
          if (missing.length > 0) return needsMetadataContent(audienceId, missing);
          resp = await rpiClient.patch<JsonResponseMessage>(
            userToken,
            "/client/files/audience/add-suppression",
            buildBody(overrides),
            { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
          );
        }

        const confirmed = assertAudienceWrite("add_audience_suppression", resp);
        // add-suppression REASSIGNS the audience id — the response carries the new one.
        const newAudienceId = confirmed.id ?? audienceId;

        // Structural read-back (the oracle): re-read the reassigned audience, put the
        // new block on its target output, and confirm it references the resolved rule(s).
        const readBack = await readAudience(userToken, newAudienceId, clientId, baseUrl);
        const wire = await wireNewBlock(userToken, newAudienceId, readBack, "suppression", blockName, target, clientId, baseUrl);
        if (!wire.ok) return wrongOutputContent("suppression", wire);
        const persisted = suppressionRuleIdsInDetail(wire.detail);
        const suppressionWired = resolved.every((r) => persisted.has(r.srId.toLowerCase()));
        return jsonContent({
          statusCode: confirmed.statusCode ?? "OK",
          applied: true,
          audienceId: wire.audienceId,
          parentBlockId: target.blockId,
          attachedToOutput: target.outputName,
          rewired: wire.rewired,
          blockId: String(wire.block.id),
          suppressionRuleIds: resolved.map((r) => r.srId),
          suppressionWired,
        });
      } catch (error) {
        return writeErrorContent("Error adding audience suppression", error);
      }
    },
  );

  registerTool(
    "add_audience_multi_filter",
    {
      _meta: {
        endpoints: [
          "/client/files/audience/add-multi-filter",
          "/client/files/audience/metadata",
          "/client/files/audience",
        ],
      },
      title: "Add Multi-Filter (compound population) to Audience",
      description:
        "Set an audience's population to a COMPOUND filter combining two or more selection rules with a single AND/OR mode — \"Females AND high-value\", \"A OR B\" — via PATCH /client/files/audience/add-multi-filter. Each filter references a rule by selectionRuleId (GUID) OR selectionRuleName (resolved internally; errors on 0/>1). `mode` (\"And\" | \"Or\") is REQUIRED and applies to all the rules. This is a ROOT filter block (it does NOT attach to an existing block). IMPORTANT: this operation REASSIGNS the audience file id; the returned `audienceId` is the NEW/current id — use it for any follow-up (read/delete). For a SINGLE rule use add_audience_filter instead — this tool requires at least two. Returns `{statusCode, audienceId (new), blockId, filterRuleIds, mode, multiFilterWired}` with a structural read-back confirming the persisted block references all resolved rules with the requested mode. If the definition has required metadata with no default, supply `metadata` ([{name,value}]); otherwise the tool returns `needsMetadata` — never guesses. WRITE.",
      inputSchema: {
        audienceId: z.string().min(1).optional().describe("The RPI ID of the audience to set the compound filter on. Provide this OR audienceName."),
        audienceName: audienceNameSchema,
        filters: z
          .array(
            z.object({
              selectionRuleId: z
                .string()
                .min(1)
                .optional()
                .describe("GUID of a selection rule. Provide this OR selectionRuleName."),
              selectionRuleName: z
                .string()
                .min(1)
                .optional()
                .describe("NAME of a selection rule (alt to selectionRuleId), resolved internally — errors on 0 or >1."),
            }),
          )
          .min(2)
          .describe("Two or more selection rules to combine. For a single rule use add_audience_filter instead."),
        mode: z
          .enum(["And", "Or"])
          .describe("How to combine the rules: \"And\" = intersection, \"Or\" = union. Required; applies to all rules."),
        name: z
          .string()
          .min(1)
          .optional()
          .describe("Optional name for the multi-filter block (default \"Multi Filter N\"). Must not match any block or output name already in the audience."),
        metadata: z
          .array(
            z.object({
              name: z.string().min(1).describe("Required metadata field label, e.g. \"Campaign Code\""),
              value: z.string().describe("Value to set"),
            }),
          )
          .optional()
          .describe(
            "Values for the definition's REQUIRED metadata fields (no default), matched by name. Omit and the tool tells you which fields to collect — never guess.",
          ),
        clientId: clientIdSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ audienceId: audienceIdArg, audienceName, filters, mode, name, metadata, clientId }, extra) => {
      const userToken = extra.authInfo?.token;
      // Resolve the audience FIRST — before any read or write (exact name; 0/>1 → error).
      let audienceId: string;
      try {
        const ref = await resolveAudienceRef(userToken, audienceIdArg, audienceName, clientId, targetUrlOf(extra));
        if ("error" in ref) return writeErrorContent("Error adding audience multi-filter", new Error(ref.error));
        audienceId = ref.id;
      } catch (error) {
        return writeErrorContent("Error adding audience multi-filter", error);
      }
      try {
        const baseUrl = targetUrlOf(extra);

        // Resolve each rule id (by id or name). min(2) is enforced by the schema.
        const resolved: string[] = [];
        for (const f of filters) {
          const sr = await resolveSrId(userToken, f.selectionRuleId, f.selectionRuleName, clientId, baseUrl);
          if ("error" in sr)
            return writeErrorContent("Error adding audience multi-filter", new Error(sr.error));
          resolved.push(sr.id);
        }

        const detail0 = await readAudience(userToken, audienceId, clientId, baseUrl);
        const used = audienceNamesInUse(detail0);
        const blockName = name?.trim() || defaultBlockName(detail0, "Multi Filter", used);
        const clash = checkNamesFree(used, [blockName]);
        if (clash) return writeErrorContent("Error adding audience multi-filter", new Error(clash));
        const buildBody = (overrides?: MetaItemOverride[]) => ({
          id: audienceId,
          name: blockName,
          filters: resolved,
          multiRuleAndOrMode: mode,
          ...(overrides?.length ? { metaItemOverrides: overrides } : {}),
          $jsonTypeID: MULTI_FILTER_BLOCK_TYPE_ID,
          $jsonType: "PatchAddMultiFilterBlockJsonRequestMessage",
        }) as components["schemas"]["PatchAddMultiFilterBlockJsonRequestMessage"];

        // UPFRONT metadata (9.4): resolve required overrides before the write, so the
        // normal path is a single PATCH (no 409+re-read round-trip).
        const prep = await prepareMetaOverrides(userToken, audienceId, metadata, clientId, baseUrl);
        if ("needsMetadata" in prep) return needsMetadataContent(audienceId, prep.needsMetadata);

        let resp: JsonResponseMessage;
        try {
          resp = await rpiClient.patch<JsonResponseMessage>(
            userToken,
            "/client/files/audience/add-multi-filter",
            buildBody(prep.overrides),
            { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
          );
        } catch (err) {
          // TRUE fallback only: an unexpected 409 despite upfront overrides. Re-read
          // once — if a required field surfaced late, prompt-back; otherwise surface the
          // original error unmasked (no retry of the same body → no loop).
          if (!(err instanceof RpiApiError && err.status === 409)) throw err;
          const prep2 = await prepareMetaOverrides(userToken, audienceId, metadata, clientId, baseUrl);
          if ("needsMetadata" in prep2) return needsMetadataContent(audienceId, prep2.needsMetadata);
          throw err;
        }

        const confirmed = assertAudienceWrite("add_audience_multi_filter", resp);
        // add-multi-filter REASSIGNS the audience file id — the response carries the
        // new id (the old id still resolves via RPI versioning, but the new one is
        // canonical). Thread it forward for read-back / return / follow-ups.
        const finalAudienceId = confirmed.id ?? audienceId;

        // Structural read-back (the oracle): the persisted multi-rule block references
        // ALL resolved rules with the requested mode.
        const readBack = await rpiClient.get<AudienceDetail>(
          userToken,
          "/client/files/audience",
          { ID: finalAudienceId },
          { clientId, baseUrl, signal: AbortSignal.timeout(30_000) },
        );
        const mfBlock = flattenAudienceBlocks(readBack).find(
          (b) =>
            b.isMultiRuleBlock === true ||
            (Array.isArray(b.filters) && (b.filters as unknown[]).length > 1),
        );
        const persistedFilters = new Set(
          ((mfBlock?.filters as string[] | undefined) ?? []).map((x) => String(x).toLowerCase()),
        );
        const multiFilterWired =
          !!mfBlock &&
          resolved.every((id) => persistedFilters.has(id.toLowerCase())) &&
          (mfBlock.multiRuleAndOrMode as string | undefined) === mode;
        return jsonContent({
          statusCode: confirmed.statusCode ?? "OK",
          audienceId: finalAudienceId,
          blockId: (mfBlock?.id as string) ?? null,
          filterRuleIds: resolved,
          mode,
          multiFilterWired,
        });
      } catch (error) {
        return writeErrorContent("Error adding audience multi-filter", error);
      }
    },
  );

  registerTool(
    "add_audience_split",
    {
      _meta: {
        endpoints: [
          "/client/files/audience/add-split",
          "/client/files/audience/set-block-input",
          "/client/files/audience/remove-block",
          "/client/files/audience",
          "/client/files/audience/metadata",
        ],
      },
      title: "Split Audience into Outputs",
      description:
        "Split an audience's set into N outputs — random, by percent, by volume (row count), optionally rule-gated — via PATCH /client/files/audience/add-split. \"Split the audience 50/50\", \"1000 random into A, the rest into B\", \"3 equal groups\". Each split sets EITHER percent OR volume (omit both for an include-all/rest output), and may name a selection rule (selectionRuleId/selectionRuleName; random when absent). The split is wired to suppress-from/split the audience's current set: the tool attaches to the audience's OPEN output — one no block consumes yet; after a split, pass attachToOutput with the output's name (\"split B 50/50\" → attachToOutput \"B\"), or the tool lists the open outputs and changes nothing. The new split is verified to sit on that output by read-back; if it can't be put there it is removed again (applied:false). IMPORTANT: this REASSIGNS the audience file id; the returned `audienceId` is the NEW id. Validates before sending (mirrors the product): a percent split can't exceed 100, percent splits without a rule can't sum past 100 (under-100 is fine), at most one include-all/rest split and it must be last, and every block and output name unique across the whole audience (RPI's add-split doesn't check this, and a duplicate breaks later edits). Unnamed outputs default to \"Output N\", numbered across the audience. Returns `{statusCode, audienceId (new), parentBlockId, blockId, splitOutputs, splitWired}`. WRITE.",
      inputSchema: {
        audienceId: z.string().min(1).optional().describe("The RPI ID of the audience to split. Provide this OR audienceName."),
        audienceName: audienceNameSchema,
        splits: z
          .array(
            z.object({
              name: z
                .string()
                .min(1)
                .optional()
                .describe("Output name (default \"Output N\", numbered across the audience's outputs). Must not match any block or output name already in the audience."),
              percent: z
                .number()
                .optional()
                .describe("Percent of the set for this output (0–100). Use percent OR volume, not both."),
              volume: z
                .number()
                .int()
                .optional()
                .describe("Row count for this output. Use volume OR percent, not both."),
              selectionRuleId: z
                .string()
                .min(1)
                .optional()
                .describe("GUID of a rule to gate this output. Provide this OR selectionRuleName; omit for a random/volume output."),
              selectionRuleName: z
                .string()
                .min(1)
                .optional()
                .describe("NAME of a rule to gate this output (resolved internally, 0/>1 errors)."),
            }),
          )
          .min(1)
          .describe("The output definitions. An output with no percent, no volume and no rule is the include-all/rest (at most one, must be last)."),
        name: z
          .string()
          .min(1)
          .optional()
          .describe("Optional name for the split block (default \"Split N\"). Must not match any block or output name already in the audience."),
        deduplicateAfterFiltering: z
          .boolean()
          .optional()
          .describe("Optional: deduplicate the set after filtering before splitting."),
        attachToOutput: attachToOutputSchema,
        clientId: clientIdSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ audienceId: audienceIdArg, audienceName, splits, name, deduplicateAfterFiltering, attachToOutput, clientId }, extra) => {
      const userToken = extra.authInfo?.token;
      // Resolve the audience FIRST — before any read or write (exact name; 0/>1 → error).
      let audienceId: string;
      try {
        const ref = await resolveAudienceRef(userToken, audienceIdArg, audienceName, clientId, targetUrlOf(extra));
        if ("error" in ref) return writeErrorContent("Error adding audience split", new Error(ref.error));
        audienceId = ref.id;
      } catch (error) {
        return writeErrorContent("Error adding audience split", error);
      }
      try {
        const baseUrl = targetUrlOf(extra);

        // Read the audience first: output defaults continue its numbering, and every
        // new name is checked against its names (add-split itself doesn't check).
        const detail0 = await rpiClient.get<AudienceDetail>(
          userToken,
          "/client/files/audience",
          { ID: audienceId },
          { clientId, baseUrl, signal: AbortSignal.timeout(30_000) },
        );
        const used = audienceNamesInUse(detail0);
        const blockName = name?.trim() || defaultBlockName(detail0, "Split", used);

        // Client-side validation + mapping FIRST (reject before any RPI write).
        const v = mapAndValidateSplits(splits as SplitInput[], {
          existingOutputs: countSplitOutputs(detail0),
          used: new Set([...used.keys(), normName(blockName)]),
        });
        if ("error" in v)
          return writeErrorContent("Error adding audience split", new Error(v.error));
        const mapped = v.mapped;
        const clash = checkNamesFree(used, [blockName, ...mapped.map((m) => m.name)]);
        if (clash) return writeErrorContent("Error adding audience split", new Error(clash));

        // Resolve any rule-gated outputs by name/id.
        for (const m of mapped) {
          if (m.hasRule) {
            const sr = await resolveSrId(userToken, m.raw.selectionRuleId, m.raw.selectionRuleName, clientId, baseUrl);
            if ("error" in sr)
              return writeErrorContent("Error adding audience split", new Error(sr.error));
            (m as MappedSplit & { srId?: string }).srId = sr.id;
          }
        }

        // Resolve the open output to split (downstream — split the current set).
        const attach = resolveAttachPoint(detail0, attachToOutput);
        if ("error" in attach)
          return writeErrorContent("Error adding audience split", new Error(attach.error));
        const target = attach.target;

        const buildBody = (overrides?: MetaItemOverride[]) => ({
          id: audienceId,
          name: blockName,
          parentBlockID: target.blockId,
          ...(deduplicateAfterFiltering != null ? { deduplicateAfterFiltering } : {}),
          splitDefinitions: mapped.map((m) => ({
            name: m.name,
            ...(m.value != null ? { value: m.value } : {}),
            percentVolume: m.percentVolume,
            ...((m as MappedSplit & { srId?: string }).srId
              ? { selectionRuleID: (m as MappedSplit & { srId?: string }).srId }
              : {}),
            $jsonTypeID: SPLIT_DEF_TYPE_ID,
            $jsonType: "SplitDefinitionJsonRequestMessage",
          })),
          ...(overrides?.length ? { metaItemOverrides: overrides } : {}),
          $jsonTypeID: SPLIT_BLOCK_TYPE_ID,
          $jsonType: "PatchAddSplitBlockJsonRequestMessage",
        }) as components["schemas"]["PatchAddSplitBlockJsonRequestMessage"];

        // Downstream block → 409-DEFENSIVE metadata (inherits the parent's satisfied
        // metadata; reading upfront would false-prompt, see add_audience_suppression).
        let resp: JsonResponseMessage;
        try {
          resp = await rpiClient.patch<JsonResponseMessage>(
            userToken,
            "/client/files/audience/add-split",
            buildBody(),
            { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
          );
        } catch (err) {
          if (!(err instanceof RpiApiError && err.status === 409)) throw err;
          const meta = await rpiClient.get<AudienceMetadata>(
            userToken,
            "/client/files/audience/metadata",
            { ID: audienceId },
            { clientId, baseUrl, signal: AbortSignal.timeout(30_000) },
          );
          const { overrides, missing } = buildMetaItemOverrides(flattenMetaItems(meta), undefined);
          if (missing.length === 0 && overrides.length === 0) throw err;
          if (missing.length > 0) return needsMetadataContent(audienceId, missing);
          resp = await rpiClient.patch<JsonResponseMessage>(
            userToken,
            "/client/files/audience/add-split",
            buildBody(overrides),
            { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
          );
        }

        const confirmed = assertAudienceWrite("add_audience_split", resp);
        // add-split REASSIGNS the audience id — thread the new one.
        const finalAudienceId = confirmed.id ?? audienceId;

        // Structural read-back (the oracle): put the new split on its target output,
        // then confirm its outputs match the requested definitions.
        const readBack = await readAudience(userToken, finalAudienceId, clientId, baseUrl);
        const wire = await wireNewBlock(userToken, finalAudienceId, readBack, "split", blockName, target, clientId, baseUrl);
        if (!wire.ok) return wrongOutputContent("split", wire);
        const splitBlock = wire.block;
        const outputs = ((splitBlock.outputs as Array<Record<string, unknown>>) ?? []).map(
          (o) => (o.sampleName as string) ?? (o.name as string) ?? null,
        );
        const splitWired = splitBlock.blockInput != null && outputs.length === mapped.length;
        return jsonContent({
          statusCode: confirmed.statusCode ?? "OK",
          applied: true,
          audienceId: wire.audienceId,
          parentBlockId: target.blockId,
          attachedToOutput: target.outputName,
          rewired: wire.rewired,
          blockId: String(splitBlock.id),
          splitOutputs: outputs,
          splitWired,
        });
      } catch (error) {
        return writeErrorContent("Error adding audience split", error);
      }
    },
  );

  // ==========================================================================
  // Audience EDIT verbs. Every edit: target the block
  // deterministically (resolveAudienceBlock, 0/>1 guard), use only endpoints
  // verified to apply (NOT update-filter / update-split / update-suppressions —
  // those return 200 without applying and blank unsent fields), thread the
  // reassigned audience id, and report `applied` from a structural READ-BACK —
  // never from the status code.
  // ==========================================================================

  async function readAudience(
    userToken: string | undefined,
    audienceId: string,
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<AudienceDetail> {
    return rpiClient.get<AudienceDetail>(
      userToken,
      "/client/files/audience",
      { ID: audienceId },
      { clientId, baseUrl, signal: AbortSignal.timeout(30_000) },
    );
  }

  // Optional rule reference used only for TARGETING a block (id or name → id).
  async function optionalRuleId(
    userToken: string | undefined,
    ruleId: string | undefined,
    ruleName: string | undefined,
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<{ id?: string } | { error: string }> {
    if (!ruleId && !ruleName) return {};
    return resolveSrId(userToken, ruleId, ruleName, clientId, baseUrl);
  }

  const blockTargetSchema = {
    blockType: z
      .enum(["filter", "suppression", "split"])
      .describe("Kind of block to target: the filter, the suppression, or the split."),
    blockName: z.string().min(1).optional().describe("Block name, when the audience has more than one block of that kind."),
    outputName: z.string().min(1).optional().describe("An output name of the block (e.g. split output \"A\")."),
    selectionRuleName: z
      .string()
      .min(1)
      .optional()
      .describe("A selection rule the block references (resolved by name) — another way to pick the block."),
    selectionRuleId: z.string().min(1).optional().describe("GUID of a selection rule the block references."),
  };

  registerTool(
    "remove_audience_block",
    {
      _meta: { endpoints: ["/client/files/audience/remove-block", "/client/files/audience"] },
      title: "Remove a Block from an Audience",
      description:
        "Remove one block (the filter, the suppression, or the split) from an audience via PATCH /client/files/audience/remove-block. The block is targeted by blockType plus, when needed, its name / an output name / a rule it references (errors on 0 or >1 matches — never a silent pick). IMPORTANT: removing a block also removes EVERY block beneath it. For a block with no children the removal happens directly. For a block WITH children, a call without a token removes NOTHING and returns `{requiresConfirmation, preview, confirmToken}` listing the block and every descendant that would go. Removal happens only on a second call that passes that confirmToken. Pass the confirmToken ONLY when (a) the user has seen this preview list and said yes to it, or (b) the user's own words already named EVERY block in the descendant list — the original request to remove the top block does NOT approve blocks the user never named. Anything else: show the descendant list and ask. Never remove the descendants one at a time to get around this. Removing the filter removes the whole chain. The audience id is REASSIGNED; the returned `audienceId` is the new one. `applied` comes from a read-back (the block and its descendants are gone), not the status code. WRITE / DESTRUCTIVE.",
      inputSchema: {
        audienceId: z.string().min(1).optional().describe("The RPI ID of the audience. Provide this OR audienceName."),
        audienceName: audienceNameSchema,
        ...blockTargetSchema,
        confirmToken: z
          .string()
          .min(1)
          .optional()
          .describe("The confirmToken returned by this tool's preview of a block that has children. Pass it (on a second call, same target) only once the user has approved the listed removal."),
        clientId: clientIdSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (
      { audienceId: audienceIdArg, audienceName, blockType, blockName, outputName, selectionRuleName, selectionRuleId, confirmToken, clientId },
      extra,
    ) => {
      const userToken = extra.authInfo?.token;
      // Resolve the audience FIRST — before any read or write (exact name; 0/>1 → error).
      let audienceId: string;
      try {
        const ref = await resolveAudienceRef(userToken, audienceIdArg, audienceName, clientId, targetUrlOf(extra));
        if ("error" in ref) return writeErrorContent("Error removing audience block", new Error(ref.error));
        audienceId = ref.id;
      } catch (error) {
        return writeErrorContent("Error removing audience block", error);
      }
      try {
        const baseUrl = targetUrlOf(extra);
        const rule = await optionalRuleId(userToken, selectionRuleId, selectionRuleName, clientId, baseUrl);
        if ("error" in rule) return writeErrorContent("Error removing audience block", new Error(rule.error));
        const detail = await readAudience(userToken, audienceId, clientId, baseUrl);
        const target = resolveAudienceBlock(detail, { type: blockType, name: blockName, outputName, ruleId: rule.id });
        if ("error" in target) return writeErrorContent("Error removing audience block", new Error(target.error));
        const block = target.block;
        const descendants = blockDescendants(block);
        const preview = { block: describeBlock(block), descendants: descendants.map(describeBlock) };
        if (descendants.length > 0) {
          const token = cascadeToken(block, descendants);
          if (confirmToken !== token)
            return jsonContent({
              requiresConfirmation: true,
              audienceId,
              preview,
              confirmToken: token,
              ...(confirmToken ? { staleToken: true } : {}),
              next: {
                tool: "remove_audience_block",
                args: {
                  audienceId,
                  blockType,
                  ...(blockName ? { blockName } : {}),
                  ...(outputName ? { outputName } : {}),
                  ...(selectionRuleName ? { selectionRuleName } : {}),
                  ...(selectionRuleId ? { selectionRuleId } : {}),
                  confirmToken: token,
                },
              },
              note: `${confirmToken ? "The blocks under this one changed since that preview, so the old token no longer applies. " : ""}Nothing was removed. Removing this ${preview.block.type} also removes ${descendants.length} block(s) beneath it (preview.descendants) — ONE call removes them all. Pass the confirmToken ONLY when (a) the user has seen this preview list and said yes to it, or (b) the user's own words already named EVERY block in the descendant list — the original request to remove the top block does NOT approve blocks the user never named. Anything else: show the descendant list and ask. (The \`next\` call carries the confirmToken.) Do not issue separate removals for the descendants.`,
            });
        }
        const resp = await rpiClient.patch<JsonResponseMessage>(
          userToken,
          "/client/files/audience/remove-block",
          { id: audienceId, blockID: String(block.id) } satisfies SpecBody<"PatchRemoveBlockJsonRequestMessage">,
          { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
        );
        const confirmed = assertAudienceWrite("remove_audience_block", resp);
        const finalAudienceId = confirmed.id ?? audienceId;
        const after = await readAudience(userToken, finalAudienceId, clientId, baseUrl);
        const remaining = new Set(flattenAudienceBlocks(after).map((b) => String(b.id)));
        const gone = [block, ...descendants].map((b) => String(b.id));
        const applied = gone.every((id) => !remaining.has(id));
        return jsonContent({
          statusCode: confirmed.statusCode ?? "OK",
          audienceId: finalAudienceId,
          removed: preview,
          applied,
          ...(applied ? {} : { note: "RPI accepted the call but the read-back still shows the block — it was NOT removed." }),
        });
      } catch (error) {
        return writeErrorContent("Error removing audience block", error);
      }
    },
  );

  registerTool(
    "edit_audience_suppressions",
    {
      _meta: { endpoints: ["/client/files/audience/configure-suppressions", "/client/files/audience"] },
      title: "Add / Remove Suppression Rules",
      description:
        "Add rules to, or remove rules from, an audience's EXISTING suppression block via PATCH /client/files/audience/configure-suppressions. Each change names a rule by selectionRuleName (resolved; 0/>1 errors) or selectionRuleId, with operation \"Add\" or \"Remove\". The suppression block is found automatically (pass blockName if the audience has more than one). Rejected before any call: removing a rule the block does not suppress, adding one it already suppresses, the same rule both added and removed, or removing every rule (remove the whole block with remove_audience_block instead). The audience id is REASSIGNED; `applied` comes from a read-back of the block's rule list. To create a suppression block use add_audience_suppression. WRITE.",
      inputSchema: {
        audienceId: z.string().min(1).optional().describe("The RPI ID of the audience. Provide this OR audienceName."),
        audienceName: audienceNameSchema,
        changes: z
          .array(
            z.object({
              operation: z.enum(["Add", "Remove"]).describe("Add the rule to the suppression, or Remove it."),
              selectionRuleName: z.string().min(1).optional().describe("Rule NAME (resolved internally)."),
              selectionRuleId: z.string().min(1).optional().describe("Rule GUID (alt to the name)."),
            }),
          )
          .min(1)
          .describe("One or more Add/Remove changes."),
        blockName: z.string().min(1).optional().describe("Suppression block name, if the audience has more than one."),
        clientId: clientIdSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ audienceId: audienceIdArg, audienceName, changes, blockName, clientId }, extra) => {
      const userToken = extra.authInfo?.token;
      // Resolve the audience FIRST — before any read or write (exact name; 0/>1 → error).
      let audienceId: string;
      try {
        const ref = await resolveAudienceRef(userToken, audienceIdArg, audienceName, clientId, targetUrlOf(extra));
        if ("error" in ref) return writeErrorContent("Error editing suppressions", new Error(ref.error));
        audienceId = ref.id;
      } catch (error) {
        return writeErrorContent("Error editing suppressions", error);
      }
      try {
        const baseUrl = targetUrlOf(extra);
        const detail = await readAudience(userToken, audienceId, clientId, baseUrl);
        const target = resolveAudienceBlock(detail, { type: "suppression", name: blockName });
        if ("error" in target) return writeErrorContent("Error editing suppressions", new Error(target.error));
        const block = target.block;
        const current = new Map<string, string>(); // id(lower) → name
        for (const s of (block.suppressions as AudienceBlock[]) ?? []) {
          const r = s.suppressionRule as { id?: string; name?: string } | undefined;
          if (r?.id) current.set(r.id.toLowerCase(), r.name ?? "");
        }
        const ops: Array<{ operation: "Add" | "Remove"; id: string; name: string }> = [];
        for (const c of changes) {
          const sr = await resolveSrId(userToken, c.selectionRuleId, c.selectionRuleName, clientId, baseUrl);
          if ("error" in sr) return writeErrorContent("Error editing suppressions", new Error(sr.error));
          const key = sr.id.toLowerCase();
          const label = c.selectionRuleName ?? current.get(key) ?? sr.id;
          if (ops.some((o) => o.id.toLowerCase() === key))
            return writeErrorContent("Error editing suppressions", new Error(`rule "${label}" appears in more than one change — list each rule once`));
          if (c.operation === "Remove" && !current.has(key))
            return writeErrorContent("Error editing suppressions", new Error(`rule "${label}" is not in this suppression block, so it cannot be removed. Currently suppressed: ${[...current.values()].join(", ") || "none"}`));
          if (c.operation === "Add" && current.has(key))
            return writeErrorContent("Error editing suppressions", new Error(`rule "${label}" is already suppressed by this block`));
          ops.push({ operation: c.operation, id: sr.id, name: (c.operation === "Remove" ? current.get(key) : c.selectionRuleName) || label });
        }
        const expected = new Set(current.keys());
        for (const o of ops) {
          if (o.operation === "Add") expected.add(o.id.toLowerCase());
          else expected.delete(o.id.toLowerCase());
        }
        if (expected.size === 0)
          return writeErrorContent("Error editing suppressions", new Error("these changes would leave the suppression block with no rules — remove the whole block with remove_audience_block instead"));
        const resp = await rpiClient.patch<JsonResponseMessage>(
          userToken,
          "/client/files/audience/configure-suppressions",
          {
            id: audienceId,
            suppressionBlockID: String(block.id),
            suppressions: ops.map((o) => ({ name: o.name, patchOperation: o.operation, selectionRuleID: o.id })),
          } satisfies SpecBody<"PatchSuppressionsJsonRequestMessage">,
          { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
        );
        const confirmed = assertAudienceWrite("edit_audience_suppressions", resp);
        const finalAudienceId = confirmed.id ?? audienceId;
        const after = await readAudience(userToken, finalAudienceId, clientId, baseUrl);
        const afterBlock = flattenAudienceBlocks(after).find((b) => String(b.id) === String(block.id));
        const actual = new Set(
          ((afterBlock?.suppressions as AudienceBlock[]) ?? [])
            .map((s) => String((s.suppressionRule as { id?: string })?.id ?? "").toLowerCase())
            .filter(Boolean),
        );
        const applied = actual.size === expected.size && [...expected].every((id) => actual.has(id));
        return jsonContent({
          statusCode: confirmed.statusCode ?? "OK",
          audienceId: finalAudienceId,
          changes: ops.map((o) => ({ operation: o.operation, rule: o.name })),
          suppressedRules: ((afterBlock?.suppressions as AudienceBlock[]) ?? []).map(
            (s) => (s.suppressionRule as { name?: string })?.name ?? null,
          ),
          applied,
          ...(applied ? {} : { note: "RPI accepted the call but the read-back rule list does not match the requested changes." }),
        });
      } catch (error) {
        return writeErrorContent("Error editing suppressions", error);
      }
    },
  );

  registerTool(
    "update_audience_split_output",
    {
      _meta: { endpoints: ["/client/files/audience/configure-split/update-output", "/client/files/audience"] },
      title: "Change One Split Output",
      description:
        "Change ONE output of an audience's split — its percent or its volume (a percent output can become a volume output and back), and/or its name (newName) — via PATCH /client/files/audience/configure-split/update-output. The output is targeted by outputName (e.g. \"A\"); pass splitBlockName if more than one split has an output of that name (0/>1 errors). The RESULTING full set of outputs is validated before sending, with the product's rules (a percent at most 100; percent outputs without a rule summing to at most 100; at most one include-all output, last; unique names), and a new name must not match any block or output name already in the audience — RPI itself does not check on edit, so an invalid result is rejected here. The output keeps its id and any rule; blocks attached to it stay attached. The audience id is REASSIGNED; `applied` comes from a read-back of that output (same output id, new name/value). WRITE.",
      inputSchema: {
        audienceId: z.string().min(1).optional().describe("The RPI ID of the audience. Provide this OR audienceName."),
        audienceName: audienceNameSchema,
        outputName: z.string().min(1).describe("The split output to change (e.g. \"A\")."),
        percent: z.number().optional().describe("New percent (0–100). Use percent OR volume; omit both to keep the current value (e.g. a rename only)."),
        volume: z.number().int().optional().describe("New row count. Use volume OR percent; omit both to keep the current value."),
        newName: z
          .string()
          .min(1)
          .optional()
          .describe("New name for the output (rename). Must not match any block or output name already in the audience."),
        splitBlockName: z.string().min(1).optional().describe("Split block name, if several splits share the output name."),
        clientId: clientIdSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ audienceId: audienceIdArg, audienceName, outputName, percent, volume, newName, splitBlockName, clientId }, extra) => {
      const userToken = extra.authInfo?.token;
      // Resolve the audience FIRST — before any read or write (exact name; 0/>1 → error).
      let audienceId: string;
      try {
        const ref = await resolveAudienceRef(userToken, audienceIdArg, audienceName, clientId, targetUrlOf(extra));
        if ("error" in ref) return writeErrorContent("Error updating split output", new Error(ref.error));
        audienceId = ref.id;
      } catch (error) {
        return writeErrorContent("Error updating split output", error);
      }
      try {
        const baseUrl = targetUrlOf(extra);
        const hasPercent = typeof percent === "number";
        const hasVolume = typeof volume === "number";
        if (hasPercent && hasVolume)
          return writeErrorContent("Error updating split output", new Error("set percent OR volume, not both"));
        const renameTo = newName?.trim();
        if (!hasPercent && !hasVolume && !renameTo)
          return writeErrorContent("Error updating split output", new Error("nothing to change — set percent, volume, or newName"));
        const detail = await readAudience(userToken, audienceId, clientId, baseUrl);
        const target = resolveAudienceBlock(detail, { type: "split", name: splitBlockName, outputName });
        if ("error" in target) return writeErrorContent("Error updating split output", new Error(target.error));
        const block = target.block;
        const lc = (s: string) => s.trim().toLowerCase();
        const output = ((block.outputs as AudienceBlock[]) ?? []).find((o) => lc(String(o.sampleName ?? "")) === lc(outputName));
        const defs = (block.splitDefinitions as AudienceBlock[]) ?? [];
        const defIdx = defs.findIndex((d) => lc(String(d.name ?? "")) === lc(outputName));
        if (!output?.outputID || defIdx < 0)
          return writeErrorContent("Error updating split output", new Error(`split output "${outputName}" not found`));
        const current = defs[defIdx];
        // No new value → keep the output's current value and type (a rename only).
        const newPV = (hasPercent ? "Percent" : hasVolume ? "Volume" : current.percentVolume) as "Percent" | "Volume";
        const newValue = (hasPercent ? percent : hasVolume ? volume : current.value) as number | null | undefined;
        const finalName = renameTo || String(current.name ?? "");
        // Validate the RESULTING full set with the same rules as add_audience_split.
        const resulting: SplitInput[] = defs.map((d, i) => {
          const ruleId = (d.selectionRule as { id?: string } | null | undefined)?.id;
          const pv = i === defIdx ? newPV : (d.percentVolume as string);
          const value = i === defIdx ? newValue : (d.value as number | null | undefined);
          return {
            name: i === defIdx ? finalName : String(d.name ?? ""),
            ...(value != null ? (pv === "Percent" ? { percent: value } : { volume: value }) : {}),
            ...(ruleId ? { selectionRuleId: ruleId } : {}),
          };
        });
        const v = mapAndValidateSplits(resulting);
        if ("error" in v)
          return writeErrorContent("Error updating split output", new Error(`this change would make the split invalid — ${v.error}`));
        // A new name must be free audience-wide; the output's own current name doesn't count.
        if (renameTo) {
          const used = audienceNamesInUse(detail);
          used.delete(normName(outputName));
          const clash = checkNamesFree(used, [renameTo]);
          if (clash) return writeErrorContent("Error updating split output", new Error(clash));
        }
        const target_def = defs[defIdx];
        const ruleId = (target_def.selectionRule as { id?: string } | null | undefined)?.id;
        const resp = await rpiClient.patch<JsonResponseMessage>(
          userToken,
          "/client/files/audience/configure-split/update-output",
          {
            id: audienceId,
            splitBlockID: String(block.id),
            outputID: String(output.outputID),
            splitDefinition: {
              name: finalName,
              ...(newValue != null ? { value: newValue } : {}),
              percentVolume: newPV,
              ...(ruleId ? { selectionRuleID: ruleId } : {}),
              $jsonTypeID: SPLIT_DEF_TYPE_ID,
              $jsonType: "SplitDefinitionJsonRequestMessage",
            },
          } satisfies SpecBody<"AudienceConfigureSplitUpdateOutputJsonRequestMessage">,
          { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
        );
        const confirmed = assertAudienceWrite("update_audience_split_output", resp);
        const finalAudienceId = confirmed.id ?? audienceId;
        const after = await readAudience(userToken, finalAudienceId, clientId, baseUrl);
        const afterBlock = flattenAudienceBlocks(after).find((b) => String(b.id) === String(block.id));
        const afterDefs = (afterBlock?.splitDefinitions as AudienceBlock[]) ?? [];
        const afterDef = afterDefs.find((d) => lc(String(d.name ?? "")) === lc(finalName));
        // The SAME output (its id is kept) must now carry the final name.
        const afterOutput = ((afterBlock?.outputs as AudienceBlock[]) ?? []).find(
          (o) => String(o.outputID ?? "") === String(output.outputID),
        );
        const applied =
          !!afterDef &&
          (afterDef.value ?? null) === (newValue ?? null) &&
          afterDef.percentVolume === newPV &&
          !!afterOutput &&
          lc(String(afterOutput.sampleName ?? "")) === lc(finalName);
        return jsonContent({
          statusCode: confirmed.statusCode ?? "OK",
          audienceId: finalAudienceId,
          output: finalName,
          ...(renameTo ? { renamedFrom: outputName } : {}),
          splitOutputs: afterDefs.map((d) => ({ name: d.name, value: d.value, type: d.percentVolume })),
          applied,
          ...(applied ? {} : { note: "RPI accepted the call but the read-back does not show the change on that output." }),
        });
      } catch (error) {
        return writeErrorContent("Error updating split output", error);
      }
    },
  );

  // Split outputs: add / remove. Both target the split like every edit
  // (resolveAudienceBlock, 0/>1), validate BEFORE the write, and report `applied`
  // from a read-back — RPI answers 200 either way.
  registerTool(
    "add_audience_split_outputs",
    {
      _meta: {
        endpoints: ["/client/files/audience/configure-split/add-outputs", "/client/files/audience"],
      },
      title: "Add Outputs to a Split",
      description:
        "Add one or more outputs to an audience's EXISTING split — \"add a C output with 20%\" — via PATCH /client/files/audience/configure-split/add-outputs (appended after the current outputs). Each new output sets EITHER percent OR volume (omit both for an include-all/rest output) and may be gated by a selection rule (selectionRuleName/selectionRuleId, random when absent). The split is found automatically (pass splitBlockName if the audience has more than one). The RESULTING full set of outputs is validated before sending, with the product's rules (a percent at most 100; percent outputs without a rule summing to at most 100; at most one include-all output, and it must be last; unique names), and every new name must not match any block or output name already in the audience. Unnamed outputs default to \"Output N\", numbered across the audience. The existing outputs keep their ids and anything attached to them. The audience id is REASSIGNED; `applied` comes from a read-back (the new outputs present, the existing ones unchanged). To add a new split block use add_audience_split. WRITE.",
      inputSchema: {
        audienceId: z.string().min(1).optional().describe("The RPI ID of the audience. Provide this OR audienceName."),
        audienceName: audienceNameSchema,
        outputs: z
          .array(
            z.object({
              name: z.string().min(1).optional().describe("Output name (default \"Output N\", numbered across the audience's outputs). Must not match any name already in the audience."),
              percent: z.number().optional().describe("Percent of the set (0–100). Use percent OR volume, not both."),
              volume: z.number().int().optional().describe("Row count. Use volume OR percent, not both."),
              selectionRuleId: z.string().min(1).optional().describe("GUID of a rule to gate this output. Provide this OR selectionRuleName; omit for a random/volume output."),
              selectionRuleName: z.string().min(1).optional().describe("NAME of a rule to gate this output (resolved internally, 0/>1 errors)."),
            }),
          )
          .min(1)
          .describe("The outputs to add, appended in this order."),
        splitBlockName: z.string().min(1).optional().describe("Split block name, if the audience has more than one split."),
        clientId: clientIdSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ audienceId: audienceIdArg, audienceName, outputs, splitBlockName, clientId }, extra) => {
      const userToken = extra.authInfo?.token;
      // Resolve the audience FIRST — before any read or write (exact name; 0/>1 → error).
      let audienceId: string;
      try {
        const ref = await resolveAudienceRef(userToken, audienceIdArg, audienceName, clientId, targetUrlOf(extra));
        if ("error" in ref) return writeErrorContent("Error adding split outputs", new Error(ref.error));
        audienceId = ref.id;
      } catch (error) {
        return writeErrorContent("Error adding split outputs", error);
      }
      try {
        const baseUrl = targetUrlOf(extra);
        const detail = await readAudience(userToken, audienceId, clientId, baseUrl);
        const target = resolveAudienceBlock(detail, { type: "split", name: splitBlockName });
        if ("error" in target) return writeErrorContent("Error adding split outputs", new Error(target.error));
        const block = target.block;
        const defs = (block.splitDefinitions as AudienceBlock[]) ?? [];
        const existing: SplitInput[] = defs.map((d) => {
          const ruleId = (d.selectionRule as { id?: string } | null | undefined)?.id;
          const value = d.value as number | null | undefined;
          return {
            name: String(d.name ?? ""),
            ...(value != null ? (d.percentVolume === "Percent" ? { percent: value } : { volume: value }) : {}),
            ...(ruleId ? { selectionRuleId: ruleId } : {}),
          };
        });
        // Name the new outputs (defaults continue the audience-wide "Output N"), then
        // validate the RESULTING full set and the new names audience-wide.
        const used = audienceNamesInUse(detail);
        const named = mapAndValidateSplits(outputs as SplitInput[], {
          existingOutputs: countSplitOutputs(detail),
          used: new Set(used.keys()),
        });
        if ("error" in named) return writeErrorContent("Error adding split outputs", new Error(named.error));
        const added = named.mapped;
        const resulting = mapAndValidateSplits([...existing, ...added.map((m) => ({ ...m.raw, name: m.name }))]);
        if ("error" in resulting)
          return writeErrorContent("Error adding split outputs", new Error(`the split would be invalid with these outputs — ${resulting.error}`));
        const clash = checkNamesFree(used, added.map((m) => m.name));
        if (clash) return writeErrorContent("Error adding split outputs", new Error(clash));
        for (const m of added) {
          if (m.hasRule) {
            const sr = await resolveSrId(userToken, m.raw.selectionRuleId, m.raw.selectionRuleName, clientId, baseUrl);
            if ("error" in sr) return writeErrorContent("Error adding split outputs", new Error(sr.error));
            (m as MappedSplit & { srId?: string }).srId = sr.id;
          }
        }
        const outputIdsBefore = ((block.outputs as AudienceBlock[]) ?? []).map((o) => ({
          id: String(o.outputID ?? ""),
          name: String(o.sampleName ?? ""),
        }));
        const resp = await rpiClient.patch<JsonResponseMessage>(
          userToken,
          "/client/files/audience/configure-split/add-outputs",
          {
            id: audienceId,
            splitBlockID: String(block.id),
            patchOperation: "Append",
            splitDefinitions: added.map((m) => ({
              name: m.name,
              ...(m.value != null ? { value: m.value } : {}),
              percentVolume: m.percentVolume,
              ...((m as MappedSplit & { srId?: string }).srId
                ? { selectionRuleID: (m as MappedSplit & { srId?: string }).srId }
                : {}),
              $jsonTypeID: SPLIT_DEF_TYPE_ID,
              $jsonType: "SplitDefinitionJsonRequestMessage",
            })),
            $jsonTypeID: SPLIT_OUTPUTS_PATCH_TYPE_ID,
            $jsonType: "PatchSplitsJsonRequestMessage",
          } satisfies SpecBody<"PatchSplitsJsonRequestMessage">,
          { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
        );
        const confirmed = assertAudienceWrite("add_audience_split_outputs", resp);
        const finalAudienceId = confirmed.id ?? audienceId;
        const after = await readAudience(userToken, finalAudienceId, clientId, baseUrl);
        const afterBlock = flattenAudienceBlocks(after).find((b) => String(b.id) === String(block.id));
        const afterOutputs = ((afterBlock?.outputs as AudienceBlock[]) ?? []).map((o) => ({
          id: String(o.outputID ?? ""),
          name: String(o.sampleName ?? ""),
        }));
        const keptExisting = outputIdsBefore.every((b) => afterOutputs.some((a) => a.id === b.id && normName(a.name) === normName(b.name)));
        const hasNew = added.every((m) => afterOutputs.some((a) => normName(a.name) === normName(m.name)));
        const applied = keptExisting && hasNew && afterOutputs.length === outputIdsBefore.length + added.length;
        return jsonContent({
          statusCode: confirmed.statusCode ?? "OK",
          audienceId: finalAudienceId,
          splitBlock: String(block.name ?? ""),
          added: added.map((m) => m.name),
          splitOutputs: ((afterBlock?.splitDefinitions as AudienceBlock[]) ?? []).map((d) => ({ name: d.name, value: d.value, type: d.percentVolume })),
          applied,
          ...(applied ? {} : { note: "RPI accepted the call but the read-back does not show the new outputs next to the unchanged existing ones." }),
        });
      } catch (error) {
        return writeErrorContent("Error adding split outputs", error);
      }
    },
  );

  registerTool(
    "remove_audience_split_output",
    {
      _meta: {
        endpoints: ["/client/files/audience/configure-split/remove-output", "/client/files/audience"],
      },
      title: "Remove One Split Output",
      description:
        "Remove ONE output from an audience's split via PATCH /client/files/audience/configure-split/remove-output. The output is targeted by outputName (e.g. \"C\"); pass splitBlockName if more than one split has an output of that name (0/>1 errors). Refused before any call when a block is attached to that output (RPI would silently move that block onto another output) — the attached blocks are listed; remove them first with remove_audience_block — and when it is the split's LAST output (remove the split itself with remove_audience_block). The other outputs keep their ids. The audience id is REASSIGNED; `applied` comes from a read-back (the output gone, the others unchanged). WRITE.",
      inputSchema: {
        audienceId: z.string().min(1).optional().describe("The RPI ID of the audience. Provide this OR audienceName."),
        audienceName: audienceNameSchema,
        outputName: z.string().min(1).describe("The split output to remove (e.g. \"C\")."),
        splitBlockName: z.string().min(1).optional().describe("Split block name, if several splits share the output name."),
        clientId: clientIdSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ audienceId: audienceIdArg, audienceName, outputName, splitBlockName, clientId }, extra) => {
      const userToken = extra.authInfo?.token;
      // Resolve the audience FIRST — before any read or write (exact name; 0/>1 → error).
      let audienceId: string;
      try {
        const ref = await resolveAudienceRef(userToken, audienceIdArg, audienceName, clientId, targetUrlOf(extra));
        if ("error" in ref) return writeErrorContent("Error removing split output", new Error(ref.error));
        audienceId = ref.id;
      } catch (error) {
        return writeErrorContent("Error removing split output", error);
      }
      try {
        const baseUrl = targetUrlOf(extra);
        const detail = await readAudience(userToken, audienceId, clientId, baseUrl);
        const target = resolveAudienceBlock(detail, { type: "split", name: splitBlockName, outputName });
        if ("error" in target) return writeErrorContent("Error removing split output", new Error(target.error));
        const block = target.block;
        const outs = (block.outputs as AudienceBlock[]) ?? [];
        const output = outs.find((o) => normName(String(o.sampleName ?? "")) === normName(outputName));
        if (!output?.outputID)
          return writeErrorContent("Error removing split output", new Error(`split output "${outputName}" not found`));
        if (outs.length <= 1)
          return writeErrorContent(
            "Cannot remove this split output",
            new Error(`"${String(output.sampleName)}" is the only output of split "${String(block.name ?? "")}". Nothing was changed. To remove the split itself use remove_audience_block.`),
          );
        const attached = flattenAudienceBlocks(detail).filter(
          (b) =>
            String((b.blockInput as { outputID?: string } | null | undefined)?.outputID ?? "").toLowerCase() ===
            String(output.outputID).toLowerCase(),
        );
        if (attached.length > 0)
          return writeErrorContent(
            "Cannot remove this split output",
            new Error(
              `output "${String(output.sampleName)}" feeds ${attached
                .map((b) => { const d = describeBlock(b); return `${d.type} "${d.name}"`; })
                .join(", ")} — RPI would silently move ${attached.length === 1 ? "it" : "them"} onto another output. Nothing was changed. Remove ${attached.length === 1 ? "that block" : "those blocks"} first with remove_audience_block, then remove the output.`,
            ),
          );
        const othersBefore = outs
          .filter((o) => o !== output)
          .map((o) => ({ id: String(o.outputID ?? ""), name: String(o.sampleName ?? "") }));
        const resp = await rpiClient.patch<JsonResponseMessage>(
          userToken,
          "/client/files/audience/configure-split/remove-output",
          {
            id: audienceId,
            splitBlockID: String(block.id),
            outputID: String(output.outputID),
            $jsonTypeID: SPLIT_REMOVE_OUTPUT_TYPE_ID,
            $jsonType: "AudienceConfigureSplitRemoveOutputJsonRequestMessage",
          } satisfies SpecBody<"AudienceConfigureSplitRemoveOutputJsonRequestMessage">,
          { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
        );
        const confirmed = assertAudienceWrite("remove_audience_split_output", resp);
        const finalAudienceId = confirmed.id ?? audienceId;
        const after = await readAudience(userToken, finalAudienceId, clientId, baseUrl);
        const afterBlock = flattenAudienceBlocks(after).find((b) => String(b.id) === String(block.id));
        const afterOutputs = ((afterBlock?.outputs as AudienceBlock[]) ?? []).map((o) => ({
          id: String(o.outputID ?? ""),
          name: String(o.sampleName ?? ""),
        }));
        const gone = !afterOutputs.some((a) => a.id === String(output.outputID));
        const othersKept =
          afterOutputs.length === othersBefore.length &&
          othersBefore.every((b) => afterOutputs.some((a) => a.id === b.id && normName(a.name) === normName(b.name)));
        const applied = gone && othersKept;
        return jsonContent({
          statusCode: confirmed.statusCode ?? "OK",
          audienceId: finalAudienceId,
          removed: String(output.sampleName ?? outputName),
          splitOutputs: ((afterBlock?.splitDefinitions as AudienceBlock[]) ?? []).map((d) => ({ name: d.name, value: d.value, type: d.percentVolume })),
          applied,
          ...(applied ? {} : { note: "RPI accepted the call but the read-back does not show the output removed with the others unchanged." }),
        });
      } catch (error) {
        return writeErrorContent("Error removing split output", error);
      }
    },
  );

  // Compensating step for replace_audience_filter: re-add the ORIGINAL filter (single
  // rule via add-filter, multi-rule via add-multi-filter with its original mode) and
  // confirm by read-back that exactly one filter on the original rule(s) exists.
  async function restoreFilter(
    userToken: string | undefined,
    audienceId: string,
    oldFilter: AudienceBlock,
    fallbackName: string,
    overrides: MetaItemOverride[],
    clientId: string | undefined,
    baseUrl: string | undefined,
  ): Promise<{ restored: boolean; audienceId: string; error?: string }> {
    const oldName = (((oldFilter.name as string) ?? "").trim()) || fallbackName;
    const oldRules = ((oldFilter.filters as string[]) ?? []).filter(Boolean);
    const isMulti = oldFilter.isMultiRuleBlock === true && oldRules.length > 1;
    const oldRule = String(oldFilter.filterID ?? "");
    let id = audienceId;
    try {
      const resp = isMulti
        ? await rpiClient.patch<JsonResponseMessage>(
            userToken,
            "/client/files/audience/add-multi-filter",
            {
              id,
              name: oldName,
              filters: oldRules,
              multiRuleAndOrMode: (oldFilter.multiRuleAndOrMode as "And" | "Or") ?? "And",
              ...(overrides.length ? { metaItemOverrides: overrides } : {}),
              $jsonTypeID: MULTI_FILTER_BLOCK_TYPE_ID,
              $jsonType: "PatchAddMultiFilterBlockJsonRequestMessage",
            } as components["schemas"]["PatchAddMultiFilterBlockJsonRequestMessage"] satisfies SpecBody<"PatchAddMultiFilterBlockJsonRequestMessage">,
            { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
          )
        : await rpiClient.patch<JsonResponseMessage>(
            userToken,
            "/client/files/audience/add-filter",
            {
              id,
              name: oldName,
              selectionRuleID: oldRule,
              ...(overrides.length ? { metaItemOverrides: overrides } : {}),
            } as components["schemas"]["PatchAddFilterBlockJsonRequestMessage"] satisfies SpecBody<"PatchAddFilterBlockJsonRequestMessage">,
            { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
          );
      id = assertAudienceWrite("restore original filter", resp).id ?? id;
      const after = await readAudience(userToken, id, clientId, baseUrl);
      const filters = flattenAudienceBlocks(after).filter((b) => blockKind(b) === "filter");
      const f = filters[0];
      const restored =
        filters.length === 1 &&
        (isMulti
          ? oldRules.every((r) => ((f.filters as string[]) ?? []).map((x) => String(x).toLowerCase()).includes(r.toLowerCase()))
          : String(f.filterID ?? "").toLowerCase() === oldRule.toLowerCase());
      return { restored, audienceId: id };
    } catch (e) {
      return { restored: false, audienceId: id, error: e instanceof Error ? e.message : String(e) };
    }
  }

  registerTool(
    "replace_audience_filter",
    {
      _meta: {
        endpoints: [
          "/client/files/audience/remove-block",
          "/client/files/audience/add-filter",
          "/client/files/audience/metadata",
          "/client/files/audience",
        ],
      },
      title: "Replace an Audience's Filter Rule",
      description:
        "Change which selection rule an audience's FILTER uses. RPI cannot edit a filter's rule in place, so this removes the filter and adds a new one — and it is only allowed when the filter has NOTHING beneath it (no suppression, split, etc.). If the filter has downstream blocks the tool refuses and lists them: removing the filter would delete that whole chain. The new rule is named by selectionRuleName (resolved; 0/>1 errors) or selectionRuleId. Required metadata is checked BEFORE anything is removed (supply `metadata`, or get `needsMetadata` — never guesses), so a missing value never leaves the audience without a filter. The audience id is REASSIGNED; `applied` comes from a read-back (exactly one filter, on the new rule). WRITE.",
      inputSchema: {
        audienceId: z.string().min(1).optional().describe("The RPI ID of the audience. Provide this OR audienceName."),
        audienceName: audienceNameSchema,
        selectionRuleName: z.string().min(1).optional().describe("The NEW rule's name (resolved internally)."),
        selectionRuleId: z.string().min(1).optional().describe("The NEW rule's GUID (alt to the name)."),
        filterName: z.string().min(1).optional().describe("Name for the new filter block (defaults to the old filter's name)."),
        metadata: z
          .array(z.object({ name: z.string().min(1), value: z.string() }))
          .optional()
          .describe("Values for required metadata fields (no default), matched by name. Omit and the tool reports which to collect."),
        clientId: clientIdSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ audienceId: audienceIdArg, audienceName, selectionRuleName, selectionRuleId, filterName, metadata, clientId }, extra) => {
      const userToken = extra.authInfo?.token;
      // Resolve the audience FIRST — before any read or write (exact name; 0/>1 → error).
      let audienceId: string;
      try {
        const ref = await resolveAudienceRef(userToken, audienceIdArg, audienceName, clientId, targetUrlOf(extra));
        if ("error" in ref) return writeErrorContent("Error replacing audience filter", new Error(ref.error));
        audienceId = ref.id;
      } catch (error) {
        return writeErrorContent("Error replacing audience filter", error);
      }
      try {
        const baseUrl = targetUrlOf(extra);
        const sr = await resolveSrId(userToken, selectionRuleId, selectionRuleName, clientId, baseUrl);
        if ("error" in sr) return writeErrorContent("Error replacing audience filter", new Error(sr.error));
        const detail = await readAudience(userToken, audienceId, clientId, baseUrl);
        const target = resolveAudienceBlock(detail, { type: "filter" });
        if ("error" in target) return writeErrorContent("Error replacing audience filter", new Error(target.error));
        const oldFilter = target.block;
        const descendants = blockDescendants(oldFilter);
        if (descendants.length > 0)
          return writeErrorContent(
            "Cannot replace this filter",
            new Error(
              `the filter has ${descendants.length} block(s) beneath it (${descendants
                .map((b) => { const d = describeBlock(b); return `${d.type} "${d.name}"`; })
                .join(", ")}). RPI cannot change a filter's rule in place, and removing the filter would delete that whole chain. Nothing was changed.`,
            ),
          );
        if (String(oldFilter.filterID ?? "").toLowerCase() === sr.id.toLowerCase())
          return writeErrorContent("Error replacing audience filter", new Error("the filter already uses that rule — nothing to change"));
        // The new filter replaces the old one, so only the OTHER blocks' names count.
        const used = audienceNamesInUse(detail, String(oldFilter.id));
        const name =
          filterName?.trim() ||
          ((oldFilter.name as string) ?? "").trim() ||
          defaultBlockName(undefined, "Filter", used);
        const clash = checkNamesFree(used, [name]);
        if (clash) return writeErrorContent("Error replacing audience filter", new Error(clash));
        // Metadata FIRST — before any removal — so a missing value can't strand the audience with no filter.
        const prep = await prepareMetaOverrides(userToken, audienceId, metadata, clientId, baseUrl);
        if ("needsMetadata" in prep) return needsMetadataContent(audienceId, prep.needsMetadata);
        const removeResp = await rpiClient.patch<JsonResponseMessage>(
          userToken,
          "/client/files/audience/remove-block",
          { id: audienceId, blockID: String(oldFilter.id) } satisfies SpecBody<"PatchRemoveBlockJsonRequestMessage">,
          { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
        );
        let currentId = assertAudienceWrite("replace_audience_filter (remove)", removeResp).id ?? audienceId;
        let addResp: JsonResponseMessage;
        try {
          addResp = await rpiClient.patch<JsonResponseMessage>(
            userToken,
            "/client/files/audience/add-filter",
            {
              id: currentId,
              name,
              selectionRuleID: sr.id,
              ...(prep.overrides.length ? { metaItemOverrides: prep.overrides } : {}),
            } as components["schemas"]["PatchAddFilterBlockJsonRequestMessage"] satisfies SpecBody<"PatchAddFilterBlockJsonRequestMessage">,
            { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
          );
        } catch (addErr) {
          // Compensate: put the ORIGINAL filter back so the audience returns to its
          // prior state, then report which state it actually ended in (read-back).
          const reason = addErr instanceof Error ? addErr.message : String(addErr);
          const restore = await restoreFilter(userToken, currentId, oldFilter, name, prep.overrides, clientId, baseUrl);
          return jsonContent({
            applied: false,
            restored: restore.restored,
            audienceId: restore.audienceId,
            state: restore.restored
              ? "unchanged — the original filter rule was put back"
              : "NO FILTER — the original filter was removed and could not be put back",
            note: restore.restored
              ? `The new rule could not be applied (${reason}), so the original filter rule was restored. Nothing else changed.`
              : `The new rule could not be applied (${reason}) AND restoring the original filter failed (${restore.error ?? "read-back did not show it"}). The audience ${restore.audienceId} currently has no filter — add one with add_audience_filter.`,
          });
        }
        currentId = assertAudienceWrite("replace_audience_filter (add)", addResp).id ?? currentId;
        const after = await readAudience(userToken, currentId, clientId, baseUrl);
        const filters = flattenAudienceBlocks(after).filter((b) => blockKind(b) === "filter");
        const applied =
          filters.length === 1 &&
          String(filters[0].filterID ?? "").toLowerCase() === sr.id.toLowerCase() &&
          String(filters[0].id) !== String(oldFilter.id);
        return jsonContent({
          statusCode: "OK",
          audienceId: currentId,
          filterName: name,
          selectionRuleId: sr.id,
          applied,
          ...(applied ? {} : { note: "The read-back does not show exactly one filter on the new rule." }),
        });
      } catch (error) {
        return writeErrorContent("Error replacing audience filter", error);
      }
    },
  );


  registerTool(
    "run_audience_count",
    {
      _meta: {
        endpoints: [
          "/client/workflows/audiences/activate-workflow-association-test",
          "/client/workflows/audiences/activity/status",
          "/client/workflows/audiences/blocks-instance-results",
        ],
      },
      title: "Count an Audience (per-output)",
      description:
        "Count an audience and return the PER-OUTPUT record counts — the filter's count, each split output (A/B…), and a suppression's count, which is the records it KEEPS; a suppression's output also carries `dropped` (how many it removed) and `from` (the output it removed them from) — NOT a single number. Runs the audience's TEST workflow in sandbox (no production side effects) and polls to completion: POST activate-workflow-association-test {isSandBox:true} → poll activity/status until Completed → blocks-instance-results, shaped to `counts: [{output, count}]`. Block-and-poll with a bounded budget; a too-large/slow audience returns a CLEAR timeout message rather than hanging. Count the ONE audience the user named — never loop a count over a list of audiences. Returns `{audienceId, status, counts, [raw]}`. WRITE (starts a job).",
      inputSchema: {
        audienceId: z.string().min(1).optional().describe("The RPI ID of the audience to count. Provide this OR audienceName."),
        audienceName: audienceNameSchema,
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
    async ({ audienceId: audienceIdArg, audienceName, timeoutSeconds, clientId, verbose }, extra) => {
      const userToken = extra.authInfo?.token;
      // Resolve the audience FIRST — before any read or write (exact name; 0/>1 → error).
      let audienceId: string;
      try {
        const ref = await resolveAudienceRef(userToken, audienceIdArg, audienceName, clientId, targetUrlOf(extra));
        if ("error" in ref) return writeErrorContent("Error counting audience", new Error(ref.error));
        audienceId = ref.id;
      } catch (error) {
        return writeErrorContent("Error counting audience", error);
      }
      const baseUrl = targetUrlOf(extra);
      try {
        // 1. Start the count — the audience's TEST workflow, ALWAYS sandbox.
        const workflowInfo = await rpiClient.post<WorkflowInfo>(
          userToken,
          "/client/workflows/audiences/activate-workflow-association-test",
          { id: audienceId, isSandBox: true } satisfies SpecBody<"ActivateAudienceTestWorkflowAssociationJsonRequestMessage">,
          { clientId, verbose: true, baseUrl },
        );
        const waID = workflowInfo.workflowAssociationID;
        const waInstanceID = workflowInfo.workflowAssociationInstanceID;
        if (!waID || waInstanceID === undefined || waInstanceID === null) {
          throw new Error(
            `RPI did not return workflow IDs on activation. Response: ${JSON.stringify(workflowInfo)}`,
          );
        }

        // 2. Poll status to completion (ActivityID = waID for audience workflows).
        let finalStatus: AudienceActivityStatus;
        try {
          finalStatus = await pollUntilTerminal<AudienceActivityStatus>(
            () =>
              rpiClient.get<AudienceActivityStatus>(
                userToken,
                "/client/workflows/audiences/activity/status",
                { WorkflowAssociationInstanceID: String(waInstanceID), ActivityID: waID },
                { clientId, verbose: true, baseUrl },
              ),
            {
              intervalMs: 2000,
              timeoutMs: timeoutSeconds * 1000,
              isTerminal: (s) => {
                const v = s.dataflowInternalStatus;
                if (v === "Completed") return "completed";
                if (v === "Failed" || v === "Stopped") return "failed";
                return "pending";
              },
              isNotStarted: (s) => s.dataflowInternalStatus === "NotStarted",
            },
          );
        } catch (pollErr) {
          if (pollErr instanceof PollingTimeoutError)
            return writeErrorContent(
              "Audience count did not finish in time",
              new Error(
                `the audience is too large/slow to count in-line (exceeded ${timeoutSeconds}s). It is still running server-side — re-check shortly, or count a smaller audience.`,
              ),
            );
          if (pollErr instanceof NotStartedError)
            return writeErrorContent(
              "Audience count did not start",
              new Error("the count workflow did not begin within the grace window — try again."),
            );
          if (pollErr instanceof JobFailedError)
            return writeErrorContent("Audience count failed", pollErr);
          throw pollErr;
        }

        // 3. Per-block/per-output results.
        const activityID = finalStatus.activityID || waID;
        const blockResults = await rpiClient.get<WorkflowsBlockInstancesResults>(
          userToken,
          "/client/workflows/audiences/blocks-instance-results",
          { ActivityID: activityID, WorkflowAssociationInstanceID: String(waInstanceID) },
          { clientId, verbose: true, baseUrl },
        );
        let counts: OutputCount[] = shapeAudienceCounts(blockResults);
        try {
          const detail = await rpiClient.get<AudienceDetail>(
            userToken,
            "/client/files/audience",
            { ID: audienceId },
            { clientId, verbose: true, baseUrl },
          );
          counts = withSuppressionDropOff(counts, detail);
        } catch {
          // The counts stand on their own; only the drop-off needs the block tree.
        }
        return jsonContent({
          audienceId,
          status: finalStatus.dataflowInternalStatus ?? "Completed",
          counts,
          ...(verbose ? { raw: blockResults } : {}),
        });
      } catch (error) {
        return writeErrorContent("Error counting audience", error);
      }
    },
  );

  registerTool(
    "create_entire_audience",
    {
      _meta: {
        endpoints: [
          "/client/files/audience",
          "/client/files/audience/metadata",
          "/client/files/audience/add-filter",
        ],
      },
      title: "Create Audience with a filter (one-shot)",
      description:
        "Create an audience AND add one filter block referencing a selection rule, in a single call. Resolves the parent folder (parentFolderID OR parentFolderName), the audience definition (audienceDefinitionNameOrID — NAME or GUID), and the selection rule (selectionRuleId OR selectionRuleName) internally, then POSTs the audience and PATCHes the filter. If the definition has REQUIRED metadata with no default, supply `metadata` ([{name,value}]); if a required field is unset the tool returns `{needsMetadata, audienceId, audienceCreated:true}` — the audience shell is created but no filter is added yet, so collect the values from the user and call add_audience_filter with the returned audienceId. NEVER guesses a value. On success returns `{audienceId, name, statusCode, selectionRuleId, filterName, filterReferencesSelectionRule, appliedMetadata}` — `audienceId` is the id after the filter was added (adding a filter reassigns it); pass verbose:true to also include the full read-back of the persisted audience. WRITE.",
      inputSchema: {
        name: z.string().min(1).describe("Name for the new audience"),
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
            "Parent folder NAME or PATH (alt to parentFolderID), resolved internally — exact case-insensitive; nested uses '\\\\' or '/' (e.g. \"Parent\\\\Child\"). Errors on 0 or >1 matches.",
          ),
        audienceDefinitionNameOrID: z
          .string()
          .min(1)
          .describe("Audience definition — the NAME or its GUID (see list_audience_definitions)."),
        selectionRuleId: z
          .string()
          .min(1)
          .optional()
          .describe("GUID of the selection rule to reference. Provide this OR selectionRuleName."),
        selectionRuleName: z
          .string()
          .min(1)
          .optional()
          .describe("NAME of the selection rule (alt to selectionRuleId), resolved internally — errors on 0 or >1."),
        filterName: z
          .string()
          .min(1)
          .optional()
          .describe("Optional name for the filter block (default \"Filter N\"). Must not match any block or output name already in the audience."),
        metadata: z
          .array(
            z.object({
              name: z.string().min(1).describe("Required metadata field label, e.g. \"Campaign Code\""),
              value: z.string().describe("Value to set for this metadata field"),
            }),
          )
          .optional()
          .describe(
            "Values for the definition's REQUIRED metadata fields (no default), matched by name. Omit and the tool tells you which fields to collect — never guess.",
          ),
        deduplicationRule: z
          .enum([
            "NoDeduplication",
            "Random",
            "AscendingPriorityField",
            "DescendingPriorityField",
          ])
          .optional()
          .describe("Optional dedup rule; RPI defaults to Random when omitted."),
        resolutionKeyOverrideID: z
          .string()
          .min(1)
          .optional()
          .describe("Optional resolution-key override GUID; omit to inherit the definition's key."),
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
      {
        name,
        description,
        parentFolderID,
        parentFolderName,
        audienceDefinitionNameOrID,
        selectionRuleId,
        selectionRuleName,
        filterName,
        metadata,
        deduplicationRule,
        resolutionKeyOverrideID,
        clientId,
        verbose,
      },
      extra,
    ) => {
      const userToken = extra.authInfo?.token;
      try {
        const baseUrl = targetUrlOf(extra);
        const folder = await resolveParentFolder(
          rpiClient,
          userToken,
          parentFolderID,
          parentFolderName,
          clientId,
          baseUrl,
        );
        if ("error" in folder)
          return writeErrorContent("Error creating entire audience", new Error(folder.error));
        const sr = await resolveSrId(userToken, selectionRuleId, selectionRuleName, clientId, baseUrl);
        if ("error" in sr)
          return writeErrorContent("Error creating entire audience", new Error(sr.error));

        const createBody: components["schemas"]["AudiencePostJsonRequestMessage"] = {
          name,
          ...(description ? { description } : {}),
          parentFolderID: folder.id,
          audienceDefinitionNameOrID,
          ...(deduplicationRule ? { deduplicationRule } : {}),
          ...(resolutionKeyOverrideID ? { resolutionKeyOverrideID } : {}),
          $jsonTypeID: AUDIENCE_POST_TYPE_ID,
          $jsonType: "AudiencePostJsonRequestMessage",
        };
        const createResp = await rpiClient.post<JsonResponseMessage>(
          userToken,
          "/client/files/audience",
          createBody,
          { clientId, baseUrl, signal: AbortSignal.timeout(AUDIENCE_WRITE_TIMEOUT_MS) },
        );
        const created = assertAudienceWrite("create_entire_audience", createResp);
        if (!created.id)
          throw new Error("create_entire_audience: RPI returned OK but no audience id");
        const audienceId = created.id;

        // A fresh shell has no blocks, so the default is "Filter 1" and nothing can clash.
        const fname = filterName?.trim() || defaultBlockName(undefined, "Filter", new Map());
        const r = await addFilterToAudience(
          userToken,
          { audienceId, filterName: fname, selectionRuleId: sr.id, metadata },
          clientId,
          baseUrl,
        );
        if ("needsMetadata" in r)
          return needsMetadataContent(audienceId, r.needsMetadata, {
            audienceCreated: true,
            note: "The audience shell was created but its required metadata is unset, so no filter was added. Collect the values from the user, then call add_audience_filter with this audienceId and metadata. Never guess.",
          });

        // add-filter REASSIGNS the audience id — thread the new one into the
        // read-back and the result (the create id still resolves, but isn't canonical).
        const finalAudienceId = r.resp.id ?? audienceId;
        // Structural read-back (the A0 oracle): re-read the persisted audience and
        // confirm the filter block references the resolved selection rule id.
        const readBack = await rpiClient.get<AudienceDetail>(
          userToken,
          "/client/files/audience",
          { ID: finalAudienceId },
          { clientId, baseUrl, signal: AbortSignal.timeout(30_000) },
        );
        const filterReferencesSelectionRule = JSON.stringify(readBack ?? {})
          .toLowerCase()
          .includes(sr.id.toLowerCase());
        return jsonContent({
          audienceId: finalAudienceId,
          name,
          statusCode: r.resp.statusCode ?? "OK",
          selectionRuleId: sr.id,
          filterName: fname,
          filterReferencesSelectionRule,
          appliedMetadata: r.overrides.map((o) => ({ name: o.parameterName })),
          ...(verbose ? { readBack } : {}),
        });
      } catch (error) {
        return writeErrorContent("Error creating entire audience", error);
      }
    },
  );

  registerTool(
    "delete_audience",
    {
      _meta: { endpoints: ["/client/files/audience"] },
      title: "Delete Audience",
      description:
        "Delete an audience by its RPI ID via DELETE /client/files/audience. Slow server-side; RPI completes the delete even if the client wait elapses, so this fires the delete then verifies removal by read-back and returns `{deleted, id, confirmed}` reflecting the TRUE state (`alreadyGone:true` if it was already gone; `status:\"still_present\"` with the next step if RPI has not deleted it by the end of the tool's time — RPI never deletes an audience another file uses, and may not say so). Idempotent. Note: a referenced selection rule cannot be deleted while an audience filter references it, and a non-empty folder cannot be deleted — delete order is audience → rule → folder. WRITE / DESTRUCTIVE.",
      inputSchema: {
        audienceId: z.string().min(1).optional().describe("The RPI ID of the audience to delete. Provide this OR audienceName."),
        audienceName: audienceNameSchema,
        clientId: clientIdSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ audienceId: audienceIdArg, audienceName, clientId }, extra) => {
      const deadline = deleteDeadline(Date.now());
      const userToken = extra.authInfo?.token;
      // Resolve the audience FIRST — before any read or write (exact name; 0/>1 → error).
      let audienceId: string;
      try {
        const ref = await resolveAudienceRef(userToken, audienceIdArg, audienceName, clientId, targetUrlOf(extra));
        if ("error" in ref) return writeErrorContent("Error deleting audience", new Error(ref.error));
        audienceId = ref.id;
      } catch (error) {
        return writeErrorContent("Error deleting audience", error);
      }
      const baseUrl = targetUrlOf(extra);
      let deleteReturned = false;
      try {
        await rpiClient.delete(
          userToken,
          "/client/files/audience",
          { ID: audienceId },
          { clientId, baseUrl, signal: AbortSignal.timeout(deleteCallTimeoutMs(AUDIENCE_DELETE_TIMEOUT_MS, deadline)) },
        );
        deleteReturned = true;
      } catch (error) {
        // RPI answers 409 both for an audience that is already gone and for a delete
        // it refuses (the audience has dependent files): one read-back tells them apart.
        if (error instanceof RpiApiError && error.status === 409) {
          if ((await verifyAudienceGone(userToken, audienceId, clientId, baseUrl, deadline, 1)) === "gone")
            return jsonContent({
              deleted: true,
              id: audienceId,
              alreadyGone: true,
              confirmed: true,
            });
          return writeErrorContent(
            "Error deleting audience",
            new Error(
              "RPI refused the delete (409 Conflict) and the audience still exists — another file depends on it (e.g. an interaction that uses it); delete that first",
            ),
          );
        }
        // Not allowed (401/403): RPI's answer is final — nothing to verify.
        if (error instanceof RpiApiError && (error.status === 401 || error.status === 403)) {
          return writeErrorContent("Error deleting audience", error);
        }
        // Timeout/abort or transient: verify the true state by read-back.
      }

      const state = await verifyAudienceGone(userToken, audienceId, clientId, baseUrl, deadline);
      if (state === "unknown") {
        // No read-back could read the audience: its state is unknown — never reported as present or deleting.
        return writeErrorContent(
          "Error deleting audience",
          new Error(
            `the delete ${deleteReturned ? "returned" : "did not complete"} and no check afterwards could read the audience, so whether it was deleted is unknown. Check with get_audience_by_id.`,
          ),
        );
      }
      if (state === "gone") {
        return jsonContent({
          deleted: true,
          id: audienceId,
          confirmed: true,
          ...(deleteReturned
            ? {}
            : { note: "delete completed server-side after the client wait" }),
        });
      }
      if (deleteReturned) {
        return jsonContent({
          deleted: false,
          id: audienceId,
          confirmed: false,
          status: "unconfirmed",
          note: "delete call returned but the audience still reads back — re-check with get shortly",
        });
      }
      // Still there and RPI never answered: still deleting (live: gone minutes later),
      // or refused without saying so. The note names both, never "did not delete".
      return jsonContent({
        deleted: false,
        id: audienceId,
        confirmed: false,
        status: "still_present",
        note:
          "RPI did not confirm the delete in time. It may still be finishing, or an interaction uses the audience. Check again in a minute with get_audience_by_id; if it's still there, remove it from that interaction first, then delete again.",
      });
    },
  );
}

// Re-export for potential use elsewhere (tests, lifting to shared config helper)
export {
  filterByNameContains,
  filterByNameExact,
  findByIdExact,
  findByNameExact,
  paginate,
  // pure edit-targeting helpers — exported for direct unit tests
  blockKind,
  blockDescendants,
  resolveAudienceBlock,
  mapAndValidateSplits,
  // output-aware attach point
  openOutputs,
  resolveAttachPoint,
  // audience-wide unique names
  audienceNamesInUse,
  defaultBlockName,
  checkNamesFree,
};

// Silence unused warning when `AudienceDefinition` type is inlined.
export type { AudienceDefinition };
