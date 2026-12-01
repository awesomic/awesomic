import { expect, test } from "bun:test";
import { resolveProjectHtmlFileByPath, type SourceFileRow } from "@/api/routes/sites-helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import { ValidationError } from "@/shared/errors.ts";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const FILE_ID = "22222222-2222-4222-8222-222222222222";
const HTML: SourceFileRow = {
  id: FILE_ID,
  project_id: PROJECT_ID,
  kind: "generated_artifact",
  name: "index.html",
  mime_type: "text/html",
  storage_path: "projects/site/index.html",
  size_bytes: 10,
  source_run_id: null,
  metadata: { source_path: "site/index.html" },
  parent_folder_id: null,
  current_version_id: null,
};

function pool(matches: SourceFileRow[]) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const value = {
    calls,
    query: async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes("FROM unnest($3::text[]) AS wanted")) return { rows: matches };
      if (sql.includes("WHERE id = $1")) return { rows: matches.filter((row) => row.id === params[0]) };
      return { rows: [] };
    },
  };
  return value as typeof value & PgPool;
}

test("resolves one exact project-relative path then re-applies assertProjectFile", async () => {
  const db = pool([HTML]);
  const result = await resolveProjectHtmlFileByPath(db, PROJECT_ID, "site/index.html");
  expect(result?.id).toBe(FILE_ID);
  // Candidates by the whole path, each tail after a '/', or the source_path stamp.
  expect(db.calls[0]?.params).toEqual([PROJECT_ID, "site/index.html", ["site/index.html", "index.html"]]);
  expect(db.calls).toHaveLength(2);
});

test("rejects ambiguous live rows instead of choosing a canonical or legacy match", async () => {
  const db = pool([HTML, { ...HTML, id: "33333333-3333-4333-8333-333333333333" }]);
  await expect(resolveProjectHtmlFileByPath(db, PROJECT_ID, "site/index.html")).rejects.toBeInstanceOf(ValidationError);
  expect(db.calls).toHaveLength(1);
});
