import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import type { InstantReadBootView } from "../../../lib/instant-read-boot";
import { useChatSessionStore } from "../../../stores/chat-session-store";
import { InstantReadBoot } from "../InstantReadBoot";

const originalDateNow = Date.now;

afterEach(() => {
  Date.now = originalDateNow;
});

function view(startedAtMs: number): InstantReadBootView {
  return {
    envelopeId: "boot-1",
    sessionId: "session-1",
    text: "Got it — I’m reviewing the brief.",
    turnId: "message-1",
    createdAt: "2026-07-28T12:34:00.000Z",
    startedAtMs,
    isCurrentTurn: true,
    contextLine: null,
    tickerLine: null,
    showColdStart: true,
  };
}

describe("InstantReadBoot pending truth", () => {
  test("attributes the live acknowledgement to Awesomic", () => {
    const html = renderToString(<InstantReadBoot view={view(34_570)} pendingStartedAtMs={34_570} />);

    expect(html).toContain("Awesomic");
    expect(html).toContain('aria-label="Awesomic assistant avatar"');
    expect(html).toContain('src="/awesomic-symbol.svg"');
  });

  test("replaces the cold-start estimate with elapsed feedback after 60 seconds", () => {
    Date.now = () => 100_000;
    const html = renderToString(<InstantReadBoot view={view(34_570)} pendingStartedAtMs={34_570} />);

    expect(html).toContain("Working — 1m 05s");
    expect(html).not.toContain("up to a minute");
  });

  test("shows neutral heavy-load guidance after 300 seconds without stale cold-start copy", () => {
    Date.now = () => 400_000;
    const html = renderToString(<InstantReadBoot view={view(98_999)} pendingStartedAtMs={98_999} />);

    expect(html).toContain("Still working — heavy load can add wait time · 5m 01s");
    expect(html).not.toContain("up to a minute");
  });
});

describe("InstantReadBoot live phase", () => {
  test("says what the agent is doing as soon as the live stream reports it", () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Date.now = () => 40_000;
    const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const globals = globalThis as unknown as { window: Window; document: Document };
    globals.window = window as unknown as Window;
    globals.document = window.document as unknown as Document;
    const container = window.document.getElementById("root") as unknown as HTMLElement;
    const store = useChatSessionStore.getState();
    store.setSessionId("session-1");
    store.appendEnvelope({
      id: "message-1",
      sessionId: "session-1",
      seq: 1,
      role: "user",
      messageType: "message",
      content: { type: "message", role: "user", text: "Review the brief" },
      parentId: null,
      subagentId: null,
      createdAt: "2026-07-28T12:34:00.000Z",
    });
    const root = createRoot(container);
    try {
      act(() => root.render(<InstantReadBoot view={view(34_570)} pendingStartedAtMs={34_570} />));
      expect(container.textContent).not.toContain("Thinking…");

      act(() =>
        store.setLiveActivity({
          type: "agent.activity",
          sessionId: "session-1",
          turnId: "message-1",
          phase: "thinking",
        }),
      );
      expect(container.textContent).toContain("Thinking…");
    } finally {
      act(() => root.unmount());
      store.reset();
    }
  });
});
