import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "../../../__tests__/setup.ts";
import { galleryFrozenContentDir } from "../../../gallery-publish/config.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { createArtifactAccessGuards } from "../../server-artifact-access.ts";
import { createGalleryPreviewLinkHandler } from "../gallery-preview-link.ts";

const DB_AVAILABLE = await isDbReachable();
const KEY = Buffer.alloc(32, 5);
const NOW = 1_800_000_000_000;

function txPool(client: PgClient): PgPool {
  return { query: (sql: string, values?: unknown[]) => client.query(sql, values) } as unknown as PgPool;
}

async function seedUser(client: PgClient): Promise<string> {
  const row = await client.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name)
     VALUES ('preview-link-' || gen_random_uuid() || '@test.local', 'x', 'User') RETURNING id::text`,
  );
  return row.rows[0]?.id as string;
}

async function seedPublish(
  client: PgClient,
  itemId: string,
  entryPath: string,
): Promise<{ id: string; digest: string }> {
  const digest = randomUUID().replaceAll("-", "").repeat(2);
  const row = await client.query<{ id: string }>(
    `INSERT INTO gallery_publishes (gallery_item_id, status, provenance, manifest_hash, ready_at, entry_path)
     VALUES ($1, 'ready', 'submission', $2, NOW(), $3) RETURNING id::text`,
    [itemId, digest, entryPath],
  );
  return { id: row.rows[0]?.id as string, digest };
}

const ctxOf = (userId: string, userRole = "user") => ({ userId, userRole }) as AuthContext;
const request = (itemId: string) => new Request(`http://test/trends/${itemId}/preview-link`, { method: "POST" });

describe.skipIf(!DB_AVAILABLE)("POST /trends/:id/preview-link (real Postgres)", () => {
  let pool: PgPool;
  let publishRoot = "";

  beforeAll(async () => {
    pool = await getTestPool();
    publishRoot = await mkdtemp(join(tmpdir(), "gallery-preview-link-"));
  });

  afterAll(async () => {
    await rm(publishRoot, { recursive: true, force: true });
  });

  function handler(client: PgClient) {
    return createGalleryPreviewLinkHandler({ pool: txPool(client), now: () => NOW, key: () => KEY });
  }

  test("the submitter gets a 10-minute private link to the latest ready copy of a pending submission", async () => {
    await withTx(pool, async (client) => {
      const owner = await seedUser(client);
      const itemId = randomUUID();
      await client.query(
        `INSERT INTO gallery_items (id, title, category, status, is_published, submitted_by)
         VALUES ($1, 'Pending', 'landing-page', 'pending', FALSE, $2)`,
        [itemId, owner],
      );
      await seedPublish(client, itemId, "index.html");
      const latest = await seedPublish(client, itemId, "pages/my page.html");

      const response = await handler(client)(request(itemId), ctxOf(owner), itemId);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      const body = (await response.json()) as { url: string; expires_at: string };
      expect(body.url).toMatch(
        /^\/artifacts\/gallery-preview\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\/pages\/my%20page\.html$/,
      );
      expect(Date.parse(body.expires_at)).toBe(NOW + 10 * 60 * 1000);

      // The link opens that exact copy through the artifact gate, and nothing else.
      const content = galleryFrozenContentDir(publishRoot, itemId, latest.digest);
      await mkdir(join(content, "pages"), { recursive: true });
      await writeFile(join(content, "pages", "my page.html"), "<h1>pending</h1>");
      const guards = createArtifactAccessGuards({
        pool: txPool(client),
        withAuth: () => async () => new Response(null, { status: 401 }),
        galleryPublishRoot: publishRoot,
        galleryPreviewKey: () => KEY,
        now: () => NOW,
      });
      const relPath = body.url.slice("/artifacts/".length);
      expect(await guards.resolveGalleryPreviewFile(relPath)).toEqual({
        filePath: join(content, "pages", "my page.html"),
      });
      const later = createArtifactAccessGuards({
        pool: txPool(client),
        withAuth: () => async () => new Response(null, { status: 401 }),
        galleryPublishRoot: publishRoot,
        galleryPreviewKey: () => KEY,
        now: () => NOW + 10 * 60 * 1000,
      });
      const expired = await later.resolveGalleryPreviewFile(relPath);
      expect(expired instanceof Response ? expired.status : 200).toBe(404);
    });
  });

  test("an admin gets the active copy of a live trend; a stranger gets the same 404 as a missing trend", async () => {
    await withTx(pool, async (client) => {
      const owner = await seedUser(client);
      const stranger = await seedUser(client);
      const admin = await seedUser(client);
      const itemId = randomUUID();
      await client.query(
        `INSERT INTO gallery_items (id, title, category, status, is_published, submitted_by)
         VALUES ($1, 'Live', 'landing-page', 'approved', TRUE, $2)`,
        [itemId, owner],
      );
      const active = await seedPublish(client, itemId, "index.html");
      await seedPublish(client, itemId, "newer.html");
      await client.query(`UPDATE gallery_items SET active_publish_id = $2 WHERE id = $1`, [itemId, active.id]);

      const adminResponse = await handler(client)(request(itemId), ctxOf(admin, "admin"), itemId);
      const adminBody = (await adminResponse.json()) as { url: string };
      expect(adminBody.url).toEndWith("/index.html");

      await expect(handler(client)(request(itemId), ctxOf(stranger), itemId)).rejects.toMatchObject({
        statusCode: 404,
      });
      await expect(handler(client)(request(randomUUID()), ctxOf(admin, "admin"), randomUUID())).rejects.toMatchObject({
        statusCode: 404,
      });
    });
  });

  test("a trend with no ready copy has no preview", async () => {
    await withTx(pool, async (client) => {
      const owner = await seedUser(client);
      const itemId = randomUUID();
      await client.query(
        `INSERT INTO gallery_items (id, title, category, status, is_published, submitted_by)
         VALUES ($1, 'Upload', 'landing-page', 'approved', TRUE, $2)`,
        [itemId, owner],
      );
      await expect(handler(client)(request(itemId), ctxOf(owner), itemId)).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  test("signed out is refused before any lookup", async () => {
    await withTx(pool, async (client) => {
      await expect(handler(client)(request(randomUUID()), ctxOf(""), randomUUID())).rejects.toMatchObject({
        statusCode: 401,
      });
    });
  });
});
