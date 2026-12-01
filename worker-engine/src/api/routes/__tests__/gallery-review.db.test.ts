import { beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "../../../__tests__/setup.ts";
import { insertPendingGalleryPublish, markGalleryPublishReady } from "../../../gallery-publish/store.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { createGalleryHandlers } from "../gallery.ts";

const DB_AVAILABLE = await isDbReachable();

/**
 * gallery_items.run_id has a real FK chain — seed team -> project -> task -> run.
 * The task is created by `createdBy`, so an item that user submitted may use the run.
 */
async function seedCompletedRun(client: PgClient, createdBy: string): Promise<string> {
  const team = await client.query<{ id: string }>(
    `INSERT INTO teams (name, slug) VALUES ('gallery-gate', 'gallery-gate-' || gen_random_uuid()) RETURNING id`,
  );
  await client.query(`UPDATE users SET team_id = $1 WHERE id = $2`, [team.rows[0]?.id, createdBy]);
  await client.query(`INSERT INTO memberships (team_id, user_id, role) VALUES ($1, $2, 'owner')`, [
    team.rows[0]?.id,
    createdBy,
  ]);
  const project = await client.query<{ id: string }>(
    `INSERT INTO projects (team_id, name, slug) VALUES ($1, 'gate', 'gate-' || gen_random_uuid()) RETURNING id`,
    [team.rows[0]?.id],
  );
  const task = await client.query<{ id: string }>(
    `INSERT INTO tasks (project_id, title, status, created_by) VALUES ($1, 'gate', 'completed', $2) RETURNING id`,
    [project.rows[0]?.id, createdBy],
  );
  const run = await client.query<{ id: string }>(
    `INSERT INTO runs (task_id, status, role, idempotency_key) VALUES ($1, 'completed', 'ui_designer', 'gate-' || gen_random_uuid()) RETURNING id`,
    [task.rows[0]?.id],
  );
  const id = run.rows[0]?.id;
  if (!id) throw new Error("seedCompletedRun failed");
  return id;
}

describe.skipIf(!DB_AVAILABLE)("PATCH /admin/gallery/:id/review (real Postgres)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`CREATE TABLE IF NOT EXISTS gallery_cover_admission_jobs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      gallery_item_id UUID NOT NULL,
      source_publish_id UUID NOT NULL,
      requested_by UUID,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      lease_token UUID,
      lease_expires_at TIMESTAMPTZ,
      last_error_code TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (gallery_item_id, source_publish_id)
    )`);
    await pool.query(`CREATE OR REPLACE FUNCTION enqueue_initial_gallery_cover_admission()
      RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.status = 'approved' AND NEW.is_published = TRUE AND NEW.active_publish_id IS NOT NULL THEN
          INSERT INTO gallery_cover_admission_jobs(gallery_item_id, source_publish_id, requested_by)
          VALUES (NEW.id, NEW.active_publish_id, COALESCE(NEW.reviewed_by, NEW.added_by))
          ON CONFLICT(gallery_item_id, source_publish_id) DO NOTHING;
        END IF;
        RETURN NEW;
      END;
      $$`);
    await pool.query(`DROP TRIGGER IF EXISTS gallery_cover_initial_admission_after_item_mutation ON gallery_items`);
    await pool.query(`CREATE TRIGGER gallery_cover_initial_admission_after_item_mutation
      AFTER INSERT OR UPDATE OF active_publish_id, status, is_published ON gallery_items
      FOR EACH ROW EXECUTE FUNCTION enqueue_initial_gallery_cover_admission()`);
  });

  test("approval activates the ready publish AND the response carries the fresh pointer, not the pre-activation row", async () => {
    await withTx(pool, async (client) => {
      const p = client as unknown as PgPool;

      const admin = await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash) VALUES ('gallery-review-' || gen_random_uuid() || '@test.local', 'x') RETURNING id`,
      );
      const adminId = admin.rows[0]?.id;
      const seeded = await client.query<{ id: string }>(
        `INSERT INTO gallery_items (title, status) VALUES ('review response test', 'pending') RETURNING id`,
      );
      const itemId = seeded.rows[0]?.id;
      if (!adminId || !itemId) throw new Error("seed failed");

      const pending = await insertPendingGalleryPublish(p, {
        galleryItemId: itemId,
        provenance: "submission",
        entryPath: "index.html",
      });
      await markGalleryPublishReady(p, {
        publishId: pending.id,
        storagePrefix: `gallery/${itemId}`,
        manifestHash: "a".repeat(64),
        files: [
          {
            path: "index.html",
            storageKey: "index.html",
            mimeType: "text/html",
            sizeBytes: 100,
            sha256: "b".repeat(64),
          },
        ],
      });

      const handlers = createGalleryHandlers(p);
      const ctx = { userId: adminId, userRole: "admin" } as AuthContext;
      const req = new Request(`http://test.local/admin/gallery/${itemId}/review`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "approved" }),
      });

      const res = await handlers.handleReviewItem(req, ctx, itemId);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { item: { activePublishId: string | null } };

      // DB side: pointer flipped.
      const row = await client.query<{ active_publish_id: string | null }>(
        `SELECT active_publish_id FROM gallery_items WHERE id = $1`,
        [itemId],
      );
      expect(row.rows[0]?.active_publish_id).toBe(pending.id);

      // Response side: the fresh pointer, not the stale pre-activation row.
      expect(body.item.activePublishId).toBe(pending.id);
      // The admin preview goes through a private link, never a copy URL in the item.
      expect(body.item).not.toHaveProperty("frozenPreviewUrl");
      const admission = await client.query<{
        gallery_item_id: string;
        source_publish_id: string;
        requested_by: string | null;
      }>(
        `SELECT gallery_item_id, source_publish_id, requested_by
           FROM gallery_cover_admission_jobs
          WHERE gallery_item_id = $1 AND source_publish_id = $2`,
        [itemId, pending.id],
      );
      expect(admission.rows).toEqual([
        { gallery_item_id: itemId, source_publish_id: pending.id, requested_by: adminId },
      ]);
    });
  });

  test("admin direct-add returns the pointer its own freeze just activated, not a stale null", async () => {
    await withTx(pool, async (client) => {
      const p = client as unknown as PgPool;
      const admin = await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash) VALUES ('gallery-add-' || gen_random_uuid() || '@test.local', 'x') RETURNING id`,
      );
      const adminId = admin.rows[0]?.id;
      if (!adminId) throw new Error("seed failed");

      const handlers = createGalleryHandlers(p);
      const req = new Request("http://test.local/admin/gallery", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "direct add", category: "landing-page" }),
      });
      const res = await handlers.handleAddItem(req, { userId: adminId, userRole: "admin" } as AuthContext);
      expect(res.status).toBe(201);
      const body = (await res.json()) as { item: { id: string; activePublishId: string | null } };

      // No share link here, so there is genuinely no copy — but the response
      // must reflect the row as it stands after the add path finishes, which is
      // what the join-re-read guarantees for the share-link case too.
      const row = await client.query<{ active_publish_id: string | null }>(
        `SELECT active_publish_id FROM gallery_items WHERE id = $1`,
        [body.item.id],
      );
      expect(body.item.activePublishId).toBe(row.rows[0]?.active_publish_id ?? null);
    });
  });

  test("a legacy pending item whose source cannot freeze still approves — into a thumbnail card, with its reason recorded", async () => {
    await withTx(pool, async (client) => {
      const p = client as unknown as PgPool;
      const admin = await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash) VALUES ('gallery-gate-' || gen_random_uuid() || '@test.local', 'x') RETURNING id`,
      );
      const adminId = admin.rows[0]?.id;
      const artifactsDir = await mkdtemp(join(tmpdir(), "gallery-approval-gate-"));
      const publishRoot = await mkdtemp(join(tmpdir(), "gallery-approval-root-"));
      try {
        const runId = await seedCompletedRun(client, adminId as string);
        // Originals on someone's laptop — no rerun can ever fetch them.
        await mkdir(join(artifactsDir, runId, "ui_design"), { recursive: true });
        await writeFile(
          join(artifactsDir, runId, "ui_design", "index.html"),
          '<img src="file:///Users/designer/gone.png">',
        );
        const seeded = await client.query<{ id: string }>(
          `INSERT INTO gallery_items (title, status, run_id, submitted_by) VALUES ('legacy pending', 'pending', $1, $2) RETURNING id`,
          [runId, adminId],
        );
        const itemId = seeded.rows[0]?.id;
        if (!adminId || !itemId) throw new Error("seed failed");

        const handlers = createGalleryHandlers(p, null, publishRoot, artifactsDir);
        const req = new Request(`http://test.local/admin/gallery/${itemId}/review`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "approved" }),
        });

        const res = await handlers.handleReviewItem(req, { userId: adminId, userRole: "admin" } as AuthContext, itemId);
        expect(res.status).toBe(200);
        const admission = await client.query(`SELECT id FROM gallery_cover_admission_jobs WHERE gallery_item_id = $1`, [
          itemId,
        ]);
        expect(admission.rows).toEqual([]);

        // One format: no frozen copy means a thumbnail card, which is a defined
        // terminal state. Approval is not blocked, and the item is still never
        // pointed at a mutable source — active_publish_id stays null.
        const row = await client.query<{
          status: string;
          is_published: boolean;
          active_publish_id: string | null;
          unrecoverable_reason: string | null;
        }>(`SELECT status, is_published, active_publish_id, unrecoverable_reason FROM gallery_items WHERE id = $1`, [
          itemId,
        ]);
        expect(row.rows[0]).toEqual({
          status: "approved",
          is_published: true,
          active_publish_id: null,
          // Recorded, so the migration screen shows it rather than hiding it.
          unrecoverable_reason: "GALLERY_PREFLIGHT_REJECTED_SCHEME",
        });
      } finally {
        await rm(artifactsDir, { recursive: true, force: true });
        await rm(publishRoot, { recursive: true, force: true });
      }
    });
  });

  test("legacy gallery approval activates a clean frozen copy", async () => {
    await withTx(pool, async (client) => {
      const p = client as unknown as PgPool;
      const admin = await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash) VALUES ('gallery-gate3-' || gen_random_uuid() || '@test.local', 'x') RETURNING id`,
      );
      const adminId = admin.rows[0]?.id;
      const artifactsDir = await mkdtemp(join(tmpdir(), "gallery-approval-clean-"));
      const publishRoot = await mkdtemp(join(tmpdir(), "gallery-approval-clean-root-"));
      try {
        const runId = await seedCompletedRun(client, adminId as string);
        await mkdir(join(artifactsDir, runId, "ui_design"), { recursive: true });
        // The everyday shape, contact link included.
        await writeFile(
          join(artifactsDir, runId, "ui_design", "index.html"),
          '<h1>Legacy</h1><a href="mailto:hello@acme.com">Email</a>',
        );
        const seeded = await client.query<{ id: string }>(
          `INSERT INTO gallery_items (title, status, run_id, submitted_by) VALUES ('clean legacy pending', 'pending', $1, $2) RETURNING id`,
          [runId, adminId],
        );
        const itemId = seeded.rows[0]?.id;
        if (!adminId || !itemId) throw new Error("seed failed");

        const handlers = createGalleryHandlers(p, null, publishRoot, artifactsDir);
        const res = await handlers.handleReviewItem(
          new Request(`http://test.local/admin/gallery/${itemId}/review`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: "approved" }),
          }),
          { userId: adminId, userRole: "admin" } as AuthContext,
          itemId,
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as { item: { activePublishId: string | null } };
        expect(body.item.activePublishId).not.toBeNull();
        expect(body.item).not.toHaveProperty("frozenPreviewUrl");
        const admission = await client.query<{
          gallery_item_id: string;
          source_publish_id: string;
          requested_by: string | null;
        }>(
          `SELECT gallery_item_id, source_publish_id, requested_by
             FROM gallery_cover_admission_jobs
            WHERE gallery_item_id = $1 AND source_publish_id = $2`,
          [itemId, body.item.activePublishId],
        );
        expect(admission.rows).toEqual([
          {
            gallery_item_id: itemId,
            source_publish_id: body.item.activePublishId as string,
            requested_by: adminId,
          },
        ]);
      } finally {
        await rm(artifactsDir, { recursive: true, force: true });
        await rm(publishRoot, { recursive: true, force: true });
      }
    });
  });

  test("an admin-added item with no source at all still approves — it is not a migration case", async () => {
    await withTx(pool, async (client) => {
      const p = client as unknown as PgPool;
      const admin = await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash) VALUES ('gallery-gate2-' || gen_random_uuid() || '@test.local', 'x') RETURNING id`,
      );
      const adminId = admin.rows[0]?.id;
      const seeded = await client.query<{ id: string }>(
        `INSERT INTO gallery_items (title, status) VALUES ('title only', 'pending') RETURNING id`,
      );
      const itemId = seeded.rows[0]?.id;
      if (!adminId || !itemId) throw new Error("seed failed");

      const handlers = createGalleryHandlers(p);
      const req = new Request(`http://test.local/admin/gallery/${itemId}/review`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "approved" }),
      });

      const res = await handlers.handleReviewItem(req, { userId: adminId, userRole: "admin" } as AuthContext, itemId);
      expect(res.status).toBe(200);
      const row = await client.query<{ status: string; active_publish_id: string | null }>(
        `SELECT status, active_publish_id FROM gallery_items WHERE id = $1`,
        [itemId],
      );
      expect(row.rows[0]).toEqual({ status: "approved", active_publish_id: null });
    });
  });
});
