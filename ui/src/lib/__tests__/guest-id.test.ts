import { beforeEach, describe, expect, it } from "bun:test";
import { getGuestName, getOrCreateGuestId, MAX_GUEST_NAME_LENGTH, setGuestName } from "../guest-id";
import { STORAGE_KEYS } from "../storage-keys";

function installMemoryStorage(): void {
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => {
      map.clear();
    },
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    get length() {
      return map.size;
    },
  } as Storage;
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
}

describe("guest-id", () => {
  beforeEach(() => {
    installMemoryStorage();
  });

  it("generates a guest id once and reuses it", () => {
    const first = getOrCreateGuestId();
    expect(first).toBeTruthy();
    const second = getOrCreateGuestId();
    expect(second).toBe(first);
    expect(globalThis.localStorage?.getItem(STORAGE_KEYS.guestId)).toBe(first);
  });

  it("returns null for a name before one is set", () => {
    expect(getGuestName()).toBeNull();
  });

  it("persists a trimmed name and reads it back", () => {
    setGuestName("  Sam Guest  ");
    expect(getGuestName()).toBe("Sam Guest");
  });

  it("ignores a blank name", () => {
    setGuestName("   ");
    expect(getGuestName()).toBeNull();
  });

  it("caps the stored name length", () => {
    setGuestName("x".repeat(MAX_GUEST_NAME_LENGTH + 50));
    expect(getGuestName()?.length).toBe(MAX_GUEST_NAME_LENGTH);
  });
});
