import { beforeAll, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { listGalleryCategories, listGalleryCategoryOptions } from "./gallery-categories.ts";

const DB_AVAILABLE = await isDbReachable();
const SEEDED = ["landing-page", "emails", "presentations", "apps", "ads", "videos"];

describe.skipIf(!DB_AVAILABLE)("listGalleryCategories (real Postgres)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("lists the seeded categories in tab order", async () => {
    const categories = await listGalleryCategories(pool);
    expect(categories.slice(0, SEEDED.length)).toEqual(SEEDED);
  });

  test("a new active row joins at its position and an inactive one stays hidden", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO gallery_categories (slug, label, position, is_active)
         VALUES ('pitch-decks', 'Pitch decks', 15, TRUE), ('retired-kind', 'Retired kind', 16, FALSE)`,
      );
      const categories = await listGalleryCategories(client as unknown as PgPool);
      expect(categories.slice(0, 3)).toEqual(["landing-page", "pitch-decks", "emails"]);
      expect(categories).not.toContain("retired-kind");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test("a category counts as published only once a public item with media is filed under it", async () => {
    const client = await pool.connect();
    const db = client as unknown as PgPool;
    const published = async () =>
      Object.fromEntries((await listGalleryCategoryOptions(db)).map((option) => [option.slug, option.published]));
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM gallery_items WHERE category IN ('ads', 'videos')`);
      const id = "0b6f2a54-8a51-4f3a-9d7e-5c1f0e2a7b31";
      await client.query(
        `INSERT INTO gallery_items (id, title, category, status, is_published, thumbnail_url)
         VALUES ($1, 'Ad', 'ads', 'approved', TRUE, NULL),
                (gen_random_uuid(), 'Pending video', 'videos', 'pending', FALSE, NULL)`,
        [id],
      );
      expect((await published()).ads).toBe(false);
      await client.query(`UPDATE gallery_items SET thumbnail_url = $2 WHERE id = $1`, [
        id,
        `/trends/${id}/uploads/5d2c1e7a-3b4f-4c6d-8e9f-0a1b2c3d4e5f.png`,
      ]);
      const options = await listGalleryCategoryOptions(db);
      expect(options.find((option) => option.slug === "ads")).toEqual({ slug: "ads", label: "Ads", published: true });
      expect((await published()).videos).toBe(false);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
