/**
 * The rules `bun run check` applies to the root .env and to a running `bun run dev`
 * (scripts/check.ts), kept here so a test can hold them.
 */

/** `bun run check --running`: the four endpoints `bun run dev` serves on this machine. */
export const LIVE_ENDPOINTS: ReadonlyArray<readonly [name: string, url: string]> = [
  ["server", "http://localhost:3000/api/v1/health"],
  ["web", "http://localhost:3001/"],
  ["mcp-rpi", "http://localhost:3002/health"],
  ["mcp-drh", "http://localhost:3003/health"],
];

/**
 * Per probe. A fresh `bun run dev` compiles the web page on its first request (Next.js
 * dev), which takes far longer than a warm answer; a stopped service still fails at once.
 */
export const LIVE_PROBE_TIMEOUT_MS = 60_000;

/** A value copied straight from .env.example (`your-…`, `changeme-…`, `sk-ant-...`, `<user>`, an example.com host) is effectively unset. */
export function isPlaceholder(v: string): boolean {
  const t = v.trim();
  return (
    t.endsWith("...") ||
    t.startsWith("your-") ||
    t.startsWith("changeme-") ||
    (t.startsWith("<") && t.endsWith(">")) ||
    /^https?:\/\/([^/]*\.)?example\.(com|org|net)(\/|:|$)/i.test(t)
  );
}

const PROVIDER = "an LLM provider (AZURE_OPENAI_RESOURCE_NAME + AZURE_OPENAI_DEPLOYMENT_ID + AZURE_OPENAI_API_KEY, or ANTHROPIC_API_KEY, or OPENAI_API_KEY)";
const RPI_KEYS = ["RPI_INTEGRATION_API_URL", "RPI_OAUTH_CLIENT_ID", "RPI_OAUTH_CLIENT_SECRET", "RPI_DEFAULT_CLIENT_ID"];

/**
 * What the .env still lacks: ONE provider (Azure, Anthropic or OpenAI — the others stay
 * unset, as .env.example leaves them), AUTH_SECRET unless AUTH_REQUIRED=false, and the
 * RPI connection. Empty = nothing missing.
 */
export function envGaps(declared: ReadonlyMap<string, string>): string[] {
  const filled = (k: string) => {
    const v = declared.get(k);
    return !!v && !isPlaceholder(v);
  };
  const provider =
    ["AZURE_OPENAI_RESOURCE_NAME", "AZURE_OPENAI_DEPLOYMENT_ID", "AZURE_OPENAI_API_KEY"].every(filled) ||
    filled("ANTHROPIC_API_KEY") ||
    filled("OPENAI_API_KEY");
  const gaps = provider ? [] : [PROVIDER];
  if (declared.get("AUTH_REQUIRED")?.trim() !== "false" && !filled("AUTH_SECRET")) gaps.push("AUTH_SECRET");
  return [...gaps, ...RPI_KEYS.filter((k) => !filled(k))];
}
