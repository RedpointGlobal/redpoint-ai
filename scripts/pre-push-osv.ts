/**
 * The pre-push vulnerability gate (.githooks/pre-push runs it; `bun install` arms the
 * hook — package.json postinstall sets core.hooksPath to .githooks). For every ref
 * being pushed it scans the bun.lock OF THE PUSHED COMMIT (not the working tree)
 * with osv-scanner (scripts/osv-gate.ts: pinned, sha256-checked, fail closed),
 * applying that commit's osv-scanner.toml when it has one (the vulnerabilities it
 * accepts, each until a date). Any other known vulnerability, or a scanner that
 * can't run, blocks the push.
 *
 * It runs on the developer's machine only: the release pipeline never scans. A local
 * hook can be skipped (`git push --no-verify`); that is the nature of a client-side
 * gate.
 */
import { spawnSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { osvProblem } from "./osv-gate";

const ZERO = /^0+$/;

export interface PushedRef {
  localRef: string;
  localSha: string;
}

/** git's pre-push stdin: `<local ref> <local sha> <remote ref> <remote sha>` per line; deletes skipped. */
export function pushedRefs(stdin: string): PushedRef[] {
  return stdin
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f.length === 4 && !ZERO.test(f[1]!))
    .map((f) => ({ localRef: f[0]!, localSha: f[1]! }));
}

export interface PrePushDeps {
  /** bun.lock's text at a commit, or null when the commit has none. */
  lockAt: (sha: string) => string | null;
  /** osv-scanner.toml's text at a commit, or null when the commit has none. */
  configAt: (sha: string) => string | null;
  /** osv-scanner on a lockfile's text, with a config's text when there is one: the problem, or null when clean. */
  scan: (lockText: string, configText: string | null) => Promise<string | null>;
}

const fileAt = (sha: string, path: string) => {
  const r = spawnSync("git", ["show", `${sha}:${path}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
};

export const realPrePushDeps: PrePushDeps = {
  lockAt: (sha) => fileAt(sha, "bun.lock"),
  configAt: (sha) => fileAt(sha, "osv-scanner.toml"),
  scan: async (lockText, configText) => {
    const dir = mkdtempSync(join(tmpdir(), "pre-push-osv-"));
    try {
      const lockfile = join(dir, "bun.lock");
      writeFileSync(lockfile, lockText);
      if (configText === null) return await osvProblem(undefined, undefined, lockfile);
      const config = join(dir, "osv-scanner.toml");
      writeFileSync(config, configText);
      return await osvProblem(undefined, undefined, lockfile, config);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
};

/** Why each pushed ref may not be pushed (empty = the push may go). */
export async function prePushProblems(stdin: string, d: PrePushDeps = realPrePushDeps): Promise<string[]> {
  const problems: string[] = [];
  for (const ref of pushedRefs(stdin)) {
    const lock = d.lockAt(ref.localSha);
    if (lock === null) continue;
    const problem = await d.scan(lock, d.configAt(ref.localSha));
    if (problem) problems.push(`${ref.localRef} (${ref.localSha.slice(0, 12)}): ${problem}`);
  }
  return problems;
}

if (import.meta.main) {
  const stdin = await new Response(Bun.stdin.stream()).text();
  const problems = await prePushProblems(stdin);
  if (problems.length > 0) {
    for (const p of problems) console.error(`[pre-push] BLOCKED — ${p}`);
    console.error("[pre-push] fix the dependency (bun.lock) and push again.");
    process.exit(1);
  }
  console.error(`[pre-push] osv-scanner: no known vulnerability in the pushed bun.lock (${pushedRefs(stdin).length} ref(s))`);
}
