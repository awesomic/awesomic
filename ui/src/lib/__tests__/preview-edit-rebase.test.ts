import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DOMParser as LinkedomDOMParser } from "linkedom";
import { rebaseEditsOntoChangedSource } from "../preview-edit-rebase";

const HEADING = "body:nth-of-type(1)>h1:nth-of-type(1)";
const SECOND_P = "body:nth-of-type(1)>p:nth-of-type(2)";
const IMG = "body:nth-of-type(1)>img:nth-of-type(1)";

const base = `<html><body><h1>Welcome</h1><p>One</p><p>Two</p><img src="a.png"></body></html>`;

describe("rebaseEditsOntoChangedSource", () => {
  const original = globalThis.DOMParser;
  beforeAll(() => {
    (globalThis as unknown as { DOMParser?: unknown }).DOMParser = LinkedomDOMParser;
  });
  afterAll(() => {
    (globalThis as unknown as { DOMParser?: unknown }).DOMParser = original;
  });

  const set = {
    edits: [
      { selector: HEADING, property: "color", value: "red", viewport: "desktop" as const },
      { selector: SECOND_P, property: "fontSize", value: "20px", viewport: "desktop" as const },
    ],
    textEdits: [{ selector: HEADING, value: "Hello", originalText: "Welcome" }],
    imageEdits: [{ selector: IMG, value: "b.png" }],
  };

  it("keeps every edit when the agent only rewrote another element's text", () => {
    const fresh = base.replace("<p>One</p>", "<p>One, revised</p>");
    const out = rebaseEditsOntoChangedSource(base, fresh, set);
    expect(out.skipped).toBe(0);
    expect(out.edits).toHaveLength(2);
    expect(out.textEdits).toHaveLength(1);
    expect(out.imageEdits).toHaveLength(1);
  });

  it("keeps text and image edits but drops style edits when an element appears beside them", () => {
    // A new sibling can change what `+`, `~` or `:last-child` match, so styles can't be proven unchanged.
    const fresh = base.replace("</body>", "<footer>New footer</footer></body>");
    const out = rebaseEditsOntoChangedSource(base, fresh, set);
    expect(out.edits).toEqual([]);
    expect(out.textEdits).toHaveLength(1);
    expect(out.imageEdits).toHaveLength(1);
    expect(out.skipped).toBe(2);
  });

  it("drops edits whose selector now points at a different element", () => {
    // The agent inserted a paragraph first: p:nth-of-type(2) is now "One", not "Two".
    const fresh = base.replace("<p>One</p>", "<p>Intro</p><p>One</p>");
    const out = rebaseEditsOntoChangedSource(base, fresh, {
      edits: [],
      textEdits: [
        { selector: HEADING, value: "Hello", originalText: "Welcome" },
        { selector: SECOND_P, value: "Three", originalText: "Two" },
      ],
      imageEdits: [],
    });
    expect(out.textEdits.map((e) => e.selector)).toEqual([HEADING]);
    expect(out.skipped).toBe(1);
  });

  it("drops positional edits when identical elements make the target ambiguous", () => {
    const duplicateBase = "<html><body><div></div><div></div></body></html>";
    // The new empty div could become the selector's second match; its tag and
    // contents are indistinguishable from the element the user selected.
    const duplicateFresh = "<html><body><div></div><div></div><div></div></body></html>";
    const out = rebaseEditsOntoChangedSource(duplicateBase, duplicateFresh, {
      edits: [
        {
          selector: "body:nth-of-type(1)>div:nth-of-type(2)",
          property: "color",
          value: "red",
          viewport: "desktop",
        },
      ],
      textEdits: [],
      imageEdits: [],
    });

    expect(out.edits).toEqual([]);
    expect(out.skipped).toBe(1);
  });

  it("keeps edits to one of two identical elements when the page changed elsewhere", () => {
    // A repeated element (a second "One", a repeated nav item) is still the same element when nothing moved.
    const repeated = `<html><body><h1>Welcome</h1><p>One</p><p>One</p></body></html>`;
    const fresh = repeated.replace("<h1>Welcome</h1>", "<h1>Welcome back</h1>");
    const out = rebaseEditsOntoChangedSource(repeated, fresh, {
      edits: [{ selector: SECOND_P, property: "color", value: "red", viewport: "desktop" }],
      textEdits: [{ selector: SECOND_P, value: "One, edited", originalText: "One" }],
      imageEdits: [],
    });
    expect(out.edits).toHaveLength(1);
    expect(out.textEdits).toHaveLength(1);
    expect(out.skipped).toBe(0);

    // The same edits are dropped once an identical element moves in beside them: either could be the one edited.
    const shifted = repeated.replace("<h1>Welcome</h1>", "<h1>Welcome</h1><p>One</p>");
    expect(
      rebaseEditsOntoChangedSource(repeated, shifted, {
        edits: [],
        textEdits: [{ selector: SECOND_P, value: "One, edited", originalText: "One" }],
        imageEdits: [],
      }).skipped,
    ).toBe(1);
  });

  it("never moves an edit to an identical element whose section traded places with its own", () => {
    const BUY = "body:nth-of-type(1)>section:nth-of-type(1)>p:nth-of-type(1)";
    const alpha = "<section><h2>Alpha</h2><p>Buy</p></section>";
    const beta = "<section><h2>Beta</h2><p>Buy</p></section>";
    const before = `<html><body>${alpha}${beta}</body></html>`;
    const pending = {
      edits: [{ selector: BUY, property: "color", value: "red", viewport: "desktop" as const }],
      textEdits: [{ selector: BUY, value: "Buy now", originalText: "Buy" }],
      imageEdits: [],
    };
    const swapped = rebaseEditsOntoChangedSource(before, `<html><body>${beta}${alpha}</body></html>`, pending);
    expect(swapped.edits).toEqual([]);
    expect(swapped.textEdits).toEqual([]);
    expect(swapped.skipped).toBe(2);
    // Sections told apart only by markup that holds no text (an image) are never confused either.
    const card = (src: string) => `<section><div><img src="${src}"></div><p>Buy</p></section>`;
    const cards = rebaseEditsOntoChangedSource(
      `<html><body>${card("a.png")}${card("b.png")}</body></html>`,
      `<html><body>${card("b.png")}${card("a.png")}</body></html>`,
      pending,
    );
    expect(cards.skipped).toBe(2);
    // The same edits stay when only the other section's text changed.
    const elsewhere = rebaseEditsOntoChangedSource(
      before,
      `<html><body>${alpha}${beta.replace("Beta", "Beta, revised")}</body></html>`,
      pending,
    );
    expect(elsewhere.skipped).toBe(0);
  });

  it("drops edits on elements that changed or disappeared", () => {
    const fresh = base.replace("<h1>Welcome</h1>", "<h1>Welcome back</h1>").replace('<img src="a.png">', "");
    const out = rebaseEditsOntoChangedSource(base, fresh, set);
    expect(out.textEdits).toHaveLength(0);
    expect(out.imageEdits).toHaveLength(0);
    // The heading changed, and the paragraph lost a sibling, so neither style is provably unaffected.
    expect(out.edits).toEqual([]);
    expect(out.skipped).toBe(4);
  });

  describe("when something else could have restyled an edited element", () => {
    const page = (head: string, body = "<h1>Welcome</h1><p>One</p><p>Two</p>", htmlAttrs = "") =>
      `<html${htmlAttrs}><head>${head}</head><body>${body}</body></html>`;
    const style = (selector: string, property: string, value: string) => ({
      selector,
      property,
      value,
      viewport: "desktop" as const,
    });
    const pending = {
      edits: [style(HEADING, "color", "red"), style(SECOND_P, "lineHeight", "30px")],
      textEdits: [{ selector: HEADING, value: "Hello", originalText: "Welcome" }],
      imageEdits: [],
    };

    it("drops style edits, never the agent's restyle, when the page's CSS changed", () => {
      const cases: Array<[string, string]> = [
        // The agent changed h1 from black to blue while the user had a red heading pending.
        ["<style>h1 { color: black }</style>", "<style>h1 { color: blue }</style>"],
        // Same declarations, new order: the later rule wins now.
        [
          "<style>h1 { color: black } h1 { color: blue }</style>",
          "<style>h1 { color: blue } h1 { color: black }</style>",
        ],
        // A shorthand from another word resets the edited property.
        ["<style>p { font: 16px/1 Arial }</style>", "<style>p { font: 16px/2 Arial }</style>"],
        // An escaped quote earlier in the sheet.
        [
          '<style>h1::before { content: "a\\"b" } h1 { color: black }</style>',
          '<style>h1::before { content: "a\\"b" } h1 { color: blue }</style>',
        ],
        ['<style media="print">h1 { color: blue }</style>', "<style>h1 { color: blue }</style>"],
        [":root { --brand: black }", ":root { --brand: blue }"].map((css) => `<style>${css}</style>`) as [
          string,
          string,
        ],
        ['<link rel="stylesheet" href="a.css">', '<link rel="stylesheet" href="b.css">'],
        ["<style>h1 { color: black }</style>", '<style>@import "theme.css"; h1 { color: black }</style>'],
      ];
      for (const [before, after] of cases) {
        const out = rebaseEditsOntoChangedSource(page(before), page(after), pending);
        expect(out.edits).toEqual([]);
        expect(out.textEdits).toHaveLength(1);
        expect(out.skipped).toBe(2);
      }
    });

    it("drops a style edit when an attribute a selector can read changed on it or an ancestor", () => {
      const css = '<style>[data-theme="dark"] h1 { color: white }</style>';
      const out = rebaseEditsOntoChangedSource(
        page(css, undefined, ' data-theme="light"'),
        page(css, undefined, ' data-theme="dark"'),
        pending,
      );
      expect(out.edits).toEqual([]);
      expect(out.textEdits).toHaveLength(1);
    });

    it("drops a style edit when a sibling's attributes changed", () => {
      const css = "<style>.lead + h1 { color: blue }</style>";
      const out = rebaseEditsOntoChangedSource(
        page(css, "<p>Intro</p><h1>Welcome</h1><p>One</p><p>Two</p>"),
        page(css, '<p class="lead">Intro</p><h1>Welcome</h1><p>One</p><p>Two</p>'),
        { edits: [style(HEADING, "color", "red")], textEdits: [], imageEdits: [] },
      );
      expect(out.edits).toEqual([]);
    });

    it("never mistakes a quote-smuggled attribute for the same attributes", () => {
      const css = '<style>[data-theme="dark"] h1 { color: white }</style>';
      const out = rebaseEditsOntoChangedSource(
        page(css, undefined, ` class='light" data-theme="dark'`),
        page(css, undefined, ' class="light" data-theme="dark"'),
        pending,
      );
      expect(out.edits).toEqual([]);
    });

    it("drops a style edit when a sibling became empty", () => {
      const css = "<style>p:empty + h1 { color: blue }</style>";
      const out = rebaseEditsOntoChangedSource(
        page(css, "<p>Intro</p><h1>Welcome</h1><p>One</p><p>Two</p>"),
        page(css, "<p></p><h1>Welcome</h1><p>One</p><p>Two</p>"),
        { edits: [style(HEADING, "color", "red")], textEdits: [], imageEdits: [] },
      );
      expect(out.edits).toEqual([]);
    });

    it("drops a style edit when a sibling holding only a comment gained content", () => {
      // CSS :empty ignores comments, so the comment-only paragraph matched it until the agent filled it.
      const css = "<style>p:not(:empty) + h1 { color: blue }</style>";
      const out = rebaseEditsOntoChangedSource(
        page(css, "<p><!--placeholder--></p><h1>Welcome</h1><p>One</p><p>Two</p>"),
        page(css, "<p>Agent content</p><h1>Welcome</h1><p>One</p><p>Two</p>"),
        { edits: [style(HEADING, "color", "red")], textEdits: [], imageEdits: [] },
      );
      expect(out.edits).toEqual([]);
    });

    it("drops style edits anywhere a :has() rule could reach once the body changed", () => {
      const css = "<style>body:has(.promo) h1 { color: gold }</style>";
      const body = "<h1>Welcome</h1><p>One</p><p>Two</p><section><div>Offer</div></section>";
      const out = rebaseEditsOntoChangedSource(
        page(css, body),
        page(css, body.replace("<div>Offer</div>", '<div class="promo">Offer</div>')),
        pending,
      );
      expect(out.edits).toEqual([]);
    });

    it("drops style edits when CSS it can't read (a linked sheet, a script) could hold a :has() rule", () => {
      // theme.css could hold `body:has(.promo) h1 { color: blue }`; the page itself never says `:has(`.
      const body = "<h1>Welcome</h1><p>One</p><p>Two</p><section><div>Offer</div></section>";
      const promo = body.replace("<div>Offer</div>", '<div class="promo">Offer</div>');
      for (const head of [
        '<link rel="stylesheet" href="theme.css">',
        '<link rel="preload stylesheet" href="theme.css">',
        '<script src="https://cdn.tailwindcss.com"></script>',
        '<style>@import "theme.css";</style>',
      ]) {
        const out = rebaseEditsOntoChangedSource(page(head, body), page(head, promo), pending);
        expect(out.edits).toEqual([]);
        expect(out.textEdits).toHaveLength(1);
      }
    });

    it("keeps style edits under a :has() rule when only text elsewhere changed", () => {
      // No selector reads text, so a rewritten sentence can't flip a :has() match.
      const css = "<style>body:has(.promo) h1 { color: gold }</style>";
      const body = "<h1>Welcome</h1><p>One</p><p>Two</p><section><div>Offer</div></section>";
      const out = rebaseEditsOntoChangedSource(
        page(css, body),
        page(css, body.replace("<div>Offer</div>", "<div>Offer ends Friday</div>")),
        pending,
      );
      expect(out.edits).toHaveLength(2);
      expect(out.skipped).toBe(0);
    });

    it("drops style edits under a :has() rule when text that sets a direction changed", () => {
      // dir="auto" takes its direction from the text, which :dir() reads.
      const css = "<style>body:has(p:dir(rtl)) h1 { color: blue }</style>";
      for (const [before, after] of [
        ['<p dir="auto">English</p>', '<p dir="auto">مرحبا</p>'],
        ["<bdi>English</bdi>", "<bdi>مرحبا</bdi>"],
      ]) {
        const out = rebaseEditsOntoChangedSource(
          page(css, `<h1>Welcome</h1><p>One</p><p>Two</p><section>${before}</section>`),
          page(css, `<h1>Welcome</h1><p>One</p><p>Two</p><section>${after}</section>`),
          pending,
        );
        expect(out.edits).toEqual([]);
      }
    });

    it("drops a style edit when text that sets its direction changed, with or without :has()", () => {
      // The edited <p> inherits its direction from the dir="auto" ancestor's text.
      const P = "body:nth-of-type(1)>div:nth-of-type(1)>p:nth-of-type(1)";
      const edit = { edits: [style(P, "color", "blue")], textEdits: [], imageEdits: [] };
      const css = "<style>p:dir(rtl) { color: red }</style>";
      const body = (text: string) => `<div dir="auto"><span>${text}</span><p>Unique</p></div>`;
      const inDiv = rebaseEditsOntoChangedSource(page(css, body("Hello")), page(css, body("שלום")), edit);
      expect(inDiv.edits).toEqual([]);
      const html = (text: string) =>
        `<html dir="auto"><head>${css}</head><body><p>${text}</p><div><p>Unique</p></div></body></html>`;
      const inHtml = rebaseEditsOntoChangedSource(html("Hello"), html("שלום"), edit);
      expect(inHtml.edits).toEqual([]);
    });

    it("drops a style edit when a sibling's direction-setting text changed", () => {
      const SPAN = "body:nth-of-type(1)>span:nth-of-type(1)";
      const edit = { edits: [style(SPAN, "color", "blue")], textEdits: [], imageEdits: [] };
      const css = "<style>p:dir(rtl) + span { color: red }</style>";
      const body = (text: string) => `<p dir="auto">${text}</p><span>Target</span>`;
      const out = rebaseEditsOntoChangedSource(page(css, body("Hello")), page(css, body("שלום")), edit);
      expect(out.edits).toEqual([]);
      // An ancestor's sibling: `bdi:dir(rtl) ~ section p`.
      const P = "body:nth-of-type(1)>section:nth-of-type(1)>p:nth-of-type(1)";
      const nested = (text: string) => `<bdi>${text}</bdi><section><p>Unique</p></section>`;
      const css2 = "<style>bdi:dir(rtl) ~ section p { color: red }</style>";
      const out2 = rebaseEditsOntoChangedSource(page(css2, nested("Hello")), page(css2, nested("שלום")), {
        edits: [style(P, "color", "blue")],
        textEdits: [],
        imageEdits: [],
      });
      expect(out2.edits).toEqual([]);
    });

    it('keeps text edits under a dir="auto" page when only other text changed', () => {
      // A direction never changes which element a selector's path points at.
      const P2 = "body:nth-of-type(1)>p:nth-of-type(2)";
      const edit = { edits: [], textEdits: [{ selector: P2, value: "Two!", originalText: "Two" }], imageEdits: [] };
      const html = (first: string) =>
        `<html dir="auto"><head></head><body><p>${first}</p><p>Two</p><p>Two</p></body></html>`;
      const out = rebaseEditsOntoChangedSource(html("One"), html("One, revised"), edit);
      expect(out.textEdits).toHaveLength(1);
      expect(out.skipped).toBe(0);
    });

    it("drops style edits under a :has() rule when an element elsewhere became empty", () => {
      const css = "<style>body:has(div:empty) h1 { color: gold }</style>";
      const body = "<h1>Welcome</h1><p>One</p><p>Two</p><section><div>Offer</div></section>";
      const out = rebaseEditsOntoChangedSource(
        page(css, body),
        page(css, body.replace("<div>Offer</div>", "<div></div>")),
        pending,
      );
      expect(out.edits).toEqual([]);
    });

    it("drops style edits when another editor's save restyled them from another slot of the editor's block", () => {
      const block = (rules: string) => `<style id="somic-edits">@media (min-width: 769px) { ${rules} }</style>`;
      const fontSize = { edits: [style(SECOND_P, "fontSize", "44px")], textEdits: [], imageEdits: [] };
      const cases: Array<[string, string]> = [
        // Unchanged markup; another editor saved a `font` shorthand that also sets the size.
        [block(""), block(`${SECOND_P} { font: 32px Arial; }`)],
        // A broader selector reaching the same element.
        [block(`${HEADING} { color: black; }`), block(`${HEADING} { color: black; } body p { font-size: 32px; }`)],
        // The block appeared, with nothing in it before.
        ["", block(`${SECOND_P} { font: 32px Arial; }`)],
      ];
      for (const [before, after] of cases) {
        const out = rebaseEditsOntoChangedSource(page(before), page(after), fontSize);
        expect(out.edits).toEqual([]);
        expect(out.skipped).toBe(1);
      }
    });

    it("keeps style edits when only text elsewhere changed and the CSS is the same", () => {
      const css = "<style>h1 { color: black }</style>";
      const body = "<h1>Welcome</h1><p>One</p><p>Two</p><section><div>Offer</div></section>";
      const out = rebaseEditsOntoChangedSource(page(css, body), page(css, body.replace("Offer", "New offer")), pending);
      expect(out.skipped).toBe(0);
      expect(out.edits).toHaveLength(2);
    });
  });

  it("keeps nothing when it can't check (no DOM parser)", () => {
    (globalThis as unknown as { DOMParser?: unknown }).DOMParser = undefined;
    const out = rebaseEditsOntoChangedSource(base, base, set);
    expect(out.skipped).toBe(4);
    (globalThis as unknown as { DOMParser?: unknown }).DOMParser = LinkedomDOMParser;
  });
});
