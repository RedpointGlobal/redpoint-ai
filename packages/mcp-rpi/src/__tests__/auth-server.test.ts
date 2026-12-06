/**
 * Which authorization server MCP OAuth clients are pointed at (client/auth-server.ts),
 * from RPI's login settings — every entry shape RPI emits (its LoginSettings model):
 * Native, OpenID (Keycloak / Okta) and Microsoft (Entra; RPI's
 * GetMicrosoftLoginSettings). Through discovery to the RFC 9728 PRM and the 401
 * challenge, and the boot read itself: anonymous and bounded.
 */
import { describe, it, expect, afterEach } from "bun:test";
import { Hono } from "hono";
import { authHealth, discoverAuthServer, microsoftAuthServer } from "../client/auth-server.js";
import { buildProtectedResourceMetadata, DEFAULT_MCP_SCOPES } from "../oauth-metadata.js";
import { createRpiAuthMiddleware } from "../middleware/auth.js";
import { RPIAuthService, LOGIN_SETTINGS_TIMEOUT_MS } from "../client/rpi-auth.js";
import type { LoginSetting } from "../client/oidc-discovery.js";

// ── RPI's entry shapes (Shared/Security/LoginSettings.cs; enum Native=0, OpenID=1, Microsoft=2) ──
const NATIVE: LoginSetting = { authenticationType: "Native", name: "Redpoint Credentials", isExternal: false };
const KEYCLOAK: LoginSetting = {
  authenticationType: "OpenID",
  name: "Keycloak",
  isExternal: true,
  authorizationHost: "https://kc.example.test/auth/realms/redpoint-mercury",
  audience: "rpi-api",
};
const ENTRA_TENANT = "11111111-2222-3333-4444-555555555555";
const ENTRA_API_APP = "66666666-7777-8888-9999-000000000000";
const MICROSOFT: LoginSetting = {
  authenticationType: "Microsoft",
  name: "Microsoft",
  isExternal: true,
  authorizationHost: `https://sts.windows.net/${ENTRA_TENANT}/`,
  clientID: ENTRA_API_APP,
  clientSideClientID: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  audience: `api://${ENTRA_API_APP}`,
  tenantID: ENTRA_TENANT,
  openIDCustomScopes: [`api://${ENTRA_API_APP}/Interaction.Clients`],
  enableRefreshTokens: true,
};

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));
/** Keycloak's discovery document, served for the OpenID entry's authority. */
function serveKeycloakDiscovery() {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://kc.example.test/auth/realms/redpoint-mercury/.well-known/openid-configuration") {
      return Response.json({ issuer: "https://kc.example.test/auth/realms/redpoint-mercury", jwks_uri: "https://kc.example.test/auth/realms/redpoint-mercury/certs" });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}
/** A login-settings source that counts its reads. */
function source(settings: LoginSetting[] | Error) {
  const s = { reads: 0, async getLoginSettings() { s.reads++; if (settings instanceof Error) throw settings; return settings; } };
  return s;
}

describe("discoverAuthServer — every entry shape RPI emits", () => {
  it("OpenID (Keycloak) → its discovered issuer, the default MCP scopes, and a JWKS verifier config", async () => {
    serveKeycloakDiscovery();
    const s = source([NATIVE, KEYCLOAK]);
    expect((await discoverAuthServer(s)).server).toEqual({
      kind: "openid",
      issuer: "https://kc.example.test/auth/realms/redpoint-mercury",
      scopes: [...DEFAULT_MCP_SCOPES],
      oidc: { issuer: "https://kc.example.test/auth/realms/redpoint-mercury", jwksUri: "https://kc.example.test/auth/realms/redpoint-mercury/certs", audience: "rpi-api" },
    });
  });
  it("Microsoft (Entra) → the tenant's v2.0 authority, RPI's Interaction API scope + the OIDC scopes, RPI's client app id; settings read ONCE", async () => {
    const s = source([NATIVE, MICROSOFT]);
    expect((await discoverAuthServer(s)).server).toEqual({
      kind: "microsoft",
      issuer: `https://login.microsoftonline.com/${ENTRA_TENANT}/v2.0`,
      scopes: [`api://${ENTRA_API_APP}/Interaction.Clients`, "openid", "profile", "offline_access"],
      apiScopes: [`api://${ENTRA_API_APP}/Interaction.Clients`],
      tenantId: ENTRA_TENANT,
      clientId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    });
    expect(s.reads).toBe(1);
  });
  it("the Microsoft type as RPI's enum NUMBER (2) is recognized too", () => {
    expect(microsoftAuthServer([{ ...MICROSOFT, authenticationType: 2 as unknown as string }])?.kind).toBe("microsoft");
  });
  it("OpenID AND Microsoft listed → OpenID wins (the prior behavior; it has a local verifier)", async () => {
    serveKeycloakDiscovery();
    expect((await discoverAuthServer(source([MICROSOFT, KEYCLOAK]))).server?.kind).toBe("openid");
  });
  it("Native only → null (nothing to advertise)", async () => {
    expect((await discoverAuthServer(source([NATIVE]))).server).toBeNull();
  });
  it("the login settings can't be read → null, never a throw", async () => {
    expect((await discoverAuthServer(source(new Error("login settings timed out after 10s")))).server).toBeNull();
  });
  it("a Microsoft entry without a tenant, with a tenant that isn't one, or without the Interaction API scope → null", () => {
    expect(microsoftAuthServer([{ ...MICROSOFT, tenantID: "" }])).toBeNull();
    expect(microsoftAuthServer([{ ...MICROSOFT, tenantID: "evil.example/../x" }])).toBeNull();
    expect(microsoftAuthServer([{ ...MICROSOFT, openIDCustomScopes: [] }])).toBeNull();
    expect(microsoftAuthServer([{ ...MICROSOFT, clientSideClientID: undefined }])?.clientId).toBeNull();
  });
});

describe("the PRM and the 401 challenge carry the advertised server's scopes", () => {
  const entra = microsoftAuthServer([MICROSOFT])!;
  function app(scopes?: readonly string[]) {
    const a = new Hono();
    a.get("/prm", (c) => c.json(buildProtectedResourceMetadata(c.req, entra.issuer, scopes)));
    a.use("/mcp", createRpiAuthMiddleware({} as RPIAuthService, true, null, true, null, scopes));
    a.post("/mcp", (c) => c.text("ok"));
    return a;
  }
  it("Entra: authorization_servers = the v2.0 authority; scopes_supported = the Interaction API scope + openid profile offline_access", async () => {
    const doc = (await (await app(entra.scopes).request("http://mcp.example.test/prm")).json()) as Record<string, unknown>;
    expect(doc.authorization_servers).toEqual([`https://login.microsoftonline.com/${ENTRA_TENANT}/v2.0`]);
    expect(doc.scopes_supported).toEqual([`api://${ENTRA_API_APP}/Interaction.Clients`, "openid", "profile", "offline_access"]);
  });
  it("Entra: a token-less /mcp → 401 whose WWW-Authenticate names the Interaction API scope", async () => {
    const res = await app(entra.scopes).request("http://mcp.example.test/mcp", { method: "POST" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe(
      `Bearer resource_metadata="http://mcp.example.test/.well-known/oauth-protected-resource/mcp", scope="api://${ENTRA_API_APP}/Interaction.Clients openid profile offline_access"`,
    );
  });
  it("no scopes given (OpenID) → the default MCP scopes, as before", async () => {
    const doc = (await (await app().request("http://mcp.example.test/prm")).json()) as Record<string, unknown>;
    expect(doc.scopes_supported).toEqual([...DEFAULT_MCP_SCOPES]);
    const res = await app().request("http://mcp.example.test/mcp", { method: "POST" });
    expect(res.headers.get("WWW-Authenticate")).toContain(`scope="${DEFAULT_MCP_SCOPES.join(" ")}"`);
  });
});

describe("the boot read of RPI's login settings — anonymous and bounded", () => {
  it("sent with NO Authorization header and no cookie (RPI's admin filter refuses only an authenticated non-admin)", async () => {
    let sent: Headers | null = null;
    globalThis.fetch = (async (_u: string | URL | Request, init?: RequestInit) => {
      sent = new Headers(init?.headers);
      return Response.json({ settings: [NATIVE, MICROSOFT] });
    }) as typeof fetch;
    const settings = await new RPIAuthService("https://rpi.example.test", "cid", "sec", "native.user", "pw").getLoginSettings();
    expect(settings.map((s) => s.authenticationType)).toEqual(["Native", "Microsoft"]);
    expect(sent!.get("authorization")).toBeNull();
    expect(sent!.get("cookie")).toBeNull();
  });
  it("a stalled RPI → a timeout error after LOGIN_SETTINGS_TIMEOUT_MS (never a hang); bounded at ≤ 10 s", async () => {
    expect(LOGIN_SETTINGS_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
    globalThis.fetch = (async (_u: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }))))) as typeof fetch;
    const realTimeout = AbortSignal.timeout;
    AbortSignal.timeout = () => realTimeout(20);
    try {
      await expect(new RPIAuthService("https://rpi.example.test").getLoginSettings()).rejects.toThrow(`login settings timed out after ${LOGIN_SETTINGS_TIMEOUT_MS / 1000}s`);
    } finally {
      AbortSignal.timeout = realTimeout;
    }
  });
});

describe("the typed discovery outcome — what /health reports", () => {
  it("ok / openid", async () => {
    serveKeycloakDiscovery();
    expect(authHealth(await discoverAuthServer(source([NATIVE, KEYCLOAK])))).toEqual({ status: "ok", provider: "openid", reason: null });
  });
  it("ok / microsoft", async () => {
    expect(authHealth(await discoverAuthServer(source([NATIVE, MICROSOFT])))).toEqual({ status: "ok", provider: "microsoft", reason: null });
  });
  it("no-provider: RPI answered with no OpenID / Microsoft entry — or an incomplete Microsoft one", async () => {
    expect(authHealth(await discoverAuthServer(source([NATIVE])))).toEqual({ status: "no-provider", provider: null, reason: "RPI lists no OpenID or Microsoft login provider" });
    expect(authHealth(await discoverAuthServer(source([{ ...MICROSOFT, tenantID: "" }])))).toEqual({
      status: "no-provider",
      provider: "microsoft",
      reason: "the Microsoft entry lacks a tenantID or the Interaction API scope (openIDCustomScopes)",
    });
  });
  it("unreachable WITH the named read error as the reason (the login settings couldn't be read)", async () => {
    expect(authHealth(await discoverAuthServer(source(new Error("login settings timed out after 10s"))))).toEqual({ status: "unreachable", provider: null, reason: "login settings timed out after 10s" });
  });
  it("unreachable / openid: an OpenID entry whose provider can't be discovered", async () => {
    globalThis.fetch = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
    const d = authHealth(await discoverAuthServer(source([NATIVE, KEYCLOAK])));
    expect([d.status, d.provider]).toEqual(["unreachable", "openid"]);
    expect(d.reason).toContain("could not be discovered");
  });
  it("the outcome is read ONCE (discovery reuses the single login-settings read)", async () => {
    serveKeycloakDiscovery();
    const s = source([NATIVE, KEYCLOAK]);
    await discoverAuthServer(s);
    expect(s.reads).toBe(1);
  });
});
