/**
 * A Drive project's Files rows for reader tests: each file is one live row
 * named by its whole path (no folder row), answered by the queries
 * `project-tree-files-source.ts` and its callers run. `extra` answers any
 * other query first (the caller's own session/task lookups).
 */
export function fakeProjectTreeFiles(
  projectId: string,
  files: Record<string, string>,
  extra: (sql: string, params: unknown[]) => { rows: unknown[] } | null = () => null,
) {
  const rows = Object.entries(files).map(([path, text], index) => ({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    path,
    text,
  }));
  const reads: string[] = [];
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      const answered = extra(sql, params);
      if (answered) return answered;
      if (sql.includes("workspace_model_enabled FROM projects")) return { rows: [{ workspace_model_enabled: true }] };
      if (sql.includes("FROM tasks")) return { rows: [{ project_id: projectId, title: "Deck" }] };
      if (sql.includes("WITH RECURSIVE requested")) {
        const ids = params[1] as string[];
        return {
          rows: rows
            .filter((row) => ids.includes(row.id))
            .map((row) => ({ id: row.id, name: row.path, parent_folder_id: null, folder_path: null })),
        };
      }
      if (sql.includes("FROM unnest($3::text[]) AS wanted")) {
        const names = (params[2] as string[]).map((name) => name.toLowerCase());
        return {
          rows: rows
            .filter((row) => names.includes(row.path.toLowerCase()))
            .map((row) => ({
              id: row.id,
              name: row.path,
              parent_folder_id: null,
              metadata: {},
              storage_path: `files/${row.id}`,
              mime_type: null,
            })),
        };
      }
      if (sql.includes("AND pf.current_version_id IS NOT NULL")) {
        return {
          rows: rows.map((row) => ({
            id: row.id,
            size_bytes: Buffer.byteLength(row.text),
            mime_type: row.path.endsWith(".html") ? "text/html" : "application/octet-stream",
            updated_at: new Date(0),
          })),
        };
      }
      return { rows: [] };
    },
  };
  const byKey = new Map(rows.map((row) => [`files/${row.id}`, row]));
  const storage = {
    async head(key: string) {
      const row = byKey.get(key);
      return row ? { size: Buffer.byteLength(row.text), etag: "e", contentType: "application/octet-stream" } : null;
    },
    async getStream(key: string) {
      const row = byKey.get(key);
      if (!row) throw new Error(`no object ${key}`);
      reads.push(row.path);
      return new Blob([row.text]).stream();
    },
  };
  return { pool, storage, reads };
}
