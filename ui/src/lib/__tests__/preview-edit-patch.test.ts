import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DOMParser as LinkedomDOMParser } from "linkedom";
import {
  applyAllEditsToSource,
  applyAllEditsToSourceWithReport,
  applyImageEditsToSource,
  applyStyleEditsToSource,
  applyTextEditsToSource,
  buildMediaScopedRule,
  cssPropertyToCamel,
  cssPropertyToKebab,
  isPersistableImage,
  isPersistableSelection,
  mergeStyleEdits,
  parseSomicEditsBlock,
  SOMIC_EDITS_MARKER,
  SOMIC_EDITS_STYLE_ID,
  type StyleEdit,
  serializeStyleEdits,
  type TextEdit,
  unpersistableTextEdits,
  upsertSomicEditsBlock,
} from "../preview-edit-patch";
import { PREVIEW_EDIT_QUERY_PROPERTIES } from "../preview-edit-protocol";

describe("cssPropertyToKebab", () => {
  it("converts camelCase DOM keys to kebab CSS props", () => {
    expect(cssPropertyToKebab("fontSize")).toBe("font-size");
    expect(cssPropertyToKebab("backgroundColor")).toBe("background-color");
    expect(cssPropertyToKebab("color")).toBe("color");
    expect(cssPropertyToKebab("letterSpacing")).toBe("letter-spacing");
  });
});

describe("buildMediaScopedRule", () => {
  it("wraps a desktop edit in min-width and a mobile edit in max-width", () => {
    expect(buildMediaScopedRule("h1:nth-of-type(1)", { color: "#f00" }, "desktop")).toBe(
      "@media (min-width: 769px) { h1:nth-of-type(1) { color: #f00; } }",
    );
    expect(buildMediaScopedRule("h1:nth-of-type(1)", { fontSize: "20px" }, "mobile")).toBe(
      "@media (max-width: 768px) { h1:nth-of-type(1) { font-size: 20px; } }",
    );
  });

  it("emits declarations in a deterministic (sorted) order", () => {
    expect(buildMediaScopedRule("p:nth-of-type(1)", { fontSize: "20px", color: "#000" }, "desktop")).toBe(
      "@media (min-width: 769px) { p:nth-of-type(1) { color: #000; font-size: 20px; } }",
    );
  });
});

describe("serializeStyleEdits", () => {
  it("coalesces edits per (viewport, selector, property), last write wins", () => {
    const edits: StyleEdit[] = [
      { selector: "h1:nth-of-type(1)", property: "color", value: "#111", viewport: "desktop" },
      { selector: "h1:nth-of-type(1)", property: "color", value: "#222", viewport: "desktop" },
      { selector: "h1:nth-of-type(1)", property: "fontSize", value: "48px", viewport: "desktop" },
    ];
    const css = serializeStyleEdits(edits);
    expect(css).toContain("color: #222;");
    expect(css).not.toContain("#111");
    expect(css).toContain("font-size: 48px;");
    // one merged rule for the selector, not two
    expect(css.match(/h1:nth-of-type\(1\)/g)?.length).toBe(1);
  });

  it("groups desktop before mobile and keeps both scopes", () => {
    const edits: StyleEdit[] = [
      { selector: "a:nth-of-type(1)", property: "color", value: "#0f0", viewport: "mobile" },
      { selector: "a:nth-of-type(1)", property: "color", value: "#00f", viewport: "desktop" },
    ];
    const css = serializeStyleEdits(edits);
    expect(css.indexOf("min-width")).toBeLessThan(css.indexOf("max-width"));
  });

  it("returns empty string for no edits", () => {
    expect(serializeStyleEdits([])).toBe("");
  });
});

describe("upsertSomicEditsBlock", () => {
  const page = "<html><head><title>t</title></head><body><h1>Hi</h1></body></html>";

  it("inserts the block immediately before </head>", () => {
    const out = upsertSomicEditsBlock(page, "h1 { color: red; }");
    expect(out).toContain(`${SOMIC_EDITS_MARKER}<style id="${SOMIC_EDITS_STYLE_ID}">`);
    expect(out.indexOf(SOMIC_EDITS_MARKER)).toBeLessThan(out.indexOf("</head>"));
    // everything else byte-identical
    expect(out.replace(/<!--somic-edits-->[\s\S]*?<\/style>/, "")).toBe(page);
  });

  it("is idempotent — a second upsert replaces, not appends", () => {
    const once = upsertSomicEditsBlock(page, "h1 { color: red; }");
    const twice = upsertSomicEditsBlock(once, "h1 { color: blue; }");
    expect(twice.match(/id="somic-edits"/g)?.length).toBe(1);
    expect(twice).toContain("blue");
    expect(twice).not.toContain("red");
  });

  it("removes the block when given empty css", () => {
    const once = upsertSomicEditsBlock(page, "h1 { color: red; }");
    const cleared = upsertSomicEditsBlock(once, "   ");
    expect(cleared).toBe(page);
  });

  it("falls back to before </body> when there is no </head>", () => {
    const noHead = "<body><h1>Hi</h1></body>";
    const out = upsertSomicEditsBlock(noHead, "h1 { color: red; }");
    expect(out.indexOf(SOMIC_EDITS_MARKER)).toBeLessThan(out.indexOf("</body>"));
  });
});

describe("applyStyleEditsToSource", () => {
  it("round-trips: empty edits leave source untouched", () => {
    const page = "<html><head></head><body><h1>Hi</h1></body></html>";
    expect(applyStyleEditsToSource(page, [])).toBe(page);
  });

  it("leaves someone else's editor block byte-for-byte when there is nothing to merge", () => {
    // Re-serializing would put `font-size` after `font` and bring back 20px.
    const page = `<html><head><style id="somic-edits">@media (min-width: 769px) { h1 { font-size: 20px; font: 32px Arial; } }</style></head><body><h1>Hi</h1></body></html>`;
    expect(applyStyleEditsToSource(page, [])).toBe(page);
  });

  it("produces a media-scoped rule for the selected element", () => {
    const page = "<html><head></head><body><h1>Hi</h1></body></html>";
    const out = applyStyleEditsToSource(page, [
      { selector: "body:nth-of-type(1)>h1:nth-of-type(1)", property: "color", value: "#abc", viewport: "desktop" },
    ]);
    expect(out).toContain("@media (min-width: 769px)");
    expect(out).toContain("color: #abc;");
  });
});

describe("isPersistableSelection", () => {
  const originalDOMParser = globalThis.DOMParser;
  beforeEach(() => {
    (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser =
      LinkedomDOMParser as unknown as typeof DOMParser;
  });
  afterEach(() => {
    if (originalDOMParser) {
      (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser = originalDOMParser;
    } else {
      delete (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser;
    }
  });

  const page = "<html><head></head><body><div><h1>Speak. It types.</h1><p>Body</p></div></body></html>";

  it("accepts a selector that resolves in the source", () => {
    expect(isPersistableSelection(page, "div:nth-of-type(1)>h1:nth-of-type(1)")).toEqual({ persistable: true });
  });

  it("accepts when the rendered text matches the source text", () => {
    expect(isPersistableSelection(page, "div:nth-of-type(1)>h1:nth-of-type(1)", "Speak. It types.")).toEqual({
      persistable: true,
    });
  });

  it("blocks a selector that doesn't resolve in the source (JS-generated node)", () => {
    expect(isPersistableSelection(page, "div:nth-of-type(1)>section:nth-of-type(1)")).toEqual({
      persistable: false,
      reason: "not-found",
    });
  });

  it("blocks when the rendered text mismatches the source (DOM was mutated)", () => {
    expect(isPersistableSelection(page, "div:nth-of-type(1)>h1:nth-of-type(1)", "Totally different text")).toEqual({
      persistable: false,
      reason: "text-mismatch",
    });
  });

  it("reports unverifiable rather than a false block when DOMParser is absent", () => {
    delete (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser;
    expect(isPersistableSelection(page, "h1:nth-of-type(1)")).toEqual({ persistable: true, reason: "unverifiable" });
  });
});

describe("applyTextEditsToSource (boundary-unique fallback, no DOMParser)", () => {
  const text = (selector: string, value: string, originalText: string): TextEdit => ({
    selector,
    value,
    originalText,
  });

  it("replaces a unique source text run with the escaped new value", () => {
    const html = `<h1>Old Title</h1>`;
    expect(applyTextEditsToSource(html, [text("h1:nth-of-type(1)", "New & Bold", "Old Title")])).toBe(
      `<h1>New &amp; Bold</h1>`,
    );
  });

  it("preserves surrounding markup (only the text run is replaced)", () => {
    const html = `<button>Buy <span class="i"></span></button>`;
    expect(applyTextEditsToSource(html, [text("button:nth-of-type(1)", "Get it", "Buy ")])).toBe(
      `<button>Get it<span class="i"></span></button>`,
    );
  });

  it("skips an ambiguous run rather than corrupting the wrong node", () => {
    const html = `<h1>Save</h1><button>Save</button>`;
    expect(applyTextEditsToSource(html, [text("h1:nth-of-type(1)", "Store", "Save")])).toBe(html);
  });

  it("skips a missing run (JS-generated node)", () => {
    const html = `<h1>Title</h1>`;
    expect(applyTextEditsToSource(html, [text("h1:nth-of-type(1)", "X", "Gone")])).toBe(html);
  });

  it("is a no-op when the value equals the original", () => {
    const html = `<h1>Same</h1>`;
    expect(applyTextEditsToSource(html, [text("h1:nth-of-type(1)", "Same", "Same")])).toBe(html);
  });

  it("does not treat $ in the new value as a regex replacement token", () => {
    const html = `<h1>Price</h1>`;
    expect(applyTextEditsToSource(html, [text("h1:nth-of-type(1)", "$5 & up", "Price")])).toBe(`<h1>$5 &amp; up</h1>`);
  });

  it("matches the entity-encoded source form of a decoded runtime run", () => {
    // The runtime reports a *decoded* run ("R&D team"); the source keeps it
    // entity-encoded. Decoding the source span bridges the two.
    const html = `<body><h2>R&amp;D team</h2></body>`;
    expect(applyTextEditsToSource(html, [text("body:nth-of-type(1)>h2:nth-of-type(1)", "R&D crew", "R&D team")])).toBe(
      `<body><h2>R&amp;D crew</h2></body>`,
    );
  });

  it("edits text whose source uses named entities (&nbsp;, &mdash;)", () => {
    const nbsp = `<body><p>Fast&nbsp;secure</p></body>`;
    expect(applyTextEditsToSource(nbsp, [text("p:nth-of-type(1)", "Very fast", "Fast secure")])).toBe(
      `<body><p>Very fast</p></body>`,
    );
    const mdash = `<body><p>Design&mdash;shipped</p></body>`;
    expect(applyTextEditsToSource(mdash, [text("p:nth-of-type(1)", "Done", "Design—shipped")])).toBe(
      `<body><p>Done</p></body>`,
    );
  });

  it("edits text whose source uses numeric entities (&#38;, &#x2019;)", () => {
    const dec = `<body><p>A&#38;B</p></body>`;
    expect(applyTextEditsToSource(dec, [text("p:nth-of-type(1)", "C", "A&B")])).toBe(`<body><p>C</p></body>`);
    const hex = `<body><p>It&#x2019;s live</p></body>`;
    expect(applyTextEditsToSource(hex, [text("p:nth-of-type(1)", "Shipped", "It’s live")])).toBe(
      `<body><p>Shipped</p></body>`,
    );
  });

  it("skips an unknown named entity rather than mis-locating it", () => {
    // &frac12; isn't in the common map → the run won't decode-match → safe skip.
    const html = `<body><p>Half&frac12;full</p></body>`;
    expect(applyTextEditsToSource(html, [text("p:nth-of-type(1)", "x", "Half½full")])).toBe(html);
  });

  it("picks the run that DECODES to the target, not a look-alike encoded differently", () => {
    // <h1> holds "A&amp;amp;B" (decodes to a DIFFERENT string) while <h2> holds
    // "A&amp;B" (decodes to the target "A&B") — only the h2 run must be replaced.
    const html = `<body><h1>A&amp;amp;B</h1><h2>A&amp;B</h2></body>`;
    expect(applyTextEditsToSource(html, [text("h2:nth-of-type(1)", "C", "A&B")])).toBe(
      `<body><h1>A&amp;amp;B</h1><h2>C</h2></body>`,
    );
  });
});

// NOTE: the oracle here is linkedom, whose entity handling diverges from real
// browsers (it does NOT decode `&amp;amp;`→`&amp;` and truncates some bare `&`
// runs, and it does not foster-parent/reorder). Entity + parser-reorder
// behaviour is therefore exercised deterministically on the no-DOMParser
// fallback path above (string-level decode); cases with `&` in the DOM path are
// avoided here. Prod runs the browser DOMParser — verify entity-heavy text there.
describe("applyTextEditsToSource / unpersistableTextEdits (DOMParser-backed, §71)", () => {
  const originalDOMParser = globalThis.DOMParser;
  beforeEach(() => {
    (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser =
      LinkedomDOMParser as unknown as typeof DOMParser;
  });
  afterEach(() => {
    if (originalDOMParser) {
      (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser = originalDOMParser;
    } else {
      delete (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser;
    }
  });

  const text = (selector: string, value: string, originalText: string): TextEdit => ({ selector, value, originalText });

  it("edits an H1 run even when the same phrase also lives in <title> (non-unique globally)", () => {
    const html = `<head><title>Fern — the engineer for dev platforms</title></head><body><h1><span class="l2">engineer for dev platforms</span></h1></body>`;
    const out = applyTextEditsToSource(html, [
      text(
        "body:nth-of-type(1)>h1:nth-of-type(1)>span:nth-of-type(1)",
        "engineer for AI platforms",
        "engineer for dev platforms",
      ),
    ]);
    expect(out).toBe(
      `<head><title>Fern — the engineer for dev platforms</title></head><body><h1><span class="l2">engineer for AI platforms</span></h1></body>`,
    );
  });

  it("edits nested text inside an inline tag, preserving the tag (footer MADE BY <a>RELAY</a>)", () => {
    const html = `<body><a class="h"><span class="by">BY RELAY</span></a><div>MADE BY <a class="link-inline">RELAY</a></div></body>`;
    const out = applyTextEditsToSource(html, [
      text("body:nth-of-type(1)>div:nth-of-type(1)>a:nth-of-type(1)", "RELAI", "RELAY"),
    ]);
    expect(out).toBe(
      `<body><a class="h"><span class="by">BY RELAY</span></a><div>MADE BY <a class="link-inline">RELAI</a></div></body>`,
    );
  });

  it("targets the right one of two identical text nodes by selector + document order", () => {
    const html = `<body><span class="a">Security</span><span class="b">Security</span></body>`;
    const editSecond = applyTextEditsToSource(html, [
      text("body:nth-of-type(1)>span:nth-of-type(2)", "Safety", "Security"),
    ]);
    expect(editSecond).toBe(`<body><span class="a">Security</span><span class="b">Safety</span></body>`);
    const editFirst = applyTextEditsToSource(html, [
      text("body:nth-of-type(1)>span:nth-of-type(1)", "Safety", "Security"),
    ]);
    expect(editFirst).toBe(`<body><span class="a">Safety</span><span class="b">Security</span></body>`);
  });

  it("persists clearing a text field to empty (does not silently revert)", () => {
    const html = `<body><h1>Hello</h1></body>`;
    const edits = [text("body:nth-of-type(1)>h1:nth-of-type(1)", "", "Hello")];
    expect(applyTextEditsToSource(html, edits)).toBe(`<body><h1></h1></body>`);
    expect(unpersistableTextEdits(html, edits)).toEqual([]);
  });

  it("clears nested direct text while keeping the child element", () => {
    const html = `<body><div>MADE BY <a class="x">RELAY</a></div></body>`;
    const out = applyTextEditsToSource(html, [text("body:nth-of-type(1)>div:nth-of-type(1)", "", "MADE BY ")]);
    expect(out).toBe(`<body><div><a class="x">RELAY</a></div></body>`);
  });

  it("applyAllEditsToSourceWithReport returns the patched html and the skip report together", () => {
    const html = `<head></head><body><p>Keep me</p><h1>Ghost text</h1></body>`;
    const result = applyAllEditsToSourceWithReport(
      html,
      [{ selector: "body:nth-of-type(1)>p:nth-of-type(1)", property: "color", value: "#f00", viewport: "desktop" }],
      [
        text("body:nth-of-type(1)>p:nth-of-type(1)", "Kept and edited", "Keep me"),
        text("body:nth-of-type(1)>section:nth-of-type(9)", "New", "Ghost text"),
      ],
    );
    expect(result.html).toContain("Kept and edited");
    expect(result.html).toContain("color: #f00;");
    expect(result.skippedText).toEqual([
      { selector: "body:nth-of-type(1)>section:nth-of-type(9)", reason: "not-found" },
    ]);
    expect(result.skippedImages).toEqual([]);
  });

  it("applyAllEditsToSourceWithReport reports every image swap it could not write", () => {
    const html = `<body><img src="logo.png"><img src="logo.png"><img src="hero.png"></body>`;
    const result = applyAllEditsToSourceWithReport(
      html,
      [],
      [],
      [
        { selector: "body:nth-of-type(1)>img:nth-of-type(1)", value: "new-logo.png" },
        { selector: "body:nth-of-type(1)>img:nth-of-type(9)", value: "ghost.png" },
        { selector: "body:nth-of-type(1)>img:nth-of-type(3)", value: "new-hero.png" },
        { selector: "body:nth-of-type(1)>img:nth-of-type(2)", value: "logo.png" },
      ],
    );
    expect(result.html).toBe(`<body><img src="logo.png"><img src="logo.png"><img src="new-hero.png"></body>`);
    // An unchanged src is not a failure; a duplicated or missing anchor is.
    expect(result.skippedImages).toEqual([
      { selector: "body:nth-of-type(1)>img:nth-of-type(1)", reason: "ambiguous" },
      { selector: "body:nth-of-type(1)>img:nth-of-type(9)", reason: "not-found" },
    ]);
  });

  it("skips (and reports) a run whose element is JS-generated — selector resolves to nothing", () => {
    const html = `<body><h1>Real</h1></body>`;
    const edits = [text("body:nth-of-type(1)>section:nth-of-type(1)", "New", "Ghost")];
    expect(applyTextEditsToSource(html, edits)).toBe(html);
    expect(unpersistableTextEdits(html, edits)).toEqual([
      { selector: "body:nth-of-type(1)>section:nth-of-type(1)", reason: "not-found" },
    ]);
  });

  it("skips (and reports) when the source text differs from the runtime run", () => {
    const html = `<body><h1>Source</h1></body>`;
    const edits = [text("body:nth-of-type(1)>h1:nth-of-type(1)", "New", "Runtime")];
    expect(applyTextEditsToSource(html, edits)).toBe(html);
    expect(unpersistableTextEdits(html, edits)).toEqual([
      { selector: "body:nth-of-type(1)>h1:nth-of-type(1)", reason: "text-mismatch" },
    ]);
  });

  it("skips (and reports) when the boundaried run also appears outside a text node", () => {
    const html = `<body><!-- >Hero< --><h1>Hero</h1></body>`;
    const edits = [text("body:nth-of-type(1)>h1:nth-of-type(1)", "Welcome", "Hero")];
    expect(applyTextEditsToSource(html, edits)).toBe(html);
    expect(unpersistableTextEdits(html, edits)).toEqual([
      { selector: "body:nth-of-type(1)>h1:nth-of-type(1)", reason: "count-mismatch" },
    ]);
  });

  it("reports nothing when every edit persists", () => {
    const html = `<body><h1>Title</h1><p>Body</p></body>`;
    const edits = [
      text("body:nth-of-type(1)>h1:nth-of-type(1)", "New Title", "Title"),
      text("body:nth-of-type(1)>p:nth-of-type(1)", "New Body", "Body"),
    ];
    expect(unpersistableTextEdits(html, edits)).toEqual([]);
  });

  it("is a no-op (not a skip) when the value is unchanged", () => {
    const html = `<body><h1>Same</h1></body>`;
    const edits = [text("body:nth-of-type(1)>h1:nth-of-type(1)", "Same", "Same")];
    expect(applyTextEditsToSource(html, edits)).toBe(html);
    expect(unpersistableTextEdits(html, edits)).toEqual([]);
  });
});

describe("image edits (DOMParser-backed)", () => {
  const originalDOMParser = globalThis.DOMParser;
  beforeEach(() => {
    (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser =
      LinkedomDOMParser as unknown as typeof DOMParser;
  });
  afterEach(() => {
    if (originalDOMParser) {
      (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser = originalDOMParser;
    } else {
      delete (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser;
    }
  });

  describe("isPersistableImage", () => {
    it("is persistable when the selector resolves and its src is unique", () => {
      const html = `<body><img src="hero.png"></body>`;
      expect(isPersistableImage(html, "body:nth-of-type(1)>img:nth-of-type(1)")).toBe(true);
    });

    it("is not persistable when the selector doesn't resolve", () => {
      const html = `<body><img src="hero.png"></body>`;
      expect(isPersistableImage(html, "body:nth-of-type(1)>section:nth-of-type(1)")).toBe(false);
    });

    it("is not persistable when the same src appears more than once", () => {
      const html = `<body><img src="a.png"><img src="a.png"></body>`;
      expect(isPersistableImage(html, "body:nth-of-type(1)>img:nth-of-type(1)")).toBe(false);
    });
  });

  describe("applyImageEditsToSource", () => {
    it("rewrites the resolved element's src in place", () => {
      const html = `<body><img src="old.png" alt="hero"></body>`;
      const out = applyImageEditsToSource(html, [
        { selector: "body:nth-of-type(1)>img:nth-of-type(1)", value: "somic-edits/new.png" },
      ]);
      expect(out).toBe(`<body><img src="somic-edits/new.png" alt="hero"></body>`);
    });

    it("rewrites a single-quoted src to a double-quoted one", () => {
      const html = `<body><img src='old.png'></body>`;
      const out = applyImageEditsToSource(html, [
        { selector: "body:nth-of-type(1)>img:nth-of-type(1)", value: "new.png" },
      ]);
      expect(out).toContain(`src="new.png"`);
    });

    it("skips an ambiguous src rather than swapping the wrong image", () => {
      const html = `<body><img src="a.png"><img src="a.png"></body>`;
      expect(
        applyImageEditsToSource(html, [{ selector: "body:nth-of-type(1)>img:nth-of-type(1)", value: "b.png" }]),
      ).toBe(html);
    });

    it("is a no-op when the new src equals the original", () => {
      const html = `<body><img src="same.png"></body>`;
      expect(
        applyImageEditsToSource(html, [{ selector: "body:nth-of-type(1)>img:nth-of-type(1)", value: "same.png" }]),
      ).toBe(html);
    });

    it("escapes special characters in the new reference", () => {
      const html = `<body><img src="old.png"></body>`;
      const out = applyImageEditsToSource(html, [
        { selector: "body:nth-of-type(1)>img:nth-of-type(1)", value: `a&b".png` },
      ]);
      expect(out).toContain(`src="a&amp;b&quot;.png"`);
    });
  });
});

describe("applyAllEditsToSource", () => {
  it("applies both style and text edits to the original source", () => {
    const html = `<head></head><body><h1>Hi</h1></body>`;
    const out = applyAllEditsToSource(
      html,
      [{ selector: "h1:nth-of-type(1)", property: "color", value: "#f00", viewport: "desktop" }],
      [{ selector: "h1:nth-of-type(1)", value: "Hello", originalText: "Hi" }],
    );
    expect(out).toContain("<h1>Hello</h1>");
    expect(out).toContain("@media (min-width: 769px)");
    expect(out).toContain("h1:nth-of-type(1) { color: #f00; }");
  });

  it("applies image edits alongside style + text", () => {
    (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser =
      LinkedomDOMParser as unknown as typeof DOMParser;
    const html = `<head></head><body><img src="old.png"></body>`;
    const out = applyAllEditsToSource(
      html,
      [],
      [],
      [{ selector: "body:nth-of-type(1)>img:nth-of-type(1)", value: "new.png" }],
    );
    expect(out).toContain(`src="new.png"`);
  });
});

describe("cssPropertyToCamel", () => {
  it("inverts cssPropertyToKebab for DOM style keys", () => {
    expect(cssPropertyToCamel("font-size")).toBe("fontSize");
    expect(cssPropertyToCamel("background-color")).toBe("backgroundColor");
    expect(cssPropertyToCamel("border-top-left-radius")).toBe("borderTopLeftRadius");
    expect(cssPropertyToCamel("color")).toBe("color");
  });

  it("round-trips every queried property through kebab", () => {
    for (const property of PREVIEW_EDIT_QUERY_PROPERTIES) {
      expect(cssPropertyToCamel(cssPropertyToKebab(property))).toBe(property);
    }
  });
});

describe("parseSomicEditsBlock", () => {
  it("returns [] when the page has no somic-edits block", () => {
    expect(parseSomicEditsBlock("<html><head></head><body></body></html>")).toEqual([]);
  });

  it("round-trips serialize -> parse for every queried property", () => {
    const valueFor = (property: string): string => {
      if (property === "backgroundImage") {
        return "linear-gradient(90deg, rgba(0, 0, 0, 0.5) 0%, #ffffff 100%)";
      }
      if (property === "transform") return "translate(10px, 20px) rotate(5deg)";
      if (property === "color" || property === "backgroundColor" || property === "WebkitTextFillColor") {
        return "rgba(1, 2, 3, 0.4)";
      }
      if (property.toLowerCase().includes("radius")) return "12px";
      if (property === "opacity") return "0.5";
      if (property === "fontWeight") return "600";
      return "10px";
    };
    const edits: StyleEdit[] = PREVIEW_EDIT_QUERY_PROPERTIES.map((property, i) => ({
      selector: `x:nth-of-type(${i + 1})`,
      property,
      value: valueFor(property),
      viewport: i % 2 === 0 ? "desktop" : "mobile",
    }));
    const css = serializeStyleEdits(edits);
    const page = upsertSomicEditsBlock("<html><head></head><body></body></html>", css);
    const parsed = parseSomicEditsBlock(page);
    expect(serializeStyleEdits(parsed)).toBe(css);
  });

  it("keeps gradient commas / parens and data-URL semicolons intact", () => {
    const edits: StyleEdit[] = [
      {
        selector: "a:nth-of-type(1)",
        property: "backgroundImage",
        value: 'url("data:image/svg+xml;base64,AAA")',
        viewport: "desktop",
      },
      {
        selector: "b:nth-of-type(1)",
        property: "backgroundImage",
        value: "linear-gradient(90deg, rgba(0, 0, 0, 0.5) 0%, #fff 100%)",
        viewport: "mobile",
      },
    ];
    const page = upsertSomicEditsBlock("<head></head>", serializeStyleEdits(edits));
    const parsed = parseSomicEditsBlock(page);
    expect(parsed).toContainEqual(edits[0]);
    expect(parsed).toContainEqual(edits[1]);
  });
});

describe("mergeStyleEdits", () => {
  const e = (
    selector: string,
    property: string,
    value: string,
    viewport: StyleEdit["viewport"] = "desktop",
  ): StyleEdit => ({
    selector,
    property,
    value,
    viewport,
  });

  it("appends edits that target a new (viewport, selector, property) key", () => {
    const base = [e("h1:nth-of-type(1)", "color", "#111")];
    const incoming = [e("p:nth-of-type(1)", "fontSize", "20px")];
    expect(mergeStyleEdits(base, incoming)).toEqual([base[0], incoming[0]]);
  });

  it("overrides only the matching key, keeping the rest", () => {
    const base = [e("h1:nth-of-type(1)", "color", "#111"), e("h1:nth-of-type(1)", "fontSize", "40px")];
    const incoming = [e("h1:nth-of-type(1)", "color", "#222")];
    expect(mergeStyleEdits(base, incoming)).toEqual([
      e("h1:nth-of-type(1)", "color", "#222"),
      e("h1:nth-of-type(1)", "fontSize", "40px"),
    ]);
  });

  it("treats desktop and mobile scopes as independent keys", () => {
    const base = [e("h1:nth-of-type(1)", "color", "#111", "desktop")];
    const incoming = [e("h1:nth-of-type(1)", "color", "#222", "mobile")];
    expect(mergeStyleEdits(base, incoming)).toEqual([base[0], incoming[0]]);
  });
});

describe("cross-session accumulation (regression: edits collapse on re-enter)", () => {
  const page = "<html><head></head><body><h1>A</h1><p>B</p></body></html>";

  it("keeps a prior-session edit when a later session touches a different element", () => {
    const first = applyStyleEditsToSource(page, [
      { selector: "h1:nth-of-type(1)", property: "color", value: "#111", viewport: "desktop" },
    ]);
    const second = applyStyleEditsToSource(first, [
      { selector: "p:nth-of-type(1)", property: "fontSize", value: "20px", viewport: "desktop" },
    ]);
    expect(second).toContain("h1:nth-of-type(1) { color: #111; }");
    expect(second).toContain("p:nth-of-type(1) { font-size: 20px; }");
  });

  it("overrides one property across sessions while keeping the others", () => {
    const first = applyStyleEditsToSource(page, [
      { selector: "h1:nth-of-type(1)", property: "color", value: "#111", viewport: "desktop" },
      { selector: "h1:nth-of-type(1)", property: "fontSize", value: "40px", viewport: "desktop" },
    ]);
    const second = applyStyleEditsToSource(first, [
      { selector: "h1:nth-of-type(1)", property: "color", value: "#222", viewport: "desktop" },
    ]);
    expect(second).toContain("color: #222;");
    expect(second).not.toContain("#111");
    expect(second).toContain("font-size: 40px;");
  });

  it("empty incoming edits preserve the existing block", () => {
    const first = applyStyleEditsToSource(page, [
      { selector: "h1:nth-of-type(1)", property: "color", value: "#111", viewport: "desktop" },
    ]);
    expect(applyStyleEditsToSource(first, [])).toBe(first);
  });

  it("undo-to-empty against a pristine base still removes the block", () => {
    expect(applyStyleEditsToSource(page, [])).toBe(page);
  });

  it("separates desktop and mobile scopes accumulated across sessions", () => {
    const first = applyStyleEditsToSource(page, [
      { selector: "h1:nth-of-type(1)", property: "color", value: "#111", viewport: "desktop" },
    ]);
    const second = applyStyleEditsToSource(first, [
      { selector: "h1:nth-of-type(1)", property: "color", value: "#999", viewport: "mobile" },
    ]);
    expect(second).toContain("@media (min-width: 769px)");
    expect(second).toContain("@media (max-width: 768px)");
    expect(second).toContain("#111");
    expect(second).toContain("#999");
  });
});

describe("multi-session lifecycle (applyAllEditsToSource)", () => {
  it("accumulates style + text edits across three enter/exit cycles", () => {
    (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser =
      LinkedomDOMParser as unknown as typeof DOMParser;
    const base = "<html><head></head><body><h1>Title</h1><p>Body</p></body></html>";

    const afterS1 = applyAllEditsToSource(
      base,
      [{ selector: "h1:nth-of-type(1)", property: "color", value: "#111", viewport: "desktop" }],
      [{ selector: "h1:nth-of-type(1)", value: "Hello", originalText: "Title" }],
    );

    const afterS2 = applyAllEditsToSource(
      afterS1,
      [{ selector: "p:nth-of-type(1)", property: "fontSize", value: "18px", viewport: "desktop" }],
      [],
    );

    const afterS3 = applyAllEditsToSource(
      afterS2,
      [{ selector: "h1:nth-of-type(1)", property: "color", value: "#222", viewport: "desktop" }],
      [],
    );

    expect(afterS3).toContain("color: #222;");
    expect(afterS3).not.toContain("#111");
    expect(afterS3).toContain("p:nth-of-type(1) { font-size: 18px; }");
    expect(afterS3).toContain("<h1>Hello</h1>");
  });
});
