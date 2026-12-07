/**
 * DRH OP-ServicesAPI HTTP client.
 *
 * Thin fetch wrapper that attaches DRH's two required auth headers to every
 * call — `Authorization: Bearer <token>` (per the DRH backend's auth contract) and
 * `X-ClientId: <clientId>` — and
 * recovers from a stale proxy token: on a 401 for a proxy-token call it
 * invalidates the cached token, re-signons, and retries ONCE.
 *
 * ⚑ SECURITY `userToken ?? proxyToken` means an unauth'd
 * caller could mutate DRH via the service account. That is gated by the
 * server's incoming-auth middleware (AUTH_REQUIRED ON by default) —
 * this client assumes the caller was already authenticated.
 *
 * Structure mirrors packages/mcp-rpi/src/client/rpi-api.ts (intentional copy).
 */
import type { DRHAuthService } from "./drh-auth.js";
import { safeErrorDetail } from "./http-error.js";
import { boundedFetch, type BoundedResponse } from "./upstream-limits.js";

/** How long a non-default tenant's default database id is kept before it is asked again. */
const TENANT_DEFAULT_DB_TTL_MS = 5 * 60_000;

export interface DRHRequestOptions {
  /** X-ClientId override; falls back to the server default. */
  clientId?: string;
  /** Query params (undefined/null values are dropped). */
  query?: Record<string, string | number | boolean | undefined | null>;
  /** JSON request body (serialized; sets Content-Type: application/json). */
  body?: unknown;
  /** Per-user token — used instead of the proxy token when present. */
  userToken?: string;
  /** Return the raw response text instead of parsed JSON (e.g. CSV endpoints). */
  raw?: boolean;
  /** Extra headers. */
  headers?: Record<string, string>;
}

export class DRHApiClient {
  private baseUrl: string;
  private auth: DRHAuthService;
  private defaultClientId: string;
  /** Fixed deployment default for the `databaseId` on database-scoped tools
   *  (from DRH_DEFAULT_DATABASE_ID). The twin of `defaultClientId`; tools read
   *  it to resolve `databaseId ?? defaultDatabaseId`. Undefined if unset. */
  readonly defaultDatabaseId?: number;
  /** Tenant pin: when true, ONLY the default client id is ever sent and a per-call
   *  clientId that differs is rejected (one container per tenant — the hardened
   *  container compiles it on via --define; http.ts reads it off the pinnedEnv
   *  literal view and passes it here). Credit: the DRH security audit's tenant pin. */
  private readonly pinClientId: boolean;
  /** Per-call tenant scope (DRH_TENANT_SCOPE=per-call; token mode + the pin only, http.ts):
   *  the pinned tenant stays the DEFAULT, and a call with the caller's token may name
   *  another tenant — sent as is, the way DRH's own UI sends the selected client
   *  (Authorization + X-ClientId); DRH decides whether that caller may use it. */
  private readonly perCallTenant: boolean;
  /** Each non-default tenant's default database id (GET /databases/default), resolved once. */
  private tenantDefaultDatabases = new Map<string, { databaseId: number; expiresAt: number }>();

  constructor(
    baseUrl: string,
    auth: DRHAuthService,
    defaultClientId: string,
    defaultDatabaseId?: number,
    pinClientId = false,
    perCallTenant = false,
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.auth = auth;
    this.defaultClientId = defaultClientId;
    this.defaultDatabaseId = defaultDatabaseId;
    this.pinClientId = pinClientId;
    this.perCallTenant = perCallTenant;
  }

  /** Whether `clientId` names a tenant other than the default (undefined/blank → the default). */
  private isOtherTenant(clientId: string | undefined): clientId is string {
    return !!clientId?.trim() && clientId.trim().toLowerCase() !== this.defaultClientId.trim().toLowerCase();
  }

  /**
   * Resolve the default database id for database-scoped tools when the caller
   * omits `databaseId`. In the default tenant: the deployment's configured
   * `DRH_DEFAULT_DATABASE_ID` (deployment config — never auto-selected). In ANOTHER
   * tenant (per-call scope): that id belongs to the default tenant and is never sent;
   * the tenant's own default database is asked of DRH (GET /api-op/v1/databases/default
   * with that tenant and the caller's token — as DRH's own UI resolves a selected
   * client's database) and kept for a while per tenant.
   */
  async getDefaultDatabaseId(clientId?: string, userToken?: string): Promise<number> {
    if (this.isOtherTenant(clientId)) {
      const key = clientId.trim().toLowerCase();
      const hit = this.tenantDefaultDatabases.get(key);
      // Only the id is kept: every data call that uses it still goes to DRH as the caller.
      if (hit && Date.now() < hit.expiresAt) {
        this.effectiveTenant({ clientId, userToken });
        return hit.databaseId;
      }
      const db = await this.request<{ databaseId?: unknown }>("GET", "/api-op/v1/databases/default", { clientId, userToken });
      const id = typeof db?.databaseId === "number" ? db.databaseId : Number(db?.databaseId);
      if (!Number.isInteger(id) || id <= 0) throw new Error("This Data Readiness Hub tenant has no default database.");
      this.tenantDefaultDatabases.set(key, { databaseId: id, expiresAt: Date.now() + TENANT_DEFAULT_DB_TTL_MS });
      return id;
    }
    if (this.defaultDatabaseId != null) return this.defaultDatabaseId;
    throw new Error(
      "No databaseId provided and DRH_DEFAULT_DATABASE_ID is not set — set it in the environment (the deployment's DR Hub database).",
    );
  }

  /**
   * The tenant a call is sent to. The default when none (or the default) is named.
   * Unpinned: the named one. Pinned: another tenant only in per-call scope and with the
   * caller's token (never the account's) — refused otherwise, before anything is sent.
   */
  private effectiveTenant(opts: Pick<DRHRequestOptions, "clientId" | "userToken">): string {
    if (!this.isOtherTenant(opts.clientId)) return this.defaultClientId;
    const requested = opts.clientId.trim();
    if (!this.pinClientId) return requested;
    if (!this.perCallTenant || !opts.userToken) {
      // Rejected rather than silently substituted, so a caller never believes it is
      // reading another tenant's data. One container per tenant (DRH_PIN_CLIENT_ID).
      throw new Error(
        "DRH client ID not permitted: this server is pinned to its configured tenant (DRH_PIN_CLIENT_ID). Omit clientId to use it.",
      );
    }
    return requested;
  }

  async request<T = unknown>(
    method: string,
    path: string,
    opts: DRHRequestOptions = {},
  ): Promise<T> {
    const tenant = this.effectiveTenant(opts);
    const usingUserToken = !!opts.userToken;
    const token = opts.userToken ?? (await this.auth.getProxyToken());

    const res = await this.send(method, path, token, opts, tenant);

    // Stale-proxy-token recovery: re-signon + retry ONCE. Only for the proxy
    // token — a 401 on a caller-supplied token is the caller's problem, surface it.
    if (res.response.status === 401 && !usingUserToken) {
      res.discard();
      this.auth.invalidateProxyToken();
      const fresh = await this.auth.getProxyToken();
      const retry = await this.send(method, path, fresh, opts, tenant);
      return this.parse<T>(retry, method, path, opts.raw);
    }

    // Another tenant (per-call scope) that DRH refuses for this caller: a clear answer
    // that names the fix, instead of a bare status.
    if ((res.response.status === 401 || res.response.status === 403) && this.isOtherTenant(opts.clientId)) {
      res.discard();
      throw new Error(
        `The Data Readiness Hub refused this tenant for your sign-in (HTTP ${res.response.status}) — select one of your tenants (set_active_tenant), then try again.`,
      );
    }

    return this.parse<T>(res, method, path, opts.raw);
  }

  private async send(
    method: string,
    path: string,
    token: string,
    opts: DRHRequestOptions,
    tenant: string,
  ): Promise<BoundedResponse> {
    const url = this.baseUrl + path + this.queryString(opts.query);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      ...opts.headers,
      // Always the tenant request() settled (the default, or a checked one), so an
      // opts.headers override can't change it.
      "X-ClientId": tenant,
    };
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    // Per-request timeout + response-size cap (see upstream-limits.ts).
    return boundedFetch(url, { method, headers, body }, "DRH request");
  }

  private async parse<T>(
    res: BoundedResponse,
    method: string,
    path: string,
    raw?: boolean,
  ): Promise<T> {
    const { response } = res;
    if (!response.ok) {
      res.discard();
      throw new Error(
        `DRH ${method} ${path} failed: ${safeErrorDetail(response.status, response.statusText)}`,
      );
    }
    if (raw) return (await res.text()) as unknown as T;
    const text = await res.text();
    if (!text) return undefined as unknown as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      // Non-JSON success body (some endpoints return plain text) — hand it back.
      return text as unknown as T;
    }
  }

  private queryString(
    query?: Record<string, string | number | boolean | undefined | null>,
  ): string {
    if (!query) return "";
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) params.set(k, String(v));
    }
    const s = params.toString();
    return s ? `?${s}` : "";
  }
}
