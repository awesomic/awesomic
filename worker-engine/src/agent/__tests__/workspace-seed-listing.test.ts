import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { listProjectFileSeedPages } from "../workspace-seed-listing.ts";

const PROJECT = "5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a";

/** One workspace-model project's live rows, each named by its whole path. */
function seedPool(names: readonly string[]): Pick<PgPool, "query"> {
  const rows = names.map((name, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    kind: "upload",
    name,
    mime_type: "text/plain",
    size_bytes: 1,
    storage_path: `files/${index}`,
    external_url: null,
    purpose: null,
    metadata: null,
    checksum_sha256: null,
    seed_cursor_at: "2026-10-19 20:58:00+00",
  }));
  return {
    query: (async (sql: string, params: unknown[] = []) => {
      if (sql.includes("workspace_model_enabled FROM projects")) return { rows: [{ workspace_model_enabled: true }] };
      if (sql.includes("WITH RECURSIVE requested")) {
        const ids = params[1] as string[];
        return {
          rows: rows
            .filter((row) => ids.includes(row.id))
            .map((row) => ({ id: row.id, name: row.name, parent_folder_id: null, folder_path: null })),
        };
      }
      if (sql.includes("FROM project_files pf")) return { rows };
      return { rows: [] };
    }) as unknown as Pick<PgPool, "query">["query"],
  };
}

describe("project file seed listing", () => {
  test("a file whose name no project path can carry is left out; the turn still seeds the rest", async () => {
    // Production 2026-10-19: `invalid\path.txt` failed every turn of its project.
    const seeded: string[] = [];
    for await (const page of listProjectFileSeedPages(seedPool(["invalid\\path.txt", "index.html"]), {
      projectId: PROJECT,
      priorityProjectFileIds: [],
      ignoreRules: [],
      fontsOnly: false,
    })) {
      seeded.push(...page.rows.map((row) => row.canonicalRelativePath ?? "<none>"));
    }
    expect(seeded).toEqual(["index.html"]);
  });
});
