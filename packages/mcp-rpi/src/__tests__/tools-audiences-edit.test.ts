/**
 * Unit tests for the audience EDIT verbs: block targeting, remove
 * (cascade preview + confirm gate), suppression Add/Remove, one split output,
 * and replace-the-filter-when-leaf. Every tool must report `applied` from the
 * READ-BACK, never from the status code, and must reject bad edits before any
 * write reaches RPI.
 */
import { describe, it, expect, afterEach, mock } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RPIApiClient } from "../client/rpi-api.js";
import { RPIAuthService } from "../client/rpi-auth.js";
import {
  registerAudienceTools,
  blockKind,
  blockDescendants,
  resolveAudienceBlock,
} from "../tools/audiences.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
type Call = { method: string; url: string; body: string };
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

/** Stub fetch. `audience(id)` returns the detail for a GET /files/audience?ID=id. */
function stub(opts: {
  audience: (url: string) => unknown;
  metadata?: unknown;
  patch?: (url: string, body: any) => Response;
  rules?: Record<string, string>; // rule name → id for search-file-infos
  ruleReads?: Record<string, string>; // a rule id read by GET → the current id RPI answers with
}) {
  const calls: Call[] = [];
  globalThis.fetch = mock(async (url: any, init?: RequestInit) => {
    const u = url.toString();
    const m = init?.method ?? "GET";
    const b = (init?.body as string) ?? "";
    calls.push({ method: m, url: u, body: b });
    if (u.includes("/file-system/search-file-infos")) {
      const hit = Object.entries(opts.rules ?? {}).find(([n]) => b.includes(n));
      return json({ results: hit ? [{ id: hit[1], name: hit[0], typeName: "Selection Rule" }] : [] });
    }
    if (u.includes("/files/audience/metadata")) return json(opts.metadata ?? { items: [] });
    if (u.includes("/files/standard-selection-rule") && m === "GET") {
      const id = new URL(u).searchParams.get("ID") ?? "";
      return json(opts.ruleReads?.[id] ? { id: opts.ruleReads[id] } : {});
    }
    if (m === "PATCH") return opts.patch ? opts.patch(u, JSON.parse(b)) : json({ statusCode: "OK", id: "aud-NEW" });
    if (u.includes("/files/audience") && m === "GET") return json(opts.audience(u));
    return json({});
  }) as any;
  return calls;
}

function harness() {
  const server = new McpServer({ name: "t", version: "0" });
  const auth = new RPIAuthService("https://rpi.example.com", "id", "secret", "p", "pp");
  registerAudienceTools(server, new RPIApiClient("https://rpi.example.com", auth, "tenant"));
  return server;
}
async function call(server: McpServer, name: string, args: Record<string, unknown>) {
  const h = (server.server as any)._requestHandlers.get("tools/call");
  const res = await h(
    { method: "tools/call", params: { name, arguments: args } },
    { signal: new AbortController().signal, sendRequest: () => Promise.resolve({}), authInfo: { token: "t", clientId: "c", scopes: [] } },
  );
  return { res, body: res.isError ? null : JSON.parse(res.content[0].text), text: res.content[0].text as string };
}
const patches = (calls: Call[], path?: string) =>
  calls.filter((c) => c.method === "PATCH" && (!path || c.url.includes(path)));

// Fixture: Filter(Females) → Suppression(Males) → Split(A 50% / B 50%)
const split = (defs = [{ name: "A", value: 50, percentVolume: "Percent" }, { name: "B", value: 50, percentVolume: "Percent" }]) => ({
  id: "sp1", name: "Split", blockInput: { outputID: "os" },
  outputs: defs.map((d, i) => ({ outputID: `o${d.name}`, sampleName: d.name, order: i + 1 })),
  splitDefinitions: defs.map((d) => ({ ...d, selectionRule: null })), children: [],
});
const supp = (rules: Array<[string, string]> = [["ruleM", "Males"]], children: unknown[] = [split()]) => ({
  id: "s1", name: "Suppression", blockInput: { outputID: "of" }, outputs: [{ outputID: "os", sampleName: "Suppression" }],
  suppressions: rules.map(([id, name]) => ({ suppressionRule: { id, name } })), children,
});
const filter = (children: unknown[] = [supp()], ruleId = "ruleF") => ({
  id: "f1", name: "Filter", blockInput: null, filterID: ruleId, filters: [], isMultiRuleBlock: false,
  outputs: [{ outputID: "of", sampleName: "Filter" }], children,
});
const aud = (id: string, root: unknown) => ({ id, initialProcessBlocks: root ? [root] : [] });

describe("block targeting (pure)", () => {
  const d = aud("a", filter());
  it("detects block kind from fields", () => {
    const f = d.initialProcessBlocks[0] as any;
    expect(blockKind(f)).toBe("filter");
    expect(blockKind(f.children[0])).toBe("suppression");
    expect(blockKind(f.children[0].children[0])).toBe("split");
  });
  it("resolves by type, output name, and referenced rule", () => {
    expect((resolveAudienceBlock(d, { type: "filter" }) as any).block.id).toBe("f1");
    expect((resolveAudienceBlock(d, { type: "split", outputName: "a" }) as any).block.id).toBe("sp1");
    expect((resolveAudienceBlock(d, { type: "suppression", ruleId: "RULEM" }) as any).block.id).toBe("s1");
  });
  it("0 matches → error listing what exists; wrong rule for the type → error", () => {
    const r = resolveAudienceBlock(d, { type: "split", outputName: "Z" }) as any;
    expect(r.error).toContain("no split with output \"Z\" block found");
    expect(r.error).toContain('suppression "Suppression"');
    expect("error" in resolveAudienceBlock(d, { type: "suppression", ruleId: "ruleF" })).toBe(true);
  });
  it(">1 matches → ambiguous, never a silent pick", () => {
    const two = aud("a", filter([supp([["ruleM", "Males"]], [{ ...supp([["ruleX", "X"]], []), id: "s2", name: "Other" }])]));
    const r = resolveAudienceBlock(two, { type: "suppression" }) as any;
    expect(r.error).toContain("ambiguous: 2 suppression blocks match");
    expect((resolveAudienceBlock(two, { type: "suppression", name: "other" }) as any).block.id).toBe("s2");
  });
  it("descendants = the whole subtree", () => {
    const f = d.initialProcessBlocks[0] as any;
    expect(blockDescendants(f).map((b) => b.id)).toEqual(["s1", "sp1"]);
    expect(blockDescendants(f.children[0].children[0])).toEqual([]);
  });
});

describe("remove_audience_block", () => {
  it("leaf → removes directly; applied from read-back", async () => {
    const calls = stub({ audience: (u) => (u.includes("aud-NEW") ? aud("aud-NEW", filter([supp(undefined, [])])) : aud("a", filter())) });
    const { body } = await call(harness(), "remove_audience_block", { audienceId: "a", blockType: "split", outputName: "A" });
    expect(JSON.parse(patches(calls, "remove-block")[0].body)).toEqual({ id: "a", blockID: "sp1" });
    expect(body.applied).toBe(true);
    expect(body.audienceId).toBe("aud-NEW");
  });
  it("non-leaf without a token → preview + confirmToken, NOTHING removed", async () => {
    const calls = stub({ audience: () => aud("a", filter()) });
    const { body } = await call(harness(), "remove_audience_block", { audienceId: "a", blockType: "suppression" });
    expect(body.requiresConfirmation).toBe(true);
    expect(body.preview.block).toEqual({ type: "suppression", name: "Suppression" });
    expect(body.preview.descendants).toEqual([{ type: "split", name: "Split", outputs: ["A", "B"] }]);
    expect(body.confirmToken).toMatch(/^[0-9a-f]{16}$/);
    expect(patches(calls)).toHaveLength(0);
  });
  it("same target → same token (deterministic)", async () => {
    stub({ audience: () => aud("a", filter()) });
    const a = await call(harness(), "remove_audience_block", { audienceId: "a", blockType: "suppression" });
    const b = await call(harness(), "remove_audience_block", { audienceId: "a", blockType: "suppression" });
    expect(a.body.confirmToken).toBe(b.body.confirmToken);
  });
  it("second call WITH the preview's token → removes block + subtree", async () => {
    stub({ audience: () => aud("a", filter()) });
    const { body: pv } = await call(harness(), "remove_audience_block", { audienceId: "a", blockType: "suppression" });
    const calls = stub({ audience: (u) => (u.includes("aud-NEW") ? aud("aud-NEW", filter([])) : aud("a", filter())) });
    const { body } = await call(harness(), "remove_audience_block", { audienceId: "a", blockType: "suppression", confirmToken: pv.confirmToken });
    expect(patches(calls, "remove-block")).toHaveLength(1);
    expect(body.applied).toBe(true);
  });
  it("stale token (subtree changed since the preview) → re-preview, NOTHING removed", async () => {
    stub({ audience: () => aud("a", filter()) });
    const { body: pv } = await call(harness(), "remove_audience_block", { audienceId: "a", blockType: "suppression" });
    const grown = aud("a", filter([supp(undefined, [split(), { ...split(), id: "sp2", name: "Split 2" }])]));
    const calls = stub({ audience: () => grown });
    const { body } = await call(harness(), "remove_audience_block", { audienceId: "a", blockType: "suppression", confirmToken: pv.confirmToken });
    expect(body.requiresConfirmation).toBe(true);
    expect(body.staleToken).toBe(true);
    expect(body.confirmToken).not.toBe(pv.confirmToken);
    expect(patches(calls)).toHaveLength(0);
  });
  it("a made-up token is refused, NOTHING removed", async () => {
    const calls = stub({ audience: () => aud("a", filter()) });
    const { body } = await call(harness(), "remove_audience_block", { audienceId: "a", blockType: "suppression", confirmToken: "yes" });
    expect(body.requiresConfirmation).toBe(true);
    expect(patches(calls)).toHaveLength(0);
  });
  it("200 but the block is still there → applied:false, reported plainly", async () => {
    stub({ audience: () => aud("a", filter()) }); // read-back unchanged
    const { body } = await call(harness(), "remove_audience_block", { audienceId: "a", blockType: "split" });
    expect(body.applied).toBe(false);
    expect(body.note).toContain("NOT removed");
  });
});

describe("edit_audience_suppressions", () => {
  const rules = { Females: "ruleF", Males: "ruleM" };
  it("Add → configure-suppressions Add; applied when the read-back list matches", async () => {
    const calls = stub({ rules, audience: (u) => aud("x", filter([u.includes("aud-NEW") ? supp([["ruleM", "Males"], ["ruleF", "Females"]]) : supp()])) });
    const { body } = await call(harness(), "edit_audience_suppressions", { audienceId: "x", changes: [{ operation: "Add", selectionRuleName: "Females" }] });
    const sent = JSON.parse(patches(calls, "configure-suppressions")[0].body);
    expect(sent).toEqual({ id: "x", suppressionBlockID: "s1", suppressions: [{ name: "Females", patchOperation: "Add", selectionRuleID: "ruleF" }] });
    expect(body.applied).toBe(true);
    expect(body.suppressedRules).toEqual(["Males", "Females"]);
  });
  it("Remove by an EARLIER rule id (RPI re-ids a rule on every save) → matches the block's current id, Remove sent for it", async () => {
    const calls = stub({
      rules,
      ruleReads: { "ruleF-v1": "ruleF" },
      audience: (u) => aud("x", filter([u.includes("aud-NEW") ? supp([["ruleM", "Males"]]) : supp([["ruleM", "Males"], ["ruleF", "Females"]])])),
    });
    const { res, text } = await call(harness(), "edit_audience_suppressions", { audienceId: "x", changes: [{ operation: "Remove", selectionRuleId: "ruleF-v1" }] });
    expect(res.isError ? text : "ok").toBe("ok");
    const sent = JSON.parse(patches(calls, "configure-suppressions")[0].body);
    expect(sent.suppressions).toEqual([{ name: "Females", patchOperation: "Remove", selectionRuleID: "ruleF" }]);
  });
  it("Remove a rule that is NOT suppressed → clear error, no call", async () => {
    const calls = stub({ rules, audience: () => aud("a", filter()) });
    const { res, text } = await call(harness(), "edit_audience_suppressions", { audienceId: "a", changes: [{ operation: "Remove", selectionRuleName: "Females" }] });
    expect(res.isError).toBe(true);
    expect(text).toContain("is not in this suppression block");
    expect(patches(calls)).toHaveLength(0);
  });
  it("Remove the LAST rule → refused (use remove_audience_block), no call", async () => {
    const calls = stub({ rules, audience: () => aud("a", filter()) });
    const { text } = await call(harness(), "edit_audience_suppressions", { audienceId: "a", changes: [{ operation: "Remove", selectionRuleName: "Males" }] });
    expect(text).toContain("no rules");
    expect(patches(calls)).toHaveLength(0);
  });
  it("Add a rule already suppressed → refused, no call", async () => {
    const calls = stub({ rules, audience: () => aud("a", filter()) });
    const { text } = await call(harness(), "edit_audience_suppressions", { audienceId: "a", changes: [{ operation: "Add", selectionRuleName: "Males" }] });
    expect(text).toContain("already suppressed");
    expect(patches(calls)).toHaveLength(0);
  });
});

describe("update_audience_split_output", () => {
  const tree = (defs?: any) => aud("x", filter([supp(undefined, [split(defs)])]));
  it("A 50→40 → update-output on A's outputID; applied from the read-back def", async () => {
    const calls = stub({ audience: (u) => (u.includes("aud-NEW") ? tree([{ name: "A", value: 40, percentVolume: "Percent" }, { name: "B", value: 50, percentVolume: "Percent" }]) : tree()) });
    const { body } = await call(harness(), "update_audience_split_output", { audienceId: "a", outputName: "A", percent: 40 });
    const sent = JSON.parse(patches(calls, "configure-split/update-output")[0].body);
    expect(sent.outputID).toBe("oA");
    expect(sent.splitBlockID).toBe("sp1");
    expect(sent.splitDefinition).toMatchObject({ name: "A", value: 40, percentVolume: "Percent" });
    expect(body.applied).toBe(true);
  });
  it("A 50→70 (sum 120) → rejected BEFORE any call", async () => {
    const calls = stub({ audience: () => tree() });
    const { res, text } = await call(harness(), "update_audience_split_output", { audienceId: "a", outputName: "A", percent: 70 });
    expect(res.isError).toBe(true);
    expect(text).toContain("exceeds 100%");
    expect(patches(calls)).toHaveLength(0);
  });
  it("resulting set with the rest output not last → rejected, no call", async () => {
    const calls = stub({ audience: () => tree([{ name: "Rest", value: null, percentVolume: "Volume" }, { name: "B", value: 50, percentVolume: "Percent" }]) });
    const { text } = await call(harness(), "update_audience_split_output", { audienceId: "a", outputName: "B", percent: 30 });
    expect(text).toContain("must be the last split");
    expect(patches(calls)).toHaveLength(0);
  });
  it("percent AND volume together → rejected", async () => {
    stub({ audience: () => tree() });
    const { text } = await call(harness(), "update_audience_split_output", { audienceId: "a", outputName: "A", percent: 10, volume: 5 });
    expect(text).toContain("set percent OR volume, not both");
  });
  it("no percent, no volume, no newName → nothing to change, no call", async () => {
    const calls = stub({ audience: () => tree() });
    const { text } = await call(harness(), "update_audience_split_output", { audienceId: "a", outputName: "A" });
    expect(text).toContain("nothing to change");
    expect(patches(calls)).toHaveLength(0);
  });

  // Rename (newName) — same trusted update-output endpoint; the output keeps its id.
  const renamedTree = (name: string) => {
    const t = tree([{ name: "A", value: 50, percentVolume: "Percent" }, { name, value: 50, percentVolume: "Percent" }]) as any;
    const sp = t.initialProcessBlocks[0].children[0].children[0];
    sp.outputs = [{ outputID: "oA", sampleName: "A" }, { outputID: "oB", sampleName: name }]; // same outputID for B
    return t;
  };
  it("rename B → Beta: sends the new name on B's outputID, keeps the value/type; applied = same output id, new name", async () => {
    const calls = stub({ audience: (u) => (u.includes("aud-NEW") ? renamedTree("Beta") : tree()) });
    const { body } = await call(harness(), "update_audience_split_output", { audienceId: "a", outputName: "B", newName: "Beta" });
    const sent = JSON.parse(patches(calls, "configure-split/update-output")[0].body);
    expect(sent.outputID).toBe("oB");
    expect(sent.splitDefinition).toMatchObject({ name: "Beta", value: 50, percentVolume: "Percent" });
    expect(body).toMatchObject({ applied: true, output: "Beta", renamedFrom: "B", audienceId: "aud-NEW" });
  });
  it("rename that the read-back doesn't show on that output id → applied:false", async () => {
    stub({ audience: () => tree() }); // read-back still shows B
    const { body } = await call(harness(), "update_audience_split_output", { audienceId: "a", outputName: "B", newName: "Beta" });
    expect(body.applied).toBe(false);
  });
  for (const [taken, owner] of [
    ["a", 'SIBLING'], // a sibling output of the same split — caught by the split-set rule
    [" Filter ", 'filter block "Filter"'],
    ["SUPPRESSION", 'suppression block "Suppression"'],
  ] as const)
    it(`rename to a taken name (${JSON.stringify(taken)}) → rejected before any call`, async () => {
      const calls = stub({ audience: () => tree() });
      const { res, text } = await call(harness(), "update_audience_split_output", { audienceId: "a", outputName: "B", newName: taken });
      expect(res.isError).toBe(true);
      expect(text).toContain(owner === "SIBLING" ? 'duplicate split name "a"' : `is already used by the ${owner}`);
      expect(patches(calls)).toHaveLength(0);
    });
  it("rename to its own name in a different case is allowed (its own name doesn't count)", async () => {
    const calls = stub({ audience: (u) => (u.includes("aud-NEW") ? renamedTree("b") : tree()) });
    const { body } = await call(harness(), "update_audience_split_output", { audienceId: "a", outputName: "B", newName: "b" });
    expect(patches(calls, "configure-split/update-output")).toHaveLength(1);
    expect(body.applied).toBe(true);
  });

  // Percent ↔ volume on the same tool (no new surface).
  it("percent → volume: B 50% → 1000 rows sends Volume; applied from the read-back", async () => {
    const vol = [{ name: "A", value: 50, percentVolume: "Percent" }, { name: "B", value: 1000, percentVolume: "Volume" }];
    const calls = stub({ audience: (u) => (u.includes("aud-NEW") ? tree(vol) : tree()) });
    const { body } = await call(harness(), "update_audience_split_output", { audienceId: "a", outputName: "B", volume: 1000 });
    expect(JSON.parse(patches(calls, "configure-split/update-output")[0].body).splitDefinition).toMatchObject({ name: "B", value: 1000, percentVolume: "Volume" });
    expect(body.applied).toBe(true);
  });
  it("volume → percent: B 1000 rows → 30% sends Percent; applied from the read-back", async () => {
    const vol = [{ name: "A", value: 50, percentVolume: "Percent" }, { name: "B", value: 1000, percentVolume: "Volume" }];
    const pct = [{ name: "A", value: 50, percentVolume: "Percent" }, { name: "B", value: 30, percentVolume: "Percent" }];
    const calls = stub({ audience: (u) => (u.includes("aud-NEW") ? tree(pct) : tree(vol)) });
    const { body } = await call(harness(), "update_audience_split_output", { audienceId: "a", outputName: "B", percent: 30 });
    expect(JSON.parse(patches(calls, "configure-split/update-output")[0].body).splitDefinition).toMatchObject({ name: "B", value: 30, percentVolume: "Percent" });
    expect(body.applied).toBe(true);
  });
  it("volume → percent that would overflow 100% → rejected before any call", async () => {
    const vol = [{ name: "A", value: 80, percentVolume: "Percent" }, { name: "B", value: 1000, percentVolume: "Volume" }];
    const calls = stub({ audience: () => tree(vol) });
    const { text } = await call(harness(), "update_audience_split_output", { audienceId: "a", outputName: "B", percent: 30 });
    expect(text).toContain("exceeds 100%");
    expect(patches(calls)).toHaveLength(0);
  });
});

describe("replace_audience_filter", () => {
  const rules = { "Males": "ruleM" };
  const need = { items: [{ id: "mi1", name: "Campaign Code", isRequired: true, value: "", defaultValue: "" }] };
  it("leaf filter → metadata first, then remove + add-filter; applied = one filter on the new rule", async () => {
    const calls = stub({
      rules, metadata: need,
      audience: (u) => (u.includes("aud-2") ? aud("aud-2", { ...filter([], "ruleM"), id: "f2" }) : aud("a", filter([]))),
      patch: (u) => (u.includes("remove-block") ? json({ statusCode: "OK", id: "aud-1" }) : json({ statusCode: "OK", id: "aud-2" })),
    });
    const { body } = await call(harness(), "replace_audience_filter", {
      audienceId: "a", selectionRuleName: "Males", metadata: [{ name: "Campaign Code", value: "X" }],
    });
    const p = patches(calls);
    expect(p.map((c) => c.url.split("/audience/")[1])).toEqual(["remove-block", "add-filter"]);
    const add = JSON.parse(p[1].body);
    expect(add).toMatchObject({ id: "aud-1", name: "Filter", selectionRuleID: "ruleM" });
    expect(add.metaItemOverrides[0]).toMatchObject({ parameterName: "Campaign Code", parameterValue: "X" });
    expect(body.applied).toBe(true);
    expect(body.audienceId).toBe("aud-2");
  });
  it("filter WITH children → refused with the chain listed; nothing changed", async () => {
    const calls = stub({ rules, audience: () => aud("a", filter()) });
    const { res, text } = await call(harness(), "replace_audience_filter", { audienceId: "a", selectionRuleName: "Males" });
    expect(res.isError).toBe(true);
    expect(text).toContain('suppression "Suppression"');
    expect(text).toContain("Nothing was changed");
    expect(patches(calls)).toHaveLength(0);
  });
  it("required metadata missing → needsMetadata BEFORE removal (never strands the audience)", async () => {
    const calls = stub({ rules, metadata: need, audience: () => aud("a", filter([])) });
    const { body } = await call(harness(), "replace_audience_filter", { audienceId: "a", selectionRuleName: "Males" });
    expect(body.needsMetadata).toBe(true);
    expect(patches(calls)).toHaveLength(0);
  });
});

describe("add_audience_suppression — existing-suppression guard (9.8)", () => {
  const rules = { Females: "ruleF" };
  it("audience already has a suppression → refuses and points to edit_audience_suppressions; no call", async () => {
    const calls = stub({ rules, audience: () => aud("a", filter([supp(undefined, [])])) });
    const { res, text } = await call(harness(), "add_audience_suppression", {
      audienceId: "a", suppressions: [{ selectionRuleName: "Females" }],
    });
    expect(res.isError).toBe(true);
    expect(text).toContain("already has a suppression block");
    expect(text).toContain("edit_audience_suppressions");
    expect(patches(calls)).toHaveLength(0);
  });
  it("addAsNewBlock:true → proceeds to add a second block under the terminal", async () => {
    const calls = stub({ rules, audience: () => aud("a", filter([supp(undefined, [])])) });
    await call(harness(), "add_audience_suppression", {
      audienceId: "a", suppressions: [{ selectionRuleName: "Females" }], addAsNewBlock: true,
    });
    const p = patches(calls, "add-suppression");
    expect(p).toHaveLength(1);
    expect(JSON.parse(p[0].body).parentBlockID).toBe("s1"); // terminal = existing suppression
  });
});

describe("replace_audience_filter — compensating restore (9.9)", () => {
  const rules = { Males: "ruleM" };
  const need = { items: [{ id: "mi1", name: "Campaign Code", isRequired: true, value: "", defaultValue: "" }] };
  const route = (restoreOk: boolean) => (u: string, body: any) => {
    if (u.includes("remove-block")) return json({ statusCode: "OK", id: "aud-1" });
    if (u.includes("add-filter") && body.selectionRuleID === "ruleM") return json({ message: "Conflict" }, 409); // new rule fails
    if (u.includes("add-filter") && body.selectionRuleID === "ruleF")
      return restoreOk ? json({ statusCode: "OK", id: "aud-2" }) : json({ message: "Conflict" }, 409);
    return json({ statusCode: "OK" });
  };
  it("new filter fails after the remove → original rule re-added; restored:true, applied:false", async () => {
    const calls = stub({
      rules, metadata: need, patch: route(true),
      audience: (u) => (u.includes("aud-2") ? aud("aud-2", { ...filter([], "ruleF"), id: "f9" }) : aud("a", filter([]))),
    });
    const { body } = await call(harness(), "replace_audience_filter", {
      audienceId: "a", selectionRuleName: "Males", metadata: [{ name: "Campaign Code", value: "X" }],
    });
    const adds = patches(calls, "add-filter").map((c) => JSON.parse(c.body));
    expect(adds.map((b) => b.selectionRuleID)).toEqual(["ruleM", "ruleF"]);
    expect(adds[1]).toMatchObject({ id: "aud-1", name: "Filter" });
    expect(adds[1].metaItemOverrides[0]).toMatchObject({ parameterName: "Campaign Code", parameterValue: "X" });
    expect(body).toMatchObject({ applied: false, restored: true, audienceId: "aud-2" });
    expect(body.state).toContain("unchanged");
  });
  it("restore ALSO fails → restored:false and the no-filter state reported plainly", async () => {
    stub({ rules, metadata: need, patch: route(false), audience: () => aud("a", filter([])) });
    const { body } = await call(harness(), "replace_audience_filter", {
      audienceId: "a", selectionRuleName: "Males", metadata: [{ name: "Campaign Code", value: "X" }],
    });
    expect(body).toMatchObject({ applied: false, restored: false, audienceId: "aud-1" });
    expect(body.state).toContain("NO FILTER");
  });
});

describe("add-filter id threading (9.9)", () => {
  it("add_audience_filter returns the REASSIGNED audience id", async () => {
    stub({
      audience: () => ({}),
      metadata: { items: [] },
      patch: () => json({ statusCode: "OK", id: "aud-after" }),
    });
    const { body } = await call(harness(), "add_audience_filter", { audienceId: "aud-before", selectionRuleId: "sr-1" });
    expect(body.audienceId).toBe("aud-after");
  });
  it("create_entire_audience reads back and returns the id AFTER the filter was added", async () => {
    const calls: Call[] = [];
    globalThis.fetch = mock(async (url: any, init?: RequestInit) => {
      const u = url.toString(); const m = init?.method ?? "GET";
      calls.push({ method: m, url: u, body: (init?.body as string) ?? "" });
      if (u.includes("/file-system/folder/by-fullpath")) return json({ id: "folder" });
      if (u.includes("/files/audience/metadata")) return json({ items: [] });
      if (u.includes("/files/audience/add-filter")) return json({ statusCode: "OK", id: "aud-after" });
      if (u.includes("/files/audience") && m === "POST") return json({ statusCode: "OK", id: "aud-created" });
      if (u.includes("/files/audience") && m === "GET") return json({ id: "aud-after", initialProcessBlocks: [{ id: "f", filterID: "sr-1", outputs: [] }] });
      return json({});
    }) as any;
    const { body } = await call(harness(), "create_entire_audience", {
      name: "N", parentFolderName: "F", audienceDefinitionNameOrID: "D", selectionRuleId: "sr-1",
    });
    expect(body.audienceId).toBe("aud-after");
    const readBack = calls.filter((c) => c.method === "GET" && c.url.includes("/files/audience?") );
    expect(readBack.some((c) => c.url.includes("aud-after"))).toBe(true);
  });
});

describe("cascade consent rule is identical in the tool description and preview (9.9)", () => {
  const RULE = "the original request to remove the top block does NOT approve blocks the user never named";
  it("tool description + preview note both carry the narrowed rule", async () => {
    const server = harness();
    const list = await (server.server as any)._requestHandlers.get("tools/list")(
      { method: "tools/list", params: {} },
      { signal: new AbortController().signal, sendRequest: () => Promise.resolve({}) },
    );
    const tool = list.tools.find((t: any) => t.name === "remove_audience_block");
    expect(tool.description).toContain(RULE);
    stub({ audience: () => aud("a", filter()) });
    const { body } = await call(server, "remove_audience_block", { audienceId: "a", blockType: "suppression" });
    expect(body.note).toContain(RULE);
  });
});

describe("add_audience_split_outputs", () => {
  const ab30 = [{ name: "A", value: 50, percentVolume: "Percent" }, { name: "B", value: 30, percentVolume: "Percent" }];
  const tree = (defs: any = ab30) => aud("x", filter([supp(undefined, [split(defs)])]));
  it("append C 20%: add-outputs Append on the split; applied = C present, A/B ids unchanged", async () => {
    const calls = stub({ audience: (u) => (u.includes("aud-NEW") ? tree([...ab30, { name: "C", value: 20, percentVolume: "Percent" }]) : tree()) });
    const { body } = await call(harness(), "add_audience_split_outputs", { audienceId: "x", outputs: [{ name: "C", percent: 20 }] });
    const sent = JSON.parse(patches(calls, "configure-split/add-outputs")[0].body);
    expect(sent).toMatchObject({ id: "x", splitBlockID: "sp1", patchOperation: "Append", $jsonType: "PatchSplitsJsonRequestMessage" });
    expect(sent.splitDefinitions).toEqual([
      { name: "C", value: 20, percentVolume: "Percent", $jsonTypeID: "66ddfc23-cfd3-4772-807d-58130b8dbac5", $jsonType: "SplitDefinitionJsonRequestMessage" },
    ]);
    expect(body).toMatchObject({ applied: true, added: ["C"], audienceId: "aud-NEW" });
  });
  it("an unnamed output gets the next audience-wide number", async () => {
    const calls = stub({ audience: () => tree() });
    await call(harness(), "add_audience_split_outputs", { audienceId: "a", outputs: [{ percent: 10 }] });
    expect(JSON.parse(patches(calls, "configure-split/add-outputs")[0].body).splitDefinitions[0].name).toBe("Output 3");
  });
  it("the RESULTING split must be valid — A 50 + B 30 + C 30 = 110% → rejected, no call", async () => {
    const calls = stub({ audience: () => tree() });
    const { res, text } = await call(harness(), "add_audience_split_outputs", { audienceId: "a", outputs: [{ name: "C", percent: 30 }] });
    expect(res.isError).toBe(true);
    expect(text).toContain("exceeds 100%");
    expect(patches(calls)).toHaveLength(0);
  });
  it("an include-all output already last → appending after it is rejected, no call", async () => {
    const calls = stub({ audience: () => tree([{ name: "A", value: 50, percentVolume: "Percent" }, { name: "Rest", value: null, percentVolume: "Volume" }]) });
    const { text } = await call(harness(), "add_audience_split_outputs", { audienceId: "a", outputs: [{ name: "C", percent: 10 }] });
    expect(text).toContain("must be the last split");
    expect(patches(calls)).toHaveLength(0);
  });
  for (const [taken, expected] of [
    ["b", 'duplicate split name "b"'],
    [" filter ", 'is already used by the filter block "Filter"'],
  ] as const)
    it(`a new name that is taken (${JSON.stringify(taken)}) → rejected, no call`, async () => {
      const calls = stub({ audience: () => tree() });
      const { text } = await call(harness(), "add_audience_split_outputs", { audienceId: "a", outputs: [{ name: taken, percent: 5 }] });
      expect(text).toContain(expected);
      expect(patches(calls)).toHaveLength(0);
    });
  it("read-back with an existing output id changed → applied:false", async () => {
    const changed = tree([...ab30, { name: "C", value: 20, percentVolume: "Percent" }]) as any;
    const sp = changed.initialProcessBlocks[0].children[0].children[0];
    sp.outputs[0].outputID = "oA-regenerated";
    stub({ audience: (u) => (u.includes("aud-NEW") ? changed : tree()) });
    const { body } = await call(harness(), "add_audience_split_outputs", { audienceId: "a", outputs: [{ name: "C", percent: 20 }] });
    expect(body.applied).toBe(false);
  });
});

describe("remove_audience_split_output", () => {
  const abc = [
    { name: "A", value: 50, percentVolume: "Percent" },
    { name: "B", value: 30, percentVolume: "Percent" },
    { name: "C", value: 20, percentVolume: "Percent" },
  ];
  const tree = (defs: any = abc, childOn?: string) => {
    const sp = split(defs) as any;
    if (childOn) sp.children = [{ ...supp(undefined, []), id: "s2", name: "Suppression 2", blockInput: { outputID: `o${childOn}` }, outputs: [{ outputID: "os2", sampleName: "Suppression 2" }] }];
    return aud("x", filter([supp(undefined, [sp])]));
  };
  it("remove leaf C: remove-output on C's outputID; applied = C gone, A/B ids unchanged", async () => {
    const calls = stub({ audience: (u) => (u.includes("aud-NEW") ? tree(abc.slice(0, 2)) : tree()) });
    const { body } = await call(harness(), "remove_audience_split_output", { audienceId: "x", outputName: "c" });
    expect(JSON.parse(patches(calls, "configure-split/remove-output")[0].body)).toEqual({
      id: "x",
      splitBlockID: "sp1",
      outputID: "oC",
      $jsonTypeID: "c328107e-8b7f-4981-bbb2-07b9a81eb4ef",
      $jsonType: "AudienceConfigureSplitRemoveOutputJsonRequestMessage",
    });
    expect(body).toMatchObject({ applied: true, removed: "C", audienceId: "aud-NEW" });
  });
  it("an output with a block attached → refused, the block is named, no call (RPI would re-parent it silently)", async () => {
    const calls = stub({ audience: () => tree(abc, "A") });
    const { res, text } = await call(harness(), "remove_audience_split_output", { audienceId: "a", outputName: "A" });
    expect(res.isError).toBe(true);
    expect(text).toContain('output "A" feeds suppression "Suppression 2"');
    expect(text).toContain("Nothing was changed");
    expect(patches(calls)).toHaveLength(0);
  });
  it("the split's last output → refused, no call", async () => {
    const calls = stub({ audience: () => tree([{ name: "A", value: 100, percentVolume: "Percent" }]) });
    const { text } = await call(harness(), "remove_audience_split_output", { audienceId: "a", outputName: "A" });
    expect(text).toContain('"A" is the only output of split "Split"');
    expect(patches(calls)).toHaveLength(0);
  });
  it("an output that doesn't exist → error listing what does, no call", async () => {
    const calls = stub({ audience: () => tree() });
    const { text } = await call(harness(), "remove_audience_split_output", { audienceId: "a", outputName: "Z" });
    expect(text).toContain('no split with output "Z" block found in this audience. Blocks present:');
    expect(patches(calls)).toHaveLength(0);
  });
  it("read-back still shows the output → applied:false", async () => {
    stub({ audience: () => tree() });
    const { body } = await call(harness(), "remove_audience_split_output", { audienceId: "a", outputName: "C" });
    expect(body.applied).toBe(false);
  });
});
