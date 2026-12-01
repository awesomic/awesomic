import { describe, expect, test } from "bun:test";
import { PROJECT_FILE_RECENCY_SQL, pickCanonicalRowPerPath, projectFileFormRank } from "../canonical-row-per-path.ts";

const OUT = "folder-out";
const row = (id: string, name: string, parent_folder_id: string | null, path?: string) => ({
  id,
  name,
  parent_folder_id,
  path: path ?? (parent_folder_id === null ? name : `out/${name}`),
});
const pick = (rows: ReturnType<typeof row>[]) =>
  [...pickCanonicalRowPerPath(rows, (entry) => entry.path)].map(([path, chosen]) => [
    path,
    chosen.row.id,
    chosen.shadows.map((shadow) => shadow.id),
  ]);

describe("pickCanonicalRowPerPath", () => {
  test("the folder-form row is the file even when the flat row was updated later", () => {
    // Newest first: a metadata job bumped the stale flat row's updated_at after the rebuild.
    expect(pick([row("placeholder", "out/index.html", null), row("rebuilt", "index.html", OUT)])).toEqual([
      ["out/index.html", "rebuilt", ["placeholder"]],
    ]);
  });

  test("without a folder-form row the whole-path root row wins over other spellings, newest among equals", () => {
    const rows = [
      row("mixed", "sub/index.html", OUT, "out/sub/index.html"),
      row("flat", "out/sub/index.html", null),
      row("mixed-old", "sub/index.html", "other-out", "out/sub/index.html"),
    ];
    expect(pick(rows)).toEqual([["out/sub/index.html", "flat", ["mixed", "mixed-old"]]]);
    expect(pick([rows[0] as ReturnType<typeof row>, rows[2] as ReturnType<typeof row>])).toEqual([
      ["out/sub/index.html", "mixed", ["mixed-old"]],
    ]);
  });

  test("distinct paths each keep their own row, in the order first met; a row with no path is left out", () => {
    const rows = [
      row("css", "site.css", OUT),
      { ...row("unaddressable", "x", null), path: undefined as unknown as string },
      row("page", "index.html", OUT),
    ];
    expect(pick(rows)).toEqual([
      ["out/site.css", "css", []],
      ["out/index.html", "page", []],
    ]);
  });

  test("paths match exactly: a case variant is its own path", () => {
    expect(pick([row("upper", "Out/index.html", null), row("lower", "index.html", OUT)]).map(([path]) => path)).toEqual(
      ["Out/index.html", "out/index.html"],
    );
  });

  test("form ranks and the recency order", () => {
    expect(projectFileFormRank({ name: "index.html", parent_folder_id: OUT })).toBe(0);
    expect(projectFileFormRank({ name: "index.html", parent_folder_id: null })).toBe(0);
    expect(projectFileFormRank({ name: "out/index.html", parent_folder_id: null })).toBe(1);
    expect(projectFileFormRank({ name: "sub/index.html", parent_folder_id: OUT })).toBe(2);
    expect(PROJECT_FILE_RECENCY_SQL).toBe("pf.updated_at DESC, pf.id DESC");
  });
});
