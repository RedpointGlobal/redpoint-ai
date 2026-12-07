/**
 * The self-host bundle publishes ONE door: the web app on 3001 (login-gated). The app
 * server and both MCP servers run inside the unit and are never published — the web
 * reaches the server through its same-origin /api/proxy/* routes, and the server reaches
 * the MCP servers on localhost: the three share ONE network namespace (`net` holds it), so
 * an MCP server running on one account (bound to the loopback) is still reachable. A client
 * that wants an MCP server directly runs the standalone server instead. The dev compose
 * binds everything to this machine only.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HAS_COMPOSE, MODES, renderedPorts } from "./compose-ports";

const REPO = join(import.meta.dir, "..", "..");
const read = (p: string) => readFileSync(join(REPO, p), "utf8");

/** Every published mapping (`- "host:container"` / `- "ip:host:container"`) in a compose. */
export function publishedPorts(compose: string): string[] {
  return [...compose.matchAll(/^\s+- "((?:[\d.]+:)?\d+:\d+)"/gm)].map((m) => m[1]!);
}
/** One service's block of a compose (to the next top-level service or volumes). */
function service(compose: string, name: string): string {
  const start = compose.indexOf(`\n  ${name}:\n`);
  if (start < 0) throw new Error(`no ${name} service`);
  const rest = compose.slice(start + 1);
  const end = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:\n|\n[a-z]/);
  return end < 0 ? rest : rest.slice(0, end + 1);
}

describe("the self-host bundle publishes only the web app", () => {
  const bundle = read("packaging/docker-bundle/docker-compose.yml");

  it("exactly one published mapping: the web on 3001", () => {
    expect(publishedPorts(bundle)).toEqual(["3001:3001"]);
    expect(service(bundle, "web")).toContain('- "3001:3001"');
  });

  it("the server and both MCP servers publish nothing and share ONE namespace (they meet on localhost); the web reaches the server by the `server` alias", () => {
    for (const name of ["net", "server", "mcp-rpi", "mcp-drh"]) expect([name, /\n\s+ports:/.test(service(bundle, name))]).toEqual([name, false]);
    for (const name of ["server", "mcp-rpi", "mcp-drh"]) expect([name, service(bundle, name).includes('network_mode: "service:net"')]).toEqual([name, true]);
    expect(service(bundle, "net")).toContain("aliases: [server]");
    expect(bundle).not.toMatch(/SEED_RPI_MCP_URL|DRH_MCP_URL|mcp-rpi:3002|mcp-drh:3003/);
    expect(bundle).toContain("NEXT_PUBLIC_API_URL=http://server:3000");
  });
  it("the DRH MCP server runs on its account (the one per-service override); the launcher waits for both MCP servers", () => {
    expect(service(bundle, "mcp-drh")).toContain("- AUTH_REQUIRED=false");
    for (const name of ["server", "web", "mcp-rpi"]) expect([name, /AUTH_REQUIRED/.test(service(bundle, name).replace(/#.*$/gm, ""))]).toEqual([name, false]);
    expect(read("packaging/docker-bundle/start_redpoint-ai.bat")).toContain("docker compose exec -T server bun run src/sidecars-ready.ts --wait 30");
    expect(read("scripts/smoke-bundle.ts")).toContain('"src/sidecars-ready.ts", "--wait"');
  });

  it("the launcher, the quick start and the bundle smoke never point at 3000/3002/3003 on the host", () => {
    for (const p of ["packaging/docker-bundle/start_redpoint-ai.bat", "packaging/docker-bundle/_rp-ai_quick-start_docker-container.txt"]) {
      expect([p, /localhost:300[023]|publish=300[023]/.test(read(p))]).toEqual([p, false]);
    }
    expect(read("scripts/smoke-bundle.ts")).not.toContain('"http://127.0.0.1:3000"');
  });
});

describe("the dev compose (as written): the server gets what it needs", () => {
  it("forwards the Azure deployment and the A2A auth mode (without them the seed falls back to its default deployment and A2A never starts)", () => {
    const server = service(read("docker-compose.yml"), "server");
    for (const key of ["AZURE_OPENAI_DEPLOYMENT_ID", "A2A_ENABLED", "A2A_WORKSPACE_ID", "A2A_AUTH_MODE", "A2A_BEARER_TOKEN"]) expect([key, server.includes(`- ${key}=\${${key}:-`)]).toEqual([key, true]);
  });
});

describe("the dev compose (as written): the MCP servers are internal", () => {
  it("publishes no MCP server port and no postgres port", () => {
    const dev = read("docker-compose.yml").replace(/#.*$/gm, "");
    for (const port of ["3002", "3003", "5432"]) expect([port, new RegExp(`:${port}["']?\\s*$`, "m").test(dev)]).toEqual([port, false]);
    for (const name of ["server", "mcp-rpi", "mcp-drh", "postgres"]) expect([name, /\n\s+ports:/.test(service(dev, name))]).toEqual([name, false]);
  });
});

describe.skipIf(!HAS_COMPOSE)("AS DOCKER COMPOSE RENDERS IT (env-resolved): the self-host class posture", () => {
  for (const [mode, env] of MODES) {
    it(`the bundle, ${mode}: exactly ONE published port — the web app on 3001, all interfaces (the operational, login-gated door)`, () => {
      const ports = renderedPorts(read("packaging/docker-bundle/docker-compose.yml"), env);
      expect(ports).toEqual(["web 0.0.0.0:3001:3001"]);
      for (const absent of [":3000:", ":3002:", ":3003:", ":5432:"]) expect([absent, ports.some((p) => p.includes(absent))]).toEqual([absent, false]);
      for (const svc of ["server ", "mcp-rpi ", "mcp-drh "]) expect([svc, ports.some((p) => p.startsWith(svc))]).toEqual([svc, false]);
    });
  }
  it("the dev compose, every profile on: exactly the web UI, the app server's API and A2A, each 127.0.0.1-bound; the MCP servers and postgres are never published", () => {
    const ports = renderedPorts(read("docker-compose.yml"), { COMPOSE_PROFILES: "*" });
    expect(ports).toEqual(["net 127.0.0.1:3000:3000", "net 127.0.0.1:4100:4100", "web 127.0.0.1:3001:3001"]);
  });
});

describe("the dev compose binds every published port to this machine only", () => {
  it("every mapping is 127.0.0.1-bound", () => {
    const published = publishedPorts(read("docker-compose.yml"));
    expect(published.length).toBeGreaterThan(0);
    for (const p of published) expect(p.startsWith("127.0.0.1:")).toBe(true);
  });
});
