import { describe, expect, it } from "bun:test";
import { looksLikeHttpUrl } from "../../lib/url-metadata";

/**
 * `useUrlPaste` is a thin DOM listener; the paste-validation gate it
 * depends on is the public `looksLikeHttpUrl`, covered by its own suite.
 * This file adds the paste-flow-specific edges: trimmed leading /
 * trailing whitespace is accepted, and well-known non-URL text (emails,
 * shell-escape markers) is rejected.
 */

describe("url paste gate (via looksLikeHttpUrl)", () => {
  it("accepts pasted URL surrounded by whitespace (common from browser copy)", () => {
    expect(looksLikeHttpUrl("\n\thttps://pinterest.com/pin/123\n")).toBe(true);
  });

  it("rejects email addresses", () => {
    expect(looksLikeHttpUrl("user@example.com")).toBe(false);
  });

  it("rejects bare hostnames (require scheme)", () => {
    expect(looksLikeHttpUrl("pinterest.com/pin/123")).toBe(false);
  });

  it("rejects shell-ish junk text", () => {
    expect(looksLikeHttpUrl("git push --force origin main")).toBe(false);
  });
});
