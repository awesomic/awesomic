import { describe, expect, test } from "bun:test";
import { linkedTextTokens, linkHrefFromInput, linkMarkdown, safeLinkHref } from "./linked-plain-text";

describe("safeLinkHref", () => {
  test("admits http, https and mailto addresses", () => {
    expect(safeLinkHref("https://example.com/brief")).toBe("https://example.com/brief");
    expect(safeLinkHref("  http://example.com  ")).toBe("http://example.com/");
    expect(safeLinkHref("mailto:hi@example.com")).toBe("mailto:hi@example.com");
  });

  test("refuses every other scheme, relative addresses and empty hosts", () => {
    for (const raw of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "data:text/html,<b>x</b>",
      "tel:+123",
      "ftp://example.com",
      "/settings",
      "example.com",
      "https://",
      "mailto:",
      "",
    ]) {
      expect(safeLinkHref(raw)).toBeNull();
    }
  });
});

describe("linkMarkdown", () => {
  test("writes [label](url), or the bare address without a distinct label", () => {
    expect(linkMarkdown("Brand guide", "https://x.com/a")).toBe("[Brand guide](https://x.com/a)");
    expect(linkMarkdown("", "https://x.com/a")).toBe("https://x.com/a");
    expect(linkMarkdown("https://x.com/a", "https://x.com/a")).toBe("https://x.com/a");
  });

  test("an address the bare form would cut short keeps the bracket form and reads back whole", () => {
    for (const href of [
      "https://example.com/O'Brien",
      "https://example.com/a)",
      "https://example.com/end.",
      "https://example.com/?filter[status]=open",
      "https://[::1]/guide",
      "https://example.com/a[b).",
    ]) {
      const written = linkMarkdown("", href);
      const tokens = linkedTextTokens(written);
      expect(tokens).toHaveLength(1);
      expect(tokens[0]).toMatchObject({ kind: "link" });
      expect(new URL((tokens[0] as { href: string }).href).href).toBe(new URL(href.replace(")", "%29")).href);
    }
  });

  test("keeps the result parseable when the label or address has brackets or spaces", () => {
    const written = linkMarkdown("Logo [v2]\nfinal", "https://x.com/a_(b)");
    expect(written).toBe("[Logo v2 final](https://x.com/a_%28b%29)");
    expect(linkedTextTokens(written)).toEqual([
      { kind: "link", label: "Logo v2 final", href: "https://x.com/a_%28b%29" },
    ]);
  });
});

describe("linkedTextTokens", () => {
  test("turns [label](url) into a link with that label", () => {
    expect(linkedTextTokens("See [the brief](https://x.com/b) please")).toEqual([
      { kind: "text", text: "See " },
      { kind: "link", label: "the brief", href: "https://x.com/b" },
      { kind: "text", text: " please" },
    ]);
  });

  test("turns bare addresses into links and leaves sentence punctuation outside", () => {
    expect(linkedTextTokens("Files: https://x.com/f. Mail mailto:a@b.co, thanks")).toEqual([
      { kind: "text", text: "Files: " },
      { kind: "link", label: "https://x.com/f", href: "https://x.com/f" },
      { kind: "text", text: ". Mail " },
      { kind: "link", label: "mailto:a@b.co", href: "mailto:a@b.co" },
      { kind: "text", text: ", thanks" },
    ]);
  });

  test("keeps a closing parenthesis that belongs to the address, drops one that wraps it", () => {
    expect(linkedTextTokens("(https://en.wikipedia.org/wiki/A_(b))")).toEqual([
      { kind: "text", text: "(" },
      { kind: "link", label: "https://en.wikipedia.org/wiki/A_(b)", href: "https://en.wikipedia.org/wiki/A_(b)" },
      { kind: "text", text: ")" },
    ]);
  });

  test("leaves unsafe schemes and malformed markdown as plain text", () => {
    expect(linkedTextTokens("[x](javascript:alert(1)) and [y](data:text/html,1)")).toEqual([
      { kind: "text", text: "[x](javascript:alert(1)) and [y](data:text/html,1)" },
    ]);
    expect(linkedTextTokens("[x](https://)")).toEqual([{ kind: "text", text: "[x](https://)" }]);
    expect(linkedTextTokens("call tel:+1234")).toEqual([{ kind: "text", text: "call tel:+1234" }]);
  });

  test("a bare address keeps the brackets it opens and closes", () => {
    expect(linkedTextTokens("Open https://example.com/?filter[status]=open now")).toEqual([
      { kind: "text", text: "Open " },
      {
        kind: "link",
        label: "https://example.com/?filter[status]=open",
        href: "https://example.com/?filter[status]=open",
      },
      { kind: "text", text: " now" },
    ]);
    expect(linkedTextTokens("https://[::1]/guide")).toEqual([
      { kind: "link", label: "https://[::1]/guide", href: "https://[::1]/guide" },
    ]);
  });

  test("adjacent links both stay links", () => {
    const links = (text: string) => linkedTextTokens(text).filter((token) => token.kind === "link");
    expect(links("[https://a.com/x][https://b.com/y]")).toEqual([
      { kind: "link", label: "https://a.com/x", href: "https://a.com/x" },
      { kind: "link", label: "https://b.com/y", href: "https://b.com/y" },
    ]);
    for (const text of [
      "https://a.com/brief[docs](https://b.com)",
      "https://a.com[docs](https://b.com)",
      "(https://a.com)[docs](https://b.com)",
    ]) {
      expect(links(text).map((link) => (link as { href: string }).href)).toEqual([
        text.includes("brief") ? "https://a.com/brief" : "https://a.com/",
        "https://b.com/",
      ]);
    }
    expect(links("[see https://a.com/x](javascript:alert(1))[docs](https://b.com/y)")).toEqual([
      { kind: "link", label: "https://a.com/x", href: "https://a.com/x" },
      { kind: "link", label: "docs", href: "https://b.com/y" },
    ]);
  });

  test("an address in markdown keeps balanced parentheses", () => {
    expect(linkedTextTokens("[w](https://en.wikipedia.org/wiki/A_(b))")).toEqual([
      { kind: "link", label: "w", href: "https://en.wikipedia.org/wiki/A_(b)" },
    ]);
  });

  test("a safe address in a label never becomes the href of an unsafe markdown link", () => {
    expect(linkedTextTokens("[see https://a.com/x](javascript:alert(1))")).toEqual([
      { kind: "text", text: "[see " },
      { kind: "link", label: "https://a.com/x", href: "https://a.com/x" },
      { kind: "text", text: "](javascript:alert(1))" },
    ]);
  });

  test("hostile input stays linear: long runs of brackets or parentheses parse quickly", () => {
    const started = performance.now();
    linkedTextTokens(`https://x.com/${")".repeat(32_000)}`);
    linkedTextTokens("[".repeat(32_000));
    linkedTextTokens("[a".repeat(16_000));
    linkedTextTokens(`[x](https://x.com/${"(".repeat(32_000)}`);
    linkedTextTokens(`https://x.com/${"[".repeat(32_000)}`);
    linkedTextTokens(`https://x.com/${"]".repeat(32_000)}`);
    linkedTextTokens("https://a.com/x]".repeat(2_000));
    linkedTextTokens(`https://x.com/[${"a".repeat(32_000)}`);
    expect(performance.now() - started).toBeLessThan(500);
  });

  test("plain text and the * and _ of ordinary chat stay untouched", () => {
    expect(linkedTextTokens("a *b* _c_\nd")).toEqual([{ kind: "text", text: "a *b* _c_\nd" }]);
    expect(linkedTextTokens("")).toEqual([]);
  });
});

describe("linkHrefFromInput", () => {
  test("reads a typed address without a scheme as https", () => {
    expect(linkHrefFromInput(" example.com/brief ")).toBe("https://example.com/brief");
    expect(linkHrefFromInput("mailto:hi@example.com")).toBe("mailto:hi@example.com");
  });

  test("reads a typed email as an email link and an address with a port as a web address", () => {
    expect(linkHrefFromInput("bob@acme.com")).toBe("mailto:bob@acme.com");
    expect(linkHrefFromInput("acme.com:8080/x")).toBe("https://acme.com:8080/x");
    expect(linkHrefFromInput("localhost:3000")).toBe("https://localhost:3000/");
    expect(linkHrefFromInput("mailto:24support@acme.com")).toBe("mailto:24support@acme.com");
  });

  test("refuses empty input and any scheme outside the allowlist instead of prefixing it", () => {
    for (const raw of ["", "   ", "javascript:alert(1)", "data:text/html,1", "tel:+1", "https://"]) {
      expect(linkHrefFromInput(raw)).toBeNull();
    }
  });
});
