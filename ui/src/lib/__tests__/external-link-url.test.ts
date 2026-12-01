import { describe, expect, test } from "bun:test";
import { admitExternalLinkUrl, linkTabPath, linkUrlFromSearch } from "../external-link-url";

describe("external link URL gate", () => {
  test("admits only credential-free HTTP(S)", () => {
    for (const value of ["https://ok.com", "http://ok.com"]) expect(admitExternalLinkUrl(value)).toBeTruthy();
    for (const value of [
      "javascript:alert(1)",
      "data:text/plain,x",
      "file:///tmp/x",
      "https://user:pass@evil.com",
      "https://:pw@evil.com",
      "https://",
      "garbage",
    ])
      expect(admitExternalLinkUrl(value)).toBeNull();
  });

  test("round trips a link tab path", () => {
    const url = "https://ok.com/a?x=1";
    expect(linkUrlFromSearch(new URLSearchParams(linkTabPath(url).slice(6)))).toBe(url);
  });
});
