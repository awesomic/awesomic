/**
 * The per-turn seed reads a bounded slice of the project, not the whole
 * project: attached files first, then newest first, page by page, stopping once
 * the 60 MB budget is full. A Drive turn reads only the uploaded fonts.
 *
 * The golden fixture's expected inventory was captured from the unpaged
 * implementation; paging must not change a single entry, order included.
 *
 * When two live rows resolve to one path, the path is seeded once, from its
 * canonical row (the folder-form row the writer updates), even when the older copy is the attached one (issue #2179).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { resolveProjectWorkspacePath, type WorkspaceSeedProvenance } from "@/agent/workspace.ts";
import { resolveWorkspacePlatformFilePath, WORKSPACE_SEED_MANIFEST_FILE } from "@/agent/workspace-platform-files.ts";
import { seedWorkspaceFromTask } from "@/agent/workspace-seed.ts";
import { listProjectFileSeedPages, PROJECT_FILE_SEED_PAGE_SIZE } from "@/agent/workspace-seed-listing.ts";
import type { HeadResult, PutOptions, PutResult, StorageDriver } from "@/storage/driver.ts";

const DB_AVAILABLE = await isDbReachable();

/** Every key holds `size` bytes unless it is listed as missing or given exact `contents`. */
class SizedStorage implements StorageDriver {
  readonly kind = "local" as const;
  readonly getKeys: string[] = [];
  constructor(
    private readonly sizes: Map<string, number>,
    private readonly contents = new Map<string, string | Uint8Array>(),
  ) {}
  async put(_key: string, _stream: ReadableStream, _opts: PutOptions): Promise<PutResult> {
    throw new Error("not implemented");
  }
  async getStream(key: string): Promise<ReadableStream> {
    this.getKeys.push(key);
    const content = this.contents.get(key);
    if (content !== undefined) {
      return new ReadableStream({
        start(controller) {
          controller.enqueue(typeof content === "string" ? new TextEncoder().encode(content) : content);
          controller.close();
        },
      });
    }
    const size = this.sizes.get(key) ?? (key.startsWith("bulk/") ? 1_000 : sizedKeyBytes(key));
    if (size === undefined) throw new Error(`missing storage key ${key}`);
    const bytes = new Uint8Array(size).fill(97);
    return new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  }
  async head(_key: string): Promise<HeadResult | null> {
    return null;
  }
  async delete(_key: string): Promise<void> {}
  async copy(_srcKey: string, _dstKey: string): Promise<void> {}
}

/** `sized/<bytes>/<n>` holds exactly `<bytes>` bytes. */
function sizedKeyBytes(key: string): number | undefined {
  const match = /^sized\/(\d+)\//.exec(key);
  return match ? Number(match[1]) : undefined;
}

/**
 * Counts the seed's project-file listing reads and the rows they return, and
 * separately the canonical-row-per-path lookups (`LEFT JOIN project_folders parent`).
 */
function countingPool(pool: PgPool): {
  pool: PgPool;
  listingReads: () => number;
  listedRows: () => number;
  pathLookups: () => number;
} {
  let reads = 0;
  let listed = 0;
  let lookups = 0;
  const wrapped = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop !== "query") return Reflect.get(target, prop, receiver);
      return async (sql: string, params?: unknown[]) => {
        const result = await target.query(sql, params);
        if (typeof sql === "string" && sql.includes("FROM project_files pf") && sql.includes("checksum_sha256")) {
          if (sql.includes("LEFT JOIN project_folders parent")) {
            lookups += 1;
          } else {
            reads += 1;
            listed += result.rows.length;
          }
        }
        return result;
      };
    },
  });
  return { pool: wrapped, listingReads: () => reads, listedRows: () => listed, pathLookups: () => lookups };
}

function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

async function readSeedManifest(root: string): Promise<{ projectFilesTruncated?: boolean }> {
  return Bun.file(resolveWorkspacePlatformFilePath(root, WORKSPACE_SEED_MANIFEST_FILE)).json();
}

describe.skipIf(!DB_AVAILABLE)("bounded turn seed listing", () => {
  let pool: PgPool;
  const teamId = randomUUID();
  const userId = randomUUID();
  const projects: string[] = [];
  const roots: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'seed-listing', $2)`, [
      teamId,
      `seed-listing-${teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'seed-listing', $3)`,
      [userId, `seed-listing-${userId}@test.local`, teamId],
    );
  });

  afterAll(async () => {
    for (const root of roots) await rm(root, { recursive: true, force: true }).catch(() => {});
    for (const project of projects) {
      await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [project]).catch(() => {});
    }
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]).catch(() => {});
  }, 60_000);

  async function createProject(): Promise<{ project: string; task: string; root: string }> {
    const ids = { project: randomUUID(), task: randomUUID() };
    projects.push(ids.project);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'seed-listing', $3, 'private', 'edit', $4, TRUE)`,
      [ids.project, teamId, `seed-listing-${ids.project}`, userId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'seed-listing', $2, $3, $4)`,
      [ids.task, teamId, userId, ids.project],
    );
    const root = resolveProjectWorkspacePath(ids.project);
    roots.push(root);
    await mkdir(root, { recursive: true });
    return { ...ids, root };
  }

  interface FixtureFile {
    name: string;
    kind?: string;
    mime: string;
    size: number;
    folder?: string;
    /** Minutes before now; larger is older. */
    ageMinutes: number;
    storagePath?: string | null;
    externalUrl?: string;
    metadata?: Record<string, unknown>;
  }

  async function addFile(projectId: string, file: FixtureFile, folders: Map<string, string>): Promise<string> {
    let folderId: string | null = null;
    if (file.folder) {
      folderId = folders.get(file.folder) ?? null;
      if (!folderId) {
        const res = await pool.query<{ id: string }>(
          `INSERT INTO project_folders (project_id, name) VALUES ($1, $2) RETURNING id`,
          [projectId, file.folder],
        );
        const created = res.rows[0]?.id;
        if (!created) throw new Error("folder insert returned no id");
        folders.set(file.folder, created);
        folderId = created;
      }
    }
    const res = await pool.query<{ id: string }>(
      `INSERT INTO project_files (
         project_id, kind, name, mime_type, size_bytes, storage_path, external_url, metadata,
         upload_status, parent_folder_id, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'active', $9, now() - make_interval(mins => $10))
       RETURNING id`,
      [
        projectId,
        file.kind ?? "file",
        file.name,
        file.mime,
        file.size,
        file.storagePath === undefined ? `golden/${file.name}` : file.storagePath,
        file.externalUrl ?? null,
        JSON.stringify(file.metadata ?? {}),
        folderId,
        file.ageMinutes,
      ],
    );
    const id = res.rows[0]?.id;
    if (!id) throw new Error("file insert returned no id");
    return id;
  }

  function projectInventory(provenance: readonly WorkspaceSeedProvenance[], ids: Map<string, string>) {
    const nameById = new Map([...ids].map(([name, id]) => [id, name]));
    return provenance
      .filter((entry) => entry.source.startsWith("project_files:"))
      .map((entry) => ({
        file: nameById.get(entry.source.slice("project_files:".length)),
        path: entry.path,
        size: entry.size,
        skippedReason: entry.skippedReason ?? null,
      }));
  }

  test("the golden fixture seeds exactly what the unpaged seed did", async () => {
    const project = await createProject();
    await writeFile(join(project.root, "somic.runtime.json"), JSON.stringify({ ignore: ["vendor/"] }), "utf8");
    const fixture: FixtureFile[] = [
      { name: "guide.md", folder: "brand", mime: "text/markdown", size: 20, ageMinutes: 1 },
      { name: "lib.js", folder: "vendor", mime: "text/javascript", size: 20, ageMinutes: 2 },
      { name: ".env", mime: "text/plain", size: 10, ageMinutes: 3 },
      {
        name: "Moodboard",
        kind: "link",
        mime: "text/uri-list",
        size: 0,
        ageMinutes: 4,
        storagePath: null,
        externalUrl: "https://example.com/board",
        metadata: { note: "pinned" },
      },
      { name: "clip.mp4", mime: "video/mp4", size: 5_000, ageMinutes: 5 },
      { name: "logo.bin", mime: "application/octet-stream", size: 10, ageMinutes: 6 },
      { name: "blank.txt", mime: "text/plain", size: 0, ageMinutes: 7 },
      { name: "gone.txt", mime: "text/plain", size: 10, ageMinutes: 8, storagePath: "golden/missing" },
      { name: "brand.woff2", mime: "font/woff2", size: 30, ageMinutes: 9 },
      { name: "late.txt", mime: "text/plain", size: 90, ageMinutes: 10 },
      { name: "small.txt", mime: "text/plain", size: 5, ageMinutes: 11 },
      { name: "attached.txt", mime: "text/plain", size: 15, ageMinutes: 60 },
    ];
    const folders = new Map<string, string>();
    const ids = new Map<string, string>();
    const sizes = new Map<string, number>();
    for (const file of fixture) {
      ids.set(file.name, await addFile(project.project, file, folders));
      if (file.name !== "gone.txt") sizes.set(`golden/${file.name}`, file.size);
    }

    const seeded = await seedWorkspaceFromTask(pool, {
      taskId: project.task,
      cwdPath: project.root,
      storage: new SizedStorage(sizes),
      maxSingleFileBytes: 1_000,
      // Links are charged to the budget too; at 150 bytes the unpaged seed and
      // this one make the same decisions (late.txt refused, small.txt fits).
      maxTotalBytes: 150,
      priorityProjectFileIds: [ids.get("attached.txt") ?? ""],
    });

    expect(projectInventory(seeded.provenance, ids)).toEqual(GOLDEN_INVENTORY);
    // Every project file was read, so the manifest is not marked truncated.
    expect((await readSeedManifest(project.root)).projectFilesTruncated).toBeUndefined();
  });

  test("an attached older copy of a path never replaces its newer rebuild when the workspace is replaced", async () => {
    // Issue #2179: one path, two live rows. Workspace sync wrote the rebuilt
    // `out/index.html` in folder form; an older flat row (`name` holds the whole
    // path) still carries the placeholder and is attached to the prompt.
    const project = await createProject();
    const rebuilt = "<h1>rebuilt</h1>";
    const placeholder = "<h1>placeholder</h1>";
    const folders = new Map<string, string>();
    const newest = await addFile(
      project.project,
      {
        name: "index.html",
        folder: "out",
        mime: "text/html",
        size: rebuilt.length,
        ageMinutes: 1,
        storagePath: "bytes/rebuilt",
      },
      folders,
    );
    const staleAttached = await addFile(
      project.project,
      {
        name: "out/index.html",
        mime: "text/html",
        size: placeholder.length,
        ageMinutes: 60,
        storagePath: "bytes/placeholder",
      },
      folders,
    );
    const contents = new Map([
      ["bytes/rebuilt", rebuilt],
      ["bytes/placeholder", placeholder],
    ]);
    const seedOnce = async () => {
      const storage = new SizedStorage(new Map(), contents);
      const seeded = await seedWorkspaceFromTask(pool, {
        taskId: project.task,
        cwdPath: project.root,
        storage,
        priorityProjectFileIds: [staleAttached],
      });
      return { seeded, storage, hash: sha256(await readFile(join(project.root, "out/index.html"))) };
    };

    // SAVE: what the seed materializes from durable state.
    const saved = await seedOnce();
    // REPLACE: a sandbox replacement starts from an empty tree.
    await rm(project.root, { recursive: true, force: true });
    await mkdir(project.root, { recursive: true });
    // RESTORE: seed again from the same rows.
    const restored = await seedOnce();

    expect(saved.hash).toBe(sha256(rebuilt));
    expect(restored.hash).toBe(saved.hash);
    // The path is seeded once, from its folder-form row; the stale bytes are never read.
    const atPath = restored.seeded.provenance.filter((entry) => entry.path === "out/index.html");
    expect(atPath.map((entry) => entry.source)).toEqual([`project_files:${newest}`]);
    expect(restored.storage.getKeys).not.toContain("bytes/placeholder");

    // A metadata-only job touches the stale copy; the trigger makes it the most recently updated row.
    await pool.query(`UPDATE project_files SET metadata = metadata || '{"digest_job": 1}'::jsonb WHERE id = $1`, [
      staleAttached,
    ]);
    await rm(project.root, { recursive: true, force: true });
    await mkdir(project.root, { recursive: true });
    const afterBump = await seedOnce();
    expect(afterBump.hash).toBe(saved.hash);

    // Selection only: both rows stay live.
    const live = await pool.query(
      `SELECT id FROM project_files WHERE project_id = $1 AND deleted_at IS NULL ORDER BY updated_at DESC`,
      [project.project],
    );
    expect(live.rows.map((row) => row.id)).toEqual([staleAttached, newest]);
  });

  test("every path seeds its canonical row once; attached PDF previews follow it; same-named files elsewhere stay", async () => {
    const project = await createProject();
    const pdf = new Uint8Array(await readFile("test-fixtures/imports/brand-guideline.pdf"));
    const folders = new Map<string, string>();
    const add = (file: FixtureFile) => addFile(project.project, file, folders);
    // Attached PDF: an older flat row, and the newer folder-form row for the same path.
    const newestPdf = await add({
      name: "guide.pdf",
      folder: "brief",
      mime: "application/pdf",
      size: pdf.byteLength,
      ageMinutes: 1,
      storagePath: "bytes/pdf-new",
    });
    const stalePdf = await add({
      name: "brief/guide.pdf",
      mime: "application/pdf",
      size: 9,
      ageMinutes: 90,
      storagePath: "bytes/pdf-old",
    });
    // Not attached, the flat copy updated later: the folder-form row is still the file, the copy is never read.
    await add({
      name: "assets/site.css",
      mime: "text/css",
      size: 9,
      ageMinutes: 2,
      storagePath: "bytes/css-flat",
    });
    const folderCss = await add({
      name: "site.css",
      folder: "assets",
      mime: "text/css",
      size: 9,
      ageMinutes: 30,
      storagePath: "bytes/css-folder",
    });
    // Same file name as an attached path's leaf, other folder: its own file.
    const otherGuide = await add({
      name: "guide.pdf",
      folder: "archive",
      mime: "application/pdf",
      size: 9,
      ageMinutes: 3,
      storagePath: "bytes/archive",
    });
    const storage = new SizedStorage(
      new Map(),
      new Map<string, string | Uint8Array>([
        ["bytes/pdf-new", pdf],
        ["bytes/pdf-old", "%PDF-old!"],
        ["bytes/css-flat", "a{flat:1}"],
        ["bytes/css-folder", "a{fold:1}"],
        ["bytes/archive", "%PDF-arc!"],
      ]),
    );

    const seeded = await seedWorkspaceFromTask(pool, {
      taskId: project.task,
      cwdPath: project.root,
      storage,
      priorityProjectFileIds: [stalePdf],
    });

    const sourcesAt = (path: string) =>
      seeded.provenance.filter((entry) => entry.path === path).map((entry) => entry.source);
    expect(sourcesAt("brief/guide.pdf")).toEqual([`project_files:${newestPdf}`]);
    expect(sourcesAt("assets/site.css")).toEqual([`project_files:${folderCss}`]);
    expect(sourcesAt("archive/guide.pdf")).toEqual([`project_files:${otherGuide}`]);
    expect(sha256(await readFile(join(project.root, "brief/guide.pdf")))).toBe(sha256(pdf));
    expect(await readFile(join(project.root, "assets/site.css"), "utf8")).toBe("a{fold:1}");
    expect(storage.getKeys).not.toContain("bytes/pdf-old");
    expect(storage.getKeys).not.toContain("bytes/css-flat");
    // The attachment's previews come from the seeded (newest) PDF.
    const derived = await readFile(join(project.root, "brief/guide.pdf.derived/document.txt"), "utf8");
    expect(derived).toContain("Brand Guideline");
  }, 60_000);

  /** Inserts one live row at `parentId` (NULL: project root), `ageMinutes` old. */
  async function insertRow(projectId: string, name: string, parentId: string | null, ageMinutes: number, size = 9) {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO project_files (project_id, kind, name, mime_type, size_bytes, storage_path, upload_status,
                                  parent_folder_id, updated_at)
       VALUES ($1, 'file', $2, 'text/html', $3, $4, 'active', $5, now() - make_interval(mins => $6))
       RETURNING id`,
      [projectId, name, size, `rows/${randomUUID()}`, parentId, ageMinutes],
    );
    return res.rows[0]?.id as string;
  }

  async function insertFolder(projectId: string, name: string, parentId: string | null): Promise<string> {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO project_folders (project_id, name, parent_folder_id) VALUES ($1, $2, $3) RETURNING id`,
      [projectId, name, parentId],
    );
    return res.rows[0]?.id as string;
  }

  async function listPages(projectId: string, attached: string) {
    const pages: Array<{ priority: boolean; ids: string[]; paths: string[] }> = [];
    for await (const page of listProjectFileSeedPages(pool, {
      projectId,
      priorityProjectFileIds: [attached],
      ignoreRules: [],
      fontsOnly: false,
    })) {
      pages.push({
        priority: page.priority,
        ids: page.rows.map((row) => row.id),
        paths: page.rows.map((row) => row.canonicalRelativePath ?? "<none>"),
      });
    }
    return pages;
  }

  // Other spellings of `out/sub/index.html` than the folder chain: a
  // multi-segment file name inside `out`, and the whole path in a root row.
  for (const newer of ["name-sub/index.html", "flat"] as const) {
    test(`at depth three the folder-chain row is the file even when the ${newer} copy is newer and attached`, async () => {
      const project = await createProject();
      const out = await insertFolder(project.project, "out", null);
      const sub = await insertFolder(project.project, "sub", out);
      const chain = await insertRow(project.project, "index.html", sub, 60);
      const copies = {
        "name-sub/index.html": await insertRow(project.project, "sub/index.html", out, newer === "flat" ? 30 : 1),
        flat: await insertRow(project.project, "out/sub/index.html", null, newer === "flat" ? 1 : 30),
      };
      // Same leaf name one folder over: a different path, never a candidate.
      const elsewhere = await insertRow(project.project, "index.html", out, 0);

      const pages = await listPages(project.project, copies[newer]);

      expect(pages[0]).toEqual({ priority: true, ids: [chain], paths: ["out/sub/index.html"] });
      expect(pages.slice(1).flatMap((page) => page.ids)).toEqual([elsewhere]);
    });
  }

  test("at depth three without a folder chain the whole-path row wins over a newer multi-segment name", async () => {
    const project = await createProject();
    const out = await insertFolder(project.project, "out", null);
    const nameSub = await insertRow(project.project, "sub/index.html", out, 1);
    const flat = await insertRow(project.project, "out/sub/index.html", null, 30);

    const pages = await listPages(project.project, nameSub);

    expect(pages[0]).toEqual({ priority: true, ids: [flat], paths: ["out/sub/index.html"] });
    expect(pages.slice(1).flatMap((page) => page.ids)).toEqual([]);
  });

  test("a newer flat copy on an earlier page never claims the path of an older folder-form row", async () => {
    const project = await createProject();
    const out = await insertFolder(project.project, "out", null);
    // Newest first with pages of 2: the flat copy is on page 1, the folder-form row on page 2.
    const flat = await insertRow(project.project, "out/index.html", null, 1);
    const first = await insertRow(project.project, "first.txt", null, 2);
    const canonical = await insertRow(project.project, "index.html", out, 3);

    const ids: string[] = [];
    for await (const page of listProjectFileSeedPages(pool, {
      projectId: project.project,
      priorityProjectFileIds: [],
      ignoreRules: [],
      fontsOnly: false,
      pageSize: 2,
    })) {
      ids.push(...page.rows.map((row) => row.id));
    }

    expect(ids).toEqual([first, canonical]);
    expect(ids).not.toContain(flat);
  });

  test("an attached row that is already its path's canonical row stays listed; the older copy is not listed again", async () => {
    const project = await createProject();
    const out = await insertFolder(project.project, "out", null);
    const attached = await insertRow(project.project, "index.html", out, 1);
    await insertRow(project.project, "out/index.html", null, 30);
    const other = await insertRow(project.project, "about.html", out, 40);

    const pages: Array<{ priority: boolean; ids: string[] }> = [];
    for await (const page of listProjectFileSeedPages(pool, {
      projectId: project.project,
      priorityProjectFileIds: [attached],
      ignoreRules: [],
      fontsOnly: false,
    })) {
      pages.push({ priority: page.priority, ids: page.rows.map((row) => row.id) });
    }

    expect(pages[0]).toEqual({ priority: true, ids: [attached] });
    expect(pages.slice(1).flatMap((page) => page.ids)).toEqual([other]);
  });

  test("a size-filtered page never lists an older copy of a path whose canonical row was too large", async () => {
    const project = await createProject();
    const out = await insertFolder(project.project, "out", null);
    await insertRow(project.project, "first.txt", null, 1, 100);
    await insertRow(project.project, "big.txt", null, 2, 100);
    // Newest at the path, too large once the budget filter applies.
    await insertRow(project.project, "index.html", out, 3, 80);
    // Older copy of the same path, small enough to pass the filter.
    await insertRow(project.project, "out/index.html", null, 4, 10);
    await insertRow(project.project, "small.txt", null, 5, 5);

    let reads = 0;
    const listed: string[] = [];
    for await (const page of listProjectFileSeedPages(pool, {
      projectId: project.project,
      priorityProjectFileIds: [],
      ignoreRules: [],
      fontsOnly: false,
      pageSize: 2,
      // The first page is read whole; every later page only lists rows of at most 50 bytes.
      admittableBytes: () => (reads++ === 0 ? null : 50),
    })) {
      listed.push(...page.rows.map((row) => row.canonicalRelativePath ?? "<none>"));
    }

    expect(listed).toEqual(["first.txt", "big.txt", "small.txt"]);
    expect(listed).not.toContain("out/index.html");
  });

  test("the canonical-row lookup for an attached path reads through the lower(name) index", async () => {
    const project = await createProject();
    await pool.query(
      `INSERT INTO project_files (project_id, kind, name, mime_type, size_bytes, storage_path, upload_status, updated_at)
       SELECT $1, 'file', 'f-' || g || '.txt', 'text/plain', 10, 'bulk/' || g, 'active', now() - make_interval(secs => g)
         FROM generate_series(1, 20000) AS g`,
      [project.project],
    );
    const out = await insertFolder(project.project, "out", null);
    await insertRow(project.project, "index.html", out, 0);
    const attached = await insertRow(project.project, "out/index.html", null, 60);
    // A twelve-segment path (a pnpm tree is this deep): the lookup's lists grow with depth, not its square.
    const deepPath = `${Array.from({ length: 11 }, (_, index) => `d${index}`).join("/")}/index.js`;
    const deep = await insertRow(project.project, deepPath, null, 61);
    await pool.query(`ANALYZE project_files`);
    await pool.query(`ANALYZE project_folders`);

    // Capture the lookup exactly as the listing sends it, then ask the planner about it.
    let lookup: { sql: string; params: unknown[] } | null = null;
    const capturing = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes("LEFT JOIN project_folders parent")) lookup = { sql, params: params ?? [] };
        return pool.query(sql, params);
      },
    } as unknown as PgPool;
    for await (const _page of listProjectFileSeedPages(capturing, {
      projectId: project.project,
      priorityProjectFileIds: [attached, deep],
      ignoreRules: [],
      fontsOnly: false,
    })) {
      break;
    }
    const captured = lookup as { sql: string; params: unknown[] } | null;
    if (!captured) throw new Error("the attached path's canonical-row lookup did not run");
    // One suffix per segment (2 for out/index.html, 12 for the deep path) plus the 2 whole paths.
    const listParams = captured.params.filter((param): param is string[] => Array.isArray(param));
    expect(listParams.reduce((total, list) => total + list.length, 0)).toBe(2 + 12 + 2);
    const plan = await pool.query<{ "QUERY PLAN": string }>(`EXPLAIN ${captured.sql}`, captured.params);
    const text = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(text).toContain("project_files_project_lower_name_idx");
    expect(text).not.toMatch(/Seq Scan on project_files/);
  }, 60_000);

  test("a 20k-file project reads only the pages the budget can use", async () => {
    const project = await createProject();
    const rowCount = 20_000;
    await pool.query(
      `INSERT INTO project_files (project_id, kind, name, mime_type, size_bytes, storage_path, upload_status, updated_at)
       SELECT $1, 'file', 'f-' || g || '.txt', 'text/plain', 1000, 'bulk/' || g, 'active', now() - make_interval(secs => g)
         FROM generate_series(1, $2::int) AS g`,
      [project.project, rowCount],
    );
    await pool.query(`ANALYZE project_files`);
    const counting = countingPool(pool);
    const storage = new SizedStorage(new Map());
    // Two and a half pages of 1 kB files fit the budget.
    const fitting = PROJECT_FILE_SEED_PAGE_SIZE * 2.5;

    const seeded = await seedWorkspaceFromTask(counting.pool, {
      taskId: project.task,
      cwdPath: project.root,
      storage,
      maxTotalBytes: fitting * 1_000,
    });

    const projectFiles = seeded.provenance.filter((entry) => entry.source.startsWith("project_files:"));
    const written = projectFiles.filter((entry) => !entry.skippedReason);
    // Pages 1-2 are admitted whole, page 3 half admitted and half turned away;
    // the budget is then exactly full, so the 4th read asks only for rows that
    // still fit (none) and the other 14k rows are never read.
    expect(written.length).toBe(fitting);
    expect(written[0]?.path).toBe("f-1.txt");
    expect(written.at(-1)?.path).toBe(`f-${fitting}.txt`);
    expect(counting.listingReads()).toBe(4);
    expect(counting.listedRows()).toBe(3 * PROJECT_FILE_SEED_PAGE_SIZE);
    expect(counting.listedRows()).toBeLessThan(rowCount);
    expect(storage.getKeys.length).toBe(fitting);
    // The agent is told older files exist beyond what the manifest lists.
    expect((await readSeedManifest(project.root)).projectFilesTruncated).toBe(true);
  }, 60_000);

  test("a smaller older file still fits after a whole page was turned away", async () => {
    const project = await createProject();
    // Newest first: one 9.5 kB file, two pages of 5 kB files the budget turns
    // away, then an older 400 B file that still fits next to the first one.
    await pool.query(
      `INSERT INTO project_files (project_id, kind, name, mime_type, size_bytes, storage_path, upload_status, updated_at)
       SELECT $1, 'file', name, 'text/plain', size, 'sized/' || size || '/' || g, 'active', now() - make_interval(secs => g)
         FROM (
           SELECT g,
                  CASE WHEN g = 1 THEN 'first.txt' WHEN g = $2 THEN 'tiny.txt' ELSE 'big-' || g || '.txt' END AS name,
                  CASE WHEN g = 1 THEN 9500 WHEN g = $2 THEN 400 ELSE 5000 END AS size
             FROM generate_series(1, $2::int) AS g
         ) rows`,
      [project.project, 2 * PROJECT_FILE_SEED_PAGE_SIZE + 2],
    );
    const counting = countingPool(pool);

    const seeded = await seedWorkspaceFromTask(counting.pool, {
      taskId: project.task,
      cwdPath: project.root,
      storage: new SizedStorage(new Map()),
      maxTotalBytes: 10_000,
    });

    const written = seeded.provenance
      .filter((entry) => entry.source.startsWith("project_files:") && !entry.skippedReason)
      .map((entry) => entry.path);
    expect(written).toEqual(["first.txt", "tiny.txt"]);
    // Page 1 turns 5 kB files away; the next read asks only for rows of at
    // most the 500 B left, which skips the second page of 5 kB files.
    expect(counting.listingReads()).toBe(2);
    expect(counting.listedRows()).toBe(PROJECT_FILE_SEED_PAGE_SIZE + 1);
    // Only a row in another form than the folder form needs the canonical-row lookup; none is here.
    expect(counting.pathLookups()).toBe(0);
    expect((await readSeedManifest(project.root)).projectFilesTruncated).toBe(true);
  }, 60_000);

  test("a project full of links stops reading once the budget is full", async () => {
    const project = await createProject();
    // One 900 B file, then more links than a page: each link reference costs
    // its rendered bytes, so only a couple fit before the budget refuses one.
    await pool.query(
      `INSERT INTO project_files (project_id, kind, name, mime_type, size_bytes, storage_path, external_url, upload_status, updated_at)
       SELECT $1,
              CASE WHEN g = 1 THEN 'file' ELSE 'link' END,
              CASE WHEN g = 1 THEN 'first.txt' ELSE 'link-' || g END,
              CASE WHEN g = 1 THEN 'text/plain' ELSE 'text/uri-list' END,
              CASE WHEN g = 1 THEN 900 ELSE 0 END,
              CASE WHEN g = 1 THEN 'sized/900/1' END,
              CASE WHEN g = 1 THEN NULL ELSE 'https://example.com/' || g END,
              'active', now() - make_interval(secs => g)
         FROM generate_series(1, $2::int) AS g`,
      [project.project, PROJECT_FILE_SEED_PAGE_SIZE + 500],
    );
    const counting = countingPool(pool);

    const seeded = await seedWorkspaceFromTask(counting.pool, {
      taskId: project.task,
      cwdPath: project.root,
      storage: new SizedStorage(new Map()),
      maxTotalBytes: 1_000,
    });

    const written = seeded.provenance.filter(
      (entry) => entry.source.startsWith("project_files:") && !entry.skippedReason,
    );
    expect(written[0]?.path).toBe("first.txt");
    expect(written.length).toBeGreaterThan(1);
    expect(written.length).toBeLessThan(10);
    // Page 1 fills the budget; the next read asks only for links whose name
    // and URL alone fit what is left, which is none, so the read ends.
    expect(counting.listingReads()).toBe(2);
    expect(counting.listedRows()).toBe(PROJECT_FILE_SEED_PAGE_SIZE);
  }, 60_000);

  test("a Drive turn lists and seeds only the uploaded fonts", async () => {
    const project = await createProject();
    const folders = new Map<string, string>();
    const sizes = new Map<string, number>();
    const fixture: FixtureFile[] = [
      { name: "Brand-Bold.woff2", folder: "fonts", mime: "font/woff2", size: 40, ageMinutes: 1 },
      { name: "Display.TTF", mime: "font/ttf", size: 40, ageMinutes: 2 },
      { name: "index.html", mime: "text/html", size: 40, ageMinutes: 3 },
      { name: "hero.png", mime: "image/png", size: 40, ageMinutes: 4 },
    ];
    for (const file of fixture) {
      await addFile(project.project, file, folders);
      sizes.set(`golden/${file.name}`, file.size);
    }
    const counting = countingPool(pool);

    const seeded = await seedWorkspaceFromTask(counting.pool, {
      taskId: project.task,
      cwdPath: project.root,
      storage: new SizedStorage(sizes),
      projectTreeOnDrive: true,
    });

    const projectFiles = seeded.provenance.filter((entry) => entry.source.startsWith("project_files:"));
    expect(projectFiles.map((entry) => entry.path)).toEqual([
      "fonts/Brand-Bold.woff2",
      "Display.TTF",
      ".studio/refs/fonts/Brand/Brand-Bold.woff2",
      ".studio/refs/fonts/Display/Display.TTF",
    ]);
    // The font filter runs in SQL: the non-font rows are never read.
    expect(counting.listedRows()).toBe(2);
  });
});

/** Captured from the unpaged seed on origin/main (f9246fb098) with this fixture. */
const GOLDEN_INVENTORY = [
  {
    file: "attached.txt",
    path: "attached.txt",
    size: 15,
    skippedReason: null,
  },
  {
    file: "guide.md",
    path: "brand/guide.md",
    size: 20,
    skippedReason: null,
  },
  {
    file: ".env",
    path: ".env",
    size: 10,
    skippedReason: "unsafe_relative_path",
  },
  {
    file: "Moodboard",
    path: "Moodboard.md",
    size: 79,
    skippedReason: null,
  },
  {
    file: "clip.mp4",
    path: "clip.mp4",
    size: 5000,
    skippedReason: "exceeds_single_file_limit",
  },
  {
    file: "logo.bin",
    path: "logo.bin",
    size: 10,
    skippedReason: "binary_not_seeded",
  },
  {
    file: "blank.txt",
    path: "blank.txt",
    size: 0,
    skippedReason: null,
  },
  {
    file: "gone.txt",
    path: "gone.txt",
    size: 10,
    skippedReason: "missing_storage_object",
  },
  {
    file: "brand.woff2",
    path: "brand.woff2",
    size: 30,
    skippedReason: null,
  },
  {
    file: "late.txt",
    path: "late.txt",
    size: 90,
    skippedReason: "exceeds_total_seed_limit",
  },
  {
    file: "small.txt",
    path: "small.txt",
    size: 5,
    skippedReason: null,
  },
  {
    file: "brand.woff2",
    path: ".studio/refs/fonts/Brand/brand.woff2",
    size: 30,
    skippedReason: null,
  },
];
