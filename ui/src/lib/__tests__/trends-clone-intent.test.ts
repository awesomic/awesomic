import { beforeEach, describe, expect, mock, test } from "bun:test";
// biome-ignore lint/style/noRestrictedImports: bun test resolves this unit test's helpers via relative paths.
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

// biome-ignore lint/style/noRestrictedImports: mock target needs the real module under bun test.
const storageKeysMod = await import("../storage-keys");
mock.module("@/lib/storage-keys", () => storageKeysMod);

const { STORAGE_KEYS } = storageKeysMod;
const { stashCloneIntent, consumeCloneIntent, peekCloneIntent } = await import("../trends-clone-intent");

describe("trends clone intent (one-shot + TTL)", () => {
  beforeEach(() => {
    installStoragePolyfills();
  });

  test("stash then consume returns the itemId once", () => {
    stashCloneIntent({ id: "item-1", title: "Meridian" });
    expect(consumeCloneIntent()).toBe("item-1");
    expect(consumeCloneIntent()).toBeNull();
  });

  test("peek names the project without clearing it, so the sign-up page can show it and the resume still runs", () => {
    stashCloneIntent({ id: "item-1", title: "Meridian" });
    expect(peekCloneIntent()).toEqual({ itemId: "item-1", title: "Meridian" });
    expect(peekCloneIntent()).toEqual({ itemId: "item-1", title: "Meridian" });
    expect(consumeCloneIntent()).toBe("item-1");
    expect(peekCloneIntent()).toBeNull();
  });

  test("an intent stashed without a title still resumes, and peeks with no title", () => {
    stashCloneIntent({ id: "item-2" });
    expect(peekCloneIntent()).toEqual({ itemId: "item-2", title: null });
    expect(consumeCloneIntent()).toBe("item-2");
  });

  test("an expired intent does not peek", () => {
    localStorage.setItem(
      STORAGE_KEYS.trendsCloneIntent,
      JSON.stringify({ itemId: "item-old", expiresAt: Date.now() - 1000 }),
    );
    expect(peekCloneIntent()).toBeNull();
  });

  test("returns null when nothing was stashed", () => {
    expect(consumeCloneIntent()).toBeNull();
  });

  test("expired intent is ignored", () => {
    localStorage.setItem(
      STORAGE_KEYS.trendsCloneIntent,
      JSON.stringify({ itemId: "item-old", expiresAt: Date.now() - 1000 }),
    );
    expect(consumeCloneIntent()).toBeNull();
  });

  test("malformed intent is ignored and cleared", () => {
    localStorage.setItem(STORAGE_KEYS.trendsCloneIntent, "not-json");
    expect(consumeCloneIntent()).toBeNull();
    expect(localStorage.getItem(STORAGE_KEYS.trendsCloneIntent)).toBeNull();
  });
});
