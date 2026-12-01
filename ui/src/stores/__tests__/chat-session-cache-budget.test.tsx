import { afterEach, describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { Activity, act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentEventEnvelope } from "../../api/agent-session";
import {
  ChatSessionScope,
  estimateEnvelopeBytes,
  resetChatSessionStores,
  SESSION_CACHE_BYTE_BUDGET,
  SESSION_CACHE_LIMIT,
  scopedChatSessionStore,
  useChatSessionStore,
} from "../chat-session-store";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
const DOM_GLOBALS = ["window", "document", "HTMLElement"] as const;
const savedGlobals = new Map(DOM_GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));

function mount(element: ReactElement): void {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement });
  root = createRoot(window.document.getElementById("root") as unknown as HTMLElement);
  act(() => root?.render(element));
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  for (const key of DOM_GLOBALS) {
    const descriptor = savedGlobals.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  resetChatSessionStores();
});

function reply(sessionId: string, seq: number, text: string): AgentEventEnvelope {
  return {
    id: `${sessionId}-${seq}`,
    sessionId,
    seq,
    role: "assistant",
    messageType: "message",
    content: { type: "message", role: "assistant", text },
    parentId: null,
    subagentId: null,
    createdAt: "2026-10-28T00:00:00.000Z",
  };
}

/** One envelope carrying about `fraction` of the byte budget. */
function sized(sessionId: string, fraction: number): AgentEventEnvelope {
  return reply(sessionId, 1, "x".repeat(Math.round(SESSION_CACHE_BYTE_BUDGET * fraction)));
}

function open(sessionId: string, envelope: AgentEventEnvelope): void {
  useChatSessionStore.getState().setSessionId(sessionId);
  useChatSessionStore.getState().appendEnvelope(envelope);
}

describe("chat session cache byte budget", () => {
  it("estimates an envelope close to its JSON size", () => {
    const envelope = {
      ...reply("s", 7, "Here is the plan — three steps."),
      content: { type: "tool_result", toolUseId: "t1", output: { lines: ["a", "bb"], ok: true }, isError: false },
    } as unknown as AgentEventEnvelope;
    const json = JSON.stringify(envelope).length;
    const estimate = estimateEnvelopeBytes(envelope);
    expect(estimate).toBeGreaterThan(json * 0.8);
    expect(estimate).toBeLessThan(json * 1.3);
  });

  it("counts text past Latin-1 at two bytes a character, as the engine stores it", () => {
    const latin = estimateEnvelopeBytes(reply("s", 1, "a".repeat(1000)));
    const cyrillic = estimateEnvelopeBytes(reply("s", 2, "я".repeat(1000)));
    const emoji = estimateEnvelopeBytes(reply("s", 3, "🙂".repeat(500)));
    expect(cyrillic - latin).toBe(1000);
    expect(emoji).toBe(cyrillic);
  });

  it("drops the oldest cached transcripts once the chats off screen pass the budget, well under the count cap", () => {
    expect(SESSION_CACHE_LIMIT).toBeGreaterThan(4);
    for (const id of ["s0", "s1", "s2", "s3"]) open(id, sized(id, 0.4));
    // s0, s1, s2 are off screen: 1.2 budgets, so the oldest goes.
    useChatSessionStore.getState().setSessionId("s0");
    expect(useChatSessionStore.getState().envelopes).toHaveLength(0);
    useChatSessionStore.getState().setSessionId("s2");
    expect(useChatSessionStore.getState().envelopes).toHaveLength(1);
  });

  it("never drops the transcript of a chat a mounted page shows, however large", () => {
    mount(<ChatSessionScope scopeKey="task-big">{null}</ChatSessionScope>);
    const big = scopedChatSessionStore("task-big");
    if (!big) throw new Error("missing scoped store");
    act(() => {
      big.getState().setSessionId("big");
      big.getState().appendEnvelope(sized("big", 2));
    });
    for (const id of ["a", "b", "c"]) open(id, sized(id, 0.1));
    act(() => big.getState().appendEnvelope(reply("big", 2, "more")));

    // Still on screen: a second page of the chat restores the whole transcript.
    useChatSessionStore.getState().setSessionId("big");
    expect(useChatSessionStore.getState().envelopes).toHaveLength(2);
  });

  it("applies the budget as soon as a page lets go of its chat, without waiting for another write", () => {
    mount(<ChatSessionScope scopeKey="task-big">{null}</ChatSessionScope>);
    const big = scopedChatSessionStore("task-big");
    if (!big) throw new Error("missing scoped store");
    act(() => {
      big.getState().setSessionId("big");
      big.getState().appendEnvelope(sized("big", 2));
    });

    act(() => root?.unmount());
    root = null;
    useChatSessionStore.getState().setSessionId("big");
    expect(useChatSessionStore.getState().envelopes).toHaveLength(0);
  });

  it("gives a hidden page its own store back when it is shown again, however large its transcript", () => {
    const page = (mode: "visible" | "hidden") => (
      <Activity mode={mode}>
        <ChatSessionScope scopeKey="task-huge">{null}</ChatSessionScope>
      </Activity>
    );
    mount(page("visible"));
    const huge = scopedChatSessionStore("task-huge");
    if (!huge) throw new Error("missing scoped store");
    act(() => {
      huge.getState().setSessionId("huge");
      huge.getState().appendEnvelope(sized("huge", 2));
    });
    // Hidden, the released store is over the budget and goes...
    act(() => root?.render(page("hidden")));
    expect(scopedChatSessionStore("task-huge")).toBeNull();
    // ...and showing the page puts that same store back, held, for every other page of the chat to join.
    act(() => root?.render(page("visible")));
    expect(scopedChatSessionStore("task-huge")).toBe(huge);
  });

  it("forgets released chat stores past the byte budget, oldest first", () => {
    const scopes = (keys: string[]) => (
      <>
        {keys.map((key) => (
          <ChatSessionScope key={key} scopeKey={key}>
            {null}
          </ChatSessionScope>
        ))}
      </>
    );
    mount(scopes(["t0", "t1", "t2"]));
    act(() => {
      for (const key of ["t0", "t1", "t2"]) {
        const store = scopedChatSessionStore(key);
        store?.getState().setSessionId(`session-${key}`);
        store?.getState().appendEnvelope(sized(`session-${key}`, 0.6));
      }
    });
    act(() => root?.render(scopes([])));
    expect(scopedChatSessionStore("t0")).toBeNull();
    expect(scopedChatSessionStore("t1")).toBeNull();
    expect(scopedChatSessionStore("t2")).not.toBeNull();
  });
});
