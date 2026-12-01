import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "../../../__tests__/setup.ts";
import { galleryItemMayUseRun, resolveGalleryItemRun } from "../../lib/gallery-run-authority.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { createGalleryHandlers } from "../gallery.ts";

const DB_AVAILABLE = await isDbReachable();

/** Run the handler's own BEGIN/COMMIT inside the test transaction so every row rolls back. */
function txPool(client: PgClient): PgPool {
  const query = (sql: string, values?: unknown[]) =>
    /^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) ? Promise.resolve({ rows: [] }) : client.query(sql, values);
  const scoped = { query, release: () => {} };
  return { query, connect: async () => scoped } as unknown as PgPool;
}

async function seedUser(
  client: PgClient,
  opts: { role?: string; teamId?: string | null; disabled?: boolean } = {},
): Promise<string> {
  const row = await client.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name, role, team_id, disabled)
     VALUES ('gallery-run-' || gen_random_uuid() || '@test.local', 'x', 'User', $1, $2, $3)
     RETURNING id`,
    [opts.role ?? "user", opts.teamId ?? null, opts.disabled ?? false],
  );
  const id = row.rows[0]?.id;
  if (!id) throw new Error("seedUser failed");
  if (opts.teamId) {
    await client.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')`, [id, opts.teamId]);
  }
  return id;
}

async function seedTeam(client: PgClient): Promise<string> {
  const row = await client.query<{ id: string }>(
    `INSERT INTO teams (name, slug) VALUES ('gallery-run', 'gallery-run-' || gen_random_uuid()) RETURNING id`,
  );
  const id = row.rows[0]?.id;
  if (!id) throw new Error("seedTeam failed");
  return id;
}

/** A task (no project: private to its creator, or its team's inbox) with one completed run. */
async function seedTaskRun(
  client: PgClient,
  createdBy: string,
  teamId: string | null = null,
): Promise<{ url: string; runId: string }> {
  const task = await client.query<{ id: string }>(
    `INSERT INTO tasks (title, status, created_by, team_id) VALUES ('run', 'completed', $1, $2) RETURNING id`,
    [createdBy, teamId],
  );
  const taskId = task.rows[0]?.id;
  const run = await client.query<{ id: string }>(
    `INSERT INTO runs (task_id, status, role, idempotency_key)
     VALUES ($1, 'completed', 'ui_designer', 'gallery-run-' || gen_random_uuid()) RETURNING id`,
    [taskId],
  );
  const runId = run.rows[0]?.id;
  if (!taskId || !runId) throw new Error("seedTaskRun failed");
  return { url: `https://studio.example.test/tasks/${taskId}`, runId };
}

/** An approved, published item with an uploaded still, so the public routes list it. */
async function seedPublicItem(
  client: PgClient,
  fields: { submittedBy?: string | null; addedBy?: string | null; submittedUrl: string; runId?: string | null },
): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO gallery_items
       (id, title, category, status, is_published, submitted_by, added_by, submitted_url, run_id, thumbnail_url)
     VALUES ($1, 'Case', 'landing-page', 'approved', TRUE, $2, $3, $4, $5, $6)`,
    [
      id,
      fields.submittedBy ?? null,
      fields.addedBy ?? null,
      fields.submittedUrl,
      fields.runId ?? null,
      `/trends/${id}/uploads/${randomUUID()}.png`,
    ],
  );
  return id;
}

async function storedRunId(client: PgClient, itemId: string): Promise<string | null> {
  const { rows } = await client.query<{ run_id: string | null }>(`SELECT run_id FROM gallery_items WHERE id = $1`, [
    itemId,
  ]);
  return rows[0]?.run_id ?? null;
}

function asUser(userId: string, teamId: string | null = null): AuthContext {
  return { userId, userRole: "user", teamId, teamRole: teamId ? "member" : null } as AuthContext;
}

function jsonRequest(url: string, method: string, body: Record<string, unknown>): Request {
  return new Request(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

describe.skipIf(!DB_AVAILABLE)("gallery items use only runs their submitter may view (real Postgres)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("submit links the submitter's own and team-inbox runs, never another user's private run", async () => {
    await withTx(pool, async (client) => {
      const teamId = await seedTeam(client);
      const submitter = await seedUser(client, { teamId });
      const teammate = await seedUser(client, { teamId });
      const victim = await seedUser(client);
      const own = await seedTaskRun(client, submitter);
      const shared = await seedTaskRun(client, teammate, teamId);
      const foreign = await seedTaskRun(client, victim);
      const handlers = createGalleryHandlers(txPool(client));

      const submit = async (url: string) => {
        const res = await handlers.handleSubmitGeneration(
          jsonRequest("http://test.local/trends/submit", "POST", { url, title: "Case", category: "landing-page" }),
          asUser(submitter, teamId),
        );
        expect(res.status).toBe(201);
        const body = (await res.json()) as { item: { id: string } };
        return storedRunId(client, body.item.id);
      };

      expect(await submit(foreign.url)).toBeNull();
      expect(await submit(own.url)).toBe(own.runId);
      expect(await submit(shared.url)).toBe(shared.runId);
    });
  });

  test("an owner's source-link edit to another user's task links no run", async () => {
    await withTx(pool, async (client) => {
      const owner = await seedUser(client);
      const victim = await seedUser(client);
      const own = await seedTaskRun(client, owner);
      const foreign = await seedTaskRun(client, victim);
      const itemId = await seedPublicItem(client, { submittedBy: owner, submittedUrl: own.url, runId: own.runId });
      const handlers = createGalleryHandlers(txPool(client));

      const res = await handlers.handleUpdateMySubmission(
        jsonRequest(`http://test.local/me/submissions/${itemId}`, "PATCH", { submittedUrl: foreign.url }),
        asUser(owner),
        itemId,
      );

      expect(res.status).toBe(200);
      expect(await storedRunId(client, itemId)).toBeNull();
    });
  });

  test("public reads never backfill another user's run, but still backfill the submitter's own", async () => {
    await withTx(pool, async (client) => {
      const submitter = await seedUser(client);
      const victim = await seedUser(client);
      const own = await seedTaskRun(client, submitter);
      const foreign = await seedTaskRun(client, victim);
      const foreignItem = await seedPublicItem(client, { submittedBy: submitter, submittedUrl: foreign.url });
      const ownItem = await seedPublicItem(client, { submittedBy: submitter, submittedUrl: own.url });
      const handlers = createGalleryHandlers(txPool(client));

      // The backfill pins runs server-side only; a public card never names one.
      const get = async (itemId: string) => {
        const res = await handlers.handleGetPublished(new Request(`http://test.local/trends/${itemId}`), itemId);
        return (await res.json()) as { item: Record<string, unknown> };
      };
      expect((await get(foreignItem)).item).not.toHaveProperty("runId");
      expect(JSON.stringify(await get(ownItem))).not.toContain(own.runId);
      expect(await storedRunId(client, foreignItem)).toBeNull();
      expect(await storedRunId(client, ownItem)).toBe(own.runId);

      await client.query(`UPDATE gallery_items SET run_id = NULL WHERE id = $1`, [ownItem]);
      const list = await handlers.handleListPublished(new Request("http://test.local/trends?limit=100"));
      const body = await list.text();
      expect(body).not.toContain(own.runId);
      expect(body).not.toContain(foreign.runId);
      expect(await storedRunId(client, foreignItem)).toBeNull();
      expect(await storedRunId(client, ownItem)).toBe(own.runId);
    });
  });

  test("a stored run is usable (screenshot, approval copy, clone) only by an authority that may view it", async () => {
    await withTx(pool, async (client) => {
      const submitter = await seedUser(client);
      const victim = await seedUser(client);
      const admin = await seedUser(client, { role: "admin" });
      const disabled = await seedUser(client, { disabled: true });
      const foreign = await seedTaskRun(client, victim);
      const db = client as unknown as PgPool;
      // A pre-fix item that already pinned another user's run.
      const historical = await seedPublicItem(client, {
        submittedBy: submitter,
        submittedUrl: foreign.url,
        runId: foreign.runId,
      });
      const adminAdded = await seedPublicItem(client, { addedBy: admin, submittedUrl: foreign.url });
      const disabledOwn = await seedPublicItem(client, { submittedBy: disabled, submittedUrl: foreign.url });
      const orphan = await seedPublicItem(client, { submittedUrl: foreign.url });

      expect(await galleryItemMayUseRun(db, historical, foreign.runId)).toBe(false);
      expect(await galleryItemMayUseRun(db, adminAdded, foreign.runId)).toBe(true);
      expect(await galleryItemMayUseRun(db, disabledOwn, foreign.runId)).toBe(false);
      expect(await galleryItemMayUseRun(db, orphan, foreign.runId)).toBe(false);
      // The clone path's resolver refuses the pinned run, so clone has nothing to copy.
      expect(
        await resolveGalleryItemRun(db, {
          id: historical,
          runId: foreign.runId,
          submittedUrl: foreign.url,
          createdAt: new Date(),
        }),
      ).toBeNull();
    });
  });

  test("approval never freezes another user's run into a public copy", async () => {
    await withTx(pool, async (client) => {
      const submitter = await seedUser(client);
      const victim = await seedUser(client);
      const admin = await seedUser(client, { role: "admin" });
      const foreign = await seedTaskRun(client, victim);
      const artifactsDir = await mkdtemp(join(tmpdir(), "gallery-run-authority-"));
      const publishRoot = await mkdtemp(join(tmpdir(), "gallery-run-authority-root-"));
      try {
        await mkdir(join(artifactsDir, foreign.runId, "ui_design"), { recursive: true });
        await writeFile(join(artifactsDir, foreign.runId, "ui_design", "index.html"), "<h1>Private</h1>");
        const seeded = await client.query<{ id: string }>(
          `INSERT INTO gallery_items (title, status, run_id, submitted_by, submitted_url)
           VALUES ('foreign pending', 'pending', $1, $2, $3) RETURNING id`,
          [foreign.runId, submitter, foreign.url],
        );
        const itemId = seeded.rows[0]?.id as string;
        const handlers = createGalleryHandlers(txPool(client), null, publishRoot, artifactsDir);

        const res = await handlers.handleReviewItem(
          jsonRequest(`http://test.local/admin/gallery/${itemId}/review`, "PATCH", { status: "approved" }),
          { userId: admin, userRole: "admin" } as AuthContext,
          itemId,
        );

        expect(res.status).toBe(200);
        const publishes = await client.query(`SELECT id FROM gallery_publishes WHERE gallery_item_id = $1`, [itemId]);
        expect(publishes.rows).toEqual([]);
      } finally {
        await rm(artifactsDir, { recursive: true, force: true });
        await rm(publishRoot, { recursive: true, force: true });
      }
    });
  });
});
