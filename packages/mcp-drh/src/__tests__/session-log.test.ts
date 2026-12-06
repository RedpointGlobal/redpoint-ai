/**
 * MCP session ids never reach the log: a session id is a bearer of the session (whoever
 * holds it can resume it). The open/close lines name the event and the open count only.
 */
import { describe, it, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { sessionLogLine } from "../session-log.js";

describe("session log lines", () => {
  it("the event and the open count — nothing else", () => {
    expect(sessionLogLine("opened", 3)).toBe("Session opened (3 open)");
    expect(sessionLogLine("closed", 0)).toBe("Session closed (0 open)");
  });
  it("http.ts logs sessions only through sessionLogLine: no console line interpolates a session id", () => {
    const src = readFileSync(join(import.meta.dir, "../http.ts"), "utf8");
    const consoleLines = src.split("\n").filter((l) => /console\.(log|error|warn|info)\(/.test(l));
    for (const l of consoleLines) expect(l).not.toMatch(/\$\{\s*(id|sessionId|session\.id|sid)\s*\}/);
    expect(src).toContain('console.error(sessionLogLine("opened", sessions.size));');
    expect(src).toContain('console.error(sessionLogLine("closed", sessions.size));');
  });
});
