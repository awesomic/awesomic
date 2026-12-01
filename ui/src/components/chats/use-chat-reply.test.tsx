import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import type { Msg } from "@/api/chat-v1-types";
import { reconcileReplyQuotes, useChatReply } from "./use-chat-reply";

type Reply = ReturnType<typeof useChatReply>;

const msg = (id: string, deleted = false): Msg => ({ id, chatId: "chat-a", body: id, deleted }) as unknown as Msg;

let latest: Reply | null = null;
let search = "";
let root: Root | null = null;
let scrolled: string[] = [];
let loadedRows = new Set<string>();

// The pane finds only rows the test says are on screen.
const pane = {
  current: {
    querySelector: (selector: string) => {
      const id = /data-message-id="([^"]+)"/.exec(selector)?.[1] ?? "";
      return loadedRows.has(id) ? { scrollIntoView: () => scrolled.push(id) } : null;
    },
  },
} as unknown as RefObject<HTMLElement | null>;

function Probe({ chatId, messages }: { chatId: string; messages: Msg[] }) {
  latest = useChatReply(chatId, messages, pane);
  search = useLocation().search;
  return null;
}

function mount(props: { chatId: string; messages: Msg[] }) {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    CSS: { escape: (value: string) => value },
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing test root");
  root = createRoot(container);
  const render = (next: { chatId: string; messages: Msg[] }) =>
    act(() =>
      root?.render(
        <MemoryRouter initialEntries={["/chats/x"]}>
          <Probe {...next} />
        </MemoryRouter>,
      ),
    );
  render(props);
  return render;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  latest = null;
  search = "";
  scrolled = [];
  loadedRows = new Set();
});

describe("useChatReply", () => {
  test("a new chat drops the reply being written", () => {
    const render = mount({ chatId: "chat-a", messages: [msg("m1")] });
    act(() => latest?.startReply(msg("m1")));
    expect(latest?.replyTo?.id).toBe("m1");
    render({ chatId: "chat-b", messages: [msg("m1")] });
    expect(latest?.replyTo).toBeNull();
  });

  test("a deleted original drops the reply", () => {
    const render = mount({ chatId: "chat-a", messages: [msg("m1")] });
    act(() => latest?.startReply(msg("m1")));
    render({ chatId: "chat-a", messages: [msg("m1", true)] });
    expect(latest?.replyTo).toBeNull();
  });

  test("every Reply press asks for focus again, even on the same message", () => {
    mount({ chatId: "chat-a", messages: [msg("m1")] });
    act(() => latest?.startReply(msg("m1")));
    const first = latest?.replyFocus;
    act(() => latest?.startReply(msg("m1")));
    expect(latest?.replyFocus).not.toBe(first);
  });

  test("a loaded original scrolls into view and lights at once", () => {
    loadedRows = new Set(["m1"]);
    mount({ chatId: "chat-a", messages: [msg("m1"), msg("m2")] });
    act(() => latest?.openMessage("m1"));
    expect(scrolled).toEqual(["m1"]);
    expect(latest?.highlightedId).toBe("m1");
    expect(search).toBe("");
  });

  test("an older original goes through the deep link and lights only once it is loaded", () => {
    const render = mount({ chatId: "chat-a", messages: [msg("m2")] });
    act(() => latest?.openMessage("m1"));
    expect(search).toBe("?message=m1");
    expect(latest?.highlightedId).toBeNull();
    render({ chatId: "chat-a", messages: [msg("m1"), msg("m2")] });
    expect(latest?.highlightedId).toBe("m1");
  });
});

describe("reconcileReplyQuotes", () => {
  const reply = (originalId: string, editedAt: string | null = null): Msg =>
    ({
      ...msg("r1"),
      replyTo: { id: originalId, authorName: "Ann", excerpt: "old text", deleted: false, editedAt },
    }) as Msg;
  const original = (body: string, editedAt: string | null) => ({ ...msg("o1"), body, editedAt }) as Msg;

  test("an older reply whose original is paged in as deleted shows the original as deleted", () => {
    const [, quoted] = reconcileReplyQuotes([msg("o1", true), reply("o1")]);
    expect(quoted?.replyTo).toEqual({ id: "o1", authorName: "Ann", excerpt: "", deleted: true, editedAt: null });
  });

  test("an original edited after the quote was read updates the excerpt; an unloaded original leaves it alone", () => {
    const edited = original("  new\n text ", "2026-11-04T10:00:00.000Z");
    expect(reconcileReplyQuotes([edited, reply("o1")])[1]?.replyTo).toMatchObject({
      excerpt: "new text",
      editedAt: "2026-11-04T10:00:00.000Z",
    });
    const alone = reply("missing");
    expect(reconcileReplyQuotes([alone])[0]).toBe(alone);
  });

  test("a quote read after the cached original's last edit keeps the server's text", () => {
    // The original sits on an older page that a refresh does not re-read; the reply was refreshed.
    const fresh = reply("o1", "2026-11-04T11:00:00.000Z");
    for (const stale of [original("Meet at 10", null), original("Meet at 10", "2026-11-04T10:00:00.000Z")])
      expect(reconcileReplyQuotes([stale, fresh])[1]).toBe(fresh);
    // The same edit on both sides changes nothing.
    const same = reply("o1", "2026-11-04T11:00:00.000Z");
    expect(reconcileReplyQuotes([original("x", "2026-11-04T11:00:00.000Z"), same])[1]).toBe(same);
  });
});
