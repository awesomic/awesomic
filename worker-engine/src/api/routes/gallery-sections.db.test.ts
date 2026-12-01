import { beforeAll, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "@/__tests__/setup.ts";
import { listGalleryCategories } from "@/api/lib/gallery-categories.ts";
import { publicGalleryItemVisible } from "@/api/lib/gallery-public-eligibility.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { WorkerError } from "@/shared/index.ts";
import { buildPublicGalleryFilter } from "./gallery-list-query.ts";
import { createGallerySectionHandlers } from "./gallery-sections.ts";

const DB_AVAILABLE = await isDbReachable();
const anonymous = { userId: "", userRole: "user", teamId: null } as unknown as AuthContext;
const asUser = (userId: string, userRole = "user") => ({ userId, userRole, teamId: null }) as unknown as AuthContext;

interface ItemFixture {
  category: string;
  sortOrder?: number;
  tags?: string[];
  models?: string[];
  visible?: boolean;
}

async function insertItem(client: PgClient, fixture: ItemFixture): Promise<string> {
  const id = crypto.randomUUID();
  const visible = fixture.visible ?? true;
  await client.query(
    `INSERT INTO gallery_items (id, title, category, status, is_published, thumbnail_url, sort_order, tags, models)
     VALUES ($1, 'Fixture', $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
    [
      id,
      fixture.category,
      visible ? "approved" : "pending",
      visible,
      `/trends/${id}/uploads/${crypto.randomUUID()}.png`,
      fixture.sortOrder ?? 0,
      JSON.stringify(fixture.tags ?? []),
      JSON.stringify(fixture.models ?? []),
    ],
  );
  return id;
}

async function insertCategory(client: PgClient, position: number, isActive = true): Promise<string> {
  const slug = `b2-${crypto.randomUUID().slice(0, 8)}`;
  await client.query(`INSERT INTO gallery_categories (slug, label, position, is_active) VALUES ($1, $2, $3, $4)`, [
    slug,
    `Label ${slug}`,
    position,
    isActive,
  ]);
  return slug;
}

async function insertUser(client: PgClient): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO users (email, name) VALUES ('b2-' || gen_random_uuid() || '@example.test', 'Viewer') RETURNING id::text`,
  );
  return result.rows[0]?.id ?? "";
}

function get(path: string): Request {
  return new Request(`http://local.test${path}`);
}

async function statusOf(promise: Promise<Response>): Promise<number> {
  try {
    return (await promise).status;
  } catch (err) {
    if (err instanceof WorkerError) return err.statusCode;
    throw err;
  }
}

describe.skipIf(!DB_AVAILABLE)("trends sections, similar and category order (real Postgres)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("sections: active non-empty categories in tab order, each with its first `per` visible trends", async () => {
    await withTx(pool, async (client) => {
      const handlers = createGallerySectionHandlers(client as unknown as PgPool);
      const later = await insertCategory(client, 900_002);
      const earlier = await insertCategory(client, 900_001);
      const empty = await insertCategory(client, 900_003);
      const inactive = await insertCategory(client, 900_004, false);
      const second = await insertItem(client, { category: later, sortOrder: 2 });
      const first = await insertItem(client, { category: later, sortOrder: 1 });
      await insertItem(client, { category: later, sortOrder: 3 });
      await insertItem(client, { category: later, sortOrder: 0, visible: false });
      const only = await insertItem(client, { category: earlier });
      await insertItem(client, { category: inactive });
      const viewer = await insertUser(client);
      await client.query(`INSERT INTO gallery_likes (gallery_item_id, user_id) VALUES ($1, $2)`, [first, viewer]);

      const response = await handlers.handleListSections(get("/trends/sections?per=2"), asUser(viewer));
      expect(response.headers.get("Cache-Control")).toBe("private");
      expect(response.headers.get("Vary")).toBe("Cookie, Authorization");
      const { sections } = (await response.json()) as {
        sections: { slug: string; label: string; total: number; items: { id: string; liked_by_me: boolean }[] }[];
      };
      const mine = sections.filter((section) => [later, earlier, empty, inactive].includes(section.slug));
      expect(mine.map((section) => section.slug)).toEqual([earlier, later]);
      expect(mine[0]).toMatchObject({ label: `Label ${earlier}`, total: 1 });
      expect(mine[0]?.items.map((item) => item.id)).toEqual([only]);
      expect(mine[1]?.total).toBe(3);
      expect(mine[1]?.items.map((item) => item.id)).toEqual([first, second]);
      expect(mine[1]?.items.map((item) => item.liked_by_me)).toEqual([true, false]);

      const signedOut = await handlers.handleListSections(get("/trends/sections"), anonymous);
      expect(signedOut.headers.get("Cache-Control")).toBe("private, max-age=60");
      const body = (await signedOut.json()) as { sections: { slug: string; items: { liked_by_me: boolean }[] }[] };
      const laterSection = body.sections.find((section) => section.slug === later);
      expect(laterSection?.items.map((item) => item.liked_by_me)).toEqual([false, false, false]);
    });
  });

  test("sections never rank or read trends from an inactive category", async () => {
    await withTx(pool, async (client) => {
      const readIds: string[] = [];
      const recording = {
        query: async (sql: string, values?: unknown[]) => {
          const result = await client.query(sql, values);
          for (const row of result.rows as { id?: string }[]) if (row.id) readIds.push(row.id);
          return result;
        },
      } as unknown as PgPool;
      const inactive = await insertCategory(client, 900_005, false);
      const active = await insertCategory(client, 900_006);
      const hiddenTab = await insertItem(client, { category: inactive });
      const shown = await insertItem(client, { category: active });

      await createGallerySectionHandlers(recording).handleListSections(get("/trends/sections?per=24"), anonymous);
      expect(readIds).toContain(shown);
      expect(readIds).not.toContain(hiddenTab);
    });
  });

  test("similar: same category, visible, not itself, most shared tags first; hidden and missing are the same 404", async () => {
    await withTx(pool, async (client) => {
      const handlers = createGallerySectionHandlers(client as unknown as PgPool);
      const category = await insertCategory(client, 900_010);
      const other = await insertCategory(client, 900_011);
      const source = await insertItem(client, { category, tags: ["saas", "dark"] });
      const noShared = await insertItem(client, { category, tags: [], sortOrder: 0 });
      const oneShared = await insertItem(client, { category, tags: ["dark", "retro"], sortOrder: 5 });
      const bothShared = await insertItem(client, { category, tags: ["saas", "dark"], sortOrder: 9 });
      await insertItem(client, { category, tags: ["saas", "dark"], visible: false });
      await insertItem(client, { category: other, tags: ["saas", "dark"] });
      const hidden = await insertItem(client, { category, visible: false });

      const response = await handlers.handleListSimilar(get(`/trends/${source}/similar`), anonymous, source);
      const { items } = (await response.json()) as { items: { id: string }[] };
      expect(items.map((item) => item.id)).toEqual([bothShared, oneShared, noShared]);

      const limited = await handlers.handleListSimilar(get(`/trends/${source}/similar?limit=1`), anonymous, source);
      expect(((await limited.json()) as { items: unknown[] }).items).toHaveLength(1);

      const errorOf = async (id: string) => {
        try {
          await handlers.handleListSimilar(get(`/trends/${id}/similar`), anonymous, id);
          return null;
        } catch (err) {
          return err instanceof WorkerError ? { status: err.statusCode, code: err.code } : err;
        }
      };
      const notFound = { status: 404, code: "NOT_FOUND" };
      expect(await errorOf(hidden)).toEqual(notFound);
      expect(await errorOf(crypto.randomUUID())).toEqual(notFound);
      expect(await errorOf("not-a-uuid")).toEqual(notFound);
    });
  });

  test("model filter: the list matches stored catalog ids and an unknown id matches nothing", async () => {
    await withTx(pool, async (client) => {
      const category = await insertCategory(client, 900_020);
      const withCodex = await insertItem(client, { category, models: ["codex", "claude-opus-5-5"] });
      await insertItem(client, { category, models: ["claude-code"] });
      const ids = async (model: string) => {
        const filter = buildPublicGalleryFilter("gi", { category, model });
        const result = await client.query<{ id: string }>(
          `SELECT gi.id FROM gallery_items gi WHERE ${publicGalleryItemVisible("gi")}${filter.clause}`,
          filter.values,
        );
        return result.rows.map((row) => row.id);
      };
      expect(await ids("codex")).toEqual([withCodex]);
      expect(await ids("not-a-model")).toEqual([]);
    });
  });

  test("category reorder: admin only, validated, given slugs first and the rest keep their order", async () => {
    await withTx(pool, async (client) => {
      const db = client as unknown as PgPool;
      const handlers = createGallerySectionHandlers(db);
      const inactive = await insertCategory(client, 5, false);
      const before = await listGalleryCategories(db);
      const [a, b, c] = before as [string, string, string];
      const reorder = (slugs: unknown, ctx = asUser(crypto.randomUUID(), "admin")) =>
        handlers.handleReorderCategories(
          new Request("http://local.test/admin/gallery/categories/reorder", {
            method: "POST",
            body: JSON.stringify({ slugs }),
          }),
          ctx,
        );

      expect(await statusOf(reorder([c], asUser(crypto.randomUUID())))).toBe(403);
      expect(await statusOf(reorder([]))).toBe(400);
      expect(await statusOf(reorder("apps"))).toBe(400);
      expect(await statusOf(reorder([c, c]))).toBe(400);
      expect(await statusOf(reorder([c, "no-such-category"]))).toBe(400);
      expect(await statusOf(reorder([inactive]))).toBe(400);
      expect(await listGalleryCategories(db)).toEqual(before);

      const response = await reorder([c, a]);
      const body = (await response.json()) as { message: string; category_options: { slug: string }[] };
      const expected = [c, a, ...before.filter((slug) => slug !== c && slug !== a)];
      expect(await listGalleryCategories(db)).toEqual(expected);
      expect(body.category_options.map((option) => option.slug)).toEqual(expected);
      expect(expected.indexOf(b)).toBe(2);
    });
  });
});
