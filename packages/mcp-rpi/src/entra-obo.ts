/**
 * Entra sign-in for MCP clients with the server's OWN app registration (the
 * resource server + pre-registered public client), and On-Behalf-Of to RPI.
 *
 * The MCP authorization spec's three MUSTs decide the design:
 *   - the client sends resource=<MCP URL> on every authorization and token request,
 *     so the token's audience is THIS server's app, never RPI's;
 *   - the server accepts only tokens issued for itself (RPI-audience tokens are
 *     refused here: the soft-audience rule does not apply in this mode);
 *   - the server never passes the client's token through: it exchanges it
 *     On-Behalf-Of for api://<APIApplicationID>/Interaction.Clients and calls RPI
 *     with THAT token (middleware/auth.ts puts it in authInfo.token, which every
 *     tool's RPI call carries).
 *
 * Active only when configured (readEntraConfig): the app's id and its OBO credential.
 * Tenant, RPI's API app and the downstream scope come from RPI's login settings (the
 * Microsoft entry, ./client/auth-server.ts). The resource — the app's Application ID
 * URI, which is the public MCP URL — is this server's /mcp URL as the protected-resource
 * metadata already derives it (RPI_MCP_PUBLIC_URL, else the request's origin). Everything
 * here is deterministic: one token request per cache miss with a fixed timeout, no
 * retry, a bounded cache.
 */
import { createHash, createPrivateKey, randomUUID, X509Certificate, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { SignJWT, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";

/** The delegated scope the MCP app exposes; a token without it is refused. */
export const MCP_ACCESS_SCOPE = "MCP.Access";
/** One OBO token request may take this long; then RPI calls answer "Entra unavailable" (no retry). */
export const OBO_TIMEOUT_MS = 10_000;
/** The OBO cache holds at most this many users' tokens (oldest dropped first). */
export const OBO_CACHE_MAX_ENTRIES = 1000;
/** An OBO token is reused until this long before it expires. */
export const OBO_EXPIRY_MARGIN_SEC = 60;

export const ENTRA_ENV = {
  appId: "RPI_MCP_ENTRA_APP_ID",
  credential: "RPI_MCP_ENTRA_CREDENTIAL",
  federatedTokenFile: "AZURE_FEDERATED_TOKEN_FILE",
  azureClientId: "AZURE_CLIENT_ID",
  azureTenantId: "AZURE_TENANT_ID",
  certificateFile: "RPI_MCP_ENTRA_CLIENT_CERTIFICATE_FILE",
  secretFile: "RPI_MCP_ENTRA_CLIENT_SECRET_FILE",
  secret: "RPI_MCP_ENTRA_CLIENT_SECRET",
} as const;

/** RPI_MCP_ENTRA_CREDENTIAL's values: which kind of OBO credential the app uses. */
export const ENTRA_CREDENTIAL_KINDS = ["workloadIdentity", "certificate", "secret"] as const;

/** The OBO credential: exactly one kind. Never logged; only its kind is named. */
export type EntraCredential =
  | { kind: "federated"; file: string }
  | { kind: "certificate"; file: string }
  | { kind: "secret-file"; file: string }
  | { kind: "secret"; value: string };

export interface EntraConfig {
  /** The MCP server's own app registration (application / client id). */
  clientId: string;
  credential: EntraCredential;
  /** Workload identity's tenant (AZURE_TENANT_ID), checked against RPI's at boot when set. */
  workloadTenantId: string | null;
}

export type EntraConfigResult = { mode: "off" } | { mode: "on"; config: EntraConfig } | { mode: "invalid"; error: string };

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The Entra mode, from the environment (the names the deployment already sets):
 *   RPI_MCP_ENTRA_APP_ID      the MCP server's own app registration;
 *   RPI_MCP_ENTRA_CREDENTIAL  workloadIdentity | certificate | secret — its OBO credential:
 *     workloadIdentity  the standard AKS variables: AZURE_FEDERATED_TOKEN_FILE (the
 *                       client assertion), AZURE_CLIENT_ID (must be the same app, when
 *                       set), AZURE_TENANT_ID (must be RPI's tenant, checked at boot);
 *     certificate       RPI_MCP_ENTRA_CLIENT_CERTIFICATE_FILE (a PEM: key + certificate);
 *     secret            RPI_MCP_ENTRA_CLIENT_SECRET_FILE, or RPI_MCP_ENTRA_CLIENT_SECRET.
 * Off when neither RPI_MCP_ENTRA_APP_ID nor RPI_MCP_ENTRA_CREDENTIAL is set (the AKS
 * variables alone are not intent: the webhook may inject them for other reasons).
 * Anything partial or ambiguous is invalid — the server refuses to start rather than guess.
 */
export function readEntraConfig(env: Readonly<Record<string, string | undefined>> = process.env): EntraConfigResult {
  // Literal reads (env.X), so the binary env contract's check sees every key this reads.
  const appId = (env.RPI_MCP_ENTRA_APP_ID ?? "").trim();
  const kind = (env.RPI_MCP_ENTRA_CREDENTIAL ?? "").trim();
  if (!appId && !kind) return { mode: "off" };
  if (!appId) return { mode: "invalid", error: `Entra sign-in is partly configured: ${ENTRA_ENV.credential} is set but ${ENTRA_ENV.appId} is not` };
  if (!kind) return { mode: "invalid", error: `Entra sign-in is partly configured: ${ENTRA_ENV.appId} is set but ${ENTRA_ENV.credential} is not (${ENTRA_CREDENTIAL_KINDS.join(" | ")})` };
  if (!GUID.test(appId)) return { mode: "invalid", error: `${ENTRA_ENV.appId} is not an application (client) id` };

  let credential: EntraCredential;
  let workloadTenantId: string | null = null;
  switch (kind) {
    case "workloadIdentity": {
      const file = (env.AZURE_FEDERATED_TOKEN_FILE ?? "").trim();
      if (!file) return { mode: "invalid", error: `${ENTRA_ENV.credential}=workloadIdentity but ${ENTRA_ENV.federatedTokenFile} is not set (is the pod labelled for workload identity?)` };
      const azureClientId = (env.AZURE_CLIENT_ID ?? "").trim();
      if (azureClientId && azureClientId.toLowerCase() !== appId.toLowerCase()) {
        return { mode: "invalid", error: `${ENTRA_ENV.azureClientId} (the workload identity's app) is not ${ENTRA_ENV.appId}: the federated credential must be on the MCP server's own app` };
      }
      workloadTenantId = (env.AZURE_TENANT_ID ?? "").trim() || null;
      credential = { kind: "federated", file };
      break;
    }
    case "certificate": {
      const file = (env.RPI_MCP_ENTRA_CLIENT_CERTIFICATE_FILE ?? "").trim();
      if (!file) return { mode: "invalid", error: `${ENTRA_ENV.credential}=certificate but ${ENTRA_ENV.certificateFile} is not set` };
      credential = { kind: "certificate", file };
      break;
    }
    case "secret": {
      const file = (env.RPI_MCP_ENTRA_CLIENT_SECRET_FILE ?? "").trim();
      const value = (env.RPI_MCP_ENTRA_CLIENT_SECRET ?? "").trim();
      if (file && value) return { mode: "invalid", error: `${ENTRA_ENV.credential}=secret takes ${ENTRA_ENV.secretFile} OR ${ENTRA_ENV.secret}, not both` };
      if (!file && !value) return { mode: "invalid", error: `${ENTRA_ENV.credential}=secret but neither ${ENTRA_ENV.secretFile} nor ${ENTRA_ENV.secret} is set` };
      credential = file ? { kind: "secret-file", file } : { kind: "secret", value };
      break;
    }
    default:
      return { mode: "invalid", error: `${ENTRA_ENV.credential} must be one of ${ENTRA_CREDENTIAL_KINDS.join(" | ")}` };
  }
  return { mode: "on", config: { clientId: appId, credential, workloadTenantId } };
}

/** Why RPI's tenant (its login settings) can't be served with this configuration, or null. */
export function entraTenantProblem(config: EntraConfig, rpiTenantId: string): string | null {
  if (config.workloadTenantId && config.workloadTenantId.toLowerCase() !== rpiTenantId.toLowerCase()) {
    return `${ENTRA_ENV.azureTenantId} (the workload identity's tenant) is not RPI's Entra tenant (its login settings)`;
  }
  return null;
}

/** The tenant's v2.0 issuer (the authorization server advertised, and every accepted token's iss). */
export const entraIssuer = (tenantId: string) => `https://login.microsoftonline.com/${tenantId}/v2.0`;
/** The tenant's v2.0 signing keys. */
export const entraJwksUri = (tenantId: string) => `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`;
/** The tenant's v2.0 token endpoint (the OBO request). */
export const entraTokenEndpoint = (tenantId: string) => `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;

/** The scopes advertised (PRM + the 401 challenge) for a resource (the public MCP URL = the Application ID URI): its MCP.Access, and offline_access so clients get a refresh token. */
export const entraScopes = (resource: string) => [`${resource}/${MCP_ACCESS_SCOPE}`, "offline_access"];

export type EntraValidation = { ok: true; claims: JWTPayload } | { ok: false; reason: string };

/**
 * Validate an inbound token locally, the only way this mode accepts one: the tenant's
 * v2 signing keys (RS256 only), iss = the v2 issuer exactly, aud = this app's client id,
 * tid = the tenant, exp required (nbf checked), and a delegated scp containing
 * MCP.Access (an app-only token has none). Everything else is refused — an
 * RPI-audience token included.
 */
export function createEntraValidator(opts: { tenantId: string; clientId: string; keys: JWTVerifyGetKey }): (token: string) => Promise<EntraValidation> {
  return async (token) => {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, opts.keys, {
        issuer: entraIssuer(opts.tenantId),
        audience: opts.clientId,
        algorithms: ["RS256"],
        requiredClaims: ["exp"],
      }));
    } catch (error) {
      const code = (error as { code?: string }).code;
      return { ok: false, reason: code ?? "not a valid token for this server" };
    }
    if (payload.tid !== opts.tenantId) return { ok: false, reason: "another tenant" };
    const scp = typeof payload.scp === "string" ? payload.scp.split(" ") : [];
    if (!scp.includes(MCP_ACCESS_SCOPE)) return { ok: false, reason: `no ${MCP_ACCESS_SCOPE} scope` };
    return { ok: true, claims: payload };
  };
}

/**
 * An OBO exchange's outcome. Each kind maps to ONE response (middleware/auth.ts):
 *   ok             the RPI-audience token;
 *   unavailable    Entra could not answer (unreachable, timed out, 5xx / 408 / 429,
 *                  unparseable) → 503; never cached;
 *   reauth         the inbound token can't be exchanged (invalid_grant: expired,
 *                  revoked) → 401 + the challenge, the client signs in again;
 *   claims         Conditional Access / MFA wants a step-up → 401 insufficient_claims;
 *   consent        admin consent for RPI's API is missing → 403;
 *   misconfigured  this server's own credential / registration is wrong → 500.
 * `detail` names Entra's error and AADSTS codes only — never a token or a secret.
 */
export type OboResult =
  | { kind: "ok"; token: string }
  | { kind: "unavailable" | "reauth" | "claims" | "consent" | "misconfigured"; detail: string };

const CONSENT_CODES = new Set([65001, 65004, 65005]);
const CLAIMS_CODES = new Set([50076, 50079, 50158]);
const MISCONFIGURED_CODES = new Set([7000215, 7000218, 7000222, 700016, 700024, 700027, 70011]);

/** Classify Entra's error answer (a 4xx other than 408 / 429). Pure. */
export function classifyOboError(body: { error?: unknown; error_codes?: unknown; error_description?: unknown; claims?: unknown }): Exclude<OboResult["kind"], "ok"> {
  const codes = new Set<number>(Array.isArray(body.error_codes) ? body.error_codes.filter((c): c is number => typeof c === "number") : []);
  if (typeof body.error_description === "string") for (const m of body.error_description.matchAll(/AADSTS(\d+)/g)) codes.add(Number(m[1]));
  const has = (set: Set<number>) => [...codes].some((c) => set.has(c));
  if (has(CONSENT_CODES)) return "consent";
  if (has(CLAIMS_CODES) || (typeof body.claims === "string" && body.claims !== "") || body.error === "interaction_required") return "claims";
  if (has(MISCONFIGURED_CODES)) return "misconfigured";
  if (body.error === "invalid_client" || body.error === "unauthorized_client" || body.error === "invalid_scope" || body.error === "invalid_request") return "misconfigured";
  return "reauth";
}

export interface OboOptions {
  tenantId: string;
  clientId: string;
  /** The downstream scope(s): RPI's Interaction API scope from its login settings. */
  scope: string;
  credential: EntraCredential;
  fetchImpl?: typeof fetch;
  now?: () => number;
  maxEntries?: number;
  timeoutMs?: number;
}

export interface OboExchanger {
  /** The RPI-audience token for this inbound token: cached, or one token request. */
  exchange(inboundToken: string): Promise<OboResult>;
  /** A cached, unexpired token exists (answered without a request). */
  cached(inboundToken: string): boolean;
  /** How many entries the cache holds (for tests). */
  size(): number;
}

/** The client-credential parameters of a token request. Throws (misconfigured) when the credential can't be read. */
function credentialParams(opts: OboOptions, certKey: () => { key: KeyObject; x5t: string }, now: () => number): Promise<Record<string, string>> | Record<string, string> {
  const c = opts.credential;
  const assertion = { client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" };
  switch (c.kind) {
    case "federated":
      // The workload-identity token is rotated by the kubelet: read it on every request.
      return { ...assertion, client_assertion: readFileSync(c.file, "utf8").trim() };
    case "secret-file":
      return { client_secret: readFileSync(c.file, "utf8").trim() };
    case "secret":
      return { client_secret: c.value };
    case "certificate": {
      const { key, x5t } = certKey();
      const iat = Math.floor(now() / 1000);
      return new SignJWT({})
        .setProtectedHeader({ alg: "RS256", typ: "JWT", x5t })
        .setIssuer(opts.clientId)
        .setSubject(opts.clientId)
        .setAudience(entraTokenEndpoint(opts.tenantId))
        .setJti(randomUUID())
        .setIssuedAt(iat)
        .setNotBefore(iat)
        .setExpirationTime(iat + 300)
        .sign(key)
        .then((jwt) => ({ ...assertion, client_assertion: jwt }));
    }
  }
}

/**
 * The On-Behalf-Of exchanger: one POST to the tenant's v2.0 token endpoint per cache
 * miss (grant_type jwt-bearer, requested_token_use=on_behalf_of, the inbound token as
 * the assertion), with a fixed timeout and no retry. The cache is keyed by the inbound
 * token's hash, holds a token until OBO_EXPIRY_MARGIN_SEC before it expires, never
 * holds a failure, and is bounded (expired entries pruned; past the bound the oldest
 * go first).
 */
export function createOboExchanger(opts: OboOptions): OboExchanger {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const maxEntries = opts.maxEntries ?? OBO_CACHE_MAX_ENTRIES;
  const timeoutMs = opts.timeoutMs ?? OBO_TIMEOUT_MS;
  const cache = new Map<string, { token: string; until: number }>();
  const keyOf = (t: string) => createHash("sha256").update(t).digest("hex");

  let cert: { key: KeyObject; x5t: string } | null = null;
  const certKey = () => {
    if (cert) return cert;
    if (opts.credential.kind !== "certificate") throw new Error("not a certificate credential");
    const pem = readFileSync(opts.credential.file, "utf8");
    const x509 = new X509Certificate(pem);
    cert = { key: createPrivateKey(pem), x5t: Buffer.from(x509.fingerprint.replace(/:/g, ""), "hex").toString("base64url") };
    return cert;
  };

  const put = (k: string, token: string, until: number) => {
    cache.delete(k);
    cache.set(k, { token, until });
    if (cache.size > maxEntries) {
      const t = now();
      for (const [key, e] of cache) if (t >= e.until) cache.delete(key);
      for (const key of cache.keys()) {
        if (cache.size <= maxEntries) break;
        cache.delete(key);
      }
    }
  };
  const hit = (k: string) => {
    const e = cache.get(k);
    return e && now() < e.until ? e : undefined;
  };

  return {
    cached: (inbound) => hit(keyOf(inbound)) !== undefined,
    size: () => cache.size,
    async exchange(inbound) {
      const k = keyOf(inbound);
      const e = hit(k);
      if (e) return { kind: "ok", token: e.token };

      let credential: Record<string, string>;
      try {
        credential = await credentialParams(opts, certKey, now);
      } catch {
        return { kind: "misconfigured", detail: `the ${opts.credential.kind} credential could not be read` };
      }
      const body = new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        client_id: opts.clientId,
        assertion: inbound,
        scope: opts.scope,
        requested_token_use: "on_behalf_of",
        ...credential,
      });
      let res: Response;
      try {
        res = await fetchImpl(entraTokenEndpoint(opts.tenantId), {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        return { kind: "unavailable", detail: "Entra's token endpoint unreachable or timed out" };
      }
      if (res.status === 408 || res.status === 429 || res.status >= 500) return { kind: "unavailable", detail: `Entra token endpoint ${res.status}` };
      let json: Record<string, unknown>;
      try {
        json = (await res.json()) as Record<string, unknown>;
      } catch {
        return { kind: "unavailable", detail: `Entra token endpoint ${res.status}, unparseable answer` };
      }
      if (res.ok) {
        const token = typeof json.access_token === "string" ? json.access_token : "";
        const expiresIn = typeof json.expires_in === "number" ? json.expires_in : Number(json.expires_in);
        if (!token || !Number.isFinite(expiresIn)) return { kind: "unavailable", detail: "Entra token endpoint 200 without a token" };
        const until = now() + (expiresIn - OBO_EXPIRY_MARGIN_SEC) * 1000;
        if (until > now()) put(k, token, until);
        return { kind: "ok", token };
      }
      const codes = Array.isArray(json.error_codes) ? json.error_codes.filter((c) => typeof c === "number").join(",") : "";
      const fromDesc = typeof json.error_description === "string" ? [...json.error_description.matchAll(/AADSTS\d+/g)].map((m) => m[0]).join(",") : "";
      return {
        kind: classifyOboError(json),
        detail: `Entra ${res.status} ${typeof json.error === "string" ? json.error : "error"}${codes ? ` [${codes}]` : fromDesc ? ` [${fromDesc}]` : ""}`,
      };
    },
  };
}
