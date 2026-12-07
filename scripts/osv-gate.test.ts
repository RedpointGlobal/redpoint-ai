import { describe, expect, it } from "bun:test";
import { createHash } from "crypto";
import { type GateDeps, OSV_SCANNER, assetUrl, findings, osvProblem } from "./osv-gate";

const ROOT = "/repo";
const LOCK = "/repo/bun.lock";
const CACHED = `/repo/node_modules/.cache/osv-scanner/${OSV_SCANNER.version}/osv-scanner`;
const GOOD = new TextEncoder().encode("the pinned osv-scanner");
const BAD = new TextEncoder().encode("something else");
const PINNED = { ...OSV_SCANNER };
// The gate checks the binary against OSV_SCANNER.sha256; the fakes stand GOOD in for it.
(OSV_SCANNER as { sha256: string }).sha256 = createHash("sha256").update(GOOD).digest("hex");

const VULN_JSON = JSON.stringify({
  results: [
    { packages: [
      { package: { name: "b-pkg", version: "1.0.0" }, vulnerabilities: [{ id: "GHSA-bbbb" }] },
      { package: { name: "a-pkg", version: "2.0.0" }, vulnerabilities: [{ id: "GHSA-aaaa" }, { id: "GHSA-cccc" }] },
    ] },
  ],
});

function deps(over: Partial<GateDeps> & { files?: Record<string, Uint8Array> } = {}) {
  const files: Record<string, Uint8Array> = { [LOCK]: new Uint8Array(), ...(over.files ?? {}) };
  const calls = { downloads: [] as string[], runs: [] as Array<{ bin: string; args: string[] }> };
  const d: GateDeps = {
    env: {},
    platform: "linux",
    arch: "x64",
    exists: (p) => p in files,
    readBytes: (p) => files[p]!,
    writeExecutable: (p, b) => {
      files[p] = b;
    },
    download: async (url) => {
      calls.downloads.push(url);
      return GOOD;
    },
    run: (bin, args) => {
      calls.runs.push({ bin, args });
      return { status: 0, stdout: '{"results":[]}', stderr: "" };
    },
    ...over,
  };
  return { d, files, calls };
}

describe("osv-scanner lockfile gate", () => {
  it("a clean lockfile passes: the pinned binary is fetched once, then reused", async () => {
    const { d, calls } = deps();
    expect(await osvProblem(d, ROOT)).toBeNull();
    expect(calls.downloads).toEqual([assetUrl()]);
    expect(await osvProblem(d, ROOT)).toBeNull();
    expect(calls.downloads).toHaveLength(1);
    expect(calls.runs[0]).toEqual({ bin: CACHED, args: ["scan", "source", "--lockfile", LOCK, "--format", "json"] });
  });

  it("a config is passed with --config; a config that isn't there is a problem, and nothing runs", async () => {
    const CONFIG = "/tmp/pushed/osv-scanner.toml";
    const { d, calls } = deps({ files: { [CONFIG]: new Uint8Array() } });
    expect(await osvProblem(d, ROOT, LOCK, CONFIG)).toBeNull();
    expect(calls.runs[0]!.args).toEqual(["scan", "source", "--lockfile", LOCK, "--config", CONFIG, "--format", "json"]);
    const missing = deps();
    expect(await osvProblem(missing.d, ROOT, LOCK, CONFIG)).toBe(`${CONFIG} is missing`);
    expect(missing.calls.runs).toEqual([]);
  });

  it("a known vulnerability is a problem, naming each finding", async () => {
    const { d } = deps({ run: () => ({ status: 1, stdout: VULN_JSON, stderr: "" }) });
    expect(await osvProblem(d, ROOT)).toBe(
      "osv-scanner found 3 known vulnerabilities in bun.lock: GHSA-aaaa a-pkg@2.0.0, GHSA-bbbb b-pkg@1.0.0, GHSA-cccc a-pkg@2.0.0",
    );
  });

  it("a scanner failure (no network, bad flag) is a problem — fail closed", async () => {
    const { d } = deps({ run: () => ({ status: 127, stdout: "", stderr: "dial tcp: lookup api.osv.dev: no such host" }) });
    expect(await osvProblem(d, ROOT)).toContain("osv-scanner failed (exit 127): dial tcp: lookup api.osv.dev");
  });

  it("a downloaded binary that doesn't match the pinned sha256 is never run", async () => {
    const { d, calls } = deps({ download: async () => BAD });
    expect(await osvProblem(d, ROOT)).toContain("does not match its pinned sha256");
    expect(calls.runs).toEqual([]);
  });

  it("a failed download is a problem", async () => {
    const { d } = deps({ download: async () => { throw new Error("HTTP 404"); } });
    expect(await osvProblem(d, ROOT)).toContain(`could not fetch osv-scanner ${OSV_SCANNER.version}`);
  });

  it("OSV_SCANNER_BIN is used only when it is the pinned binary", async () => {
    const ok = deps({ env: { OSV_SCANNER_BIN: "/opt/osv" }, files: { "/opt/osv": GOOD } });
    expect(await osvProblem(ok.d, ROOT)).toBeNull();
    expect(ok.calls.downloads).toEqual([]);
    expect(ok.calls.runs[0]!.bin).toBe("/opt/osv");
    const other = deps({ env: { OSV_SCANNER_BIN: "/opt/osv" }, files: { "/opt/osv": BAD } });
    expect(await osvProblem(other.d, ROOT)).toContain("sha256 differs");
    expect(other.calls.runs).toEqual([]);
  });

  it("no pinned binary for another platform: set OSV_SCANNER_BIN", async () => {
    const { d } = deps({ platform: "win32" });
    expect(await osvProblem(d, ROOT)).toContain("no pinned osv-scanner for win32-x64");
  });

  it("the pin is a real release asset (v2.7.0, linux-amd64, a sha256)", () => {
    expect(PINNED.version).toBe("v2.7.0");
    expect(assetUrl(PINNED)).toBe("https://github.com/google/osv-scanner/releases/download/v2.7.0/osv-scanner_linux_amd64");
    expect(PINNED.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("findings() reads osv-scanner's JSON", () => {
    expect(findings('{"results":[]}')).toEqual([]);
    expect(findings(VULN_JSON)).toHaveLength(3);
  });
});
