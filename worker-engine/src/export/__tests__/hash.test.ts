/**
 * Tests for hashArtifactDir — the cache-key hash over an artifact directory.
 *
 * Invariants we lock down:
 *   - Deterministic: same bytes on disk → same hash.
 *   - Excludes the `exports/` subdir at the top level so a successful export
 *     does not invalidate its own cache entry.
 *   - Returns null when the dir is missing.
 *   - Detects added files, removed files, and modified bytes (via mtime).
 */

import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hashArtifactDir } from "../hash.ts";

function tempRoot(): string {
  return mkdtempSync(resolve(tmpdir(), "export-hash-test-"));
}

function withTempRoot<T>(body: (root: string) => Promise<T> | T): Promise<T> {
  const root = tempRoot();
  const p = Promise.resolve(body(root));
  return p.finally(() => {
    rmSync(root, { recursive: true, force: true });
  });
}

describe("hashArtifactDir", () => {
  it("returns null when the directory does not exist", async () => {
    const result = await hashArtifactDir(resolve(tmpdir(), "definitely-not-a-real-dir"));
    expect(result).toBeNull();
  });

  it("is deterministic for the same on-disk state", async () => {
    await withTempRoot(async (root) => {
      mkdirSync(join(root, "ui_design"));
      writeFileSync(join(root, "ui_design", "index.html"), "<html></html>");
      const fixedTime = new Date(2024, 0, 1).getTime() / 1000;
      utimesSync(join(root, "ui_design", "index.html"), fixedTime, fixedTime);

      const a = await hashArtifactDir(root);
      const b = await hashArtifactDir(root);
      expect(a).toBe(b);
      expect(typeof a).toBe("string");
      expect(a?.length).toBe(64); // sha256 hex
    });
  });

  it("changes when a file is added", async () => {
    await withTempRoot(async (root) => {
      mkdirSync(join(root, "ui_design"));
      writeFileSync(join(root, "ui_design", "index.html"), "a");
      const before = await hashArtifactDir(root);

      writeFileSync(join(root, "ui_design", "extra.html"), "b");
      const after = await hashArtifactDir(root);

      expect(before).not.toBe(after);
    });
  });

  it("changes when a file is removed", async () => {
    await withTempRoot(async (root) => {
      mkdirSync(join(root, "ui_design"));
      writeFileSync(join(root, "ui_design", "index.html"), "a");
      writeFileSync(join(root, "ui_design", "extra.html"), "b");
      const before = await hashArtifactDir(root);

      rmSync(join(root, "ui_design", "extra.html"));
      const after = await hashArtifactDir(root);

      expect(before).not.toBe(after);
    });
  });

  it("changes when a file's mtime changes (re-render detection)", async () => {
    await withTempRoot(async (root) => {
      mkdirSync(join(root, "ui_design"));
      const path = join(root, "ui_design", "index.html");
      writeFileSync(path, "<html>v1</html>");
      const t1 = new Date(2024, 0, 1).getTime() / 1000;
      utimesSync(path, t1, t1);
      const before = await hashArtifactDir(root);

      const t2 = t1 + 60;
      utimesSync(path, t2, t2);
      const after = await hashArtifactDir(root);

      expect(before).not.toBe(after);
    });
  });

  it("excludes the top-level exports/ subdir from the hash", async () => {
    await withTempRoot(async (root) => {
      mkdirSync(join(root, "ui_design"));
      writeFileSync(join(root, "ui_design", "index.html"), "<html></html>");
      const fixed = new Date(2024, 0, 1).getTime() / 1000;
      utimesSync(join(root, "ui_design", "index.html"), fixed, fixed);

      const beforeExport = await hashArtifactDir(root);

      // Simulate a renderer writing into exports/ — should NOT change the hash.
      mkdirSync(join(root, "exports"));
      writeFileSync(join(root, "exports", "zip.zip"), "fake zip bytes");
      const afterExport = await hashArtifactDir(root);

      expect(afterExport).toBe(beforeExport);
    });
  });

  it("DOES include a nested 'exports' folder deeper in the tree", async () => {
    // Only the top-level exports/ is excluded; a phase that happens to have an
    // 'exports' subfolder of its own is content, not our cache directory.
    await withTempRoot(async (root) => {
      mkdirSync(join(root, "ui_design", "exports"), { recursive: true });
      writeFileSync(join(root, "ui_design", "exports", "thing.txt"), "x");
      const fixed = new Date(2024, 0, 1).getTime() / 1000;
      utimesSync(join(root, "ui_design", "exports", "thing.txt"), fixed, fixed);

      const before = await hashArtifactDir(root);

      writeFileSync(join(root, "ui_design", "exports", "thing.txt"), "y");
      utimesSync(join(root, "ui_design", "exports", "thing.txt"), fixed + 60, fixed + 60);
      const after = await hashArtifactDir(root);

      expect(before).not.toBe(after);
    });
  });
});
