import { describe, expect, setSystemTime, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  assertProjectionPaths,
  DEFAULT_WORKSPACE_ROLLOUT_LIMITS,
  loadWorkspaceProjectFilesProjection,
  sha256,
  type WorkspaceProjectProjectionEntry,
} from "../workspace-project-files-projection.ts";

/** Convenience for tests that only care about entries, not the skipped list. */
async function loadEntries(
  ...args: Parameters<typeof loadWorkspaceProjectFilesProjection>
): Promise<WorkspaceProjectProjectionEntry[]> {
  return (await loadWorkspaceProjectFilesProjection(...args)).entries;
}

const PROJECT_ID = "00000000-0000-4000-8000-000000000001";

describe("workspace project Files projection", () => {
  test("materializes empty folders, nested exact paths, zero bytes, and shared entry bounds", async () => {
    const bytes = new Map([["zero", Buffer.alloc(0)]]);
    const pool = projectionPool(
      [folder("f1", null, "Docs"), folder("f2", "f1", "Empty")],
      [file("p1", "f1", "blank.txt", "zero", 0, sha256(Buffer.alloc(0)))],
    );
    const entries = await loadEntries(pool, memoryStorage(bytes), PROJECT_ID);
    expect(entries.map((entry) => [entry.entryKind, entry.destinationRelativePath])).toEqual([
      ["directory", "Docs"],
      ["directory", "Docs/Empty"],
      ["file", "Docs/blank.txt"],
    ]);
    expect(entries.find((entry) => entry.entryKind === "file")?.sizeBytes).toBe(0);

    await expect(
      loadWorkspaceProjectFilesProjection(pool, memoryStorage(bytes), PROJECT_ID, {
        ...DEFAULT_WORKSPACE_ROLLOUT_LIMITS,
        maxEntries: 2,
      }),
    ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_ENTRY_COUNT_EXCEEDED");
  });

  test("fails closed on exact duplicates and file-directory prefix conflicts", () => {
    expect(() => assertProjectionPaths([directory("same"), directory("same")])).toThrow(
      "PROJECT_WORKSPACE_ROLLOUT_DUPLICATE_DESTINATION",
    );
    expect(() => assertProjectionPaths([fileEntry("path"), fileEntry("path/child")])).toThrow(
      "PROJECT_WORKSPACE_ROLLOUT_PATH_TYPE_COLLISION",
    );
    expect(() => assertProjectionPaths([directory("Readme"), fileEntry("README/body")])).toThrow(
      "PROJECT_WORKSPACE_ROLLOUT_CASE_COLLISION",
    );
  });

  test("checks a 5,000-folder chain in one pass, and still catches conflicts in any entry order", () => {
    // Re-walking every prefix from the root was cubic: this chain took about 138 s.
    const chain: WorkspaceProjectProjectionEntry[] = [];
    let path = "d";
    for (let depth = 0; depth < 5_000; depth++, path += "/d") chain.push(directory(path));
    chain.push(fileEntry(`${path}/leaf.txt`));
    const started = performance.now();
    expect(() => assertProjectionPaths(chain.reverse())).not.toThrow();
    expect(performance.now() - started).toBeLessThan(3_000);

    expect(() => assertProjectionPaths([fileEntry("x/y"), directory("x")])).not.toThrow();
    expect(() => assertProjectionPaths([fileEntry("x/y"), fileEntry("x")])).toThrow(
      "PROJECT_WORKSPACE_ROLLOUT_PATH_TYPE_COLLISION",
    );
    expect(() => assertProjectionPaths([fileEntry("a/b/c"), directory("A")])).toThrow(
      "PROJECT_WORKSPACE_ROLLOUT_CASE_COLLISION",
    );
    expect(() => assertProjectionPaths([fileEntry("a/b/c"), fileEntry("a/B/d")])).toThrow(
      "PROJECT_WORKSPACE_ROLLOUT_CASE_COLLISION",
    );
  });

  test("bounds delayed storage calls", async () => {
    const slowStorage = memoryStorage(new Map([["slow", Buffer.from("x")]]), 100);
    const startedAt = Date.now();
    await expect(
      loadWorkspaceProjectFilesProjection(
        projectionPool([], [file("p1", null, "slow.txt", "slow", 1, sha256("x"))]),
        slowStorage,
        PROJECT_ID,
        { ...DEFAULT_WORKSPACE_ROLLOUT_LIMITS, maxTraversalMs: 15 },
      ),
    ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_TRAVERSAL_TIME_EXCEEDED");
    expect(Date.now() - startedAt).toBeLessThan(80);
  });

  test("never retains file bytes: the file entry carries only a source descriptor", async () => {
    const bytes = new Map([["one", Buffer.from("12")]]);
    const entries = await loadEntries(
      projectionPool([], [file("p1", null, "one.txt", "one", 2, sha256("12"))]),
      memoryStorage(bytes),
      PROJECT_ID,
    );
    const fileEntry = entries.find((entry) => entry.entryKind === "file");
    expect(fileEntry).toBeDefined();
    expect(fileEntry && "bytes" in fileEntry).toBe(false);
    expect(fileEntry?.entryKind === "file" ? fileEntry.source : undefined).toEqual({
      kind: "stored",
      storagePath: "one",
    });
  });

  test("a project exceeding the old 64 MiB aggregate projection ceiling still projects successfully", async () => {
    const big = Buffer.alloc(80 * 1024 * 1024, 7);
    const entries = await loadEntries(
      projectionPool([], [file("p1", null, "big.bin", "big", big.byteLength, sha256(big))]),
      memoryStorage(new Map([["big", big]])),
      PROJECT_ID,
    );
    const fileEntry = entries.find((entry) => entry.entryKind === "file");
    expect(fileEntry?.entryKind === "file" ? fileEntry.sizeBytes : undefined).toBe(big.byteLength);
    expect(fileEntry?.entryKind === "file" ? fileEntry.sha256 : undefined).toBe(sha256(big));
  });

  test("fails closed on unsafe, orphaned, cyclic, foreign, and deleted folder graphs", async () => {
    const storage = memoryStorage(new Map());
    const cases: Array<[string, object[], object[], Partial<typeof DEFAULT_WORKSPACE_ROLLOUT_LIMITS>, string]> = [
      ["unsafe", [], [linkFile("p1", null, "../bad")], {}, "UNSAFE_PATH"],
      ["orphan", [], [linkFile("p1", "missing", "file")], {}, "ORPHAN_FOLDER"],
      ["cycle", [folder("f1", "f2", "one"), folder("f2", "f1", "two")], [], {}, "FOLDER_CYCLE"],
      [
        "foreign",
        [{ ...folder("f1", null, "foreign"), project_id: "00000000-0000-4000-8000-000000000099" }],
        [linkFile("p1", "f1", "file")],
        {},
        "CROSS_PROJECT_FOLDER",
      ],
      [
        "deleted",
        [{ ...folder("f1", null, "gone"), deleted_at: new Date() }],
        [linkFile("p1", "f1", "file")],
        {},
        "DELETED_FOLDER",
      ],
      [
        "cycle above a live chain",
        [folder("f1", "f3", "one"), folder("f2", "f1", "two"), folder("f3", "f2", "three"), folder("f4", "f3", "four")],
        [linkFile("p1", "f4", "file")],
        {},
        "FOLDER_CYCLE",
      ],
    ];
    for (const [label, folders, files, overrides, code] of cases) {
      await expect(
        loadWorkspaceProjectFilesProjection(projectionPool(folders, files), storage, PROJECT_ID, {
          ...DEFAULT_WORKSPACE_ROLLOUT_LIMITS,
          ...overrides,
        }),
        label,
      ).rejects.toThrow(`PROJECT_WORKSPACE_ROLLOUT_${code}`);
    }
  });

  test("enforces traversal steps and storage size/hash/file/total byte authority", async () => {
    const one = Buffer.from("1");
    const two = Buffer.from("22");
    const storage = memoryStorage(
      new Map([
        ["one", one],
        ["two", two],
      ]),
    );
    await expect(
      loadWorkspaceProjectFilesProjection(projectionPool([folder("f1", null, "one")], []), storage, PROJECT_ID, {
        ...DEFAULT_WORKSPACE_ROLLOUT_LIMITS,
        maxTraversalSteps: 1,
      }),
    ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_TRAVERSAL_STEPS_EXCEEDED");
    await expect(
      loadWorkspaceProjectFilesProjection(
        projectionPool([], [file("p1", null, "bad-size", "one", 2, sha256(one))]),
        storage,
        PROJECT_ID,
      ),
    ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_STORAGE_SIZE_MISMATCH");
    await expect(
      loadWorkspaceProjectFilesProjection(
        projectionPool([], [file("p1", null, "bad-hash", "one", 1, sha256("wrong"))]),
        storage,
        PROJECT_ID,
      ),
    ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_STORAGE_HASH_MISMATCH");
    await expect(
      loadWorkspaceProjectFilesProjection(
        projectionPool([], [file("p1", null, "too-large", "two", 2, sha256(two))]),
        storage,
        PROJECT_ID,
        { ...DEFAULT_WORKSPACE_ROLLOUT_LIMITS, maxFileBytes: 1 },
      ),
    ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_FILE_BYTES_EXCEEDED");
    await expect(
      loadWorkspaceProjectFilesProjection(
        projectionPool(
          [],
          [file("p1", null, "one", "one", 1, sha256(one)), file("p2", null, "two", "two", 2, sha256(two))],
        ),
        storage,
        PROJECT_ID,
        { ...DEFAULT_WORKSPACE_ROLLOUT_LIMITS, maxTotalBytes: 2 },
      ),
    ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_TOTAL_BYTES_EXCEEDED");
  });

  test("streams the object and rejects a short read whose head size still matched", async () => {
    // head reports the declared size, but the stream delivers fewer bytes: the
    // post-stream length check must still fire on the streamed total.
    const storage = streamingStorage({
      truncated: { head: { size: 4, etag: sha256(Buffer.from("1234")) }, chunks: [Buffer.from("12")] },
    });
    await expect(
      loadWorkspaceProjectFilesProjection(
        projectionPool([], [file("p1", null, "truncated.bin", "truncated", 4, sha256(Buffer.from("1234")))]),
        storage,
        PROJECT_ID,
      ),
    ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_STORAGE_SIZE_MISMATCH");
  });

  test("streams the object and rejects bytes whose digest diverges from the checksum", async () => {
    // head.etag matches the declared checksum, but the streamed bytes hash to
    // something else: only the post-stream digest check catches this.
    const declared = sha256(Buffer.from("expected"));
    const storage = streamingStorage({
      forged: { head: { size: 5, etag: declared }, chunks: [Buffer.from("fraud")] },
    });
    await expect(
      loadWorkspaceProjectFilesProjection(
        projectionPool([], [file("p1", null, "forged.bin", "forged", 5, declared)]),
        storage,
        PROJECT_ID,
      ),
    ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_STORAGE_HASH_MISMATCH");
  });

  test("cancels the reader when a multi-chunk stream overflows the per-file ceiling", async () => {
    // Extra chunks past the ceiling keep the stream open at the moment of
    // cancellation, so the reader cancel is observed rather than racing a
    // self-close.
    const storage = streamingStorage({
      overflow: {
        head: { size: 2, etag: sha256(Buffer.from("12")) },
        chunks: [Buffer.from("1"), Buffer.from("2"), Buffer.from("3"), Buffer.from("4"), Buffer.from("5")],
      },
    });
    await expect(
      loadWorkspaceProjectFilesProjection(
        projectionPool([], [file("p1", null, "overflow.bin", "overflow", 2, sha256(Buffer.from("12")))]),
        storage,
        PROJECT_ID,
        { ...DEFAULT_WORKSPACE_ROLLOUT_LIMITS, maxFileBytes: 2 },
      ),
    ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_FILE_BYTES_EXCEEDED");
    expect(storage.cancelledKeys()).toContain("overflow");
  });

  test("cancels an in-flight stream read once the traversal deadline elapses", async () => {
    // The first chunk blocks far longer than the traversal deadline, so the
    // deadline wins the race while the stream read is still in flight and the
    // reader is cancelled.
    const storage = streamingStorage({
      slow: {
        head: { size: 2, etag: sha256(Buffer.from("12")) },
        chunks: [Buffer.from("1"), Buffer.from("2")],
        chunkDelayMs: 1_000,
      },
    });
    await withFrozenClock(() =>
      expect(
        loadWorkspaceProjectFilesProjection(
          projectionPool([], [file("p1", null, "slow.bin", "slow", 2, sha256(Buffer.from("12")))]),
          storage,
          PROJECT_ID,
          { ...DEFAULT_WORKSPACE_ROLLOUT_LIMITS, maxTraversalMs: 20 },
        ),
      ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_TRAVERSAL_TIME_EXCEEDED"),
    );
    expect(storage.cancelledKeys()).toContain("slow");
  });

  test("derives the directory chain a slash-bearing file name implies", async () => {
    const rootRelative = await loadEntries(
      projectionPool([], [linkFile("p1", null, "remotion/src/Demo.tsx")]),
      memoryStorage(new Map()),
      PROJECT_ID,
    );
    expect(rootRelative.map((entry) => [entry.entryKind, entry.destinationRelativePath])).toEqual([
      ["directory", "remotion"],
      ["directory", "remotion/src"],
      ["file", "remotion/src/Demo.tsx"],
    ]);
    expect(rootRelative[0]?.sourceKind).toBe("project_folder");
    expect(rootRelative[0]?.sourceId).toBe("p1");

    const underFolder = await loadEntries(
      projectionPool([folder("f1", null, "assets")], [linkFile("p1", "f1", "images/hero.png")]),
      memoryStorage(new Map()),
      PROJECT_ID,
    );
    expect(underFolder.map((entry) => entry.destinationRelativePath)).toEqual([
      "assets",
      "assets/images",
      "assets/images/hero.png",
    ]);
  });

  test("shares one directory entry across real folders and derived paths", async () => {
    const mixed = await loadEntries(
      projectionPool(
        [folder("f1", null, "images")],
        [
          linkFile("p1", "f1", "kept.png"),
          linkFile("p2", null, "images/derived.png"),
          linkFile("p3", null, "images/second.png"),
        ],
      ),
      memoryStorage(new Map()),
      PROJECT_ID,
    );
    expect(mixed.map((entry) => [entry.entryKind, entry.destinationRelativePath])).toEqual([
      ["directory", "images"],
      ["file", "images/derived.png"],
      ["file", "images/kept.png"],
      ["file", "images/second.png"],
    ]);
    expect(mixed[0]?.sourceKind).toBe("project_folder");
  });

  test("holds derived path segments to the same safety, depth, and entry bounds", async () => {
    const storage = memoryStorage(new Map());
    const unsafe: Array<[string, string]> = [
      ["traversal", "images/../etc/passwd"],
      ["empty segment", "images//hero.png"],
      ["trailing separator", "images/"],
      ["backslash", "images/hero\\evil.png"],
      ["current directory", "images/./hero.png"],
    ];
    for (const [label, name] of unsafe) {
      await expect(
        loadWorkspaceProjectFilesProjection(projectionPool([], [linkFile("p1", null, name)]), storage, PROJECT_ID),
        label,
      ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_UNSAFE_PATH");
    }
    await expect(
      loadWorkspaceProjectFilesProjection(
        projectionPool([], [linkFile("p1", null, "one/two/three.txt")]),
        storage,
        PROJECT_ID,
        { ...DEFAULT_WORKSPACE_ROLLOUT_LIMITS, maxEntries: 2 },
      ),
    ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_ENTRY_COUNT_EXCEEDED");
  });

  test("still blocks a derived directory that collides with a file", async () => {
    await expect(
      loadWorkspaceProjectFilesProjection(
        projectionPool([], [linkFile("p1", null, "report"), linkFile("p2", null, "report/page.html")]),
        memoryStorage(new Map()),
        PROJECT_ID,
      ),
    ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_PATH_TYPE_COLLISION");
  });

  test("allows the same leaf name in distinct folders but rejects normalized Unicode/case collisions", async () => {
    const distinct = await loadEntries(
      projectionPool(
        [folder("f1", null, "one"), folder("f2", null, "two")],
        [linkFile("p1", "f1", "same"), linkFile("p2", "f2", "same")],
      ),
      memoryStorage(new Map()),
      PROJECT_ID,
    );
    expect(
      distinct.filter((entry) => entry.entryKind === "file").map((entry) => entry.destinationRelativePath),
    ).toEqual(["one/same", "two/same"]);
    await expect(
      loadWorkspaceProjectFilesProjection(
        projectionPool([], [linkFile("p1", null, "É.txt"), linkFile("p2", null, "e\u0301.TXT")]),
        memoryStorage(new Map()),
        PROJECT_ID,
      ),
    ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_CASE_COLLISION");
  });

  test("skips an unreadable row instead of aborting the whole project, and reports it", async () => {
    const good = Buffer.from("hello");
    const storage = memoryStorage(new Map([["present", good]]));
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        return {
          rows: sql.includes("FROM project_folders")
            ? []
            : [
                file("missing-object", null, "gone.txt", "absent", 5, sha256(good)),
                file("p2", null, "a.txt", "present", 5, sha256(good)),
                file("p3", null, "b.txt", "present", 5, sha256(good)),
                file("p4", null, "c.txt", "present", 5, sha256(good)),
              ],
        };
      },
    } as unknown as Pick<PgPool, "query">;

    const { entries, skipped } = await loadWorkspaceProjectFilesProjection(pool, storage, PROJECT_ID);

    expect(entries.map((entry) => entry.destinationRelativePath)).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(skipped).toEqual([
      { sourceId: "missing-object", sourceRelativePath: "gone.txt", reason: "STORAGE_OBJECT_MISSING" },
    ]);
    // The row itself is never mutated: the projection issues read-only SELECTs only.
    expect(queries.every((sql) => /^\s*SELECT/i.test(sql))).toBe(true);
  });

  test("skips invalid-size and missing-storage-path rows and reports each reason", async () => {
    const storage = memoryStorage(new Map());
    const { entries, skipped } = await loadWorkspaceProjectFilesProjection(
      projectionPool(
        [],
        [
          file("bad-size", null, "bad-size.txt", "path", -1, sha256("x")),
          file("no-path", null, "no-path.txt", null as unknown as string, 0, sha256("")),
        ],
      ),
      storage,
      PROJECT_ID,
    );
    expect(entries).toEqual([]);
    expect(skipped).toEqual([
      { sourceId: "bad-size", sourceRelativePath: "bad-size.txt", reason: "INVALID_FILE_SIZE" },
      { sourceId: "no-path", sourceRelativePath: "no-path.txt", reason: "STORAGE_PATH_MISSING" },
    ]);
  });

  test("does not leave an empty derived parent for a directory only a skipped file needed", async () => {
    const { entries, skipped } = await loadWorkspaceProjectFilesProjection(
      projectionPool([], [file("p1", null, "orphaned/only-child.txt", "absent", 3, sha256("abc"))]),
      memoryStorage(new Map()),
      PROJECT_ID,
    );
    expect(entries).toEqual([]);
    expect(skipped).toEqual([
      { sourceId: "p1", sourceRelativePath: "orphaned/only-child.txt", reason: "STORAGE_OBJECT_MISSING" },
    ]);
  });

  test("keeps a derived directory that a surviving sibling still justifies", async () => {
    const good = Buffer.from("ok");
    const { entries, skipped } = await loadWorkspaceProjectFilesProjection(
      projectionPool(
        [],
        [
          file("missing", null, "shared/gone.txt", "absent", 2, sha256(good)),
          file("present", null, "shared/kept.txt", "there", 2, sha256(good)),
        ],
      ),
      memoryStorage(new Map([["there", good]])),
      PROJECT_ID,
    );
    expect(entries.map((entry) => [entry.entryKind, entry.destinationRelativePath])).toEqual([
      ["directory", "shared"],
      ["file", "shared/kept.txt"],
    ]);
    expect(skipped).toEqual([
      { sourceId: "missing", sourceRelativePath: "shared/gone.txt", reason: "STORAGE_OBJECT_MISSING" },
    ]);
  });

  test("skips a row whose object is deleted between head and getStream, and still projects the rest", async () => {
    // The storage sweep can delete an object in the window between the
    // projection's HEAD and its later read. That row is already dead; it must
    // not take the other three rows' whole project down with it.
    const good = Buffer.from("hello");
    const { entries, skipped } = await loadWorkspaceProjectFilesProjection(
      projectionPool(
        [],
        [
          file("swept", null, "swept.txt", "swept", 5, sha256(good)),
          file("p2", null, "a.txt", "present", 5, sha256(good)),
          file("p3", null, "b.txt", "present", 5, sha256(good)),
          file("p4", null, "c.txt", "present", 5, sha256(good)),
        ],
      ),
      raceStorage({
        present: { bytes: good },
        swept: { bytes: good, failGetStreamWith: s3Error("NoSuchKey") },
      }),
      PROJECT_ID,
    );
    expect(entries.map((entry) => entry.destinationRelativePath)).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(skipped).toEqual([{ sourceId: "swept", sourceRelativePath: "swept.txt", reason: "STORAGE_OBJECT_MISSING" }]);
  });

  test("skips a row whose object disappears mid-stream on the first read", async () => {
    // LocalDisk cannot fail any earlier than this: getStream() resolves for a
    // missing path and only the first read() raises ENOENT.
    const good = Buffer.from("hello");
    const { entries, skipped } = await loadWorkspaceProjectFilesProjection(
      projectionPool(
        [],
        [
          file("vanished", null, "vanished.txt", "vanished", 5, sha256(good)),
          file("p2", null, "a.txt", "present", 5, sha256(good)),
        ],
      ),
      raceStorage({
        present: { bytes: good },
        vanished: { bytes: good, failReadWith: enoentError("/srv/files/vanished.bin") },
      }),
      PROJECT_ID,
    );
    expect(entries.map((entry) => entry.destinationRelativePath)).toEqual(["a.txt"]);
    expect(skipped).toEqual([
      { sourceId: "vanished", sourceRelativePath: "vanished.txt", reason: "STORAGE_OBJECT_MISSING" },
    ]);
  });

  test("still aborts on a transient, 5xx, or permission failure at the read boundary", async () => {
    // Skipping any of these would silently drop a file that still exists, and
    // then report the rollout successful. They must keep failing the project.
    const good = Buffer.from("hello");
    const cases: Array<[string, unknown]> = [
      ["5xx at getStream", s3Error("InternalError", 500)],
      ["permission at getStream", s3Error("AccessDenied", 403)],
      ["connection reset at getStream", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
    ];
    for (const [label, failure] of cases) {
      await expect(
        loadWorkspaceProjectFilesProjection(
          projectionPool([], [file("p1", null, "flaky.txt", "flaky", 5, sha256(good))]),
          raceStorage({ flaky: { bytes: good, failGetStreamWith: failure } }),
          PROJECT_ID,
        ),
        label,
      ).rejects.toThrow(/InternalError|AccessDenied|ECONNRESET/);
    }
    for (const [label, failure] of [
      ["5xx mid-read", s3Error("InternalError", 500)],
      ["connection reset mid-read", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
    ] as Array<[string, unknown]>) {
      await expect(
        loadWorkspaceProjectFilesProjection(
          projectionPool([], [file("p1", null, "flaky.txt", "flaky", 5, sha256(good))]),
          raceStorage({ flaky: { bytes: good, failReadWith: failure } }),
          PROJECT_ID,
        ),
        label,
      ).rejects.toThrow(/InternalError|ECONNRESET/);
    }
  });

  test("surfaces TRAVERSAL_TIME_EXCEEDED, not a missing object, when the deadline fires during the read", async () => {
    // The deadline helper's error must never be mistaken for an absent object:
    // a slow object is present, and the rollout should be retried, not skipped.
    const storage = streamingStorage({
      slow: {
        head: { size: 2, etag: sha256(Buffer.from("12")) },
        chunks: [Buffer.from("1"), Buffer.from("2")],
        chunkDelayMs: 1_000,
      },
    });
    await withFrozenClock(() =>
      expect(
        loadWorkspaceProjectFilesProjection(
          projectionPool([], [file("p1", null, "slow.bin", "slow", 2, sha256(Buffer.from("12")))]),
          storage,
          PROJECT_ID,
          { ...DEFAULT_WORKSPACE_ROLLOUT_LIMITS, maxTraversalMs: 20 },
        ),
      ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_TRAVERSAL_TIME_EXCEEDED"),
    );
  });
});

describe("folder depth", () => {
  test("projects a file at any folder depth to its full path", async () => {
    for (const depth of [70, 200]) {
      const folders = Array.from({ length: depth }, (_, index) =>
        folder(`f${index}`, index === 0 ? null : `f${index - 1}`, "d"),
      );
      const projection = await loadWorkspaceProjectFilesProjection(
        projectionPool(folders, [linkFile("p1", `f${depth - 1}`, "file.txt")]),
        memoryStorage(new Map()),
        PROJECT_ID,
        { ...DEFAULT_WORKSPACE_ROLLOUT_LIMITS, maxEntries: depth + 1 },
      );
      const projected = projection.entries.find((entry) => entry.entryKind === "file");
      expect(projected?.destinationRelativePath).toBe(`${Array(depth).fill("d").join("/")}/file.txt`);
    }
  });

  test("walks a chain deeper than the call stack up to the traversal guard instead of overflowing", async () => {
    // A per-level recursion overflows Bun's stack at roughly 28,000 folders.
    // Deepest folder first, so the first resolution walks the whole chain; the
    // step budget covers exactly that walk plus one more row, so the guard is
    // what stops the projection, never a RangeError.
    const depth = 100_000;
    const folders = Array.from({ length: depth }, (_, index) =>
      folder(`f${index}`, index === 0 ? null : `f${index - 1}`, "d"),
    ).reverse();
    await expect(
      loadWorkspaceProjectFilesProjection(projectionPool(folders, []), memoryStorage(new Map()), PROJECT_ID, {
        ...DEFAULT_WORKSPACE_ROLLOUT_LIMITS,
        maxEntries: depth,
        maxTraversalSteps: depth + 2,
      }),
    ).rejects.toThrow("PROJECT_WORKSPACE_ROLLOUT_TRAVERSAL_STEPS_EXCEEDED");
  });
});

/**
 * Freezes `Date.now()` so the traversal deadline can only fire through its
 * timer, i.e. while the stalled stream read is in flight. On a real clock a
 * slow runner trips it earlier (before the stream opens), with nothing to cancel.
 */
async function withFrozenClock(run: () => unknown): Promise<void> {
  setSystemTime(new Date());
  try {
    await run();
  } finally {
    setSystemTime();
  }
}

/** Node `ErrnoException` exactly as Bun raises it reading a missing local file. */
function enoentError(path: string) {
  return Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), {
    code: "ENOENT",
    errno: -2,
    syscall: "open",
    path,
  });
}

/** Bun S3 service error: an `Error` named `S3Error` carrying the service code. */
function s3Error(code: string, status?: number) {
  return Object.assign(new Error(code), { name: "S3Error", code, ...(status ? { status } : {}) });
}

interface RaceStorageObject {
  bytes: Buffer;
  /** Thrown by `getStream()` although `head()` already reported the object. */
  failGetStreamWith?: unknown;
  /** Thrown by the first `read()` although `getStream()` resolved. */
  failReadWith?: unknown;
}

/**
 * Storage whose `head()` always succeeds but whose read path can fail, so the
 * head-to-read window is exercised directly. Models both driver shapes: an
 * object-store that rejects at `getStream()`, and LocalDisk, which resolves
 * `getStream()` for a missing path and only fails on the first `read()`.
 */
function raceStorage(objects: Record<string, RaceStorageObject>): StorageDriver {
  return {
    kind: "local",
    async head(key) {
      const object = objects[key];
      return object
        ? { size: object.bytes.byteLength, etag: sha256(object.bytes), contentType: "application/octet-stream" }
        : null;
    },
    async getStream(key) {
      const object = objects[key];
      if (!object) throw new Error("missing");
      if (object.failGetStreamWith) throw object.failGetStreamWith;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (object.failReadWith) throw object.failReadWith;
          controller.enqueue(object.bytes);
          controller.close();
        },
      });
    },
    async put() {
      throw new Error("unused");
    },
    async delete() {
      throw new Error("unused");
    },
    async copy() {
      throw new Error("unused");
    },
  };
}

function projectionPool(folders: object[], files: object[]) {
  return {
    query: async (sql: string) => ({ rows: sql.includes("FROM project_folders") ? folders : files }),
  } as unknown as Pick<PgPool, "query">;
}

function folder(id: string, parentFolderId: string | null, name: string) {
  return { id, project_id: PROJECT_ID, parent_folder_id: parentFolderId, name, deleted_at: null };
}

function file(
  id: string,
  parentFolderId: string | null,
  name: string,
  storagePath: string,
  sizeBytes: number,
  checksum: string,
) {
  return {
    id,
    project_id: PROJECT_ID,
    parent_folder_id: parentFolderId,
    kind: "file",
    name,
    size_bytes: sizeBytes,
    storage_path: storagePath,
    external_url: null,
    checksum_sha256: checksum,
  };
}

function linkFile(id: string, parentFolderId: string | null, name: string) {
  return {
    id,
    project_id: PROJECT_ID,
    parent_folder_id: parentFolderId,
    kind: "link",
    name,
    size_bytes: null,
    storage_path: null,
    external_url: "https://example.test",
    checksum_sha256: null,
  };
}

function directory(path: string): WorkspaceProjectProjectionEntry {
  return {
    entryKind: "directory",
    sourceKind: "project_folder",
    sourceId: crypto.randomUUID(),
    sourceRelativePath: path,
    destinationRelativePath: path,
    mode: 0o700,
  };
}

function fileEntry(path: string): WorkspaceProjectProjectionEntry {
  return {
    entryKind: "file",
    sourceKind: "project_file",
    sourceId: crypto.randomUUID(),
    sourceRelativePath: path,
    destinationRelativePath: path,
    mode: 0o600,
    source: { kind: "stored", storagePath: "unused" },
    sha256: sha256(Buffer.alloc(0)),
    sizeBytes: 0,
  };
}

function memoryStorage(files: Map<string, Buffer>, delayMs = 0): StorageDriver {
  const delay = async () => {
    if (delayMs > 0) await Bun.sleep(delayMs);
  };
  return {
    kind: "local",
    async head(key) {
      await delay();
      const value = files.get(key);
      return value ? { size: value.byteLength, etag: sha256(value), contentType: "application/octet-stream" } : null;
    },
    async getStream(key) {
      await delay();
      const value = files.get(key);
      if (!value) throw new Error("missing");
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(value);
          controller.close();
        },
      });
    },
    async put() {
      throw new Error("unused");
    },
    async delete() {
      throw new Error("unused");
    },
    async copy() {
      throw new Error("unused");
    },
  };
}

interface StreamingStorageObject {
  head: { size: number; etag: string };
  chunks: Buffer[];
  chunkDelayMs?: number;
}

/**
 * Storage whose `head` and streamed bytes can deliberately diverge, so the
 * projection's post-stream length/digest/overflow/deadline checks are exercised
 * on the real streaming consumer rather than the pre-stream `head` guard.
 * Records which keys had their reader cancelled.
 */
function streamingStorage(objects: Record<string, StreamingStorageObject>): StorageDriver & {
  cancelledKeys(): string[];
} {
  const cancelled = new Set<string>();
  return {
    kind: "local",
    cancelledKeys: () => [...cancelled],
    async head(key) {
      const object = objects[key];
      return object
        ? { size: object.head.size, etag: object.head.etag, contentType: "application/octet-stream" }
        : null;
    },
    async getStream(key) {
      const object = objects[key];
      if (!object) throw new Error("missing");
      let index = 0;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (index >= object.chunks.length) {
            controller.close();
            return;
          }
          if (object.chunkDelayMs) await Bun.sleep(object.chunkDelayMs);
          controller.enqueue(object.chunks[index] as Uint8Array);
          index++;
        },
        cancel() {
          cancelled.add(key);
        },
      });
    },
    async put() {
      throw new Error("unused");
    },
    async delete() {
      throw new Error("unused");
    },
    async copy() {
      throw new Error("unused");
    },
  };
}
