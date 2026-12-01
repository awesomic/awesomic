import { describe, expect, test } from "bun:test";
import { browseToolPage } from "../browse-tool-page";

const URL = "https://sb-50j5g7s4xdzy.vercel.run/ui-kit.html";
const INPUT = { url: URL, viewport: "desktop" };
const ELIDED_SCREENSHOT = { type: "image", elided: true, mimeType: "image/jpeg", bytes: 44931 };
const TRUNCATION_TAIL = "\n\n[OUTPUT TRUNCATED - exceeded 25000 token limit]";

describe("browseToolPage", () => {
  test("reads the title from a full browse result and keeps the domain", () => {
    const result = [
      ELIDED_SCREENSHOT,
      {
        type: "text",
        text: JSON.stringify({ title: "Awesomic — UI Kit", meta_description: "", html_snippet: "<!DOCTYPE html>" }),
      },
    ];
    expect(browseToolPage("mcp__browser__browse_url", INPUT, result)).toEqual({
      url: URL,
      title: "Awesomic — UI Kit",
      domain: "sb-50j5g7s4xdzy.vercel.run",
      faviconUrl: "https://www.google.com/s2/favicons?domain_url=https%3A%2F%2Fsb-50j5g7s4xdzy.vercel.run&sz=64",
    });
  });

  test("still reads the title when the SDK truncated the JSON", () => {
    const head = `{\n  "title": "Pricing \\u0026 fees \\"2026\\"",\n  "meta_description": "",\n  "html_snippet": "<!DOCTYPE html>${"x".repeat(30_000)}`;
    const result = [ELIDED_SCREENSHOT, { type: "text", text: head }, { type: "text", text: TRUNCATION_TAIL }];
    expect(browseToolPage("browse_url", { url: "https://stripe.com/pricing" }, result)).toEqual({
      url: "https://stripe.com/pricing",
      title: 'Pricing & fees "2026"',
      domain: "stripe.com",
      faviconUrl: "https://www.google.com/s2/favicons?domain_url=https%3A%2F%2Fstripe.com&sz=64",
    });
  });

  test("falls back to the domain when the result has no title", () => {
    const failed = [{ type: "text", text: JSON.stringify({ error: "Navigation timeout" }) }];
    expect(browseToolPage("browse_url", INPUT, failed)?.title).toBe("sb-50j5g7s4xdzy.vercel.run");
    expect(browseToolPage("browse_url", INPUT, failed)?.domain).toBeNull();
    expect(browseToolPage("browse_url", INPUT, "done")?.title).toBe("sb-50j5g7s4xdzy.vercel.run");
    const blank = [{ type: "text", text: '{"title": "   ", "meta_description": ""}' }];
    expect(browseToolPage("browse_url", INPUT, blank)?.title).toBe("sb-50j5g7s4xdzy.vercel.run");
  });

  test("shows the page path while the result is pending", () => {
    expect(browseToolPage("browse_url", { url: "https://www.stripe.com/pricing/" }, undefined)).toEqual({
      url: "https://www.stripe.com/pricing/",
      title: "stripe.com/pricing",
      domain: null,
      faviconUrl: "https://www.google.com/s2/favicons?domain_url=https%3A%2F%2Fwww.stripe.com&sz=64",
    });
    expect(browseToolPage("browse_url", { url: "https://stripe.com" }, undefined)?.title).toBe("stripe.com");
  });

  test("uses the favicon resolver for https only", () => {
    expect(browseToolPage("browse_url", { url: "http://intranet.local/docs" }, undefined)).toEqual({
      url: "http://intranet.local/docs",
      title: "intranet.local/docs",
      domain: null,
      faviconUrl: null,
    });
  });

  test("returns null for non-browse tools and non-http urls", () => {
    expect(browseToolPage("WebFetch", INPUT, undefined)).toBeNull();
    expect(browseToolPage("browse_url", { url: "javascript:alert(1)" }, undefined)).toBeNull();
    expect(browseToolPage("browse_url", { url: "not a url" }, undefined)).toBeNull();
    expect(browseToolPage("browse_url", {}, undefined)).toBeNull();
    expect(browseToolPage("browse_url", "https://stripe.com", undefined)).toBeNull();
  });

  test("bounds a long title and never reads getters", () => {
    let getterCalls = 0;
    const hostile = {};
    Object.defineProperty(hostile, "url", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return URL;
      },
    });
    expect(browseToolPage("browse_url", hostile, undefined)).toBeNull();
    expect(getterCalls).toBe(0);
    const long = [{ type: "text", text: `{"title": "${"t".repeat(1_000)}"}` }];
    expect(browseToolPage("browse_url", INPUT, long)?.title.length).toBeLessThanOrEqual(181);
  });
});
