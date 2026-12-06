/**
 * Unit tests for audience-wide unique names. RPI keeps block and
 * output names in one audience-wide namespace and rejects duplicates — except
 * add-split, which lets them through and leaves the audience unable to take a
 * later suppression. So every add checks the resulting name set BEFORE any write,
 * and unnamed blocks/outputs get numbered defaults that are free.
 */
import { describe, it, expect, afterEach, mock } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RPIApiClient } from "../client/rpi-api.js";
import { RPIAuthService } from "../client/rpi-auth.js";
import {
  registerAudienceTools,
  audienceNamesInUse,
  defaultBlockName,
  checkNamesFree,
  mapAndValidateSplits,
} from "../tools/audiences.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
type Call = { method: string; url: string; body: string };
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

/** Stub fetch: GET /files/audience → `before` (or `after` for the reassigned id). */
function stub(before: unknown, after: unknown = before) {
  const calls: Call[] = [];
  globalThis.fetch = mock(async (url: any, init?: RequestInit) => {
    const u = url.toString();
    const m = init?.method ?? "GET";
    const b = (init?.body as string) ?? "";
    calls.push({ method: m, url: u, body: b });
    if (u.includes("/file-system/search-file-infos"))
      return json({ results: [{ id: b.includes("Males") ? "ruleM" : "ruleF", name: b.includes("Males") ? "Males" : "Females" }] });
    if (u.includes("/files/audience/metadata")) return json({ items: [] });
    if (m === "PATCH") return json({ statusCode: "OK", id: "aud-NEW" });
    if (u.includes("/files/audience") && m === "GET") return json(u.includes("aud-NEW") ? after : before);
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
async function call(name: string, args: Record<string, unknown>) {
  const h = (harness().server as any)._requestHandlers.get("tools/call");
  const res = await h(
    { method: "tools/call", params: { name, arguments: args } },
    { signal: new AbortController().signal, sendRequest: () => Promise.resolve({}), authInfo: { token: "t", clientId: "c", scopes: [] } },
  );
  return { res, text: res.content[0].text as string, body: res.isError ? null : JSON.parse(res.content[0].text) };
}
const patchBodies = (calls: Call[], path: string) =>
  calls.filter((c) => c.method === "PATCH" && c.url.includes(path)).map((c) => JSON.parse(c.body));

// Fixture: Filter 1 → Suppression 1 → Split 1 (Output 1 / Output 2). A filter's and a
// suppression's output carries the block's name, as RPI persists them.
const splitBlock = (name: string, outs: string[], id = "sp1", input = "os") => ({
  id, name, blockInput: { outputID: input },
  outputs: outs.map((o, i) => ({ outputID: `${id}-o${i}`, sampleName: o })),
  splitDefinitions: outs.map((o) => ({ name: o, value: 50, percentVolume: "Percent" })), children: [],
});
const suppBlock = (name: string, children: unknown[] = []) => ({
  id: "s1", name, blockInput: { outputID: "of" }, outputs: [{ outputID: "os", sampleName: name }],
  suppressions: [{ suppressionRule: { id: "ruleM", name: "Males" } }], children,
});
const filterBlock = (children: unknown[] = [], name = "Filter 1") => ({
  id: "f1", name, blockInput: null, filterID: "ruleF", filters: [], isMultiRuleBlock: false,
  outputs: [{ outputID: "of", sampleName: name }], children,
});
const aud = (id: string, root?: unknown) => ({ id, initialProcessBlocks: root ? [root] : [] });
const chain = (splitName = "Split 1", outs = ["Output 1", "Output 2"]) =>
  aud("aud-1", filterBlock([suppBlock("Suppression 1", [splitBlock(splitName, outs)])]));

describe("audience-wide names (pure)", () => {
  it("collects every block name and every output name, across kinds", () => {
    const used = audienceNamesInUse(chain());
    expect([...used.keys()].sort()).toEqual(["filter 1", "output 1", "output 2", "split 1", "suppression 1"]);
    expect(used.get("output 1")!.owner).toBe('output "Output 1" of split block "Split 1"');
  });
  it("default block name = <Kind> (count of that kind + 1)", () => {
    const d = chain();
    const used = audienceNamesInUse(d);
    expect(defaultBlockName(d, "Split", used)).toBe("Split 2");
    expect(defaultBlockName(d, "Suppression", used)).toBe("Suppression 2");
    expect(defaultBlockName(aud("a"), "Filter", new Map())).toBe("Filter 1");
  });
  it("bumps past a taken name (after a removal: only 'Split 2' is left → next is 'Split 3')", () => {
    const d = aud("a", filterBlock([splitBlock("Split 2", ["Output 1"], "sp1", "of")]));
    expect(defaultBlockName(d, "Split", audienceNamesInUse(d))).toBe("Split 3");
  });
  it("collisions are trimmed + case-insensitive and name the owner; within-request dupes too", () => {
    const used = audienceNamesInUse(chain());
    expect(checkNamesFree(used, ["  sPLIT 1 "])).toContain('"sPLIT 1" is already used by the split block "Split 1"');
    expect(checkNamesFree(used, ["Brand New"])).toBeNull();
    expect(checkNamesFree(used, ["X", " x"])).toContain('"x" appears twice in this request');
  });
  it("output defaults continue audience-wide and skip taken names; caller names kept", () => {
    const v = mapAndValidateSplits([{ percent: 50 }, { name: "Control", percent: 50 }, {}], {
      existingOutputs: 2,
      used: new Set(["output 4"]),
    });
    expect("mapped" in v && v.mapped.map((m) => m.name)).toEqual(["Output 3", "Control", "Output 5"]);
    const plain = mapAndValidateSplits([{ percent: 50 }, { percent: 50 }]);
    expect("mapped" in plain && plain.mapped.map((m) => m.name)).toEqual(["Output 1", "Output 2"]);
  });
});

describe("add tools enforce unique names before any write", () => {
  it("2nd split, defaults → 'Split 2' with outputs numbered on from the audience's (Output 3/4)", async () => {
    const after = aud("aud-NEW", filterBlock([suppBlock("Suppression 1", [
      { ...splitBlock("Split 1", ["Output 1", "Output 2"]), children: [splitBlock("Split 2", ["Output 3", "Output 4"], "sp2", "sp1-o0")] },
    ])]));
    const calls = stub(chain(), after);
    const { body } = await call("add_audience_split", { audienceId: "aud-1", attachToOutput: "Output 1", splits: [{ percent: 50 }, { percent: 50 }] });
    const [sent] = patchBodies(calls, "add-split");
    expect(sent.name).toBe("Split 2");
    expect(sent.splitDefinitions.map((d: { name: string }) => d.name)).toEqual(["Output 3", "Output 4"]);
    expect(body.blockId).toBe("sp2"); // read-back finds the NEW split by its name, not the first split
    expect(body.splitOutputs).toEqual(["Output 3", "Output 4"]);
  });
  it("split: caller names honored when unique", async () => {
    const calls = stub(chain());
    await call("add_audience_split", {
      audienceId: "aud-1", attachToOutput: "Output 1", name: "Holdout", splits: [{ name: "Test", percent: 90 }, { name: "Control", percent: 10 }],
    });
    const [sent] = patchBodies(calls, "add-split");
    expect(sent.name).toBe("Holdout");
    expect(sent.splitDefinitions.map((d: { name: string }) => d.name)).toEqual(["Test", "Control"]);
  });
  for (const [label, args, expected] of [
    ["output vs output (case + whitespace)", { splits: [{ name: " output 1 ", percent: 50 }, { percent: 50 }] }, '"output 1" is already used by the output "Output 1" of split block "Split 1"'],
    ["block vs block", { name: "SPLIT 1", splits: [{ percent: 50 }] }, '"SPLIT 1" is already used by the split block "Split 1"'],
    ["output vs a block (a suppression's output carries its name)", { splits: [{ name: "Suppression 1", percent: 50 }] }, '"Suppression 1" is already used by the suppression block "Suppression 1"'],
    ["block vs its own output", { name: "A", splits: [{ name: "A", percent: 50 }] }, '"A" appears twice in this request'],
  ] as const)
    it(`split: rejects ${label} — no PATCH`, async () => {
      const calls = stub(chain());
      const { res, text } = await call("add_audience_split", { audienceId: "aud-1", attachToOutput: "Output 1", ...args });
      expect(res.isError).toBe(true);
      expect(text).toContain(expected);
      expect(text).toContain("Nothing was changed");
      expect(patchBodies(calls, "add-split")).toHaveLength(0);
    });

  it("2nd suppression (addAsNewBlock), default → 'Suppression 2'; read-back finds it by name", async () => {
    const after = aud("aud-NEW", filterBlock([suppBlock("Suppression 1", [
      { ...splitBlock("Split 1", ["Output 1", "Output 2"]), children: [{ ...suppBlock("Suppression 2"), id: "s2", blockInput: { outputID: "sp1-o0" } }] },
    ])]));
    const calls = stub(chain(), after);
    const { body } = await call("add_audience_suppression", {
      audienceId: "aud-1", addAsNewBlock: true, attachToOutput: "Output 1", suppressions: [{ selectionRuleName: "Males" }],
    });
    expect(patchBodies(calls, "add-suppression")[0].name).toBe("Suppression 2");
    expect(body.blockId).toBe("s2");
  });
  it("suppression: a caller name that collides (with an output) → rejected, no PATCH", async () => {
    const calls = stub(chain());
    const { res, text } = await call("add_audience_suppression", {
      audienceId: "aud-1", addAsNewBlock: true, attachToOutput: "Output 1", name: "output 2", suppressions: [{ selectionRuleName: "Males" }],
    });
    expect(res.isError).toBe(true);
    expect(text).toContain('"output 2" is already used by the output "Output 2" of split block "Split 1"');
    expect(patchBodies(calls, "add-suppression")).toHaveLength(0);
  });

  it("filter: default on an empty audience → 'Filter 1'; a colliding name → rejected, no PATCH", async () => {
    let calls = stub(aud("aud-1"));
    await call("add_audience_filter", { audienceId: "aud-1", selectionRuleName: "Females" });
    expect(patchBodies(calls, "add-filter")[0].name).toBe("Filter 1");
    calls = stub(aud("aud-1", filterBlock([], "Filter 1")));
    const { res, text } = await call("add_audience_filter", { audienceId: "aud-1", selectionRuleName: "Females", filterName: "filter 1" });
    expect(res.isError).toBe(true);
    expect(text).toContain('"filter 1" is already used by the filter block "Filter 1"');
    expect(patchBodies(calls, "add-filter")).toHaveLength(0);
  });

  it("multi-filter: default → 'Multi Filter 1'; a colliding name → rejected, no PATCH", async () => {
    let calls = stub(aud("aud-1"));
    await call("add_audience_multi_filter", {
      audienceId: "aud-1", mode: "And", filters: [{ selectionRuleName: "Females" }, { selectionRuleName: "Males" }],
    });
    expect(patchBodies(calls, "add-multi-filter")[0].name).toBe("Multi Filter 1");
    calls = stub(chain());
    const { res, text } = await call("add_audience_multi_filter", {
      audienceId: "aud-1", mode: "And", name: "Split 1", filters: [{ selectionRuleName: "Females" }, { selectionRuleName: "Males" }],
    });
    expect(res.isError).toBe(true);
    expect(text).toContain('"Split 1" is already used by the split block "Split 1"');
    expect(patchBodies(calls, "add-multi-filter")).toHaveLength(0);
  });

  it("replace filter: the old filter's own name doesn't count; another block's name does — checked before the removal", async () => {
    // Leaf filter only: keeping its name is fine.
    let calls = stub(aud("aud-1", filterBlock([], "Filter 1")));
    await call("replace_audience_filter", { audienceId: "aud-1", selectionRuleName: "Males" });
    expect(patchBodies(calls, "add-filter")[0].name).toBe("Filter 1");
    // Not realistic for a leaf root, but the check still guards it: name taken elsewhere.
    const twoRoots = { id: "aud-1", initialProcessBlocks: [filterBlock([], "Filter 1"), { id: "x1", name: "Other", blockInput: null, outputs: [] }] };
    calls = stub(twoRoots);
    const { res, text } = await call("replace_audience_filter", { audienceId: "aud-1", selectionRuleName: "Males", filterName: "other" });
    expect(res.isError).toBe(true);
    expect(text).toContain('"other" is already used by the other block "Other"');
    expect(patchBodies(calls, "remove-block")).toHaveLength(0);
  });
});
