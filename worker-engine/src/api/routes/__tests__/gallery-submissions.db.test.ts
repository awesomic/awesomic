import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "../../../__tests__/setup.ts";
import { validateGalleryMetadata } from "../../../gallery-catalog/metadata.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { createGallerySubmissionHandlers } from "../gallery-submissions.ts";

const DB_AVAILABLE = await isDbReachable();

/** Run the handler's own BEGIN/COMMIT inside the test transaction so every row rolls back. */
function txPool(client: PgClient): PgPool {
  const query = (sql: string, values?: unknown[]) =>
    /^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) ? Promise.resolve({ rows: [] }) : client.query(sql, values);
  const scoped = { query, release: () => {} };
  return { query, connect: async () => scoped } as unknown as PgPool;
}

async function seedOwner(client: PgClient): Promise<string> {
  const row = await client.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name)
     VALUES ('gallery-submissions-' || gen_random_uuid() || '@test.local', 'x', 'Owner')
     RETURNING id`,
  );
  const id = row.rows[0]?.id;
  if (!id) throw new Error("seedOwner failed");
  return id;
}

async function seedItem(
  client: PgClient,
  ownerId: string,
  fields: { id?: string; submittedUrl: string; thumbnailUrl: string | null },
): Promise<string> {
  const id = fields.id ?? randomUUID();
  await client.query(
    `INSERT INTO gallery_items
       (id, title, category, status, is_published, submitted_by, submitted_url, thumbnail_url, tags, metadata)
     VALUES ($1, 'Case', 'emails', 'approved', TRUE, $2, $3, $4, '["email"]', '{"source":"cabinet","description":"Hi"}')`,
    [id, ownerId, fields.submittedUrl, fields.thumbnailUrl],
  );
  return id;
}

function acceptedByValidator(metadata: Record<string, unknown>): boolean {
  try {
    validateGalleryMetadata(metadata);
    return true;
  } catch {
    return false;
  }
}

function patch(itemId: string, body: Record<string, unknown>): Request {
  return new Request(`http://test.local/me/submissions/${itemId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function handlers(pool: PgPool) {
  return createGallerySubmissionHandlers({
    pool,
    mapItemRow: (row) => row,
    parseJsonBody: (req) => req.json() as Promise<Record<string, unknown>>,
    readBodyField: (obj, snake, camel) => obj[snake] ?? obj[camel],
    hasBodyField: (obj, snake, camel) => Object.hasOwn(obj, snake) || Object.hasOwn(obj, camel),
    onSourceChanged: () => {},
  });
}

async function readItem(client: PgClient, id: string) {
  const { rows } = await client.query<{ thumbnail_url: string | null; status: string; is_published: boolean }>(
    `SELECT thumbnail_url, status, is_published FROM gallery_items WHERE id = $1`,
    [id],
  );
  return rows[0];
}

describe.skipIf(!DB_AVAILABLE)("PATCH /me/submissions/:id (real Postgres)", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("replacing an uploaded image with a link drops the retired file as the cover", async () => {
    await withTx(pool, async (client) => {
      const ownerId = await seedOwner(client);
      const id = randomUUID();
      const upload = `/trends/${id}/uploads/${randomUUID()}.png`;
      await seedItem(client, ownerId, { id, submittedUrl: upload, thumbnailUrl: upload });

      const res = await handlers(txPool(client)).handleUpdateMySubmission(
        patch(id, { submittedUrl: "https://studio.example.test/tasks/new" }),
        { userId: ownerId, userRole: "user" } as AuthContext,
        id,
      );

      expect(res.status).toBe(200);
      expect((await readItem(client, id))?.thumbnail_url).toBeNull();
    });
  });

  test("a separately uploaded still survives a link change", async () => {
    await withTx(pool, async (client) => {
      const ownerId = await seedOwner(client);
      const id = randomUUID();
      const still = `/trends/${id}/uploads/${randomUUID()}.png`;
      await seedItem(client, ownerId, {
        id,
        submittedUrl: "https://studio.example.test/tasks/old",
        thumbnailUrl: still,
      });

      await handlers(txPool(client)).handleUpdateMySubmission(
        patch(id, { submittedUrl: "https://studio.example.test/tasks/new" }),
        { userId: ownerId, userRole: "user" } as AuthContext,
        id,
      );

      expect((await readItem(client, id))?.thumbnail_url).toBe(still);
    });
  });

  test("the largest metadata the validator accepts fits the jsonb size CHECK", async () => {
    const cases = [
      (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i])),
      (n: number) => ({ description: "я".repeat(n) }),
      (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`n${i}`, 1e25])),
    ];
    for (const build of cases) {
      let n = 1;
      while (acceptedByValidator(build(n + 1))) n++;
      await withTx(pool, async (client) => {
        const { rows } = await client.query<{ fits: boolean }>(`SELECT length($1::jsonb::text) <= 8192 AS fits`, [
          JSON.stringify(validateGalleryMetadata(build(n))),
        ]);
        expect(rows[0]?.fits).toBe(true);
      });
    }
  });

  // The cabinet resends its whole draft, with metadata keys in its own order.
  const unchangedDraft = {
    title: "Case",
    category: "emails",
    tags: ["email"],
    metadata: { description: "Hi", source: "cabinet" },
  };

  test("resaving an unchanged draft keeps an approved case live", async () => {
    await withTx(pool, async (client) => {
      const ownerId = await seedOwner(client);
      const id = await seedItem(client, ownerId, {
        submittedUrl: "https://studio.example.test/tasks/a",
        thumbnailUrl: null,
      });

      await handlers(txPool(client)).handleUpdateMySubmission(
        patch(id, unchangedDraft),
        { userId: ownerId, userRole: "user" } as AuthContext,
        id,
      );

      expect(await readItem(client, id)).toMatchObject({ status: "approved", is_published: true });
    });
  });

  for (const [field, edit] of [
    ["title", { title: "Renamed" }],
    ["tags", { tags: ["email", "promo"] }],
    ["description", { metadata: { description: "Now with claims", source: "cabinet" } }],
  ] as const) {
    test(`editing the ${field} of an approved case sends it back to review`, async () => {
      await withTx(pool, async (client) => {
        const ownerId = await seedOwner(client);
        const id = await seedItem(client, ownerId, {
          submittedUrl: "https://studio.example.test/tasks/a",
          thumbnailUrl: null,
        });

        await handlers(txPool(client)).handleUpdateMySubmission(
          patch(id, { ...unchangedDraft, ...edit }),
          { userId: ownerId, userRole: "user" } as AuthContext,
          id,
        );

        expect(await readItem(client, id)).toMatchObject({ status: "pending", is_published: false });
      });
    });
  }
  for (const profilePublic of [true, false]) {
    test(`the owner's own read carries their author columns when profile_public is ${profilePublic}`, async () => {
      await withTx(pool, async (client) => {
        const ownerId = await seedOwner(client);
        await client.query(`UPDATE users SET profile_public = $2, avatar_url = '/a.png' WHERE id = $1`, [
          ownerId,
          profilePublic,
        ]);
        const id = await seedItem(client, ownerId, {
          submittedUrl: "https://studio.example.test/tasks/a",
          thumbnailUrl: null,
        });
        const ctx = { userId: ownerId, userRole: "user" } as AuthContext;

        const one = await handlers(txPool(client)).handleGetMySubmission(new Request("http://test.local"), ctx, id);
        const list = await handlers(txPool(client)).handleListMySubmissions(new Request("http://test.local"), ctx);

        for (const row of [
          ((await one.json()) as { item: Record<string, unknown> }).item,
          ((await list.json()) as { items: Record<string, unknown>[] }).items[0],
        ]) {
          expect(row).toMatchObject({
            submitted_by_name: "Owner",
            author_avatar_url: "/a.png",
            author_profile_public: true,
            author_disabled: false,
          });
        }
      });
    });
  }
});
