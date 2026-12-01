import { beforeEach, describe, expect, test } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { consumeShareReturn, isSafeInternalReturnPath, stashShareReturn } from "../share-return-intent";
import { STORAGE_KEYS } from "../storage-keys";

installStoragePolyfills();

describe("isSafeInternalReturnPath", () => {
  test("accepts internal absolute paths", () => {
    expect(isSafeInternalReturnPath("/share/agent/abc/preview?file=index.html")).toBe(true);
  });

  test("rejects protocol-relative and external URLs (open-redirect guard)", () => {
    expect(isSafeInternalReturnPath("//evil.com")).toBe(false);
    expect(isSafeInternalReturnPath("/\\evil.com")).toBe(false);
    expect(isSafeInternalReturnPath("https://evil.com")).toBe(false);
    expect(isSafeInternalReturnPath("share/agent/abc")).toBe(false);
  });
});

describe("stashShareReturn / consumeShareReturn", () => {
  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEYS.shareReturnIntent);
  });

  test("round-trips a safe path and consumes one-shot", () => {
    stashShareReturn("/share/agent/abc/preview?file=index.html");
    expect(consumeShareReturn()).toBe("/share/agent/abc/preview?file=index.html");
    expect(consumeShareReturn()).toBeNull();
  });

  test("never stashes an unsafe path", () => {
    stashShareReturn("//evil.com");
    expect(localStorage.getItem(STORAGE_KEYS.shareReturnIntent)).toBeNull();
    expect(consumeShareReturn()).toBeNull();
  });

  test("drops an expired intent", () => {
    localStorage.setItem(
      STORAGE_KEYS.shareReturnIntent,
      JSON.stringify({ path: "/share/agent/abc/preview", expiresAt: Date.now() - 1 }),
    );
    expect(consumeShareReturn()).toBeNull();
  });

  test("drops a tampered path that is no longer internal", () => {
    localStorage.setItem(
      STORAGE_KEYS.shareReturnIntent,
      JSON.stringify({ path: "https://evil.com", expiresAt: Date.now() + 60_000 }),
    );
    expect(consumeShareReturn()).toBeNull();
  });
});
