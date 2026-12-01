import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "../../../__tests__/setup.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { createGalleryFilesHandlers } from "../gallery-files.ts";

const DB_AVAILABLE = await isDbReachable();

function txPool(client: PgClient): PgPool {
  return { query: (sql: string, values?: unknown[]) => client.query(sql, values) } as unknown as PgPool;
}

async function seedUser(client: PgClient): Promise<string> {
  const row = await client.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name)
     VALUES ('gallery-files-' || gen_random_uuid() || '@test.local', 'x', 'User') RETURNING id`,
  );
  const id = row.rows[0]?.id;
  if (!id) throw new Error("seedUser failed");
  return id;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  html: "text/html",
  css: "text/css",
  js: "text/javascript",
  png: "image/png",
  woff2: "font/woff2",
};

async function seedPublish(
  client: PgClient,
  itemId: string,
  paths: string[],
  entryPath = "index.html",
): Promise<string> {
  const publish = await client.query<{ id: string }>(
    `INSERT INTO gallery_publishes (gallery_item_id, status, provenance, manifest_hash, ready_at, entry_path)
     VALUES ($1, 'ready', 'submission', $2, now(), $3) RETURNING id`,
    [itemId, randomUUID().replaceAll("-", "").repeat(2), entryPath],
  );
  const publishId = publish.rows[0]?.id as string;
  for (const path of paths) {
    await client.query(
      `INSERT INTO gallery_publish_files (gallery_publish_id, relative_path, storage_key, mime_type, size_bytes, sha256)
       VALUES ($1, $2, 'secret/' || $2, $3, 12, repeat('a', 64))`,
      [publishId, path, MIME_BY_EXTENSION[path.split(".").pop() ?? ""] ?? "application/octet-stream"],
    );
  }
  return publishId;
}

async function seedItem(
  client: PgClient,
  ownerId: string,
  state: { published: boolean },
  paths: string[],
): Promise<string> {
  const id = randomUUID();
  const upload = `/trends/${id}/uploads/${randomUUID()}.png`;
  await client.query(
    `INSERT INTO gallery_items (id, title, category, status, is_published, submitted_by, submitted_url, thumbnail_url)
     VALUES ($1, 'Case', 'emails', $2, $3, $4, 'https://example.test', $5)`,
    [id, state.published ? "approved" : "pending", state.published, ownerId, upload],
  );
  await seedPublish(client, id, ["stale/old.txt"]);
  const activeId = await seedPublish(client, id, paths);
  await client.query(`UPDATE gallery_items SET active_publish_id = $2 WHERE id = $1`, [id, activeId]);
  return id;
}

const req = new Request("http://test.local");
const ctxOf = (userId: string) => ({ userId, userRole: "user" }) as AuthContext;

describe.skipIf(!DB_AVAILABLE)("gallery files listing (real Postgres)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("public listing returns only the active publish's files, sorted, with kind and mime, without storage keys", async () => {
    await withTx(pool, async (client) => {
      const owner = await seedUser(client);
      const id = await seedItem(client, owner, { published: true }, [
        "src/b.js",
        "index.html",
        "css/main.css",
        "fonts/Inter.woff2",
        "notes.ts",
      ]);

      const res = await createGalleryFilesHandlers(txPool(client)).handleListPublishedFiles(req, id);
      const body = (await res.json()) as Record<string, unknown>;

      expect(body).toEqual({
        files: [
          { path: "css/main.css", size: 12, mime: "text/css", kind: "style" },
          { path: "fonts/Inter.woff2", size: 12, mime: "font/woff2", kind: "font" },
          { path: "index.html", size: 12, mime: "text/html", kind: "html" },
          { path: "notes.ts", size: 12, mime: "application/octet-stream", kind: "other" },
          { path: "src/b.js", size: 12, mime: "text/javascript", kind: "script" },
        ],
        truncated: false,
        total_bytes: 60,
        entry_path: "index.html",
      });
      const wire = JSON.stringify(body);
      expect(wire).not.toContain("secret");
      expect(wire).not.toContain("aaaaaaaa");
      expect(wire).not.toContain("/artifacts/");
    });
  });

  test("an unpublished item is hidden from the public but listed for its owner only", async () => {
    await withTx(pool, async (client) => {
      const owner = await seedUser(client);
      const stranger = await seedUser(client);
      const id = await seedItem(client, owner, { published: false }, ["index.html"]);
      const handlers = createGalleryFilesHandlers(txPool(client));

      await expect(handlers.handleListPublishedFiles(req, id)).rejects.toThrow();
      await expect(handlers.handleListMyFiles(req, ctxOf(stranger), id)).rejects.toThrow();
      const own = await handlers.handleListMyFiles(req, ctxOf(owner), id);
      expect(((await own.json()) as { files: unknown[] }).files).toHaveLength(1);
    });
  });

  test("an item without a frozen copy lists no files", async () => {
    await withTx(pool, async (client) => {
      const owner = await seedUser(client);
      const id = await seedItem(client, owner, { published: true }, ["index.html"]);
      await client.query(`UPDATE gallery_items SET active_publish_id = NULL WHERE id = $1`, [id]);

      const res = await createGalleryFilesHandlers(txPool(client)).handleListPublishedFiles(req, id);
      expect(await res.json()).toEqual({ files: [], truncated: false, total_bytes: 0, entry_path: null });
    });
  });

  test("a pending submission with no active copy lists its newest ready copy to its owner and admins only", async () => {
    await withTx(pool, async (client) => {
      const owner = await seedUser(client);
      const id = await seedItem(client, owner, { published: false }, ["index.html"]);
      await client.query(`UPDATE gallery_items SET active_publish_id = NULL WHERE id = $1`, [id]);
      await seedPublish(client, id, ["index.html", "app.js"]);
      const handlers = createGalleryFilesHandlers(txPool(client));

      const own = (await (await handlers.handleListMyFiles(req, ctxOf(owner), id)).json()) as {
        files: { path: string }[];
      };
      expect(own.files.map((file) => file.path)).toEqual(["app.js", "index.html"]);
      const admin = (await (
        await handlers.handleListAdminFiles(req, { userId: randomUUID(), userRole: "admin" } as AuthContext, id)
      ).json()) as { files: { path: string }[] };
      expect(admin.files.map((file) => file.path)).toEqual(["app.js", "index.html"]);

      // Published but never activated: the public list stays on the active copy only.
      await client.query(`UPDATE gallery_items SET status = 'approved', is_published = TRUE WHERE id = $1`, [id]);
      // Either refused outright (not found) or an empty list — never the pending copy's files.
      let publicFiles: unknown[] = [];
      try {
        const publicRes = await handlers.handleListPublishedFiles(req, id);
        publicFiles = ((await publicRes.json()) as { files: unknown[] }).files;
      } catch (error) {
        expect(String((error as Error).name ?? error)).toMatch(/NotFound/i);
      }
      expect(publicFiles).toEqual([]);
    });
  });

  test("a copy of exactly 500 files is complete, not truncated", async () => {
    await withTx(pool, async (client) => {
      const owner = await seedUser(client);
      const paths = Array.from({ length: 500 }, (_, i) => `f/${String(i).padStart(4, "0")}.txt`);
      const id = await seedItem(client, owner, { published: true }, paths);

      const res = await createGalleryFilesHandlers(txPool(client)).handleListPublishedFiles(req, id);
      const body = (await res.json()) as { files: unknown[]; truncated: boolean };
      expect(body.files).toHaveLength(500);
      expect(body.truncated).toBe(false);
    });
  });

  test("caps the listing at 500 paths and says so", async () => {
    await withTx(pool, async (client) => {
      const owner = await seedUser(client);
      const paths = Array.from({ length: 501 }, (_, i) => `f/${String(i).padStart(4, "0")}.txt`);
      const id = await seedItem(client, owner, { published: true }, paths);

      const res = await createGalleryFilesHandlers(txPool(client)).handleListPublishedFiles(req, id);
      const body = (await res.json()) as { files: unknown[]; truncated: boolean; total_bytes: number };
      expect(body.files).toHaveLength(500);
      expect(body.truncated).toBe(true);
      // The total counts every file, the one past the cap included.
      expect(body.total_bytes).toBe(501 * 12);
    });
  });
});
