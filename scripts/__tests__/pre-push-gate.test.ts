/**
 * The vulnerability gate is a LOCAL pre-push hook, not a release step:
 *   - `bun install` arms it for THIS worktree only (git config --worktree
 *     core.hooksPath .githooks: this line is a worktree of a repository other lines
 *     share), and the committed, executable .githooks/pre-push runs
 *     scripts/pre-push-osv.ts, then the repository's own pre-push hook;
 *   - the release path (build:bundle, the MCP servers' release:zip) never runs osv-scanner;
 *   - the hook scans the bun.lock of each PUSHED commit, with that commit's
 *     osv-scanner.toml (accepted vulnerabilities) when it has one, and blocks on a finding.
 * (scripts/osv-gate.test.ts covers the scanner itself: the pinned binary, fail-closed.)
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "child_process";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { prePushProblems, pushedRefs } from "../pre-push-osv";

const ROOT = join(import.meta.dir, "../..");
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const ZERO = "0".repeat(40);
const FINDING = "osv-scanner found 1 known vulnerability in bun.lock: GHSA-xxxx-yyyy-zzzz some-pkg@1.0.0";

describe("the pre-push vulnerability gate — wiring", () => {
  it("bun install arms it for this worktree only (the repository's other worktrees keep their hooks)", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts.postinstall).toContain("git config extensions.worktreeConfig true; git config --worktree core.hooksPath .githooks");
    expect(pkg.scripts.postinstall).not.toMatch(/git config core\.hooksPath/);
  });

  it("the hook then runs the repository's own pre-push hook with the same refs", () => {
    const hook = read(".githooks/pre-push");
    expect(hook).toContain('COMMON="$(git rev-parse --git-common-dir)/hooks/pre-push"');
    expect(hook).toContain('printf \'%s\\n\' "$IN" | "$COMMON" "$@" || exit 1');
  });

  it(".githooks/pre-push is committed executable and runs scripts/pre-push-osv.ts first", () => {
    const mode = spawnSync("git", ["ls-files", "-s", ".githooks/pre-push"], { cwd: ROOT, encoding: "utf8" }).stdout;
    expect(mode.startsWith("100755 ")).toBe(true);
    expect(read(".githooks/pre-push")).toContain('| bun scripts/pre-push-osv.ts "$@" || exit 1');
  });

  it("the release path never runs osv-scanner: only the pre-push gate imports it", () => {
    const importers = readdirSync(join(ROOT, "scripts"))
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .filter((f) => /from\s+["']\.\/osv-gate["']/.test(read(`scripts/${f}`)));
    expect(importers).toEqual(["pre-push-osv.ts"]);
    for (const entry of ["scripts/build-docker-bundle.ts", "packages/mcp-rpi/scripts/release-zip.ts", "packages/mcp-drh/scripts/release-zip.ts"])
      expect(read(entry)).not.toMatch(/osv/i);
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(Object.values(pkg.scripts).join("\n")).not.toMatch(/osv|pre-push/i);
  });
});

describe("the accepted vulnerabilities (osv-scanner.toml)", () => {
  const entries = read("osv-scanner.toml").split("[[IgnoredVulns]]").slice(1);

  it("each names its advisory, says why, and expires", () => {
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e).toMatch(/^id = "GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}"$/m);
      expect(e).toMatch(/^reason = ".{10,}"$/m);
      expect(e).toMatch(/^ignoreUntil = \d{4}-\d{2}-\d{2}$/m);
    }
  });

  it("no advisory is listed twice", () => {
    const ids = entries.map((e) => /^id = "([^"]+)"$/m.exec(e)![1]);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("the pre-push vulnerability gate — what it blocks", () => {
  const deps = (
    locks: Record<string, string | null>,
    findings: Record<string, string | null>,
    configs: Record<string, string | null> = {},
  ) => {
    const scanned: string[] = [];
    const configsScanned: Array<string | null> = [];
    return {
      scanned,
      configsScanned,
      d: {
        lockAt: (sha: string) => locks[sha] ?? null,
        configAt: (sha: string) => configs[sha] ?? null,
        scan: async (lock: string, config: string | null) => {
          scanned.push(lock);
          configsScanned.push(config);
          return findings[lock] ?? null;
        },
      },
    };
  };

  it("reads git's pre-push lines and skips deletes", () => {
    expect(pushedRefs(`refs/heads/a ${SHA_A} refs/heads/a ${ZERO}\nrefs/heads/x ${ZERO} refs/heads/x ${SHA_B}\n`)).toEqual([
      { localRef: "refs/heads/a", localSha: SHA_A },
    ]);
  });

  it("a known vulnerability in the pushed commit's bun.lock BLOCKS the push", async () => {
    const { d } = deps({ [SHA_A]: "vulnerable-lock" }, { "vulnerable-lock": FINDING });
    expect(await prePushProblems(`refs/heads/a ${SHA_A} refs/heads/a ${ZERO}\n`, d)).toEqual([`refs/heads/a (${SHA_A.slice(0, 12)}): ${FINDING}`]);
  });

  it("a scanner that can't run BLOCKS too (fail closed)", async () => {
    const { d } = deps({ [SHA_A]: "lock" }, { lock: "osv-scanner failed (exit 127): no network" });
    expect(await prePushProblems(`refs/heads/a ${SHA_A} refs/heads/a ${ZERO}\n`, d)).toHaveLength(1);
  });

  it("a clean bun.lock lets the push go", async () => {
    const { d } = deps({ [SHA_A]: "clean-lock" }, {});
    expect(await prePushProblems(`refs/heads/a ${SHA_A} refs/heads/a ${ZERO}\n`, d)).toEqual([]);
  });

  it("each pushed commit's own osv-scanner.toml is applied; a commit without one is scanned with none", async () => {
    const { d, configsScanned } = deps({ [SHA_A]: "lock-a", [SHA_B]: "lock-b" }, {}, { [SHA_A]: "accepted-a" });
    await prePushProblems(`refs/heads/a ${SHA_A} refs/heads/a ${ZERO}\nrefs/heads/b ${SHA_B} refs/heads/b ${ZERO}\n`, d);
    expect(configsScanned).toEqual(["accepted-a", null]);
  });

  it("every pushed ref is scanned at its own commit; a commit with no bun.lock is skipped", async () => {
    const { d, scanned } = deps({ [SHA_A]: "lock-a", [SHA_B]: null }, { "lock-a": FINDING });
    const problems = await prePushProblems(`refs/heads/a ${SHA_A} refs/heads/a ${ZERO}\nrefs/heads/b ${SHA_B} refs/heads/master ${ZERO}\n`, d);
    expect(scanned).toEqual(["lock-a"]);
    expect(problems).toHaveLength(1);
  });
});
