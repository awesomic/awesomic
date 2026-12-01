/**
 * Unit tests for the import-blob path resolver — the load-bearing
 * traversal guard for any code-folder filesystem read.
 *
 * Two surfaces exercised:
 *   - `resolveImportFilePath(importId, relPath)` — production entry, UUID-gated
 *   - `resolveImportFilePathUnder(importsRoot, importId, relPath)` — extractor
 *     entry, UUID gate dropped (caller already trusted) but traversal kept
 */

import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { resolveImportFilePath, resolveImportFilePathUnder } from "../import-paths.ts";

const VALID_ID = "11111111-2222-3333-4444-555555555555";

describe("resolveImportFilePath (UUID-gated)", () => {
  test("happy path returns absolute path under <cwd>/artifacts/_imports/<id>", () => {
    const out = resolveImportFilePath(VALID_ID, "src/index.ts");
    expect(out).toContain(`_imports/${VALID_ID}/src/index.ts`);
    expect(resolve(out)).toBe(out);
  });

  test("rejects non-UUID importId", () => {
    expect(() => resolveImportFilePath("not-a-uuid", "any.txt")).toThrow(/UUID/);
    expect(() => resolveImportFilePath("../etc/passwd", "any.txt")).toThrow(/UUID/);
  });

  test("rejects `..` traversal escaping the import dir", () => {
    expect(() => resolveImportFilePath(VALID_ID, "../../etc/passwd")).toThrow(/escapes/);
    expect(() => resolveImportFilePath(VALID_ID, "../sibling-import/file")).toThrow(/escapes/);
  });

  test("absolute-looking relPath gets neutralised by `join` into a child of the import dir (not an escape)", () => {
    // node's `path.join` strips the leading slash on the second arg when
    // joining; the result lands at <importDir>/etc/passwd which is a
    // benign filename that doesn't exist on disk. Documented here so a
    // future refactor that swaps `join` → `resolve(absPath)` doesn't
    // silently re-introduce the disclosure surface.
    expect(() => resolveImportFilePath(VALID_ID, "/etc/passwd")).not.toThrow();
  });

  test("rejects empty relPath (would resolve to the dir itself)", () => {
    expect(() => resolveImportFilePath(VALID_ID, "")).toThrow(/escapes/);
  });
});

describe("resolveImportFilePathUnder (extractor entry)", () => {
  const root = resolve("/tmp", "test-imports-root");

  test("happy path returns absolute path under <root>/<id>", () => {
    const out = resolveImportFilePathUnder(root, "abc123", "deep/nested/file.tsx");
    expect(out).toBe(join(root, "abc123", "deep/nested/file.tsx"));
  });

  test("accepts non-UUID importId (fixture names, e.g. 'mobile-todo-app')", () => {
    expect(() => resolveImportFilePathUnder(root, "mobile-todo-app", "App.tsx")).not.toThrow();
  });

  test("rejects `..` traversal escaping the import dir", () => {
    expect(() => resolveImportFilePathUnder(root, "abc", "../../../etc/passwd")).toThrow(/escapes/);
  });

  test("rejects sibling-import escape via `..`", () => {
    expect(() => resolveImportFilePathUnder(root, "abc", "../sibling/file")).toThrow(/escapes/);
  });

  test("absolute-looking relPath gets neutralised by `join` into a child of the import dir", () => {
    expect(() => resolveImportFilePathUnder(root, "abc", "/etc/passwd")).not.toThrow();
  });

  test("rejects empty relPath", () => {
    expect(() => resolveImportFilePathUnder(root, "abc", "")).toThrow(/escapes/);
  });
});

describe("IMPORTS_ROOT env override (cwd-bug fix)", () => {
  test("reads process.env.IMPORTS_ROOT when set — for MCP subprocesses spawned with cwd ≠ worker cwd", async () => {
    // Re-import the module fresh against an env-set process so the
    // module-level IMPORTS_ROOT picks up the override. Verifies the bug
    // class fixed for the imports MCP subprocess (sdk-agent.ts:411 set
    // cwd to <runDir>/<phase>; without env, IMPORTS_ROOT pointed at
    // <runDir>/<phase>/artifacts/_imports — a directory that doesn't
    // exist — and every read_import_file silently ENOENTd).
    const original = process.env.IMPORTS_ROOT;
    process.env.IMPORTS_ROOT = "/tmp/explicit-imports-root";
    try {
      // Bun caches module imports; dynamically import via a query string
      // to bypass the cache for this assertion.
      const mod = await import(`../import-paths.ts?cache-bust=${Date.now()}`);
      const out = mod.resolveImportFilePath(VALID_ID, "file.txt");
      expect(out).toBe(`/tmp/explicit-imports-root/${VALID_ID}/file.txt`);
    } finally {
      if (original === undefined) delete process.env.IMPORTS_ROOT;
      else process.env.IMPORTS_ROOT = original;
    }
  });
});
