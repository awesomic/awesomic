import { describe, expect, test } from "bun:test";
import { listOlderVersionDigests } from "../drive-mirror-files-store.ts";

// An owed copy replaces a Drive file only when it is one of the same row's
// earlier saves: later save wins, never an older owed copy over a newer save.
function poolWith(versions: Array<{ id: string; version_number: number; digest: string | null }>) {
  return { query: async () => ({ rows: versions }) } as never;
}

describe("listOlderVersionDigests", () => {
  const versions = [
    { id: "v1", version_number: 1, digest: "aaa" },
    { id: "v2", version_number: 2, digest: "bbb" },
    { id: "v3", version_number: 3, digest: "ccc" },
  ];

  test("lists only versions saved strictly before the owed one", async () => {
    expect([...(await listOlderVersionDigests(poolWith(versions), "f", "v2"))]).toEqual(["aaa"]);
  });

  test("a newer save already on the Drive is never a replace target for an older owed copy", async () => {
    const older = await listOlderVersionDigests(poolWith(versions), "f", "v2");
    expect(older.has("ccc")).toBe(false);
    expect(older.has("bbb")).toBe(false);
  });

  test("an unknown or missing owed version replaces nothing", async () => {
    expect((await listOlderVersionDigests(poolWith(versions), "f", "v9")).size).toBe(0);
    expect((await listOlderVersionDigests(poolWith(versions), "f", null)).size).toBe(0);
  });
});
