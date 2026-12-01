import { describe, expect, test } from "bun:test";
import { computeDedupHash, isHtmlFile, normalizeHtmlForDedup } from "../workspace-dedup.ts";

const enc = (s: string) => new TextEncoder().encode(s);

describe("isHtmlFile", () => {
  test("detects by mime and extension", () => {
    expect(isHtmlFile("index.html", "text/html")).toBe(true);
    expect(isHtmlFile("page.HTM", "application/octet-stream")).toBe(true);
    expect(isHtmlFile("index.html", "")).toBe(true);
    expect(isHtmlFile("styles.css", "text/css")).toBe(false);
    expect(isHtmlFile("logo.png", "image/png")).toBe(false);
  });
});

describe("normalizeHtmlForDedup", () => {
  test("differing indentation amounts normalize identically", () => {
    const a = "<html>\n  <body>\n    <div>\n      <p>Hello world</p>\n    </div>\n  </body>\n</html>";
    const b = "<html>\n\t<body>\n\t\t\t<div>\n<p>Hello world</p>\n\t</div>\n</body>\n</html>";
    expect(normalizeHtmlForDedup(a)).toBe(normalizeHtmlForDedup(b));
  });

  test("inline spacing between elements is preserved (never merged away)", () => {
    // Renders "A B" vs "AB" — a real, visible difference that must NOT dedup.
    const spaced = "<html><body><p><span>A</span> <span>B</span></p></body></html>";
    const joined = "<html><body><p><span>A</span><span>B</span></p></body></html>";
    expect(normalizeHtmlForDedup(spaced)).not.toBe(normalizeHtmlForDedup(joined));
  });

  test("comments are ignored", () => {
    const a = "<html><body><!-- build 123 --><p>Hi</p></body></html>";
    const b = "<html><body><!-- build 999 --><p>Hi</p></body></html>";
    const c = "<html><body><p>Hi</p></body></html>";
    expect(normalizeHtmlForDedup(a)).toBe(normalizeHtmlForDedup(b));
    expect(normalizeHtmlForDedup(a)).toBe(normalizeHtmlForDedup(c));
  });

  test("real text change is preserved", () => {
    const a = "<html><body><p>Buy now</p></body></html>";
    const b = "<html><body><p>Buy later</p></body></html>";
    expect(normalizeHtmlForDedup(a)).not.toBe(normalizeHtmlForDedup(b));
  });

  test("attribute value change is preserved", () => {
    const a = `<html><body><a href="/x">Go</a></body></html>`;
    const b = `<html><body><a href="/y">Go</a></body></html>`;
    expect(normalizeHtmlForDedup(a)).not.toBe(normalizeHtmlForDedup(b));
  });

  test("preformatted whitespace is significant", () => {
    const a = "<html><body><pre>line1\n  line2</pre></body></html>";
    const b = "<html><body><pre>line1 line2</pre></body></html>";
    expect(normalizeHtmlForDedup(a)).not.toBe(normalizeHtmlForDedup(b));
  });

  test("attribute values containing '>' are handled safely (no merge)", () => {
    const a = `<html><body><div data-expr="a > b">x</div></body></html>`;
    const b = `<html><body><div data-expr="a < b">x</div></body></html>`;
    expect(normalizeHtmlForDedup(a)).not.toBe(normalizeHtmlForDedup(b));
  });
});

describe("computeDedupHash", () => {
  test("HTML: cosmetic re-emit (indentation amount + comment churn) hashes identically", () => {
    const a = enc("<html><body>\n  <!-- rev 1 -->\n  <h1 class='a'>Hi</h1>\n</body></html>");
    const b = enc("<html><body>\n\t\t<!-- rev 2 -->\n\t\t<h1 class='a'>Hi</h1>\n</body></html>");
    expect(computeDedupHash("index.html", "text/html", a)).toBe(computeDedupHash("index.html", "text/html", b));
  });

  test("HTML: real change hashes differently", () => {
    const a = enc("<html><body><h1>Hi</h1></body></html>");
    const b = enc("<html><body><h1>Bye</h1></body></html>");
    expect(computeDedupHash("index.html", "text/html", a)).not.toBe(computeDedupHash("index.html", "text/html", b));
  });

  test("non-HTML: hashes raw bytes (any byte diff = different)", () => {
    const a = enc("body { color: red }");
    const b = enc("body { color: red } ");
    expect(computeDedupHash("styles.css", "text/css", a)).not.toBe(computeDedupHash("styles.css", "text/css", b));
  });

  test("non-HTML: identical bytes hash identically", () => {
    const a = enc('{"a":1}');
    const b = enc('{"a":1}');
    expect(computeDedupHash("data.json", "application/json", a)).toBe(
      computeDedupHash("data.json", "application/json", b),
    );
  });
});
