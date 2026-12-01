import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { resolveProjectFilePath, resolveProjectFilePaths, resolveProjectFolderPath } from "../project-file-path.ts";

const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const FOLDER_ID = "33333333-3333-4333-8333-333333333333";
const NESTED_FOLDER_ID = "44444444-4444-4444-8444-444444444444";

function folderPathPool(rows: Array<{ id: string; path: string }>): PgPool {
  const query = async (sql: string) => {
    if (sql.includes("WITH RECURSIVE folder_paths")) return { rows };
    throw new Error(`unexpected query: ${sql}`);
  };
  return { query } as unknown as PgPool;
}

describe("resolveProjectFilePath", () => {
  test("prefers the live folder chain over a stale metadata.source_path stamp", () => {
    // The folder was renamed old-images -> images after the stamp was written.
    // The chain is current by construction, the stamp is not, so the chain wins.
    const path = resolveProjectFilePath(
      { name: "hero.png", parent_folder_id: FOLDER_ID, metadata: { source_path: "old-images/hero.png" } },
      new Map([[FOLDER_ID, "images"]]),
    );
    expect(path).toBe("images/hero.png");
  });

  test("uses metadata.source_path only when the row has no folder row", () => {
    const path = resolveProjectFilePath(
      { name: "hero.png", parent_folder_id: null, metadata: { source_path: "images/hero.png" } },
      new Map([[FOLDER_ID, "images"]]),
    );
    expect(path).toBe("images/hero.png");
  });

  test("resolves a nested row without source_path via the folder chain", () => {
    const path = resolveProjectFilePath(
      { name: "hero.png", parent_folder_id: FOLDER_ID, metadata: {} },
      new Map([[FOLDER_ID, "images"]]),
    );
    expect(path).toBe("images/hero.png");
  });

  test("resolves a legacy slashed row unchanged", () => {
    const path = resolveProjectFilePath({ name: "images/hero.png", parent_folder_id: null, metadata: {} }, new Map());
    expect(path).toBe("images/hero.png");
  });

  test("resolves a root row unchanged", () => {
    const path = resolveProjectFilePath({ name: "index.html", parent_folder_id: null, metadata: {} }, new Map());
    expect(path).toBe("index.html");
  });

  test("falls back to bare name when the folder chain is unresolved", () => {
    const path = resolveProjectFilePath({ name: "hero.png", parent_folder_id: FOLDER_ID, metadata: {} }, new Map());
    expect(path).toBe("hero.png");
  });

  test("falls back to the stamp when the folder row is gone (deleted folder)", () => {
    const path = resolveProjectFilePath(
      { name: "hero.png", parent_folder_id: FOLDER_ID, metadata: { source_path: "images/hero.png" } },
      new Map(),
    );
    expect(path).toBe("images/hero.png");
  });
});

describe("resolveProjectFilePaths", () => {
  test("batches folder lookups and resolves each row by precedence", async () => {
    const pool = folderPathPool([
      { id: FOLDER_ID, path: "images" },
      { id: NESTED_FOLDER_ID, path: "images/icons" },
    ]);
    const paths = await resolveProjectFilePaths(pool, PROJECT_ID, [
      { id: "file-1", name: "hero.png", parent_folder_id: FOLDER_ID, metadata: {} },
      { id: "file-2", name: "star.svg", parent_folder_id: NESTED_FOLDER_ID, metadata: {} },
      { id: "file-3", name: "legacy/asset.css", parent_folder_id: null, metadata: {} },
      { id: "file-4", name: "banner.png", parent_folder_id: FOLDER_ID, metadata: { source_path: "stale/banner.png" } },
      { id: "file-5", name: "logo.svg", parent_folder_id: null, metadata: { source_path: "brand/logo.svg" } },
    ]);
    expect(paths.get("file-1")).toBe("images/hero.png");
    expect(paths.get("file-2")).toBe("images/icons/star.svg");
    expect(paths.get("file-3")).toBe("legacy/asset.css");
    // Folder chain wins over the stale stamp.
    expect(paths.get("file-4")).toBe("images/banner.png");
    // No folder row, so the stamp is the best available answer.
    expect(paths.get("file-5")).toBe("brand/logo.svg");
  });

  test("skips the folder query entirely when no row has a parent folder", async () => {
    const pool: PgPool = {
      query: async () => {
        throw new Error("should not query folders when nothing is nested");
      },
    } as unknown as PgPool;
    const paths = await resolveProjectFilePaths(pool, PROJECT_ID, [
      { id: "file-1", name: "root.html", parent_folder_id: null, metadata: {} },
    ]);
    expect(paths.get("file-1")).toBe("root.html");
  });
});

describe("resolveProjectFolderPath", () => {
  test("resolves a single folder's path for write paths stamping metadata before insert", async () => {
    const pool = folderPathPool([{ id: FOLDER_ID, path: "images" }]);
    await expect(resolveProjectFolderPath(pool, PROJECT_ID, FOLDER_ID)).resolves.toBe("images");
  });

  test("returns null when the folder cannot be resolved", async () => {
    const pool = folderPathPool([]);
    await expect(resolveProjectFolderPath(pool, PROJECT_ID, FOLDER_ID)).resolves.toBeNull();
  });
});
