import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";

const up = readFileSync(new URL("./321-trends-social.sql", import.meta.url), "utf8");
const down = readFileSync(new URL("./321-trends-social.down.sql", import.meta.url), "utf8");
const DB_AVAILABLE = await isDbReachable();

describe("321 trends social migration text", () => {
  test("creates what the down migration drops", () => {
    expect(up).toContain("CREATE TABLE IF NOT EXISTS gallery_likes");
    expect(up).toContain("CREATE TABLE IF NOT EXISTS gallery_item_copies");
    expect(up).toContain("ADD COLUMN IF NOT EXISTS models JSONB NOT NULL DEFAULT '[]'::jsonb");
    expect(up).not.toMatch(/USING GIN \(models\)/);
    expect(down).toContain("DROP TABLE IF EXISTS gallery_likes");
    expect(down).toContain("DROP TABLE IF EXISTS gallery_item_copies");
    expect(down).toContain("DROP COLUMN IF EXISTS models");
  });
});

describe.skipIf(!DB_AVAILABLE)("321 trends social database contract", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("likes and copies are one per person, bounded models, and cascade from the trend and the person", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const user = await client.query<{ id: string }>(
        `INSERT INTO users (email, name) VALUES ('likes-321-' || gen_random_uuid() || '@example.test', 'Liker')
         RETURNING id::text`,
      );
      const item = await client.query<{ id: string; models: unknown }>(
        `INSERT INTO gallery_items (title, category) VALUES ('Liked', 'landing-page') RETURNING id::text, models`,
      );
      const userId = user.rows[0]?.id;
      const itemId = item.rows[0]?.id;
      expect(item.rows[0]?.models).toEqual([]);

      for (const table of ["gallery_likes", "gallery_item_copies"]) {
        await client.query(`INSERT INTO ${table} (gallery_item_id, user_id) VALUES ($1, $2)`, [itemId, userId]);
        const again = await client.query(
          `INSERT INTO ${table} (gallery_item_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [itemId, userId],
        );
        expect(again.rowCount).toBe(0);
      }

      await client.query("SAVEPOINT shape");
      await expect(
        client.query(`UPDATE gallery_items SET models = $2::jsonb WHERE id = $1`, [
          itemId,
          JSON.stringify(Array.from({ length: 17 }, (_, index) => `m${index}`)),
        ]),
      ).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT shape");
      await expect(
        client.query(`UPDATE gallery_items SET models = '{"a":1}'::jsonb WHERE id = $1`, [itemId]),
      ).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT shape");

      await client.query(`DELETE FROM users WHERE id = $1`, [userId]);
      const left = await client.query<{ likes: number; copies: number }>(
        `SELECT (SELECT COUNT(*)::int FROM gallery_likes WHERE gallery_item_id = $1) AS likes,
                (SELECT COUNT(*)::int FROM gallery_item_copies WHERE gallery_item_id = $1) AS copies`,
        [itemId],
      );
      expect(left.rows[0]).toEqual({ likes: 0, copies: 0 });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test("adds the four categories after every tab and re-activates a retired one without renaming it", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(down);
      await client.query(`DELETE FROM gallery_categories WHERE slug IN ('social-media', 'games', 'branding')`);
      await client.query(
        `INSERT INTO gallery_categories (slug, label, position, is_active) VALUES ('posters', 'Old posters', 5, FALSE)
         ON CONFLICT (slug) DO UPDATE SET label = EXCLUDED.label, position = EXCLUDED.position, is_active = FALSE`,
      );
      const before = await client.query<{ max: number }>(`SELECT MAX(position)::int AS max FROM gallery_categories`);
      await client.query(up);
      const rows = await client.query<{ slug: string; label: string; position: number; is_active: boolean }>(
        `SELECT slug, label, position, is_active FROM gallery_categories
          WHERE slug IN ('posters', 'social-media', 'games', 'branding') ORDER BY position`,
      );
      const max = before.rows[0]?.max ?? 0;
      expect(rows.rows).toEqual([
        { slug: "posters", label: "Old posters", position: 5, is_active: true },
        { slug: "social-media", label: "Social media", position: max + 20, is_active: true },
        { slug: "games", label: "Games", position: max + 30, is_active: true },
        { slug: "branding", label: "Branding", position: max + 40, is_active: true },
      ]);
      // Running it twice changes nothing.
      await client.query(up);
      const again = await client.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM gallery_categories WHERE slug IN ('posters', 'social-media', 'games', 'branding')`,
      );
      expect(again.rows[0]?.count).toBe(4);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
