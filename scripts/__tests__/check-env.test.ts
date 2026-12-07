/** `bun run check`: the .env gap rule and the live probes (scripts/check-env.ts). */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { envGaps, LIVE_ENDPOINTS, LIVE_PROBE_TIMEOUT_MS } from "../check-env.js";

const ROOT = join(import.meta.dir, "../..");
const parse = (text: string) => {
  const m = new Map<string, string>();
  for (const line of text.split("\n")) {
    const x = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/);
    if (x) m.set(x[1]!, x[2]!.trim());
  }
  return m;
};
const RPI = { RPI_INTEGRATION_API_URL: "https://rpi.test", RPI_OAUTH_CLIENT_ID: "c", RPI_OAUTH_CLIENT_SECRET: "s", RPI_DEFAULT_CLIENT_ID: "t" };
const AZURE = { AZURE_OPENAI_RESOURCE_NAME: "r", AZURE_OPENAI_DEPLOYMENT_ID: "d", AZURE_OPENAI_API_KEY: "k" };
const env = (o: Record<string, string>) => new Map(Object.entries(o));

describe("bun run check — the .env gaps", () => {
  it("an Azure-configured .env has no gaps: the other providers stay unset, as .env.example leaves them", () => {
    expect(envGaps(env({ ...AZURE, ...RPI, AUTH_SECRET: "x" }))).toEqual([]);
  });
  it("Anthropic or OpenAI alone is a provider too", () => {
    expect(envGaps(env({ ANTHROPIC_API_KEY: "a", ...RPI, AUTH_SECRET: "x" }))).toEqual([]);
    expect(envGaps(env({ OPENAI_API_KEY: "o", ...RPI, AUTH_SECRET: "x" }))).toEqual([]);
  });
  it("no provider (or a partial Azure one) is ONE gap naming the choice; AUTH_SECRET only with sign-in on", () => {
    const gaps = envGaps(env({ AZURE_OPENAI_API_KEY: "k", ...RPI }));
    expect(gaps).toHaveLength(2);
    expect(gaps[0]).toStartWith("an LLM provider");
    expect(gaps[1]).toBe("AUTH_SECRET");
    expect(envGaps(env({ ...AZURE, ...RPI, AUTH_REQUIRED: "false" }))).toEqual([]);
  });
  it("an unedited .env.example lists the provider, AUTH_SECRET and every RPI value — and nothing it doesn't ask for", () => {
    const gaps = envGaps(parse(readFileSync(join(ROOT, ".env.example"), "utf8")));
    expect(gaps.slice(1)).toEqual(["AUTH_SECRET", "RPI_INTEGRATION_API_URL", "RPI_OAUTH_CLIENT_ID", "RPI_OAUTH_CLIENT_SECRET", "RPI_DEFAULT_CLIENT_ID"]);
    expect(gaps.join(" ")).not.toMatch(/\bANTHROPIC_API_KEY\b.*\bOPENAI_API_KEY\b.*,/);
  });
});

describe("bun run check --running", () => {
  it("probes all four endpoints `bun run dev` serves, DRH included", () => {
    expect(LIVE_ENDPOINTS.map(([n, u]) => `${n} ${u}`)).toEqual([
      "server http://localhost:3000/api/v1/health",
      "web http://localhost:3001/",
      "mcp-rpi http://localhost:3002/health",
      "mcp-drh http://localhost:3003/health",
    ]);
  });
  it("waits long enough for the web's first page compile (a fresh `bun run dev` took over 2 s)", () => {
    expect(LIVE_PROBE_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
  });
  it("points only at `bun run dev` (the dev compose doesn't publish the MCP servers)", () => {
    const src = readFileSync(join(ROOT, "scripts/check.ts"), "utf8");
    expect(src).not.toContain("docker compose up");
    expect(src).not.toMatch(/AbortSignal\.timeout\(2000\)/);
  });
});
