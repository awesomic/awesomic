import { describe, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";

mock.module("@/tools/page-screenshot.ts", () => ({ capturePageScreenshot: async () => null }));
const { createGalleryHandlers } = await import("./gallery.ts");
const { createGalleryFilesHandlers } = await import("./gallery-files.ts");
const { createArtifactAccessGuards } = await import("../server-artifact-access.ts");

const DB_AVAILABLE = await isDbReachable();

function txPool(client: PgClient): PgPool {
  const query = (sql: string, values?: unknown[]) =>
    /^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) ? Promise.resolve({ rows: [] }) : client.query(sql, values);
  const scoped = { query, release() {} };
  return { query, connect: async () => scoped } as unknown as PgPool;
}

describe.skipIf(!DB_AVAILABLE)("POST /trends/:id/clone prompt privacy (real Postgres)", () => {
  test("seeds only the neutral remix brief in both message stores", async () => {
    const pool = await getTestPool();
    const artifactsRoot = await mkdtemp(join(tmpdir(), "gallery-neutral-clone-"));
    try {
      await withTx(pool, async (client) => {
        const team = await client.query<{ id: string }>(
          `INSERT INTO teams (name, slug) VALUES ('Clone privacy', 'clone-privacy-' || gen_random_uuid()) RETURNING id::text`,
        );
        const teamId = team.rows[0]?.id;
        const user = await client.query<{ id: string }>(
          `INSERT INTO users (email, password_hash, name, team_id)
           VALUES ('clone-privacy-' || gen_random_uuid() || '@test.local', 'x', 'Remixer', $1)
           RETURNING id::text`,
          [teamId],
        );
        const userId = user.rows[0]?.id;
        if (!teamId || !userId) throw new Error("failed to seed clone actor");
        await client.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'owner')`, [
          userId,
          teamId,
        ]);
        const project = await client.query<{ id: string }>(
          `INSERT INTO projects (team_id, name, slug, created_by)
           VALUES ($1, 'Remixes', 'remixes-' || gen_random_uuid(), $2)
           RETURNING id::text`,
          [teamId, userId],
        );
        const projectId = project.rows[0]?.id;
        if (!projectId) throw new Error("failed to seed target project");

        const sourceTask = await client.query<{ id: string }>(
          `INSERT INTO tasks (title, status, created_by, team_id, project_id)
           VALUES ('Source', 'completed', $1, $2, $3)
           RETURNING id::text`,
          [userId, teamId, projectId],
        );
        const sourceRun = await client.query<{ id: string }>(
          `INSERT INTO runs (task_id, status, role, idempotency_key, started_at, ended_at)
           VALUES ($1, 'completed', 'ui_designer', $2, NOW(), NOW())
           RETURNING id::text`,
          [sourceTask.rows[0]?.id, `clone-source-${randomUUID()}`],
        );
        const runId = sourceRun.rows[0]?.id;
        if (!runId) throw new Error("failed to seed source run");
        await client.query(
          `INSERT INTO steps (run_id, phase, role, status, output, started_at, ended_at)
           VALUES ($1, 'design', 'ui_designer', 'completed', $2::jsonb, NOW(), NOW())`,
          [runId, JSON.stringify({ artifact_path: "index.html" })],
        );
        const sourceDir = join(artifactsRoot, runId, "design");
        await mkdir(sourceDir, { recursive: true });
        await writeFile(join(sourceDir, "index.html"), "<h1>Source</h1>");

        const itemId = randomUUID();
        const sourcePrompt = "Secret maker brief that must never be copied";
        await client.query(
          `INSERT INTO gallery_items
             (id, title, category, status, is_published, submitted_by, run_id, prompt, thumbnail_url)
           VALUES ($1, 'Coffee launch', 'landing-page', 'approved', TRUE, $2, $3, $4, $5)`,
          [itemId, userId, runId, sourcePrompt, `/trends/${itemId}/uploads/${randomUUID()}.webp`],
        );

        const cloneTaskId = randomUUID();
        const response = await createGalleryHandlers(
          txPool(client),
          null,
          artifactsRoot,
          artifactsRoot,
        ).handleCloneItem(
          new Request(`http://local.test/trends/${itemId}/clone`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Idempotency-Key": cloneTaskId },
            body: JSON.stringify({ project_id: projectId }),
          }),
          { userId, userRole: "user", teamId, teamRole: "owner" } as AuthContext,
          itemId,
        );
        expect(response.status).toBe(201);

        const taskMessages = await client.query<{ content: string }>(
          `SELECT content FROM task_messages WHERE task_id = $1 ORDER BY created_at`,
          [cloneTaskId],
        );
        const agentMessages = await client.query<{ content: unknown }>(
          `SELECT am.content
             FROM agent_messages am
             JOIN agent_sessions s ON s.id = am.session_id
            WHERE s.task_id = $1
            ORDER BY am.seq`,
          [cloneTaskId],
        );
        expect(taskMessages.rows.map((row) => row.content)).toEqual(['Remixed from "Coffee launch"']);
        expect(agentMessages.rows).toHaveLength(1);
        expect(agentMessages.rows[0]?.content).toMatchObject({ text: 'Remixed from "Coffee launch"' });
        expect(JSON.stringify({ taskMessages: taskMessages.rows, agentMessages: agentMessages.rows })).not.toContain(
          sourcePrompt,
        );
      });
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });
});

/**
 * Takedown: reject and unpublish keep `active_publish_id` (so re-approval
 * works), and every way to the frozen copy still closes — the bundle URL, the
 * file list, the legacy thumbnail and Remix.
 */
describe.skipIf(!DB_AVAILABLE)("a taken-down trend's copy is unreachable (real Postgres)", () => {
  async function seedLiveFrozenTrend(client: PgClient) {
    const team = await client.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('Takedown', 'takedown-' || gen_random_uuid()) RETURNING id::text`,
    );
    const teamId = team.rows[0]?.id as string;
    const user = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, name, team_id)
       VALUES ('takedown-' || gen_random_uuid() || '@test.local', 'x', 'Remixer', $1) RETURNING id::text`,
      [teamId],
    );
    const userId = user.rows[0]?.id as string;
    await client.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'owner')`, [userId, teamId]);
    const project = await client.query<{ id: string }>(
      `INSERT INTO projects (team_id, name, slug, created_by)
       VALUES ($1, 'Remixes', 'remixes-' || gen_random_uuid(), $2) RETURNING id::text`,
      [teamId, userId],
    );
    const projectId = project.rows[0]?.id as string;

    const itemId = randomUUID();
    const digest = randomUUID().replaceAll("-", "").repeat(2);
    await client.query(
      `INSERT INTO gallery_items (id, title, category, status, is_published, submitted_by, thumbnail_url, access_type)
       VALUES ($1, 'Live trend', 'landing-page', 'approved', TRUE, $2, $3, 'free')`,
      [itemId, userId, `/trends/${itemId}/uploads/${randomUUID()}.webp`],
    );
    const publish = await client.query<{ id: string }>(
      `INSERT INTO gallery_publishes (gallery_item_id, status, provenance, manifest_hash, ready_at, entry_path)
       VALUES ($1, 'ready', 'submission', $2, NOW(), 'index.html') RETURNING id::text`,
      [itemId, digest],
    );
    await client.query(
      `INSERT INTO gallery_publish_files (gallery_publish_id, relative_path, storage_key, mime_type, size_bytes, sha256)
       VALUES ($1, 'index.html', 'k', 'text/html', 10, repeat('a', 64))`,
      [publish.rows[0]?.id],
    );
    await client.query(`UPDATE gallery_items SET active_publish_id = $2 WHERE id = $1`, [itemId, publish.rows[0]?.id]);
    return { teamId, userId, projectId, itemId, digest };
  }

  async function reachability(client: PgClient, seeded: Awaited<ReturnType<typeof seedLiveFrozenTrend>>) {
    const pool = txPool(client);
    const guards = createArtifactAccessGuards({
      pool,
      withAuth: () => async () => {
        throw Object.assign(new Error("Authentication required"), { statusCode: 401 });
      },
    });
    const bundlePath = `gallery/${seeded.itemId}/bundles/${seeded.digest}/content/index.html`;
    const bundle = await guards.authorizeArtifactStaticPath(
      new Request(`http://test/artifacts/${bundlePath}`),
      bundlePath,
    );
    const thumbnailPath = `gallery/${seeded.itemId}.jpg`;
    const thumbnail = await guards.authorizeArtifactStaticPath(
      new Request(`http://test/artifacts/${thumbnailPath}`),
      thumbnailPath,
    );
    const files = await createGalleryFilesHandlers(pool)
      .handleListPublishedFiles(new Request("http://test"), seeded.itemId)
      .then((response) => response.status)
      .catch((error: { statusCode?: number }) => error.statusCode ?? 500);
    const clone = await createGalleryHandlers(pool, null, "/nonexistent-publish-root", "/nonexistent-artifacts")
      .handleCloneItem(
        new Request(`http://local.test/trends/${seeded.itemId}/clone`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
          body: JSON.stringify({ project_id: seeded.projectId }),
        }),
        { userId: seeded.userId, userRole: "user", teamId: seeded.teamId, teamRole: "owner" } as AuthContext,
        seeded.itemId,
      )
      .then((response) => response.status)
      .catch((error: { statusCode?: number }) => error.statusCode ?? 500);
    return { bundle: bundle?.status ?? 200, thumbnail: thumbnail?.status ?? 200, files, clone };
  }

  test("while live, only the file list and thumbnail are public; the bundle never is", async () => {
    const pool = await getTestPool();
    await withTx(pool, async (client) => {
      const seeded = await seedLiveFrozenTrend(client);
      const live = await reachability(client, seeded);
      expect({ bundle: live.bundle, thumbnail: live.thumbnail, files: live.files }).toEqual({
        bundle: 404,
        thumbnail: 200,
        files: 200,
      });
    });
  });

  for (const takedown of [
    { name: "rejected", sql: `UPDATE gallery_items SET status = 'rejected', is_published = FALSE WHERE id = $1` },
    { name: "unpublished", sql: `UPDATE gallery_items SET is_published = FALSE WHERE id = $1` },
  ]) {
    test(`a ${takedown.name} trend keeps its publish pointer but its bundle, files, thumbnail and Remix all fail`, async () => {
      const pool = await getTestPool();
      await withTx(pool, async (client) => {
        const seeded = await seedLiveFrozenTrend(client);
        await client.query(takedown.sql, [seeded.itemId]);
        const pointer = await client.query<{ active_publish_id: string | null }>(
          `SELECT active_publish_id FROM gallery_items WHERE id = $1`,
          [seeded.itemId],
        );
        expect(pointer.rows[0]?.active_publish_id).not.toBeNull();

        expect(await reachability(client, seeded)).toEqual({ bundle: 404, thumbnail: 404, files: 404, clone: 404 });
      });
    });
  }
});
