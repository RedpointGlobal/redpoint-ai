/**
 * Every place the docs (and the binaries' quick start) state how many tools an MCP
 * server lists says the number the server is pinned to (tool-surface.ts — the binary
 * smoke and each package's tool-surface test hold the server to it).
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { EXPOSED_TOOL_COUNT as RPI } from "../../packages/mcp-rpi/src/tool-surface.js";
import { EXPOSED_TOOL_COUNT as DRH } from "../../packages/mcp-drh/src/tool-surface.js";

const ROOT = join(import.meta.dir, "../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

describe("documented tool counts = the servers' pinned counts", () => {
  it.each([
    ["README.md", `RPI MCP server (${RPI} tools:`],
    ["docs/getting-started.md", `(RPI ${RPI} of `],
    ["docs/getting-started.md", `DRH ${DRH} of `],
    ["docs/rpi-mcp-server.md", `It lists ${RPI} tools`],
    ["docs/rpi-mcp-server.md", `a client gets all ${RPI} tools`],
    ["docs/faq.md", `exposes ${RPI} tools`],
    ["docs/skills.md", `lists ${RPI} tools`],
    ["docs/architecture.md", `**${RPI} exposed tools**`],
    ["docs/architecture.md", `${RPI} exposed**`],
    ["docs/architecture.md", `**RPI ${RPI} of `],
    ["docs/architecture.md", `**Data Readiness Hub ${DRH} of `],
    ["docs/drh-mcp-server.md", `the server lists ${DRH}`],
    ["packages/mcp-rpi/scripts/copy-dist-templates.ts", `(RPI)  ${RPI} tools   localhost:3002`],
    ["packages/mcp-rpi/scripts/copy-dist-templates.ts", `(DRH)    ${DRH} tools   localhost:3003`],
    ["packages/mcp-drh/scripts/copy-dist-templates.ts", `(RPI)  ${RPI} tools   localhost:3002`],
    ["packages/mcp-drh/scripts/copy-dist-templates.ts", `(DRH)    ${DRH} tools   localhost:3003`],
  ])("%s says %s", (file, text) => {
    expect(read(file)).toContain(text);
  });
});
