/**
 * Which authorization server MCP OAuth clients are pointed at (RFC 9728 Protected
 * Resource Metadata), from RPI's login settings — read ONCE at boot.
 *
 *   - An OpenID entry (Keycloak, Okta, …): discoverOidcConfig (./oidc-discovery.ts,
 *     unchanged — the app lines mirror it) → its issuer, the default MCP scopes, and a
 *     JWKS verifier for fast local validation.
 *   - Otherwise a "Microsoft" entry (Entra ID / Azure AD; RPI's
 *     GetMicrosoftLoginSettings): the v2.0 authority of its tenant
 *     (https://login.microsoftonline.com/<tenantID>/v2.0 — its openid-configuration
 *     serves the authorize/token endpoints a client needs) and RPI's Interaction API
 *     scope (openIDCustomScopes, api://<APIApplicationID>/Interaction.Clients).
 *     NO local verifier: an Entra token's `iss` depends on the API app's token version
 *     (sts.windows.net/<tid>/ for v1, the v2.0 authority for v2), so every Entra
 *     token goes to RPI's validate-token-status (middleware/auth.ts's universal
 *     fallback) — RPI already accepts them.
 *     Entra has no dynamic client registration: a client is pre-registered — RPI's
 *     own client application (clientSideClientID), with the MCP client's loopback
 *     redirect URI added to that app registration (a CE step, logged at boot).
 *   - Neither → null (the PRM is not served).
 */
import { discoverOidcConfig, type LoginSetting, type LoginSettingsSource, type OidcConfig } from "./oidc-discovery.js";
import { DEFAULT_MCP_SCOPES } from "../oauth-metadata.js";

export type AuthServer =
  | { kind: "openid"; issuer: string; scopes: string[]; oidc: OidcConfig }
  | { kind: "microsoft"; issuer: string; scopes: string[]; apiScopes: string[]; tenantId: string; clientId: string | null };

/** The OIDC scopes requested beside Entra's resource scope (sign-in + a refresh token). */
const ENTRA_OIDC_SCOPES = ["openid", "profile", "offline_access"];

/** A GUID-or-domain tenant: what goes into the authority URL's path segment. */
const TENANT = /^[A-Za-z0-9.-]+$/;

const isOpenId = (s: LoginSetting) => s.authenticationType === "OpenID" || s.authenticationType === "OPENID";
const isMicrosoft = (s: LoginSetting) => s.authenticationType === "Microsoft" || s.authenticationType === "MICROSOFT" || (s.authenticationType as unknown) === 2;

/** A source whose login settings are fetched once, however often they are asked for. */
function once(source: LoginSettingsSource): LoginSettingsSource {
  let pending: Promise<LoginSetting[]> | null = null;
  return { getLoginSettings: () => (pending ??= source.getLoginSettings()) };
}

/** RPI's Microsoft entry → the Entra authorization server, or null (with the reason logged). */
export function microsoftAuthServer(settings: readonly LoginSetting[]): Extract<AuthServer, { kind: "microsoft" }> | null {
  const entry = settings.find(isMicrosoft);
  if (!entry) return null;
  const tenantId = typeof entry.tenantID === "string" ? entry.tenantID.trim() : "";
  if (!tenantId || !TENANT.test(tenantId)) {
    console.error("OIDC discovery: Microsoft entry found but its tenantID is missing or not a tenant id");
    return null;
  }
  const custom = Array.isArray(entry.openIDCustomScopes) ? entry.openIDCustomScopes.filter((s): s is string => typeof s === "string" && s.trim() !== "") : [];
  if (custom.length === 0) {
    console.error("OIDC discovery: Microsoft entry found but it names no Interaction API scope (openIDCustomScopes)");
    return null;
  }
  const clientId = typeof entry.clientSideClientID === "string" && entry.clientSideClientID.trim() ? entry.clientSideClientID.trim() : null;
  return {
    kind: "microsoft",
    issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`,
    scopes: [...custom, ...ENTRA_OIDC_SCOPES],
    // RPI's Interaction API scope alone: what an On-Behalf-Of exchange asks for (../entra-obo.ts).
    apiScopes: [...custom],
    tenantId,
    clientId,
  };
}

/**
 * What boot discovery found — captured ONCE into the server's setup and shown on /health,
 * so a deployment says why sign-in metadata is (not) served without reading its log:
 *   ok           a provider was found (openid | microsoft); `server` is what is advertised;
 *   no-provider  RPI answered, but lists no usable OpenID or Microsoft entry (reason says which);
 *   unreachable  RPI's login settings couldn't be read, or the OpenID provider couldn't be
 *                discovered (reason: the named error — "login settings timed out after 10s", …).
 */
export type AuthDiscovery =
  | { status: "ok"; provider: "openid" | "microsoft"; reason: null; server: AuthServer }
  | { status: "no-provider" | "unreachable"; provider: "openid" | "microsoft" | null; reason: string; server: null };

/** The /health view of a discovery: status, provider, reason — never the server's internals. */
export function authHealth(d: AuthDiscovery): { status: AuthDiscovery["status"]; provider: AuthDiscovery["provider"]; reason: string | null } {
  return { status: d.status, provider: d.provider, reason: d.reason };
}


/** Discover the authorization server to advertise, as a typed outcome. Never throws. */
export async function discoverAuthServer(source: LoginSettingsSource): Promise<AuthDiscovery> {
  const settingsOnce = once(source);
  let settings: LoginSetting[];
  try {
    settings = await settingsOnce.getLoginSettings();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`OIDC discovery failed: ${reason}. Falling back to RPI token validation.`);
    return { status: "unreachable", provider: null, reason, server: null };
  }
  if (settings.some(isOpenId)) {
    const oidc = await discoverOidcConfig(settingsOnce); // reuses the one read; logs its own failure
    if (oidc) return { status: "ok", provider: "openid", reason: null, server: { kind: "openid", issuer: oidc.issuer, scopes: [...DEFAULT_MCP_SCOPES], oidc } };
    if (!settings.some(isMicrosoft)) {
      return { status: "unreachable", provider: "openid", reason: "the OpenID provider could not be discovered (no issuer in its entry, or its discovery document unreachable)", server: null };
    }
  }
  const microsoft = microsoftAuthServer(settings);
  if (microsoft) {
    console.error(
      `OIDC discovery: Found Microsoft (Entra) provider (authority: ${microsoft.issuer}). No dynamic client registration on Entra: ` +
        `clients use the pre-registered client id${microsoft.clientId ? ` ${microsoft.clientId}` : ""} — add the MCP client's loopback redirect URI to that app registration.`,
    );
    return { status: "ok", provider: "microsoft", reason: null, server: microsoft };
  }
  if (settings.some(isMicrosoft)) {
    return { status: "no-provider", provider: "microsoft", reason: "the Microsoft entry lacks a tenantID or the Interaction API scope (openIDCustomScopes)", server: null };
  }
  console.error("OIDC discovery: No OpenID or Microsoft entry in login settings");
  return { status: "no-provider", provider: null, reason: "RPI lists no OpenID or Microsoft login provider", server: null };
}
