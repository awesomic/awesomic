import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "../../../__tests__/setup.ts";
import { publicGalleryItemSelect } from "../../lib/gallery-public-item-query.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { createGalleryLikeHandlers, recordGalleryItemCopy } from "../gallery-likes.ts";

const DB_AVAILABLE = await isDbReachable();

/** Every statement runs on the test transaction's client, so all rows roll back. */
function txPool(client: PgClient): PgPool {
  return { query: (sql: string, values?: unknown[]) => client.query(sql, values) } as unknown as PgPool;
}

const as = (userId: string) => ({ userId, userRole: "user" }) as AuthContext;
const req = (path = "/trends/x/like") => new Request(`http://test.local${path}`);

async function seedUser(client: PgClient): Promise<string> {
  const row = await client.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name)
     VALUES ('gallery-likes-' || gen_random_uuid() || '@test.local', 'x', 'Liker') RETURNING id`,
  );
  return row.rows[0]?.id ?? "";
}

type Visibility = "visible" | "pending" | "unpublished";

/** A trend with an author-uploaded still, so media eligibility needs no cover render. */
async function seedItem(client: PgClient, authorId: string, visibility: Visibility = "visible"): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO gallery_items (id, title, category, status, is_published, submitted_by, thumbnail_url)
     VALUES ($1, 'Trend', 'emails', $2, $3, $4, $5)`,
    [
      id,
      visibility === "pending" ? "pending" : "approved",
      visibility !== "unpublished",
      authorId,
      `/trends/${id}/uploads/${randomUUID()}.png`,
    ],
  );
  return id;
}

async function countOf(client: PgClient, table: "gallery_likes" | "gallery_item_copies", itemId: string) {
  const { rows } = await client.query<{ n: number }>(
    `SELECT COUNT(*)::integer AS n FROM ${table} WHERE gallery_item_id = $1`,
    [itemId],
  );
  return rows[0]?.n ?? 0;
}

describe.skipIf(!DB_AVAILABLE)("trend likes (real Postgres)", () => {
  let pool: PgPool;
  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("liking a visible trend is idempotent and counts each person once", async () => {
    await withTx(pool, async (client) => {
      const [author, ada, bob] = [await seedUser(client), await seedUser(client), await seedUser(client)];
      const itemId = await seedItem(client, author);
      const likes = createGalleryLikeHandlers(txPool(client));

      expect(await (await likes.handleLikeItem(req(), as(ada), itemId)).json()).toEqual({ liked: true, like_count: 1 });
      expect(await (await likes.handleLikeItem(req(), as(ada), itemId)).json()).toEqual({ liked: true, like_count: 1 });
      expect(await (await likes.handleLikeItem(req(), as(bob), itemId)).json()).toEqual({ liked: true, like_count: 2 });

      // The shared card query reports the same count and the viewer's own state.
      const card = await client.query(`${publicGalleryItemSelect(2)} WHERE gi.id = $1`, [itemId, ada]);
      expect(card.rows[0]).toMatchObject({ like_count: 2, liked_by_me: true, copy_count: 0 });
      const anonymous = await client.query(`${publicGalleryItemSelect()} WHERE gi.id = $1`, [itemId]);
      expect(anonymous.rows[0]).toMatchObject({ like_count: 2, liked_by_me: false });
    });
  });

  test("pending, unpublished, missing and malformed ids are the same 404 and gain no like", async () => {
    await withTx(pool, async (client) => {
      const [author, ada] = [await seedUser(client), await seedUser(client)];
      const pending = await seedItem(client, author, "pending");
      const unpublished = await seedItem(client, author, "unpublished");
      const likes = createGalleryLikeHandlers(txPool(client));

      for (const itemId of [pending, unpublished, randomUUID(), "not-a-uuid"]) {
        await expect(likes.handleLikeItem(req(), as(ada), itemId)).rejects.toMatchObject({
          code: "NOT_FOUND",
          statusCode: 404,
        });
      }
      expect(await countOf(client, "gallery_likes", pending)).toBe(0);
      expect(await countOf(client, "gallery_likes", unpublished)).toBe(0);
    });
  });

  test("unlike is idempotent and still works after the trend was hidden", async () => {
    await withTx(pool, async (client) => {
      const [author, ada, bob] = [await seedUser(client), await seedUser(client), await seedUser(client)];
      const itemId = await seedItem(client, author);
      const likes = createGalleryLikeHandlers(txPool(client));
      await likes.handleLikeItem(req(), as(ada), itemId);
      await likes.handleLikeItem(req(), as(bob), itemId);
      await client.query(`UPDATE gallery_items SET is_published = FALSE WHERE id = $1`, [itemId]);

      // The like row is removed, but a hidden trend never reveals its count.
      const first = await likes.handleUnlikeItem(req(), as(ada), itemId);
      expect(await first.json()).toEqual({ liked: false, like_count: 0 });
      const remaining = await client.query(`SELECT user_id FROM gallery_likes WHERE gallery_item_id = $1`, [itemId]);
      expect(remaining.rows.map((row) => row.user_id)).toEqual([bob]);
      const again = await likes.handleUnlikeItem(req(), as(ada), itemId);
      expect(await again.json()).toEqual({ liked: false, like_count: 0 });
      for (const unknownId of [randomUUID(), "not-a-uuid"]) {
        const res = await likes.handleUnlikeItem(req(), as(ada), unknownId);
        expect(await res.json()).toEqual({ liked: false, like_count: 0 });
      }
    });
  });

  test("the liked list is the caller's own visible likes, newest first, served privately", async () => {
    await withTx(pool, async (client) => {
      const [author, ada, bob] = [await seedUser(client), await seedUser(client), await seedUser(client)];
      const older = await seedItem(client, author);
      const newer = await seedItem(client, author);
      const hidden = await seedItem(client, author);
      const bobsOnly = await seedItem(client, author);
      const likes = createGalleryLikeHandlers(txPool(client));
      for (const itemId of [older, newer, hidden]) await likes.handleLikeItem(req(), as(ada), itemId);
      await likes.handleLikeItem(req(), as(bob), bobsOnly);
      await client.query(
        `UPDATE gallery_likes SET created_at = NOW() - (CASE gallery_item_id WHEN $1 THEN 2 ELSE 1 END) * INTERVAL '1 hour'
          WHERE user_id = $2`,
        [older, ada],
      );
      // Pending again after an edit: liked earlier, but no longer public.
      await client.query(`UPDATE gallery_items SET status = 'pending' WHERE id = $1`, [hidden]);

      const res = await likes.handleListLikedTrends(req("/me/liked-trends"), as(ada));
      const body = (await res.json()) as { items: { id: string; liked_by_me: boolean }[]; total: number };
      expect(body.items.map((item) => item.id)).toEqual([newer, older]);
      expect(body.items.every((item) => item.liked_by_me)).toBe(true);
      expect(body.total).toBe(2);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(res.headers.get("Vary")).toBe("Cookie, Authorization");

      const page = await likes.handleListLikedTrends(req("/me/liked-trends?limit=1&offset=1"), as(ada));
      const paged = (await page.json()) as { items: { id: string }[]; total: number };
      expect(paged.items.map((item) => item.id)).toEqual([older]);
      expect(paged.total).toBe(2);
    });
  });

  test("signed-out callers get 401 on every like route", async () => {
    const likes = createGalleryLikeHandlers(pool);
    const anon = as("");
    await expect(likes.handleLikeItem(req(), anon, randomUUID())).rejects.toMatchObject({ statusCode: 401 });
    await expect(likes.handleUnlikeItem(req(), anon, randomUUID())).rejects.toMatchObject({ statusCode: 401 });
    await expect(likes.handleListLikedTrends(req("/me/liked-trends"), anon)).rejects.toMatchObject({
      statusCode: 401,
    });
  });
});

describe.skipIf(!DB_AVAILABLE)("trend copy record (real Postgres)", () => {
  let pool: PgPool;
  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("records one copy per person, never the author's own, and rolls back with the clone", async () => {
    await withTx(pool, async (client) => {
      const [author, ada] = [await seedUser(client), await seedUser(client)];
      const itemId = await seedItem(client, author);

      await recordGalleryItemCopy(client, { itemId, userId: ada, submittedBy: author });
      await recordGalleryItemCopy(client, { itemId, userId: ada, submittedBy: author });
      await recordGalleryItemCopy(client, { itemId, userId: author, submittedBy: author });
      expect(await countOf(client, "gallery_item_copies", itemId)).toBe(1);

      const reader = await seedUser(client);
      await client.query("SAVEPOINT failed_clone");
      await recordGalleryItemCopy(client, { itemId, userId: reader, submittedBy: author });
      await client.query("ROLLBACK TO SAVEPOINT failed_clone");
      expect(await countOf(client, "gallery_item_copies", itemId)).toBe(1);

      const card = await client.query(`${publicGalleryItemSelect()} WHERE gi.id = $1`, [itemId]);
      expect(card.rows[0]).toMatchObject({ copy_count: 1 });
    });
  });
});
