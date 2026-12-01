import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { classifyByFolderName, isInformativeHeuristic, persistHeuristicForFile } from "../folder-heuristic.ts";

interface FakeQueryHandler {
  match: (sql: string) => boolean;
  rows: unknown[] | ((params: unknown[]) => unknown[]);
}

function makePool(handlers: FakeQueryHandler[]): { pool: PgPool; calls: Array<{ sql: string; params: unknown[] }> } {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      for (const h of handlers) {
        if (h.match(sql)) {
          const rows = typeof h.rows === "function" ? h.rows(params) : h.rows;
          return { rows } as never;
        }
      }
      return { rows: [] } as never;
    },
  } as unknown as PgPool;
  return { pool, calls };
}

test.each([
  ["Logo", "logo", "strict_reuse"],
  ["logos", "logo", "strict_reuse"],
  ["LOGO", "logo", "strict_reuse"],
  ["Fonts", "font", "reusable"],
  ["Font", "font", "reusable"],
  ["Colors", "color_palette", "reusable"],
  ["Colours", "color_palette", "reusable"],
  ["Color", "color_palette", "reusable"],
  ["BG Images", "background_image", "reference_only"],
  ["bg_images", "background_image", "reference_only"],
  ["bg-image", "background_image", "reference_only"],
  ["Backgrounds", "background_image", "reference_only"],
  ["Banners", "banner", "reference_only"],
  ["Graphics", "graphic", "ask_first"],
  ["Presentations", "presentation_pdf", "reference_only"],
  ["Decks", "presentation_pdf", "reference_only"],
  ["Random", "other", "ask_first"],
  ["", "other", "ask_first"],
])("classifyByFolderName(%j) → %s/%s", (input, expectedClass, expectedPolicy) => {
  const result = classifyByFolderName(input);
  expect(result.asset_class).toBe(expectedClass as never);
  expect(result.reuse_policy).toBe(expectedPolicy as never);
});

test("classifyByFolderName accepts null", () => {
  const r = classifyByFolderName(null);
  expect(r.asset_class).toBe("other");
});

test("isInformativeHeuristic only true for non-other classifications", () => {
  expect(isInformativeHeuristic(classifyByFolderName("Logo"))).toBe(true);
  expect(isInformativeHeuristic(classifyByFolderName("Fonts"))).toBe(true);
  expect(isInformativeHeuristic(classifyByFolderName("Random"))).toBe(false);
  expect(isInformativeHeuristic(classifyByFolderName(""))).toBe(false);
});

describe("persistHeuristicForFile", () => {
  const FILE = "ffffffff-ffff-4fff-8fff-ffffffffffff";

  test("parentFolderId null → DELETE existing heuristic row + return null (move to root)", async () => {
    // The move handler in files.ts now calls persistHeuristicForFile
    // for every move, including moves back to root. A prior canonical
    // classification (e.g. file uploaded to Logo/) must be cleaned up
    // when moved out of any folder, otherwise the resolver keeps
    // injecting it as strict_reuse forever.
    const { pool, calls } = makePool([]);
    const result = await persistHeuristicForFile(pool, FILE, null);
    expect(result).toBeNull();
    const deleteCall = calls.find((c) => c.sql.includes("DELETE FROM project_file_semantics"));
    expect(deleteCall).toBeTruthy();
    expect(deleteCall?.sql).toContain("classified_by = 'heuristic'");
    expect(deleteCall?.params).toEqual([FILE]);
  });

  test("Logo folder → upserts strict_reuse heuristic row", async () => {
    const { pool, calls } = makePool([
      { match: (s) => s.includes("FROM project_folders"), rows: [{ name: "Logo" }] },
      {
        match: (s) => s.includes("INSERT INTO project_file_semantics"),
        rows: [
          {
            file_id: FILE,
            asset_class: "logo",
            authority: "strict_reuse",
            reuse_policy: "strict_reuse",
            classified_by: "heuristic",
          },
        ],
      },
    ]);
    const result = await persistHeuristicForFile(pool, FILE, "folder-1");
    expect(result?.asset_class).toBe("logo");
    expect(result?.reuse_policy).toBe("strict_reuse");
    const insertCall = calls.find((c) => c.sql.includes("INSERT INTO project_file_semantics"));
    expect(insertCall).toBeTruthy();
    expect(insertCall?.params).toEqual([FILE, "logo", "strict_reuse", "strict_reuse", "heuristic"]);
  });

  test("non-canonical folder name → no INSERT (skips low-info heuristic)", async () => {
    const { pool, calls } = makePool([
      { match: (s) => s.includes("FROM project_folders"), rows: [{ name: "MyRandomFolder" }] },
    ]);
    const result = await persistHeuristicForFile(pool, FILE, "folder-1");
    expect(result).toBeNull();
    const insertCall = calls.find((c) => c.sql.includes("INSERT INTO project_file_semantics"));
    expect(insertCall).toBeUndefined();
  });

  test("move from canonical → non-canonical → DELETE existing heuristic row (downgrade)", async () => {
    // Repro: file was uploaded to Logo/ (heuristic strict_reuse persisted),
    // then moved to General/. Without the cleanup, the resolver keeps
    // injecting it as a strict-reuse logo into every run.
    const { pool, calls } = makePool([
      { match: (s) => s.includes("FROM project_folders"), rows: [{ name: "General" }] },
    ]);
    const result = await persistHeuristicForFile(pool, FILE, "folder-1");
    expect(result).toBeNull();
    const deleteCall = calls.find((c) => c.sql.includes("DELETE FROM project_file_semantics"));
    expect(deleteCall).toBeTruthy();
    expect(deleteCall?.sql).toContain("classified_by = 'heuristic'");
    expect(deleteCall?.params).toEqual([FILE]);
  });

  test("missing folder row → no INSERT, returns null", async () => {
    const { pool, calls } = makePool([{ match: (s) => s.includes("FROM project_folders"), rows: [] }]);
    const result = await persistHeuristicForFile(pool, FILE, "folder-1");
    expect(result).toBeNull();
    expect(calls.find((c) => c.sql.includes("INSERT INTO project_file_semantics"))).toBeUndefined();
  });

  test("folder lookup throws → swallowed, returns null (best-effort)", async () => {
    const pool = {
      query: async () => {
        throw new Error("connection lost");
      },
    } as unknown as PgPool;
    const result = await persistHeuristicForFile(pool, FILE, "folder-1");
    expect(result).toBeNull();
  });
});
