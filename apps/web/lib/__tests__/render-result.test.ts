import { describe, expect, it } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { isDashboardSpec, isRejectedRender } from "../render-result";

const SERVER = join(import.meta.dir, "../../../server/src/agents");

describe("the tool-UIs read a render tool's result: a failure message draws nothing", () => {
  it("render_chart / render_stats rejections are recognised (the server's own wording)", () => {
    expect(isRejectedRender("Chart spec rejected — type: Invalid option. Fix these and call render_chart again.")).toBe(true);
    expect(isRejectedRender("Stat-tiles rejected — tiles: Too small. Fix these and call render_stats again.")).toBe(true);
    // The servers really say that (the helper and the tools can't drift apart).
    expect(readFileSync(join(SERVER, "render-chart.ts"), "utf8")).toContain("`Chart spec rejected — ");
    expect(readFileSync(join(SERVER, "render-stats.ts"), "utf8")).toContain("`Stat-tiles rejected — ");
  });
  it("a successful render's summary text, an object or nothing is not a rejection", () => {
    expect(isRejectedRender("Rendered a bar chart of 4 points.")).toBe(false);
    expect(isRejectedRender({ type: "bar" })).toBe(false);
    expect(isRejectedRender(undefined)).toBe(false);
  });
  it("a dashboard is drawn only from an assembled spec, never from a failure message (which crashed the panel)", () => {
    expect(isDashboardSpec({ panels: [{ type: "bar" }], columns: 2 })).toBe(true);
    for (const failure of [
      'Unknown viewId "x". Available views: a, b. Call render_view_dashboard again with one of these.',
      'Params rejected for view "v" — from: Required. Fix these and call render_view_dashboard again.',
      'Could not load data for view "v": RPI API error: 503',
      undefined,
      null,
      { title: "no panels" },
    ])
      expect({ failure, drawn: isDashboardSpec(failure) }).toEqual({ failure, drawn: false });
  });
  it("the three tool-UIs use the helpers", () => {
    const ui = (f: string) => readFileSync(join(import.meta.dir, "../../components/chat", f), "utf8");
    expect(ui("agent-dashboard.tsx")).toContain("isDashboardSpec<DashboardSpec>(result) ?");
    expect(ui("agent-chart.tsx")).toContain("isRejectedRender(result) ? null : <AgentChart spec={args} />");
    expect(ui("agent-stats.tsx")).toContain("isRejectedRender(result) ? null : <StatTiles spec={args} />");
  });
});
