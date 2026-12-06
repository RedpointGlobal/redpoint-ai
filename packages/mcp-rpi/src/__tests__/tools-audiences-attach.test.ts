/**
 * Unit tests for attaching a block after a split. The attach point
 * is an OPEN OUTPUT (one nothing consumes yet): one open → automatic; more than one
 * → attachToOutput (exact name, open outputs only). RPI wires a child of a split to
 * the split's FIRST output, so the tool re-reads, moves the block with
 * set-block-input when needed, and — because set-block-input answers 200 even when
 * it changes nothing — removes the block again if the read-back still shows it on
 * the wrong output.
 */
import { describe, it, expect, afterEach, mock } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RPIApiClient } from "../client/rpi-api.js";
import { RPIAuthService } from "../client/rpi-auth.js";
import { registerAudienceTools, openOutputs, resolveAttachPoint } from "../tools/audiences.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
type Call = { method: string; url: string; body: any };
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

// Filter 1 → Split 1 (A / B), optionally with a child on A.
const filter = (children: unknown[]) => ({
  id: "f1", name: "Filter 1", blockInput: null, filterID: "ruleF", filters: [], isMultiRuleBlock: false,
  outputs: [{ outputID: "of", sampleName: "Filter 1" }], children,
});
const split = (children: unknown[] = []) => ({
  id: "sp1", name: "Split 1", blockInput: { outputID: "of" },
  outputs: [{ outputID: "oA", sampleName: "A" }, { outputID: "oB", sampleName: "B" }],
  splitDefinitions: [{ name: "A", value: 50, percentVolume: "Percent" }, { name: "B", value: 50, percentVolume: "Percent" }],
  children,
});
const supp = (on: string, name = "Suppression 1", id = "s-new") => ({
  id, name, blockInput: { outputID: on }, outputs: [{ outputID: `${id}-o`, sampleName: name }],
  suppressions: [{ suppressionRule: { id: "ruleM", name: "Males" } }], children: [],
});
const aud = (id: string, root: unknown) => ({ id, initialProcessBlocks: [root] });
const withSplit = (id: string) => aud(id, filter([split()]));
const withSuppOn = (id: string, on: string) => aud(id, filter([split([supp(on)])]));

/**
 * `versions`: audience id → detail. `patch`: path → the id each PATCH on that path
 * returns (in order). Records every call with its parsed body.
 */
function stub(versions: Record<string, unknown>, patch: Record<string, string[]>) {
  const calls: Call[] = [];
  globalThis.fetch = mock(async (url: any, init?: RequestInit) => {
    const u = url.toString();
    const m = init?.method ?? "GET";
    const raw = (init?.body as string) ?? "";
    calls.push({ method: m, url: u, body: raw ? JSON.parse(raw) : null });
    if (u.includes("/file-system/search-file-infos"))
      return json({ results: [{ id: "ruleM", name: "Males" }], numberOfPages: 1, totalNumberOfFiles: 1 });
    if (u.includes("/files/audience/metadata")) return json({ items: [] });
    if (m === "PATCH") {
      const path = Object.keys(patch).find((p) => u.includes(p));
      const next = path ? patch[path]!.shift() : undefined;
      return json({ statusCode: "OK", id: next ?? "aud-x" });
    }
    if (u.includes("/files/audience") && m === "GET") {
      const id = new URL(u).searchParams.get("ID") ?? "";
      return versions[id] ? json(versions[id]) : json({}, 404);
    }
    return json({});
  }) as any;
  return calls;
}
async function call(name: string, args: Record<string, unknown>) {
  const server = new McpServer({ name: "t", version: "0" });
  const auth = new RPIAuthService("https://rpi.example.com", "id", "secret", "p", "pp");
  registerAudienceTools(server, new RPIApiClient("https://rpi.example.com", auth, "tenant"));
  const h = (server.server as any)._requestHandlers.get("tools/call");
  const res = await h(
    { method: "tools/call", params: { name, arguments: args } },
    { signal: new AbortController().signal, sendRequest: () => Promise.resolve({}), authInfo: { token: "t", clientId: "c", scopes: [] } },
  );
  return { res, text: res.content[0].text as string, body: res.isError ? null : JSON.parse(res.content[0].text) };
}
const patches = (calls: Call[], path: string) => calls.filter((c) => c.method === "PATCH" && c.url.includes(path));

describe("open outputs + attach point (pure)", () => {
  it("open outputs = outputs no block consumes", () => {
    expect(openOutputs(withSplit("a")).map((o) => o.outputName)).toEqual(["A", "B"]);
    expect(openOutputs(withSuppOn("a", "oA")).map((o) => o.outputName)).toEqual(["B", "Suppression 1"]);
  });
  it("exactly one open output → automatic", () => {
    const r = resolveAttachPoint(aud("a", filter([])), undefined);
    expect("target" in r && r.target).toMatchObject({ blockId: "f1", outputId: "of", outputName: "Filter 1" });
  });
  it(">1 open and no attachToOutput → error listing them", () => {
    const r = resolveAttachPoint(withSplit("a"), undefined);
    expect("error" in r && r.error).toBe(
      'this audience has 2 open outputs — say which one to attach to with attachToOutput: "A" (of "Split 1"), "B" (of "Split 1"). Nothing was changed.',
    );
  });
  it("attachToOutput is exact, trimmed, case-insensitive", () => {
    const r = resolveAttachPoint(withSplit("a"), "  b ");
    expect("target" in r && r.target).toMatchObject({ blockId: "sp1", outputId: "oB", outputName: "B" });
  });
  it("a consumed output is never a target; an unknown one lists the open outputs", () => {
    const c = resolveAttachPoint(withSuppOn("a", "oA"), "A");
    expect("error" in c && c.error).toBe(
      'output "A" already feeds another block. Open outputs: "B" (of "Split 1"), "Suppression 1" (of "Suppression 1"). Nothing was changed.',
    );
    const u = resolveAttachPoint(withSplit("a"), "C");
    expect("error" in u && u.error).toContain('no open output named "C". Open outputs: "A" (of "Split 1"), "B" (of "Split 1")');
  });
  it("an empty audience → add a filter first", () => {
    const r = resolveAttachPoint({ initialProcessBlocks: [] }, undefined);
    expect("error" in r && r.error).toBe("audience has no blocks to attach to — add a filter first");
  });
});

const suppArgs = { audienceId: "aud-1", suppressions: [{ selectionRuleName: "Males" }] };

describe("add_audience_suppression after a split", () => {
  it("two open outputs and no attachToOutput → rejected, no write", async () => {
    const calls = stub({ "aud-1": withSplit("aud-1") }, {});
    const { res, text } = await call("add_audience_suppression", suppArgs);
    expect(res.isError).toBe(true);
    expect(text).toContain("this audience has 2 open outputs");
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });
  it("target = the split's FIRST output → RPI lands it there, no set-block-input", async () => {
    const calls = stub({ "aud-1": withSplit("aud-1"), "aud-2": withSuppOn("aud-2", "oA") }, { "add-suppression": ["aud-2"] });
    const { body } = await call("add_audience_suppression", { ...suppArgs, attachToOutput: "A" });
    expect(patches(calls, "add-suppression")[0]!.body.parentBlockID).toBe("sp1");
    expect(patches(calls, "set-block-input")).toHaveLength(0);
    expect(body).toMatchObject({ applied: true, audienceId: "aud-2", attachedToOutput: "A", rewired: false, blockId: "s-new" });
  });
  it("target = B → RPI lands it on A → set-block-input to B's output id → verified; ids threaded", async () => {
    const calls = stub(
      { "aud-1": withSplit("aud-1"), "aud-2": withSuppOn("aud-2", "oA"), "aud-3": withSuppOn("aud-3", "oB") },
      { "add-suppression": ["aud-2"], "set-block-input": ["aud-3"] },
    );
    const { body } = await call("add_audience_suppression", { ...suppArgs, attachToOutput: "b" });
    expect(patches(calls, "set-block-input")[0]!.body).toEqual({ id: "aud-2", blockID: "s-new", outputNameOrID: "oB" });
    expect(patches(calls, "remove-block")).toHaveLength(0);
    expect(body).toMatchObject({ applied: true, audienceId: "aud-3", attachedToOutput: "B", rewired: true, suppressionWired: true });
  });
  it("set-block-input answers 200 but changes nothing → the new block is removed again, applied:false", async () => {
    const calls = stub(
      {
        "aud-1": withSplit("aud-1"),
        "aud-2": withSuppOn("aud-2", "oA"),
        "aud-3": withSuppOn("aud-3", "oA"), // silent no-op: still on A
        "aud-4": withSplit("aud-4"), // after the compensating removal
      },
      { "add-suppression": ["aud-2"], "set-block-input": ["aud-3"], "remove-block": ["aud-4"] },
    );
    const { body } = await call("add_audience_suppression", { ...suppArgs, attachToOutput: "B" });
    expect(patches(calls, "remove-block")[0]!.body).toEqual({ id: "aud-3", blockID: "s-new" });
    expect(body).toEqual({
      applied: false,
      removed: true,
      audienceId: "aud-4",
      state: "unchanged — the new suppression was removed again",
      note: 'RPI put the new suppression on "A" and did not move it to "B". It was removed, so the audience is as it was.',
    });
  });
  it("…and if the removal does not take either → says the block is on the WRONG output", async () => {
    stub(
      { "aud-1": withSplit("aud-1"), "aud-2": withSuppOn("aud-2", "oA"), "aud-3": withSuppOn("aud-3", "oA"), "aud-4": withSuppOn("aud-4", "oA") },
      { "add-suppression": ["aud-2"], "set-block-input": ["aud-3"], "remove-block": ["aud-4"] },
    );
    const { body } = await call("add_audience_suppression", { ...suppArgs, attachToOutput: "B" });
    expect(body).toMatchObject({ applied: false, removed: false, audienceId: "aud-4" });
    expect(body.state).toContain("on the WRONG output");
  });
});

describe("add_audience_split after a split", () => {
  const split2 = (on: string) => ({
    id: "sp2", name: "Split 2", blockInput: { outputID: on },
    outputs: [{ outputID: "o3", sampleName: "Output 1" }, { outputID: "o4", sampleName: "Output 2" }],
    splitDefinitions: [{ name: "Output 1", value: 50, percentVolume: "Percent" }, { name: "Output 2", value: 50, percentVolume: "Percent" }],
    children: [],
  });
  it("target = B → lands on A → rewired to B, verified", async () => {
    const calls = stub(
      {
        "aud-1": withSplit("aud-1"),
        "aud-2": aud("aud-2", filter([split([split2("oA")])])),
        "aud-3": aud("aud-3", filter([split([split2("oB")])])),
      },
      { "add-split": ["aud-2"], "set-block-input": ["aud-3"] },
    );
    const { body } = await call("add_audience_split", { audienceId: "aud-1", attachToOutput: "B", splits: [{ percent: 50 }, { percent: 50 }] });
    expect(patches(calls, "add-split")[0]!.body.parentBlockID).toBe("sp1");
    expect(patches(calls, "set-block-input")[0]!.body).toEqual({ id: "aud-2", blockID: "sp2", outputNameOrID: "oB" });
    expect(body).toMatchObject({ applied: true, audienceId: "aud-3", attachedToOutput: "B", rewired: true, blockId: "sp2", splitWired: true });
  });
  it("unknown attachToOutput → rejected before any write", async () => {
    const calls = stub({ "aud-1": withSplit("aud-1") }, {});
    const { res, text } = await call("add_audience_split", { audienceId: "aud-1", attachToOutput: "Z", splits: [{ percent: 50 }] });
    expect(res.isError).toBe(true);
    expect(text).toContain('no open output named "Z"');
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });
});
