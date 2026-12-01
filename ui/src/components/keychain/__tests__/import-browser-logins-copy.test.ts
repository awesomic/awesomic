import { describe, expect, test } from "bun:test";
// Radix picks its layout-effect hook when first imported, so the shared DOM goes in before the
// sheet (and its dialog) load; otherwise the sibling sheet suites in this process never render.
import "./keychain-test-dom";

const { importedLine, skippedLine } = await import("../ImportBrowserLoginsSheet");

describe("cookie file import copy", () => {
  test("counts logins (one per site) and cookies", () => {
    expect(importedLine({ logins: [{}, {}] as never, importedCookies: 42 })).toBe("Imported 2 logins (42 cookies)");
    expect(importedLine({ logins: [{}] as never, importedCookies: 1 })).toBe("Imported 1 login (1 cookie)");
  });

  test("names what was left out, or nothing", () => {
    expect(skippedLine({ googleSkipped: 0, expiredSkipped: 0 })).toBeNull();
    expect(skippedLine({ googleSkipped: 1, expiredSkipped: 3 })).toBe("Skipped 1 Google cookie and 3 expired cookies.");
  });
});
