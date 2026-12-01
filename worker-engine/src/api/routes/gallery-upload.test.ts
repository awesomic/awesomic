import { describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import type { Range } from "@/storage/driver.ts";
import type { GalleryStorage } from "./gallery-upload.ts";

mock.module("@/tools/page-screenshot.ts", () => ({
  capturePageScreenshot: async () => null,
}));

const { createGalleryHandlers } = await import("./gallery.ts");
const { GALLERY_IMAGE_UPLOAD_MAX_BYTES, galleryUploadEtag, ifNoneMatchHits, putVerifiedUpload } = await import(
  "./gallery-upload.ts"
);

const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const ITEM_ID = "33333333-3333-4333-8333-333333333333";
const OLD_MEDIA_ID = "44444444-4444-4444-8444-444444444444";
const CURRENT_MEDIA_ID = "55555555-5555-4555-8555-555555555555";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const MP4_BYTES = new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 1, 2, 3, 4]);

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer;
}

function auth(userId = OWNER_ID, userRole = "user"): AuthContext {
  return {
    userId,
    email: `${userId}@example.test`,
    name: "Test user",
    userRole,
    sessionToken: "test-session",
    teamId: null,
    teamName: null,
    teamRole: null,
  };
}

const anonymous = auth("", "guest");

type GalleryRow = {
  id: string;
  title: string;
  category: string;
  thumbnail_url: string | null;
  submitted_url: string;
  submitted_by: string;
  status: string;
  is_published: boolean;
  active_publish_id?: string | null;
  [key: string]: unknown;
};

class MemoryStorage implements GalleryStorage {
  readonly objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  readonly deleted: string[] = [];
  failOversize = false;

  async put(
    key: string,
    stream: ReadableStream,
    opts: { contentType: string; sizeBytes: number },
  ): Promise<{ etag: string }> {
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    if (this.failOversize || bytes.byteLength > opts.sizeBytes) {
      throw new Error(`upload exceeds declared size_bytes (${opts.sizeBytes})`);
    }
    this.objects.set(key, { bytes, contentType: opts.contentType });
    return { etag: `etag-${bytes.byteLength}` };
  }

  async getStream(key: string, range?: Range): Promise<ReadableStream> {
    const object = this.objects.get(key);
    if (!object) throw new Error(`missing object: ${key}`);
    const bytes = range
      ? object.bytes.slice(range.start, range.end === undefined ? undefined : range.end + 1)
      : object.bytes;
    const body = new Response(arrayBuffer(bytes)).body;
    if (!body) throw new Error("memory storage could not create a response stream");
    return body;
  }

  async head(key: string): Promise<{ size: number; etag: string; contentType: string } | null> {
    const object = this.objects.get(key);
    return object
      ? { size: object.bytes.byteLength, etag: sha256(object.bytes), contentType: object.contentType }
      : null;
  }

  async delete(key: string): Promise<void> {
    this.deleted.push(key);
    this.objects.delete(key);
  }
}

type RecordedQuery = { sql: string; params: readonly unknown[] };

class MemoryGalleryPool {
  readonly rows = new Map<string, GalleryRow>();
  readonly optimizeJobs: Array<{ itemId: string; column: string; sourceUrl: string }> = [];
  readonly queries: RecordedQuery[] = [];
  eligible = true;
  releases = 0;

  private record(sql: string, params: readonly unknown[] = []): void {
    this.queries.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
  }

  async query(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount?: number }> {
    this.record(sql, params);
    if (sql.includes("FROM gallery_categories")) {
      return { rows: [{ slug: "landing-page" }, { slug: "emails" }] };
    }
    if (sql.includes("SELECT id FROM gallery_items WHERE id = $1 AND submitted_by = $2")) {
      const row = this.rows.get(String(params[0]));
      return { rows: row && row.submitted_by === params[1] ? [{ id: row.id }] : [] };
    }
    if (sql.includes("SELECT id, category, submitted_url") && sql.includes("submitted_by")) {
      const row = this.rows.get(String(params[0]));
      return { rows: row && row.submitted_by === params[1] ? [row] : [] };
    }
    if (sql.includes("SELECT submitted_url, thumbnail_url, motion_url, submitted_by, status, is_published")) {
      const row = this.rows.get(String(params[0]));
      return { rows: row ? [row] : [] };
    }
    throw new Error(`Unexpected pool query: ${sql}`);
  }

  async connect() {
    return {
      query: async (sql: string, params: readonly unknown[] = []) => {
        this.record(sql, params);
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
        if (sql.includes("SELECT id FROM users") && sql.includes("FOR UPDATE")) {
          return { rows: this.eligible ? [{ id: params[0] }] : [] };
        }
        if (sql.includes("SELECT submitted_url, thumbnail_url, motion_url") && sql.includes("FOR UPDATE")) {
          const row = this.rows.get(String(params[0]));
          return { rows: row && row.submitted_by === params[1] ? [row] : [] };
        }
        if (sql.includes("INSERT INTO gallery_items")) {
          const row: GalleryRow = {
            id: String(params[0]),
            title: String(params[1]),
            category: String(params[2]),
            thumbnail_url: params[3] === null ? null : String(params[3]),
            submitted_url: String(params[4]),
            submitted_by: String(params[5]),
            status: "pending",
            is_published: false,
            active_publish_id: null,
          };
          this.rows.set(row.id, row);
          return { rows: [row], rowCount: 1 };
        }
        const slotUpdate = sql.match(/UPDATE gallery_items\s+SET (thumbnail_url|motion_url) = \$1/);
        if (slotUpdate) {
          const row = this.rows.get(String(params[1]));
          if (!row || row.submitted_by !== params[2]) return { rows: [], rowCount: 0 };
          Object.assign(row, { [slotUpdate[1] as string]: String(params[0]), status: "pending", is_published: false });
          if (sql.includes("thumbnail_url = NULL")) row.thumbnail_url = null;
          if (sql.includes("thumbnail_auto_poster = FALSE")) row.thumbnail_auto_poster = false;
          return { rows: [row], rowCount: 1 };
        }
        if (sql.includes("UPDATE gallery_items") && sql.includes("RETURNING *")) {
          const row = this.rows.get(String(params[4]));
          if (!row || row.submitted_by !== params[5]) return { rows: [], rowCount: 0 };
          Object.assign(row, {
            title: String(params[0]),
            category: String(params[1]),
            thumbnail_url: params[2] === null ? null : String(params[2]),
            submitted_url: String(params[3]),
            status: "pending",
            is_published: false,
            active_publish_id: null,
          });
          if (sql.includes("thumbnail_auto_poster = FALSE")) row.thumbnail_auto_poster = false;
          return { rows: [row], rowCount: 1 };
        }
        if (sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 1 };
        if (sql.includes("INSERT INTO video_storage_cleanup_jobs")) return { rows: [], rowCount: 1 };
        if (sql.includes("INSERT INTO gallery_media_optimize_jobs")) {
          this.optimizeJobs.push({
            itemId: String(params[0]),
            column: String(params[1]),
            sourceUrl: String(params[2]),
          });
          return { rows: [], rowCount: 1 };
        }
        throw new Error(`Unexpected client query: ${sql}`);
      },
      release: () => {
        this.releases += 1;
      },
    };
  }
}

function uploadRequest(bytes: Uint8Array, options: { mime: string; name: string; declared?: number }): Request {
  return new Request("http://localhost/api/trends/upload", {
    method: "POST",
    body: arrayBuffer(bytes),
    headers: {
      "Content-Type": options.mime,
      "Content-Length": String(options.declared ?? bytes.byteLength),
      "X-File-Name": encodeURIComponent(options.name),
      "X-Trend-Title": encodeURIComponent("A direct upload"),
      "X-Trend-Category": encodeURIComponent("emails"),
    },
  });
}

function uploadedPath(itemId: string, mediaId: string, ext: string): string {
  return `/trends/${itemId}/uploads/${mediaId}.${ext}`;
}

function storageKey(itemId: string, mediaId: string, ext: string): string {
  return `gallery/trends/${itemId}/${mediaId}.${ext}`;
}

function handlers(pool: MemoryGalleryPool, storage: MemoryStorage) {
  return createGalleryHandlers(
    pool as unknown as PgPool,
    null,
    "/tmp/unused-gallery-root",
    "/tmp/unused-artifacts",
    storage,
  );
}

describe("gallery direct uploads", () => {
  test.each([
    { label: "image", bytes: PNG_BYTES, mime: "image/png", name: "sample.png", kind: "image", ext: "png" },
    { label: "video", bytes: MP4_BYTES, mime: "video/mp4", name: "sample.mp4", kind: "video", ext: "mp4" },
  ])("submits a valid $label for moderation", async ({ bytes, mime, name, kind, ext }) => {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();
    const response = await handlers(pool, storage).handleUploadAsset(uploadRequest(bytes, { mime, name }), auth());

    expect(response.status).toBe(201);
    const body = (await response.json()) as { item: Record<string, unknown>; message: string };
    expect(body.item).toMatchObject({
      title: "A direct upload",
      category: "emails",
      status: "pending",
      isPublished: false,
      asset_kind: kind,
    });
    expect(body.item.asset_url).toMatch(new RegExp(`^/api/trends/[0-9a-f-]{36}/uploads/[0-9a-f-]{36}\\.${ext}$`));
    expect(body.message).toContain("Pending admin review");
    expect(storage.objects.size).toBe(1);
    expect(pool.queries.map((query) => query.sql)).toEqual(
      expect.arrayContaining([
        "BEGIN",
        expect.stringContaining("SELECT id FROM users"),
        expect.stringContaining("FOR UPDATE"),
        expect.stringContaining("INSERT INTO gallery_items"),
        "COMMIT",
      ]),
    );
    expect(pool.releases).toBe(1);
  });

  test("rejects media whose bytes do not match its declared type and removes the unclaimed blob", async () => {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();

    await expect(
      handlers(pool, storage).handleUploadAsset(
        uploadRequest(MP4_BYTES, { mime: "image/png", name: "pretend.png" }),
        auth(),
      ),
    ).rejects.toMatchObject({ fields: { content_type: "signature_mismatch" } });
    expect(storage.objects.size).toBe(0);
    expect(storage.deleted).toHaveLength(1);
    expect(pool.queries.some((query) => query.sql.includes("INSERT INTO gallery_items"))).toBe(false);
  });

  test("maps a declared over-limit upload to 413 before writing storage", async () => {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();
    const response = await handlers(pool, storage).handleUploadAsset(
      uploadRequest(PNG_BYTES, {
        mime: "image/png",
        name: "too-large.png",
        declared: GALLERY_IMAGE_UPLOAD_MAX_BYTES + 1,
      }),
      auth(),
    );

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "payload_too_large", max_bytes: GALLERY_IMAGE_UPLOAD_MAX_BYTES });
    expect(storage.objects.size).toBe(0);
  });

  test("maps a streamed storage overflow to 413 and cleans the attempted key", async () => {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();
    storage.failOversize = true;

    const response = await handlers(pool, storage).handleUploadAsset(
      uploadRequest(PNG_BYTES, { mime: "image/png", name: "overflow.png" }),
      auth(),
    );

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "payload_too_large", max_bytes: GALLERY_IMAGE_UPLOAD_MAX_BYTES });
    expect(storage.deleted).toHaveLength(1);
  });

  test("does not let a different user replace an owner's media", async () => {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();
    pool.rows.set(ITEM_ID, {
      id: ITEM_ID,
      title: "Owner asset",
      category: "emails",
      thumbnail_url: uploadedPath(ITEM_ID, OLD_MEDIA_ID, "png"),
      submitted_url: uploadedPath(ITEM_ID, OLD_MEDIA_ID, "png"),
      submitted_by: OWNER_ID,
      status: "approved",
      is_published: true,
      active_publish_id: null,
    });

    await expect(
      handlers(pool, storage).handleReplaceUploadedAsset(
        uploadRequest(PNG_BYTES, { mime: "image/png", name: "replacement.png" }),
        auth(OTHER_ID),
        ITEM_ID,
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(storage.objects.size).toBe(0);
  });

  test("rolls back and removes a new blob when account eligibility is lost before commit", async () => {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();
    pool.eligible = false;

    await expect(
      handlers(pool, storage).handleUploadAsset(
        uploadRequest(PNG_BYTES, { mime: "image/png", name: "disabled-account.png" }),
        auth(),
      ),
    ).rejects.toMatchObject({ statusCode: 403 });

    expect(pool.queries.map((query) => query.sql)).toEqual(
      expect.arrayContaining([
        "BEGIN",
        expect.stringContaining("SELECT id FROM users"),
        expect.stringContaining("FOR UPDATE"),
        "ROLLBACK",
      ]),
    );
    expect(pool.queries.some((query) => query.sql.includes("INSERT INTO gallery_items"))).toBe(false);
    expect(storage.objects.size).toBe(0);
    expect(storage.deleted).toHaveLength(1);
    expect(pool.releases).toBe(1);
  });

  test("fences account eligibility and durably queues the replaced blob before commit", async () => {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();
    const oldPath = uploadedPath(ITEM_ID, OLD_MEDIA_ID, "mp4");
    const oldKey = storageKey(ITEM_ID, OLD_MEDIA_ID, "mp4");
    pool.rows.set(ITEM_ID, {
      id: ITEM_ID,
      title: "Published asset",
      category: "emails",
      thumbnail_url: null,
      submitted_url: oldPath,
      submitted_by: OWNER_ID,
      status: "approved",
      is_published: true,
      active_publish_id: "66666666-6666-4666-8666-666666666666",
    });
    storage.objects.set(oldKey, { bytes: MP4_BYTES, contentType: "video/mp4" });

    const response = await handlers(pool, storage).handleReplaceUploadedAsset(
      uploadRequest(MP4_BYTES, { mime: "video/mp4", name: "replacement.mp4" }),
      auth(),
      ITEM_ID,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { item: Record<string, unknown> };
    expect(body.item).toMatchObject({ status: "pending", isPublished: false, asset_kind: "video" });

    const transaction = pool.queries.map((query) => query.sql);
    const begin = transaction.indexOf("BEGIN");
    const eligibility = transaction.findIndex(
      (sql) => sql.includes("SELECT id FROM users") && sql.includes("FOR UPDATE"),
    );
    const ownerUpdate = transaction.findIndex(
      (sql) => sql.includes("UPDATE gallery_items") && sql.includes("submitted_by = $6"),
    );
    const cleanupLock = transaction.findIndex((sql) => sql.includes("pg_advisory_xact_lock"));
    const cleanupQueue = transaction.findIndex((sql) => sql.includes("INSERT INTO video_storage_cleanup_jobs"));
    const commit = transaction.indexOf("COMMIT");
    expect([begin, eligibility, cleanupLock, ownerUpdate, cleanupQueue, commit]).toEqual(
      [...[begin, eligibility, cleanupLock, ownerUpdate, cleanupQueue, commit]].sort((a, b) => a - b),
    );
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(pool.queries[cleanupLock]?.params).toEqual([`video-storage-cleanup:${oldKey}`]);
    expect(pool.queries[cleanupQueue]?.params).toEqual([[oldKey], 0]);
    expect(storage.objects.has(oldKey)).toBe(true);
  });

  test("keeps the submitted still as the cover when a clip is added", async () => {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();
    const coverPath = uploadedPath(ITEM_ID, OLD_MEDIA_ID, "png");
    const coverKey = storageKey(ITEM_ID, OLD_MEDIA_ID, "png");
    pool.rows.set(ITEM_ID, {
      id: ITEM_ID,
      title: "Published asset",
      category: "emails",
      thumbnail_url: coverPath,
      submitted_url: coverPath,
      submitted_by: OWNER_ID,
      status: "approved",
      is_published: true,
    });
    storage.objects.set(coverKey, { bytes: PNG_BYTES, contentType: "image/png" });

    const response = await handlers(pool, storage).handleReplaceUploadedAsset(
      uploadRequest(MP4_BYTES, { mime: "video/mp4", name: "hover.mp4" }),
      auth(),
      ITEM_ID,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { item: Record<string, unknown> };
    expect(body.item).toMatchObject({ thumbnailUrl: coverPath, asset_kind: "video" });
    expect(pool.queries.some((query) => query.sql.includes("INSERT INTO video_storage_cleanup_jobs"))).toBe(false);
    expect(storage.objects.has(coverKey)).toBe(true);
  });
});

describe("admin direct-upload retirement", () => {
  function retirementPool(
    operation: "update" | "delete",
    covers: {
      submitted_url?: string | null;
      thumbnail_url?: string | null;
      motion_url?: string | null;
      thumbnail_auto_poster?: boolean;
    } = {},
  ) {
    const queries: RecordedQuery[] = [];
    const oldPath = uploadedPath(ITEM_ID, OLD_MEDIA_ID, "png");
    const runQuery = async (sql: string, params: readonly unknown[] = []) => {
      queries.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      if (
        /SELECT (id, )?submitted_url, thumbnail_url, motion_url(, thumbnail_auto_poster)?\s+FROM gallery_items/.test(
          sql,
        )
      ) {
        return {
          rows: [
            {
              id: ITEM_ID,
              submitted_url: oldPath,
              thumbnail_url: null,
              motion_url: null,
              thumbnail_auto_poster: false,
              ...covers,
            },
          ],
        };
      }
      if (sql.includes("pg_advisory_xact_lock") || sql.includes("INSERT INTO video_storage_cleanup_jobs")) {
        return { rows: [] };
      }
      if (operation === "update" && sql.includes("UPDATE gallery_items")) {
        return {
          rows: [
            {
              id: ITEM_ID,
              title: "Admin-updated asset",
              category: "emails",
              thumbnail_url: null,
              submitted_url: "https://example.com/replacement",
              status: "approved",
              is_published: true,
            },
          ],
        };
      }
      if (operation === "delete" && sql.includes("DELETE FROM gallery_items")) return { rows: [] };
      // An admin restoring an existing upload cancels that file's pending cleanup.
      if (sql.includes("DELETE FROM video_storage_cleanup_jobs")) return { rows: [] };
      throw new Error(`Unexpected retirement query: ${sql}`);
    };
    const pool = {
      query: runQuery,
      connect: async () => ({ query: runQuery, release: () => {} }),
    } as unknown as PgPool;
    return { pool, queries, oldPath };
  }

  test("queues the old upload in the same transaction as an admin source replacement", async () => {
    const fixture = retirementPool("update");
    const route = createGalleryHandlers(fixture.pool);
    const response = await route.handleUpdateItem(
      new Request(`http://localhost/admin/gallery/${ITEM_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ submitted_url: "https://example.com/replacement" }),
      }),
      auth(OTHER_ID, "admin"),
      ITEM_ID,
    );

    expect(response.status).toBe(200);
    const transaction = fixture.queries.map((query) => query.sql);
    expect(transaction).toEqual(
      expect.arrayContaining([
        "BEGIN",
        expect.stringContaining("SELECT id, submitted_url, thumbnail_url, motion_url, thumbnail_auto_poster"),
        expect.stringContaining("pg_advisory_xact_lock"),
        expect.stringContaining("INSERT INTO video_storage_cleanup_jobs"),
        expect.stringContaining("UPDATE gallery_items"),
        "COMMIT",
      ]),
    );
  });

  test("a still an admin sets is never flagged as an auto poster", async () => {
    const fixture = retirementPool("update");
    const response = await createGalleryHandlers(fixture.pool).handleUpdateItem(
      new Request(`http://localhost/admin/gallery/${ITEM_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ thumbnail_url: "/artifacts/gallery/cover.jpg" }),
      }),
      auth(OTHER_ID, "admin"),
      ITEM_ID,
    );

    expect(response.status).toBe(200);
    const update = fixture.queries.find((query) => query.sql.includes("UPDATE gallery_items"));
    expect(update?.sql).toContain("thumbnail_auto_poster = FALSE");
  });

  function adminPatch(
    fixture: { pool: PgPool },
    body: Record<string, unknown>,
    storage: GalleryStorage = fakeHeadStorage(true),
  ) {
    return createGalleryHandlers(fixture.pool, null, undefined, undefined, storage).handleUpdateItem(
      new Request(`http://localhost/admin/gallery/${ITEM_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      auth(OTHER_ID, "admin"),
      ITEM_ID,
    );
  }
  function fakeHeadStorage(exists: boolean): GalleryStorage {
    return { head: async () => (exists ? { size: 1 } : null) } as unknown as GalleryStorage;
  }
  const queuedKeys = (queries: RecordedQuery[]) =>
    queries.filter((query) => query.sql.includes("INSERT INTO video_storage_cleanup_jobs")).map((q) => q.params[0]);
  const clip = uploadedPath(ITEM_ID, OLD_MEDIA_ID, "mp4");
  const poster = uploadedPath(ITEM_ID, CURRENT_MEDIA_ID, "webp");
  const posterKey = [`gallery/trends/${ITEM_ID}/${CURRENT_MEDIA_ID}.webp`];

  test("an admin still replacing or clearing a generated poster retires the poster", async () => {
    for (const thumbnail_url of ["/artifacts/gallery/cover.jpg", null]) {
      const fixture = retirementPool("update", {
        submitted_url: clip,
        thumbnail_url: poster,
        thumbnail_auto_poster: true,
      });
      expect((await adminPatch(fixture, { thumbnail_url })).status).toBe(200);
      expect(queuedKeys(fixture.queries)).toEqual([posterKey]);
      const update = fixture.queries.find((query) => query.sql.includes("UPDATE gallery_items"));
      expect(update?.sql).toContain("thumbnail_auto_poster = FALSE");
      expect(update?.params[0]).toBe(thumbnail_url);
    }
  });

  test("an admin source change retires and clears the old clip's poster", async () => {
    const fixture = retirementPool("update", {
      submitted_url: clip,
      thumbnail_url: poster,
      thumbnail_auto_poster: true,
    });
    // The admin form resends the unchanged still with the new source.
    expect(
      (await adminPatch(fixture, { submitted_url: "https://example.com/new", thumbnail_url: poster })).status,
    ).toBe(200);
    expect(queuedKeys(fixture.queries)).toEqual([[`gallery/trends/${ITEM_ID}/${OLD_MEDIA_ID}.mp4`], posterKey]);
    const update = fixture.queries.find((query) => query.sql.includes("UPDATE gallery_items"));
    expect(update?.sql).toContain("thumbnail_url = NULL, thumbnail_auto_poster = FALSE");
    expect(update?.params).toEqual(["https://example.com/new", ITEM_ID]);
  });

  test("an admin source change drops an image trend's still, which is its old source file", async () => {
    const image = uploadedPath(ITEM_ID, OLD_MEDIA_ID, "webp");
    const fixture = retirementPool("update", {
      submitted_url: image,
      thumbnail_url: image,
      thumbnail_auto_poster: false,
    });
    expect((await adminPatch(fixture, { submitted_url: "https://example.com/new" })).status).toBe(200);
    // The one file is retired once, and the card no longer shows the old picture.
    expect(queuedKeys(fixture.queries)).toEqual([[`gallery/trends/${ITEM_ID}/${OLD_MEDIA_ID}.webp`]]);
    const update = fixture.queries.find((query) => query.sql.includes("UPDATE gallery_items"));
    expect(update?.sql).toContain("thumbnail_url = NULL, thumbnail_auto_poster = FALSE");
  });

  test("an admin restoring an existing upload as the still claims it from its pending cleanup first", async () => {
    const original = uploadedPath(ITEM_ID, OLD_MEDIA_ID, "mov");
    const fixture = retirementPool("update", {
      submitted_url: clip,
      thumbnail_url: null,
      thumbnail_auto_poster: false,
    });
    expect((await adminPatch(fixture, { thumbnail_url: original })).status).toBe(200);
    const sql = fixture.queries.map((query) => query.sql);
    const lock = sql.findIndex((text) => text.includes("pg_advisory_xact_lock"));
    const cancel = sql.findIndex((text) => text.includes("DELETE FROM video_storage_cleanup_jobs"));
    const update = sql.findIndex((text) => text.includes("UPDATE gallery_items"));
    expect(lock).toBeGreaterThan(-1);
    expect(cancel).toBeGreaterThan(lock);
    expect(update).toBeGreaterThan(cancel);
    expect(fixture.queries[cancel]?.params).toEqual([`gallery/trends/${ITEM_ID}/${OLD_MEDIA_ID}.mov`]);
  });

  test("an admin still pointing at another trend's upload, or one already deleted, is refused", async () => {
    const foreign = uploadedPath(OTHER_ID, OLD_MEDIA_ID, "webp");
    const fixture = retirementPool("update", {
      submitted_url: clip,
      thumbnail_url: null,
      thumbnail_auto_poster: false,
    });
    await expect(adminPatch(fixture, { thumbnail_url: foreign })).rejects.toMatchObject({
      statusCode: 400,
      fields: { thumbnail_url: "foreign_upload" },
    });
    const gone = retirementPool("update", { submitted_url: clip, thumbnail_url: null, thumbnail_auto_poster: false });
    const original = uploadedPath(ITEM_ID, OLD_MEDIA_ID, "mov");
    await expect(adminPatch(gone, { thumbnail_url: original }, fakeHeadStorage(false))).rejects.toMatchObject({
      statusCode: 400,
      fields: { thumbnail_url: "missing_upload" },
    });
    expect(gone.queries.some((query) => query.sql.includes("UPDATE gallery_items"))).toBe(false);
  });

  test("re-spelling the current still's URL in another case keeps the one file alive", async () => {
    const still = uploadedPath(ITEM_ID, CURRENT_MEDIA_ID, "webp");
    const fixture = retirementPool("update", {
      submitted_url: clip,
      thumbnail_url: still,
      thumbnail_auto_poster: false,
    });
    expect((await adminPatch(fixture, { thumbnail_url: still.replace(".webp", ".WEBP") })).status).toBe(200);
    expect(queuedKeys(fixture.queries)).toEqual([]);
  });

  test("an admin replacing an author-uploaded still retires it", async () => {
    const authorStill = uploadedPath(ITEM_ID, CURRENT_MEDIA_ID, "webp");
    const fixture = retirementPool("update", {
      submitted_url: clip,
      thumbnail_url: authorStill,
      thumbnail_auto_poster: false,
    });
    expect((await adminPatch(fixture, { thumbnail_url: "/artifacts/gallery/cover.jpg" })).status).toBe(200);
    expect(queuedKeys(fixture.queries)).toEqual([posterKey]);
  });

  test("an admin source change keeps an author-uploaded still", async () => {
    const fixture = retirementPool("update", {
      submitted_url: clip,
      thumbnail_url: poster,
      thumbnail_auto_poster: false,
    });
    expect((await adminPatch(fixture, { submitted_url: "https://example.com/new" })).status).toBe(200);
    expect(queuedKeys(fixture.queries)).toEqual([[`gallery/trends/${ITEM_ID}/${OLD_MEDIA_ID}.mp4`]]);
    const update = fixture.queries.find((query) => query.sql.includes("UPDATE gallery_items"));
    expect(update?.sql).not.toContain("thumbnail_url");
  });

  test("resending the current generated poster keeps it and its flag", async () => {
    const fixture = retirementPool("update", {
      submitted_url: clip,
      thumbnail_url: poster,
      thumbnail_auto_poster: true,
    });
    expect((await adminPatch(fixture, { thumbnail_url: poster, title: "Renamed" })).status).toBe(200);
    expect(queuedKeys(fixture.queries)).toEqual([]);
    const update = fixture.queries.find((query) => query.sql.includes("UPDATE gallery_items"));
    expect(update?.sql).not.toContain("thumbnail");
  });

  test("queues the upload before committing an admin deletion", async () => {
    const fixture = retirementPool("delete");
    const route = createGalleryHandlers(fixture.pool);
    const response = await route.handleDeleteItem(
      new Request(`http://localhost/admin/gallery/${ITEM_ID}`, { method: "DELETE" }),
      auth(OTHER_ID, "admin"),
      ITEM_ID,
    );

    expect(response.status).toBe(200);
    const transaction = fixture.queries.map((query) => query.sql);
    const cleanupQueue = transaction.findIndex((sql) => sql.includes("INSERT INTO video_storage_cleanup_jobs"));
    const deletion = transaction.findIndex((sql) => sql.includes("DELETE FROM gallery_items"));
    const commit = transaction.indexOf("COMMIT");
    expect(cleanupQueue).toBeGreaterThanOrEqual(0);
    expect(cleanupQueue).toBeLessThan(deletion);
    expect(deletion).toBeLessThan(commit);
  });

  test("an admin deletion retires the uploaded still and clip too, and only this case's files", async () => {
    const still = uploadedPath(ITEM_ID, CURRENT_MEDIA_ID, "webp");
    const clip = uploadedPath(ITEM_ID, "66666666-6666-4666-8666-666666666666", "mp4");
    const fixture = retirementPool("delete", { thumbnail_url: still, motion_url: clip });
    const foreign = retirementPool("delete", {
      thumbnail_url: uploadedPath(OTHER_ID, CURRENT_MEDIA_ID, "webp"),
      motion_url: null,
    });
    for (const { pool } of [fixture, foreign]) {
      await createGalleryHandlers(pool).handleDeleteItem(
        new Request(`http://localhost/admin/gallery/${ITEM_ID}`, { method: "DELETE" }),
        auth(OTHER_ID, "admin"),
        ITEM_ID,
      );
    }
    const queued = (queries: RecordedQuery[]) =>
      queries.filter((query) => query.sql.includes("INSERT INTO video_storage_cleanup_jobs")).map((q) => q.params[0]);
    expect(queued(fixture.queries)).toEqual([
      [`gallery/trends/${ITEM_ID}/${OLD_MEDIA_ID}.png`],
      [`gallery/trends/${ITEM_ID}/${CURRENT_MEDIA_ID}.webp`],
      [`gallery/trends/${ITEM_ID}/66666666-6666-4666-8666-666666666666.mp4`],
    ]);
    expect(queued(foreign.queries)).toEqual([[`gallery/trends/${ITEM_ID}/${OLD_MEDIA_ID}.png`]]);
  });
});

describe("gallery uploaded-media serving", () => {
  function servingFixture(status: string, isPublished: boolean) {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();
    const path = uploadedPath(ITEM_ID, CURRENT_MEDIA_ID, "mp4");
    pool.rows.set(ITEM_ID, {
      id: ITEM_ID,
      title: "Video asset",
      category: "emails",
      thumbnail_url: null,
      submitted_url: path,
      submitted_by: OWNER_ID,
      status,
      is_published: isPublished,
    });
    storage.objects.set(storageKey(ITEM_ID, CURRENT_MEDIA_ID, "mp4"), {
      bytes: MP4_BYTES,
      contentType: "video/mp4",
    });
    return { pool, storage, route: handlers(pool, storage), assetName: `${CURRENT_MEDIA_ID}.mp4` };
  }

  test("hides pending media from anonymous users but serves it privately to its owner and an admin", async () => {
    const fixture = servingFixture("pending", false);
    const request = new Request(`http://localhost/api${uploadedPath(ITEM_ID, CURRENT_MEDIA_ID, "mp4")}`);

    await expect(
      fixture.route.handleGetUploadedAsset(request, anonymous, ITEM_ID, fixture.assetName),
    ).rejects.toMatchObject({ statusCode: 404 });
    for (const viewer of [auth(), auth(OTHER_ID, "admin")]) {
      const response = await fixture.route.handleGetUploadedAsset(request, viewer, ITEM_ID, fixture.assetName);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(MP4_BYTES);
    }
  });

  test("serves approved published media publicly for GET and HEAD", async () => {
    const fixture = servingFixture("approved", true);
    const url = `http://localhost/api${uploadedPath(ITEM_ID, CURRENT_MEDIA_ID, "mp4")}`;

    const get = await fixture.route.handleGetUploadedAsset(new Request(url), anonymous, ITEM_ID, fixture.assetName);
    expect(get.status).toBe(200);
    expect(get.headers.get("Content-Type")).toBe("video/mp4");
    expect(get.headers.get("Content-Length")).toBe(String(MP4_BYTES.byteLength));
    expect(get.headers.get("Cache-Control")).toBe("public, max-age=86400, stale-while-revalidate=604800");
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(MP4_BYTES);

    const head = await fixture.route.handleGetUploadedAsset(
      new Request(url, { method: "HEAD" }),
      anonymous,
      ITEM_ID,
      fixture.assetName,
    );
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(head.headers.get("Content-Length")).toBe(String(MP4_BYTES.byteLength));
  });

  test("serves explicit and suffix byte ranges with 206 and rejects an invalid range with 416", async () => {
    const fixture = servingFixture("approved", true);
    const url = `http://localhost/api${uploadedPath(ITEM_ID, CURRENT_MEDIA_ID, "mp4")}`;

    const partial = await fixture.route.handleGetUploadedAsset(
      new Request(url, { headers: { Range: "bytes=4-11" } }),
      anonymous,
      ITEM_ID,
      fixture.assetName,
    );
    expect(partial.status).toBe(206);
    expect(partial.headers.get("Content-Range")).toBe(`bytes 4-11/${MP4_BYTES.byteLength}`);
    expect(partial.headers.get("Content-Length")).toBe("8");
    expect(new Uint8Array(await partial.arrayBuffer())).toEqual(MP4_BYTES.slice(4, 12));

    const suffix = await fixture.route.handleGetUploadedAsset(
      new Request(url, { headers: { Range: "bytes=-4" } }),
      anonymous,
      ITEM_ID,
      fixture.assetName,
    );
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("Content-Range")).toBe(
      `bytes ${MP4_BYTES.byteLength - 4}-${MP4_BYTES.byteLength - 1}/${MP4_BYTES.byteLength}`,
    );
    expect(suffix.headers.get("Content-Length")).toBe("4");
    expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(MP4_BYTES.slice(-4));

    const invalid = await fixture.route.handleGetUploadedAsset(
      new Request(url, { headers: { Range: "bytes=999-1200" } }),
      anonymous,
      ITEM_ID,
      fixture.assetName,
    );
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("Content-Range")).toBe(`bytes */${MP4_BYTES.byteLength}`);
    expect(invalid.body).toBeNull();
  });

  test("sends a strong content ETag and answers a matching If-None-Match with an empty 304", async () => {
    const fixture = servingFixture("approved", true);
    const url = `http://localhost/api${uploadedPath(ITEM_ID, CURRENT_MEDIA_ID, "mp4")}`;
    const etag = `"sha256-${sha256(MP4_BYTES)}"`;

    const first = await fixture.route.handleGetUploadedAsset(new Request(url), anonymous, ITEM_ID, fixture.assetName);
    expect(first.headers.get("ETag")).toBe(etag);

    for (const ifNoneMatch of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const revalidated = await fixture.route.handleGetUploadedAsset(
        new Request(url, { headers: { "If-None-Match": ifNoneMatch } }),
        anonymous,
        ITEM_ID,
        fixture.assetName,
      );
      expect(revalidated.status).toBe(304);
      expect(revalidated.body).toBeNull();
      expect(revalidated.headers.get("ETag")).toBe(etag);
      expect(revalidated.headers.get("Cache-Control")).toBe("public, max-age=86400, stale-while-revalidate=604800");
    }

    const stale = await fixture.route.handleGetUploadedAsset(
      new Request(url, { headers: { "If-None-Match": '"sha256-stale"' } }),
      anonymous,
      ITEM_ID,
      fixture.assetName,
    );
    expect(stale.status).toBe(200);
    expect(new Uint8Array(await stale.arrayBuffer())).toEqual(MP4_BYTES);
  });

  test("keeps pending media private even when revalidated", async () => {
    const fixture = servingFixture("pending", false);
    const url = `http://localhost/api${uploadedPath(ITEM_ID, CURRENT_MEDIA_ID, "mp4")}`;
    const etag = `"sha256-${sha256(MP4_BYTES)}"`;
    await expect(
      fixture.route.handleGetUploadedAsset(
        new Request(url, { headers: { "If-None-Match": etag } }),
        anonymous,
        ITEM_ID,
        fixture.assetName,
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
    const owner = await fixture.route.handleGetUploadedAsset(
      new Request(url, { headers: { "If-None-Match": etag } }),
      auth(),
      ITEM_ID,
      fixture.assetName,
    );
    expect(owner.status).toBe(304);
    expect(owner.headers.get("Cache-Control")).toBe("private, no-store");
  });
});

describe("gallery upload validators", () => {
  test("builds a strong ETag only from a SHA-256 digest", () => {
    expect(galleryUploadEtag("A".repeat(64))).toBe(`"sha256-${"a".repeat(64)}"`);
    expect(galleryUploadEtag("etag-12")).toBeNull();
    expect(galleryUploadEtag(undefined)).toBeNull();
  });

  test("matches If-None-Match lists weakly and ignores absent headers", () => {
    expect(ifNoneMatchHits(null, '"a"')).toBe(false);
    expect(ifNoneMatchHits('"b", W/"a"', '"a"')).toBe(true);
    expect(ifNoneMatchHits('"b"', '"a"')).toBe(false);
  });
});

describe("verified upload storage with image optimization", () => {
  const WEBP_BYTES = new Uint8Array([
    ...new TextEncoder().encode("RIFF"),
    4,
    0,
    0,
    0,
    ...new TextEncoder().encode("WEBP"),
  ]);
  const pngMetadata = { ext: "png", kind: "image" as const, maxBytes: GALLERY_IMAGE_UPLOAD_MAX_BYTES };
  const body = (bytes: Uint8Array) => new Blob([arrayBuffer(bytes)]).stream();

  test("stores the optimized WebP under a fresh key and removes the original", async () => {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();
    const seen: Array<{ bytes: Uint8Array; mime: string }> = [];
    const stored = await putVerifiedUpload(
      pool as unknown as PgPool,
      storage,
      body(PNG_BYTES),
      { itemId: ITEM_ID, mime: "image/png", metadata: pngMetadata, declaredLength: PNG_BYTES.byteLength },
      async (bytes, mime) => {
        seen.push({ bytes, mime });
        return { ran: true, webp: Uint8Array.from(WEBP_BYTES) };
      },
    );

    expect(seen).toEqual([{ bytes: PNG_BYTES, mime: "image/png" }]);
    expect(stored.assetPath).toMatch(new RegExp(`^/trends/${ITEM_ID}/uploads/[0-9a-f-]{36}\\.webp$`));
    expect([...storage.objects.keys()]).toEqual([stored.key]);
    expect(storage.objects.get(stored.key)).toEqual({ bytes: WEBP_BYTES, contentType: "image/webp" });
    expect(storage.deleted).toHaveLength(1);
    expect(storage.deleted[0]).toMatch(/\.png$/);
    expect(stored.optimizeLater).toBe(false);
  });

  test("keeps the verified original and queues it only when the conversion never ran", async () => {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();
    const stored = await putVerifiedUpload(
      pool as unknown as PgPool,
      storage,
      body(PNG_BYTES),
      { itemId: ITEM_ID, mime: "image/png", metadata: pngMetadata, declaredLength: null },
      async () => ({ ran: false }),
    );
    expect(stored.assetPath).toMatch(/\.png$/);
    expect(storage.objects.get(stored.key)?.bytes).toEqual(PNG_BYTES);
    expect(storage.deleted).toEqual([]);
    expect(stored.optimizeLater).toBe(true);
  });

  test("a conversion that ran but was not smaller keeps the original and is not queued", async () => {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();
    const stored = await putVerifiedUpload(
      pool as unknown as PgPool,
      storage,
      body(PNG_BYTES),
      { itemId: ITEM_ID, mime: "image/png", metadata: pngMetadata, declaredLength: null },
      async () => ({ ran: true, webp: null }),
    );
    expect(stored.assetPath).toMatch(/\.png$/);
    expect(storage.objects.get(stored.key)?.bytes).toEqual(PNG_BYTES);
    expect(stored.optimizeLater).toBe(false);
  });

  test("never sends a video through the image converter", async () => {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();
    let called = false;
    const stored = await putVerifiedUpload(
      pool as unknown as PgPool,
      storage,
      body(MP4_BYTES),
      {
        itemId: ITEM_ID,
        mime: "video/mp4",
        metadata: { ext: "mp4", kind: "video", maxBytes: GALLERY_IMAGE_UPLOAD_MAX_BYTES },
        declaredLength: null,
      },
      async () => {
        called = true;
        return { ran: true, webp: null };
      },
    );
    expect(called).toBe(false);
    expect(stored.assetPath).toMatch(/\.mp4$/);
    expect(stored.optimizeLater).toBe(true);
  });

  test("never queues a GIF for a web copy, so its animation survives", async () => {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();
    const gif = new Uint8Array([...new TextEncoder().encode("GIF89a"), 1, 0, 1, 0, 0, 0, 0]);
    const stored = await putVerifiedUpload(
      pool as unknown as PgPool,
      storage,
      body(gif),
      {
        itemId: ITEM_ID,
        mime: "image/gif",
        metadata: { ext: "gif", kind: "image", maxBytes: GALLERY_IMAGE_UPLOAD_MAX_BYTES },
        declaredLength: null,
      },
      async () => ({ ran: false }),
    );
    expect(stored.optimizeLater).toBe(false);
  });

  test("stores and names both the original and its WebP under caller-given paths", async () => {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();
    const paths = {
      storageKey: (mediaId: string, ext: string) => `gallery/skills/${ITEM_ID}/${mediaId}.${ext}`,
      assetPath: (mediaId: string, ext: string) => `/skills/${ITEM_ID}/cover/${mediaId}.${ext}`,
    };
    const stored = await putVerifiedUpload(
      pool as unknown as PgPool,
      storage,
      body(PNG_BYTES),
      { itemId: ITEM_ID, mime: "image/png", metadata: pngMetadata, declaredLength: null, paths },
      async () => ({ ran: true, webp: Uint8Array.from(WEBP_BYTES) }),
    );
    expect(stored.key).toMatch(new RegExp(`^gallery/skills/${ITEM_ID}/[0-9a-f-]{36}\\.webp$`));
    expect(stored.assetPath).toMatch(new RegExp(`^/skills/${ITEM_ID}/cover/[0-9a-f-]{36}\\.webp$`));
    expect(storage.deleted[0]).toMatch(new RegExp(`^gallery/skills/${ITEM_ID}/[0-9a-f-]{36}\\.png$`));
  });
});

describe("owner cover and clip slots", () => {
  const linkUrl = "https://studio.example.test/tasks/66666666-6666-4666-8666-666666666666";

  function slotRequest(bytes: Uint8Array, mime: string, name: string): Request {
    return new Request("http://localhost/api/me/submissions/x/cover", {
      method: "PUT",
      body: arrayBuffer(bytes),
      headers: { "Content-Type": mime, "Content-Length": String(bytes.byteLength), "X-File-Name": name },
    });
  }

  function linkCase(pool: MemoryGalleryPool, extra: Partial<GalleryRow> = {}) {
    pool.rows.set(ITEM_ID, {
      id: ITEM_ID,
      title: "Linked case",
      category: "landing-page",
      thumbnail_url: null,
      submitted_url: linkUrl,
      submitted_by: OWNER_ID,
      status: "approved",
      is_published: true,
      motion_url: null,
      ...extra,
    });
  }

  test("a still and a clip each land in their own column and leave the project link alone", async () => {
    const pool = new MemoryGalleryPool();
    const storage = new MemoryStorage();
    linkCase(pool);
    const gallery = handlers(pool, storage);

    const still = await gallery.handleReplaceSubmissionCover(
      slotRequest(PNG_BYTES, "image/png", "cover.png"),
      auth(),
      ITEM_ID,
    );
    const clip = await gallery.handleReplaceSubmissionMotion(
      slotRequest(MP4_BYTES, "video/mp4", "clip.mp4"),
      auth(),
      ITEM_ID,
    );

    expect(still.status).toBe(200);
    expect(clip.status).toBe(200);
    const row = pool.rows.get(ITEM_ID);
    expect(row?.submitted_url).toBe(linkUrl);
    expect(String(row?.thumbnail_url)).toMatch(new RegExp(`^/trends/${ITEM_ID}/uploads/.+\\.png$`));
    expect(String(row?.motion_url)).toMatch(new RegExp(`^/trends/${ITEM_ID}/uploads/.+\\.mp4$`));
  });

  test("retires the still a concurrent replacement left in the slot, not the one read before the upload", async () => {
    const pool = new MemoryGalleryPool();
    const staleKey = storageKey(ITEM_ID, OLD_MEDIA_ID, "png");
    const currentPath = uploadedPath(ITEM_ID, CURRENT_MEDIA_ID, "png");
    const currentKey = storageKey(ITEM_ID, CURRENT_MEDIA_ID, "png");
    linkCase(pool, { thumbnail_url: uploadedPath(ITEM_ID, OLD_MEDIA_ID, "png") });
    const storage = new MemoryStorage();
    const put = storage.put.bind(storage);
    storage.put = async (key, stream, opts) => {
      const row = pool.rows.get(ITEM_ID);
      if (row) row.thumbnail_url = currentPath;
      return put(key, stream, opts);
    };

    const response = await handlers(pool, storage).handleReplaceSubmissionCover(
      slotRequest(PNG_BYTES, "image/png", "cover.png"),
      auth(),
      ITEM_ID,
    );

    expect(response.status).toBe(200);
    const retired = pool.queries.filter((query) => query.sql.includes("INSERT INTO video_storage_cleanup_jobs"));
    expect(retired.map((query) => query.params)).toEqual([[[currentKey], 0]]);
    expect(JSON.stringify(retired)).not.toContain(staleKey);
  });

  test("a new clip is queued for a web copy; a still the upload already tried to convert is not", async () => {
    const pool = new MemoryGalleryPool();
    linkCase(pool);
    const gallery = handlers(pool, new MemoryStorage());

    const clip = await gallery.handleReplaceSubmissionMotion(
      slotRequest(MP4_BYTES, "video/mp4", "clip.mp4"),
      auth(),
      ITEM_ID,
    );
    // The test PNG cannot be converted: the conversion ran, so a retry would only repeat it.
    const still = await gallery.handleReplaceSubmissionCover(
      slotRequest(PNG_BYTES, "image/png", "cover.png"),
      auth(),
      ITEM_ID,
    );

    expect(clip.status).toBe(200);
    expect(still.status).toBe(200);
    const row = pool.rows.get(ITEM_ID);
    expect(pool.optimizeJobs).toEqual([{ itemId: ITEM_ID, column: "motion_url", sourceUrl: String(row?.motion_url) }]);
  });

  const autoPoster = uploadedPath(ITEM_ID, CURRENT_MEDIA_ID, "webp");
  const autoPosterKey = storageKey(ITEM_ID, CURRENT_MEDIA_ID, "webp");
  const queuedCleanup = (pool: MemoryGalleryPool) =>
    pool.queries
      .filter((query) => query.sql.includes("INSERT INTO video_storage_cleanup_jobs"))
      .map((q) => q.params[0]);

  test("a new clip retires the poster frame made from the old one, so its own job makes a new one", async () => {
    const pool = new MemoryGalleryPool();
    const oldClip = uploadedPath(ITEM_ID, OLD_MEDIA_ID, "mp4");
    linkCase(pool, { motion_url: oldClip, thumbnail_url: autoPoster, thumbnail_auto_poster: true });

    const clip = await handlers(pool, new MemoryStorage()).handleReplaceSubmissionMotion(
      slotRequest(MP4_BYTES, "video/mp4", "clip.mp4"),
      auth(),
      ITEM_ID,
    );

    expect(clip.status).toBe(200);
    const row = pool.rows.get(ITEM_ID);
    expect(row).toMatchObject({ thumbnail_url: null, thumbnail_auto_poster: false });
    expect(queuedCleanup(pool)).toEqual([[storageKey(ITEM_ID, OLD_MEDIA_ID, "mp4"), autoPosterKey]]);
  });

  test("an author's still replaces an auto poster, retires it, and is never flagged", async () => {
    const pool = new MemoryGalleryPool();
    linkCase(pool, { thumbnail_url: autoPoster, thumbnail_auto_poster: true });

    const still = await handlers(pool, new MemoryStorage()).handleReplaceSubmissionCover(
      slotRequest(PNG_BYTES, "image/png", "cover.png"),
      auth(),
      ITEM_ID,
    );

    expect(still.status).toBe(200);
    const row = pool.rows.get(ITEM_ID);
    expect(String(row?.thumbnail_url)).toMatch(/\.png$/);
    expect(row?.thumbnail_auto_poster).toBe(false);
    expect(queuedCleanup(pool)).toEqual([[autoPosterKey]]);
  });

  test("replacing the submitted clip retires its auto poster instead of keeping it as the cover", async () => {
    const pool = new MemoryGalleryPool();
    const oldClip = uploadedPath(ITEM_ID, OLD_MEDIA_ID, "mov");
    linkCase(pool, { submitted_url: oldClip, thumbnail_url: autoPoster, thumbnail_auto_poster: true });

    const response = await handlers(pool, new MemoryStorage()).handleReplaceUploadedAsset(
      uploadRequest(MP4_BYTES, { mime: "video/mp4", name: "replacement.mp4" }),
      auth(),
      ITEM_ID,
    );

    expect(response.status).toBe(200);
    const row = pool.rows.get(ITEM_ID);
    expect(row).toMatchObject({ thumbnail_url: null, thumbnail_auto_poster: false });
    expect(queuedCleanup(pool)).toEqual([[storageKey(ITEM_ID, OLD_MEDIA_ID, "mov"), autoPosterKey]]);
    expect(pool.optimizeJobs).toEqual([
      { itemId: ITEM_ID, column: "submitted_url", sourceUrl: String(row?.submitted_url) },
    ]);
  });

  test("replacing the submitted file decides what to retire from the row locked in the transaction", async () => {
    const pool = new MemoryGalleryPool();
    const staleClip = uploadedPath(ITEM_ID, OLD_MEDIA_ID, "mp4");
    const currentClip = uploadedPath(ITEM_ID, CURRENT_MEDIA_ID, "mp4");
    linkCase(pool, { submitted_url: staleClip });
    const storage = new MemoryStorage();
    const put = storage.put.bind(storage);
    // A concurrent replace lands while this upload streams.
    storage.put = async (key, stream, opts) => {
      const row = pool.rows.get(ITEM_ID);
      if (row) row.submitted_url = currentClip;
      return put(key, stream, opts);
    };

    const response = await handlers(pool, storage).handleReplaceUploadedAsset(
      uploadRequest(MP4_BYTES, { mime: "video/mp4", name: "replacement.mp4" }),
      auth(),
      ITEM_ID,
    );

    expect(response.status).toBe(200);
    expect(queuedCleanup(pool)).toEqual([[storageKey(ITEM_ID, CURRENT_MEDIA_ID, "mp4")]]);
    const lock = pool.queries.findIndex((query) => query.sql.includes("thumbnail_auto_poster FROM gallery_items"));
    const update = pool.queries.findIndex((query) => query.sql.includes("submitted_by = $6"));
    expect(pool.queries[lock]?.sql).toContain("FOR UPDATE");
    expect(lock).toBeLessThan(update);
  });
});

describe("background web copy queue on new and replaced uploads", () => {
  const indexOf = (pool: MemoryGalleryPool, match: (sql: string) => boolean) =>
    pool.queries.findIndex((query) => match(query.sql));

  test("a new video upload is queued inside the insert transaction", async () => {
    const pool = new MemoryGalleryPool();
    const response = await handlers(pool, new MemoryStorage()).handleUploadAsset(
      uploadRequest(MP4_BYTES, { mime: "video/mp4", name: "clip.mp4" }),
      auth(),
    );

    expect(response.status).toBe(201);
    const row = [...pool.rows.values()][0];
    expect(pool.optimizeJobs).toEqual([
      { itemId: String(row?.id), column: "submitted_url", sourceUrl: String(row?.submitted_url) },
    ]);
    const insert = indexOf(pool, (sql) => sql.includes("INSERT INTO gallery_items"));
    const queued = indexOf(pool, (sql) => sql.includes("INSERT INTO gallery_media_optimize_jobs"));
    const commit = indexOf(pool, (sql) => sql === "COMMIT");
    expect(insert).toBeLessThan(queued);
    expect(queued).toBeLessThan(commit);
  });

  test("a rejected upload queues nothing", async () => {
    const pool = new MemoryGalleryPool();
    pool.eligible = false;
    await expect(
      handlers(pool, new MemoryStorage()).handleUploadAsset(
        uploadRequest(MP4_BYTES, { mime: "video/mp4", name: "clip.mp4" }),
        auth(),
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(pool.optimizeJobs).toEqual([]);
  });

  test("replacing the submitted file with a video queues the new file", async () => {
    const pool = new MemoryGalleryPool();
    pool.rows.set(ITEM_ID, {
      id: ITEM_ID,
      title: "Published asset",
      category: "emails",
      thumbnail_url: null,
      submitted_url: uploadedPath(ITEM_ID, OLD_MEDIA_ID, "mp4"),
      submitted_by: OWNER_ID,
      status: "approved",
      is_published: true,
    });

    const response = await handlers(pool, new MemoryStorage()).handleReplaceUploadedAsset(
      uploadRequest(MP4_BYTES, { mime: "video/mp4", name: "replacement.mp4" }),
      auth(),
      ITEM_ID,
    );

    expect(response.status).toBe(200);
    const submitted = String(pool.rows.get(ITEM_ID)?.submitted_url);
    expect(submitted).not.toBe(uploadedPath(ITEM_ID, OLD_MEDIA_ID, "mp4"));
    expect(pool.optimizeJobs).toEqual([{ itemId: ITEM_ID, column: "submitted_url", sourceUrl: submitted }]);
  });
});
