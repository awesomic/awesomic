import { describe, expect, it } from "bun:test";
import type { AgentEventEnvelope } from "../api/agent-session";
import type { TaskConversationItem } from "../api/task-conversation";
import {
  activeChatSearchIndex,
  chatSearchItems,
  chatSearchMatchRow,
  chatSearchPattern,
  chatSearchSpans,
  findChatSearchMatches,
  horizontalRevealOffset,
  isChatSearchShortcut,
  stepChatSearchIndex,
} from "./chat-search";

function message(id: string, text: string, role: "user" | "assistant" = "assistant"): TaskConversationItem {
  return { type: "message", id, role, text } as TaskConversationItem;
}

function key(init: Partial<KeyboardEvent>): Pick<
  KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
> & {
  getModifierState: (key: string) => boolean;
} {
  return {
    key: "f",
    code: "KeyF",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    getModifierState: () => false,
    ...init,
  };
}

describe("findChatSearchMatches", () => {
  // Value: protects the whole loaded chat being searched — a row far from the
  // screen (not mounted) is found from the store, newest match first.
  it("finds every occurrence across the loaded rows, newest first, last occurrence of a row first", () => {
    const items = [
      message("m1", "The pricing page needs a new hero."),
      message("m2", "Unrelated reply"),
      message("m3", "Pricing again, and pricing once more.", "user"),
    ];
    expect(findChatSearchMatches(items, "pricing")).toEqual([
      { itemId: "m3", occurrence: 1 },
      { itemId: "m3", occurrence: 0 },
      { itemId: "m1", occurrence: 0 },
    ]);
  });

  // Value: protects "search the text users see" — markdown syntax, mention
  // tokens and link targets the reader never sees do not decide a match.
  it("matches the text a reader sees, not the markdown or mention source", () => {
    const items = [
      message("bold", "Ship the **launch plan** today"),
      message("mention", "Ask [@Ann Hill](/u/0e7c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b) about it", "user"),
      message("code", "Run `bun test` first"),
    ];
    expect(findChatSearchMatches(items, "launch plan")).toEqual([{ itemId: "bold", occurrence: 0 }]);
    expect(findChatSearchMatches(items, "@Ann Hill about")).toEqual([{ itemId: "mention", occurrence: 0 }]);
    expect(findChatSearchMatches(items, "/u/0e7c")).toEqual([]);
    expect(findChatSearchMatches(items, "bun test first")).toEqual([{ itemId: "code", occurrence: 0 }]);
  });

  // Value: protects "n of m" against text the renderer never draws — a link's
  // address, an image, the sandbox root of a path — which a count made from the
  // Copy projection included, so steps landed on nothing.
  it("counts a link by its label, an image not at all, and a path as it is drawn", () => {
    const items = [
      message("link", "See the [pricing page](/pricing) and ![pricing chart](/files/pricing.png)."),
      message("path", "Edited /vercel/sandbox/artifacts/projects/0e7c1a2b/ui/src/App.tsx today"),
    ];
    expect(findChatSearchMatches(items, "pricing")).toEqual([{ itemId: "link", occurrence: 0 }]);
    expect(findChatSearchMatches(items, "vercel")).toEqual([]);
    expect(findChatSearchMatches(items, "App.tsx")).toEqual([{ itemId: "path", occurrence: 0 }]);
  });

  // Value: protects code and web images, drawn as written and as their link
  // text — the label-only rewrite must stop at a fence and keep a web image's alt.
  it("counts a fenced block as written and a web image by its link text", () => {
    const items = [
      message("fence", "Use this:\n```md\nSee [docs](https://docs.example.com) and ![logo](logo.png)\n```\nDone."),
      message("web", "Sales chart: ![sales chart](https://example.com/c.png)"),
    ];
    expect(findChatSearchMatches(items, "docs.example.com")).toEqual([{ itemId: "fence", occurrence: 0 }]);
    expect(findChatSearchMatches(items, "![logo]")).toEqual([{ itemId: "fence", occurrence: 0 }]);
    expect(findChatSearchMatches(items, "chart")).toEqual([
      { itemId: "web", occurrence: 1 },
      { itemId: "web", occurrence: 0 },
    ]);
  });

  // Value: protects rows never drawn yet — tables, quotes and rules are counted
  // as the renderer draws them: cells as separate blocks, no `>` or pipe marks,
  // a rule as nothing, and an image or link written inside inline code as written.
  it("counts tables, quotes, rules and inline code as drawn", () => {
    const items = [
      message("table", "| Plan | Price |\n|---|---|\n| Pro | pricing tier |"),
      message("quote", "> The pricing table\n> stays on top."),
      message("rule", "Before\n\n---\n\nAfter"),
      message("code", "Write `![logo](logo.png)` in the README"),
      message("code-path", "Edited `/vercel/sandbox/artifacts/projects/0e7c1a2b/ui/src/App.tsx` today"),
    ];
    expect(findChatSearchMatches(items, "-")).toEqual([]);
    expect(findChatSearchMatches(items, "vercel")).toEqual([]);
    expect(findChatSearchMatches(items, "App.tsx")).toEqual([{ itemId: "code-path", occurrence: 0 }]);
    expect(findChatSearchMatches(items, "Pro pricing")).toEqual([{ itemId: "table", occurrence: 0 }]);
    expect(findChatSearchMatches(items, "|")).toEqual([]);
    expect(findChatSearchMatches(items, "pricing table stays")).toEqual([{ itemId: "quote", occurrence: 0 }]);
    expect(findChatSearchMatches(items, ">")).toEqual([]);
    expect(findChatSearchMatches(items, "---")).toEqual([]);
    expect(findChatSearchMatches(items, "![logo](logo.png)")).toEqual([{ itemId: "code", occurrence: 0 }]);
  });

  // Value: protects pipe lines that form no table — `renderMarkdown` needs a
  // header row over a divider of at least three dashes a cell, and draws
  // anything else as paragraph text, pipes and dashes included.
  it("reads pipe lines that form no table as the paragraph text they are drawn as", () => {
    const items = [message("short", "| A | B |\n|-|-|\n| x | y |"), message("lone", "| x | y |")];
    expect(findChatSearchMatches(items, "|-|-|")).toEqual([{ itemId: "short", occurrence: 0 }]);
    expect(findChatSearchMatches(items, "| x | y |")).toEqual([
      { itemId: "lone", occurrence: 0 },
      { itemId: "short", occurrence: 0 },
    ]);
  });

  // Value: protects a dash or equals line outside a table — the chat's renderer
  // (`renderMarkdown`, no underlined headings) draws it as text, under a text
  // line too ("Plan -- next"), so it is counted and does not join its neighbours.
  it("counts a dash or equals line outside a table as the text it is drawn as", () => {
    const items = [
      message("under", "Plan\n--\nnext"),
      message("equals", "Plan\n==\nnext"),
      message("alone", "Before\n\n--\n\nAfter"),
    ];
    expect(findChatSearchMatches(items, "--")).toEqual([
      { itemId: "alone", occurrence: 0 },
      { itemId: "under", occurrence: 0 },
    ]);
    expect(findChatSearchMatches(items, "==")).toEqual([{ itemId: "equals", occurrence: 0 }]);
    expect(findChatSearchMatches(items, "Plan next")).toEqual([]);
  });

  // Value: protects a prompt that names a Fusion participant — it is drawn as its
  // label (`@codex · <model>`), not the typed tag.
  it("counts a Fusion mention as its drawn label", () => {
    const items = [message("fusion", "Ask @codex/gpt-6.1-sol for a second opinion", "user")];
    const label = findChatSearchMatches(items, "@codex ·");
    expect(label).toEqual([{ itemId: "fusion", occurrence: 0 }]);
  });

  // Value: protects a project tag — its pill draws the project's name without the `@` a person tag has.
  it("counts a project mention by its name, a person mention with its @", () => {
    const items = [
      message(
        "tags",
        "Ship [@Launch](/projects/0e7c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b) with [@Ann](/u/0e7c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5c)",
        "user",
      ),
    ];
    expect(findChatSearchMatches(items, "@Launch")).toEqual([]);
    expect(findChatSearchMatches(items, "Ship Launch")).toEqual([{ itemId: "tags", occurrence: 0 }]);
    expect(findChatSearchMatches(items, "@Ann")).toEqual([{ itemId: "tags", occurrence: 0 }]);
  });

  // Value: protects "count == marks" for every row the reader has seen — once a
  // row is drawn, its drawn text (a roster name in a mention, a renamed project)
  // is what is counted, not the stored token.
  it("counts a drawn row by its drawn text", () => {
    const prompt = message("mention", "Ask [@Ann](/u/0e7c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b) about it", "user");
    const drawn = new WeakMap([[prompt, "Ask @Bob Lee about it"]]);
    expect(findChatSearchMatches([prompt], "Bob Lee", (item) => drawn.get(item))).toEqual([
      { itemId: "mention", occurrence: 0 },
    ]);
    expect(findChatSearchMatches([prompt], "@Ann", (item) => drawn.get(item))).toEqual([]);
  });

  // Value: protects a remixed prompt — the reference Studio hides is not counted.
  it("leaves a prompt's hidden remix reference out of the count", () => {
    const items = [
      message(
        "remix",
        'Remix "Coffee launch" from this project.\n/showcase/91919191-0000-4000-8000-000000000001\nMake it warmer',
        "user",
      ),
    ];
    expect(findChatSearchMatches(items, "showcase")).toEqual([]);
    expect(findChatSearchMatches(items, "warmer")).toEqual([{ itemId: "remix", occurrence: 0 }]);
  });

  // Value: protects the scope decision — collapsed tool activity, files and
  // Studio's continuation note are not message text and never count.
  it("searches messages and instant reads only", () => {
    const items = [
      { type: "tool_group", id: "tools", text: "pricing" } as unknown as TaskConversationItem,
      { type: "instant_read", id: "read", text: "Reading the pricing page" } as TaskConversationItem,
      { type: "message", id: "cont", role: "user", text: "pricing", continuation: true } as TaskConversationItem,
    ];
    expect(findChatSearchMatches(items, "pricing")).toEqual([{ itemId: "read", occurrence: 0 }]);
  });

  it("is case-insensitive, lets a typed space match any whitespace run, and ignores a blank query", () => {
    const items = [message("m1", "Launch\n\nPLAN and the launch   plan")];
    expect(findChatSearchMatches(items, " launch plan ")).toHaveLength(2);
    expect(findChatSearchMatches(items, "   ")).toEqual([]);
    expect(findChatSearchMatches(items, "a.b")).toEqual([]);
  });

  // Value: protects a 13k-message chat from freezing the composer on each keystroke.
  it("searches a 13k-row chat fast enough to run on every keystroke", () => {
    const items = Array.from({ length: 13_000 }, (_, index) =>
      message(`m${index}`, `Reply ${index}: we changed the **header** layout and the [docs](https://x.dev/${index}).`),
    );
    findChatSearchMatches(items, "warm");
    const started = performance.now();
    const matches = findChatSearchMatches(items, "header layout");
    expect(matches).toHaveLength(13_000);
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe("chatSearchItems", () => {
  const envelope = (id: string, type: string, extra: Record<string, unknown> = {}) =>
    ({ id, content: { type }, ...extra }) as unknown as AgentEventEnvelope;

  // Value: protects "count == drawn" across both views — a reply the live view
  // drew after it settled is searched; a sub-agent's or Fusion participant's
  // message (folded into the Work Preview card or a collapsed activity group)
  // and an earlier turn's instant read the live view no longer draws are not
  // counted where nothing can be marked.
  it("keeps the timeline's rows and the live rows the live view draws, in store order", () => {
    const items = [
      message("history", "Older pricing notes"),
      message("prompt", "Move the pricing table", "user"),
      { type: "instant_read", id: "read-1", text: "Reading the pricing page" } as TaskConversationItem,
      message("sub-agent", "Sub-agent pricing research"),
      message("fusion", "Codex participant: pricing table draft"),
      { type: "instant_read", id: "read-2", text: "Checking the pricing table" } as TaskConversationItem,
      message("reply", "The pricing table now sits under the testimonials."),
    ];
    const searched = chatSearchItems({
      items,
      timelineItems: [items[0] as TaskConversationItem, items[1] as TaskConversationItem],
      liveEnvelopes: [
        envelope("prompt", "message"),
        envelope("read-1", "boot_note"),
        envelope("sub-agent", "message", { subagentId: "task-research-1" }),
        envelope("fusion", "message", { subagentId: "codex-1" }),
        envelope("read-2", "boot_note"),
        envelope("reply", "message"),
      ],
    });
    expect(searched.map((item) => item.id)).toEqual(["history", "prompt", "read-2", "reply"]);
  });

  it("returns the store's items as they are when every row is drawn", () => {
    const items = [message("a", "one"), message("b", "two")];
    expect(chatSearchItems({ items, timelineItems: items, liveEnvelopes: [] })).toBe(items);
  });
});

describe("chatSearchSpans", () => {
  // Value: protects the highlight landing on the counted occurrence when the
  // rendered text is split across nodes (bold, code, links inside a sentence).
  it("maps a match across text nodes back to node offsets", () => {
    const pattern = chatSearchPattern("launch plan");
    if (!pattern) throw new Error("expected a pattern");
    const spans = chatSearchSpans(
      [
        { text: "Ship the ", breakBefore: false },
        { text: "launch", breakBefore: false },
        { text: " plan today", breakBefore: false },
      ],
      pattern,
    );
    expect(spans).toEqual([{ startNode: 1, startOffset: 0, endNode: 2, endOffset: 5 }]);
  });

  // Value: protects block boundaries — two paragraphs never fuse into one word,
  // so "endstart" is not a match, while a spaced query spans the break like the
  // count does over the source's blank line.
  it("treats a block boundary as whitespace", () => {
    const fused = chatSearchPattern("endstart");
    const spaced = chatSearchPattern("end start");
    if (!fused || !spaced) throw new Error("expected patterns");
    const nodes = [
      { text: "the end", breakBefore: false },
      { text: "start here", breakBefore: true },
    ];
    expect(chatSearchSpans(nodes, fused)).toEqual([]);
    expect(chatSearchSpans(nodes, spaced)).toEqual([{ startNode: 0, startOffset: 4, endNode: 1, endOffset: 5 }]);
  });
});

describe("activeChatSearchIndex", () => {
  const matches = [
    { itemId: "b", occurrence: 1 },
    { itemId: "b", occurrence: 0 },
    { itemId: "a", occurrence: 2 },
    { itemId: "a", occurrence: 1 },
    { itemId: "a", occurrence: 0 },
  ];
  // Value: protects the reader's place when a row they jumped to is drawn and
  // turns out to hold fewer occurrences than the store suggested — they stay on
  // that row (its nearest occurrence), not thrown back to match 1.
  it("keeps the active match, else the same row's nearest occurrence, else the newest", () => {
    expect(activeChatSearchIndex(matches, "a:1")).toBe(3);
    // The same row's nearest occurrence at or below the old one — not the newest-match fallback.
    expect(activeChatSearchIndex(matches, "a:5")).toBe(2);
    expect(activeChatSearchIndex(matches, "gone:0")).toBe(0);
    expect(activeChatSearchIndex(matches, null)).toBe(0);
    expect(activeChatSearchIndex([], "a:1")).toBe(-1);
  });

  // Value: protects the reader's place when the row they were on loses its match
  // (it turned out, once drawn, to hold none) — they land on the neighbouring
  // match — the next older one in the list they last saw — not back at "1 of n".
  it("falls back to the next older match the reader last saw when the active row is gone", () => {
    const shown = [
      { itemId: "d", occurrence: 0 },
      { itemId: "c", occurrence: 1 },
      { itemId: "c", occurrence: 0 },
      { itemId: "b", occurrence: 0 },
      { itemId: "a", occurrence: 0 },
    ];
    // On c's newest occurrence when c loses its matches: b, the next older row.
    const withoutC = shown.filter((match) => match.itemId !== "c");
    expect(activeChatSearchIndex(withoutC, "c:1", { matches: shown, index: 1 })).toBe(1);
    // The reader's place is where their match sat in that list, even when the recorded index lags behind it.
    expect(activeChatSearchIndex(withoutC, "c:1", { matches: shown, index: 3 })).toBe(1);
    // At the top of the list, the reader stays at the top: a newer match that arrived is now the newest.
    const newerWithoutD = [{ itemId: "e", occurrence: 0 }, ...shown.slice(1)];
    expect(activeChatSearchIndex(newerWithoutD, "d:0", { matches: shown, index: 0 })).toBe(0);
    // A newer match arriving in the same re-count does not shift where the reader lands.
    const newerAndWithoutC = [{ itemId: "e", occurrence: 0 }, ...withoutC];
    expect(activeChatSearchIndex(newerAndWithoutC, "c:1", { matches: shown, index: 1 })).toBe(2);
    // The oldest row gone: the nearest newer one.
    expect(activeChatSearchIndex(shown.slice(0, 4), "a:0", { matches: shown, index: 4 })).toBe(3);
    // Nothing remembered (a new query): the newest.
    expect(activeChatSearchIndex(withoutC, "c:1")).toBe(0);
    expect(chatSearchMatchRow("task:with:colons:2")).toBe("task:with:colons");
  });
});

describe("horizontalRevealOffset", () => {
  // Value: protects a match past the right edge of a wide code block or table —
  // its scroll box moves it into view (centred), and one already in view stays put.
  it("centres a match outside a horizontal scroll box and leaves one inside alone", () => {
    const box = { left: 100, right: 500 };
    expect(horizontalRevealOffset(box, { left: 200, right: 260 })).toBe(0);
    expect(horizontalRevealOffset(box, { left: 900, right: 960 })).toBe(630);
    expect(horizontalRevealOffset(box, { left: 20, right: 60 })).toBe(-260);
  });
});

describe("stepChatSearchIndex", () => {
  it("wraps both ways and stays at zero without matches", () => {
    expect(stepChatSearchIndex(0, 3, 1)).toBe(1);
    expect(stepChatSearchIndex(2, 3, 1)).toBe(0);
    expect(stepChatSearchIndex(0, 3, -1)).toBe(2);
    expect(stepChatSearchIndex(0, 0, 1)).toBe(0);
  });
});

describe("isChatSearchShortcut", () => {
  // Value: protects native find everywhere else — only the plain ⌘F / Ctrl+F
  // chord opens the chat's search; ⌘⇧F, ⌥⌘F, AltGr and the other platform's
  // modifier pass through.
  it("accepts only the platform's plain find chord", () => {
    expect(isChatSearchShortcut(key({ metaKey: true }), true)).toBe(true);
    expect(isChatSearchShortcut(key({ ctrlKey: true }), false)).toBe(true);
    expect(isChatSearchShortcut(key({ ctrlKey: true }), true)).toBe(false);
    expect(isChatSearchShortcut(key({ metaKey: true }), false)).toBe(false);
    expect(isChatSearchShortcut(key({ metaKey: true, shiftKey: true, key: "F" }), true)).toBe(false);
    expect(isChatSearchShortcut(key({ metaKey: true, altKey: true }), true)).toBe(false);
    expect(
      isChatSearchShortcut(
        { ...key({ ctrlKey: true, altKey: true }), getModifierState: (k) => k === "AltGraph" },
        false,
      ),
    ).toBe(false);
    expect(isChatSearchShortcut(key({ metaKey: true, key: "g", code: "KeyG" }), true)).toBe(false);
  });

  // Value: protects readers on a Cyrillic layout (the KeyF key types "а") and
  // on Dvorak (the F letter sits on another physical key), like the browser's find.
  it("reads the F letter, and the physical F key on a non-Latin layout", () => {
    expect(isChatSearchShortcut(key({ metaKey: true, key: "а", code: "KeyF" }), true)).toBe(true);
    expect(isChatSearchShortcut(key({ metaKey: true, key: "f", code: "KeyY" }), true)).toBe(true);
    expect(isChatSearchShortcut(key({ metaKey: true, key: "u", code: "KeyF" }), true)).toBe(false);
  });
});
