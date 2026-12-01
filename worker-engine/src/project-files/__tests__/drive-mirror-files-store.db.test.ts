/**
 * The real Files store behind the one-way Drive mirror: the refresh drives it
 * against a fake Drive on a rollout-fenced project and reads durable rows back.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { authorizeWorkspaceSyncProjection } from "@/agent/workspace-sync-admission.ts";
import { refreshFilesMirror } from "@/queue/turn-workspace-export.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "@/sandbox/project-drive-access.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  clearOwedDriveRows,
  createDriveMirrorFilesStore,
  inDriveMirrorProjection,
  listOwedDriveRows,
  listRecoveryPathHistories,
  recordBootstrapSkippedRows,
} from "../drive-mirror-files-store.ts";
import { configureDriveWriteThrough, openFilesWrite, renameFilesRowThen } from "../drive-write-through.ts";

const available = await isDbReachable();
const enc = (text: string) => new TextEncoder().encode(text);

describe.skipIf(!available)("Drive mirror Files store", () => {
  let pool: PgPool;
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const objects = new Map<string, Uint8Array>();
  const storage: StorageDriver = {
    kind: "local",
    put: async (key, stream) => {
      objects.set(key, new Uint8Array(await new Response(stream).arrayBuffer()));
      return { etag: "synthetic" };
    },
    getStream: async (key) => {
      const body = new Response(Buffer.from(objects.get(key) ?? new Uint8Array())).body;
      if (!body) throw new Error("Missing synthetic stream");
      return body;
    },
    head: async () => null,
    delete: async () => {},
    copy: async () => {},
  };

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1::uuid, 'drive-mirror', $1::text)`, [teamId]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'drive-mirror', $3)`,
      [userId, `drive-mirror-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'drive-mirror', $3, 'private', 'edit', $4, TRUE)`,
      [projectId, teamId, `drive-mirror-${projectId}`, userId],
    );
    // The rollout fence refuses unadmitted project-file mutation; the store must pass it.
    await pool.query(
      `INSERT INTO project_workspace_rollout_state (
         project_id, operation_id, cohort_key, origin, state, quiesced_at, apply_started_at, applied_at, enabled_at
       ) VALUES ($1, $2, 'manual', 'migrated_project', 'enabled', NOW(), NOW(), NOW(), NOW())`,
      [projectId, randomUUID()],
    );
  });

  afterAll(async () => {
    await pool?.query(`DELETE FROM project_workspace_rollout_state WHERE project_id = $1`, [projectId]).catch(() => {});
    await pool?.query(`DELETE FROM teams WHERE id = $1`, [teamId]).catch(() => {});
  });

  async function rows() {
    const store = createDriveMirrorFilesStore(pool, storage);
    return new Map((await store.listLiveRows(projectId, { kind: "project" })).map((row) => [row.path, row]));
  }

  test("adds, edits, trashes, undeletes and marks stale under compare-and-set", async () => {
    const fake = createFakeProjectDriveAccess({ driveId: "drive_db" });
    await fake.access.writeBootstrappedDriveId(projectId, "drive_db");
    const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
    const store = createDriveMirrorFilesStore(pool, storage);
    const refresh = () => refreshFilesMirror({ lease, access: fake.access, store, scope: { kind: "project" } });

    await lease.writeFile("src/app.ts", enc("v1"));
    await lease.writeFile("notes.md", enc("notes"));
    expect((await refresh()).writtenPaths.sort()).toEqual(["notes.md", "src/app.ts"]);
    const first = await rows();
    expect(first.get("src/app.ts")?.checksum).toBeTruthy();

    await lease.writeFile("src/app.ts", enc("v2"));
    await lease.remove("notes.md");
    const second = await refresh();
    expect(second.writtenPaths).toEqual(["src/app.ts"]);
    expect(second.trashedPaths).toEqual(["notes.md"]);
    const after = await rows();
    expect(after.get("src/app.ts")?.versionId).not.toBe(first.get("src/app.ts")?.versionId);
    expect(after.has("notes.md")).toBe(false);

    // Every Files version's bytes are known by file id, and only inside the project.
    const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    const appId = after.get("src/app.ts")?.fileId ?? "";
    expect((await store.listVersionChecksums(projectId, [appId])).get(appId)?.sort()).toEqual(
      [sha("v1"), sha("v2")].sort(),
    );
    expect((await store.listVersionChecksums(randomUUID(), [appId])).size).toBe(0);

    // A stale baseline loses cleanly: nothing is written or trashed.
    const staleVersion = first.get("src/app.ts")?.versionId ?? null;
    const fileId = first.get("src/app.ts")?.fileId ?? "";
    expect(
      await store.writeVersion({ projectId, path: "src/app.ts", bytes: enc("v0"), expectedVersionId: staleVersion }),
    ).toBe("conflict");
    expect(await store.trash({ projectId, fileId, path: "src/app.ts", expectedVersionId: staleVersion })).toBe(
      "conflict",
    );
    expect(
      await store.writeVersion({ projectId, path: "brand-new.txt", bytes: enc("x"), expectedVersionId: "x" }),
    ).toBe("conflict");

    // A path the Drive has again comes back on the same row.
    await lease.writeFile("notes.md", enc("notes again"));
    await refresh();
    expect((await rows()).get("notes.md")?.fileId).toBe(first.get("notes.md")?.fileId);

    const current = (await rows()).get("src/app.ts");
    expect(
      await store.recordOverCap({
        projectId,
        fileId: current?.fileId ?? "",
        expectedVersionId: current?.versionId ?? null,
        seen: { versionId: current?.versionId ?? null, size: 9, mtimeMs: 7 },
        stale: true,
      }),
    ).toBe("recorded");
    const marked = (await rows()).get("src/app.ts");
    expect(marked?.stale).toBe(true);
    expect(marked?.seen).toEqual({ versionId: current?.versionId ?? null, size: 9, mtimeMs: 7 });
    // A user's newer version (the Files content edit keeps the row's metadata) clears the stale mark.
    const newer = randomUUID();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await authorizeWorkspaceSyncProjection(client);
      await client.query(
        `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes)
         SELECT $1, $2, max(version_number) + 1, 'user/newer', 5 FROM project_file_versions WHERE file_id = $2`,
        [newer, current?.fileId],
      );
      await client.query(`UPDATE project_files SET current_version_id = $1 WHERE id = $2`, [newer, current?.fileId]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect((await rows()).get("src/app.ts")?.stale).toBe(false);
    expect((await store.listLiveRows(projectId, { kind: "paths", paths: ["SRC"] })).map((r) => r.path)).toEqual([
      "src/app.ts",
    ]);
  });

  test("an empty Drive file (.gitkeep, __init__.py) reaches Files", async () => {
    const fake = createFakeProjectDriveAccess({ driveId: "drive_db" });
    await fake.access.writeBootstrappedDriveId(projectId, "drive_db");
    const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
    const store = createDriveMirrorFilesStore(pool, storage);
    await lease.writeFile("pkg/__init__.py", new Uint8Array());
    const result = await refreshFilesMirror({ lease, access: fake.access, store, scope: { kind: "project" } });
    expect(result.writtenPaths).toEqual(["pkg/__init__.py"]);
    expect((await rows()).get("pkg/__init__.py")?.sizeBytes).toBe(0);
  });

  test("a Drive file at any folder depth reaches Files and reads back at its full path", async () => {
    const fake = createFakeProjectDriveAccess({ driveId: "drive_db" });
    await fake.access.writeBootstrappedDriveId(projectId, "drive_db");
    const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
    const store = createDriveMirrorFilesStore(pool, storage);
    // 68 folders is the test fixture that failed every turn of its project;
    // 200 is past the database's old 100-ancestor folder check as well.
    const deep = (folders: number) =>
      `deep-${folders}/${Array.from({ length: folders - 1 }, (_, index) => `d${index + 1}`).join("/")}/file.txt`;
    const paths = [deep(68), deep(200)];
    for (const path of paths) await lease.writeFile(path, enc(path));
    const result = await refreshFilesMirror({ lease, access: fake.access, store, scope: { kind: "project" } });
    expect(result.writtenPaths.sort()).toEqual([...paths].sort());
    expect(result.skippedPaths).toEqual([]);
    const live = await rows();
    for (const path of paths) expect(live.get(path)?.path).toBe(path);
    const scoped = await store.listLiveRows(projectId, { kind: "paths", paths: ["deep-200"] });
    expect(scoped.map((row) => row.path)).toEqual([deep(200)]);
  });

  test("a mirrored version remembers whose Drive file it copied; the next version without an owner does not inherit it", async () => {
    const store = createDriveMirrorFilesStore(pool, storage);
    await store.writeVersion({
      projectId,
      path: "owner/a.css",
      bytes: enc("chat"),
      expectedVersionId: null,
      ownerUid: 2001,
    });
    const mirrored = (await rows()).get("owner/a.css");
    expect(mirrored?.mirroredFromUid).toBe(2001);
    await store.writeVersion({
      projectId,
      path: "owner/a.css",
      bytes: enc("unknown writer"),
      expectedVersionId: mirrored?.versionId ?? null,
    });
    expect((await rows()).get("owner/a.css")?.mirroredFromUid).toBeUndefined();
  });

  // Files names are unique ignoring case, so the mirror used to match a Drive
  // path to a row of any case: a case-only rename never reached the row, and
  // two case-variants on the Drive took turns writing the same row.
  test("a case-only rename reaches the row and its folder; case-variants never flip the row", async () => {
    const fake = createFakeProjectDriveAccess({ driveId: "drive_db" });
    await fake.access.writeBootstrappedDriveId(projectId, "drive_db");
    const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
    const store = createDriveMirrorFilesStore(pool, storage);
    const refresh = () => refreshFilesMirror({ lease, access: fake.access, store, scope: { kind: "project" } });

    await lease.writeFile("Docs/readme.md", enc("hello"));
    await refresh();
    const before = (await rows()).get("Docs/readme.md");
    expect(before).toBeTruthy();

    await lease.rename("Docs", "docs");
    await lease.rename("docs/readme.md", "docs/README.md");
    const renamed = await refresh();
    expect(renamed.trashedPaths).toEqual([]);
    const after = await rows();
    expect(after.has("Docs/readme.md")).toBe(false);
    expect(after.get("docs/README.md")?.fileId).toBe(before?.fileId);
    expect(after.get("docs/README.md")?.versionId).toBe(before?.versionId);

    await lease.writeFile("docs/readme.md", enc("a variant"));
    for (let round = 0; round < 2; round++) {
      const result = await refresh();
      expect(result.skippedPaths).toEqual(["docs/readme.md"]);
      expect(result.writtenPaths).toEqual([]);
      expect((await rows()).get("docs/README.md")?.versionId).toBe(before?.versionId);
    }
  });

  // A refresh after one Files save used to load and resolve every file of the project.
  test("a paths refresh resolves only the rows under its paths, not the whole project", async () => {
    const fake = createFakeProjectDriveAccess({ driveId: "drive_db" });
    await fake.access.writeBootstrappedDriveId(projectId, "drive_db");
    const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
    const store = createDriveMirrorFilesStore(pool, storage);
    for (let index = 0; index < 20; index++) await lease.writeFile(`bulk/f${index}.txt`, enc(`${index}`));
    await lease.writeFile("Web/Pages/Home.html", enc("home"));
    await lease.writeFile("Web/Pages/about.html", enc("about"));
    await lease.writeFile("Web/other.css", enc("css"));
    await refreshFilesMirror({ lease, access: fake.access, store, scope: { kind: "project" } });
    // Generated media names carry a sub-path with no folder row.
    await store.writeVersion({ projectId, path: "img-1.png", bytes: enc("png"), expectedVersionId: null });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await authorizeWorkspaceSyncProjection(client);
      await client.query(
        `UPDATE project_files SET name = 'images/img-1.png'
          WHERE project_id = $1 AND parent_folder_id IS NULL AND name = 'img-1.png'`,
        [projectId],
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    const resolved: number[] = [];
    const counting = new Proxy(pool, {
      get(target, key) {
        if (key !== "query") return Reflect.get(target, key);
        return (sql: string, params?: unknown[]) => {
          if (typeof sql === "string" && sql.includes("WITH RECURSIVE requested")) {
            resolved.push((params?.[1] as unknown[]).length);
          }
          return target.query(sql, params);
        };
      },
    }) as PgPool;
    const scoped = createDriveMirrorFilesStore(counting, storage);
    const paths = async (roots: string[]) =>
      (await scoped.listLiveRows(projectId, { kind: "paths", paths: roots })).map((row) => row.path).sort();

    expect(await paths(["web/pages/home.html"])).toEqual(["Web/Pages/Home.html"]);
    expect(resolved).toEqual([1]);
    expect(await paths(["WEB/pages"])).toEqual(["Web/Pages/Home.html", "Web/Pages/about.html"].sort());
    expect(await paths(["web"])).toEqual(["Web/Pages/Home.html", "Web/Pages/about.html", "Web/other.css"].sort());
    expect(await paths(["images/img-1.png", "images"])).toEqual(["images/img-1.png"]);
    expect(await paths(["missing/file.txt"])).toEqual([]);
    expect(resolved.every((count) => count <= 3)).toBe(true);
  });
  // A Files rename keeps the row's version, so a whole-project refresh that
  // listed the row under its old name, then scanned the Drive after the rename,
  // found the old name gone and trashed the file the user had just renamed.
  test("a file or folder renamed in Files during a whole-project scan stays in Files", async () => {
    const fake = createFakeProjectDriveAccess({ driveId: "drive_db" });
    await fake.access.writeBootstrappedDriveId(projectId, "drive_db");
    const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
    const store = createDriveMirrorFilesStore(pool, storage);
    await lease.writeFile("draft.md", enc("draft"));
    await lease.writeFile("sketches/logo.svg", enc("<svg/>"));
    await refreshFilesMirror({ lease, access: fake.access, store, scope: { kind: "project" } });
    const before = await rows();

    // What the Files rename route does: rename on the Drive, then the row (same version).
    const renameInFiles = async () => {
      await lease.rename("draft.md", "final.md");
      await lease.rename("sketches", "brand");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await authorizeWorkspaceSyncProjection(client);
        await client.query(`UPDATE project_files SET name = 'final.md' WHERE id = $1`, [
          before.get("draft.md")?.fileId,
        ]);
        await client.query(`UPDATE project_folders SET name = 'brand' WHERE project_id = $1 AND name = 'sketches'`, [
          projectId,
        ]);
        await client.query("COMMIT");
      } finally {
        client.release();
      }
    };
    const renamingLease = new Proxy(lease, {
      get(target, key) {
        if (key !== "scan") return Reflect.get(target, key);
        return async (input: Parameters<typeof lease.scan>[0]) => {
          await renameInFiles();
          return target.scan(input);
        };
      },
    });
    const result = await refreshFilesMirror({
      lease: renamingLease,
      access: fake.access,
      store,
      scope: { kind: "project" },
    });

    expect(result.trashedPaths).toEqual([]);
    const after = await rows();
    expect(after.get("final.md")?.fileId).toBe(before.get("draft.md")?.fileId);
    expect(after.get("final.md")?.versionId).toBe(before.get("draft.md")?.versionId);
    expect(after.get("brand/logo.svg")?.fileId).toBe(before.get("sketches/logo.svg")?.fileId);
  });

  // A Files rename changes the Drive first and Files second. A whole-project
  // refresh that listed Files before the rename and scanned the Drive between
  // the two steps wrote the new name as a second row, so the rename's own update
  // hit the unique name and rolled the Drive back, and trashed the listed row.
  for (const target of [
    { kind: "file", from: "notes.md", to: "notes-final.md", listed: "notes.md", renamed: "notes-final.md" },
    { kind: "folder", from: "drafts", to: "archive", listed: "drafts/cover.svg", renamed: "archive/cover.svg" },
  ] as const) {
    test(`a refresh that scans between a Files ${target.kind} rename's Drive and Files steps keeps the file`, async () => {
      const fake = createFakeProjectDriveAccess({ driveId: "drive_db" });
      await fake.access.writeBootstrappedDriveId(projectId, "drive_db");
      const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
      const store = createDriveMirrorFilesStore(pool, storage);
      await lease.writeFile(target.listed, enc(target.kind));
      await refreshFilesMirror({ lease, access: fake.access, store, scope: { kind: "project" } });
      const before = (await rows()).get(target.listed);
      if (!before) throw new Error(`${target.listed} never reached Files`);

      configureDriveWriteThrough({
        access: fake.access,
        isProjectOnDrive: async () => true,
        holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
        refreshMirror: async () => {},
        proxyOrigin: "https://worker.somic.test",
      });
      let refresh: ReturnType<typeof refreshFilesMirror> | undefined;
      try {
        await using filesWrite = await openFilesWrite(projectId);
        if (!filesWrite.drive) throw new Error("the project is on its Drive");
        await renameFilesRowThen(
          pool,
          filesWrite.drive,
          projectId,
          target,
          async (client) => {
            // The Drive has the new name; Files still lists the old one.
            refresh = refreshFilesMirror({ lease, access: fake.access, store, scope: { kind: "project" } });
            await waitForAdvisoryLockWaiter();
            await authorizeWorkspaceSyncProjection(client as PoolClient);
            if (target.kind === "file") {
              await client.query(
                `UPDATE project_files SET name = $2, metadata = metadata || jsonb_build_object('source_path', $2::text)
                  WHERE id = $1`,
                [before.fileId, target.to],
              );
            } else {
              await client.query(
                `UPDATE project_folders SET name = $3 WHERE project_id = $1 AND name = $2 AND deleted_at IS NULL`,
                [projectId, target.from, target.to],
              );
            }
          },
          async () => [],
        );
      } finally {
        configureDriveWriteThrough(null);
      }

      const result = await refresh;
      expect(result?.trashedPaths).toEqual([]);
      const after = await rows();
      expect(after.has(target.listed)).toBe(false);
      expect(after.get(target.renamed)?.fileId).toBe(before.fileId);
      expect(after.get(target.renamed)?.versionId).toBe(before.versionId);
      expect(fake.paths(projectId)).toContain(target.renamed);
    });
  }

  /** Resolves once a transaction waits on an advisory lock: the refresh is parked behind the rename. */
  async function waitForAdvisoryLockWaiter(): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt++) {
      const waiting = await pool.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`);
      if (waiting.rows.length > 0) return;
      await Bun.sleep(10);
    }
  }

  // A link row (a URL, a Figma link) has no bytes and no Drive copy: every full
  // refresh used to list it, miss it on the Drive, and trash it.
  test("a full refresh never trashes a link row or a row with no stored version", async () => {
    const fake = createFakeProjectDriveAccess({ driveId: "drive_db" });
    await fake.access.writeBootstrappedDriveId(projectId, "drive_db");
    const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
    const store = createDriveMirrorFilesStore(pool, storage);
    const [linkId, figmaId, legacyId] = [randomUUID(), randomUUID(), randomUUID()];
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await authorizeWorkspaceSyncProjection(client);
      await client.query(
        `INSERT INTO project_files (id, project_id, kind, name, external_url, upload_status)
       VALUES ($1, $3, 'link', 'example.com', 'https://example.com', 'active'),
              ($2, $3, 'link', 'Figma design', 'https://www.figma.com/design/abc', 'active')`,
        [linkId, figmaId, projectId],
      );
      await client.query(
        `INSERT INTO project_files (id, project_id, kind, name, storage_path, size_bytes, upload_status)
       VALUES ($1, $2, 'file', 'legacy.bin', 'legacy/key', 3, 'active')`,
        [legacyId, projectId],
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const listed = (await store.listLiveRows(projectId, { kind: "project" })).map((row) => row.fileId);
    expect(listed).not.toContain(linkId);
    expect(listed).not.toContain(legacyId);

    const result = await refreshFilesMirror({ lease, access: fake.access, store, scope: { kind: "project" } });
    expect(result.trashSkipped).toBe(false);
    const live = await pool.query<{ id: string }>(
      `SELECT id::text FROM project_files WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
      [[linkId, figmaId, legacyId]],
    );
    expect(live.rows.map((row) => row.id).sort()).toEqual([linkId, figmaId, legacyId].sort());
  });

  describe("a crash recovery without its push baseline", () => {
    const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    const sorted = (set: ReadonlySet<string> | undefined) => [...(set ?? [])].sort();

    async function startTurn(): Promise<{ sessionId: string; turnId: string }> {
      const taskId = randomUUID();
      const sessionId = randomUUID();
      const turnId = randomUUID();
      await pool.query(
        `INSERT INTO tasks (id, title, status, team_id, created_by) VALUES ($1, 'r', 'running', $2, $3)`,
        [taskId, teamId, userId],
      );
      await pool.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status) VALUES ($1, $2, 'cursor', '/tmp/r', 'running')`,
        [sessionId, taskId],
      );
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', '{"type":"message","role":"user","text":"go"}'::jsonb)`,
        [turnId, sessionId],
      );
      return { sessionId, turnId };
    }

    async function mirror() {
      const fake = createFakeProjectDriveAccess({ driveId: "drive_db" });
      await fake.access.writeBootstrappedDriveId(projectId, "drive_db");
      const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
      const store = createDriveMirrorFilesStore(pool, storage);
      const refresh = () => refreshFilesMirror({ lease, access: fake.access, store, scope: { kind: "project" } });
      return { lease, refresh };
    }

    test("pushable versions start at the version current when the turn started; older ones are only restorable", async () => {
      const { lease, refresh } = await mirror();
      await lease.writeFile("history/a.txt", enc("first"));
      await refresh();
      await lease.writeFile("history/a.txt", enc("pushed"));
      await refresh();
      const turn = await startTurn();
      await lease.writeFile("history/a.txt", enc("sibling"));
      await refresh();

      const histories = await listRecoveryPathHistories(pool, { projectId, ...turn, paths: ["History/A.txt"] });
      const a = histories.get("history/a.txt");
      // The agent restoring "first" on purpose is its own work, not a stale copy.
      expect(sorted(a?.pushable)).toEqual([sha("pushed"), sha("sibling")].sort());
      expect(sorted(a?.restorable)).toEqual([sha("first"), sha("pushed"), sha("sibling")].sort());
      // A turn with no recorded start has no history to judge by.
      expect(
        (await listRecoveryPathHistories(pool, { projectId, ...turn, turnId: randomUUID(), paths: ["history/a.txt"] }))
          .size,
      ).toBe(0);
    });

    test("the turn's first checkout, closer to the push, starts the window when it exists", async () => {
      const { lease, refresh } = await mirror();
      await lease.writeFile("checkout/a.txt", enc("before message"));
      await refresh();
      const turn = await startTurn();
      await lease.writeFile("checkout/a.txt", enc("queued meanwhile"));
      await refresh();
      await pool.query(`INSERT INTO sandbox_turn_admissions (session_id, turn_id) VALUES ($1, $2)`, [
        turn.sessionId,
        turn.turnId,
      ]);
      const histories = await listRecoveryPathHistories(pool, { projectId, ...turn, paths: ["checkout/a.txt"] });
      expect(sorted(histories.get("checkout/a.txt")?.pushable)).toEqual([sha("queued meanwhile")]);
    });

    test("looks up only the pulled paths, and an unresolvable file elsewhere cannot fail it", async () => {
      const { lease, refresh } = await mirror();
      await lease.writeFile("scope/a.txt", enc("a"));
      await lease.writeFile("scope/other.txt", enc("other"));
      await lease.writeFile("broken/a.txt", enc("broken"));
      await refresh();
      // Another chat's file whose stored name no longer resolves to a safe path.
      const rename = (name: string) =>
        inDriveMirrorProjection(pool, (client) =>
          client.query(
            `UPDATE project_files SET name = $2
              WHERE project_id = $1 AND id = (
                SELECT pf.id FROM project_files pf JOIN project_folders f ON f.id = pf.parent_folder_id
                 WHERE pf.project_id = $1 AND f.name = 'broken' AND pf.deleted_at IS NULL)`,
            [projectId, name],
          ),
        );
      await rename("x/../a.txt");
      try {
        const turn = await startTurn();
        const histories = await listRecoveryPathHistories(pool, { projectId, ...turn, paths: ["scope/a.txt"] });
        expect([...histories.keys()]).toEqual(["scope/a.txt"]);
        expect(sorted(histories.get("scope/a.txt")?.pushable)).toEqual([sha("a")]);
        // A pulled path Files cannot resolve simply has no history: recovery keeps the host copy.
        expect((await listRecoveryPathHistories(pool, { projectId, ...turn, paths: ["broken/a.txt"] })).size).toBe(0);
      } finally {
        await rename("a.txt");
      }
    });

    test("reads only files whose name could match a pulled path, not the project's whole inventory", async () => {
      const { lease, refresh } = await mirror();
      await lease.writeFile("bound/A.txt", enc("a"));
      // Files keep their own case and normalization: upper-case Cyrillic, decomposed é.
      await lease.writeFile("bound/ОТЧЁТ.md", enc("report"));
      await lease.writeFile("bound/RE\u0301SUME\u0301.txt", enc("resume"));
      // A supplementary-plane case pair (Deseret capital letters).
      await lease.writeFile("bound/\u{10400}\u{10401}.txt", enc("deseret"));
      for (let i = 0; i < 5; i++) await lease.writeFile(`bound/other-${i}.txt`, enc(`o${i}`));
      for (let i = 0; i < 8; i++) await lease.writeFile(`bound/Договор-${i}.md`, enc(`d${i}`));
      for (let i = 0; i < 4; i++) await lease.writeFile(`bound/ÜBER-${i}.txt`, enc(`u${i}`));
      await refresh();
      const turn = await startTurn();
      const read: string[][] = [];
      const counting = {
        query: async (sql: string, params?: unknown[]) => {
          const result = await pool.query(sql, params);
          read.push(result.rows.map((row: { name?: string }) => row.name ?? ""));
          return result;
        },
      } as unknown as typeof pool;
      const paths = ["bound/a.txt", "bound/Отчёт.md", "bound/résumé.txt", "bound/\u{10428}\u{10429}.txt"];
      const histories = await listRecoveryPathHistories(counting, { projectId, ...turn, paths });
      expect(sorted(histories.get("bound/a.txt")?.pushable)).toEqual([sha("a")]);
      expect(sorted(histories.get("bound/отчёт.md")?.pushable)).toEqual([sha("report")]);
      expect(sorted(histories.get("bound/résumé.txt")?.pushable)).toEqual([sha("resume")]);
      expect(sorted(histories.get("bound/\u{10428}\u{10429}.txt")?.pushable)).toEqual([sha("deseret")]);
      // The first read is the candidate list: exactly the four matches, none of
      // the unrelated ASCII or non-ASCII names.
      expect(read[0]?.length).toBe(4);
    });

    test("each of many pulled paths gets only its own file's versions", async () => {
      const { lease, refresh } = await mirror();
      const names = Array.from({ length: 12 }, (_, i) => `many/f${i}.txt`);
      for (const name of names) await lease.writeFile(name, enc(`${name} v1`));
      await refresh();
      const turn = await startTurn();
      for (const name of names) await lease.writeFile(name, enc(`${name} v2`));
      await refresh();
      const histories = await listRecoveryPathHistories(pool, { projectId, ...turn, paths: names });
      expect(histories.size).toBe(names.length);
      for (const name of names) {
        expect(sorted(histories.get(name)?.pushable)).toEqual([sha(`${name} v1`), sha(`${name} v2`)].sort());
        expect(sorted(histories.get(name)?.restorable)).toEqual([sha(`${name} v1`), sha(`${name} v2`)].sort());
      }
    });

    test("matches a pulled path to Files the way Files folds names: NFC, then locale-aware lowercase", async () => {
      const { lease, refresh } = await mirror();
      // Files holds the name decomposed (NFD) and upper-case; the pull carries NFC.
      await lease.writeFile("fold/CAFÉ.TXT", enc("pushed"));
      await refresh();
      const turn = await startTurn();
      const histories = await listRecoveryPathHistories(pool, { projectId, ...turn, paths: ["fold/Café.txt"] });
      expect(sorted(histories.get("fold/café.txt")?.pushable)).toEqual([sha("pushed")]);
    });

    test("a turn that claimed the shared tree keeps it after the project's flag is turned off", async () => {
      const { lease, refresh } = await mirror();
      await lease.writeFile("flag/a.txt", enc("kept"));
      await refresh();
      const turn = await startTurn();
      await pool.query(`UPDATE projects SET workspace_model_enabled = FALSE WHERE id = $1`, [projectId]);
      try {
        const histories = await listRecoveryPathHistories(pool, { projectId, ...turn, paths: ["flag/a.txt"] });
        expect(histories.get("flag/a.txt")?.pushable.has(sha("kept"))).toBe(true);
      } finally {
        await pool.query(`UPDATE projects SET workspace_model_enabled = TRUE WHERE id = $1`, [projectId]);
      }
    });
  });

  // Prod 2026-10-06: the bootstrap marked a row owed with a bare pool write, the
  // rollout fence refused it, and every retry of the turn crashed.

  test("the owed-to-Drive mark and its clear pass the rollout fence only as the projection", async () => {
    const fake = createFakeProjectDriveAccess({ driveId: "drive_db" });
    await fake.access.writeBootstrappedDriveId(projectId, "drive_db");
    const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
    const store = createDriveMirrorFilesStore(pool, storage);
    await lease.writeFile("owed/big.bin", enc("big"));
    await refreshFilesMirror({ lease, access: fake.access, store, scope: { kind: "project" } });
    const row = (await rows()).get("owed/big.bin");
    const owed = [{ fileId: row?.fileId ?? "", versionId: row?.versionId ?? null }];
    expect(owed[0]?.versionId).not.toBeNull();

    await expect(recordBootstrapSkippedRows(pool, projectId, owed)).rejects.toThrow(
      "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED",
    );
    await inDriveMirrorProjection(pool, (client) => recordBootstrapSkippedRows(client, projectId, owed));
    expect((await listOwedDriveRows(pool, projectId)).map((owedRow) => owedRow.path)).toEqual(["owed/big.bin"]);

    await expect(clearOwedDriveRows(pool, projectId, owed)).rejects.toThrow(
      "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED",
    );
    await inDriveMirrorProjection(pool, (client) => clearOwedDriveRows(client, projectId, owed));
    expect(await listOwedDriveRows(pool, projectId)).toEqual([]);
  });
});
