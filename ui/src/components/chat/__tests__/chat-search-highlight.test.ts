import { describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { readChatSearchBody, revealHorizontally } from "../chat-search-highlight";

function body(html: string): HTMLElement {
  const { document } = parseHTML(`<!doctype html><html><body><div id="body">${html}</div></body></html>`);
  return document.getElementById("body") as unknown as HTMLElement;
}

describe("readChatSearchBody", () => {
  // Value: protects the selected match from avatar decoration — a mention pill's
  // initials ("AH") are drawn inside the prompt but are not text the reader
  // searches, so they must neither count nor take the solid mark.
  it("leaves avatar initials, screen-reader text and chips out, and reads blocks and line breaks as line breaks", () => {
    const { text } = readChatSearchBody(
      body(
        '<p>Ask <a data-chat-mention="person"><span data-slot="avatar"><span>AH</span></span><span>@Ann Hill</span></a> about it</p>' +
          '<p>second<br>line <span class="sr-only">hidden</span><span data-chat-search-skip="">chip</span></p>',
      ),
    );
    expect(text).toBe("Ask @Ann Hill about it\nsecond\nline ");
  });
});

describe("revealHorizontally", () => {
  // Value: protects a match past the right edge of a wide table — the table's own
  // scroll box (overflow-x) moves it into view; boxes that do not scroll stay put.
  it("scrolls the overflowing box between the match and the chat, and only that one", () => {
    const { document } = parseHTML(
      '<!doctype html><html><body><section id="chat"><div id="plain"><div id="wide"><table><tr><td id="cell">far-cell-marker</td></tr></table></div></div></section></body></html>',
    );
    const scrollLeftOf = new Map<string, number>();
    const box = (id: string, rect: { left: number; right: number }, overflows: boolean) => {
      const element = document.getElementById(id) as unknown as HTMLElement;
      scrollLeftOf.set(id, 0);
      Object.defineProperties(element, {
        scrollWidth: { get: () => (overflows ? 2000 : 400) },
        clientWidth: { get: () => 400 },
        scrollLeft: { get: () => scrollLeftOf.get(id), set: (value: number) => scrollLeftOf.set(id, value) },
        getBoundingClientRect: { value: () => rect },
      });
      return element;
    };
    box("plain", { left: 100, right: 500 }, false);
    box("wide", { left: 100, right: 500 }, true);
    const scroller = document.getElementById("chat") as unknown as HTMLElement;
    const text = document.getElementById("cell")?.firstChild as unknown as Node;
    const range = {
      startContainer: text,
      getBoundingClientRect: () => ({ left: 1700, right: 1820 }),
    } as unknown as Range;
    const original = (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
    (globalThis as { getComputedStyle: unknown }).getComputedStyle = (element: Element) => ({
      overflowX: element.id === "wide" ? "auto" : "visible",
    });
    try {
      revealHorizontally(range, scroller);
    } finally {
      (globalThis as { getComputedStyle: unknown }).getComputedStyle = original;
    }
    expect(scrollLeftOf.get("wide")).toBe(1460);
    expect(scrollLeftOf.get("plain")).toBe(0);
  });
});
