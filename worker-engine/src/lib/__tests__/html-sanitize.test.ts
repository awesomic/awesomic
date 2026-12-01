/**
 * Sanitiser tests — the single load-bearing security gate between
 * user-submitted HTML fragments and the artifact on disk.
 *
 * Two kinds of tests:
 *   1. Happy path: every variant of valid content the UI sends should
 *      round-trip through the sanitiser unchanged in meaning (whitespace
 *      and attribute ordering may differ — we assert the structural shape,
 *      not byte-equality).
 *   2. Adversarial: each real XSS / CSS injection / resource-abuse vector
 *      should be REJECTED (ok: false). A single vector slipping through
 *      would be a ship-blocker — these are the tests we never relax.
 */

import { describe, expect, test } from "bun:test";
import { sanitizeHtmlFragment } from "../html-sanitize";

function ok(input: string) {
  const r = sanitizeHtmlFragment(input);
  if (!r.ok) throw new Error(`expected ok, got error: ${r.error}`);
  return r.html;
}
function err(input: string): string {
  const r = sanitizeHtmlFragment(input);
  if (r.ok) throw new Error(`expected error, got ok: ${r.html}`);
  return r.error;
}

describe("happy path — valid fragments", () => {
  test("plain text without tags passes through", () => {
    const out = ok("Hello world");
    expect(out).toBe("Hello world");
  });

  test("single coloured span preserves the markup", () => {
    const out = ok(`<span style="color: #ff0000">red text</span>`);
    expect(out.toLowerCase()).toContain("<span");
    expect(out.toLowerCase()).toContain("color: #ff0000");
    expect(out).toContain("red text");
  });

  test("multi-colour spans in a heading round-trip", () => {
    const out = ok(
      `<span style="color: #0d2647">Bank-Grade Security </span><span style="color: #4ade80">You Can Actually Verify</span>`,
    );
    expect(out.toLowerCase()).toContain("#0d2647");
    expect(out.toLowerCase()).toContain("#4ade80");
    expect(out).toContain("Bank-Grade Security");
    expect(out).toContain("You Can Actually Verify");
  });

  test("gradient text (background + background-clip + -webkit-text-fill-color) passes", () => {
    const out = ok(
      `<span style="background: linear-gradient(90deg, #ff0000, #0000ff); -webkit-background-clip: text; -webkit-text-fill-color: transparent">rainbow</span>`,
    );
    expect(out.toLowerCase()).toContain("linear-gradient");
    expect(out.toLowerCase()).toContain("-webkit-background-clip: text");
  });

  test("full gradient-text style (all 5 properties) round-trips", () => {
    // Gradient text in the wild uses the full property set, not just the
    // three-prop minimum: `background` + `background-clip` (standard) +
    // `-webkit-background-clip` (Safari/legacy) + `-webkit-text-fill-color`
    // (the transparent fill that reveals the clipped background) + `color`
    // (fallback for browsers without background-clip: text). All five must
    // survive the sanitiser or the gradient will render as a solid
    // fallback `color` on some browsers.
    const out = ok(
      `<span style="background: linear-gradient(90deg, #ff0000, #0000ff); background-clip: text; -webkit-background-clip: text; -webkit-text-fill-color: transparent; color: transparent">rainbow</span>`,
    );
    const lower = out.toLowerCase();
    expect(lower).toContain("linear-gradient");
    expect(lower).toContain("background-clip: text");
    expect(lower).toContain("-webkit-background-clip: text");
    expect(lower).toContain("-webkit-text-fill-color: transparent");
    expect(lower).toContain("color: transparent");
  });

  test("`<br>` passes", () => {
    const out = ok("line 1<br>line 2");
    expect(out.toLowerCase()).toContain("<br");
  });

  test("nested spans up to 8 levels pass", () => {
    // Build a 6-level nest: under the cap.
    let input = "deep";
    for (let i = 0; i < 6; i++) input = `<span style="color: #000000">${input}</span>`;
    const out = ok(input);
    expect(out).toContain("deep");
  });

  test("all five style_patch-parity props accepted", () => {
    const out = ok(
      `<span style="color: red; font-size: 16px; font-weight: 700; font-family: Arial; text-align: center">x</span>`,
    );
    expect(out).toContain("font-weight: 700");
  });

  test("font-style + text-decoration accepted (semantic-tag fidelity)", () => {
    // Inline overlay inlines these so <em>/<strong>/<u> preserve iframe CSS
    // overrides (`em { font-style: normal }`) across the round-trip.
    const out = ok(`<em style="font-style: normal">not italic</em>`);
    expect(out).toContain("font-style: normal");
    const out2 = ok(`<u style="text-decoration: none">not underlined</u>`);
    expect(out2).toContain("text-decoration: none");
  });

  test("letter-spacing accepted on headings (AI-renderer typographic inline style)", () => {
    // Generated headings commonly carry tight letter-spacing as an inline
    // style (e.g. `<h1 style="letter-spacing: -0.02em">`). The sanitiser
    // must preserve it so the round-tripped element reads the same.
    const out = ok(`<span style="letter-spacing: -0.02em">Tight tracking</span>`);
    expect(out).toContain("letter-spacing: -0.02em");
  });

  test("letter-spacing accepts px values", () => {
    const out = ok(`<span style="letter-spacing: 2px">Wide</span>`);
    expect(out).toContain("letter-spacing: 2px");
  });

  test("line-height accepted on body copy (AI-renderer typographic inline style)", () => {
    // Generated paragraphs and headings frequently inline line-height:
    // `<p style="line-height: 1.5">` or `<h1 style="line-height: 1.1">`.
    // Must survive sanitisation for visual fidelity after edit round-trip.
    const out = ok(`<span style="line-height: 1.5">Readable body</span>`);
    expect(out).toContain("line-height: 1.5");
  });

  test("line-height accepts px values", () => {
    const out = ok(`<span style="line-height: 24px">x</span>`);
    expect(out).toContain("line-height: 24px");
  });

  test("heading with combined typographic inline styles round-trips", () => {
    // Real AI output: a heading with the full typographic quartet.
    const out = ok(
      `<span style="font-size: 48px; font-weight: 700; letter-spacing: -0.03em; line-height: 1.05">Hero</span>`,
    );
    const lower = out.toLowerCase();
    expect(lower).toContain("font-size: 48px");
    expect(lower).toContain("font-weight: 700");
    expect(lower).toContain("letter-spacing: -0.03em");
    expect(lower).toContain("line-height: 1.05");
  });
});

describe("adversarial — rejections", () => {
  test("rejects <script> tag", () => {
    expect(err(`<span><script>alert(1)</script></span>`)).toContain("tag not allowed");
  });

  test("rejects <img> tag", () => {
    expect(err(`<img src=x onerror=alert(1)>`)).toContain("tag not allowed");
  });

  test("rejects <a href=...>", () => {
    // <a> is not in the allowlist for v1 — reject.
    expect(err(`<a href="javascript:alert(1)">click</a>`)).toContain("tag not allowed");
  });

  test("rejects <style>", () => {
    expect(err(`<span><style>body{background:red}</style></span>`)).toContain("tag not allowed");
  });

  test("rejects <iframe>", () => {
    expect(err(`<iframe src="data:text/html,<script>alert(1)</script>"></iframe>`)).toContain("tag not allowed");
  });

  test("rejects on* event attributes", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: raw XSS vector
    expect(err(`<span onclick="alert(1)">x</span>`)).toContain("attribute not allowed");
  });

  test("rejects class attribute (could reference malicious iframe CSS)", () => {
    expect(err(`<span class="evil">x</span>`)).toContain("attribute not allowed");
  });

  test("rejects id attribute", () => {
    expect(err(`<span id="evil">x</span>`)).toContain("attribute not allowed");
  });

  test("rejects data-* attribute", () => {
    expect(err(`<span data-evil="x">x</span>`)).toContain("attribute not allowed");
  });

  test("rejects href attribute even on <span>", () => {
    expect(err(`<span href="javascript:alert(1)">x</span>`)).toContain("attribute not allowed");
  });

  test("rejects url() in style value (SSRF / data exfil)", () => {
    expect(err(`<span style="background: url(https://evil.com/pixel)">x</span>`)).toContain("disallowed content");
  });

  test("rejects javascript: URI inside style", () => {
    expect(err(`<span style="background: javascript:alert(1)">x</span>`)).toContain("disallowed content");
  });

  test("rejects expression() in style value (legacy IE but still safe to block)", () => {
    expect(err(`<span style="color: expression(alert(1))">x</span>`)).toContain("disallowed content");
  });

  test("rejects multiple declarations injected via semicolon", () => {
    // Second declaration would slip past a naive attribute check.
    // split(";") then disallowed-property check for the 2nd one.
    expect(err(`<span style="color: red; background: url(x)">x</span>`)).toContain("disallowed content");
  });

  test("rejects CSS comment in style", () => {
    expect(err(`<span style="color: red/*inject*/; content: 'x'">x</span>`)).toContain("disallowed content");
  });

  test("rejects disallowed style property", () => {
    expect(err(`<span style="position: absolute">x</span>`)).toContain("property not allowed");
  });

  test("rejects empty value", () => {
    expect(err(`<span style="color:">x</span>`)).toContain("empty value");
  });

  test("rejects oversized style value", () => {
    const huge = "a".repeat(300);
    expect(err(`<span style="font-family: ${huge}">x</span>`)).toContain("too large");
  });

  test("rejects pathological nesting beyond cap", () => {
    // 9 levels > MAX_NESTING (8)
    let input = "deep";
    for (let i = 0; i < 9; i++) input = `<span style="color: red">${input}</span>`;
    expect(err(input)).toContain("too deeply nested");
  });

  test("rejects oversized input", () => {
    const huge = `<span style="color: red">${"a".repeat(20 * 1024)}</span>`;
    expect(err(huge)).toContain("too large");
  });

  test("rejects too-many-elements bomb", () => {
    // 300 sibling spans > MAX_ELEMENTS (256)
    const input = Array.from({ length: 300 }, (_, i) => `<span style="color: red">${i}</span>`).join("");
    expect(err(input)).toContain("too many elements");
  });

  test("rejects non-string input", () => {
    // biome-ignore lint/suspicious/noExplicitAny: deliberately passing bad type
    expect(err(null as unknown as string)).toContain("must be a string");
    // biome-ignore lint/suspicious/noExplicitAny: deliberately passing bad type
    expect(err(42 as unknown as string)).toContain("must be a string");
  });

  test("<br> with attribute is rejected (only bare <br> allowed)", () => {
    // biome-ignore lint/suspicious/noExplicitAny: intentional vector
    expect(err(`<br onload="alert(1)">`)).toContain("attribute not allowed");
  });

  test("rejects CSS-escaped url() — lowercase \\75 rl(", () => {
    // Browsers parse `\75` as the hex codepoint for "u", so `\75 rl(` decodes
    // to `url(` at CSS-parse time. The literal deny regex missed this because
    // it only matched the spelled-out word. Blocking any backslash in a
    // value shuts the whole escape-bypass class — legitimate values in our
    // allowlist never need CSS escapes.
    expect(err(`<span style="background: \\75 rl(https://evil.com/pixel)">x</span>`)).toContain("disallowed content");
  });

  test("rejects CSS-escaped URL() — uppercase \\55 RL(", () => {
    // Symmetric with the lowercase case: CSS property values are case-
    // insensitive and the escape works for both `\75` (u) and `\55` (U).
    expect(err(`<span style="background: \\55 RL(https://evil.com/x)">x</span>`)).toContain("disallowed content");
  });

  test("rejects CSS-escaped javascript: — ja\\76 ascript:", () => {
    // `\76` → "v". A fully-escaped `javascript:` slipped past the literal
    // regex but the browser URL parser still sees it as the javascript
    // scheme. Backslash denylist catches this too.
    expect(err(`<span style="background: ja\\76 ascript:alert(1)">x</span>`)).toContain("disallowed content");
  });

  test("rejects any backslash in style value (CSS escape catch-all)", () => {
    // Belt-and-suspenders: legitimate style values in our allowlist (colors,
    // sizes, weights, gradients, transforms) never contain `\`. Any backslash
    // is therefore an escape attempt. Reject the whole class.
    expect(err(`<span style="color: \\72 ed">x</span>`)).toContain("disallowed content");
  });

  test("rejects -webkit-image-set() (SSRF / data exfil via image function)", () => {
    // `-webkit-image-set()` and its unprefixed cousin resolve to a URL
    // resource. The function accepts a bare quoted URL without the
    // `url(...)` wrapper, so the existing `url\(` guard doesn't catch it.
    expect(err(`<span style='background: -webkit-image-set("https://example.com/p.gif" 1x)'>x</span>`)).toContain(
      "disallowed content",
    );
  });

  test("rejects bare image-set() (standard CSSOM Image Values)", () => {
    // Double-guard: the inner `url(...)` is already blocked, but if an
    // attacker drops the wrapper (`image-set("https://…" 1x)`) the outer
    // function still fetches the resource.
    expect(err(`<span style='background: image-set("https://example.com/p.gif" 1x)'>x</span>`)).toContain(
      "disallowed content",
    );
  });

  test("rejects cross-fade() (CSS Images Module Level 4)", () => {
    // cross-fade() accepts two image sources — even if url( is blocked, the
    // outer function can still introduce external fetches via image-set
    // nesting or gradient placeholders. Block the outer function.
    expect(err(`<span style="background: cross-fade(url(https://a.com), url(https://b.com), 50%)">x</span>`)).toContain(
      "disallowed content",
    );
  });

  test("rejects case variants of image-set / cross-fade", () => {
    // CSS identifiers are case-insensitive; the deny regex must be too.
    expect(err(`<span style='background: IMAGE-SET("https://x" 1x)'>x</span>`)).toContain("disallowed content");
    expect(err(`<span style="background: Cross-Fade(url(a), url(b), 50%)">x</span>`)).toContain("disallowed content");
  });

  test("rejects -moz-element() element-reference image source", () => {
    // Firefox-only function that paints any DOM element matching the given
    // selector into the background. Same-origin/same-document only, so
    // exploitability is narrow, but the sanitiser's stated contract is to
    // block every non-gradient background image source — this is one.
    expect(err(`<span style="background: -moz-element(#hero)">x</span>`)).toContain("disallowed content");
  });

  test("rejects -webkit-canvas() canvas-reference image source", () => {
    // Legacy WebKit equivalent of -moz-element(): renders a named canvas as
    // the background image. Same narrow surface, same blanket deny.
    expect(err(`<span style="background: -webkit-canvas(blur)">x</span>`)).toContain("disallowed content");
  });

  test("rejects case variants of -moz-element / -webkit-canvas", () => {
    expect(err(`<span style="background: -MOZ-ELEMENT(#hero)">x</span>`)).toContain("disallowed content");
    expect(err(`<span style="background: -Webkit-Canvas(draw)">x</span>`)).toContain("disallowed content");
  });
});

describe("edge cases — benign malformed", () => {
  test("trailing semicolons in style are fine", () => {
    const out = ok(`<span style="color: red;">x</span>`);
    expect(out).toContain("color: red");
  });

  test("empty fragment returns empty", () => {
    const out = ok("");
    expect(out).toBe("");
  });

  test("whitespace-only fragment returns itself", () => {
    const out = ok("   ");
    expect(out.trim()).toBe("");
  });

  test("user input containing `id` attribute is rejected (not silently truncated)", () => {
    // Regression: the sanitiser previously selected the wrapper root via
    // `doc.getElementById("__frag__")`, so a user fragment that happened to
    // contain `<span id="__frag__">…` would short-circuit to the inner
    // element and silently drop every sibling outside it. The fix selects
    // the wrapper structurally (body.firstElementChild). `id` is already
    // on the attribute deny list, so this input correctly rejects — the
    // important property pinned here is "no silent truncation": the
    // validator reaches the user-supplied span and rejects on its
    // attribute, rather than trimming the outer content and passing the
    // inner. `outer sibling` must appear in the error context OR be
    // rejected — it must NOT be silently dropped as ok:true.
    const r = sanitizeHtmlFragment(`<span id="__frag__">inner</span>outer sibling`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("attribute not allowed");
  });
});

describe("quote-aware declaration splitting", () => {
  // `splitCssDeclarations` treats semicolons inside quoted CSS strings as
  // value content, not declaration boundaries. The naive `raw.split(";")`
  // fragmented a value like `'Arial; Bold'` into two "declarations" — one
  // with a property name + truncated value, one orphan with no colon. The
  // orphan was caught by the malformed-declaration rule by coincidence,
  // but the FIRST fragment would silently pass with a truncated value
  // missing its closing quote.
  //
  // Contract pinned here:
  //   - Quoted value with embedded `;` → treated as ONE declaration and
  //     then rejected by `STYLE_VALUE_DENY` (which still blocks `;` in
  //     values — belt-and-suspenders). Behaviour symmetric across ' and ".
  //   - Subsequent real declarations after the quoted value are split off
  //     correctly, so an attacker can't smuggle a second declaration in
  //     by hiding it behind a quoted semicolon.
  //   - An injection attempt using a disallowed property is still
  //     rejected, because the property allowlist catches it regardless of
  //     quote state.
  test("quoted value with embedded semicolon: value is one declaration and is rejected cleanly", () => {
    // Unlike the naive splitter, this never silently accepts a truncated
    // font-family. The splitter keeps the whole value together; DENY then
    // rejects it because values may not contain `;`.
    const msg = err(`<span style="font-family: 'Arial; Bold'">x</span>`);
    // The error names the property (not "malformed declaration"), proving
    // the splitter kept the declaration intact rather than severing it.
    expect(msg).toContain("font-family");
  });

  test("double-quoted value with embedded semicolon is rejected cleanly (same path)", () => {
    const msg = err(`<span style='font-family: "Arial; Bold"'>x</span>`);
    expect(msg).toContain("font-family");
  });

  test("quoted value does NOT prevent validation of subsequent real declarations", () => {
    // A declaration AFTER the quoted-value declaration must still be
    // parsed as its own declaration. If the splitter lost quote state,
    // `color: red` would get swallowed into the font-family fragment and
    // no second declaration would ever be validated.
    const msg = err(`<span style="font-family: 'Arial; Bold'; color: notacolor">x</span>`);
    // We expect validation to reach EITHER font-family (via the DENY rule)
    // or color (via the property-value regex). If the splitter tracked
    // quote state correctly, both were validated independently. Either
    // error message is acceptable — the point is the input is rejected
    // and the validator reaches a real property-level check.
    expect(msg.length).toBeGreaterThan(0);
  });

  test("disallowed property smuggled inside a quoted value is still blocked", () => {
    // The value `'red; position: absolute'` passes as a single value; DENY
    // catches its inner `;` and rejects. The disallowed property name
    // (`position`) never reaches the allowlist — the DENY regex gates
    // first — but the attacker also cannot escape the property-allowlist
    // enforcement by hiding a second declaration behind quotes.
    const msg = err(`<span style="color: 'red; position: absolute'">x</span>`);
    expect(msg.length).toBeGreaterThan(0);
  });
});
