import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "../../__tests__/setup.ts";
import type { GalleryPreflightSource } from "../preflight.ts";
import { findLatestReadyGalleryPublish } from "../store.ts";
import { freezeAndRecordGalleryPublish, preflightGalleryCandidate } from "../submit.ts";

const DB_AVAILABLE = await isDbReachable();
const ACTOR = { kind: "runner", principal: "gallery-submit-test" } as const;

function fakeSource(files: Record<string, string>): GalleryPreflightSource {
  const encoder = new TextEncoder();
  return {
    async readText(path) {
      return path in files ? (files[path] ?? null) : null;
    },
    async exists(path) {
      return path in files;
    },
    async readBytes(path) {
      return path in files ? encoder.encode(files[path]) : null;
    },
  };
}

async function seedGalleryItem(client: PgClient, title = "Test showcase"): Promise<string> {
  const { rows } = await client.query<{ id: string }>(`INSERT INTO gallery_items (title) VALUES ($1) RETURNING id`, [
    title,
  ]);
  const id = rows[0]?.id;
  if (!id) throw new Error("seedGalleryItem: INSERT returned no id");
  return id;
}

const publishRoots: string[] = [];
afterEach(async () => {
  await Promise.all(publishRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function freshPublishRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "gallery-submit-root-"));
  publishRoots.push(root);
  return root;
}

describe.skipIf(!DB_AVAILABLE)("preflightGalleryCandidate", () => {
  test("passes for a clean candidate and rejects a candidate referencing file://", async () => {
    const clean = await preflightGalleryCandidate(fakeSource({ "index.html": "<h1>hi</h1>" }), "index.html");
    expect(clean.ok).toBe(true);

    const bad = await preflightGalleryCandidate(
      fakeSource({ "index.html": '<img src="file:///etc/passwd">' }),
      "index.html",
    );
    expect(bad.ok).toBe(false);
  });
});

describe.skipIf(!DB_AVAILABLE)("freezeAndRecordGalleryPublish (real Postgres)", () => {
  let pool: PgPool;
  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("a clean submission is recorded ready but NOT activated by default", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const publishRoot = await freshPublishRoot();
      const p = client as unknown as PgPool;

      const result = await freezeAndRecordGalleryPublish({
        pool: p,
        source: fakeSource({ "index.html": "<h1>hi</h1>" }),
        publishRoot,
        galleryItemId,
        entryPath: "index.html",
        provenance: "submission",
        actor: ACTOR,
      });

      expect(result.freeze.ok).toBe(true);
      expect(result.activated).toBe(false);

      const row = await client.query<{ status: string }>(`SELECT status FROM gallery_publishes WHERE id = $1`, [
        result.publishId,
      ]);
      expect(row.rows[0]?.status).toBe("ready");

      const item = await client.query<{ active_publish_id: string | null }>(
        `SELECT active_publish_id FROM gallery_items WHERE id = $1`,
        [galleryItemId],
      );
      expect(item.rows[0]?.active_publish_id).toBeNull();

      expect((await findLatestReadyGalleryPublish(p, galleryItemId))?.id).toBe(result.publishId);
    });
  });

  test("admin direct-add (activateOnReady) activates immediately", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const publishRoot = await freshPublishRoot();
      const p = client as unknown as PgPool;

      const result = await freezeAndRecordGalleryPublish({
        pool: p,
        source: fakeSource({ "index.html": "<h1>hi</h1>" }),
        publishRoot,
        galleryItemId,
        entryPath: "index.html",
        provenance: "admin-direct-add",
        actor: ACTOR,
        activateOnReady: true,
      });

      expect(result.activated).toBe(true);
      const item = await client.query<{ active_publish_id: string | null }>(
        `SELECT active_publish_id FROM gallery_items WHERE id = $1`,
        [galleryItemId],
      );
      expect(item.rows[0]?.active_publish_id).toBe(result.publishId);
    });
  });

  test("a rejected source is recorded failed and never activated, even with activateOnReady", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const publishRoot = await freshPublishRoot();
      const p = client as unknown as PgPool;

      const result = await freezeAndRecordGalleryPublish({
        pool: p,
        source: fakeSource({ "index.html": '<img src="file:///etc/passwd">' }),
        publishRoot,
        galleryItemId,
        entryPath: "index.html",
        provenance: "admin-direct-add",
        actor: ACTOR,
        activateOnReady: true,
      });

      expect(result.freeze.ok).toBe(false);
      expect(result.activated).toBe(false);

      const row = await client.query<{ status: string; failure_code: string | null }>(
        `SELECT status, failure_code FROM gallery_publishes WHERE id = $1`,
        [result.publishId],
      );
      expect(row.rows[0]).toEqual({ status: "failed", failure_code: "GALLERY_PREFLIGHT_REJECTED_SCHEME" });

      const item = await client.query<{ active_publish_id: string | null }>(
        `SELECT active_publish_id FROM gallery_items WHERE id = $1`,
        [galleryItemId],
      );
      expect(item.rows[0]?.active_publish_id).toBeNull();
    });
  });

  test("rerunning against unchanged content is idempotent — no duplicate ready row, no constraint violation", async () => {
    await withTx(pool, async (client) => {
      const galleryItemId = await seedGalleryItem(client);
      const publishRoot = await freshPublishRoot();
      const p = client as unknown as PgPool;
      const args = {
        pool: p,
        source: fakeSource({ "index.html": "<h1>hi</h1>" }),
        publishRoot,
        galleryItemId,
        entryPath: "index.html",
        provenance: "migration" as const,
        actor: ACTOR,
      };

      const first = await freezeAndRecordGalleryPublish(args);
      const second = await freezeAndRecordGalleryPublish(args);

      expect(first.freeze.ok).toBe(true);
      expect(second.freeze.ok).toBe(true);
      // The rerun reuses the first ready publish rather than creating a
      // second one for the same content.
      expect(second.publishId).toBe(first.publishId);

      const readyRows = await client.query<{ id: string }>(
        `SELECT id FROM gallery_publishes WHERE gallery_item_id = $1 AND status = 'ready'`,
        [galleryItemId],
      );
      expect(readyRows.rows.map((r) => r.id)).toEqual([first.publishId]);

      const fileRows = await client.query<{ relative_path: string }>(
        `SELECT relative_path FROM gallery_publish_files WHERE gallery_publish_id = $1`,
        [first.publishId],
      );
      expect(fileRows.rows).toHaveLength(1);

      // The second call's pending row was cleaned up, not left orphaned.
      const totalRows = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM gallery_publishes WHERE gallery_item_id = $1`,
        [galleryItemId],
      );
      expect(totalRows.rows[0]?.count).toBe("1");
    });
  });
});
