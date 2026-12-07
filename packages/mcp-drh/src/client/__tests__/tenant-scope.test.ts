/**
 * Per-call tenant scope (DRHApiClient perCallTenant; DRH_TENANT_SCOPE=per-call, token
 * mode + the pin): the pinned tenant stays the DEFAULT, and a call made with the
 * caller's token may name another tenant — sent as is (Authorization = the caller's
 * token, X-ClientId = that tenant), the way DRH's own UI sends its selected client.
 * DRH decides; a refusal for that tenant comes back as a clear answer. A token-less
 * call (the account) never leaves the default. A non-default tenant's default
 * database is that tenant's own (GET /databases/default), never the configured one.
 */
import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test";
import { DRHAuthService } from "../drh-auth.js";
import { DRHApiClient } from "../drh-api.js";

const BASE = "https://drh.example.test";
const realFetch = globalThis.fetch;
type Call = { path: string; tenant: string | null; auth: string | null };
let calls: Call[];
/** The tenants DRH serves to each caller token (anything else → 403 from "DRH"). */
let members: Record<string, string[]>;

beforeEach(() => {
  calls = [];
  members = { "user-1": ["the-tenant", "tenant-b"], "user-2": ["the-tenant"] };
  globalThis.fetch = mock(async (url: string, init?: RequestInit) => {
    const u = new URL(String(url));
    const h = new Headers(init?.headers);
    const auth = h.get("authorization");
    const tenant = h.get("x-clientid");
    calls.push({ path: u.pathname, tenant, auth });
    if (u.pathname === "/api/v2/auth/signon") return Response.json({ accessToken: "proxy-1" });
    const token = (auth ?? "").replace(/^Bearer /, "");
    if (token !== "proxy-1" && !(members[token] ?? []).includes(tenant ?? "")) return new Response("{}", { status: 403, statusText: "Forbidden" });
    if (u.pathname === "/api-op/v1/databases/default") return Response.json({ databaseId: tenant === "tenant-b" ? 42 : 7, name: "db" });
    return Response.json({ sent: tenant });
  }) as unknown as typeof fetch;
});
afterEach(() => void (globalThis.fetch = realFetch));

function client(opts: { pin?: boolean; perCall?: boolean } = {}) {
  return new DRHApiClient(BASE, new DRHAuthService(BASE, "svc", "pw", 300), "the-tenant", 7, opts.pin ?? true, opts.perCall ?? true);
}
const dataCalls = () => calls.filter((c) => c.path.startsWith("/api-op/"));

describe("per-call tenant scope: the default tenant", () => {
  it("no clientId → the default tenant", async () => {
    expect(await client().request("GET", "/api-op/v1/sources", { userToken: "user-2" })).toEqual({ sent: "the-tenant" });
  });
  it("the default named (any case/space) → the default", async () => {
    expect(await client().request("GET", "/api-op/v1/sources", { clientId: " THE-TENANT ", userToken: "user-2" })).toEqual({ sent: "the-tenant" });
  });
});

describe("per-call tenant scope: another tenant is sent as is, with the caller's token", () => {
  it("one call → exactly one DRH request: the caller's token + that tenant (no pre-check)", async () => {
    expect(await client().request("GET", "/api-op/v1/sources", { clientId: "tenant-b", userToken: "user-1" })).toEqual({ sent: "tenant-b" });
    expect(calls).toEqual([{ path: "/api-op/v1/sources", tenant: "tenant-b", auth: "Bearer user-1" }]);
  });
  it("DRH refuses the tenant for this caller (403) → a clear answer naming the fix", async () => {
    await expect(client().request("GET", "/api-op/v1/sources", { clientId: "tenant-b", userToken: "user-2" })).rejects.toThrow(
      "The Data Readiness Hub refused this tenant for your sign-in (HTTP 403) — select one of your tenants (set_active_tenant), then try again.",
    );
  });
  it("no caller token (the account) → refused as pinned; nothing sent", async () => {
    await expect(client().request("GET", "/api-op/v1/sources", { clientId: "tenant-b" })).rejects.toThrow(/pinned to its configured tenant/);
    expect(calls).toEqual([]);
  });
  it("an opts.headers X-ClientId can't move the call to another tenant", async () => {
    expect(await client().request("GET", "/api-op/v1/sources", { userToken: "user-1", headers: { "X-ClientId": "tenant-b" } })).toEqual({ sent: "the-tenant" });
  });
});

describe("the pinned scope (per-call off) is unchanged", () => {
  it("another tenant is refused, whatever the caller; nothing sent", async () => {
    await expect(client({ perCall: false }).request("GET", "/api-op/v1/sources", { clientId: "tenant-b", userToken: "user-1" })).rejects.toThrow(
      /pinned to its configured tenant \(DRH_PIN_CLIENT_ID\)/,
    );
    expect(calls).toEqual([]);
  });
  it("a refusal in the default tenant keeps the plain error (no tenant hint)", async () => {
    members["user-2"] = [];
    await expect(client({ perCall: false }).request("GET", "/api-op/v1/sources", { userToken: "user-2" })).rejects.toThrow(/DRH GET \/api-op\/v1\/sources failed/);
  });
});

describe("the default database follows the call's tenant", () => {
  it("default tenant → the configured DRH_DEFAULT_DATABASE_ID, nothing asked", async () => {
    expect(await client().getDefaultDatabaseId(undefined, "user-1")).toBe(7);
    expect(calls).toEqual([]);
  });
  it("another tenant → THAT tenant's default database, asked as the caller; never the configured id", async () => {
    expect(await client().getDefaultDatabaseId("tenant-b", "user-1")).toBe(42);
    expect(dataCalls()).toEqual([{ path: "/api-op/v1/databases/default", tenant: "tenant-b", auth: "Bearer user-1" }]);
  });
  it("kept per tenant (one lookup), and the account still can't use it", async () => {
    const c = client();
    expect(await c.getDefaultDatabaseId("tenant-b", "user-1")).toBe(42);
    expect(await c.getDefaultDatabaseId("tenant-b", "user-1")).toBe(42);
    expect(dataCalls().length).toBe(1);
    await expect(c.getDefaultDatabaseId("tenant-b", undefined)).rejects.toThrow(/pinned to its configured tenant/);
  });
  it("DRH refuses the lookup for this caller → the clear refusal", async () => {
    await expect(client().getDefaultDatabaseId("tenant-b", "user-2")).rejects.toThrow(/refused this tenant for your sign-in \(HTTP 403\)/);
  });
});
