import { describe, expect, test } from "bun:test";
import { ValidationError } from "@/shared/index.ts";
import { type AdminMediaEditInput, planAdminMediaEdit } from "./gallery-admin-media-edit.ts";

const ITEM_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const OTHER_ITEM_ID = "22222222-2222-4222-8222-222222222222";
const SOURCE_ID = "cccccccc-3333-4333-8333-cccccccccccc";
const STILL_ID = "dddddddd-4444-4444-8444-dddddddddddd";
const NEW_ID = "55555555-5555-4555-8555-555555555555";

const upload = (itemId: string, mediaId: string, ext: string) => `/trends/${itemId}/uploads/${mediaId}.${ext}`;
const key = (itemId: string, mediaId: string, ext: string) => `gallery/trends/${itemId}/${mediaId}.${ext}`;

function fakeClient() {
  const queries: { sql: string; params: readonly unknown[] }[] = [];
  const client = {
    query: async (sql: string, params: readonly unknown[] = []) => {
      queries.push({ sql, params });
      return { rows: [], rowCount: 0 };
    },
  };
  const matching = (fragment: string) => queries.filter((q) => q.sql.includes(fragment)).map((q) => q.params[0]);
  return {
    client: client as unknown as Parameters<typeof planAdminMediaEdit>[0],
    retiredKeys: () => matching("INSERT INTO video_storage_cleanup_jobs").flat(),
    claimedKeys: () => matching("DELETE FROM video_storage_cleanup_jobs"),
  };
}

const storage = (exists: boolean) => ({ head: async () => (exists ? { size: 1 } : null) }) as never;

function row(overrides: Partial<AdminMediaEditInput["current"]> = {}): AdminMediaEditInput["current"] {
  return {
    id: ITEM_ID,
    submitted_url: "https://example.com/source",
    thumbnail_url: null,
    motion_url: null,
    thumbnail_auto_poster: false,
    ...overrides,
  };
}

describe("planAdminMediaEdit", () => {
  test("rejects a still that is another trend's upload", async () => {
    const fake = fakeClient();
    const plan = planAdminMediaEdit(fake.client, {
      current: row(),
      nextSubmittedUrl: undefined,
      nextThumbnailUrl: upload(OTHER_ITEM_ID, NEW_ID, "webp"),
      storage: storage(true),
    });
    await expect(plan).rejects.toBeInstanceOf(ValidationError);
    await expect(plan).rejects.toMatchObject({ fields: { thumbnail_url: "foreign_upload" } });
    expect(fake.retiredKeys()).toEqual([]);
  });

  test("rejects an upload URL whose bytes are gone, after claiming it from cleanup", async () => {
    const fake = fakeClient();
    const plan = planAdminMediaEdit(fake.client, {
      current: row(),
      nextSubmittedUrl: undefined,
      nextThumbnailUrl: upload(ITEM_ID, NEW_ID, "webp"),
      storage: storage(false),
    });
    await expect(plan).rejects.toMatchObject({ fields: { thumbnail_url: "missing_upload" } });
    expect(fake.claimedKeys()).toEqual([key(ITEM_ID, NEW_ID, "webp")]);
  });

  test("sets an existing own upload as the still", async () => {
    const fake = fakeClient();
    const still = await planAdminMediaEdit(fake.client, {
      current: row(),
      nextSubmittedUrl: undefined,
      nextThumbnailUrl: upload(ITEM_ID, NEW_ID, "webp"),
      storage: storage(true),
    });
    expect(still).toEqual({ kind: "set", url: upload(ITEM_ID, NEW_ID, "webp") });
    expect(fake.retiredKeys()).toEqual([]);
  });

  test("stores an upload still in its canonical lowercase spelling", async () => {
    // The storage cleanup reads references lowercased; a mixed-case spelling is
    // never written, so the file can never look unreferenced.
    const fake = fakeClient();
    const still = await planAdminMediaEdit(fake.client, {
      current: row(),
      nextSubmittedUrl: undefined,
      nextThumbnailUrl: upload(ITEM_ID, NEW_ID, "webp")
        .toUpperCase()
        .replace("/TRENDS/", "/trends/")
        .replace("/UPLOADS/", "/uploads/"),
      storage: storage(true),
    });
    expect(still).toEqual({ kind: "set", url: upload(ITEM_ID, NEW_ID, "webp") });
  });

  test("a source change clears and retires the old clip's generated poster", async () => {
    const fake = fakeClient();
    const still = await planAdminMediaEdit(fake.client, {
      current: row({
        submitted_url: upload(ITEM_ID, SOURCE_ID, "mp4"),
        thumbnail_url: upload(ITEM_ID, STILL_ID, "webp"),
        thumbnail_auto_poster: true,
      }),
      nextSubmittedUrl: "https://example.com/replacement",
      nextThumbnailUrl: undefined,
      storage: storage(true),
    });
    expect(still).toEqual({ kind: "clear" });
    expect(fake.retiredKeys()).toEqual([key(ITEM_ID, SOURCE_ID, "mp4"), key(ITEM_ID, STILL_ID, "webp")]);
  });

  test("a source change clears an image trend's still, which is its source file", async () => {
    const fake = fakeClient();
    const image = upload(ITEM_ID, SOURCE_ID, "webp");
    const still = await planAdminMediaEdit(fake.client, {
      current: row({ submitted_url: image, thumbnail_url: image }),
      nextSubmittedUrl: "https://example.com/replacement",
      nextThumbnailUrl: undefined,
      storage: storage(true),
    });
    expect(still).toEqual({ kind: "clear" });
    expect(fake.retiredKeys()).toEqual([key(ITEM_ID, SOURCE_ID, "webp")]);
  });

  test("a source change keeps an author-uploaded still", async () => {
    const fake = fakeClient();
    const still = await planAdminMediaEdit(fake.client, {
      current: row({
        submitted_url: upload(ITEM_ID, SOURCE_ID, "mp4"),
        thumbnail_url: upload(ITEM_ID, STILL_ID, "webp"),
      }),
      nextSubmittedUrl: "https://example.com/replacement",
      nextThumbnailUrl: undefined,
      storage: storage(true),
    });
    expect(still).toEqual({ kind: "keep" });
    expect(fake.retiredKeys()).toEqual([key(ITEM_ID, SOURCE_ID, "mp4")]);
  });

  test("a still and source spelled in different case are one file, retired once", async () => {
    const fake = fakeClient();
    const still = await planAdminMediaEdit(fake.client, {
      current: row({
        submitted_url: upload(ITEM_ID, SOURCE_ID, "webp"),
        thumbnail_url: upload(ITEM_ID.toUpperCase(), SOURCE_ID.toUpperCase(), "WEBP"),
      }),
      nextSubmittedUrl: "https://example.com/replacement",
      nextThumbnailUrl: undefined,
      storage: storage(true),
    });
    expect(still).toEqual({ kind: "clear" });
    expect(fake.retiredKeys()).toEqual([key(ITEM_ID, SOURCE_ID, "webp")]);
  });

  test("never retires a file the edit still references under another spelling", async () => {
    const fake = fakeClient();
    const still = await planAdminMediaEdit(fake.client, {
      current: row({ thumbnail_url: upload(ITEM_ID, STILL_ID, "webp") }),
      nextSubmittedUrl: undefined,
      nextThumbnailUrl: upload(ITEM_ID.toUpperCase(), STILL_ID.toUpperCase(), "webp"),
      storage: storage(true),
    });
    expect(still.kind).toBe("set");
    expect(fake.retiredKeys()).toEqual([]);
  });

  test("resending the current still keeps it and touches nothing", async () => {
    const fake = fakeClient();
    const current = row({ thumbnail_url: upload(ITEM_ID, STILL_ID, "webp") });
    const still = await planAdminMediaEdit(fake.client, {
      current,
      nextSubmittedUrl: undefined,
      nextThumbnailUrl: current.thumbnail_url,
      storage: storage(false),
    });
    expect(still).toEqual({ kind: "keep" });
    expect(fake.claimedKeys()).toEqual([]);
    expect(fake.retiredKeys()).toEqual([]);
  });
});
