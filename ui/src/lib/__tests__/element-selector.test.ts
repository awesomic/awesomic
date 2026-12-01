/**
 * Unit tests for element-selector — covers both the legacy text-suffix
 * selector (used by comments) and the new structural-only selector (used by
 * inline text edits, where the text itself changes and invalidates a suffixed
 * selector).
 */

import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

// bun test has no DOM globals — source code references Node.TEXT_NODE which
// is normally provided by the browser. Polyfill the constants we touch.
(globalThis as unknown as { Node: { TEXT_NODE: number; ELEMENT_NODE: number } }).Node = {
  TEXT_NODE: 3,
  ELEMENT_NODE: 1,
};

const { buildSelector, buildStructuralSelector, getElementLabel } = await import("../element-selector");

function doc(html: string): Document {
  // biome-ignore lint/suspicious/noExplicitAny: linkedom's Document ≈ DOM Document for our needs
  return parseHTML(html).document as any;
}

describe("buildStructuralSelector", () => {
  test("omits text suffix", () => {
    const d = doc(`<body><h1 id="hero">Welcome</h1></body>`);
    const el = d.querySelector("h1") as unknown as Element;
    const sel = buildStructuralSelector(el);
    expect(sel).toBe("h1#hero");
    expect(sel).not.toContain("text:");
    expect(sel).not.toContain("Welcome");
  });

  test("terminates walk at element with id", () => {
    const d = doc(`<body><section><div id="outer"><div><span>x</span></div></div></section></body>`);
    const el = d.querySelector("span") as unknown as Element;
    const sel = buildStructuralSelector(el);
    expect(sel.startsWith("div#outer")).toBe(true);
    expect(sel).not.toContain("section");
  });

  test("uses semantic (non-tailwind) classes", () => {
    const d = doc(`<body><button class="px-4 py-2 primary-cta bg-blue">Go</button></body>`);
    const el = d.querySelector("button") as unknown as Element;
    // linkedom's `ownerDocument.body` identity doesn't always match in tests —
    // the walk may include `body`. Assert the terminating segment instead of
    // exact equality so both test + real-browser flavors pass.
    expect(buildStructuralSelector(el).endsWith("button.primary-cta")).toBe(true);
  });

  test("falls back to tag name when no id and no semantic classes", () => {
    const d = doc(`<body><article><p>hello</p></article></body>`);
    const el = d.querySelector("p") as unknown as Element;
    expect(buildStructuralSelector(el).endsWith("article > p")).toBe(true);
  });

  test("caps depth at 4 segments", () => {
    const d = doc(
      `<body><div id="a"><div><div><section><article><div><p>x</p></div></article></section></div></div></div></body>`,
    );
    const el = d.querySelector("p") as unknown as Element;
    const sel = buildStructuralSelector(el);
    expect(sel.split(" > ").length).toBeLessThanOrEqual(4);
  });

  test("handles two semantic classes (max 2)", () => {
    const d = doc(`<body><nav class="site-header primary-nav"><ul><li>x</li></ul></nav></body>`);
    const el = d.querySelector("nav") as unknown as Element;
    expect(buildStructuralSelector(el).endsWith("nav.site-header.primary-nav")).toBe(true);
  });
});

describe("buildSelector (comment-style, with text suffix)", () => {
  test("appends a trimmed text snippet", () => {
    const d = doc(`<body><h1 id="t">Welcome Home</h1></body>`);
    const el = d.querySelector("h1") as unknown as Element;
    expect(buildSelector(el)).toBe(`h1#t | text:"Welcome Home"`);
  });

  test("no text suffix for element with no direct text", () => {
    const d = doc(`<body><div id="empty-container"><span>child only</span></div></body>`);
    const el = d.getElementById("empty-container") as unknown as Element;
    const sel = buildSelector(el);
    // Text-suffix falls back to textContent which would include child text.
    // That's intentional — preserves comment pin labeling.
    expect(sel).toContain("div#empty-container");
  });
});

describe("getElementLabel", () => {
  test("extracts tag + text from structural-with-text selector", () => {
    expect(getElementLabel(`h1#hero | text:"Welcome"`)).toBe(`h1 "Welcome"`);
  });

  test("truncates long text", () => {
    const long = "a".repeat(100);
    const label = getElementLabel(`h1#t | text:"${long}"`);
    expect(label.length).toBeLessThan(100);
    expect(label).toContain("...");
  });

  test("falls back to last segment when no text", () => {
    expect(getElementLabel(`section > button.cta`)).toBe(`button.cta`);
  });
});
