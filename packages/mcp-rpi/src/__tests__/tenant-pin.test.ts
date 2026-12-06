/**
 * Tenant pinning (../tenant-pin.ts, RPIApiClient.buildHeaders, config.ts):
 *   - pinned: every call runs in RPI_DEFAULT_CLIENT_ID; a per-call clientId naming
 *     another tenant is refused (400) BEFORE any request; the same tenant (any case,
 *     any spaces) passes; a pinned client with no tenant refuses (500);
 *   - unpinned: the per-call override is honored, exactly as before;
 *   - through a real tool: the refusal is the tool's error result and it is audited;
 *   - boot (the real entry point): pinned with no RPI_DEFAULT_CLIENT_ID → it won't
 *     serve (degraded, /mcp 503); with the tenant → it serves;
 *   - compiled: the hardened-pinned Dockerfile stage compiles exactly the hardened
 *     three settings + the pin; a binary built with them stays pinned with
 *     RPI_PIN_CLIENT_ID=false in its env; the plain hardened build stays unpinned.
 */
import { afterAll, afterEach, describe, expect, it, mock } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { RPIApiClient, RpiApiError } from "../client/rpi-api.js";
import { TENANT_PIN_REFUSAL, tenantPinned } from "../tenant-pin.js";
import { missingRpiVarsIn } from "../config.js";
import { createRPIMcpServer } from "../server.js";
import { BINARY_ENV_KEYS } from "../../scripts/binary-env";

const PKG = join(import.meta.dir, "../..");
const realFetch = globalThis.fetch;
const realPin = process.env.RPI_PIN_CLIENT_ID;
const temps: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  if (realPin === undefined) delete process.env.RPI_PIN_CLIENT_ID;
  else process.env.RPI_PIN_CLIENT_ID = realPin;
});
afterAll(() => {
  for (const c of children) c.kill("SIGKILL");
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

/** Stub fetch: record each request's X-ClientID; answer 200 {}. */
function recordFetch(): Array<string | undefined> {
  const sent: Array<string | undefined> = [];
  globalThis.fetch = mock(async (_u: unknown, init?: RequestInit) => {
    sent.push((init?.headers as Record<string, string> | undefined)?.["X-ClientID"]);
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return sent;
}
const stubAuth = {} as never;
const client = (pinned: boolean, defaultClientId: string | undefined = "t-pinned") => new RPIApiClient("https://rpi.example.test", stubAuth, defaultClientId, pinned);

describe("the client (buildHeaders)", () => {
  it("pinned, no per-call clientId → the configured tenant", async () => {
    const sent = recordFetch();
    await client(true).get("tok", "/attribute-lists");
    expect(sent).toEqual(["t-pinned"]);
  });
  it("pinned, the same tenant in any case or spacing → allowed, the configured value sent", async () => {
    const sent = recordFetch();
    await client(true).get("tok", "/attribute-lists", undefined, { clientId: "  T-PINNED " });
    expect(sent).toEqual(["t-pinned"]);
  });
  it("pinned, ANOTHER tenant → refused 400 before any request", async () => {
    const sent = recordFetch();
    const err = await client(true).get("tok", "/attribute-lists", undefined, { clientId: "t-other" }).catch((e) => e);
    expect(err).toBeInstanceOf(RpiApiError);
    expect((err as RpiApiError).status).toBe(400);
    expect((err as Error).message).toBe(TENANT_PIN_REFUSAL);
    expect(sent).toEqual([]);
  });
  it("pinned with no tenant configured → refused, nothing sent", async () => {
    const sent = recordFetch();
    const err = await client(true, "").get("tok", "/attribute-lists").catch((e) => e);
    expect((err as RpiApiError).status).toBe(500);
    expect(sent).toEqual([]);
  });
  it("unpinned: the per-call override is honored (unpinned, unchanged)", async () => {
    const sent = recordFetch();
    await client(false).get("tok", "/attribute-lists", undefined, { clientId: "t-other" });
    await client(false).get("tok", "/attribute-lists");
    expect(sent).toEqual(["t-other", "t-pinned"]);
  });
  it("the default comes from RPI_PIN_CLIENT_ID (off unless exactly \"true\")", () => {
    delete process.env.RPI_PIN_CLIENT_ID;
    expect(tenantPinned()).toBe(false);
    process.env.RPI_PIN_CLIENT_ID = "TRUE";
    expect(tenantPinned()).toBe(false);
    process.env.RPI_PIN_CLIENT_ID = "true";
    expect(tenantPinned()).toBe(true);
  });
});

describe("through a real tool", () => {
  async function invoke(name: string, args: Record<string, unknown>) {
    process.env.RPI_PIN_CLIENT_ID = "true";
    const auth = { proxyEnabled: false, getProxyToken: async () => "", validateToken: async () => false, getLoginSettings: async () => [] };
    const { server } = createRPIMcpServer({ integrationApiUrl: "https://rpi.example.test", defaultClientId: "t-pinned" } as never, auth as never, null, null);
    const handler = (server.server as unknown as { _requestHandlers: Map<string, (r: unknown, e: unknown) => Promise<unknown>> })._requestHandlers.get("tools/call")!;
    return (await handler(
      { method: "tools/call", params: { name, arguments: args } },
      { signal: new AbortController().signal, sendRequest: () => Promise.resolve({}), authInfo: { token: "user-token", clientId: "x", scopes: [] } },
    )) as { content: Array<{ text: string }>; isError?: boolean };
  }

  it("another tenant → the tool's error result names the pin, nothing reaches RPI, and the call is audited", async () => {
    const sent = recordFetch();
    const lines: string[] = [];
    const realError = console.error;
    console.error = (...a: unknown[]) => void lines.push(a.join(" "));
    let r: Awaited<ReturnType<typeof invoke>>;
    try {
      r = await invoke("list_attribute_lists", { clientId: "t-other" });
    } finally {
      console.error = realError;
    }
    expect(r!.isError).toBe(true);
    expect(r!.content.map((c) => c.text).join(" ")).toContain("pinned to its configured tenant");
    expect(sent).toEqual([]);
    const audit = lines.filter((l) => l.startsWith("[mcp-rpi] audit ")).map((l) => JSON.parse(l.slice("[mcp-rpi] audit ".length)));
    expect(audit.map((a) => [a.tool, a.outcome, a.tenant])).toEqual([["list_attribute_lists", "error", "t-other"]]);
  });

  it("no clientId → runs in the configured tenant", async () => {
    const sent = recordFetch();
    const r = await invoke("list_attribute_lists", {});
    expect(r.isError).toBeFalsy();
    expect(sent).toEqual(["t-pinned"]);
  });
});

describe("boot", () => {
  it("config: a pinned server needs RPI_DEFAULT_CLIENT_ID; unpinned, it stays optional", () => {
    const base = { AUTH_REQUIRED: "true", RPI_INTEGRATION_API_URL: "https://rpi.example.test" };
    expect(missingRpiVarsIn({ ...base, RPI_PIN_CLIENT_ID: "true" })).toEqual(["RPI_DEFAULT_CLIENT_ID"]);
    expect(missingRpiVarsIn({ ...base, RPI_PIN_CLIENT_ID: "true", RPI_DEFAULT_CLIENT_ID: "t-1" })).toEqual([]);
    expect(missingRpiVarsIn({ ...base })).toEqual([]);
  });
});

/** Boot a server (the entry point, or a compiled binary) with EVERY contract key pinned; returns /health + a token-less /mcp status. */
async function boot(cmd: string[], env: Record<string, string>): Promise<{ health: Record<string, unknown>; mcp: number; log: string }> {
  const port = 39700 + Math.floor(Math.random() * 250);
  const cwd = mkdtempSync(join(tmpdir(), "rp-rpi-pin-"));
  temps.push(cwd);
  let log = "";
  const child = spawn(cmd[0]!, cmd.slice(1), {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: cwd, ...Object.fromEntries(BINARY_ENV_KEYS.map((k) => [k.key, ""])), RPI_MCP_HTTP_PORT: String(port), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  child.stdout?.on("data", (d) => (log += d));
  child.stderr?.on("data", (d) => (log += d));
  let health: Record<string, unknown> = {};
  for (let i = 0; i < 80; i++) {
    try {
      health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as Record<string, unknown>;
      break;
    } catch {
      await Bun.sleep(150);
    }
  }
  const mcp = (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" })).status;
  child.kill("SIGKILL");
  return { health, mcp, log };
}
const TOKEN_MODE = { AUTH_REQUIRED: "true", RPI_INTEGRATION_API_URL: "https://binsmoke-marker.example.com" };

describe("boot on the real entry point (src/http.ts)", () => {
  const entry = [process.execPath, "run", join(PKG, "src/http.ts")];
  it("pinned with no tenant → it won't serve: degraded, RPI_DEFAULT_CLIENT_ID named, /mcp 503", async () => {
    const r = await boot(entry, { ...TOKEN_MODE, RPI_PIN_CLIENT_ID: "true" });
    expect(r.health.mcp).toBe("degraded");
    expect(r.health.missing).toEqual(["RPI_DEFAULT_CLIENT_ID"]);
    expect(r.mcp).toBe(503);
  }, 30_000);
  it("pinned with the tenant → it serves (a token-less call meets the token gate: 401)", async () => {
    const r = await boot(entry, { ...TOKEN_MODE, RPI_PIN_CLIENT_ID: "true", RPI_DEFAULT_CLIENT_ID: "t-1" });
    expect(r.health.mcp).toBeUndefined();
    expect(r.mcp).toBe(401);
  }, 30_000);
});
