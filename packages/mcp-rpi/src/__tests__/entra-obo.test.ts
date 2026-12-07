/**
 * The server's own Entra app (../entra-obo.ts), deterministic and offline: the mode gate
 * (readEntraConfig), local validation of an inbound token for this app only, the OBO
 * error classifier, and the On-Behalf-Of exchanger — success, the bounded cache, each
 * failure kind answered once (never retried), and each credential kind. fetch, the
 * signing keys and the clock are stubs; no network.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { SignJWT, createLocalJWKSet, decodeJwt, decodeProtectedHeader, exportJWK, generateKeyPair, type JWK } from "jose";
import {
  MCP_ACCESS_SCOPE,
  OBO_EXPIRY_MARGIN_SEC,
  OBO_TIMEOUT_MS,
  classifyOboError,
  createEntraValidator,
  createOboExchanger,
  entraIssuer,
  entraJwksUri,
  entraScopes,
  entraTenantProblem,
  entraTokenEndpoint,
  readEntraConfig,
  type EntraCredential,
} from "../entra-obo.js";

const TENANT = "11111111-2222-3333-4444-555555555555";
const APP = "08e0735c-8c97-49ed-b874-3123d58a1824";
const URI = "https://mcp.example.test/mcp";
const API_SCOPE = "api://66666666-7777-8888-9999-000000000000/Interaction.Clients";
const temps: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "rp-entra-"));
  temps.push(d);
  return d;
};
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe("readEntraConfig — the mode gate (the names the deployment already sets)", () => {
  const WI = { RPI_MCP_ENTRA_APP_ID: APP, RPI_MCP_ENTRA_CREDENTIAL: "workloadIdentity", AZURE_FEDERATED_TOKEN_FILE: "/var/run/secrets/azure/tokens/azure-identity-token", AZURE_CLIENT_ID: APP, AZURE_TENANT_ID: TENANT };
  it("nothing set → off; the AKS workload-identity variables ALONE are not intent → off", () => {
    expect(readEntraConfig({})).toEqual({ mode: "off" });
    expect(readEntraConfig({ AZURE_FEDERATED_TOKEN_FILE: "/f", AZURE_CLIENT_ID: APP, AZURE_TENANT_ID: TENANT })).toEqual({ mode: "off" });
  });
  it("workloadIdentity (as an AKS workload-identity deployment runs it): the federated token file, the app id, the workload tenant", () => {
    expect(readEntraConfig(WI)).toEqual({ mode: "on", config: { clientId: APP, credential: { kind: "federated", file: WI.AZURE_FEDERATED_TOKEN_FILE }, workloadTenantId: TENANT } });
    expect(readEntraConfig({ ...WI, AZURE_CLIENT_ID: "", AZURE_TENANT_ID: "" })).toMatchObject({ mode: "on", config: { workloadTenantId: null } });
    expect(readEntraConfig({ ...WI, AZURE_CLIENT_ID: APP.toUpperCase() }).mode).toBe("on");
  });
  it("certificate / secret: their files, or the secret itself", () => {
    const base = { RPI_MCP_ENTRA_APP_ID: APP };
    const cases: Array<[Record<string, string>, EntraCredential]> = [
      [{ RPI_MCP_ENTRA_CREDENTIAL: "certificate", RPI_MCP_ENTRA_CLIENT_CERTIFICATE_FILE: "/c.pem" }, { kind: "certificate", file: "/c.pem" }],
      [{ RPI_MCP_ENTRA_CREDENTIAL: "secret", RPI_MCP_ENTRA_CLIENT_SECRET_FILE: "/s" }, { kind: "secret-file", file: "/s" }],
      [{ RPI_MCP_ENTRA_CREDENTIAL: "secret", RPI_MCP_ENTRA_CLIENT_SECRET: "s3cr3t-value" }, { kind: "secret", value: "s3cr3t-value" }],
    ];
    for (const [cred, credential] of cases) expect(readEntraConfig({ ...base, ...cred })).toEqual({ mode: "on", config: { clientId: APP, credential, workloadTenantId: null } });
  });
  const INVALID: Array<[string, Record<string, string>, string]> = [
    ["the credential without the app id", { RPI_MCP_ENTRA_CREDENTIAL: "workloadIdentity" }, "RPI_MCP_ENTRA_CREDENTIAL is set but RPI_MCP_ENTRA_APP_ID is not"],
    ["the app id without a credential", { RPI_MCP_ENTRA_APP_ID: APP }, "RPI_MCP_ENTRA_APP_ID is set but RPI_MCP_ENTRA_CREDENTIAL is not"],
    ["a malformed app id", { RPI_MCP_ENTRA_APP_ID: "not-a-guid", RPI_MCP_ENTRA_CREDENTIAL: "secret", RPI_MCP_ENTRA_CLIENT_SECRET: "x" }, "not an application (client) id"],
    ["an unknown credential kind", { RPI_MCP_ENTRA_APP_ID: APP, RPI_MCP_ENTRA_CREDENTIAL: "password" }, "must be one of workloadIdentity | certificate | secret"],
    ["workloadIdentity without the token file", { RPI_MCP_ENTRA_APP_ID: APP, RPI_MCP_ENTRA_CREDENTIAL: "workloadIdentity" }, "AZURE_FEDERATED_TOKEN_FILE is not set"],
    ["workloadIdentity on ANOTHER app (AZURE_CLIENT_ID)", { ...WI, AZURE_CLIENT_ID: "99999999-0000-0000-0000-000000000000" }, "AZURE_CLIENT_ID (the workload identity's app) is not RPI_MCP_ENTRA_APP_ID"],
    ["certificate without its file", { RPI_MCP_ENTRA_APP_ID: APP, RPI_MCP_ENTRA_CREDENTIAL: "certificate" }, "RPI_MCP_ENTRA_CLIENT_CERTIFICATE_FILE is not set"],
    ["secret with neither", { RPI_MCP_ENTRA_APP_ID: APP, RPI_MCP_ENTRA_CREDENTIAL: "secret" }, "neither RPI_MCP_ENTRA_CLIENT_SECRET_FILE nor RPI_MCP_ENTRA_CLIENT_SECRET"],
    ["secret with both", { RPI_MCP_ENTRA_APP_ID: APP, RPI_MCP_ENTRA_CREDENTIAL: "secret", RPI_MCP_ENTRA_CLIENT_SECRET_FILE: "/s", RPI_MCP_ENTRA_CLIENT_SECRET: "s3cr3t-value" }, "not both"],
  ];
  for (const [label, env, error] of INVALID)
    it(`${label} → invalid (refused at boot), never echoing a secret`, () => {
      const r = readEntraConfig(env);
      expect(r).toMatchObject({ mode: "invalid", error: expect.stringContaining(error) });
      expect(JSON.stringify(r)).not.toContain("s3cr3t-value");
    });
  it("entraTenantProblem: the workload tenant must be RPI's tenant (case aside); none set → no problem", () => {
    const cfg = (workloadTenantId: string | null) => ({ clientId: APP, credential: { kind: "federated" as const, file: "/f" }, workloadTenantId });
    expect(entraTenantProblem(cfg(TENANT), TENANT)).toBeNull();
    expect(entraTenantProblem(cfg(TENANT.toUpperCase()), TENANT)).toBeNull();
    expect(entraTenantProblem(cfg(null), TENANT)).toBeNull();
    expect(entraTenantProblem(cfg("99999999-0000-0000-0000-000000000000"), TENANT)).toContain("AZURE_TENANT_ID (the workload identity's tenant) is not RPI's Entra tenant");
  });
  it("the advertised URLs and scopes (the resource = this server's /mcp URL; offline_access so clients keep a refresh token)", () => {
    expect(entraIssuer(TENANT)).toBe(`https://login.microsoftonline.com/${TENANT}/v2.0`);
    expect(entraJwksUri(TENANT)).toBe(`https://login.microsoftonline.com/${TENANT}/discovery/v2.0/keys`);
    expect(entraTokenEndpoint(TENANT)).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`);
    expect(entraScopes(URI)).toEqual([`${URI}/MCP.Access`, "offline_access"]);
  });
});

describe("createEntraValidator — only a token issued for this app", () => {
  let key: CryptoKey;
  let otherKey: CryptoKey;
  let keys: ReturnType<typeof createLocalJWKSet>;
  beforeAll(async () => {
    const pair = await generateKeyPair("RS256");
    key = pair.privateKey as CryptoKey;
    otherKey = (await generateKeyPair("RS256")).privateKey as CryptoKey;
    keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" } as JWK] });
  });
  const now = () => Math.floor(Date.now() / 1000);
  const sign = (o: { iss?: string; aud?: string; tid?: string; scp?: string | null; roles?: string[]; exp?: number | null; nbf?: number; key?: CryptoKey; alg?: string } = {}) => {
    const claims: Record<string, unknown> = { tid: o.tid ?? TENANT, oid: "user-oid-1" };
    if (o.scp !== null) claims.scp = o.scp ?? MCP_ACCESS_SCOPE;
    if (o.roles) claims.roles = o.roles;
    if (o.nbf !== undefined) claims.nbf = o.nbf;
    const j = new SignJWT(claims).setProtectedHeader({ alg: o.alg ?? "RS256", kid: "k1" }).setIssuer(o.iss ?? entraIssuer(TENANT)).setAudience(o.aud ?? APP).setIssuedAt();
    if (o.exp !== null) j.setExpirationTime(o.exp ?? now() + 300);
    return j.sign(o.key ?? key);
  };
  const v = () => createEntraValidator({ tenantId: TENANT, clientId: APP, keys });

  it("signed by the tenant's key, v2 issuer, aud = this app, tid, scp with MCP.Access (among others) → ok", async () => {
    expect(await v()(await sign())).toMatchObject({ ok: true });
    expect(await v()(await sign({ scp: `User.Read ${MCP_ACCESS_SCOPE}` }))).toMatchObject({ ok: true });
  });
  const REJECTS: Array<[string, () => Promise<string>]> = [
    ["an RPI-audience token (aud api://<API app>)", () => sign({ aud: "api://66666666-7777-8888-9999-000000000000" })],
    ["another app's audience", () => sign({ aud: "99999999-0000-0000-0000-000000000000" })],
    ["the v1 issuer (sts.windows.net)", () => sign({ iss: `https://sts.windows.net/${TENANT}/` })],
    ["another tenant's issuer", () => sign({ iss: entraIssuer("99999999-0000-0000-0000-000000000000") })],
    ["another tid", () => sign({ tid: "99999999-0000-0000-0000-000000000000" })],
    ["no MCP.Access in scp", () => sign({ scp: "User.Read" })],
    ["an app-only token (roles, no scp)", () => sign({ scp: null, roles: ["MCP.Access"] })],
    ["expired", () => sign({ exp: now() - 5 })],
    ["no exp", () => sign({ exp: null })],
    ["not yet valid (nbf in the future)", () => sign({ nbf: now() + 600 })],
    ["another key", () => sign({ key: otherKey })],
    ["not a JWT", async () => "opaque-token"],
  ];
  for (const [label, make] of REJECTS) it(`${label} → refused`, async () => expect(await v()(await make())).toMatchObject({ ok: false }));
  it("HS256 (not the tenant's algorithm) → refused", async () => {
    const t = await new SignJWT({ tid: TENANT, scp: MCP_ACCESS_SCOPE }).setProtectedHeader({ alg: "HS256" }).setIssuer(entraIssuer(TENANT)).setAudience(APP).setIssuedAt().setExpirationTime("5m").sign(new TextEncoder().encode("a-shared-secret-of-thirty-two-bytes!"));
    expect(await v()(t)).toMatchObject({ ok: false });
  });
});

describe("classifyOboError — Entra's error answer → one kind (pure)", () => {
  const table: Array<[Record<string, unknown>, string]> = [
    [{ error: "invalid_grant", error_codes: [65001] }, "consent"],
    [{ error: "invalid_grant", error_description: "AADSTS65004: User declined to consent" }, "consent"],
    [{ error: "invalid_grant", error_codes: [50076] }, "claims"],
    [{ error: "interaction_required", error_codes: [50079] }, "claims"],
    [{ error: "invalid_grant", claims: '{"access_token":{"capolids":{"essential":true}}}' }, "claims"],
    [{ error: "interaction_required" }, "claims"],
    [{ error: "invalid_client", error_codes: [7000215] }, "misconfigured"],
    [{ error: "invalid_client", error_description: "AADSTS7000218: The request body must contain client_assertion or client_secret" }, "misconfigured"],
    [{ error: "invalid_client", error_codes: [700027] }, "misconfigured"],
    [{ error: "invalid_request", error_codes: [700016] }, "misconfigured"],
    [{ error: "invalid_scope", error_codes: [70011] }, "misconfigured"],
    [{ error: "unauthorized_client" }, "misconfigured"],
    [{ error: "invalid_grant", error_codes: [50013] }, "reauth"],
    [{ error: "invalid_grant", error_description: "AADSTS500133: Assertion is not within its valid time range" }, "reauth"],
    [{}, "reauth"],
  ];
  it("consent / claims / misconfigured / reauth from error + error_codes / AADSTS in the description", () => {
    for (const [body, kind] of table) expect([JSON.stringify(body), classifyOboError(body)]).toEqual([JSON.stringify(body), kind]);
  });
});

describe("createOboExchanger — one POST per cache miss, a bounded cache, every failure answered once", () => {
  const INBOUND = "inbound.jwt.value";
  type Call = { url: string; body: URLSearchParams; timeout: boolean };
  const stub = (respond: (n: number) => Response | Promise<Response>) => {
    const calls: Call[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), body: new URLSearchParams(String(init.body)), timeout: init.signal instanceof AbortSignal });
      return respond(calls.length);
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  };
  const ok = (token = "obo-token-1", expires = 3600) => Response.json({ token_type: "Bearer", access_token: token, expires_in: expires });
  const make = (fetchImpl: typeof fetch, extra: Partial<Parameters<typeof createOboExchanger>[0]> = {}) =>
    createOboExchanger({ tenantId: TENANT, clientId: APP, scope: API_SCOPE, credential: { kind: "secret", value: "s3cr3t-value" }, fetchImpl, ...extra });

  it("success: the request is the On-Behalf-Of grant for RPI's scope, the inbound token as the assertion, a fixed timeout", async () => {
    const s = stub(() => ok());
    expect(await make(s.fetchImpl).exchange(INBOUND)).toEqual({ kind: "ok", token: "obo-token-1" });
    expect(s.calls).toHaveLength(1);
    const c = s.calls[0]!;
    expect(c.url).toBe(entraTokenEndpoint(TENANT));
    expect(Object.fromEntries(c.body)).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      client_id: APP,
      assertion: INBOUND,
      scope: API_SCOPE,
      requested_token_use: "on_behalf_of",
      client_secret: "s3cr3t-value",
    });
    expect(c.timeout).toBe(true);
    expect(OBO_TIMEOUT_MS).toBe(10_000);
  });
  it("cached per inbound token until exp − 60 s, then exchanged again; another user's token is its own entry", async () => {
    let t = 1_000_000;
    const s = stub((n) => ok(`obo-${n}`, 3600));
    const x = make(s.fetchImpl, { now: () => t });
    expect(await x.exchange(INBOUND)).toEqual({ kind: "ok", token: "obo-1" });
    expect(x.cached(INBOUND)).toBe(true);
    t += (3600 - OBO_EXPIRY_MARGIN_SEC) * 1000 - 1;
    expect(await x.exchange(INBOUND)).toEqual({ kind: "ok", token: "obo-1" });
    expect(s.calls).toHaveLength(1);
    t += 1;
    expect(x.cached(INBOUND)).toBe(false);
    expect(await x.exchange(INBOUND)).toEqual({ kind: "ok", token: "obo-2" });
    expect(await x.exchange("another.user.token")).toEqual({ kind: "ok", token: "obo-3" });
    expect(s.calls).toHaveLength(3);
  });
  it("a token living less than the margin is used but not cached", async () => {
    const s = stub(() => ok("short", 30));
    const x = make(s.fetchImpl);
    expect(await x.exchange(INBOUND)).toEqual({ kind: "ok", token: "short" });
    expect(x.size()).toBe(0);
  });
  it("bounded: past the limit the oldest entries go first", async () => {
    const s = stub((n) => ok(`obo-${n}`));
    const x = make(s.fetchImpl, { maxEntries: 3 });
    for (const u of ["a", "b", "c", "d"]) await x.exchange(u);
    expect(x.size()).toBe(3);
    expect(x.cached("a")).toBe(false);
    expect(x.cached("d")).toBe(true);
  });
  const FAILS: Array<[string, () => Response | Promise<Response>, string]> = [
    ["503", () => new Response("", { status: 503 }), "unavailable"],
    ["500", () => new Response("", { status: 500 }), "unavailable"],
    ["429", () => new Response("", { status: 429 }), "unavailable"],
    ["408", () => new Response("", { status: 408 }), "unavailable"],
    ["an unparseable 400", () => new Response("<html>", { status: 400 }), "unavailable"],
    ["a 200 without a token", () => Response.json({ token_type: "Bearer" }), "unavailable"],
    ["consent missing (65001)", () => Response.json({ error: "invalid_grant", error_codes: [65001] }, { status: 400 }), "consent"],
    ["MFA step-up (50076)", () => Response.json({ error: "invalid_grant", error_codes: [50076], claims: "{}" }, { status: 400 }), "claims"],
    ["the assertion expired (500133)", () => Response.json({ error: "invalid_grant", error_codes: [500133] }, { status: 400 }), "reauth"],
    ["our credential is wrong (7000215)", () => Response.json({ error: "invalid_client", error_codes: [7000215] }, { status: 401 }), "misconfigured"],
  ];
  for (const [label, respond, kind] of FAILS) {
    it(`${label} → ${kind}, ONE request (no retry), nothing cached`, async () => {
      const s = stub(respond);
      const x = make(s.fetchImpl);
      const r = await x.exchange(INBOUND);
      expect(r.kind).toBe(kind);
      expect(s.calls).toHaveLength(1);
      expect(x.size()).toBe(0);
      expect(JSON.stringify(r)).not.toContain("s3cr3t-value");
      expect(JSON.stringify(r)).not.toContain(INBOUND);
    });
  }
  it("unreachable / timed out (fetch throws) → unavailable, one attempt; the next call asks again", async () => {
    let n = 0;
    const fetchImpl = (async () => {
      n++;
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch;
    const x = make(fetchImpl);
    expect(await x.exchange(INBOUND)).toEqual({ kind: "unavailable", detail: "Entra's token endpoint unreachable or timed out" });
    expect(await x.exchange(INBOUND)).toMatchObject({ kind: "unavailable" });
    expect(n).toBe(2);
  });
  it("the failure detail names Entra's error and codes only", async () => {
    const s = stub(() => Response.json({ error: "invalid_grant", error_codes: [65001], error_description: "AADSTS65001: The user or administrator has not consented. Trace ID: x" }, { status: 400 }));
    expect(await make(s.fetchImpl).exchange(INBOUND)).toEqual({ kind: "consent", detail: "Entra 400 invalid_grant [65001]" });
  });

  describe("the credential kinds", () => {
    it("federated: the token file is the client assertion, re-read on every request (the kubelet rotates it)", async () => {
      const d = temp();
      const file = join(d, "token");
      writeFileSync(file, "federated-1\n");
      const s = stub((n) => ok(`obo-${n}`));
      const x = make(s.fetchImpl, { credential: { kind: "federated", file } });
      await x.exchange("u1");
      writeFileSync(file, "federated-2");
      await x.exchange("u2");
      expect(s.calls.map((c) => [c.body.get("client_assertion_type"), c.body.get("client_assertion"), c.body.has("client_secret")])).toEqual([
        ["urn:ietf:params:oauth:client-assertion-type:jwt-bearer", "federated-1", false],
        ["urn:ietf:params:oauth:client-assertion-type:jwt-bearer", "federated-2", false],
      ]);
    });
    it("secret file: client_secret from the file", async () => {
      const d = temp();
      writeFileSync(join(d, "s"), "file-secret\n");
      const s = stub(() => ok());
      await make(s.fetchImpl, { credential: { kind: "secret-file", file: join(d, "s") } }).exchange(INBOUND);
      expect(s.calls[0]!.body.get("client_secret")).toBe("file-secret");
    });
    it("an unreadable credential file → misconfigured, no request made", async () => {
      const s = stub(() => ok());
      for (const credential of [{ kind: "federated", file: "/nope/token" }, { kind: "secret-file", file: "/nope/s" }, { kind: "certificate", file: "/nope/c.pem" }] as EntraCredential[]) {
        expect(await make(s.fetchImpl, { credential }).exchange(INBOUND)).toEqual({ kind: "misconfigured", detail: `the ${credential.kind} credential could not be read` });
      }
      expect(s.calls).toHaveLength(0);
    });
    const OPENSSL = spawnSync("openssl", ["version"]).status === 0;
    it.skipIf(!OPENSSL)("certificate: a signed client assertion (RS256, x5t = the cert's SHA-1 thumbprint, iss = sub = the app, aud = the token endpoint, 5 min)", async () => {
      const d = temp();
      const pem = join(d, "c.pem");
      expect(spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=rpi-mcp-test", "-days", "1", "-keyout", join(d, "k.pem"), "-out", join(d, "cert.pem")]).status).toBe(0);
      writeFileSync(pem, readFileSync(join(d, "k.pem"), "utf8") + readFileSync(join(d, "cert.pem"), "utf8"));
      const fp = spawnSync("openssl", ["x509", "-in", join(d, "cert.pem"), "-noout", "-fingerprint", "-sha1"], { encoding: "utf8" }).stdout.split("=")[1]!.trim().replace(/:/g, "");
      const s = stub(() => ok());
      const t = 1_700_000_000_000;
      await make(s.fetchImpl, { credential: { kind: "certificate", file: pem }, now: () => t }).exchange(INBOUND);
      const body = s.calls[0]!.body;
      expect(body.get("client_assertion_type")).toBe("urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
      const jwt = body.get("client_assertion")!;
      expect(decodeProtectedHeader(jwt)).toMatchObject({ alg: "RS256", typ: "JWT", x5t: Buffer.from(fp, "hex").toString("base64url") });
      expect(decodeJwt(jwt)).toMatchObject({ iss: APP, sub: APP, aud: entraTokenEndpoint(TENANT), iat: t / 1000, nbf: t / 1000, exp: t / 1000 + 300 });
      expect(body.has("client_secret")).toBe(false);
    });
  });
});
