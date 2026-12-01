import { beforeAll, describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "../../../__tests__/setup.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { createGalleryHandlers } from "../gallery.ts";

const DB_AVAILABLE = await isDbReachable();

async function seedUser(
  client: PgClient,
  fields: { name: string; profilePublic: boolean; disabled?: boolean; avatarUrl?: string | null },
): Promise<string> {
  const row = await client.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name, profile_public, disabled, avatar_url)
     VALUES ('gallery-admin-list-' || gen_random_uuid() || '@test.local', 'x', $1, $2, $3, $4)
     RETURNING id`,
    [fields.name, fields.profilePublic, fields.disabled ?? false, fields.avatarUrl ?? null],
  );
  const id = row.rows[0]?.id;
  if (!id) throw new Error("seedUser failed");
  return id;
}

async function seedItem(client: PgClient, title: string, submittedBy: string | null): Promise<string> {
  const row = await client.query<{ id: string }>(
    `INSERT INTO gallery_items (title, status, submitted_by) VALUES ($1, 'pending', $2) RETURNING id`,
    [title, submittedBy],
  );
  const id = row.rows[0]?.id;
  if (!id) throw new Error("seedItem failed");
  return id;
}

interface ListedItem {
  id: string;
  submittedBy: string | null;
  submittedByName: string | null;
  author: { id: string; displayName: string; avatarUrl: string | null; profileUrl: string } | null;
}

describe.skipIf(!DB_AVAILABLE)("GET /admin/gallery author (real Postgres)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("projects the card author under the same profile_public gate as the public list", async () => {
    await withTx(pool, async (client) => {
      const p = client as unknown as PgPool;
      const adminId = await seedUser(client, { name: "Admin", profilePublic: false });
      const publicId = await seedUser(client, {
        name: "Public Maker",
        profilePublic: true,
        avatarUrl: "https://example.test/a.png",
      });
      const privateId = await seedUser(client, { name: "Private Maker", profilePublic: false });
      const disabledId = await seedUser(client, { name: "Gone Maker", profilePublic: true, disabled: true });

      const publicItem = await seedItem(client, "public author", publicId);
      const privateItem = await seedItem(client, "private author", privateId);
      const disabledItem = await seedItem(client, "disabled author", disabledId);
      const adminItem = await seedItem(client, "admin added", null);

      const handlers = createGalleryHandlers(p);
      const res = await handlers.handleListAll(new Request("http://test.local/admin/gallery"), {
        userId: adminId,
        userRole: "admin",
      } as AuthContext);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { items: ListedItem[] };
      const byId = new Map(body.items.map((item) => [item.id, item]));

      expect(byId.get(publicItem)?.author).toEqual({
        id: publicId,
        displayName: "Public Maker",
        handle: null,
        avatarUrl: "https://example.test/a.png",
        profileUrl: `/u/${publicId}`,
      } as never);
      expect(byId.get(privateItem)?.author).toBeNull();
      expect(byId.get(privateItem)?.submittedByName).toBe("Private Maker");
      expect(byId.get(privateItem)?.submittedBy).toBe(privateId);
      expect(byId.get(disabledItem)?.author).toBeNull();
      expect(byId.get(adminItem)?.author).toBeNull();
    });
  });
});

describe.skipIf(!DB_AVAILABLE)("GET /admin/gallery shared filter (real Postgres)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("search matches LIKE syntax literally and tag uses the stored lowercase form", async () => {
    await withTx(pool, async (client) => {
      const p = client as unknown as PgPool;
      const adminId = await seedUser(client, { name: "Filter Admin", profilePublic: false });
      const marker = `flt-${crypto.randomUUID().slice(0, 8)}`;
      const literal = await seedItem(client, `${marker} 50%_off sale`, null);
      // An unescaped `50%_off` pattern would also match this decoy.
      await seedItem(client, `${marker} 50Xoff`, null);
      const tagged = await seedItem(client, `${marker} tagged`, null);
      await client.query(`UPDATE gallery_items SET tags = '["saas","launch"]'::jsonb WHERE id = $1`, [tagged]);

      const handlers = createGalleryHandlers(p);
      const list = async (query: string) => {
        const res = await handlers.handleListAll(new Request(`http://test.local/admin/gallery?${query}`), {
          userId: adminId,
          userRole: "admin",
        } as AuthContext);
        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: ListedItem[] };
        return body.items.map((item) => item.id);
      };

      expect(await list(`q=${encodeURIComponent(`${marker} 50%_off`)}`)).toEqual([literal]);
      const byTag = await list("tag=SaaS");
      expect(byTag).toContain(tagged);
      expect(byTag).not.toContain(literal);
    });
  });
});
