import { describe, expect, test } from "bun:test";
import { buildTextQuote, findTextQuote, MAX_ANCHOR_QUOTE_CHARS } from "../text-quote-anchor";

const DOC = "Plan\nShip on Friday unless QA finds a blocker.\nShip on Friday is the goal.";

describe("buildTextQuote", () => {
  test("keeps the selected passage and up to 32 characters of text on either side of it", () => {
    const start = DOC.indexOf("Friday");
    const built = buildTextQuote(DOC, start, start + "Friday".length);
    expect(built).toEqual({
      kind: "ok",
      anchor: { quote: "Friday", prefix: DOC.slice(0, start), suffix: DOC.slice(start + 6, start + 6 + 32) },
      start,
      end: start + 6,
    });
  });

  test("trims whitespace at the edges of a selection and measures context from the trimmed passage", () => {
    const start = DOC.indexOf("\nShip");
    const end = DOC.indexOf("Friday") + "Friday ".length;
    expect(buildTextQuote(DOC, start, end)).toMatchObject({
      kind: "ok",
      anchor: { quote: "Ship on Friday", prefix: "Plan\n" },
      start: start + 1,
      end: end - 1,
    });
  });

  test("context stops at the document's edges", () => {
    const built = buildTextQuote("Hello world", 0, 5);
    expect(built).toMatchObject({ kind: "ok", anchor: { quote: "Hello", prefix: "", suffix: " world" } });
  });

  test("a blank or reversed selection is empty", () => {
    expect(buildTextQuote(DOC, 4, 5)).toEqual({ kind: "empty" });
    expect(buildTextQuote(DOC, 10, 10)).toEqual({ kind: "empty" });
    expect(buildTextQuote(DOC, 10, 2)).toEqual({ kind: "empty" });
  });

  test("a passage longer than the limit is refused", () => {
    const text = `a${"b".repeat(MAX_ANCHOR_QUOTE_CHARS)}c`;
    expect(buildTextQuote(text, 0, MAX_ANCHOR_QUOTE_CHARS)).toMatchObject({ kind: "ok" });
    expect(buildTextQuote(text, 0, MAX_ANCHOR_QUOTE_CHARS + 1)).toEqual({ kind: "too_long" });
  });
});

describe("findTextQuote", () => {
  test("finds the passage where it was quoted", () => {
    const start = DOC.indexOf("unless QA");
    const built = buildTextQuote(DOC, start, start + "unless QA".length);
    if (built.kind !== "ok") throw new Error("expected a quote");
    expect(findTextQuote(DOC, built.anchor)).toEqual({ start, end: start + 9 });
  });

  test("picks the occurrence whose surrounding text matches, not the first one", () => {
    const second = DOC.lastIndexOf("Ship on Friday");
    const built = buildTextQuote(DOC, second, second + "Ship on Friday".length);
    if (built.kind !== "ok") throw new Error("expected a quote");
    expect(findTextQuote(DOC, built.anchor)).toEqual({ start: second, end: second + 14 });
  });

  test("follows the passage after text is added before it", () => {
    const first = DOC.indexOf("Friday");
    const built = buildTextQuote(DOC, first, first + 6);
    if (built.kind !== "ok") throw new Error("expected a quote");
    const edited = `Intro paragraph added later.\n${DOC}`;
    const shift = "Intro paragraph added later.\n".length;
    expect(findTextQuote(edited, built.anchor)).toEqual({ start: first + shift, end: first + shift + 6 });
  });

  test("still finds a passage whose whitespace changed", () => {
    const anchor = { quote: "Ship on\nFriday", prefix: "", suffix: " unless" };
    const text = "Plan: Ship  on   Friday unless QA.";
    const start = text.indexOf("Ship");
    expect(findTextQuote(text, anchor)).toEqual({ start, end: text.indexOf(" unless") });
  });

  test("equal context on every occurrence picks the first", () => {
    const text = "x go x go x";
    expect(findTextQuote(text, { quote: "go", prefix: "", suffix: "" })).toEqual({ start: 2, end: 4 });
  });

  test("a passage whose whitespace changed beats the same words elsewhere with other surroundings", () => {
    const text = "Intro: Ship on Friday first.\nLater the plan says: Ship on Friday unless QA finds a blocker.";
    const second = text.lastIndexOf("Ship on Friday");
    const built = buildTextQuote(text, second, second + "Ship on Friday".length);
    if (built.kind !== "ok") throw new Error("expected a quote");
    const edited = text.replace("says: Ship on Friday unless", "says: Ship  on Friday unless");
    const moved = edited.lastIndexOf("Ship  on Friday");
    expect(findTextQuote(edited, built.anchor)).toEqual({ start: moved, end: moved + "Ship  on Friday".length });
  });

  test("a deleted passage does not reattach to the same words in other surroundings", () => {
    const text = "Notes.\nShip on Friday unless QA finds a blocker.\nLaunch Friday morning.";
    const at = text.indexOf("Friday");
    const built = buildTextQuote(text, at, at + "Friday".length);
    if (built.kind !== "ok") throw new Error("expected a quote");
    const edited = "Notes.\nLaunch Friday morning.";
    expect(findTextQuote(edited, built.anchor)).toBeNull();
  });

  test("a long passage that occurs once is found after the text around it was rewritten", () => {
    const text = "Pricing starts at the standard monthly retainer and discounts need approval.";
    const at = text.indexOf("the standard monthly retainer");
    const built = buildTextQuote(text, at, at + "the standard monthly retainer".length);
    if (built.kind !== "ok") throw new Error("expected a quote");
    const edited = "New intro sentence. We bill the standard monthly retainer, paid upfront.";
    const moved = edited.indexOf("the standard monthly retainer");
    expect(findTextQuote(edited, built.anchor)).toEqual({
      start: moved,
      end: moved + "the standard monthly retainer".length,
    });
  });

  test("one shared character around the same words elsewhere is not the passage", () => {
    // The stored prefix ends in "s"; the other "Friday" follows "this", so only that letter agrees.
    const anchor = { quote: "Friday", prefix: "Ship on Fridays", suffix: " at noon" };
    expect(findTextQuote("Notes.\nThis Friday we rest.", anchor)).toBeNull();
  });

  test("re-finding a quote that occurs thousands of times stays fast", () => {
    const text = "the quick brown fox jumps over the lazy dog. ".repeat(24_000);
    // The "e" of a "the" deep in the text: every sentence repeats it, so thousands of matches tie.
    const at = text.indexOf("the lazy", 500_000) + 2;
    const anchor = { quote: "e", prefix: text.slice(at - 32, at), suffix: text.slice(at + 1, at + 33) };
    const started = performance.now();
    expect(findTextQuote(text, anchor)).not.toBeNull();
    // ~0.25 s on a quiet machine; the quadratic path took 26 s. A wide bound keeps a busy CI runner green.
    expect(performance.now() - started).toBeLessThan(5000);
  });

  test("a passage with no surrounding text is found wherever it is", () => {
    expect(findTextQuote("Plan", { quote: "Plan", prefix: "", suffix: "" })).toEqual({ start: 0, end: 4 });
  });

  test("a passage that is gone is detached", () => {
    expect(findTextQuote(DOC, { quote: "Launch on Monday", prefix: "", suffix: "" })).toBeNull();
    expect(findTextQuote(DOC, { quote: "   ", prefix: "", suffix: "" })).toBeNull();
  });
});
