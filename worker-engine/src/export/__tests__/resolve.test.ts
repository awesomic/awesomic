/**
 * Tests for resolveEntryHtml — F05-aware HTML pick.
 *
 * Invariant: when both `index_committed.html` and `index.html` exist for a
 * phase, the committed file wins. With only `index.html` present, fall back
 * to it. With neither, return null.
 */

import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ARTIFACT_ENTRY_FILES, resolveEntryHtml } from "../resolve.ts";

function withTempRoot(body: (root: string) => void): void {
  const root = mkdtempSync(resolve(tmpdir(), "export-resolve-test-"));
  try {
    body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("resolveEntryHtml", () => {
  it("returns null when the phase directory has neither index file", () => {
    withTempRoot((root) => {
      mkdirSync(join(root, "ui_design"));
      const result = resolveEntryHtml(root, "ui_design");
      expect(result).toBeNull();
    });
  });

  it("returns null when the phase directory does not exist at all", () => {
    withTempRoot((root) => {
      const result = resolveEntryHtml(root, "missing_phase");
      expect(result).toBeNull();
    });
  });

  it("returns index.html when only the original is present", () => {
    withTempRoot((root) => {
      mkdirSync(join(root, "ui_design"));
      writeFileSync(join(root, "ui_design", ARTIFACT_ENTRY_FILES.original), "<html>v0</html>");

      const result = resolveEntryHtml(root, "ui_design");
      expect(result).not.toBeNull();
      expect(result?.isCommitted).toBe(false);
      expect(result?.phase).toBe("ui_design");
      expect(result?.htmlPath).toBe(join(root, "ui_design", ARTIFACT_ENTRY_FILES.original));
    });
  });

  it("prefers index_committed.html when both files exist (F05)", () => {
    withTempRoot((root) => {
      mkdirSync(join(root, "ui_design"));
      writeFileSync(join(root, "ui_design", ARTIFACT_ENTRY_FILES.original), "<html>original</html>");
      writeFileSync(join(root, "ui_design", ARTIFACT_ENTRY_FILES.committed), "<html>committed</html>");

      const result = resolveEntryHtml(root, "ui_design");
      expect(result).not.toBeNull();
      expect(result?.isCommitted).toBe(true);
      expect(result?.htmlPath).toBe(join(root, "ui_design", ARTIFACT_ENTRY_FILES.committed));
    });
  });

  it("returns committed even when original is absent", () => {
    withTempRoot((root) => {
      mkdirSync(join(root, "ui_design"));
      writeFileSync(join(root, "ui_design", ARTIFACT_ENTRY_FILES.committed), "<html>solo</html>");

      const result = resolveEntryHtml(root, "ui_design");
      expect(result?.isCommitted).toBe(true);
    });
  });
});
