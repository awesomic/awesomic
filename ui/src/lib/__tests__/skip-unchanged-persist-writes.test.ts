import { describe, expect, test } from "bun:test";
import type { PersistStorage, StorageValue } from "zustand/middleware";
import { skipUnchangedPersistWrites } from "../skip-unchanged-persist-writes";

type CacheState = { tasks: string[]; truncated: boolean };

function recordingStorage() {
  const writes: Array<StorageValue<CacheState>> = [];
  const removals: string[] = [];
  const storage: PersistStorage<CacheState> = {
    getItem: () => null,
    setItem: (_name, value) => {
      writes.push(value);
    },
    removeItem: (name) => {
      removals.push(name);
    },
  };
  return { storage, writes, removals };
}

describe("skipUnchangedPersistWrites", () => {
  test("skips a write whose persisted fields are the same values as the last one", () => {
    const { storage, writes } = recordingStorage();
    const wrapped = skipUnchangedPersistWrites(storage);
    const tasks = ["a", "b"];

    wrapped?.setItem("cache", { state: { tasks, truncated: false }, version: 1 });
    wrapped?.setItem("cache", { state: { tasks, truncated: false }, version: 1 });

    expect(writes).toHaveLength(1);
  });

  test("writes when any persisted field or the version changes", () => {
    const { storage, writes } = recordingStorage();
    const wrapped = skipUnchangedPersistWrites(storage);
    const tasks = ["a"];

    wrapped?.setItem("cache", { state: { tasks, truncated: false }, version: 1 });
    wrapped?.setItem("cache", { state: { tasks: ["a"], truncated: false }, version: 1 });
    wrapped?.setItem("cache", { state: { tasks: ["a"], truncated: true }, version: 1 });
    wrapped?.setItem("cache", { state: { tasks: ["a"], truncated: true }, version: 2 });

    expect(writes).toHaveLength(4);
  });

  test("after a removal the next write always lands, even with the same values", () => {
    const { storage, writes, removals } = recordingStorage();
    const wrapped = skipUnchangedPersistWrites(storage);
    const value = { state: { tasks: ["a"], truncated: false }, version: 1 };

    wrapped?.setItem("cache", value);
    wrapped?.removeItem("cache");
    wrapped?.setItem("cache", value);

    expect(removals).toEqual(["cache"]);
    expect(writes).toHaveLength(2);
  });

  test("passes through an unavailable storage", () => {
    expect(skipUnchangedPersistWrites<CacheState>(undefined)).toBeUndefined();
  });
});
