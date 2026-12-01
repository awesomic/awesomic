/**
 * Regression cover for the canonical workspace path loader.
 *
 * `project_files.name` holds a workspace-relative path, not a single segment:
 * workspace sync keys files by (project, name), and generated media lands as
 * `images/img-*.png` with no `project_folders` row. Asserting the whole name as
 * one segment rejected every such file and crashed each agent turn with
 * PROJECT_WORKSPACE_ROLLOUT_UNSAFE_PATH (dev, 2026-08-04). Traversal, empty
 * and backslash segments must still never become a path; such a file is left
 * out, so it cannot fail the rest of its project (Production, 2026-10-19).
 */

import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { loadCanonicalProjectFilePaths } from "../canonical-project-file-path.ts";

interface FileRow {
  id: string;
  name: string;
  parent_folder_id: string | null;
  folder_path: string | null;
}

/** Pool double: first query resolves the gate column, second returns file rows. */
function pool(workspaceModelEnabled: boolean, rows: readonly FileRow[]): Pick<PgPool, "query"> {
  let call = 0;
  const result = (values: unknown[]) => ({
    command: "SELECT",
    rowCount: values.length,
    oid: 0,
    fields: [],
    rows: values,
  });
  return {
    query: (async () => {
      call += 1;
      return call === 1 ? result([{ workspace_model_enabled: workspaceModelEnabled }]) : result([...rows]);
    }) as Pick<PgPool, "query">["query"],
  };
}

const PROJECT = "3f41c796-3d60-4d46-be20-7ac3a0b800ae";

describe("loadCanonicalProjectFilePaths", () => {
  test("keeps a slash-bearing generated-media name as its relative path", async () => {
    const rows: FileRow[] = [
      { id: "f1", name: "images/img-mrz60078-l8pl8cfj.jpg", parent_folder_id: null, folder_path: null },
      { id: "f2", name: "index.html", parent_folder_id: null, folder_path: null },
    ];

    const result = await loadCanonicalProjectFilePaths(pool(true, rows), PROJECT, ["f1", "f2"]);

    expect(result.workspaceModelEnabled).toBe(true);
    expect(result.paths.get("f1")).toBe("images/img-mrz60078-l8pl8cfj.jpg");
    expect(result.paths.get("f2")).toBe("index.html");
  });

  test("joins a folder path with a nested name", async () => {
    const rows: FileRow[] = [{ id: "f1", name: "images/hero.png", parent_folder_id: "d1", folder_path: "assets" }];

    const result = await loadCanonicalProjectFilePaths(pool(true, rows), PROJECT, ["f1"]);

    expect(result.paths.get("f1")).toBe("assets/images/hero.png");
  });

  test.each([
    ["parent traversal", "../etc/passwd"],
    ["embedded traversal", "images/../../etc/passwd"],
    ["trailing separator", "images/"],
    ["backslash", "images\\hero.png"],
  ])("never yields %s as a path, and still resolves the other files", async (_label, name) => {
    const rows: FileRow[] = [
      { id: "f1", name, parent_folder_id: null, folder_path: null },
      { id: "f2", name: "index.html", parent_folder_id: null, folder_path: null },
    ];

    const result = await loadCanonicalProjectFilePaths(pool(true, rows), PROJECT, ["f1", "f2"]);

    expect([...result.paths]).toEqual([["f2", "index.html"]]);
  });

  test("a name an agent wrote on the Drive (`invalid\\path.txt`) no longer fails the project's listing", async () => {
    // Production 2026-10-19: this one row failed every turn of its project.
    const rows: FileRow[] = [
      { id: "f1", name: "invalid\\path.txt", parent_folder_id: null, folder_path: null },
      { id: "f2", name: "deck/index.html", parent_folder_id: null, folder_path: null },
    ];

    const result = await loadCanonicalProjectFilePaths(pool(true, rows), PROJECT, ["f1", "f2"]);

    expect(result.paths.has("f1")).toBe(false);
    expect(result.paths.get("f2")).toBe("deck/index.html");
  });

  test("an unsafe folder segment drops that file too", async () => {
    const rows: FileRow[] = [{ id: "f1", name: "hero.png", parent_folder_id: "d1", folder_path: "a\\b" }];

    const result = await loadCanonicalProjectFilePaths(pool(true, rows), PROJECT, ["f1"]);

    expect(result.paths.size).toBe(0);
  });

  test("skips validation entirely when the project is not workspace-native", async () => {
    const rows: FileRow[] = [{ id: "f1", name: "../would-throw", parent_folder_id: null, folder_path: null }];

    const result = await loadCanonicalProjectFilePaths(pool(false, rows), PROJECT, ["f1"]);

    expect(result.workspaceModelEnabled).toBe(false);
    expect(result.paths.size).toBe(0);
  });

  test("fails closed when a file resolves to no canonical path", async () => {
    const rows: FileRow[] = [{ id: "f1", name: "orphan.html", parent_folder_id: "d1", folder_path: null }];

    await expect(loadCanonicalProjectFilePaths(pool(true, rows), PROJECT, ["f1"])).rejects.toThrow(
      "PROJECT_WORKSPACE_CANONICAL_PATH_UNRESOLVED",
    );
  });
});
