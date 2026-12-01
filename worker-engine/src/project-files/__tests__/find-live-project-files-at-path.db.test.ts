import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { resolveProjectHtmlFileByPath } from "@/api/lib/site-publish-source-files.ts";
import { ValidationError } from "@/shared/errors.ts";
import { FOLDER_PATHS_CTE, findLiveProjectFilesAtPath, RESOLVED_PATH_SQL } from "../project-file-path.ts";
import { findLiveProjectFileAtPath } from "../project-tree-files-source.ts";

const DB_AVAILABLE = await isDbReachable();

// User job: "add a pricing page to my site" in a project of many thousands of
// files. The agent names the page's file by its project path; Studio must find
// exactly that one file fast, and refuse a path two files claim.
describe.skipIf(!DB_AVAILABLE)("finding a project file by its path", () => {
  let pool: PgPool;
  const ids = { team: randomUUID(), user: randomUUID(), project: randomUUID(), other: randomUUID() };

  async function folder(name: string, parent: string | null, deleted = false): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO project_folders (project_id, parent_folder_id, name, deleted_at)
       VALUES ($1, $2, $3, CASE WHEN $4 THEN NOW() END) RETURNING id`,
      [ids.project, parent, name, deleted],
    );
    return (rows[0] as { id: string }).id;
  }

  async function file(
    name: string,
    options: {
      parent?: string | null;
      sourcePath?: string;
      status?: string;
      deleted?: boolean;
      project?: string;
      link?: boolean;
    } = {},
  ): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO project_files
         (project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, external_url,
          upload_status, metadata, deleted_at)
       VALUES ($1, $2, CASE WHEN $8 THEN 'link' ELSE 'generated_artifact' END, $3, 'text/html', 10,
               CASE WHEN $8 THEN NULL ELSE $4 END, CASE WHEN $8 THEN 'https://example.com/' END,
               $5, $6, CASE WHEN $7 THEN NOW() END)
       RETURNING id`,
      [
        options.project ?? ids.project,
        options.parent ?? null,
        name,
        `projects/${ids.project}/${randomUUID()}.html`,
        options.status ?? "active",
        options.sourcePath !== undefined ? { source_path: options.sourcePath } : {},
        options.deleted ?? false,
        options.link ?? false,
      ],
    );
    return (rows[0] as { id: string }).id;
  }

  /** The lookup this helper replaced: every file's path computed, then filtered. */
  async function fullScanIds(path: string): Promise<string[]> {
    const { rows } = await pool.query<{ id: string }>(
      `${FOLDER_PATHS_CTE}
       SELECT pf.id FROM project_files pf
         LEFT JOIN folder_paths fp ON fp.id = pf.parent_folder_id
        WHERE pf.project_id = $1 AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
          AND ${RESOLVED_PATH_SQL} = $2
        ORDER BY pf.id`,
      [ids.project, path],
    );
    return rows.map((row) => row.id);
  }

  const atPath = async (path: string) => (await findLiveProjectFilesAtPath(pool, ids.project, path)).map((r) => r.id);

  const named: Record<string, string> = {};

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Path lookup', $2)`, [ids.team, `pl-${ids.team}`]);
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'o', $3)`, [
      ids.user,
      `pl-${ids.user}@test.local`,
      ids.team,
    ]);
    for (const project of [ids.project, ids.other]) {
      await pool.query(
        `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
         VALUES ($1, $2, 'Path lookup', $3, 'private', 'edit', $4)`,
        [project, ids.team, `pl-${project}`, ids.user],
      );
    }

    const site = await folder("site", null);
    const pages = await folder("pages", site);
    const pricing = await folder("pricing", pages);
    named.nested = await file("index.html", { parent: pricing, sourcePath: "old/pricing/index.html" });
    named.root = await file("index.html");
    named.legacy = await file("legacy/about.html");
    const trashed = await folder("trashed", null, true);
    named.stamped = await file("contact.html", { parent: trashed, sourcePath: "site/contact.html" });
    named.slashUnderFolder = await file("deep/page.html", { parent: site });
    await file("gone.html", { parent: site, deleted: true });
    await file("pending.html", { parent: site, status: "pending" });
    // Two rows claiming one path: a folder-chain row and a legacy whole-path row.
    const blog = await folder("blog", null);
    named.dupChain = await file("post.html", { parent: blog });
    named.dupLegacy = await file("blog/post.html");
    // A link row (no stored bytes) sharing a stored file's path.
    const docs = await folder("docs", null);
    named.storedBesideLink = await file("guide.html", { parent: docs });
    named.link = await file("docs/guide.html", { link: true });
    // An empty stamp is no stamp: the row resolves by its name.
    named.emptyStamp = await file("empty-stamp.html", { sourcePath: "" });
    // Another project's rows at the same paths never answer for this one.
    await file("index.html", { project: ids.other });
    await file("contact.html", { project: ids.other, sourcePath: "site/contact.html" });
    await file("legacy/about.html", { project: ids.other });

    // A large project: 2,000 packages, each `nm/pkg-N/lib/` with ten scripts
    // and an `index.html`, so the leaf name the agent asks for is shared by
    // thousands of rows that resolve elsewhere.
    await pool.query(
      `WITH root AS (
         INSERT INTO project_folders (project_id, name) VALUES ($1, 'nm') RETURNING id
       ), pkg AS (
         INSERT INTO project_folders (project_id, parent_folder_id, name)
         SELECT $1, root.id, 'pkg-' || n FROM root, generate_series(1, 2000) AS n RETURNING id
       ), lib AS (
         INSERT INTO project_folders (project_id, parent_folder_id, name)
         SELECT $1, pkg.id, 'lib' FROM pkg RETURNING id, parent_folder_id
       ), scripts AS (
         INSERT INTO project_files (project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, upload_status)
         SELECT $1, lib.id, 'generated_artifact', 'f-' || n || '.js', 'text/javascript', 10,
                'projects/' || $1 || '/' || gen_random_uuid(), 'active'
           FROM lib, generate_series(1, 10) AS n
       )
       INSERT INTO project_files (project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, upload_status)
       SELECT $1, lib.parent_folder_id, 'generated_artifact', 'index.html', 'text/html', 10,
              'projects/' || $1 || '/' || gen_random_uuid(), 'active'
         FROM lib`,
      [ids.project],
    );
    await pool.query("ANALYZE project_files");
    await pool.query("ANALYZE project_folders");
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [[ids.project, ids.other]]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [ids.user]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.team]);
  });

  test("a page in nested folders resolves by its live folder path, not an old stamp", async () => {
    expect(await atPath("site/pages/pricing/index.html")).toEqual([named.nested as string]);
    expect(await atPath("old/pricing/index.html")).toEqual([]);
  });

  test("a root file, a legacy whole-path name and a name below a folder each resolve", async () => {
    expect(await atPath("index.html")).toEqual([named.root as string]);
    expect(await atPath("legacy/about.html")).toEqual([named.legacy as string]);
    expect(await atPath("site/deep/page.html")).toEqual([named.slashUnderFolder as string]);
  });

  test("a file whose folder was trashed resolves by its source_path stamp", async () => {
    expect(await atPath("site/contact.html")).toEqual([named.stamped as string]);
    expect(await atPath("trashed/contact.html")).toEqual([]);
  });

  test("deleted and unfinished uploads, other letter case and unknown paths never match", async () => {
    expect(await atPath("site/gone.html")).toEqual([]);
    expect(await atPath("site/pending.html")).toEqual([]);
    expect(await atPath("Site/Pages/Pricing/index.html")).toEqual([]);
    expect(await atPath("site/pages/pricing/missing.html")).toEqual([]);
  });

  test("another project's rows at the same paths never answer", async () => {
    expect(await atPath("index.html")).toEqual([named.root as string]);
    expect(await atPath("site/contact.html")).toEqual([named.stamped as string]);
    expect(await atPath("legacy/about.html")).toEqual([named.legacy as string]);
  });

  test("an empty source_path stamp falls through to the row's name", async () => {
    expect(await atPath("empty-stamp.html")).toEqual([named.emptyStamp as string]);
  });

  test("the Drive reader skips a link row at a stored file's path instead of calling it ambiguous", async () => {
    expect((await atPath("docs/guide.html")).sort()).toEqual([named.storedBesideLink, named.link].sort() as string[]);
    const stored = await pool.query<{ storage_path: string }>(`SELECT storage_path FROM project_files WHERE id = $1`, [
      named.storedBesideLink,
    ]);
    expect(await findLiveProjectFileAtPath(pool, ids.project, "docs/guide.html")).toEqual({
      storagePath: stored.rows[0]?.storage_path as string,
      mimeType: "text/html",
    });
  });

  test("answers exactly what the full-project scan answered", async () => {
    const paths = [
      "site/pages/pricing/index.html",
      "old/pricing/index.html",
      "index.html",
      "legacy/about.html",
      "site/deep/page.html",
      "site/contact.html",
      "trashed/contact.html",
      "site/gone.html",
      "site/pending.html",
      "blog/post.html",
      "nm/pkg-7/index.html",
      "nm/pkg-7/lib/f-3.js",
      "Site/Pages/Pricing/index.html",
    ];
    for (const path of paths) expect({ path, ids: await atPath(path) }).toEqual({ path, ids: await fullScanIds(path) });
  });

  test("two files claiming one path make the page save refuse it instead of guessing", async () => {
    expect((await atPath("blog/post.html")).sort()).toEqual([named.dupChain, named.dupLegacy].sort() as string[]);
    await expect(resolveProjectHtmlFileByPath(pool, ids.project, "blog/post.html")).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect((await resolveProjectHtmlFileByPath(pool, ids.project, "site/pages/pricing/index.html"))?.id).toBe(
      named.nested as string,
    );
    expect(await resolveProjectHtmlFileByPath(pool, ids.project, "site/pages/pricing/missing.html")).toBeNull();
  });

  test("in a large project the candidate rows come from an index, never a table scan", async () => {
    expect(await atPath("site/pages/pricing/index.html")).toEqual([named.nested as string]);

    // The candidate query the helper sends, explained with its real parameters.
    const sent: Array<{ sql: string; params: unknown[] }> = [];
    await findLiveProjectFilesAtPath(
      {
        query: async (sql: string, params: unknown[]) => {
          sent.push({ sql, params });
          return { rows: [] };
        },
      } as never,
      ids.project,
      "site/pages/pricing/index.html",
    );
    expect(sent).toHaveLength(1);
    const [candidates] = sent as [{ sql: string; params: unknown[] }];
    const { rows } = await pool.query<{ "QUERY PLAN": string }>(`EXPLAIN ${candidates.sql}`, candidates.params);
    const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(plan).toMatch(/Index Scan (using \S+ )?on project_files|Bitmap Index Scan on/);
    expect(plan).not.toContain("Seq Scan on project_files");
    // The walk this lookup replaced: every file in id order.
    expect(plan).not.toContain("project_files_pkey");
  });
});
