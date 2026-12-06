/**
 * The published ports of a compose file AS DOCKER COMPOSE RENDERS THEM (`docker compose
 * config`, env-resolved), so a conditional binding such as `${RPI_PROXY_PASS:+127.0.0.1:}`
 * is judged by what it resolves to in each mode — never by a text match on the YAML.
 *
 * renderedPorts(compose, env) → sorted "<service> <host_ip>:<published>:<target>" entries.
 * The compose is rendered in a scratch directory beside an empty .env (the bundles' env_file),
 * with ONLY `env` as the interpolation environment (the caller's own variables never leak in).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Whether `docker compose` is on this machine (the rendering needs only the CLI, not a daemon). */
export const HAS_COMPOSE = spawnSync("docker", ["compose", "version"], { encoding: "utf8" }).status === 0;

export function renderedPorts(compose: string, env: Record<string, string> = {}): string[] {
  const dir = mkdtempSync(join(tmpdir(), "compose-ports-"));
  try {
    writeFileSync(join(dir, "docker-compose.yml"), compose);
    writeFileSync(join(dir, ".env"), "");
    const r = spawnSync("docker", ["compose", "-f", "docker-compose.yml", "config", "--format", "json"], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? dir, ...env },
    });
    if (r.status !== 0) throw new Error(`docker compose config failed: ${r.stderr}`);
    const config = JSON.parse(r.stdout) as { services: Record<string, { ports?: Array<{ host_ip?: string; published?: string | number; target: number }> }> };
    return Object.entries(config.services)
      .flatMap(([name, s]) => (s.ports ?? []).map((p) => `${name} ${p.host_ip ?? "0.0.0.0"}:${p.published}:${p.target}`))
      .sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The two modes a bundle runs in: per-user (no native login) and native credentials (the login set). */
export const MODES: ReadonlyArray<[label: string, env: Record<string, string>]> = [
  ["per-user (logins blank)", {}],
  ["native (RPI login set)", { RPI_PROXY_USER: "u", RPI_PROXY_PASS: "p", DRH_PROXY_USER: "u", DRH_PROXY_PASS: "p" }],
];
