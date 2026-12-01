import { describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { gallerySortOrderBy } from "@/api/routes/gallery-list-query.ts";
import { mapPublicItemRow, publicGalleryItemSelect } from "./gallery-public-item-query.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("public gallery item projection against the real schema", () => {
  test("counts likes and copies and reports the viewer's own like", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const users = await client.query<{ id: string }>(
        `INSERT INTO users (email, name)
         SELECT 'projection-' || gen_random_uuid() || '@example.test', 'Viewer' FROM generate_series(1, 2)
         RETURNING id::text`,
      );
      const [viewer, other] = users.rows.map((row) => row.id);
      const item = await client.query<{ id: string }>(
        `INSERT INTO gallery_items (title, category, models) VALUES ('Projected', 'landing-page', '["codex"]')
         RETURNING id::text`,
      );
      const itemId = item.rows[0]?.id;
      await client.query(`INSERT INTO gallery_likes (gallery_item_id, user_id) VALUES ($1, $2), ($1, $3)`, [
        itemId,
        viewer,
        other,
      ]);
      await client.query(`INSERT INTO gallery_item_copies (gallery_item_id, user_id) VALUES ($1, $2)`, [itemId, other]);

      const seen = await client.query(`${publicGalleryItemSelect(2)} WHERE gi.id = $1`, [itemId, viewer]);
      expect(mapPublicItemRow(seen.rows[0])).toMatchObject({
        models: ["codex"],
        like_count: 2,
        liked_by_me: true,
        copy_count: 1,
      });
      const anonymous = await client.query(`${publicGalleryItemSelect()} WHERE gi.id = $1`, [itemId]);
      expect(mapPublicItemRow(anonymous.rows[0])).toMatchObject({ like_count: 2, liked_by_me: false });
      const signedOut = await client.query(`${publicGalleryItemSelect(2)} WHERE gi.id = $1`, [itemId, null]);
      expect(mapPublicItemRow(signedOut.rows[0]).liked_by_me).toBe(false);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test("curated order groups by category tab position before per-category sort_order", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Emails (position 20) after Landing page (10), whatever sort_order each item carries.
      const inserted = await client.query<{ id: string; title: string }>(
        `INSERT INTO gallery_items (title, category, sort_order) VALUES
           ('email-1', 'emails', 1), ('landing-2', 'landing-page', 2),
           ('landing-1', 'landing-page', 1), ('email-2', 'emails', 2)
         RETURNING id::text, title`,
      );
      const ids = inserted.rows.map((row) => row.id);
      const ordered = await client.query<{ title: string }>(
        `SELECT gi.title FROM gallery_items gi WHERE gi.id = ANY($1::uuid[]) ORDER BY ${gallerySortOrderBy("curated")}`,
        [ids],
      );
      expect(ordered.rows.map((row) => row.title)).toEqual(["landing-1", "landing-2", "email-1", "email-2"]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
