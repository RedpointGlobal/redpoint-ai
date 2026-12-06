/**
 * The readiness check the launcher and the release smoke run inside the app server
 * (../sidecars-ready.ts): ready only when EVERY MCP server answers /health; a slow
 * one is waited for, up to the bound; one that never answers is reported (false),
 * never waited on forever.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sidecarHealthUrls, sidecarsAnswer, waitForSidecars } from "../sidecars-ready.js";

let up: ReturnType<typeof Bun.serve>;
let down: number;
beforeAll(() => {
  up = Bun.serve({ port: 0, fetch: (r) => new Response(new URL(r.url).pathname === "/health" ? "ok" : "no", { status: new URL(r.url).pathname === "/health" ? 200 : 404 }) });
  const gone = Bun.serve({ port: 0, fetch: () => new Response() });
  down = gone.port;
  gone.stop(true);
});
afterAll(() => up.stop(true));

describe("the MCP servers' health URLs", () => {
  it("default to the seed's localhost MCP URLs (3002 / 3003), /health at each origin", () => {
    expect(sidecarHealthUrls({})).toEqual(["http://localhost:3002/health", "http://localhost:3003/health"]);
  });
  it("follow the app's own MCP URL settings", () => {
    expect(sidecarHealthUrls({ SEED_RPI_MCP_URL: "http://rpi.local:9002/mcp", DRH_MCP_URL: "http://drh.local:9003/mcp" })).toEqual([
      "http://rpi.local:9002/health",
      "http://drh.local:9003/health",
    ]);
  });
});

describe("one probe", () => {
  it("true when every server answers 200", async () => {
    expect(await sidecarsAnswer([`http://127.0.0.1:${up.port}/health`, `http://127.0.0.1:${up.port}/health`])).toBe(true);
  });
  it("false when one is not listening, or answers other than 200", async () => {
    expect(await sidecarsAnswer([`http://127.0.0.1:${up.port}/health`, `http://127.0.0.1:${down}/health`])).toBe(false);
    expect(await sidecarsAnswer([`http://127.0.0.1:${up.port}/nope`])).toBe(false);
  });
});

describe("the bounded wait", () => {
  // A fake clock: each sleep advances it; fetch answers 200 only from the Nth probe on.
  const harness = (readyFromProbe: number) => {
    let t = 0;
    let probes = 0;
    const fetchImpl = (async () => {
      probes++;
      return new Response("", { status: probes >= readyFromProbe ? 200 : 503 });
    }) as unknown as typeof fetch;
    return { opts: { fetchImpl, intervalMs: 1000, now: () => t, sleep: async (ms: number) => void (t += ms) }, probes: () => probes };
  };

  it("waits for a server that starts late (the RPI server's ~10 s boot), then reports ready", async () => {
    const h = harness(11); // one URL → probe #11 is the first 200, ~10 s in
    expect(await waitForSidecars(["http://x/health"], 30_000, h.opts)).toBe(true);
    expect(h.probes()).toBe(11);
  });

  it("gives up at the bound and reports NOT ready (never waits forever)", async () => {
    const h = harness(Number.POSITIVE_INFINITY);
    expect(await waitForSidecars(["http://x/health"], 30_000, h.opts)).toBe(false);
    expect(h.probes()).toBe(31); // t = 0 … 30 s, one probe per second
  });

  it("an immediately ready unit returns at once", async () => {
    const h = harness(1);
    expect(await waitForSidecars(["http://x/health"], 30_000, h.opts)).toBe(true);
    expect(h.probes()).toBe(1);
  });
});
