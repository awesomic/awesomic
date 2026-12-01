import { beforeEach, describe, expect, it } from "bun:test";
import { STORAGE_KEYS } from "../storage-keys";
import { DEFAULT_TRENDS_SORT, readStoredTrendsSort, readTrendsSort, writeTrendsSort } from "../trends-sort-preference";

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

describe("trends-sort-preference", () => {
  beforeEach(() => {
    installMemoryStorage();
  });

  it("defaults to newest when nothing is stored", () => {
    expect(DEFAULT_TRENDS_SORT).toBe("newest");
    expect(readTrendsSort()).toBe("newest");
  });

  it("ignores a choice saved under the old key, when curated was the default", () => {
    globalThis.localStorage?.setItem(STORAGE_KEYS.trendsSortByLegacy, "curated");
    expect(readTrendsSort()).toBe("newest");
  });

  it("round-trips a stored selection across reads (survives refresh)", () => {
    writeTrendsSort("curated");
    expect(globalThis.localStorage?.getItem(STORAGE_KEYS.trendsSortBy)).toBe("curated");
    expect(readTrendsSort()).toBe("curated");

    writeTrendsSort("oldest");
    expect(readTrendsSort()).toBe("oldest");
  });

  it("falls back to the default for an unrecognized stored value", () => {
    globalThis.localStorage?.setItem(STORAGE_KEYS.trendsSortBy, "bogus");
    expect(readTrendsSort()).toBe("newest");
  });

  it("reports no stored choice when nothing, or nothing valid, is stored", () => {
    expect(readStoredTrendsSort()).toBeNull();
    globalThis.localStorage?.setItem(STORAGE_KEYS.trendsSortBy, "bogus");
    expect(readStoredTrendsSort()).toBeNull();
    writeTrendsSort("oldest");
    expect(readStoredTrendsSort()).toBe("oldest");
  });

  it("reports no stored choice when storage access throws", () => {
    Object.defineProperty(globalThis, "localStorage", {
      get() {
        throw new Error("storage disabled");
      },
      configurable: true,
    });
    try {
      expect(readStoredTrendsSort()).toBeNull();
      expect(readTrendsSort()).toBe("newest");
    } finally {
      installMemoryStorage();
    }
  });
});
