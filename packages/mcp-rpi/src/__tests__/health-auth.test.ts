/**
 * /health reports what sign-in discovery found at boot (`auth`: status / provider / reason),
 * on the real entry point (src/http.ts, spawned) against a stub RPI — so a deployment can
 * tell WHY its OAuth metadata is or isn't served without reading its log. Captured once at
 * boot (the stub counts the login-settings reads). Token mode only: env-credential mode
 * runs no discovery and reports no `auth`.
 */
import { describe, expect, it, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BINARY_ENV_KEYS } from "../../scripts/binary-env";

const ENTRY = join(import.meta.dir, "../http.ts");
const MICROSOFT = {
  authenticationType: "Microsoft",
  name: "Microsoft",
  isExternal: true,
  tenantID: "11111111-2222-3333-4444-555555555555",
  clientSideClientID: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  openIDCustomScopes: ["api://66666666-7777-8888-9999-000000000000/Interaction.Clients"],
};

/** A stub RPI whose login-settings answer is set per test; counts the reads. */
let loginSettings: () => Response = () => Response.json({ settings: [] });
let loginReads = 0;
const rpi = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/api/v2/authentication/login-settings") {
      loginReads++;
      return loginSettings();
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

/** Boot http.ts; return /health's body (fetched twice: the discovery must not re-run). */
async function health(env: Record<string, string>): Promise<Record<string, unknown>> {
  const cwd = mkdtempSync(join(tmpdir(), "rp-rpi-health-auth-"));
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
  try {
    for (let i = 0; i < 100; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.status === 200) {
          await fetch(`http://127.0.0.1:${port}/health`);
          return (await res.json()) as Record<string, unknown>;
        }
      } catch {
        /* not up yet */
      }
      await Bun.sleep(100);
    }
    throw new Error("the server did not come up");
  } finally {
    child.kill("SIGKILL");
    rmSync(cwd, { recursive: true, force: true });
  }
}

const TOKEN = { AUTH_REQUIRED: "true", RPI_PIN_CLIENT_ID: "false", RPI_PROXY_ENABLED: "false" };

describe("/health: the boot discovery outcome (token mode)", () => {
  it("an Entra RPI → auth {status ok, provider microsoft, reason null}; the login settings read ONCE", async () => {
    loginSettings = () => Response.json({ settings: [{ authenticationType: "Native", isExternal: false }, MICROSOFT] });
    loginReads = 0;
    const h = await health(TOKEN);
    expect(h.auth).toEqual({ status: "ok", provider: "microsoft", reason: null });
    expect(loginReads).toBe(1);
  }, 30_000);
  it("RPI lists only Native → auth {status no-provider, provider null, the reason}", async () => {
    loginSettings = () => Response.json({ settings: [{ authenticationType: "Native", isExternal: false }] });
    expect((await health(TOKEN)).auth).toEqual({ status: "no-provider", provider: null, reason: "RPI lists no OpenID or Microsoft login provider" });
  }, 30_000);
  it("RPI's login settings answer an error → auth {status unreachable, the named reason}", async () => {
    loginSettings = () => new Response("nope", { status: 503, statusText: "Service Unavailable" });
    const auth = (await health(TOKEN)).auth as Record<string, unknown>;
    expect([auth.status, auth.provider]).toEqual(["unreachable", null]);
    expect(String(auth.reason)).toContain("503");
  }, 30_000);
  it("the /health shape: auth sits beside mask and version", async () => {
    loginSettings = () => Response.json({ settings: [MICROSOFT] });
    const h = await health(TOKEN);
    expect(Object.keys(h)).toEqual(expect.arrayContaining(["status", "server", "serverVersion", "transport", "mask", "version", "auth"]));
  }, 30_000);
});

describe("/health in env-credential mode", () => {
  it("no discovery runs → no auth field", async () => {
    loginReads = 0;
    const h = await health({ AUTH_REQUIRED: "false", RPI_PROXY_USER: "svc", RPI_PROXY_PASS: "stand-in", RPI_OAUTH_CLIENT_ID: "c", RPI_OAUTH_CLIENT_SECRET: "s" });
    expect(h).not.toHaveProperty("auth");
    expect(loginReads).toBe(0);
  }, 30_000);
});
