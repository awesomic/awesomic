import { describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createUserAvatarHandlers } from "@/api/routes/user-avatar.ts";
import { collectAccountDeletionStoragePaths, deleteUnreferencedAccountStorage } from "./storage-cleanup.ts";

const DB_REACHABLE = await isDbReachable();
const TEST_OPERATION_ID = "11111111-1111-4111-8111-111111111111";

async function createStorageCleanupOperation(pool: Awaited<ReturnType<typeof getTestPool>>): Promise<string> {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const operation = await pool.query<{ id: string }>(
    `INSERT INTO account_deletion_operations
       (state, receipt_hash, receipt_expires_at, cleanup_checkpoint,
        admitted_at, access_revoked_at, completed_at)
     VALUES ('complete', $1, NOW() + INTERVAL '1 hour', 'complete', NOW(), NOW(), NOW())
     RETURNING id`,
    [`${nonce}${nonce}`],
  );
  return operation.rows[0]!.id;
}

describe("account deletion storage cleanup", () => {
  test("collects the current owner's Trend upload key from submitted_url", async () => {
    const itemId = "11111111-1111-4111-8111-111111111111";
    const mediaId = "22222222-2222-4222-8222-222222222222";
    const storagePath = `gallery/trends/${itemId}/${mediaId}.mp4`;
    let sql = "";
    const paths = await collectAccountDeletionStoragePaths(
      {
        async query(statement: string) {
          sql = statement;
          return { rows: [{ storage_path: storagePath }] };
        },
      } as never,
      "33333333-3333-4333-8333-333333333333",
      [],
    );
    expect(paths).toContain(storagePath);
    expect(sql).toContain("item.submitted_by = $1 OR item.added_by = $1");
    expect(sql).toContain("regexp_replace(item.submitted_url");
    expect(sql).toContain("gallery/trends/");
  });

  test("collects the personal team's versioned logo key from logo_url and its legacy key", async () => {
    let sql = "";
    await collectAccountDeletionStoragePaths(
      {
        async query(statement: string) {
          sql = statement;
          return { rows: [] };
        },
      } as never,
      "33333333-3333-4333-8333-333333333333",
      [],
    );
    expect(sql).toContain("'/logo-' ||");
    expect(sql).toContain("substring(team.logo_url FROM '^/api/teams/' || team.id::text || '/logo\\?v=(");
    expect(sql).toContain("'teams/' || team.id::text || '/logo.webp'");
    // The team logo's two keys and the brand logo's two sources.
    expect(sql.match(/team\.slug = 'personal-' \|\| \$1::text/g)).toHaveLength(4);
  });

  test("collects the personal team's brand logo keys from its saved brand and its brief plans", async () => {
    let sql = "";
    await collectAccountDeletionStoragePaths(
      {
        async query(statement: string) {
          sql = statement;
          return { rows: [] };
        },
      } as never,
      "33333333-3333-4333-8333-333333333333",
      [],
    );
    expect(sql).toContain("'/brand/logo-' ||");
    expect(sql).toContain(
      "substring(brand.logo_urls->>'primary' FROM '^/api/teams/' || team.id::text || '/brand-logo\\?v=(",
    );
    expect(sql).toContain(
      "substring(brief_plan.brand->'facts'->>'logo_url' FROM '^/api/teams/' || team.id::text || '/brand-logo\\?v=(",
    );
  });

  test.skipIf(!DB_REACHABLE)(
    "derives the personal team's brand logo keys from its saved brand and its plans",
    async () => {
      const pool = await getTestPool();
      const userId = crypto.randomUUID();
      const team = await pool.query<{ id: string }>(
        "INSERT INTO teams (name, slug, logo_url) VALUES ('Personal', $1, NULL) RETURNING id",
        [`personal-${userId}`],
      );
      const teamId = team.rows[0]!.id;
      try {
        await pool.query(`INSERT INTO brand_configs (team_id, name, logo_urls) VALUES ($1, 'Roastery', $2::jsonb)`, [
          teamId,
          JSON.stringify({ primary: `/api/teams/${teamId}/brand-logo?v=1700000000000-ab12cd34` }),
        ]);
        const paths = await collectAccountDeletionStoragePaths(pool, userId, []);
        expect(paths).toContain(`teams/${teamId}/brand/logo-1700000000000-ab12cd34`);

        // Another team's brand-logo URL never becomes one of this team's keys.
        await pool.query("UPDATE brand_configs SET logo_urls = $1::jsonb WHERE team_id = $2", [
          JSON.stringify({ primary: "/api/teams/other/brand-logo?v=../x" }),
          teamId,
        ]);
        const foreign = await collectAccountDeletionStoragePaths(pool, userId, []);
        expect(foreign.filter((path) => path.startsWith(`teams/${teamId}/brand/`))).toEqual([]);
      } finally {
        await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
      }
    },
  );

  test.skipIf(!DB_REACHABLE)("derives the personal team's logo keys from its stored logo_url", async () => {
    const pool = await getTestPool();
    const userId = crypto.randomUUID();
    const team = await pool.query<{ id: string }>(
      "INSERT INTO teams (name, slug, logo_url) VALUES ('Personal', $1, NULL) RETURNING id",
      [`personal-${userId}`],
    );
    const teamId = team.rows[0]!.id;
    try {
      await pool.query("UPDATE teams SET logo_url = $1 WHERE id = $2", [
        `/api/teams/${teamId}/logo?v=1700000000000-ab12cd34`,
        teamId,
      ]);
      const paths = await collectAccountDeletionStoragePaths(pool, userId, []);
      expect(paths).toContain(`teams/${teamId}/logo-1700000000000-ab12cd34`);
      expect(paths).toContain(`teams/${teamId}/logo.webp`);

      // A logo_url that is not this team's own logo URL never becomes a key.
      await pool.query("UPDATE teams SET logo_url = $1 WHERE id = $2", ["/api/teams/other/logo?v=../x", teamId]);
      const foreign = await collectAccountDeletionStoragePaths(pool, userId, []);
      expect(foreign.filter((path) => path.startsWith(`teams/${teamId}/logo-`))).toEqual([]);
    } finally {
      await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
    }
  });

  test("locks and checks gallery_items when fencing Trend upload blobs", async () => {
    const queries: string[] = [];
    const client = {
      async query(sql: string, params?: unknown[]) {
        queries.push(sql);
        if (sql.includes("SELECT DISTINCT storage_path")) return { rows: [] };
        if (sql.includes("INSERT INTO account_deletion_storage_reservations")) {
          return { rows: (params?.[1] as string[]).map((storage_path) => ({ storage_path })) };
        }
        return { rows: [] };
      },
      release() {},
    };
    const deleted: string[] = [];
    let present = true;
    await deleteUnreferencedAccountStorage(
      { connect: async () => client } as never,
      {
        async delete(path) {
          deleted.push(path);
          present = false;
        },
        async head() {
          return present ? { size: 1, etag: "trend", contentType: "video/mp4" } : null;
        },
      },
      TEST_OPERATION_ID,
      ["gallery/trends/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.mp4"],
    );
    expect(deleted).toHaveLength(1);
    expect(queries.find((sql) => sql.startsWith("LOCK TABLE"))).toContain("gallery_items");
    expect(queries.filter((sql) => sql.includes("FROM gallery_items")).length).toBeGreaterThan(0);
    expect(queries.join(" ")).toContain("gallery/trends/");
  });

  test("serves public avatars with a deletion-safe cache lifetime", async () => {
    const handlers = createUserAvatarHandlers({} as never, {
      async head() {
        return { size: 3, etag: "avatar", contentType: "image/webp" };
      },
      async getStream() {
        return new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            controller.close();
          },
        });
      },
      async delete() {},
      async put() {
        return { etag: "avatar" };
      },
    });
    const response = await handlers.handleGetAvatar(
      new Request("http://studio.test/users/11111111-1111-4111-8111-111111111111/avatar?v=1"),
    );
    expect(response.headers.get("cache-control")).toBe("public, max-age=300, must-revalidate");
  });

  test("checks all candidate and residual paths in one query per direction", async () => {
    const referenceQueryParams: unknown[][] = [];
    let referenceQueryCount = 0;
    const client = {
      async query(sql: string, params?: unknown[]) {
        if (sql.includes("SELECT DISTINCT storage_path")) {
          referenceQueryCount += 1;
          referenceQueryParams.push(params ?? []);
          return referenceQueryCount === 1 ? { rows: [{ storage_path: "storage/referenced.png" }] } : { rows: [] };
        }
        if (sql.includes("INSERT INTO account_deletion_storage_reservations")) {
          return {
            rows: (params?.[1] as string[]).map((storage_path) => ({ storage_path })),
          };
        }
        return { rows: [] };
      },
      release() {},
    };
    const deleted: string[] = [];

    await deleteUnreferencedAccountStorage(
      { connect: async () => client } as never,
      {
        async delete(path) {
          deleted.push(path);
        },
        async head(path) {
          return deleted.includes(path) ? null : { size: 1, etag: path, contentType: "image/png" };
        },
      },
      TEST_OPERATION_ID,
      ["storage/delete-a.png", "storage/referenced.png", "storage/delete-b.png", "storage/delete-a.png"],
    );

    expect(referenceQueryCount).toBe(2);
    expect(referenceQueryParams).toEqual([
      [["storage/delete-a.png", "storage/referenced.png", "storage/delete-b.png"]],
      [["storage/delete-a.png", "storage/delete-b.png"]],
    ]);
    expect(deleted).toEqual(["storage/delete-a.png", "storage/delete-b.png"]);
  });

  test.skipIf(!DB_REACHABLE)(
    "lets account fencing win while an avatar upload is in storage and removes the rejected blob",
    async () => {
      const pool = await getTestPool();
      const nonce = crypto.randomUUID();
      const user = await pool.query<{ id: string }>(
        "INSERT INTO users (email, password_hash, name, email_verified) VALUES ($1, 'hash', 'Avatar Writer', TRUE) RETURNING id",
        [`avatar-race-${nonce}@example.test`],
      );
      const userId = user.rows[0]!.id;
      let releaseUpload!: () => void;
      let uploadStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        uploadStarted = resolve;
      });
      const released = new Promise<void>((resolve) => {
        releaseUpload = resolve;
      });
      let writes = 0;
      let deletes = 0;
      const handlers = createUserAvatarHandlers(pool, {
        async put() {
          writes += 1;
          uploadStarted();
          await released;
          return { etag: "avatar" };
        },
        async delete() {
          deletes += 1;
        },
        async head() {
          return null;
        },
        async getStream() {
          return new ReadableStream();
        },
      });
      const ctx: AuthContext = {
        userId,
        email: `avatar-race-${nonce}@example.test`,
        name: "Avatar Writer",
        userRole: "user",
        sessionToken: "admitted-session",
        teamId: null,
        teamName: null,
        teamRole: null,
      };
      const request = () =>
        new Request("http://studio.test/auth/me/avatar", {
          method: "POST",
          headers: { "Content-Type": "image/webp" },
          body: new Uint8Array([1, 2, 3]),
        });

      try {
        const upload = handlers.handleUploadAvatar(request(), ctx);
        await started;
        let fenced = false;
        const fence = pool.query("UPDATE users SET disabled = TRUE WHERE id = $1", [userId]).finally(() => {
          fenced = true;
        });
        await Promise.race([
          fence,
          Bun.sleep(2_000).then(() => {
            throw new Error("avatar fence timed out");
          }),
        ]);
        expect(fenced).toBe(true);
        releaseUpload();
        await expect(upload).rejects.toThrow("User not found");
        expect(writes).toBe(1);
        expect(deletes).toBe(1);
        await expect(handlers.handleUploadAvatar(request(), ctx)).rejects.toThrow("User not found");
        expect(writes).toBe(2);
        expect(deletes).toBe(2);
      } finally {
        releaseUpload();
        await pool.query("DELETE FROM users WHERE id = $1", [userId]);
      }
    },
    10_000,
  );

  test.skipIf(!DB_REACHABLE)(
    "waits for a concurrent reference writer and preserves the referenced object",
    async () => {
      const pool = await getTestPool();
      const nonce = crypto.randomUUID();
      const team = await pool.query<{ id: string }>(
        "INSERT INTO teams (name, slug) VALUES ('Storage race team', $1) RETURNING id",
        [`storage-race-${nonce}`],
      );
      const user = await pool.query<{ id: string }>(
        "INSERT INTO users (email, password_hash, name, email_verified) VALUES ($1, 'hash', 'Storage Writer', TRUE) RETURNING id",
        [`storage-race-${nonce}@example.test`],
      );
      const project = await pool.query<{ id: string }>(
        "INSERT INTO projects (team_id, name, slug, visibility, created_by) VALUES ($1, 'Storage race', $2, 'private', $3) RETURNING id",
        [team.rows[0]!.id, `storage-race-${nonce}`, user.rows[0]!.id],
      );
      const storagePath = `projects/${project.rows[0]!.id}/concurrent-reference.png`;
      const operationId = await createStorageCleanupOperation(pool);
      const writer = await pool.connect();
      const deleted: string[] = [];

      try {
        await writer.query("BEGIN");
        await writer.query(
          `INSERT INTO project_files
             (project_id, kind, name, mime_type, storage_path, upload_status)
           VALUES ($1, 'generated_artifact', 'concurrent-reference.png', 'image/png', $2, 'active')`,
          [project.rows[0]!.id, storagePath],
        );

        let cleanupFinished = false;
        const cleanup = deleteUnreferencedAccountStorage(
          pool,
          {
            async delete(path) {
              deleted.push(path);
            },
            async head() {
              return null;
            },
          },
          operationId,
          [storagePath],
        ).finally(() => {
          cleanupFinished = true;
        });

        await Bun.sleep(50);
        expect(cleanupFinished).toBe(false);
        await writer.query("COMMIT");
        await cleanup;
        expect(deleted).toEqual([]);
      } finally {
        await writer.query("ROLLBACK").catch(() => {});
        writer.release();
        await pool.query("DELETE FROM account_deletion_operations WHERE id = $1", [operationId]);
        await pool.query("DELETE FROM projects WHERE id = $1", [project.rows[0]!.id]);
        await pool.query("DELETE FROM users WHERE id = $1", [user.rows[0]!.id]);
        await pool.query("DELETE FROM teams WHERE id = $1", [team.rows[0]!.id]);
      }
    },
    10_000,
  );

  test.skipIf(!DB_REACHABLE)(
    "runs storage I/O outside table locks so an unrelated project_files insert succeeds",
    async () => {
      const pool = await getTestPool();
      const nonce = crypto.randomUUID();
      const team = await pool.query<{ id: string }>(
        "INSERT INTO teams (name, slug) VALUES ('Storage remote team', $1) RETURNING id",
        [`storage-remote-${nonce}`],
      );
      const user = await pool.query<{ id: string }>(
        "INSERT INTO users (email, password_hash, name, email_verified) VALUES ($1, 'hash', 'Storage Remote', TRUE) RETURNING id",
        [`storage-remote-${nonce}@example.test`],
      );
      const project = await pool.query<{ id: string }>(
        "INSERT INTO projects (team_id, name, slug, visibility, created_by) VALUES ($1, 'Storage remote', $2, 'private', $3) RETURNING id",
        [team.rows[0]!.id, `storage-remote-${nonce}`, user.rows[0]!.id],
      );
      const storagePath = `projects/${project.rows[0]!.id}/delete-me.png`;
      const operationId = await createStorageCleanupOperation(pool);
      let remoteStarted!: () => void;
      let releaseRemote!: () => void;
      const started = new Promise<void>((resolve) => {
        remoteStarted = resolve;
      });
      const released = new Promise<void>((resolve) => {
        releaseRemote = resolve;
      });
      let releasedStorage = false;

      try {
        const cleanup = deleteUnreferencedAccountStorage(
          pool,
          {
            async delete() {
              remoteStarted();
              await released;
            },
            async head() {
              return releasedStorage ? null : { size: 1, etag: "delete-me", contentType: "image/png" };
            },
          },
          operationId,
          [storagePath],
        );
        await started;
        const probePath = `projects/${project.rows[0]!.id}/probe.png`;
        const probe = await Promise.race([
          pool.query(
            `INSERT INTO project_files
               (project_id, kind, name, mime_type, storage_path, upload_status)
             VALUES ($1, 'generated_artifact', 'probe.png', 'image/png', $2, 'active')
             RETURNING id`,
            [project.rows[0]!.id, probePath],
          ),
          Bun.sleep(2_000).then(() => {
            throw new Error("project_files probe insert was blocked by storage I/O");
          }),
        ]);
        expect(probe.rows).toHaveLength(1);
        releasedStorage = true;
        releaseRemote();
        await cleanup;
      } finally {
        releasedStorage = true;
        releaseRemote();
        await pool.query("DELETE FROM account_deletion_operations WHERE id = $1", [operationId]);
        await pool.query("DELETE FROM projects WHERE id = $1", [project.rows[0]!.id]);
        await pool.query("DELETE FROM users WHERE id = $1", [user.rows[0]!.id]);
        await pool.query("DELETE FROM teams WHERE id = $1", [team.rows[0]!.id]);
      }
    },
    10_000,
  );

  test.skipIf(!DB_REACHABLE)(
    "preserves a late reference and routes cleanup through retry",
    async () => {
      const pool = await getTestPool();
      const nonce = crypto.randomUUID();
      const team = await pool.query<{ id: string }>(
        "INSERT INTO teams (name, slug) VALUES ('Storage late team', $1) RETURNING id",
        [`storage-late-${nonce}`],
      );
      const user = await pool.query<{ id: string }>(
        "INSERT INTO users (email, password_hash, name, email_verified) VALUES ($1, 'hash', 'Storage Late', TRUE) RETURNING id",
        [`storage-late-${nonce}@example.test`],
      );
      const project = await pool.query<{ id: string }>(
        "INSERT INTO projects (team_id, name, slug, visibility, created_by) VALUES ($1, 'Storage late', $2, 'private', $3) RETURNING id",
        [team.rows[0]!.id, `storage-late-${nonce}`, user.rows[0]!.id],
      );
      const operationId = await createStorageCleanupOperation(pool);
      const storagePath = `projects/${project.rows[0]!.id}/late-reference.png`;
      let remoteStarted!: () => void;
      let releaseRemote!: () => void;
      const started = new Promise<void>((resolve) => {
        remoteStarted = resolve;
      });
      const released = new Promise<void>((resolve) => {
        releaseRemote = resolve;
      });
      let exists = true;

      try {
        const cleanup = deleteUnreferencedAccountStorage(
          pool,
          {
            async delete() {
              remoteStarted();
              await released;
              exists = false;
            },
            async head() {
              return exists ? { size: 1, etag: "late", contentType: "image/png" } : null;
            },
          },
          operationId,
          [storagePath],
        );
        await started;
        const lateReference = await pool.query<{ id: string }>(
          `INSERT INTO project_files
           (project_id, kind, name, mime_type, storage_path, upload_status)
         VALUES ($1, 'generated_artifact', 'late-reference.png', 'image/png', $2, 'active')
         RETURNING id`,
          [project.rows[0]!.id, storagePath],
        );
        releaseRemote();

        await expect(cleanup).rejects.toThrow("ACCOUNT_DELETION_STORAGE_REFERENCE_READBACK_FAILED");
        expect(
          (await pool.query("SELECT id FROM project_files WHERE id = $1", [lateReference.rows[0]!.id])).rows,
        ).toHaveLength(1);
        expect(
          (
            await pool.query("SELECT storage_path FROM account_deletion_storage_reservations WHERE operation_id = $1", [
              operationId,
            ])
          ).rows,
        ).toEqual([]);
      } finally {
        releaseRemote();
        await pool.query("DELETE FROM account_deletion_operations WHERE id = $1", [operationId]);
        await pool.query("DELETE FROM projects WHERE id = $1", [project.rows[0]!.id]);
        await pool.query("DELETE FROM users WHERE id = $1", [user.rows[0]!.id]);
        await pool.query("DELETE FROM teams WHERE id = $1", [team.rows[0]!.id]);
      }
    },
    10_000,
  );

  test.skipIf(!DB_REACHABLE)(
    "the storage fence and a concurrent user delete take shared tables in one order, so neither deadlocks",
    async () => {
      const pool = await getTestPool();
      const operationId = await createStorageCleanupOperation(pool);
      const user = await pool.query<{ id: string }>(
        "INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'Concurrent delete') RETURNING id",
        [`fence-order-${crypto.randomUUID()}@example.test`],
      );
      const storage = {
        async delete() {},
        async head() {
          return null;
        },
      };
      const blocked = async (sql: string, params: unknown[]) => {
        for (let attempt = 0; attempt < 500; attempt++) {
          if ((await pool.query(sql, params)).rowCount) return;
          await Bun.sleep(10);
        }
        throw new Error(`never blocked: ${sql}`);
      };
      const holder = await pool.connect();
      const deleter = await pool.connect();
      try {
        // Park the fence on project_file_versions, then let the user delete's SET NULL
        // actions take every table they reach before (or behind) the fence.
        await holder.query("BEGIN");
        await holder.query("LOCK TABLE project_file_versions IN ROW EXCLUSIVE MODE");
        const fence = deleteUnreferencedAccountStorage(pool, storage, operationId, [
          "account-deletion/fence-order.png",
        ]);
        await blocked(
          `SELECT 1 FROM pg_locks WHERE NOT granted AND mode = 'ShareRowExclusiveLock'
              AND relation = 'project_file_versions'::regclass`,
          [],
        );
        const deleterPid = (await deleter.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
        const userDelete = deleter.query("DELETE FROM users WHERE id = $1", [user.rows[0]!.id]);
        await blocked("SELECT 1 FROM pg_locks WHERE NOT granted AND pid = $1", [deleterPid]);
        await holder.query("COMMIT");

        const [fenceResult, deleteResult] = await Promise.allSettled([fence, userDelete]);
        expect(fenceResult).toEqual({ status: "fulfilled", value: undefined });
        expect(deleteResult).toMatchObject({ status: "fulfilled" });
      } finally {
        await holder.query("ROLLBACK").catch(() => {});
        holder.release();
        deleter.release();
        await pool.query("DELETE FROM users WHERE id = $1", [user.rows[0]!.id]);
        await pool.query("DELETE FROM account_deletion_operations WHERE id = $1", [operationId]);
      }
    },
    20_000,
  );

  test.skipIf(!DB_REACHABLE)(
    "collects a deleted user's private skill cover and poster, and keeps a cover another row still names",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const operationId = await createStorageCleanupOperation(pool);
      try {
        await client.query("BEGIN");
        const user = await client.query<{ id: string }>(
          "INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'Cover owner') RETURNING id",
          [`skill-cover-${crypto.randomUUID()}@example.test`],
        );
        const userId = user.rows[0]!.id;
        const insertSkill = async (visibility: string, cover: string | null, poster: string | null) => {
          const id = crypto.randomUUID();
          await client.query(
            `INSERT INTO skills
               (id, slug, name, description, category, source_kind, visibility, status, created_by,
                cover_url, cover_poster_url)
             VALUES ($1, $2, 'Cover', 'Cover test', 'Brand Kit', 'manual', $3, 'active', $4, $5, $6)`,
            [
              id,
              `cover-${id}`,
              visibility,
              userId,
              cover?.replace("{id}", id) ?? null,
              poster?.replace("{id}", id) ?? null,
            ],
          );
          return id;
        };
        const [clip, poster, still] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
        const privateId = await insertSkill(
          "private",
          `/skills/{id}/cover/${clip}.MP4`,
          `/skills/{id}/cover/${poster}.webp`,
        );
        const publicId = await insertSkill("public", `/skills/{id}/cover/${still}.png`, null);
        // A URL naming another skill's folder is never projected onto that skill's files.
        const foreign = crypto.randomUUID();
        await insertSkill("private", `/skills/${publicId}/cover/${foreign}.png`, null);

        const paths = await collectAccountDeletionStoragePaths(client, userId, []);
        expect(paths).toContain(`gallery/skills/${privateId}/${clip}.mp4`);
        expect(paths).toContain(`gallery/skills/${privateId}/${poster}.webp`);
        expect(paths.some((path) => path.startsWith(`gallery/skills/${publicId}/`))).toBe(false);
        await client.query("COMMIT");

        const deleted: string[] = [];
        const coverKey = `gallery/skills/${publicId}/${still}.png`;
        await deleteUnreferencedAccountStorage(
          pool,
          {
            async delete(path) {
              deleted.push(path);
            },
            async head() {
              return null;
            },
          },
          operationId,
          [coverKey, `gallery/skills/${privateId}/${clip}.mp4`],
        );
        // The public skill survives the account, so its still-referenced cover is never deleted.
        expect(deleted).not.toContain(coverKey);
        await pool.query("DELETE FROM skills WHERE created_by = $1", [userId]);
        await pool.query("DELETE FROM users WHERE id = $1", [userId]);
      } finally {
        await client.query("ROLLBACK").catch(() => {});
        client.release();
        await pool.query("DELETE FROM account_deletion_operations WHERE id = $1", [operationId]);
      }
    },
  );

  test.skipIf(!DB_REACHABLE)("does not double-delete a path reserved by a failed attempt", async () => {
    const pool = await getTestPool();
    const operationId = await createStorageCleanupOperation(pool);
    const storagePath = `account-deletion/retry-${crypto.randomUUID()}.png`;
    let exists = true;
    let deleteCalls = 0;
    let failReadback = true;
    const storage = {
      async delete() {
        deleteCalls += 1;
        exists = false;
      },
      async head() {
        if (!exists && failReadback) {
          failReadback = false;
          throw new Error("storage readback unavailable");
        }
        return exists ? { size: 1, etag: "retry", contentType: "image/png" } : null;
      },
    };

    try {
      await expect(deleteUnreferencedAccountStorage(pool, storage, operationId, [storagePath])).rejects.toThrow(
        "storage readback unavailable",
      );
      expect(deleteCalls).toBe(1);
      expect(
        (
          await pool.query("SELECT storage_path FROM account_deletion_storage_reservations WHERE operation_id = $1", [
            operationId,
          ])
        ).rows,
      ).toEqual([{ storage_path: storagePath }]);

      await deleteUnreferencedAccountStorage(pool, storage, operationId, [storagePath]);
      expect(deleteCalls).toBe(1);
      expect(
        (
          await pool.query("SELECT storage_path FROM account_deletion_storage_reservations WHERE operation_id = $1", [
            operationId,
          ])
        ).rows,
      ).toEqual([]);
    } finally {
      await pool.query("DELETE FROM account_deletion_operations WHERE id = $1", [operationId]);
    }
  });
});
