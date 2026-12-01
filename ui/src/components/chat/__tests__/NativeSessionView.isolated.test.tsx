import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentEventEnvelope } from "../../../api/agent-session";
import { useChatSessionStore } from "../../../stores/chat-session-store";
import { NativeSessionView } from "../NativeSessionView";

describe("NativeSessionView", () => {
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      SVGElement: window.SVGElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    container = document.getElementById("root") as HTMLElement;
    root = createRoot(container);
    useChatSessionStore.getState().reset();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    useChatSessionStore.getState().reset();
  });

  test("renders an honest empty current-session state", async () => {
    await act(async () => root.render(<NativeSessionView />));

    expect(container.textContent).toContain("# current agent session");
    expect(container.textContent).toContain("no agent activity yet");
    expect(container.querySelector('[aria-label="Native CLI transcript"]')?.className).toContain("overflow-auto");
  });

  test("reacts to store envelopes and keeps arbitrary output as text", async () => {
    useChatSessionStore.getState().setSessionId("session-1");
    await act(async () => root.render(<NativeSessionView />));
    await act(async () => {
      useChatSessionStore.getState().appendEnvelopes([
        envelope(1, "tool_use", {
          type: "tool_use",
          toolName: "Bash",
          toolUseId: "tool-1",
          input: { command: "bun test" },
        }),
        envelope(2, "tool_result", {
          type: "tool_result",
          toolUseId: "tool-1",
          output: "<script>alert('x')</script>\u001b[32mpassed\u001b[0m",
          isError: false,
        }),
      ]);
    });

    expect(container.textContent).toContain("$ bun test");
    expect(container.textContent).toContain("<script>alert('x')</script>passed");
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector('[data-native-line-kind="command"]')).not.toBeNull();
    expect(container.querySelector('[data-native-line-kind="output"]')).not.toBeNull();
  });
});

function envelope(
  seq: number,
  messageType: AgentEventEnvelope["messageType"],
  content: AgentEventEnvelope["content"],
): AgentEventEnvelope {
  return {
    id: `event-${seq}`,
    sessionId: "session-1",
    seq,
    role: messageType === "tool_result" ? "tool" : "assistant",
    messageType,
    content,
    parentId: null,
    subagentId: null,
    createdAt: "2026-08-29T00:00:00.000Z",
  } as AgentEventEnvelope;
}
