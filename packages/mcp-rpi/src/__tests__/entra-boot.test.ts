/**
 * The server's own Entra app on the real entry point (src/http.ts, spawned) against a stub
 * RPI: the boot gate (partly configured / not token mode / RPI not Entra-backed / the
 * workload identity's tenant or app not RPI's → refused, exit 78), and the served mode —
 * /health names it and the client id, the protected-resource metadata names this server's
 * /mcp URL with its MCP.Access + offline_access, and a token that is not this app's is
 * refused locally with the challenge (RPI is never asked). Offline: only non-JWT tokens
 * are presented, so the tenant's signing keys are never fetched.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BINARY_ENV_KEYS } from "../../scripts/binary-env";

const ENTRY = join(import.meta.dir, "../http.ts");
const TENANT = "11111111-2222-3333-4444-555555555555";
const APP = "08e0735c-8c97-49ed-b874-3123d58a1824";
const MICROSOFT = {
  authenticationType: "Microsoft",
  name: "Microsoft",
  isExternal: true,
  tenantID: TENANT,
  clientSideClientID: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  openIDCustomScopes: ["api://66666666-7777-8888-9999-000000000000/Interaction.Clients"],
};

let settings: unknown[] = [MICROSOFT];
let validateCalls = 0;
const rpi = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/api/v2/authentication/login-settings") return Response.json({ settings });
    if (path === "/api/v2/authentication/validate-token-status") {
      validateCalls++;
      return Response.json({ id: "should-never-be-asked" });
    }
    return new Response("not found", { status: 404 });
  },
});
afterAll(() => rpi.stop(true));

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

const TOKEN = { AUTH_REQUIRED: "true", RPI_PIN_CLIENT_ID: "false", RPI_PROXY_ENABLED: "false" };
const WI = { RPI_MCP_ENTRA_APP_ID: APP, RPI_MCP_ENTRA_CREDENTIAL: "workloadIdentity", AZURE_FEDERATED_TOKEN_FILE: "/var/run/secrets/azure/tokens/azure-identity-token", AZURE_CLIENT_ID: APP, AZURE_TENANT_ID: TENANT };

/** Boot http.ts: either it refuses (exit code + log) or it serves (run `probe` against it). */
async function boot<T>(env: Record<string, string>, probe?: (base: string) => Promise<T>): Promise<{ exit: number | null; log: string; result?: T }> {
  const cwd = mkdtempSync(join(tmpdir(), "rp-rpi-entra-boot-"));
  const port = freePort();
  const child = Bun.spawn([process.execPath, "run", ENTRY], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      ...Object.fromEntries(BINARY_ENV_KEYS.map((k) => [k.key, ""])),
      RPI_MCP_HTTP_PORT: String(port),
      RPI_INTEGRATION_API_URL: `http://127.0.0.1:${rpi.port}`,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const logText = new Response(child.stderr).text();
  try {
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) return { exit: child.exitCode, log: await logText };
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.status === 200) {
          const result = probe ? await probe(`http://127.0.0.1:${port}`) : undefined;
          child.kill("SIGKILL");
          return { exit: null, log: await logText, result };
        }
      } catch {
        /* not up yet */
      }
      await Bun.sleep(100);
    }
    throw new Error("the server neither came up nor exited");
  } finally {
    child.kill("SIGKILL");
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("the boot gate: refused before it serves (exit 78), naming why", () => {
  const REFUSED: Array<[string, Record<string, string>, unknown[], string]> = [
    ["partly configured (the app id, no credential)", { ...TOKEN, RPI_MCP_ENTRA_APP_ID: APP }, [MICROSOFT], "RPI_MCP_ENTRA_APP_ID is set but RPI_MCP_ENTRA_CREDENTIAL is not"],
    ["configured without token mode", { AUTH_REQUIRED: "false", RPI_PROXY_USER: "svc", RPI_PROXY_PASS: "stand-in", RPI_OAUTH_CLIENT_ID: "c", RPI_OAUTH_CLIENT_SECRET: "s", ...WI }, [MICROSOFT], "needs token mode"],
    ["RPI is not Entra-backed (Native only)", { ...TOKEN, ...WI }, [{ authenticationType: "Native", isExternal: false }], "RPI's login settings show no Microsoft provider"],
    ["the workload identity's tenant is not RPI's", { ...TOKEN, ...WI, AZURE_TENANT_ID: "99999999-0000-0000-0000-000000000000" }, [MICROSOFT], "AZURE_TENANT_ID (the workload identity's tenant) is not RPI's Entra tenant"],
    ["the workload identity is another app", { ...TOKEN, ...WI, AZURE_CLIENT_ID: "99999999-0000-0000-0000-000000000000" }, [MICROSOFT], "AZURE_CLIENT_ID (the workload identity's app) is not RPI_MCP_ENTRA_APP_ID"],
  ];
  for (const [label, env, s, message] of REFUSED)
    it(`${label}`, async () => {
      settings = s;
      const r = await boot(env);
      expect(r.exit).toBe(78);
      expect(r.log).toContain("[mcp-rpi] REFUSED");
      expect(r.log).toContain(message);
    }, 30_000);
});

describe("served with the server's own Entra app (as an AKS deployment with workload identity runs it)", () => {
  it("/health: mode entra-obo + the client id; the PRM: this server's /mcp URL, the v2 authority, MCP.Access + offline_access", async () => {
    settings = [MICROSOFT];
    const r = await boot({ ...TOKEN, ...WI, RPI_MCP_PUBLIC_URL: "https://qa-mcp.example.test" }, async (base) => ({
      health: (await (await fetch(`${base}/health`)).json()) as Record<string, unknown>,
      prm: (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>,
    }));
    expect(r.exit).toBeNull();
    expect(r.result!.health.auth).toEqual({ status: "ok", provider: "microsoft", reason: null, mode: "entra-obo", clientId: APP });
    expect(r.result!.prm).toEqual({
      resource: "https://qa-mcp.example.test/mcp",
      authorization_servers: [`https://login.microsoftonline.com/${TENANT}/v2.0`],
      scopes_supported: ["https://qa-mcp.example.test/mcp/MCP.Access", "offline_access"],
      bearer_methods_supported: ["header"],
    });
    expect(r.log).toContain(`clients use the pre-registered client id ${APP}`);
    expect(r.log).toContain("(credential: federated)");
    expect(r.log).not.toContain("azure-identity-token\n");
  }, 30_000);
  it("no token, or a token not issued for this app → 401 + the challenge naming MCP.Access; RPI is never asked", async () => {
    settings = [MICROSOFT];
    validateCalls = 0;
    const r = await boot({ ...TOKEN, ...WI, RPI_MCP_PUBLIC_URL: "https://qa-mcp.example.test" }, async (base) => {
      const post = (auth?: string) =>
        fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? { authorization: auth } : {}) }, body: "{}" });
      const none = await post();
      const rpiToken = await post("Bearer an-rpi-or-native-token");
      return { none: [none.status, none.headers.get("www-authenticate")], rpiToken: [rpiToken.status, rpiToken.headers.get("www-authenticate")] };
    });
    const challenge = 'Bearer resource_metadata="https://qa-mcp.example.test/.well-known/oauth-protected-resource/mcp", scope="https://qa-mcp.example.test/mcp/MCP.Access offline_access"';
    expect(r.result).toEqual({ none: [401, challenge], rpiToken: [401, challenge] });
    expect(validateCalls).toBe(0);
  }, 30_000);
  it("not configured → today's Entra behaviour, unchanged: RPI's scope advertised, no mode field, RPI validates the token", async () => {
    settings = [MICROSOFT];
    validateCalls = 0;
    const r = await boot({ ...TOKEN }, async (base) => ({
      health: (await (await fetch(`${base}/health`)).json()) as Record<string, unknown>,
      prm: (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>,
      mcp: (await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer some-token" }, body: "{}" })).status,
    }));
    expect(r.result!.health.auth).toEqual({ status: "ok", provider: "microsoft", reason: null });
    expect(r.result!.prm.scopes_supported).toEqual(["api://66666666-7777-8888-9999-000000000000/Interaction.Clients", "openid", "profile", "offline_access"]);
    expect(validateCalls).toBe(1);
  }, 30_000);
});
