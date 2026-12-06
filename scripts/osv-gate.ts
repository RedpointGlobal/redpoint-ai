/**
 * The vulnerability gate: a lockfile must have NO known vulnerability (OSV.dev, via
 * osv-scanner). It runs on the developer's machine, before a push
 * (scripts/pre-push-osv.ts, the committed .githooks/pre-push), never in the
 * release pipeline.
 *
 * osv-scanner is a Go binary, not a package: the gate uses a PINNED release
 * (OSV_SCANNER below), fetched from its GitHub release on first use into
 * node_modules/.cache/osv-scanner/<version>/ and checked against the pinned sha256
 * before it ever runs. OSV_SCANNER_BIN points at another copy (a local install);
 * that copy must have the same sha256. Only linux-x64 is pinned; elsewhere set
 * OSV_SCANNER_BIN.
 *
 * It scans one bun.lock (`scan source --lockfile`), against the OSV.dev API
 * (network). A config (an osv-scanner.toml) may list accepted vulnerabilities
 * ([[IgnoredVulns]], each with a reason and an ignoreUntil date), passed with
 * --config. Fail closed: a finding, a scanner error, a missing or mismatched
 * binary, an unsupported platform — each is a problem.
 */
import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");

export const OSV_SCANNER = {
  version: "v2.7.0",
  asset: "osv-scanner_linux_amd64",
  /** sha256 of the asset, from the release's osv-scanner_SHA256SUMS. */
  sha256: "160c6253e2922e9e0a6a9771c5c4c40a4b3c6090b34a3cdd5e80c96cc2e4218b",
} as const;

export const assetUrl = (v = OSV_SCANNER) =>
  `https://github.com/google/osv-scanner/releases/download/${v.version}/${v.asset}`;

export interface GateDeps {
  env: Record<string, string | undefined>;
  platform: string;
  arch: string;
  exists: (path: string) => boolean;
  readBytes: (path: string) => Uint8Array;
  writeExecutable: (path: string, bytes: Uint8Array) => void;
  download: (url: string) => Promise<Uint8Array>;
  run: (bin: string, args: string[]) => { status: number | null; stdout: string; stderr: string };
}

export const realDeps: GateDeps = {
  env: process.env,
  platform: process.platform,
  arch: process.arch,
  exists: existsSync,
  readBytes: (p) => readFileSync(p),
  writeExecutable: (p, bytes) => {
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, bytes);
    chmodSync(p, 0o755);
  },
  download: async (url) => {
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  },
  run: (bin, args) => {
    const r = spawnSync(bin, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? String(r.error ?? "") };
  },
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The pinned scanner's path, verified; or the reason there is none. */
export async function scannerBinary(d: GateDeps, root = ROOT): Promise<{ bin: string } | { problem: string }> {
  const pinned = d.env.OSV_SCANNER_BIN;
  if (pinned) {
    if (!d.exists(pinned)) return { problem: `OSV_SCANNER_BIN=${pinned} does not exist` };
    if (sha256(d.readBytes(pinned)) !== OSV_SCANNER.sha256)
      return { problem: `OSV_SCANNER_BIN is not osv-scanner ${OSV_SCANNER.version} (${OSV_SCANNER.asset}: sha256 differs)` };
    return { bin: pinned };
  }
  if (d.platform !== "linux" || d.arch !== "x64")
    return { problem: `no pinned osv-scanner for ${d.platform}-${d.arch}; set OSV_SCANNER_BIN to osv-scanner ${OSV_SCANNER.version}` };
  const bin = join(root, "node_modules", ".cache", "osv-scanner", OSV_SCANNER.version, "osv-scanner");
  if (!d.exists(bin) || sha256(d.readBytes(bin)) !== OSV_SCANNER.sha256) {
    let bytes: Uint8Array;
    try {
      bytes = await d.download(assetUrl());
    } catch (e) {
      return { problem: `could not fetch osv-scanner ${OSV_SCANNER.version} (${assetUrl()}): ${(e as Error).message}` };
    }
    if (sha256(bytes) !== OSV_SCANNER.sha256)
      return { problem: `the downloaded osv-scanner ${OSV_SCANNER.version} does not match its pinned sha256 — not run` };
    d.writeExecutable(bin, bytes);
  }
  return { bin };
}

interface OsvJson {
  results?: Array<{ packages?: Array<{ package: { name: string; version: string }; vulnerabilities?: Array<{ id: string }> }> }>;
}

/** The known vulnerabilities in bun.lock, as "<id> <package>@<version>" — or the reason the scan failed. */
export function findings(stdout: string): string[] {
  const parsed = JSON.parse(stdout) as OsvJson;
  const out: string[] = [];
  for (const r of parsed.results ?? [])
    for (const p of r.packages ?? [])
      for (const v of p.vulnerabilities ?? []) out.push(`${v.id} ${p.package.name}@${p.package.version}`);
  return out.sort();
}

/**
 * Why `lockfile` is not clean, or null when osv-scanner finds nothing. `root` is
 * the repository (where the pinned binary is cached); the lockfile defaults to its
 * bun.lock and may be another (a pushed commit's, extracted). `config`, when given,
 * is the osv-scanner.toml to apply (a pushed commit's, extracted).
 */
export async function osvProblem(
  d: GateDeps = realDeps,
  root = ROOT,
  lockfile = join(root, "bun.lock"),
  config?: string,
): Promise<string | null> {
  if (!d.exists(lockfile)) return "bun.lock is missing";
  if (config !== undefined && !d.exists(config)) return `${config} is missing`;
  const scanner = await scannerBinary(d, root);
  if ("problem" in scanner) return `osv-scanner gate: ${scanner.problem}`;
  const r = d.run(scanner.bin, [
    "scan", "source", "--lockfile", lockfile, ...(config === undefined ? [] : ["--config", config]), "--format", "json",
  ]);
  // osv-scanner: 0 = no vulnerabilities, 1 = vulnerabilities found, anything else = it failed.
  if (r.status === 0) return null;
  if (r.status === 1) {
    let list: string[];
    try {
      list = findings(r.stdout);
    } catch {
      return "osv-scanner reported vulnerabilities, and its JSON could not be read";
    }
    return `osv-scanner found ${list.length} known vulnerabilit${list.length === 1 ? "y" : "ies"} in bun.lock: ${list.join(", ")}`;
  }
  return `osv-scanner failed (exit ${r.status}): ${r.stderr.trim().split("\n").slice(-3).join(" | ").slice(0, 300)}`;
}
