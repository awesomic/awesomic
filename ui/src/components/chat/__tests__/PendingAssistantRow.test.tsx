import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useChatSessionStore } from "../../../stores/chat-session-store";
import { PendingAssistantRow } from "../PendingAssistantRow";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  useChatSessionStore.getState().reset();
});

/** The running turn: its root user message, whose id the live phase names. */
function startTurn(): void {
  useChatSessionStore.getState().appendEnvelope({
    id: "u-1",
    sessionId: "S",
    seq: 1,
    role: "user",
    messageType: "message",
    content: { type: "message", role: "user", text: "Find the logo" },
    parentId: null,
    subagentId: null,
    createdAt: new Date().toISOString(),
  });
}

function mountRow(status: "running" | "queued" = "running"): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as unknown as { window: Window; document: Document };
  globals.window = window as unknown as Window;
  globals.document = window.document as unknown as Document;
  const container = window.document.getElementById("root") as unknown as HTMLElement;
  mountedRoot = createRoot(container);
  act(() => {
    mountedRoot?.render(
      <PendingAssistantRow status={status} assistantLabel="Claude" startedAtMs={null} instantRead={null} />,
    );
  });
  return container;
}

describe("PendingAssistantRow live phase", () => {
  test("keeps today's 'Starting · Getting started' while no live phase arrived", () => {
    useChatSessionStore.getState().setSessionId("S");
    const row = mountRow();
    expect(row.textContent).toContain("Starting");
    expect(row.textContent).toContain("Getting started");
  });

  test("follows the live phase, then falls back when the durable block lands", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("S");
    startTurn();
    const row = mountRow();

    act(() => store.setLiveActivity({ type: "agent.activity", sessionId: "S", turnId: "u-1", phase: "thinking" }));
    expect(row.textContent).toContain("Working");
    expect(row.textContent).toContain("Thinking…");

    act(() =>
      store.setLiveActivity({
        type: "agent.activity",
        sessionId: "S",
        turnId: "u-1",
        phase: "tool",
        toolName: "WebSearch",
      }),
    );
    expect(row.textContent).toContain("Searching the web…");

    act(() =>
      store.appendEnvelope({
        id: "e-2",
        sessionId: "S",
        seq: 2,
        role: "assistant",
        messageType: "tool_use",
        content: { type: "tool_use", toolName: "WebSearch", toolUseId: "toolu_1", input: {} },
        parentId: null,
        subagentId: null,
        createdAt: new Date().toISOString(),
      }),
    );
    expect(row.textContent).toContain("Getting started");
  });

  test("a queued turn still says it is queued", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("S");
    startTurn();
    store.setLiveActivity({ type: "agent.activity", sessionId: "S", turnId: "u-1", phase: "thinking" });
    const row = mountRow("queued");
    expect(row.textContent).toContain("Queued");
    expect(row.textContent).not.toContain("Thinking…");
  });
});
