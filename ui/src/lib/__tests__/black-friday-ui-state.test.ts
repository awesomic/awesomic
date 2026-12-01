import { beforeEach, describe, expect, test } from "bun:test";
import {
  isBlackFridayKey,
  readBlackFridayFlag,
  resetBlackFridayUiStateForTests,
  setBlackFridayFlag,
} from "../black-friday-ui-state";

class MemoryStorage {
  private data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
  clear(): void {
    this.data.clear();
  }
}

describe("black friday ui state", () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
    resetBlackFridayUiStateForTests();
  });

  test("starts unset, and an unknown person never reads as set", () => {
    expect(readBlackFridayFlag("banner", "u1")).toBe(false);
    setBlackFridayFlag("banner", null);
    expect(readBlackFridayFlag("banner", null)).toBe(false);
  });

  test("the banner and the page-seen choices are separate and per person", () => {
    setBlackFridayFlag("banner", "u1");
    expect(readBlackFridayFlag("banner", "u1")).toBe(true);
    expect(readBlackFridayFlag("pageSeen", "u1")).toBe(false);
    expect(readBlackFridayFlag("banner", "u2")).toBe(false);
    setBlackFridayFlag("pageSeen", "u1");
    expect(readBlackFridayFlag("pageSeen", "u1")).toBe(true);
  });

  test("survives a reload, because it is stored", () => {
    setBlackFridayFlag("pageSeen", "u1");
    resetBlackFridayUiStateForTests();
    expect(readBlackFridayFlag("pageSeen", "u1")).toBe(true);
  });

  test("still holds for the tab when storage refuses the write", () => {
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: () => null,
        setItem: () => {
          throw new Error("quota");
        },
      },
      configurable: true,
    });
    setBlackFridayFlag("banner", "u1");
    expect(readBlackFridayFlag("banner", "u1")).toBe(true);
  });

  test("a storage event for either flag, for any person, is recognised; other keys are not", () => {
    expect(isBlackFridayKey("somic.black_friday.banner_dismissed:u1")).toBe(true);
    expect(isBlackFridayKey("somic.black_friday.page_seen:u2")).toBe(true);
    expect(isBlackFridayKey("somic.other_key:u1")).toBe(false);
  });
});
