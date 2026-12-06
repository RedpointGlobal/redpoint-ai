/**
 * A failed chat request (an HTTP error from the chat route, a dropped connection) ends
 * the assistant message with an error, and the bubble must say so — it once stayed
 * empty forever. The browser proof forces a 500 and a network failure; this holds the
 * renderer in place.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const panel = readFileSync(join(import.meta.dir, "../../components/chat/chat-panel.tsx"), "utf8");
const assistantMessage = panel.slice(panel.indexOf("function AssistantMessage()"), panel.indexOf("function AssistantText()"));

describe("the assistant bubble renders a failed request", () => {
  it("AssistantMessage renders MessagePrimitive.Error with the error's message and a plain lead-in", () => {
    expect(assistantMessage).toContain("<MessagePrimitive.Error>");
    expect(assistantMessage).toContain("<ErrorPrimitive.Message");
    expect(assistantMessage).toContain("No answer: the request failed.");
    expect(assistantMessage).toContain('role="alert"');
  });
});
