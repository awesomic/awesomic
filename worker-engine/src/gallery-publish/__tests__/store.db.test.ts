import { beforeAll, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "../../__tests__/setup.ts";
import {
  activateGalleryPublish,
  findActiveGalleryPublish,
  findLatestReadyGalleryPublish,
  insertPendingGalleryPublish,
  listGalleryMigrationReport,
  markGalleryPublishFailed,
  markGalleryPublishReady,
  rollbackGalleryPublish,
} from "../store.ts";

const DB_AVAILABLE = await isDbReachable();

async function seedGalleryItem(client: PgClient, title = "Test showcase"): Promise<string> {
  const { rows } = await client.query<{ id: string }>(`INSERT INTO gallery_items (title) VALUES ($1) RETURNING id`, [
    title,
  ]);
  const id = rows[0]?.id;
  if (!id) throw new Error("seedGalleryItem: INSERT returned no id");
  return id;
}

/** A ready publish with a distinct manifest hash — the unique index allows one ready row per (item, hash). */
async function seedReadyPublish(pool: PgPool, galleryItemId: string, manifestHash: string): Promise<string> {
  const pending = await insertPendingGalleryPublish(pool, {
    galleryItemId,
    provenance: "migration",
    entryPath: "index.html",
  });
  const readyPublishId = await markGalleryPublishReady(pool, {
    publishId: pending.id,
    storagePrefix: manifestHash,
    manifestHash,
    files: [],
  });
  return readyPublishId;
}

describe.skipIf(!DB_AVAILABLE)("gallery-publish store (real Postgres)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("insert -> ready -> activate: the full lifecycle for a clean submission", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const p = client as unknown as PgPool;

      const pending = await insertPendingGalleryPublish(p, {
        galleryItemId,
        provenance: "submission",
        entryPath: "index.html",
      });
      expect(pending.galleryItemId).toBe(galleryItemId);

      const beforeReady = await client.query<{ status: string }>(`SELECT status FROM gallery_publishes WHERE id = $1`, [
        pending.id,
      ]);
      expect(beforeReady.rows[0]?.status).toBe("pending");

      await markGalleryPublishReady(p, {
        publishId: pending.id,
        storagePrefix: `gallery/${galleryItemId}`,
        manifestHash: "a".repeat(64),
        files: [
          {
            path: "index.html",
            storageKey: "index.html",
            mimeType: "text/html",
            sizeBytes: 100,
            sha256: "b".repeat(64),
          },
          { path: "hero.png", storageKey: "hero.png", mimeType: "image/png", sizeBytes: 2000, sha256: "c".repeat(64) },
        ],
      });

      const afterReady = await client.query<{ status: string; ready_at: Date | null }>(
        `SELECT status, ready_at FROM gallery_publishes WHERE id = $1`,
        [pending.id],
      );
      expect(afterReady.rows[0]?.status).toBe("ready");
      expect(afterReady.rows[0]?.ready_at).not.toBeNull();

      const files = await client.query<{ relative_path: string }>(
        `SELECT relative_path FROM gallery_publish_files WHERE gallery_publish_id = $1 ORDER BY relative_path`,
        [pending.id],
      );
      expect(files.rows.map((r) => r.relative_path)).toEqual(["hero.png", "index.html"]);

      // Not active until explicitly activated.
      const itemBefore = await client.query<{ active_publish_id: string | null }>(
        `SELECT active_publish_id FROM gallery_items WHERE id = $1`,
        [galleryItemId],
      );
      expect(itemBefore.rows[0]?.active_publish_id).toBeNull();

      const activation = await activateGalleryPublish(p, { galleryItemId, publishId: pending.id });
      expect(activation).toEqual({ activated: true });

      const itemAfter = await client.query<{ active_publish_id: string | null }>(
        `SELECT active_publish_id FROM gallery_items WHERE id = $1`,
        [galleryItemId],
      );
      expect(itemAfter.rows[0]?.active_publish_id).toBe(pending.id);
    });
  });

  // Deliberately NOT inside withTx: the old non-atomic implementation only
  // leaked partial state across autocommit boundaries, which a wrapping
  // transaction would mask. Runs on the real pool with explicit cleanup.
  test("markGalleryPublishReady is atomic: a failing file row leaves the publish pending with no files", async () => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO gallery_items (title) VALUES ('atomicity test') RETURNING id`,
    );
    const galleryItemId = rows[0]?.id;
    if (!galleryItemId) throw new Error("seed failed");
    try {
      const pending = await insertPendingGalleryPublish(pool, {
        galleryItemId,
        provenance: "submission",
        entryPath: "index.html",
      });

      const file = { storageKey: "index.html", mimeType: "text/html", sizeBytes: 100, sha256: "b".repeat(64) };
      // Duplicate relative_path violates idx_gallery_publish_files_path.
      await expect(
        markGalleryPublishReady(pool, {
          publishId: pending.id,
          storagePrefix: `gallery/${galleryItemId}`,
          manifestHash: "a".repeat(64),
          files: [
            { ...file, path: "index.html" },
            { ...file, path: "index.html" },
          ],
        }),
      ).rejects.toThrow();

      const publish = await pool.query<{ status: string }>(`SELECT status FROM gallery_publishes WHERE id = $1`, [
        pending.id,
      ]);
      expect(publish.rows[0]?.status).toBe("pending");
      const files = await pool.query(`SELECT 1 FROM gallery_publish_files WHERE gallery_publish_id = $1`, [pending.id]);
      expect(files.rows.length).toBe(0);
    } finally {
      await pool.query(`DELETE FROM gallery_items WHERE id = $1`, [galleryItemId]);
    }
  });

  test("concurrent ready transitions for the same item and hash reuse one publish atomically", async () => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO gallery_items (title) VALUES ('ready dedupe race') RETURNING id`,
    );
    const galleryItemId = rows[0]?.id;
    if (!galleryItemId) throw new Error("seed failed");
    try {
      const [left, right] = await Promise.all(
        ["left", "right"].map((sourceUrl) =>
          insertPendingGalleryPublish(pool, {
            galleryItemId,
            provenance: "migration",
            entryPath: "index.html",
            sourceUrl,
          }),
        ),
      );
      if (!left || !right) throw new Error("pending publish seed failed");
      const manifestHash = "d".repeat(64);
      const readyIds = await Promise.all(
        [left, right].map((pending) =>
          markGalleryPublishReady(pool, {
            publishId: pending.id,
            storagePrefix: manifestHash,
            manifestHash,
            files: [
              {
                path: "index.html",
                storageKey: "index.html",
                mimeType: "text/html",
                sizeBytes: 2,
                sha256: "e".repeat(64),
              },
            ],
          }),
        ),
      );

      expect(new Set(readyIds).size).toBe(1);
      const publishes = await pool.query<{ id: string; status: string }>(
        `SELECT id, status FROM gallery_publishes WHERE gallery_item_id = $1`,
        [galleryItemId],
      );
      const readyPublishId = readyIds[0];
      if (!readyPublishId) throw new Error("ready transition returned no publish id");
      expect(publishes.rows).toEqual([{ id: readyPublishId, status: "ready" }]);
      const files = await pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM gallery_publish_files WHERE gallery_publish_id = $1`,
        [readyPublishId],
      );
      expect(files.rows[0]?.count).toBe("1");
    } finally {
      await pool.query(`DELETE FROM gallery_items WHERE id = $1`, [galleryItemId]);
    }
  });

  test("activateGalleryPublish refuses to activate a publish that is not ready", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const p = client as unknown as PgPool;
      const pending = await insertPendingGalleryPublish(p, {
        galleryItemId,
        provenance: "submission",
        entryPath: "index.html",
      });

      const activation = await activateGalleryPublish(p, { galleryItemId, publishId: pending.id });
      expect(activation).toEqual({ activated: false });

      const item = await client.query<{ active_publish_id: string | null }>(
        `SELECT active_publish_id FROM gallery_items WHERE id = $1`,
        [galleryItemId],
      );
      expect(item.rows[0]?.active_publish_id).toBeNull();
    });
  });

  test("activateGalleryPublish refuses to activate a ready publish belonging to a different item", async () => {
    await withTx(pool, async (client) => {
      const itemA = await seedGalleryItem(client, "Item A");
      const itemB = await seedGalleryItem(client, "Item B");
      const p = client as unknown as PgPool;

      const pending = await insertPendingGalleryPublish(p, {
        galleryItemId: itemA,
        provenance: "submission",
        entryPath: "index.html",
      });
      await markGalleryPublishReady(p, {
        publishId: pending.id,
        storagePrefix: `gallery/${itemA}`,
        manifestHash: "a".repeat(64),
        files: [],
      });

      const activation = await activateGalleryPublish(p, { galleryItemId: itemB, publishId: pending.id });
      expect(activation).toEqual({ activated: false });
    });
  });

  test("markGalleryPublishFailed records the first rejection code and full detail, never activates", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const p = client as unknown as PgPool;
      const pending = await insertPendingGalleryPublish(p, {
        galleryItemId,
        provenance: "submission",
        entryPath: "index.html",
      });

      await markGalleryPublishFailed(p, {
        publishId: pending.id,
        rejections: [
          {
            code: "GALLERY_PREFLIGHT_REJECTED_SCHEME",
            referencedFrom: "index.html",
            ref: "file:///etc/passwd",
            scheme: "file",
          },
        ],
      });

      const row = await client.query<{ status: string; failure_code: string | null }>(
        `SELECT status, failure_code FROM gallery_publishes WHERE id = $1`,
        [pending.id],
      );
      expect(row.rows[0]).toEqual({ status: "failed", failure_code: "GALLERY_PREFLIGHT_REJECTED_SCHEME" });

      const activation = await activateGalleryPublish(p, { galleryItemId, publishId: pending.id });
      expect(activation).toEqual({ activated: false });
    });
  });

  test("findLatestReadyGalleryPublish returns only the newest ready row for that item", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const p = client as unknown as PgPool;

      expect(await findLatestReadyGalleryPublish(p, galleryItemId)).toBeNull();

      const first = await insertPendingGalleryPublish(p, {
        galleryItemId,
        provenance: "submission",
        entryPath: "index.html",
      });
      await markGalleryPublishReady(p, {
        publishId: first.id,
        storagePrefix: `gallery/${galleryItemId}/1`,
        manifestHash: "a".repeat(64),
        files: [],
      });

      const second = await insertPendingGalleryPublish(p, {
        galleryItemId,
        provenance: "submission",
        entryPath: "index.html",
      });
      await markGalleryPublishReady(p, {
        publishId: second.id,
        storagePrefix: `gallery/${galleryItemId}/2`,
        manifestHash: "b".repeat(64),
        files: [],
      });

      const latest = await findLatestReadyGalleryPublish(p, galleryItemId);
      expect(latest?.id).toBe(second.id);
    });
  });

  test("gallery_publishes cascades away when its gallery item is deleted", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const p = client as unknown as PgPool;
      const pending = await insertPendingGalleryPublish(p, {
        galleryItemId,
        provenance: "submission",
        entryPath: "index.html",
      });

      await client.query(`DELETE FROM gallery_items WHERE id = $1`, [galleryItemId]);

      const row = await client.query(`SELECT id FROM gallery_publishes WHERE id = $1`, [pending.id]);
      expect(row.rows).toEqual([]);
    });
  });

  test("findActiveGalleryPublish returns the active publish's bundle digest and entry path", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const p = client as unknown as PgPool;

      expect(await findActiveGalleryPublish(p, galleryItemId)).toBeNull();

      const pending = await insertPendingGalleryPublish(p, {
        galleryItemId,
        provenance: "submission",
        entryPath: "index.html",
      });
      await markGalleryPublishReady(p, {
        publishId: pending.id,
        storagePrefix: "abc123",
        manifestHash: "abc123",
        files: [],
      });
      // ready but not active — still null.
      expect(await findActiveGalleryPublish(p, galleryItemId)).toBeNull();

      await activateGalleryPublish(p, { galleryItemId, publishId: pending.id });
      expect(await findActiveGalleryPublish(p, galleryItemId)).toEqual({
        id: pending.id,
        bundleDigest: "abc123",
        entryPath: "index.html",
      });
    });
  });

  test("rollback restores the previous pointer and keeps both frozen copies", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const p = client as unknown as PgPool;

      const first = await seedReadyPublish(p, galleryItemId, "1".repeat(64));
      const second = await seedReadyPublish(p, galleryItemId, "2".repeat(64));

      await activateGalleryPublish(p, { galleryItemId, publishId: first });
      await activateGalleryPublish(p, { galleryItemId, publishId: second });
      expect((await findActiveGalleryPublish(p, galleryItemId))?.id).toBe(second);

      const rolled = await rollbackGalleryPublish(p, { galleryItemId, expectedActivePublishId: second });
      expect(rolled).toEqual({ rolledBack: true, activePublishId: first });
      expect((await findActiveGalleryPublish(p, galleryItemId))?.id).toBe(first);

      // The rollback target is consumed. A retry cannot toggle the rejected
      // publish live again.
      expect(await rollbackGalleryPublish(p, { galleryItemId, expectedActivePublishId: second })).toEqual({
        rolledBack: false,
        activePublishId: null,
      });
      expect((await findActiveGalleryPublish(p, galleryItemId))?.id).toBe(first);

      // Rollback is a pointer change: no frozen copy is deleted, so the
      // evidence for a second comparison survives.
      const surviving = await client.query<{ count: string }>(
        `SELECT count(*) AS count FROM gallery_publishes WHERE gallery_item_id = $1 AND status = 'ready'`,
        [galleryItemId],
      );
      expect(surviving.rows[0]?.count).toBe("2");
    });
  });

  test("rollback of a first-ever activation returns the item to no frozen copy", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const p = client as unknown as PgPool;

      const only = await seedReadyPublish(p, galleryItemId, "3".repeat(64));
      await activateGalleryPublish(p, { galleryItemId, publishId: only });

      expect(await rollbackGalleryPublish(p, { galleryItemId, expectedActivePublishId: only })).toEqual({
        rolledBack: true,
        activePublishId: null,
      });
      expect(await findActiveGalleryPublish(p, galleryItemId)).toBeNull();
    });
  });

  test("re-activating the already-active publish does not overwrite the rollback target", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const p = client as unknown as PgPool;

      const first = await seedReadyPublish(p, galleryItemId, "4".repeat(64));
      const second = await seedReadyPublish(p, galleryItemId, "5".repeat(64));
      await activateGalleryPublish(p, { galleryItemId, publishId: first });
      await activateGalleryPublish(p, { galleryItemId, publishId: second });

      // A double-click on Activate must not make `second` its own rollback target.
      expect(await activateGalleryPublish(p, { galleryItemId, publishId: second })).toEqual({ activated: false });
      expect(await rollbackGalleryPublish(p, { galleryItemId, expectedActivePublishId: second })).toEqual({
        rolledBack: true,
        activePublishId: first,
      });
    });
  });

  test("rollback on an item that was never activated changes nothing", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const p = client as unknown as PgPool;

      expect(
        await rollbackGalleryPublish(p, {
          galleryItemId,
          expectedActivePublishId: "00000000-0000-4000-8000-000000000000",
        }),
      ).toEqual({ rolledBack: false, activePublishId: null });
      expect(await findActiveGalleryPublish(p, galleryItemId)).toBeNull();
    });
  });

  test("the migration report shows migrated and unmigrated items with their latest ready candidate", async () => {
    await withTx(pool, async (client) => {
      const p = client as unknown as PgPool;
      const migrated = await seedGalleryItem(client, "Migrated item");
      const untouched = await seedGalleryItem(client, "Untouched item");
      await client.query(`UPDATE gallery_items SET status = 'approved' WHERE id = ANY($1)`, [[migrated, untouched]]);

      const publishId = await seedReadyPublish(p, migrated, "6".repeat(64));
      await activateGalleryPublish(p, { galleryItemId: migrated, publishId });

      const report = await listGalleryMigrationReport(p);
      const migratedRow = report.find((row) => row.id === migrated);
      expect(migratedRow?.activePublishId).toBe(publishId);
      expect(migratedRow?.latestReadyPublishId).toBe(publishId);
      expect(migratedRow?.latestReadyManifestHash).toBe("6".repeat(64));

      const untouchedRow = report.find((row) => row.id === untouched);
      expect(untouchedRow?.activePublishId).toBeNull();
      expect(untouchedRow?.latestReadyPublishId).toBeNull();
    });
  });

  test("the migration report excludes rejected items", async () => {
    await withTx(pool, async (client) => {
      const p = client as unknown as PgPool;
      const rejected = await seedGalleryItem(client, "Rejected item");
      await client.query(`UPDATE gallery_items SET status = 'rejected' WHERE id = $1`, [rejected]);

      const report = await listGalleryMigrationReport(p);
      expect(report.find((row) => row.id === rejected)).toBeUndefined();
    });
  });
});
