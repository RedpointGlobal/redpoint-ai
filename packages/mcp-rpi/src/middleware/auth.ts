import { createMiddleware } from "hono/factory";
import type { Context, HonoRequest } from "hono";
import { decodeJwt } from "jose";
import type { RPIAuthService } from "../client/rpi-auth.js";
import type { OidcVerifier } from "../client/oidc-discovery.js";
import { wwwAuthenticateChallenge } from "../oauth-metadata.js";
import { isAllowedRpiUrl } from "../url-allowlist.js";
import { tooManyRequests } from "../rate-limit.js";
import type { ValidationAdmission } from "../validation-guard.js";
import { ownerOf } from "../session-store.js";
import { MCP_ACCESS_SCOPE, type EntraValidation, type OboExchanger } from "../entra-obo.js";

/**
 * The server's own Entra app (../entra-obo.ts): when set, a token is accepted ONLY if
 * it validates locally for this app, and RPI is called with its On-Behalf-Of token —
 * the inbound token is never forwarded.
 */
export interface EntraAuth {
  validate(token: string): Promise<EntraValidation>;
  obo: OboExchanger;
  /** The 403 answer when admin consent is missing: names the app and the exact delegated permission. */
  consentMissing: string;
}

/**
 * Does this JWT's UNVERIFIED `iss` match the configured Keycloak issuer? Used ONLY to
 * ROUTE, never to trust: a token actually issued by Keycloak gets the real JWKS crypto
 * verify; anything else — notably a native RPI token, which is ALSO a 3-part JWT but is
 * signed by RPI's own IdentityServer (different issuer + kid) — skips that verify and is
 * authorized by validateToken instead. Skipping it kills the DOOMED Keycloak JWKS refetch
 * (jose's 5000ms-ceiling remote fetch, re-armed every 30s cooldown) the native token would
 * otherwise trigger and lose every time — the sink behind the "probe timeout after 5s"
 * false negative. Security-neutral: the native token was never verifiable here and already
 * fell through to validateToken; this just skips the wasted attempt. Total — a malformed /
 * undecodable token → false → routed to validateToken, which fails it cleanly. Never throws.
 */
function isKeycloakIssued(token: string, keycloakIssuer: string | undefined): boolean {
  if (!keycloakIssuer) return true; // no configured issuer to gate on → preserve prior behavior
  try {
    const iss = decodeJwt(token).iss;
    // No / non-string iss → not a Keycloak token → route to validateToken (which rejects
    // it cleanly). NEVER silently allow. Normalize both sides (trailing slash + case) so a
    // cosmetic slash/case variant of the SAME issuer can't misroute an SSO token to the
    // skip-verify path (that must never happen) — the actual crypto verify below is still
    // exact (jose), this only decides WHICH path runs.
    if (typeof iss !== "string") return false;
    return normalizeIssuer(iss) === normalizeIssuer(keycloakIssuer);
  } catch {
    return false;
  }
}

/** Canonical issuer for routing comparison: trailing slashes stripped + lowercased. */
function normalizeIssuer(iss: string): string {
  return iss.trim().replace(/\/+$/, "").toLowerCase();
}

export interface AuthInfo {
  token: string;
  clientId: string;
  scopes: string[];
  /**
   * Per-request RPI target base URL ("Environment Location"), from a VALIDATED
   * `X-RPI-URL` header. Undefined = no per-request location (genuine default
   * path). Threaded to the API client + auth as `options.baseUrl` so the whole
   * request targets the rep's instance, not the boot default.
   */
  targetUrl?: string;
  /**
   * Who owns the MCP sessions this request opens (../session-store.ts ownerOf): set when
   * `token` is not the caller's own (an On-Behalf-Of token, renewed on its own clock) so
   * a session stays the caller's for the life of the caller's token.
   */
  owner?: string;
}

declare module "hono" {
  interface ContextVariableMap {
    authInfo: AuthInfo | undefined;
    /**
     * The verified caller, for the per-user budgets: "sub:<issuer>#<subject>" when
     * the token names its subject, else "token:<sha-256 of the token>". Set only
     * when a token was verified.
     */
    callerKey: string | undefined;
  }
}

/** The budgets a NEW remote validation must pass (../validation-guard.ts). */
export interface ValidationBudgets {
  /** Before a new remote validation; an admission is settled with its answer. */
  admit(c: Context): ValidationAdmission;
  /** A presented token failed on an answer this request did not ask RPI for. */
  failed(c: Context): void;
}

/**
 * The caller key for a verified token. Reading the claims unverified is safe here:
 * the token was just verified (JWKS, or accepted by RPI). An opaque token, or one
 * without a subject, is keyed by its hash.
 */
function callerKeyOf(token: string): string {
  try {
    const claims = decodeJwt(token);
    if (typeof claims.sub === "string" && claims.sub) {
      return `sub:${normalizeIssuer(typeof claims.iss === "string" ? claims.iss : "")}#${claims.sub}`;
    }
  } catch {
    // not a JWT
  }
  return `token:${ownerOf(token)}`;
}

export function createRpiAuthMiddleware(
  authService: RPIAuthService,
  authRequired: boolean,
  oidcVerifier?: OidcVerifier | null,
  // When true (MCP OAuth discovery is being served — Mechanism A), every 401
  // carries the RFC 6750 WWW-Authenticate challenge pointing at the PRM so a
  // spec client can (re)discover the authorization server and connect.
  oauthDiscoveryEnabled = false,
  // Token mode: the budgets a new remote validation must pass, and where failures
  // are counted. Absent → validation is unbudgeted (the in-process tests).
  budgets?: ValidationBudgets | null,
  // The scopes the 401 challenge names: the advertised authorization server's
  // (../client/auth-server.ts — Entra's Interaction API scope, else the defaults).
  // A function when the scopes depend on the request (the server's own Entra app: the
  // resource is this server's /mcp URL, derived like the PRM's).
  challengeScopes?: readonly string[] | ((req: HonoRequest) => readonly string[]),
  // The server's own Entra app (Option E): local validation + On-Behalf-Of. Absent →
  // the paths below, unchanged.
  entra?: EntraAuth | null,
) {
  const scopesFor = (req: HonoRequest) => (typeof challengeScopes === "function" ? challengeScopes(req) : challengeScopes);
  return createMiddleware(async (c, next) => {
    if (!authRequired) {
      c.set("authInfo", undefined);
      return next();
    }

    // MUST be present on EVERY 401 (missing / invalid / expired), so a
    // mid-session client whose token expired can re-bootstrap via the PRM.
    const unauthorized = (message: string) => {
      if (oauthDiscoveryEnabled) {
        c.header("WWW-Authenticate", wwwAuthenticateChallenge(c.req, scopesFor(c.req)));
      }
      return c.json({ error: message }, 401);
    };

    const authHeader = c.req.header("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return unauthorized("Missing or invalid Authorization header");
    }

    const token = authHeader.slice(7);

    // Per-request Environment Location (X-RPI-URL). SSRF-guarded: a non-
    // allowlisted host is rejected outright (400) — we never connect to an
    // arbitrary URL. Absent header = no per-request location (genuine default).
    // Resolved BEFORE token validation so the rep's token is validated against
    // the rep's instance, not the boot default.
    const rawTargetUrl = c.req.header("X-RPI-URL");
    let targetUrl: string | undefined;
    if (rawTargetUrl) {
      if (!isAllowedRpiUrl(rawTargetUrl)) {
        return c.json({ error: "X-RPI-URL host is not allowlisted" }, 400);
      }
      targetUrl = rawTargetUrl;
    }

    // The server's own Entra app: ONLY a token issued for this app is accepted (RPI-audience
    // tokens included in "everything else"), then exchanged On-Behalf-Of; RPI is called with
    // the exchanged token. One exchange per cache miss, budgeted like a remote validation;
    // each failure is ONE honest answer, never retried.
    if (entra) {
      const v = await entra.validate(token);
      if (!v.ok) {
        budgets?.failed(c);
        return unauthorized("Invalid or expired token");
      }
      let admission: ValidationAdmission | undefined;
      if (budgets && !entra.obo.cached(token)) {
        admission = budgets.admit(c);
        if (!admission.ok) return tooManyRequests(c, admission.retryAfterSec);
      }
      const r = await entra.obo.exchange(token);
      if (admission?.ok) admission.settle(r.kind === "ok" ? "valid" : r.kind === "reauth" ? "invalid" : "unavailable");
      switch (r.kind) {
        case "ok": {
          const sub = typeof v.claims.oid === "string" ? v.claims.oid : typeof v.claims.sub === "string" ? v.claims.sub : "entra-user";
          c.set("authInfo", { token: r.token, clientId: sub, scopes: [MCP_ACCESS_SCOPE], targetUrl, owner: ownerOf(token) });
          c.set("callerKey", callerKeyOf(token));
          return next();
        }
        case "reauth":
          console.warn(`[mcp-rpi] 401 — On-Behalf-Of refused the caller's token: ${r.detail}`);
          return unauthorized("Invalid or expired token");
        case "claims":
          console.warn(`[mcp-rpi] 401 — On-Behalf-Of needs a step-up sign-in (Conditional Access / MFA): ${r.detail}`);
          if (oauthDiscoveryEnabled) c.header("WWW-Authenticate", wwwAuthenticateChallenge(c.req, scopesFor(c.req), "insufficient_claims"));
          return c.json({ error: "Your organization requires you to sign in again (Conditional Access / MFA)." }, 401);
        case "consent":
          console.warn(`[mcp-rpi] 403 — On-Behalf-Of: consent missing: ${r.detail}`);
          return c.json({ error: entra.consentMissing }, 403);
        case "unavailable":
          console.warn(`[mcp-rpi] 503 — On-Behalf-Of: ${r.detail}`);
          return c.json({ error: "entra-unavailable" }, 503);
        case "misconfigured":
          console.error(`[mcp-rpi] 500 — the MCP server's Entra credential or registration is wrong: ${r.detail}`);
          return c.json({ error: "server-misconfigured" }, 500);
      }
    }

    // Try JWKS verification first (fast, local crypto) for JWT-shaped tokens ISSUED BY
    // KEYCLOAK. Gate on the issuer (decoded UNVERIFIED — routing only; trust is still the
    // JWKS crypto below for SSO, or validateToken for native): a native RPI token is a
    // 3-part JWT too, but its iss is RPI's IdentityServer, so verifyToken can never succeed
    // and only burns a doomed remote-JWKS refetch — skip straight to validateToken for it.
    // Soft-aud (Option A): if the crypto verify rejects (e.g. an aud we don't recognize) we
    // fall through to validate-token-status — RPI is the single trust domain and validation
    // there is authoritative. See oauth-metadata.ts.
    if (
      oidcVerifier &&
      token.split(".").length === 3 &&
      isKeycloakIssued(token, oidcVerifier.config.issuer)
    ) {
      const result = await oidcVerifier.verifyToken(token);
      if (result.valid) {
        c.set("authInfo", { token, clientId: result.sub, scopes: [], targetUrl });
        c.set("callerKey", callerKeyOf(token));
        return next();
      }
      // Fall through to validateTokenStatus
    }

    // Universal fallback — works for all token types (native, OIDC, Microsoft),
    // validated against the per-request location when one was given. A cached or
    // in-flight answer is free; a new remote validation passes the budgets first
    // (and its admission counts its own failure when RPI answers).
    let askedRpi = false;
    const check = await authService.checkToken(
      token,
      targetUrl,
      budgets
        ? () => {
            const admission = budgets.admit(c);
            askedRpi = admission.ok;
            return admission;
          }
        : undefined,
    );
    if (check.result === "refused") return tooManyRequests(c, check.retryAfterSec);
    if (check.result !== "valid") {
      // RPI unreachable is not the caller's failure; a rejected token is.
      if (check.result === "invalid" && !askedRpi) budgets?.failed(c);
      return unauthorized("Invalid or expired token");
    }

    c.set("authInfo", { token, clientId: "rpi-user", scopes: [], targetUrl });
    c.set("callerKey", callerKeyOf(token));
    return next();
  });
}
