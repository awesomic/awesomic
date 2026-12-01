import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";

const up = readFileSync(new URL("./357-gallery-media-optimize-jobs.sql", import.meta.url), "utf8");
const down = readFileSync(new URL("./357-gallery-media-optimize-jobs.down.sql", import.meta.url), "utf8");
const DB_AVAILABLE = await isDbReachable();

describe("357 gallery media optimize jobs migration text", () => {
  test("creates what the down migration drops", () => {
    expect(up).toContain("CREATE TABLE IF NOT EXISTS gallery_media_optimize_jobs");
    expect(up).toContain("REFERENCES gallery_items(id) ON DELETE CASCADE");
    expect(up).toContain("UNIQUE (gallery_item_id, media_column, source_url)");
    expect(up).toContain("ON CONFLICT (gallery_item_id, media_column, source_url) DO NOTHING");
    expect(down).toContain("DROP TABLE IF EXISTS gallery_media_optimize_jobs");
    expect(up).toContain("ADD COLUMN IF NOT EXISTS thumbnail_auto_poster BOOLEAN NOT NULL DEFAULT FALSE");
    expect(down).toContain("DROP COLUMN IF EXISTS thumbnail_auto_poster");
  });
});

describe.skipIf(!DB_AVAILABLE)("357 gallery media optimize jobs database contract", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  const upload = (itemId: string, ext: string) => `/trends/${itemId}/uploads/${randomUUID()}.${ext}`;

  test("queues exactly the existing server uploads, once, and the rollback drops the queue", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(down);
      const [image, video, linked, foreign] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      const imageUrl = upload(image, "png");
      const videoUrl = upload(video, "MOV");
      const videoStill = upload(video, "jpg");
      const linkedClip = upload(linked, "mp4");
      const rows: Array<[string, string | null, string | null, string | null]> = [
        // An image upload fills the still and the source with one file: one job.
        [image, imageUrl, imageUrl, null],
        [video, videoStill, videoUrl, null],
        // A link submission: share link and rendered cover are not uploads, its clip is.
        [linked, "/api/gallery/covers/cover.jpg", "https://studio.example.com/share/abc", linkedClip],
        // Another case's path, a GIF, and an external file are never queued.
        [foreign, upload(foreign, "gif"), upload(image, "mp4"), "https://cdn.example.com/clip.mp4"],
      ];
      for (const [id, thumbnail, submitted, motion] of rows) {
        await client.query(
          `INSERT INTO gallery_items (id, title, category, thumbnail_url, submitted_url, motion_url)
           VALUES ($1, 'Media', 'landing-page', $2, $3, $4)`,
          [id, thumbnail, submitted, motion],
        );
      }
      const jobs = async () =>
        (
          await client.query<{ gallery_item_id: string; media_column: string; source_url: string; status: string }>(
            `SELECT gallery_item_id::text, media_column, source_url, status
               FROM gallery_media_optimize_jobs
              WHERE gallery_item_id = ANY($1::uuid[])
              ORDER BY source_url`,
            [[image, video, linked, foreign]],
          )
        ).rows;

      await client.query(up);
      const expected = [
        { gallery_item_id: image, media_column: "thumbnail_url", source_url: imageUrl, status: "pending" },
        { gallery_item_id: video, media_column: "submitted_url", source_url: videoUrl, status: "pending" },
        { gallery_item_id: video, media_column: "thumbnail_url", source_url: videoStill, status: "pending" },
        { gallery_item_id: linked, media_column: "motion_url", source_url: linkedClip, status: "pending" },
      ].sort((a, b) => (a.source_url < b.source_url ? -1 : 1));
      expect(await jobs()).toEqual(expected);

      // Running it again changes nothing.
      await client.query(up);
      expect(await jobs()).toEqual(expected);

      await client.query("SAVEPOINT shape");
      await expect(
        client.query(
          `INSERT INTO gallery_media_optimize_jobs (gallery_item_id, media_column, source_url) VALUES ($1, 'tags', 'x')`,
          [image],
        ),
      ).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT shape");
      await expect(
        client.query(
          `UPDATE gallery_media_optimize_jobs SET last_error = repeat('x', 501) WHERE gallery_item_id = $1`,
          [image],
        ),
      ).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT shape");

      await client.query(`DELETE FROM gallery_items WHERE id = $1`, [video]);
      expect((await jobs()).map((job) => job.gallery_item_id)).not.toContain(video);

      const flag = await client.query<{ thumbnail_auto_poster: boolean }>(
        `SELECT thumbnail_auto_poster FROM gallery_items WHERE id = $1`,
        [image],
      );
      expect(flag.rows[0]?.thumbnail_auto_poster).toBe(false);

      await client.query(down);
      const table = await client.query(`SELECT to_regclass('gallery_media_optimize_jobs') AS name`);
      expect(table.rows[0]?.name).toBeNull();
      const column = await client.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_name = 'gallery_items' AND column_name = 'thumbnail_auto_poster'`,
      );
      expect(column.rows).toHaveLength(0);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
