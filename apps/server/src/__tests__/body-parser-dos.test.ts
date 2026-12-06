/**
 * Regression guard for CVE-2026-111181 / GHSA-27r3-jxmh-p828 (body-parser DoS).
 *
 * body-parser < 2.4.0, when a request carries Content-Encoding and a body of one
 * valid compressed frame followed by trailing bytes, left the decompression stream
 * attached with no error listener; the trailing bytes reached the finished decoder,
 * whose error became an uncaught exception that could terminate the process. Parsing
 * runs before routing, so the request needs no auth and no matching route — on our
 * A2A express server `express.json({ limit: "2mb" })` sits in front of the auth
 * middleware, so this is an anonymous reachable surface.
 *
 * This exercises the SAME `express.json({ limit })` wiring runA2AServer uses
 * (apps/server/src/a2a/server.ts) against the body-parser express resolves in our
 * tree. The fix (2.4.0) detaches and destroys the decoder with an error listener
 * and drains the request; the server answers an error and stays responsive.
 *
 * Note: on this stack (Bun / the pinned Node) the pre-2.4.0 path surfaces the decoder
 * error as a clean 4xx rather than a hard process crash, so this is a functional
 * regression guard on the patched behaviour (error + server stays up), not a
 * crash-repro harness.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import express, { type NextFunction, type Request, type Response } from "express";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";

describe("body-parser gzip trailing-bytes DoS (CVE-2026-111181)", () => {
  let server: ReturnType<express.Express["listen"]>;
  let url: string;

  beforeAll(async () => {
    const app = express();
    // The exact front-of-chain parser from a2a/server.ts.
    app.use(express.json({ limit: "2mb" }));
    app.post("/", (req: Request, res: Response) => res.json({ ok: true, body: req.body }));
    // Mirror express' default final error handling without the noisy stack dump.
    app.use((err: Error & { status?: number; statusCode?: number }, _req: Request, res: Response, _next: NextFunction) => {
      res.status(err.status ?? err.statusCode ?? 400).json({ error: err.message });
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    url = `http://localhost:${(server.address() as AddressInfo).port}/`;
  });

  afterAll(() => {
    server?.close();
  });

  const post = (body: BodyInit, headers: Record<string, string>) =>
    fetch(url, { method: "POST", headers, body });

  it("a gzip body with trailing bytes gets an error, not a crash — and the server keeps serving", async () => {
    const malformed = Buffer.concat([
      gzipSync(Buffer.from(JSON.stringify({ a: 1 }))),
      Buffer.from("trailing-garbage-after-the-frame"),
    ]);

    const res = await post(malformed, {
      "Content-Type": "application/json",
      "Content-Encoding": "gzip",
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);

    // The process did not die: a normal request right after is still served.
    const after = await post(JSON.stringify({ b: 2 }), { "Content-Type": "application/json" });
    expect(after.status).toBe(200);
    expect(await after.json()).toEqual({ ok: true, body: { b: 2 } });
  });

  it("a well-formed gzip body still parses", async () => {
    const good = gzipSync(Buffer.from(JSON.stringify({ hello: "world" })));
    const res = await post(good, {
      "Content-Type": "application/json",
      "Content-Encoding": "gzip",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, body: { hello: "world" } });
  });
});
