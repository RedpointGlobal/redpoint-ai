import { describe, expect, it } from "bun:test";
import { spawnSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { writeBundleZip, zipEntryMode } from "../bundle-zip";

describe("writeBundleZip (adm-zip): the modes, the Unix origin and STORED entries an unzip honours", () => {
  const dir = mkdtempSync(join(tmpdir(), "rp-ai-bundle-zip-"));
  const files = [".env", "docker-compose.yml", "start_redpoint-ai.bat", "stop_redpoint-ai.bat", "_rp-ai_quick-start_docker-container.txt", "rp-ai-images.tar"];
  for (const f of files) writeFileSync(join(dir, f.replace(/^\./, "dot")), f === "rp-ai-images.tar" ? Buffer.alloc(64 * 1024, 7) : `${f}\n`);
  const zipPath = join(dir, "out.zip");
  writeBundleZip(zipPath, files.map((f) => ({ name: f, file: join(dir, f.replace(/^\./, "dot")), mode: zipEntryMode(f) })));
  const info = JSON.parse(
    spawnSync("python3", ["-I", "-c", "import sys,json,zipfile;print(json.dumps([[i.filename,i.create_system,oct((i.external_attr>>16)&0o777),i.compress_type,i.file_size==i.compress_size] for i in zipfile.ZipFile(sys.argv[1]).infolist()]))", zipPath], { encoding: "utf8" }).stdout,
  ) as Array<[string, number, string, number, boolean]>;
  it("every entry at the root, made on Unix (3), STORED (size unchanged)", () => {
    expect(info.map((e) => e[0]).sort()).toEqual([...files].sort());
    for (const [name, system, , method, stored] of info) expect([name, system, method, stored]).toEqual([name, 3, 0, true]);
  });
  it(".env 0600, everything else 0644 (a shell launcher would be 0755)", () => {
    expect(Object.fromEntries(info.map((e) => [e[0], e[2]]))).toEqual({
      ".env": "0o600",
      "docker-compose.yml": "0o644",
      "start_redpoint-ai.bat": "0o644",
      "stop_redpoint-ai.bat": "0o644",
      "_rp-ai_quick-start_docker-container.txt": "0o644",
      "rp-ai-images.tar": "0o644",
    });
    expect(zipEntryMode("start.sh").toString(8)).toBe("755");
  });
  it.skipIf(!spawnSync("sh", ["-c", "command -v unzip"]).stdout?.toString().trim())("unzip restores the modes; the content round-trips", () => {
    const out = join(dir, "x");
    expect(spawnSync("unzip", ["-q", zipPath, "-d", out]).status).toBe(0);
    expect((statSync(join(out, ".env")).mode & 0o777).toString(8)).toBe("600");
    expect(readFileSync(join(out, "rp-ai-images.tar")).equals(Buffer.alloc(64 * 1024, 7))).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
  it("build-docker-bundle packs through writeBundleZip, with no archiver anywhere", () => {
    const src = readFileSync(join(import.meta.dir, "..", "build-docker-bundle.ts"), "utf8");
    expect(src).toContain("writeBundleZip(zipPath, bundleFiles.map((f) => ({ name: f, file: join(stage, f), mode: zipEntryMode(f) })));");
    expect(src).not.toMatch(/archiver/);
    expect(readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8")).not.toMatch(/"(@types\/)?archiver"/);
  });
});
