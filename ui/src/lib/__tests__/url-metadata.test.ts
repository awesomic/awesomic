import { describe, expect, it } from "bun:test";
import { extractDomain, guessFaviconUrl, looksLikeHttpUrl, secureFaviconUrl, splitBareHttpUrls } from "../url-metadata";

describe("extractDomain", () => {
  it("returns bare hostname", () => {
    expect(extractDomain("https://pinterest.com/pin/123")).toBe("pinterest.com");
  });

  it("strips leading www.", () => {
    expect(extractDomain("https://www.figma.com/file/abc")).toBe("figma.com");
    // URL normalisation lowercases hostnames — "WWW." loses case before we see it.
    expect(extractDomain("https://WWW.Linear.app/team")).toBe("linear.app");
  });

  it("keeps subdomains other than www", () => {
    expect(extractDomain("https://docs.google.com/x")).toBe("docs.google.com");
    expect(extractDomain("https://api.github.com/repos")).toBe("api.github.com");
  });

  it("returns the raw string when parsing fails", () => {
    expect(extractDomain("not a url")).toBe("not a url");
    expect(extractDomain("")).toBe("");
  });
});

describe("guessFaviconUrl", () => {
  it("points at /favicon.ico on the origin", () => {
    expect(guessFaviconUrl("https://pinterest.com/pin/123")).toBe("https://pinterest.com/favicon.ico");
  });

  it("preserves port + protocol", () => {
    expect(guessFaviconUrl("http://localhost:3000/foo")).toBe("http://localhost:3000/favicon.ico");
  });

  it("returns null for unparseable input", () => {
    expect(guessFaviconUrl("invalid")).toBeNull();
  });
});

describe("looksLikeHttpUrl", () => {
  it("accepts http + https", () => {
    expect(looksLikeHttpUrl("http://example.com")).toBe(true);
    expect(looksLikeHttpUrl("https://example.com/deep/path")).toBe(true);
  });

  it("rejects non-http protocols", () => {
    expect(looksLikeHttpUrl("ftp://example.com")).toBe(false);
    expect(looksLikeHttpUrl("file:///etc/passwd")).toBe(false);
    expect(looksLikeHttpUrl("javascript:alert(1)")).toBe(false);
  });

  it("rejects plain text", () => {
    expect(looksLikeHttpUrl("hello world")).toBe(false);
    expect(looksLikeHttpUrl("")).toBe(false);
  });

  it("tolerates surrounding whitespace", () => {
    expect(looksLikeHttpUrl("   https://ok.com   ")).toBe(true);
  });
});

describe("secureFaviconUrl", () => {
  it("routes public https favicons through the resolver", () => {
    expect(secureFaviconUrl("https://stripe.com/pricing")).toBe(
      "https://www.google.com/s2/favicons?domain_url=https%3A%2F%2Fstripe.com&sz=64",
    );
    expect(secureFaviconUrl("  https://www.figma.com/community ")).toBe(
      "https://www.google.com/s2/favicons?domain_url=https%3A%2F%2Fwww.figma.com&sz=64",
    );
    expect(secureFaviconUrl("http://intranet.local/docs")).toBeNull();
    expect(secureFaviconUrl("javascript:alert(1)")).toBeNull();
    expect(secureFaviconUrl("not a url")).toBeNull();
  });

  it("refuses hosts the reader's browser must not be pointed at without a click", () => {
    for (const url of [
      "https://localhost/admin",
      "https://localhost:8443/",
      "https://127.0.0.1/",
      "https://10.0.0.7/status",
      "https://[::1]/",
      "https://[fd00::1]/",
      "https://intranet/wiki",
      "https://router.local/",
      "https://vault.internal/ui",
      "https://ci.corp/jobs",
      "https://api.example.com:8443/",
      "https://user:pw@example.com/",
      "https://example.com./",
    ]) {
      expect(secureFaviconUrl(url), url).toBeNull();
    }
    expect(secureFaviconUrl("https://sb-50j5g7s4xdzy.vercel.run/ui-kit.html")).toBe(
      "https://www.google.com/s2/favicons?domain_url=https%3A%2F%2Fsb-50j5g7s4xdzy.vercel.run&sz=64",
    );
  });

  it("never points the reader's browser at wildcard DNS hosts that can resolve privately", () => {
    for (const host of ["127.0.0.1.nip.io", "169.254.169.254.sslip.io"]) {
      const favicon = secureFaviconUrl(`https://${host}/page`);
      expect(favicon).not.toBeNull();
      expect(new URL(favicon ?? "").hostname).toBe("www.google.com");
      expect(favicon).toContain(encodeURIComponent(`https://${host}`));
    }
  });
});

describe("splitBareHttpUrls", () => {
  it("splits text around bare http(s) urls and keeps trailing punctuation as text", () => {
    expect(splitBareHttpUrls("Open https://stripe.com/pricing, then http://example.org.")).toEqual([
      { kind: "text", text: "Open " },
      { kind: "url", text: "https://stripe.com/pricing" },
      { kind: "text", text: ", then " },
      { kind: "url", text: "http://example.org" },
      { kind: "text", text: "." },
    ]);
  });

  it("returns the whole text as one segment when there is no url", () => {
    expect(splitBareHttpUrls("no links here")).toEqual([{ kind: "text", text: "no links here" }]);
    expect(splitBareHttpUrls("")).toEqual([]);
  });

  it("does not treat a bare scheme or a scheme without host as a url", () => {
    expect(splitBareHttpUrls("see https:// for details")).toEqual([{ kind: "text", text: "see https:// for details" }]);
  });

  it("keeps balanced parentheses in URLs and leaves wrapping punctuation as text", () => {
    expect(splitBareHttpUrls("See (https://en.wikipedia.org/wiki/Function_(mathematics)).")).toEqual([
      { kind: "text", text: "See (" },
      { kind: "url", text: "https://en.wikipedia.org/wiki/Function_(mathematics)" },
      { kind: "text", text: ")." },
    ]);
  });
});
