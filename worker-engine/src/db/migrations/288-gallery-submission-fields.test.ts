import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";

const up = readFileSync(new URL("./288-gallery-submission-fields.sql", import.meta.url), "utf8");
const down = readFileSync(new URL("./288-gallery-submission-fields.down.sql", import.meta.url), "utf8");
const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("288 gallery submission fields database contract", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("a case can hold a link, a still and a clip at the same time", async () => {
    const inserted = await pool.query<{ id: string }>(
      `INSERT INTO gallery_items (title, category, submitted_url, thumbnail_url, motion_url)
       VALUES ('Case', 'landing-page', 'https://studio.example.test/tasks/abc', '/still.jpg', '/clip.mp4')
       RETURNING id::text`,
    );
    const id = inserted.rows[0]?.id;
    const row = await pool.query<{ submitted_url: string; thumbnail_url: string; motion_url: string }>(
      `SELECT submitted_url, thumbnail_url, motion_url FROM gallery_items WHERE id = $1`,
      [id],
    );
    expect(row.rows[0]).toEqual({
      submitted_url: "https://studio.example.test/tasks/abc",
      thumbnail_url: "/still.jpg",
      motion_url: "/clip.mp4",
    });
    await pool.query(`DELETE FROM gallery_items WHERE id = $1`, [id]);
  });

  test("tags default to an empty list and must stay a bounded array", async () => {
    const inserted = await pool.query<{ id: string; tags: unknown }>(
      `INSERT INTO gallery_items (title, category) VALUES ('Tagless', 'landing-page') RETURNING id::text, tags`,
    );
    expect(inserted.rows[0]?.tags).toEqual([]);
    await expect(
      pool.query(`UPDATE gallery_items SET tags = '{"not":"a list"}'::jsonb WHERE id = $1`, [inserted.rows[0]?.id]),
    ).rejects.toThrow();
    await expect(
      pool.query(`UPDATE gallery_items SET metadata = '["not an object"]'::jsonb WHERE id = $1`, [
        inserted.rows[0]?.id,
      ]),
    ).rejects.toThrow();
    await pool.query(`DELETE FROM gallery_items WHERE id = $1`, [inserted.rows[0]?.id]);
  });

  test("seeds the six tabs in order, keeps every used category and fills a blank one", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(down);
      await client.query(
        `INSERT INTO gallery_items (title, category, status, is_published) VALUES
           ('Deck', 'pitch-decks', 'approved', TRUE),
           ('Draft', 'old-kind', 'pending', FALSE),
           ('Blank', '', 'pending', FALSE)`,
      );
      await client.query(up);
      const rows = await client.query<{ slug: string; label: string; is_active: boolean }>(
        `SELECT slug, label, is_active FROM gallery_categories ORDER BY position, slug`,
      );
      expect(rows.rows.slice(0, 6).map((row) => row.slug)).toEqual([
        "landing-page",
        "emails",
        "presentations",
        "apps",
        "ads",
        "videos",
      ]);
      expect(rows.rows[0]).toEqual({ slug: "landing-page", label: "Landing page", is_active: true });
      expect(rows.rows.find((row) => row.slug === "pitch-decks")).toEqual({
        slug: "pitch-decks",
        label: "Pitch decks",
        is_active: true,
      });
      expect(rows.rows.find((row) => row.slug === "old-kind")?.is_active).toBe(false);
      const blank = await client.query<{ category: string }>(
        `SELECT category FROM gallery_items WHERE title = 'Blank'`,
      );
      expect(blank.rows[0]?.category).toBe("landing-page");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
