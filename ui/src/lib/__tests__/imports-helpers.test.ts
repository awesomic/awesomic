/**
 * imports-helpers — pure unit tests.
 */

import { describe, expect, it } from "bun:test";
import type { ImportRow } from "../../api/imports";
import { formatBytes, summarizeImport, walkDirectoryHandle } from "../imports-helpers";

function makeRow(overrides: Partial<ImportRow> = {}): ImportRow {
  return {
    id: "imp-1",
    taskId: "task-1",
    type: "project",
    label: "Acme website",
    payload: {},
    sizeBytes: 0,
    createdAt: "2026-04-29T00:00:00.000Z",
    ...overrides,
  };
}

describe("formatBytes", () => {
  it("renders 0 as 0 B", () => {
    expect(formatBytes(0)).toBe("0 B");
  });

  it("renders KB / MB / GB at thresholds", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatBytes(1024 * 1024 * 1024)).toBe("1.0 GB");
  });

  it("returns em-dash for invalid input (defence-in-depth on malformed payloads)", () => {
    expect(formatBytes(Number.NaN)).toBe("—");
    expect(formatBytes(-1)).toBe("—");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("—");
  });
});

describe("summarizeImport", () => {
  it("formats a project import as `Project · <label>`", () => {
    expect(summarizeImport(makeRow({ type: "project", label: "Acme website" }))).toBe("Project · Acme website");
  });

  it("formats file_folder with file count + size when known", () => {
    const row = makeRow({
      type: "file_folder",
      label: "src/",
      payload: {
        files: [
          { path: "src/a.ts", size: 100 },
          { path: "src/b.ts", size: 200 },
        ],
      },
      sizeBytes: 300,
    });
    expect(summarizeImport(row)).toBe("Files · 2 files (300 B)");
  });

  it("singularises `1 file`", () => {
    const row = makeRow({
      type: "file_folder",
      label: "src/",
      payload: { files: [{ path: "src/a.ts", size: 100 }] },
      sizeBytes: 100,
    });
    expect(summarizeImport(row)).toBe("Files · 1 file (100 B)");
  });

  it("falls back to `<TYPE> · <label>` for not-yet-shipped types", () => {
    expect(summarizeImport(makeRow({ type: "figma", label: "brand.fig" }))).toBe("Figma · brand.fig");
    expect(summarizeImport(makeRow({ type: "github", label: "acme/website" }))).toBe("GitHub · acme/website");
  });
});

// ────────────────────────────────────────────────────────────────────
// walkDirectoryHandle
// ────────────────────────────────────────────────────────────────────

interface MockFile {
  name: string;
  size: number;
}

interface MockDir {
  name: string;
  entries: Array<MockFile | MockDir>;
}

function isDir(entry: MockFile | MockDir): entry is MockDir {
  return Array.isArray((entry as MockDir).entries);
}

/** Build a minimal `FileSystemDirectoryHandle`-shaped mock for tests. */
function buildHandle(dir: MockDir): FileSystemDirectoryHandle {
  const handle: Record<string, unknown> = {
    kind: "directory",
    name: dir.name,
    values() {
      const entries = dir.entries;
      let i = 0;
      return {
        async next() {
          if (i >= entries.length) return { done: true, value: undefined };
          const entry = entries[i++];
          if (entry === undefined) return { done: true, value: undefined };
          if (isDir(entry)) {
            return { done: false, value: buildHandle(entry) };
          }
          // File handle
          const fileHandle: Record<string, unknown> = {
            kind: "file",
            name: entry.name,
            async getFile() {
              return {
                name: entry.name,
                size: entry.size,
              } as unknown as File;
            },
          };
          return { done: false, value: fileHandle };
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    },
  };
  return handle as unknown as FileSystemDirectoryHandle;
}

describe("walkDirectoryHandle", () => {
  it("collects files with relative paths", async () => {
    const handle = buildHandle({
      name: "root",
      entries: [
        { name: "a.ts", size: 10 },
        {
          name: "src",
          entries: [
            { name: "b.ts", size: 20 },
            { name: "c.ts", size: 30 },
          ],
        },
      ],
    });
    const result = await walkDirectoryHandle(handle);
    expect(result.files.map((f) => f.path).sort()).toEqual(["a.ts", "src/b.ts", "src/c.ts"]);
    expect(result.totalBytes).toBe(60);
    expect(result.truncated).toBe(false);
  });

  it("stops at capBytes and reports truncated", async () => {
    const handle = buildHandle({
      name: "root",
      entries: [
        { name: "a.ts", size: 100 },
        { name: "b.ts", size: 100 },
        { name: "c.ts", size: 100 },
      ],
    });
    const result = await walkDirectoryHandle(handle, { capBytes: 150 });
    // Stops once the next file would push us over the cap.
    expect(result.totalBytes).toBeLessThanOrEqual(150);
    expect(result.truncated).toBe(true);
    expect(result.truncatedReason).toBe("cap_bytes");
  });

  it("stops at maxDepth without infinite descent", async () => {
    // Build a 3-level tree but cap at depth 1.
    const handle = buildHandle({
      name: "root",
      entries: [
        {
          name: "L1",
          entries: [
            {
              name: "L2",
              entries: [{ name: "leaf.ts", size: 10 }],
            },
          ],
        },
      ],
    });
    const result = await walkDirectoryHandle(handle, { maxDepth: 1 });
    expect(result.truncated).toBe(true);
    expect(result.truncatedReason).toBe("max_depth");
    // Files inside L2 are not visited.
    expect(result.files.find((f) => f.path.includes("leaf.ts"))).toBeUndefined();
  });

  it("does not infinitely loop when an entry is visited twice (defence against future symlink leaks)", async () => {
    // Construct a root whose entries include the same file handle twice.
    const sharedFile = { name: "f.ts", size: 5 };
    const handle = buildHandle({
      name: "root",
      entries: [sharedFile, sharedFile],
    });
    const result = await walkDirectoryHandle(handle);
    // Both entries materialise as separate File handles, so we get 2 entries
    // — the visited-set guard is a NO-OP for files (it only short-circuits
    // re-entrant directory descent). The point of this test is the call
    // returns rather than spinning.
    expect(result.files.length).toBe(2);
  });
});
