import { describe, expect, test } from "bun:test";
import type { TurnResult } from "../../../../api/turn-result";
import { parseTurnResult, pickResult } from "../../../../api/turn-result";
import { parseMessageResultEvent, useMessageResultStore } from "../../../../stores/message-result-store";
import { coveredFileRowIds, drawnResultCards, firstResultMessageId, latestResultMessageId } from "../covered-files";
import { buildConfettiPieces, CONFETTI_PIECES, confettiKeyframes } from "../result-confetti";
import {
  describeResult,
  drawsResultCard,
  embeddedImagePaths,
  nextStepPrompt,
  replyAlreadyShowsResult,
  resultShowsFile,
} from "../result-copy";
import { createVoteLedger, createVoteQueue } from "../vote-queue";

const site: TurnResult = { v: 1, kind: "website", main: { path: "index.html" }, files: ["index.html"], extraFiles: 0 };
const deck: TurnResult = {
  v: 1,
  kind: "slides",
  main: { path: "slides/slide-01/index.html", count: 12 },
  files: ["slides/slide-01/index.html", "slides/slide-02/index.html"],
  extraFiles: 0,
};
const photo: TurnResult = {
  v: 1,
  kind: "image",
  main: { path: "images/logo.png" },
  files: ["images/logo.png"],
  extraFiles: 0,
};
const set: TurnResult = {
  v: 1,
  kind: "images",
  main: { path: "out/a.png", count: 2 },
  files: ["out/a.png", "out/b.png"],
  extraFiles: 0,
};
const doc: TurnResult = { v: 1, kind: "document", main: { path: "report.md" }, files: ["report.md"], extraFiles: 0 };

describe("describeResult", () => {
  test("names each kind in plain words with a count where there is one", () => {
    expect(describeResult(site)).toEqual({ title: "Website", detail: "index.html" });
    expect(describeResult({ ...site, main: { path: "index.html", count: 5 } })).toEqual({
      title: "Website",
      detail: "5 pages",
    });
    expect(describeResult(deck)).toEqual({ title: "Presentation", detail: "12 slides" });
    expect(describeResult(photo)).toEqual({ title: "Image", detail: "logo.png" });
    expect(describeResult(set)).toEqual({ title: "Images", detail: "2 images" });
  });
});

describe("which kinds draw a card", () => {
  test("sites, decks and images do; documents keep their file row", () => {
    expect([site, deck, photo, set].map(drawsResultCard)).toEqual([true, true, true, true]);
    expect(drawsResultCard(doc)).toBe(false);
    expect(resultShowsFile(doc, "report.md")).toBe(false);
  });

  test("a card replaces only the files it shows", () => {
    // A deck card previews its first slide only: the other slides keep their rows.
    expect(resultShowsFile(deck, "slides/slide-01/index.html")).toBe(true);
    expect(resultShowsFile(deck, "slides/slide-02/index.html")).toBe(false);
    expect(resultShowsFile(site, "index.html")).toBe(true);
    expect(resultShowsFile(site, "styles.css")).toBe(false);
    // An image set shows every picture it names.
    expect(resultShowsFile(set, set.files[1] as string)).toBe(true);
  });
});

describe("replyAlreadyShowsResult", () => {
  test("an image the reply embeds or generated is not drawn twice; a site always gets its card", () => {
    expect(replyAlreadyShowsResult(photo, "Here it is: ![logo](images/logo.png)", new Set())).toBe(true);
    expect(replyAlreadyShowsResult(photo, "Done.", new Set(["images/logo.png"]))).toBe(true);
    expect(replyAlreadyShowsResult(photo, "Done.", new Set())).toBe(false);
    // Naming the file in prose does not draw it, so the card still shows.
    expect(replyAlreadyShowsResult(photo, "Saved images/logo.png for you", new Set())).toBe(false);
    expect(replyAlreadyShowsResult(set, "![a](out/a.png)", new Set())).toBe(false);
    expect(replyAlreadyShowsResult(site, "Open index.html", new Set())).toBe(false);
  });
});

describe("coveredFileRowIds", () => {
  const msg = (id: string, role: "user" | "assistant", result?: TurnResult) => ({ id, type: "message", role, result });
  const file = (id: string, path: string) => ({ id, type: "file", path });
  const cardsFor = (rows: { id: string; type: string; role?: string; result?: TurnResult }[]) =>
    drawnResultCards(
      rows.map((row) => ({ ...row, text: "Done.", sourceSessionId: "s1" })),
      {},
    );

  test("covers the files written in the turn whose reply carries the card", () => {
    const rows = [msg("u1", "user"), file("f1", "index.html"), file("f2", "styles.css"), msg("a1", "assistant", site)];
    const covered = coveredFileRowIds(rows, cardsFor(rows));
    expect(covered.has("f1")).toBe(true);
    // The stylesheet is not something the card shows.
    expect(covered.has("f2")).toBe(false);
  });

  test("a later turn that touches the same path keeps its own row", () => {
    const rows = [
      msg("u1", "user"),
      file("f1", "index.html"),
      msg("a1", "assistant", site),
      msg("u2", "user"),
      file("f2", "index.html"),
      msg("a2", "assistant"),
    ];
    const covered = coveredFileRowIds(rows, cardsFor(rows));
    expect(covered.has("f1")).toBe(true);
    expect(covered.has("f2")).toBe(false);
  });

  test("narration between writes and a file row after the reply still belong to the turn", () => {
    const rows = [
      msg("u1", "user"),
      msg("n1", "assistant"),
      file("f1", "index.html"),
      msg("n2", "assistant"),
      file("f2", "styles.css"),
      msg("a1", "assistant", site),
      file("f3", "index.html"),
    ];
    const covered = coveredFileRowIds(rows, cardsFor(rows));
    expect([...covered].sort()).toEqual(["f1", "f3"]);
    // Live rows use the same shape.
    const live = rows.map((row) => (row.type === "file" ? { ...row, type: "file_write" } : row));
    expect([...coveredFileRowIds(live, cardsFor(rows))].sort()).toEqual(["f1", "f3"]);
  });

  test("a deck covers its first slide only; documents and user messages cover nothing", () => {
    const rows = [
      file("f1", "slides/slide-01/index.html"),
      file("f2", "slides/slide-02/index.html"),
      msg("a1", "assistant", deck),
    ];
    const covered = coveredFileRowIds(rows, cardsFor(rows));
    expect([...covered]).toEqual(["f1"]);
    const docRows = [file("f3", "report.md"), msg("a2", "assistant", doc)];
    expect(coveredFileRowIds(docRows, cardsFor(docRows)).size).toBe(0);
    const userRows = [file("f4", "index.html"), msg("u9", "user", site)];
    expect(coveredFileRowIds(userRows, cardsFor(userRows)).size).toBe(0);
  });

  test("a live result covers the files of its turn too", () => {
    const rows = [file("f1", "index.html"), msg("a1", "assistant")];
    const cards = drawnResultCards(
      rows.map((row) => ({ ...row, text: "Done.", sourceSessionId: "s1" })),
      { a1: site },
    );
    expect(coveredFileRowIds(rows, cards).has("f1")).toBe(true);
  });
});

describe("pickResult", () => {
  const withSteps: TurnResult = { ...site, next: [{ text: "Add a page", kind: "keep_going" }] };
  test("takes whichever side already has next steps, and the live one otherwise", () => {
    expect(pickResult(site, withSteps)).toBe(withSteps);
    expect(pickResult(withSteps, site)).toBe(withSteps);
    expect(pickResult(site, doc)).toBe(site);
    expect(pickResult(undefined, withSteps)).toBe(withSteps);
    expect(pickResult(site, undefined)).toBe(site);
    expect(pickResult(undefined, undefined)).toBeNull();
  });
});

describe("embeddedImagePaths", () => {
  test("only images the reply really draws", () => {
    expect([
      ...embeddedImagePaths('![a](images/a.png) and ![b](./images/b.png "title") and ![c](images/my%20logo.png)'),
    ]).toEqual(["images/a.png", "images/b.png", "images/my logo.png"]);
    expect(embeddedImagePaths("Saved images/a.png for you").size).toBe(0);
    expect(embeddedImagePaths("Use `![x](images/a.png)` in markdown").size).toBe(0);
    expect(embeddedImagePaths("```\n![x](images/a.png)\n```").size).toBe(0);
    expect(embeddedImagePaths("[![x](images/a.png)](https://example.com)").size).toBe(0);
    expect(embeddedImagePaths("![x](https://cdn.example.com/images/a.png)").size).toBe(0);
    expect(embeddedImagePaths("[View ![x](images/a.png)](https://example.com)").size).toBe(0);
    expect(embeddedImagePaths("![x]( images/a.png)").size).toBe(0);
  });

  test("a long unclosed run of brackets is read in a blink, not a freeze", () => {
    for (const text of ["![".repeat(8000), "[![".repeat(4000), "![a](<".repeat(4000), "[".repeat(40000)]) {
      const started = performance.now();
      expect(embeddedImagePaths(text).size).toBe(0);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });

  test("an alt text or destination the renderer cannot read as an image draws nothing", () => {
    expect(embeddedImagePaths("![c [d](c.png)").size).toBe(0);
    expect(embeddedImagePaths("![g](f(1).png)").size).toBe(0);
  });

  test("reads a `sandbox:` path and a single-quoted title like the renderer", () => {
    const root = "/vercel/sandbox/artifacts/projects/0b0e0a6e-3d1c-4c36-9e51-6a3f0f2c4d11";
    expect([...embeddedImagePaths(`![h](sandbox:${root}/images/hero.png) ![t](images/t.png 'Title')`)]).toEqual([
      "images/hero.png",
      "images/t.png",
    ]);
  });

  test("resolves a destination the way the reply renderer does", () => {
    const root = "/vercel/sandbox/artifacts/projects/0b0e0a6e-3d1c-4c36-9e51-6a3f0f2c4d11";
    expect([...embeddedImagePaths(`![x](${root}/images/a.png) ![y](<my pic.png>)`)]).toEqual([
      "images/a.png",
      "my pic.png",
    ]);
  });

  test("a different file with a similar name does not hide the card", () => {
    expect(replyAlreadyShowsResult(photo, "![x](other-logo.png)", new Set())).toBe(false);
  });
});

describe("result parsing at the boundary", () => {
  test("a valid result parses; an unknown kind, version or escaping path does not", () => {
    expect(parseTurnResult(site)).toEqual(site);
    expect(parseTurnResult({ ...site, kind: "hologram" })).toBeNull();
    expect(parseTurnResult({ ...site, v: 2 })).toBeNull();
    expect(parseTurnResult({ ...site, main: { path: "../x.html" } })).toBeNull();
    expect(parseTurnResult({ ...site, files: Array.from({ length: 9 }, () => "a.png") })).toBeNull();
  });

  test("the live side event needs a message id and a valid result", () => {
    expect(
      parseMessageResultEvent({ message_id: "m1", result: { ...site, extra_files: 0, extraFiles: undefined } }),
    ).toEqual({ messageId: "m1", result: site });
    expect(parseMessageResultEvent({ message_id: "", result: site })).toBeNull();
    expect(parseMessageResultEvent({ message_id: "m1", result: { kind: "website" } })).toBeNull();
    expect(parseMessageResultEvent(null)).toBeNull();
  });
});

describe("the newest card", () => {
  const reply = (id: string, result: TurnResult | undefined, text = "Done.") => ({
    type: "message",
    id,
    role: "assistant",
    text,
    sourceSessionId: "s1",
    result,
  });

  test("is the last drawn one, counting a live result and skipping replies that draw no card", () => {
    const cards = drawnResultCards([reply("m1", site), reply("m2", doc), reply("m3", undefined)], { m3: deck });
    expect(cards.map((card) => card.messageId)).toEqual(["m1", "m3"]);
    expect(latestResultMessageId(cards)).toBe("m3");
    expect(latestResultMessageId([])).toBeNull();
  });
});

describe("next steps", () => {
  test("a keep-going chip starts the user's sentence; a new direction asks for a second version", () => {
    expect(nextStepPrompt({ text: "Add pricing", kind: "keep_going" })).toBe("Add pricing ");
    expect(nextStepPrompt({ text: "Brighter style", kind: "new_direction" })).toBe(
      "Make a second version and keep the current one: Brighter style",
    );
  });

  test("a malformed list of chips costs the chips, not the card", () => {
    expect(parseTurnResult({ ...site, next: [{ text: "Add pricing", kind: "keep_going" }] })?.next).toEqual([
      { text: "Add pricing", kind: "keep_going" },
    ]);
    const broken = parseTurnResult({ ...site, next: [{ text: "x".repeat(40), kind: "keep_going" }] });
    expect(broken?.kind).toBe("website");
    expect(broken?.next).toBeUndefined();
    expect(parseTurnResult({ ...site, next: [] })?.next).toBeUndefined();
    expect(
      parseTurnResult({ ...site, next: Array.from({ length: 4 }, () => ({ text: "a", kind: "keep_going" })) })?.next,
    ).toBeUndefined();
  });
});

describe("confetti", () => {
  test("a burst is a fixed handful of pieces in three theme colours", () => {
    const pieces = buildConfettiPieces(() => 0.5);
    expect(pieces).toHaveLength(CONFETTI_PIECES);
    expect(new Set(pieces.map((piece) => piece.color)).size).toBe(3);
    expect(pieces.every((piece) => piece.color.startsWith("bg-chart-"))).toBe(true);
  });

  test("every piece rises first, then falls past where it started, and ends invisible", () => {
    for (const piece of buildConfettiPieces()) {
      expect(piece.rise).toBeLessThan(0);
      expect(piece.rise + piece.fall).toBeGreaterThan(0);
      const frames = confettiKeyframes(piece);
      expect(frames.at(0)?.opacity).toBe(0);
      expect(frames.at(-1)?.opacity).toBe(0);
    }
  });
});

describe("firstResultMessageId", () => {
  test("is the oldest drawn card, or null with none", () => {
    const items = [
      { type: "message", id: "a", role: "assistant", text: "Here", sourceSessionId: "s", result: site },
      { type: "message", id: "b", role: "assistant", text: "Again", sourceSessionId: "s", result: deck },
    ];
    expect(firstResultMessageId(drawnResultCards(items, {}))).toBe("a");
    expect(firstResultMessageId([])).toBeNull();
  });
});

describe("the card slots of a chat", () => {
  test("two chats keep their own newest and first card", () => {
    const store = useMessageResultStore.getState();
    store.setSlots("chat-a", { liveLatest: "a2", historyFirst: "a1" });
    store.setSlots("chat-b", { liveLatest: "b2", historyFirst: "b1" });
    // Chat B unmounts: only its own entry clears.
    useMessageResultStore.getState().setSlots("chat-b", { liveLatest: null, historyFirst: null });
    const { slotsByTask } = useMessageResultStore.getState();
    expect(slotsByTask["chat-a"]).toMatchObject({ liveLatest: "a2", historyFirst: "a1" });
    expect(slotsByTask["chat-b"]).toMatchObject({ liveLatest: null, historyFirst: null });
  });
});

describe("a result that arrives live", () => {
  const withSteps: TurnResult = { ...site, next: [{ text: "Add a page", kind: "keep_going" }] };
  const reply = { type: "message", id: "m1", role: "assistant", text: "Done.", sourceSessionId: "s1", result: site };

  test("wins over a stored row without buttons, and loses to one that has them", () => {
    expect(drawnResultCards([reply], { m1: withSteps })[0]?.result.next).toEqual(withSteps.next);
    const stored = { ...reply, result: withSteps };
    expect(drawnResultCards([stored], { m1: site })[0]?.result.next).toEqual(withSteps.next);
  });

  test("comes over the wire in snake_case and is read as the card's own shape", () => {
    const wire = {
      message_id: "m1",
      result: { v: 1, kind: "website", main: { path: "index.html" }, files: ["index.html"], extra_files: 2 },
    };
    expect(parseMessageResultEvent(wire)?.result.extraFiles).toBe(2);
  });
});

describe("saving thumbs", () => {
  test("one card's saves run in tap order even when the first is slow", async () => {
    const queue = createVoteQueue();
    const order: string[] = [];
    const slow = queue.run("m1", async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("up");
    });
    const fast = queue.run("m1", async () => {
      order.push("down");
    });
    await Promise.all([slow, fast]);
    expect(order).toEqual(["up", "down"]);
  });

  test("a failed save does not stop the next one", async () => {
    const queue = createVoteQueue();
    const failed = queue.run("m1", () => Promise.reject(new Error("offline")));
    const next = queue.run("m1", async () => "saved");
    await expect(failed).rejects.toThrow("offline");
    expect(await next).toBe("saved");
  });
});

describe("putting a thumb back after a failed save", () => {
  test("up, down, up: the first save failing must not undo the last tap", () => {
    const ledger = createVoteLedger<"up" | "down">();
    const first = ledger.begin("m1", null);
    ledger.begin("m1", "up");
    ledger.begin("m1", "down");
    // The first save fails, then the others go through.
    expect(ledger.failed("m1", first)).toBeUndefined();
    ledger.saved("m1", "down");
    ledger.saved("m1", "up");
  });

  test("two failures in a row put the card back to what the server held", () => {
    const ledger = createVoteLedger<"up" | "down">();
    const first = ledger.begin("m1", "down");
    const second = ledger.begin("m1", "up");
    expect(ledger.failed("m1", first)).toBeUndefined();
    expect(ledger.failed("m1", second)).toEqual({ vote: "down" });
  });

  test("a failure on its own restores the vote shown before the tap", () => {
    const ledger = createVoteLedger<"up" | "down">();
    const tap = ledger.begin("m1", null);
    expect(ledger.failed("m1", tap)).toEqual({ vote: null });
    // Nothing in flight any more: the next tap starts from what is shown then.
    const next = ledger.begin("m1", "up");
    expect(ledger.failed("m1", next)).toEqual({ vote: "up" });
  });
});

describe("the card's kinds match the worker's", () => {
  test("drawsResultCard accepts exactly the kinds the worker generates next steps for", async () => {
    const source = await Bun.file(
      new URL("../../../../../../worker-engine/src/shared/types/turn-result.ts", import.meta.url),
    ).text();
    const listed = /CARD_RESULT_KINDS = \[([^\]]*)\]/.exec(source)?.[1] ?? "";
    const workerKinds = [...listed.matchAll(/"([a-z]+)"/g)].map((match) => match[1]);
    const uiKinds = (["website", "slides", "video", "image", "images", "document", "file"] as const).filter((kind) =>
      drawsResultCard({ ...site, kind }),
    );
    expect(workerKinds.sort()).toEqual([...uiKinds].sort());
  });
});

describe("a result whose pictures the reply shows", () => {
  const rows = [
    {
      id: "a1",
      type: "message",
      role: "assistant",
      text: "![logo](images/logo.png)",
      sourceSessionId: "s1",
      result: photo,
    },
  ];

  test("still counts as the newest card, so thumbs and next steps stay, but replaces no file row", () => {
    const cards = drawnResultCards(rows, {});
    expect(cards.map((card) => [card.messageId, card.mediaShown])).toEqual([["a1", true]]);
    expect(latestResultMessageId(cards)).toBe("a1");
    const files = [
      { id: "f1", type: "file", path: "images/logo.png" },
      { id: "a1", type: "message", role: "assistant" },
    ];
    expect(coveredFileRowIds(files, cards).size).toBe(0);
  });
});
