/**
 * Are the MCP servers this app talks to answering yet?
 *
 * The bundle's MCP servers (the RPI and DRH servers built from this repository) share the
 * app server's network namespace and are never published, so only something INSIDE the unit can
 * ask them. The RPI server takes ~10 s to start (it fetches its API spec at
 * boot), and the web UI is up long before that: a rep's first question in those
 * seconds got "the tool server is not reachable". So the launcher and the release
 * smoke run this in the server container and wait for it before declaring the app
 * ready (bounded — a server that never answers is reported, not waited on forever):
 *
 *   bun run src/sidecars-ready.ts --wait 30      (exit 0 = all answer; 1 = not in time)
 *
 * The MCP URLs are the app's own (SEED_RPI_MCP_URL / DRH_MCP_URL, else the localhost
 * defaults the seed uses); each server's health is `<origin>/health`.
 */

/** The health URLs of the MCP servers the seeded workspaces use. */
export function sidecarHealthUrls(env: Record<string, string | undefined> = process.env): string[] {
  const mcp = [env.SEED_RPI_MCP_URL || "http://localhost:3002/mcp", env.DRH_MCP_URL || "http://localhost:3003/mcp"];
  return mcp.map((u) => `${new URL(u).origin}/health`);
}

/** One probe: true when every URL answers 200 (each bounded by `timeoutMs`). */
export async function sidecarsAnswer(urls: string[], fetchImpl: typeof fetch = fetch, timeoutMs = 2000): Promise<boolean> {
  const ok = await Promise.all(
    urls.map((u) =>
      fetchImpl(u, { signal: AbortSignal.timeout(timeoutMs) })
        .then((r) => r.status === 200)
        .catch(() => false),
    ),
  );
  return ok.every(Boolean);
}

/** Poll until every URL answers or `waitMs` has passed. Resolves true = ready. */
export async function waitForSidecars(
  urls: string[],
  waitMs: number,
  opts: { fetchImpl?: typeof fetch; intervalMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<boolean> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = now() + waitMs;
  for (;;) {
    if (await sidecarsAnswer(urls, opts.fetchImpl)) return true;
    if (now() >= deadline) return false;
    await sleep(opts.intervalMs ?? 1000);
  }
}

if (import.meta.main) {
  const i = process.argv.indexOf("--wait");
  const seconds = i >= 0 ? Number(process.argv[i + 1]) : 0;
  const urls = sidecarHealthUrls();
  const ready = await waitForSidecars(urls, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0);
  console.log(ready ? "ready" : `not ready: ${urls.join(", ")}`);
  process.exit(ready ? 0 : 1);
}
