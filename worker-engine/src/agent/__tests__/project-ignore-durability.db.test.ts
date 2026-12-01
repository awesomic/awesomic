/**
 * Durable projection honours the project's own `ignore` list from
 * `somic.runtime.json`, and nothing else decides what generated output is:
 *   - a listed path never becomes a project file, by touched-file sync or by a
 *     complete scan (the path an existing project with a build cache on disk
 *     takes on its next scan);
 *   - an ignored path is never soft-deleted or rewritten because it is absent
 *     or deleted — absence from a scan is not a deletion;
 *   - the user's own dot-directories stay user data;
 *   - with the entry removed, the same build output is an ordinary file again:
 *     the worker has no framework list of its own.
 *
 * It drives the real `syncWorkspaceToProjectFiles` and reads durable rows back.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { resolveProjectWorkspacePath } from "@/agent/workspace.ts";
import { compileWorkspaceIgnoreEntries, matchesWorkspaceIgnoreRules } from "@/agent/workspace-ignore-rules.ts";
import { seedWorkspaceFromTask } from "@/agent/workspace-seed.ts";
import { syncWorkspaceToProjectFiles } from "@/agent/workspace-sync.ts";
import { loadCanonicalProjectFilePaths } from "@/project-files/canonical-project-file-path.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { WORKSPACE_ROLLOUT_MAX_ENTRIES } from "@/workspace-rollout/workspace-project-files-projection.ts";

const DB_AVAILABLE = await isDbReachable();

const ORIGINAL_BYTES = "original user setting";
const EDITED_BYTES = "the agent edited this setting";
const USER_OWNED = [".private/setting.txt", ".well-known/security.txt", ".config/app.json", "src/index.ts"] as const;
const BUILD_OUTPUT = [".next/server/app/page.html", "vendor/autoload.php"] as const;
const RUNTIME_CONFIG = "somic.runtime.json";
const withIgnore = (ignore: string[]) => JSON.stringify({ dev_command: "bun run dev", ignore });
const LEGACY_PATH = ".next/server/app/legacy.html";
const LEGACY_DIGEST = createHash("sha256").update("legacy html").digest("hex");

describe.skipIf(!DB_AVAILABLE)("durable sync honours the project's ignore list and only that list", () => {
  let pool: PgPool;
  let ids: { team: string; user: string; project: string; task: string; session: string };
  let workspaceRoot: string;
  const legacyFileId = randomUUID();
  const legacyVersionId = randomUUID();

  beforeAll(async () => {
    pool = await getTestPool();
    ids = {
      team: randomUUID(),
      user: randomUUID(),
      project: randomUUID(),
      task: randomUUID(),
      session: randomUUID(),
    };
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'build-output-admission', $2)`, [
      ids.team,
      `build-output-admission-${ids.team}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id)
       VALUES ($1, $2, 'x', 'build-output-admission', $3)`,
      [ids.user, `build-output-admission-${ids.user}@test.local`, ids.team],
    );
    await pool.query(
      `INSERT INTO projects (
         id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled
       ) VALUES ($1, $2, 'build-output-admission', $3, 'private', 'edit', $4, TRUE)`,
      [ids.project, ids.team, `build-output-admission-${ids.project}`, ids.user],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       VALUES ($1, 'build-output-admission', $2, $3, $4)`,
      [ids.task, ids.team, ids.user, ids.project],
    );
    workspaceRoot = resolveProjectWorkspacePath(ids.project);
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
       VALUES ($1, $2, 'claude', $3, 'queued')`,
      [ids.session, ids.task, workspaceRoot],
    );
    // Seed the historical `.next/**` pollution BEFORE the rollout fence is
    // enabled: the fence exists to stop exactly this kind of direct mutation on
    // a live project, and the fixture must not weaken it.
    await pool.query(
      `INSERT INTO project_files (id, project_id, kind, name, mime_type, size_bytes, storage_path, storage_backend, upload_status, content_digest, metadata)
       VALUES ($1, $2, 'generated_artifact', 'legacy.html', 'text/html', 11, $3, 'local', 'active', $4, $5::jsonb)`,
      [
        legacyFileId,
        ids.project,
        `projects/${ids.project}/legacy.html`,
        LEGACY_DIGEST,
        JSON.stringify({ source_path: LEGACY_PATH }),
      ],
    );
    await pool.query(
      `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256)
       VALUES ($1, $2, 1, $3, 11, $4)`,
      [legacyVersionId, legacyFileId, `projects/${ids.project}/legacy.html`, LEGACY_DIGEST],
    );
    await pool.query(`UPDATE project_files SET current_version_id = $1 WHERE id = $2`, [legacyVersionId, legacyFileId]);

    await pool.query(
      `INSERT INTO project_workspace_rollout_state (
         project_id, operation_id, cohort_key, origin, state, quiesced_at, apply_started_at, applied_at, enabled_at
       ) VALUES ($1, $2, 'manual', 'migrated_project', 'enabled', NOW(), NOW(), NOW(), NOW())`,
      [ids.project, randomUUID()],
    );

    for (const path of [...USER_OWNED, ...BUILD_OUTPUT]) {
      const abs = join(workspaceRoot, path);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, path === ".private/setting.txt" ? ORIGINAL_BYTES : `content for ${path}`, "utf8");
    }
    await writeFile(join(workspaceRoot, RUNTIME_CONFIG), withIgnore([".next", "vendor/"]), "utf8");
  });

  afterAll(async () => {
    await rm(workspaceRoot, { recursive: true, force: true }).catch(() => {});
    // The rollout fence refuses direct project-file mutation while it is
    // enabled, cascade included, so lift the fixture's own state row first.
    await pool
      .query(`DELETE FROM project_workspace_rollout_state WHERE project_id = $1`, [ids.project])
      .catch(() => {});
    await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.team]).catch(() => {});
  });

  async function durablePaths(): Promise<string[]> {
    const res = await pool.query<{ path: string }>(
      `SELECT COALESCE(metadata->>'source_path', name) AS path
         FROM project_files
        WHERE project_id = $1 AND deleted_at IS NULL`,
      [ids.project],
    );
    return res.rows.map((row) => row.path).sort();
  }

  interface DurableRow {
    id: string;
    deleted_at: string | null;
    current_version_id: string | null;
    updated_at: string;
    metadata: unknown;
    content_digest: string | null;
    size_bytes: string | null;
  }

  async function durableRow(path: string): Promise<DurableRow | null> {
    const res = await pool.query<DurableRow>(
      `SELECT id, deleted_at, current_version_id, updated_at, metadata, content_digest, size_bytes::text AS size_bytes
         FROM project_files
        WHERE project_id = $1 AND (metadata->>'source_path' = $2 OR name = $2)
        LIMIT 1`,
      [ids.project, path],
    );
    return res.rows[0] ?? null;
  }

  async function versionRows(fileId: string): Promise<Array<{ id: string; checksum_sha256: string | null }>> {
    const res = await pool.query<{ id: string; checksum_sha256: string | null }>(
      `SELECT id, checksum_sha256 FROM project_file_versions WHERE file_id = $1 ORDER BY version_number ASC`,
      [fileId],
    );
    return res.rows;
  }

  function sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex");
  }

  async function sync(touched: Array<{ path: string; deleted: boolean }>): Promise<void> {
    await syncWorkspaceToProjectFiles(pool, {
      taskId: ids.task,
      sessionId: ids.session,
      cwdPath: workspaceRoot,
      sourceKind: "agent_write",
      touchedFiles: touched.map((file) => ({ path: file.path, deleted: file.deleted, kind: "file" as const })),
    });
  }

  /** No touched list: the complete scan an auto-publish or checkpoint runs. */
  async function completeScan(): Promise<void> {
    await syncWorkspaceToProjectFiles(pool, {
      taskId: ids.task,
      sessionId: ids.session,
      cwdPath: workspaceRoot,
      sourceKind: "agent_write",
    });
  }

  test("the agent's edit to a user dot-directory becomes NEW durable version bytes", async () => {
    const userPath = ".private/setting.txt";
    await sync([...USER_OWNED, ...BUILD_OUTPUT].map((path) => ({ path, deleted: false })));

    const stored = await durablePaths();
    for (const path of USER_OWNED) expect(stored).toContain(path);

    const before = await durableRow(userPath);
    expect(before).not.toBeNull();
    const beforeVersions = await versionRows(before!.id);
    expect(beforeVersions.length).toBe(1);
    expect(beforeVersions[0]?.checksum_sha256).toBe(sha256(ORIGINAL_BYTES));

    // The agent edits the file inside the workspace, exactly as a turn would.
    await writeFile(join(workspaceRoot, userPath), EDITED_BYTES, "utf8");
    await sync([{ path: userPath, deleted: false }]);

    const after = await durableRow(userPath);
    expect(after).not.toBeNull();
    expect(after!.deleted_at).toBeNull();

    const afterVersions = await versionRows(after!.id);
    // A second durable version, carrying the EDITED bytes. Two identical reads
    // would prove nothing; this proves the edit reached durable storage.
    expect(afterVersions.length).toBe(2);
    expect(afterVersions[1]?.checksum_sha256).toBe(sha256(EDITED_BYTES));
    expect(afterVersions[0]?.checksum_sha256).toBe(sha256(ORIGINAL_BYTES));
    expect(afterVersions[1]?.checksum_sha256).not.toBe(afterVersions[0]?.checksum_sha256);
  });

  test("listed build output never reaches durable project files, by touched sync or by a complete scan", async () => {
    let stored = await durablePaths();
    for (const path of BUILD_OUTPUT) expect(stored).not.toContain(path);
    // Dependency folders hold symlinks (`vendor/bin/*`). A complete scan fails
    // closed on one it walks into, so a listed folder must not be walked at all.
    await mkdir(join(workspaceRoot, "vendor/bin"), { recursive: true });
    await symlink("../autoload.php", join(workspaceRoot, "vendor/bin/tool"));
    await completeScan();
    stored = await durablePaths();
    for (const path of BUILD_OUTPUT) expect(stored).not.toContain(path);
    for (const path of USER_OWNED) expect(stored).toContain(path);
    expect(stored).toContain(RUNTIME_CONFIG);
  });

  test("a durable file that becomes ignored is not soft-deleted when a complete scan no longer sees it", async () => {
    const docPath = "docs/guide.md";
    await mkdir(join(workspaceRoot, "docs"), { recursive: true });
    await writeFile(join(workspaceRoot, docPath), "the user's guide", "utf8");
    await sync([{ path: docPath, deleted: false }]);
    const before = await durableRow(docPath);
    expect(before?.deleted_at).toBeNull();

    // The project starts ignoring docs/ and the file is gone from the disk
    // (never pulled back, cleaned by the agent — either way, absent).
    await writeFile(join(workspaceRoot, RUNTIME_CONFIG), withIgnore([".next", "vendor/", "docs/"]), "utf8");
    await rm(join(workspaceRoot, "docs"), { recursive: true, force: true });
    await completeScan();
    await sync([{ path: docPath, deleted: true }]);

    const after = await durableRow(docPath);
    expect(after?.deleted_at).toBeNull();
    expect(after?.current_version_id).toEqual(before?.current_version_id ?? null);
    await writeFile(join(workspaceRoot, RUNTIME_CONFIG), withIgnore([".next", "vendor/"]), "utf8");
  });

  test("deleting a HISTORICAL .next row's workspace file mutates nothing durable while .next is listed", async () => {
    // Prevention is not cleanup. A project that already carries `.next/**` rows
    // from before this change must keep them exactly as they are: no tombstone,
    // no new version, no metadata rewrite. Only an explicitly approved cleanup
    // may ever touch them.
    const legacyPath = LEGACY_PATH;
    const before = await durableRow(legacyPath);
    expect(before).not.toBeNull();
    const beforeVersions = await versionRows(legacyFileId);

    // The same path exists in the workspace and the agent deletes it.
    const abs = join(workspaceRoot, legacyPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, "legacy html", "utf8");
    await rm(abs);
    await sync([{ path: legacyPath, deleted: true }]);

    const after = await durableRow(legacyPath);
    expect(after).not.toBeNull();
    expect(after!.deleted_at).toBeNull();
    expect(after!.current_version_id).toEqual(before!.current_version_id);
    expect(after!.updated_at).toEqual(before!.updated_at);
    expect(after!.content_digest).toEqual(before!.content_digest);
    expect(after!.size_bytes).toEqual(before!.size_bytes);
    expect(JSON.stringify(after!.metadata)).toBe(JSON.stringify(before!.metadata));
    expect(await versionRows(legacyFileId)).toEqual(beforeVersions);
  });

  test("without the entry the same build output is an ordinary project file: the worker has no framework list", async () => {
    await rm(join(workspaceRoot, "vendor/bin"), { recursive: true, force: true });
    await writeFile(join(workspaceRoot, RUNTIME_CONFIG), JSON.stringify({ dev_command: "bun run dev" }), "utf8");
    await completeScan();
    const stored = await durablePaths();
    for (const path of BUILD_OUTPUT) expect(stored).toContain(path);
  });
});

/**
 * Seeding follows the project's own `ignore` list and nothing else: Studio
 * never writes or extends `somic.runtime.json`, a project without a list
 * copies everything, and a list the user wrote prunes folder and file rows.
 */
describe.skipIf(!DB_AVAILABLE)("seeding honors only the project's own ignore list", () => {
  let pool: PgPool;
  const teamId = randomUUID();
  const userId = randomUUID();
  const roots: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'seed-default-ignore', $2)`, [
      teamId,
      `seed-default-ignore-${teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'seed-default-ignore', $3)`,
      [userId, `seed-default-ignore-${userId}@test.local`, teamId],
    );
  });

  afterAll(async () => {
    for (const root of roots) await rm(root, { recursive: true, force: true }).catch(() => {});
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]).catch(() => {});
  }, 60_000);

  async function createProject(): Promise<{ project: string; task: string; session: string; root: string }> {
    const ids = { project: randomUUID(), task: randomUUID(), session: randomUUID() };
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'seed-default-ignore', $3, 'private', 'edit', $4, TRUE)`,
      [ids.project, teamId, `seed-default-ignore-${ids.project}`, userId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'seed-default-ignore', $2, $3, $4)`,
      [ids.task, teamId, userId, ids.project],
    );
    const root = resolveProjectWorkspacePath(ids.project);
    roots.push(root);
    await mkdir(root, { recursive: true });
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status) VALUES ($1, $2, 'claude', $3, 'queued')`,
      [ids.session, ids.task, root],
    );
    return { ...ids, root };
  }

  async function addFilesRow(
    projectId: string,
    name: string,
    parentFolderId: string | null,
    text: string,
  ): Promise<string> {
    const key = `seed-default-ignore/${projectId}/${randomUUID()}`;
    const body = new Response(text).body;
    if (!body) throw new Error("no body");
    await getStorageDriver().put(key, body, { contentType: "text/plain", sizeBytes: text.length });
    const res = await pool.query<{ id: string }>(
      `INSERT INTO project_files (project_id, kind, name, mime_type, size_bytes, storage_path, upload_status, parent_folder_id)
       VALUES ($1, 'file', $2, 'text/plain', $3, $4, 'active', $5) RETURNING id`,
      [projectId, name, text.length, key, parentFolderId],
    );
    const id = res.rows[0]?.id;
    if (!id) throw new Error("file insert returned no id");
    return id;
  }

  async function addFolder(projectId: string, name: string, parentFolderId: string | null): Promise<string> {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO project_folders (project_id, parent_folder_id, name) VALUES ($1, $2, $3) RETURNING id`,
      [projectId, parentFolderId, name],
    );
    const id = res.rows[0]?.id;
    if (!id) throw new Error("folder insert returned no id");
    return id;
  }

  const seed = (project: { task: string; session: string; root: string }) =>
    seedWorkspaceFromTask(pool, { taskId: project.task, sessionId: project.session, cwdPath: project.root });

  async function addDependencyTree(projectId: string, folders: number): Promise<string> {
    const modules = await addFolder(projectId, "node_modules", null);
    await pool.query(
      `INSERT INTO project_folders (project_id, parent_folder_id, name)
       SELECT $1, $2, 'pkg-' || g FROM generate_series(1, $3::int) AS g`,
      [projectId, modules, folders],
    );
    return modules;
  }

  test("a project with no config gets nothing written and every folder copied", async () => {
    const project = await createProject();
    const modules = await addDependencyTree(project.project, 3);
    await addFilesRow(project.project, "index.js", modules, "module.exports = {}");
    await addFilesRow(project.project, "readme.md", null, "# hello");

    await seed(project);

    expect(await pathExists(join(project.root, RUNTIME_CONFIG))).toBe(false);
    expect(await readFile(join(project.root, "node_modules/index.js"), "utf8")).toBe("module.exports = {}");
    expect(await pathExists(join(project.root, "node_modules/pkg-3"))).toBe(true);
    expect(await readFile(join(project.root, "readme.md"), "utf8")).toBe("# hello");
  });

  test("a dependency tree over the folder limit loads when the user ignored it, and their config is untouched", async () => {
    const project = await createProject();
    // Just over the limit: every folder row costs teardown time, because the
    // cascade from teams deletes folders one parent lookup at a time.
    const modules = await addDependencyTree(project.project, WORKSPACE_ROLLOUT_MAX_ENTRIES + 1);
    // No ANALYZE on purpose: a sync that just wrote these rows has no planner
    // statistics either, and seeding must stay fast without them.
    const pkg = await addFolder(project.project, "react", modules);
    await addFilesRow(project.project, "index.js", pkg, "module.exports = {}");
    const src = await addFolder(project.project, "src", null);
    await addFilesRow(project.project, "app.ts", src, "export const files = 1;");
    await addFilesRow(project.project, "readme.md", null, "# hello");
    const userConfig = '{\n    "dev_command": "bun run dev",\n    "ignore": ["node_modules/"]\n}\n';
    await writeFile(join(project.root, RUNTIME_CONFIG), userConfig, "utf8");
    await mkdir(join(project.root, "src"), { recursive: true });
    await writeFile(join(project.root, "src/app.ts"), "export const host = 1;", "utf8");

    await seed(project);

    expect(await readFile(join(project.root, RUNTIME_CONFIG), "utf8")).toBe(userConfig);
    expect(await pathExists(join(project.root, "node_modules"))).toBe(false);
    expect(await readFile(join(project.root, "readme.md"), "utf8")).toBe("# hello");
    expect(await readFile(join(project.root, "src/app.ts"), "utf8")).toBe("export const host = 1;");
  }, 30_000);

  test("an explicit empty list copies everything and stays exactly as written", async () => {
    const project = await createProject();
    const modules = await addDependencyTree(project.project, 2);
    await addFilesRow(project.project, "index.js", modules, "module.exports = {}");
    const userConfig = JSON.stringify({ ignore: [] });
    await writeFile(join(project.root, RUNTIME_CONFIG), userConfig, "utf8");

    await seed(project);

    expect(await readFile(join(project.root, RUNTIME_CONFIG), "utf8")).toBe(userConfig);
    expect(await readFile(join(project.root, "node_modules/index.js"), "utf8")).toBe("module.exports = {}");
  });

  test("a later negation keeps its folder while an overridable rule still prunes in a bounded folder query", async () => {
    const project = await createProject();
    // `*_modules` is overridable by the later `!keep_modules`, so it can only be
    // pruned by the ordered verdict itself, not by a negation-free shortcut.
    await addDependencyTree(project.project, 3);
    await addFolder(project.project, "keep_modules", null);
    await addFolder(project.project, "cache-drop", null);
    await writeFile(
      join(project.root, RUNTIME_CONFIG),
      JSON.stringify({ ignore: ["*_modules", "cache-*", "!keep_modules"] }),
      "utf8",
    );

    const folderQueryLimits: unknown[] = [];
    const originalQuery = pool.query.bind(pool);
    pool.query = (async (sql: unknown, params?: unknown[]) => {
      if (typeof sql === "string" && sql.includes("WITH RECURSIVE live_folder_paths")) {
        folderQueryLimits.push(params?.at(-1));
      }
      return originalQuery(sql as string, params as unknown[]);
    }) as typeof pool.query;
    try {
      await seed(project);
    } finally {
      pool.query = originalQuery;
    }

    expect(await pathExists(join(project.root, "keep_modules"))).toBe(true);
    expect(await pathExists(join(project.root, "cache-drop"))).toBe(false);
    expect(await pathExists(join(project.root, "node_modules"))).toBe(false);
    // The cap stays a LIMIT on kept folders even when a `!` overlaps a rule.
    expect(folderQueryLimits).toEqual([WORKSPACE_ROLLOUT_MAX_ENTRIES + 1]);
  });

  test("the seed's SQL folder walk gives the host matcher's verdict for every folder", async () => {
    const project = await createProject();
    const tree = [
      ...["abc", "abd", "abd/x", "src", "src/b", "src/b/c", "src/d"],
      ...["build", "build/keep", "keep", "lib", "lib/x_y", "lib/xzy"],
    ];
    const ids = new Map<string, string>();
    for (const path of tree) {
      const slash = path.lastIndexOf("/");
      const parent = slash === -1 ? null : (ids.get(path.slice(0, slash)) ?? null);
      ids.set(path, await addFolder(project.project, path.slice(slash + 1), parent));
    }
    const ignore = ["a*", "!abc", "/src/b", "!src/b/c", "!src/d", "build", "!keep", "lib/", "!lib", "x_y"];
    await writeFile(join(project.root, RUNTIME_CONFIG), JSON.stringify({ ignore }), "utf8");

    await seed(project);

    const rules = compileWorkspaceIgnoreEntries(ignore, [RUNTIME_CONFIG]).rules;
    const hostKept = tree.filter((path) => !matchesWorkspaceIgnoreRules(path, rules, true));
    expect(hostKept).toEqual(["abc", "src", "src/d", "keep", "lib", "lib/xzy"]);
    for (const path of tree) {
      expect(await pathExists(join(project.root, path)), path).toBe(hostKept.includes(path));
    }
  });

  test("a fresh host tree honors the ignore list saved in Files", async () => {
    // Files already holds a complete config, but the host copy does not exist
    // yet (import, host rebuild): the folder pass must still prune node_modules.
    const project = await createProject();
    const filesConfig = JSON.stringify({ ignore: ["node_modules/"] });
    await addFilesRow(project.project, RUNTIME_CONFIG, null, filesConfig);
    // A small tree is enough: node_modules exists in Files, so it reaches the
    // host unless the Files copy of the config was read. The over-limit case
    // is the test above.
    await addDependencyTree(project.project, 3);
    await addFilesRow(project.project, "readme.md", null, "# hello");

    await seed(project);

    expect(await pathExists(join(project.root, "node_modules"))).toBe(false);
    expect(await readFile(join(project.root, "readme.md"), "utf8")).toBe("# hello");
    expect(await readFile(join(project.root, RUNTIME_CONFIG), "utf8")).toBe(filesConfig);
  }, 30_000);

  test("a fresh host tree honors a nested ignore file the Files config points at", async () => {
    const project = await createProject();
    const filesConfig = JSON.stringify({ ignore: ".studio-ignore/rules" });
    await addFilesRow(project.project, RUNTIME_CONFIG, null, filesConfig);
    const rulesFolder = await addFolder(project.project, ".studio-ignore", null);
    await addFilesRow(project.project, "rules", rulesFolder, "node_modules/\n");
    await addDependencyTree(project.project, 3);
    await addFilesRow(project.project, "readme.md", null, "# hello");

    await seed(project);

    expect(await pathExists(join(project.root, "node_modules"))).toBe(false);
    expect(await readFile(join(project.root, "readme.md"), "utf8")).toBe("# hello");
  });

  // 68 folders is the test fixture that failed every turn of its project;
  // 200 is past the database's old 100-ancestor folder check as well.
  for (const depth of [68, 200]) {
    test(`a file ${depth} folders deep seeds the turn's workspace at its full path`, async () => {
      const project = await createProject();
      // One statement with triggers off. The folder-loop trigger looks up every
      // ancestor of every row (as it always has), and on a CI runner, after the
      // 20,001-folder test above, 200 one-by-one inserts took 27 s and 68 took
      // 3 s. This test is about seeding; the trigger at this depth is proven in
      // drive-folder-and-move.db.test.ts.
      const ids = Array.from({ length: depth }, () => randomUUID());
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query(
          `INSERT INTO project_folders (id, project_id, parent_folder_id, name)
           SELECT id, $1, parent, name
             FROM unnest($2::uuid[], $3::uuid[], $4::text[]) AS chain(id, parent, name)`,
          [
            project.project,
            ids,
            ids.map((_, index) => (index === 0 ? null : ids[index - 1])),
            ids.map((_, index) => `d${index + 1}`),
          ],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      const deep = await addFilesRow(project.project, "deep.txt", ids.at(-1) as string, "deep");
      const path = `${Array.from({ length: depth }, (_, index) => `d${index + 1}`).join("/")}/deep.txt`;

      expect((await loadCanonicalProjectFilePaths(pool, project.project, [deep])).paths.get(deep)).toBe(path);
      await seed(project);
      expect(await readFile(join(project.root, path), "utf8")).toBe("deep");
    });
  }

  test("a parent loop in the folder rows ends the seed's folder walk", async () => {
    const project = await createProject();
    const a = await addFolder(project.project, "a", null);
    const b = await addFolder(project.project, "b", a);
    const c = await addFolder(project.project, "c", b);
    await addFilesRow(project.project, "top.txt", null, "top");
    // The database refuses a loop, so make one with triggers off for this one transaction.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Replica mode skips triggers for this transaction only; nothing else sees it.
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(`UPDATE project_folders SET parent_folder_id = $2 WHERE id = $1`, [a, c]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    await seed(project);
    expect(await readFile(join(project.root, "top.txt"), "utf8")).toBe("top");
    expect(await pathExists(join(project.root, "a"))).toBe(false);
  });

  test("a file's path is built upward from its own folder and needs a fully live chain", async () => {
    const project = await createProject();
    const a = await addFolder(project.project, "a", null);
    const b = await addFolder(project.project, "b", a);
    const c = await addFolder(project.project, "c", b);
    const deep = await addFilesRow(project.project, "deep.txt", c, "deep");
    const top = await addFilesRow(project.project, "top.txt", null, "top");

    const resolved = await loadCanonicalProjectFilePaths(pool, project.project, [deep, top]);
    expect(resolved.paths).toEqual(
      new Map([
        [deep, "a/b/c/deep.txt"],
        [top, "top.txt"],
      ]),
    );

    await pool.query(`UPDATE project_folders SET deleted_at = now() WHERE id = $1`, [b]);
    await expect(loadCanonicalProjectFilePaths(pool, project.project, [deep])).rejects.toThrow(
      "PROJECT_WORKSPACE_CANONICAL_PATH_UNRESOLVED",
    );
  });
});

async function pathExists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}
