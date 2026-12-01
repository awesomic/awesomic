import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { createFilesRoutes } from "../files.ts";

const DB_AVAILABLE = await isDbReachable();

const noStorage = async (): Promise<never> => {
  throw new Error("Listing files must not access storage");
};
const storage: StorageDriver = {
  kind: "local",
  put: noStorage,
  getStream: noStorage,
  head: noStorage,
  delete: noStorage,
  copy: noStorage,
};

interface ListResponse {
  files: Array<{ id: string }>;
  next_cursor: string | null;
}

// User job: open Files in a project whose files were synced in one batch and
// see every file, in as few round trips as the page size allows.
describe.skipIf(!DB_AVAILABLE)("listing project files page by page against PostgreSQL", () => {
  let pool: PgPool;
  let routes: ReturnType<typeof createFilesRoutes>;
  let context: AuthContext;
  let ids: { user: string; team: string; project: string };

  beforeAll(async () => {
    pool = await getTestPool();
    routes = createFilesRoutes(pool, { storage });
  });

  beforeEach(async () => {
    ids = { user: randomUUID(), team: randomUUID(), project: randomUUID() };
    await pool.query(`INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'hash')`, [
      ids.user,
      `files-pages-${ids.user}@test.local`,
    ]);
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'File pages test', $2)`, [
      ids.team,
      `files-pages-${ids.team}`,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, kind, status, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Synced repo', $3, 'standard', 'active', $4, false)`,
      [ids.project, ids.team, `files-pages-${ids.project}`, ids.user],
    );
    context = {
      userId: ids.user,
      email: `files-pages-${ids.user}@test.local`,
      name: "File owner",
      userRole: "member",
      sessionToken: "test",
      teamId: ids.team,
      teamName: "File pages test",
      teamRole: "owner",
    };
  });

  afterEach(async () => {
    if (!ids) return;
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [ids.project]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.team]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [ids.user]);
  });

  /** One sync transaction stamps every row with the same microsecond timestamp. */
  async function seedOneBatch(count: number, updatedAt = "2026-10-01T10:00:00.123456Z"): Promise<string[]> {
    const rows = await pool.query<{ id: string }>(
      `INSERT INTO project_files (project_id, kind, name, mime_type, size_bytes, storage_path, upload_status,
                                  uploaded_by, updated_at)
       SELECT $1, 'file', 'file-' || n || '.txt', 'text/plain', 10, 'tests/' || n, 'active', $2, $3::timestamptz
         FROM generate_series(1, $4::int) AS n
       RETURNING id`,
      [ids.project, ids.user, updatedAt, count],
    );
    return rows.rows.map((row) => row.id);
  }

  async function listAll(limit?: number): Promise<{ ids: string[]; pages: number }> {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query = new URLSearchParams();
      if (limit !== undefined) query.set("limit", String(limit));
      if (cursor) query.set("cursor", cursor);
      const response = await routes.listFiles(
        new Request(`http://local/projects/${ids.project}/files?${query.toString()}`),
        context,
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as ListResponse;
      seen.push(...body.files.map((file) => file.id));
      cursor = body.next_cursor;
      pages += 1;
      if (pages > 50) throw new Error("cursor chain did not end");
    } while (cursor);
    return { ids: seen, pages };
  }

  test("a batch sharing one microsecond timestamp is listed in full across page boundaries", async () => {
    const seeded = await seedOneBatch(450);

    const { ids: listed, pages } = await listAll();

    expect(pages).toBe(3);
    expect(new Set(listed).size).toBe(listed.length);
    expect(listed.sort()).toEqual(seeded.sort());
  });

  test("a larger requested page size lists the same files in fewer round trips", async () => {
    const seeded = await seedOneBatch(450);

    const { ids: listed, pages } = await listAll(1000);

    expect(pages).toBe(1);
    expect(listed.sort()).toEqual(seeded.sort());
  });

  test("the cursor carries the row's full timestamp precision", async () => {
    await seedOneBatch(2);

    const response = await routes.listFiles(new Request(`http://local/projects/${ids.project}/files?limit=1`), context);
    const body = (await response.json()) as ListResponse & { files: Array<Record<string, unknown>> };

    expect(body.next_cursor?.startsWith("2026-10-01T10:00:00.123456Z|")).toBe(true);
    expect(Object.keys(body.files[0] ?? {})).not.toContain("list_cursor_at");
  });

  // User job: open one folder in a big project and see it without waiting for
  // every other file in the project to download first.
  test("one folder lists only its own files: a real folder, the root, or a path-named virtual folder", async () => {
    const folder = await pool.query<{ id: string }>(
      `INSERT INTO project_folders (project_id, name) VALUES ($1, 'delivery') RETURNING id`,
      [ids.project],
    );
    const folderId = folder.rows[0]?.id;
    const add = async (name: string, parent: string | null): Promise<string> => {
      const row = await pool.query<{ id: string }>(
        `INSERT INTO project_files (project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path,
                                    upload_status, uploaded_by)
         VALUES ($1, $2, 'file', $3, 'text/plain', 1, 'tests/' || $3, 'active', $4) RETURNING id`,
        [ids.project, parent, name, ids.user],
      );
      return row.rows[0]?.id ?? "";
    };
    const inFolder = await add("plan.md", folderId ?? null);
    const atRoot = await add("readme.md", null);
    const underPath = await add("agent-context/notes.md", null);
    const deeperPath = await add("agent-context/a/b.md", null);
    await add("agent-context-old.md", null);
    await add("agent_contextX/trap.md", null);

    const list = async (query: string): Promise<string[]> => {
      const response = await routes.listFiles(
        new Request(`http://local/projects/${ids.project}/files?${query}`),
        context,
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as ListResponse).files.map((file) => file.id).sort();
    };

    expect(await list(`folder_id=${folderId}`)).toEqual([inFolder]);
    expect((await list("folder_id=root")).includes(inFolder)).toBe(false);
    expect((await list("folder_id=root")).includes(atRoot)).toBe(true);
    // `_` is a literal character in the prefix, not a LIKE wildcard.
    expect(await list("folder_id=root&path_prefix=agent-context")).toEqual([underPath, deeperPath].sort());
    expect(await list("folder_id=root&path_prefix=agent_context")).toEqual([]);
  });

  test("the list leaves out per-file agent notes, which only single-file reads need", async () => {
    await seedOneBatch(1);
    const response = await routes.listFiles(new Request(`http://local/projects/${ids.project}/files`), context);
    const body = (await response.json()) as { files: Array<Record<string, unknown>> };

    expect(Object.keys(body.files[0] ?? {})).not.toContain("agent_context");
  });

  test.each(["0", "1001", "abc", "2.5"])("an out-of-range page size %s is refused", async (limit) => {
    const response = await routes.listFiles(
      new Request(`http://local/projects/${ids.project}/files?limit=${limit}`),
      context,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_limit", max: 1000 });
  });
});
