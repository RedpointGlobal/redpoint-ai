/**
 * Token mode needs an EXPLICIT tenant choice (http.ts): with AUTH_REQUIRED on,
 * RPI_PIN_CLIENT_ID must be "true" (one tenant) or "false" (callers pick their tenant).
 * Unset or anything else → refused at boot: a named error, exit 78 (configuration),
 * nothing served — never an unpinned server by accident. Env-credential mode is
 * unaffected. Spawned with every binary-contract key blank (degraded: no RPI call).
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BINARY_ENV_KEYS } from "../../scripts/binary-env";

const ENTRY = join(import.meta.dir, "../http.ts");
const REFUSAL = "[mcp-rpi] REFUSED — token mode (AUTH_REQUIRED on) needs an explicit tenant choice: RPI_PIN_CLIENT_ID=true";

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

/** Boot src/http.ts with `env`; its exit code (null = still serving after the wait), log and /health. */
async function boot(env: Record<string, string>): Promise<{ exitCode: number | null; log: string; health: number | "refused" }> {
  const cwd = mkdtempSync(join(tmpdir(), "rp-rpi-tenant-choice-"));
  const port = freePort();
  const child = Bun.spawn([process.execPath, "run", ENTRY], {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: cwd, ...Object.fromEntries(BINARY_ENV_KEYS.map((k) => [k.key, ""])), RPI_MCP_HTTP_PORT: String(port), ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  let health: number | "refused" = "refused";
  for (let i = 0; i < 60 && child.exitCode === null; i++) {
    try {
      health = (await fetch(`http://127.0.0.1:${port}/health`)).status;
      break;
    } catch {
      await Bun.sleep(100);
    }
  }
  const exitCode = child.exitCode;
  child.kill("SIGKILL");
  const log = (await new Response(child.stderr).text()) + (await new Response(child.stdout).text());
  rmSync(cwd, { recursive: true, force: true });
  return { exitCode, log, health };
}

describe("token mode requires an explicit tenant choice (RPI_PIN_CLIENT_ID)", () => {
  for (const [name, env] of [
    ["AUTH_REQUIRED unset (the default), no choice", {}],
    ["AUTH_REQUIRED=true, no choice", { AUTH_REQUIRED: "true" }],
    ["AUTH_REQUIRED=true, RPI_PIN_CLIENT_ID=yes (not a choice)", { AUTH_REQUIRED: "true", RPI_PIN_CLIENT_ID: "yes" }],
  ] as const) {
    it(`${name} → refused at boot: exit 78, the named error, nothing served`, async () => {
      const r = await boot(env);
      expect(r.exitCode).toBe(78);
      expect(r.health).toBe("refused");
      expect(r.log).toContain(REFUSAL);
    }, 30_000);
  }
  for (const choice of ["true", "false"]) {
    it(`token mode with RPI_PIN_CLIENT_ID=${choice} → boots (degraded here: no backend configured)`, async () => {
      const r = await boot({ AUTH_REQUIRED: "true", RPI_PIN_CLIENT_ID: choice });
      expect(r.exitCode).toBeNull();
      expect(r.health).toBe(200);
      expect(r.log).not.toContain("REFUSED");
    }, 30_000);
  }
  it("env-credential mode (AUTH_REQUIRED=false) → boots with no choice (unaffected)", async () => {
    const r = await boot({ AUTH_REQUIRED: "false", RPI_PROXY_USER: "svc", RPI_PROXY_PASS: "stand-in" });
    expect(r.exitCode).toBeNull();
    expect(r.health).toBe(200);
    expect(r.log).not.toContain("REFUSED");
  }, 30_000);
});
