/**
 * The docker bundle's zip writer (adm-zip): each entry at the zip root with its unix mode
 * and a Unix "made by", STORED, never deflated — the images tar is already compressed
 * data, and build-docker-bundle refuses a zip smaller than the tar it carries. It builds
 * the zip in memory, about twice the images tar.
 */
import AdmZip from "adm-zip";
import { readFileSync } from "node:fs";

/** A bundle entry's unix mode: `.env` 0600 (it holds secrets), shell launchers 0755, the rest 0644. */
export function zipEntryMode(name: string): number {
  if (/(^|\/)\.env$/.test(name)) return 0o600;
  return /\.(sh|command)$/.test(name) ? 0o755 : 0o644;
}

/** Write `entries` (name at the zip root, source file, mode) to `zipPath`, STORED, made on Unix. */
export function writeBundleZip(zipPath: string, entries: ReadonlyArray<{ name: string; file: string; mode: number }>): void {
  const zip = new AdmZip();
  for (const e of entries) {
    zip.addFile(e.name, readFileSync(e.file), "", e.mode);
    const entry = zip.getEntry(e.name)!;
    entry.header.method = 0;
    entry.header.made = (3 << 8) | (entry.header.made & 0xff); // 3 = Unix
  }
  zip.writeZip(zipPath);
}
