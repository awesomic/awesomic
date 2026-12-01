import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import type { GalleryStorage } from "@/api/routes/gallery-upload.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  applyTrendMediaBackfill,
  GALLERY_ORIGINAL_RETENTION_SECONDS,
  optimizeTrendMediaColumn,
  planTrendMediaBackfill,
  TREND_MEDIA_BACKFILL_SELECT_SQL,
  type TrendMediaBackfillDeps,
  type TrendMediaOptimizeDeps,
  type TrendMediaRow,
  webpWidth,
} from "./backfill.ts";

const ITEM = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const MEDIA = "33333333-3333-4333-8333-333333333333";
const CLIP = "44444444-4444-4444-8444-444444444444";
const png = `/trends/${ITEM}/uploads/${MEDIA}.png`;
const mov = `/trends/${ITEM}/uploads/${CLIP}.mov`;

function ascii(text: string): number[] {
  return [...text].map((c) => c.charCodeAt(0));
}
/** Minimal VP8X WebP header with the given canvas width. */
function webp(width: number, padTo = 30): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(padTo);
  bytes.set(ascii("RIFF"), 0);
  bytes.set(ascii("WEBP"), 8);
  bytes.set(ascii("VP8X"), 12);
  const w = width - 1;
  bytes.set([w & 0xff, (w >> 8) & 0xff, (w >> 16) & 0xff], 24);
  return bytes;
}
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(200).fill(7)]);
const MP4_BYTES = new Uint8Array([0, 0, 0, 16, ...ascii("ftypisom"), 0, 0, 0, 0, ...new Array(40).fill(1)]);

function row(overrides: Partial<TrendMediaRow> = {}): TrendMediaRow {
  return { id: ITEM, thumbnail_url: null, submitted_url: null, motion_url: null, ...overrides };
}

class FakeStorage implements GalleryStorage {
  files = new Map<string, Uint8Array>();
  puts: string[] = [];
  deletes: string[] = [];
  async put(key: string, stream: ReadableStream) {
    this.puts.push(key);
    this.files.set(key, new Uint8Array(await new Response(stream).arrayBuffer()));
    return { etag: "x" };
  }
  async head(key: string) {
    const bytes = this.files.get(key);
    return bytes ? { size: bytes.byteLength, etag: "x", contentType: "application/octet-stream" } : null;
  }
  async getStream(key: string, range?: { start: number; end?: number }) {
    const bytes = this.files.get(key) ?? new Uint8Array();
    return new Blob([bytes.slice(range?.start ?? 0, range?.end === undefined ? undefined : range.end + 1)]).stream();
  }
  async delete(key: string) {
    this.deletes.push(key);
    this.files.delete(key);
  }
}

/** Fake pool whose UPDATE matches only while `current` still equals the guarded URL. */
function fakePool(current: { url: string }) {
  const queries: string[] = [];
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      queries.push(sql);
      calls.push({ sql, params });
      if (sql.startsWith("UPDATE gallery_items")) {
        const hit = params[1] === current.url;
        if (hit) current.url = String(params[2]);
        return { rowCount: hit ? 1 : 0, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };
  return { pool: { connect: async () => client, query: client.query } as unknown as PgPool, queries, calls };
}

describe("planTrendMediaBackfill", () => {
  test("groups the columns that share one upload and ignores links and foreign paths", () => {
    const plan = planTrendMediaBackfill([
      row({ thumbnail_url: png, submitted_url: png, motion_url: mov }),
      row({ id: OTHER, thumbnail_url: png, submitted_url: "https://example.com/site" }),
    ]);
    expect(plan.candidates.map((c) => [c.url, c.columns, c.kind])).toEqual([
      [png, ["thumbnail_url", "submitted_url"], "image"],
      [mov, ["motion_url"], "video"],
    ]);
    expect(plan.candidates[0]?.key).toBe(`gallery/trends/${ITEM}/${MEDIA}.png`);
  });

  test("skips GIFs so animation is never flattened", () => {
    const gif = `/trends/${ITEM}/uploads/${MEDIA}.gif`;
    const plan = planTrendMediaBackfill([row({ thumbnail_url: gif, submitted_url: gif })]);
    expect(plan.candidates).toEqual([]);
    expect(plan.skipped).toEqual([{ itemId: ITEM, url: gif, reason: "animated_gif" }]);
  });
});

describe("webpWidth", () => {
  test("reads VP8X, VP8L, and VP8 canvas widths", () => {
    expect(webpWidth(webp(1280))).toBe(1280);
    const lossless = webp(1);
    lossless.set(ascii("VP8L"), 12);
    lossless.set([0x2f, 0xff, 0x07], 20); // width-1 = 0x7ff
    expect(webpWidth(lossless)).toBe(2048);
    const lossy = webp(1);
    lossy.set(ascii("VP8 "), 12);
    lossy.set([0x9d, 0x01, 0x2a, 0x00, 0x05], 23); // 0x0500
    expect(webpWidth(lossy)).toBe(1280);
    expect(webpWidth(PNG_BYTES)).toBeNull();
  });
});

describe("applyTrendMediaBackfill", () => {
  function setup() {
    const storage = new FakeStorage();
    storage.files.set(`gallery/trends/${ITEM}/${MEDIA}.png`, PNG_BYTES);
    const current = { url: png };
    const { pool, queries, calls } = fakePool(current);
    const [candidate] = planTrendMediaBackfill([row({ thumbnail_url: png, submitted_url: png })]).candidates;
    if (!candidate) throw new Error("expected a candidate");
    const deps: TrendMediaBackfillDeps = {
      pool,
      storage,
      apply: true,
      optimizeImage: async () => webp(1280, 64),
    };
    return { storage, current, queries, calls, candidate, deps };
  }

  test("dry run encodes for a real estimate but writes nothing", async () => {
    const { storage, queries, candidate, deps } = setup();
    const [outcome] = await applyTrendMediaBackfill([candidate], { ...deps, apply: false });
    expect(outcome).toMatchObject({ status: "would_optimize", beforeBytes: 208, afterBytes: 64, newUrl: null });
    expect(storage.puts).toEqual([]);
    expect(storage.deletes).toEqual([]);
    expect(queries).toEqual([]);
  });

  test("apply writes a fresh WebP key, swaps both columns, and retires the original after 24 h", async () => {
    const { storage, current, queries, calls, candidate, deps } = setup();
    const [outcome] = await applyTrendMediaBackfill([candidate], deps);
    expect(outcome?.status).toBe("optimized");
    expect(outcome?.newUrl).toMatch(new RegExp(`^/trends/${ITEM}/uploads/[0-9a-f-]{36}\\.webp$`));
    expect(current.url).toBe(outcome?.newUrl ?? "");
    expect(queries.find((q) => q.startsWith("UPDATE"))).toContain(
      "thumbnail_url = $3, submitted_url = $3 WHERE id = $1 AND thumbnail_url = $2 AND submitted_url = $2",
    );
    // The original stays readable for the rollback window, then the cleanup outbox deletes it.
    expect(storage.files.has(candidate.key)).toBe(true);
    expect(storage.deletes).toEqual([]);
    const swap = calls.findIndex((call) => call.sql.startsWith("UPDATE gallery_items"));
    const retire = calls.findIndex((call) => call.sql.includes("INSERT INTO video_storage_cleanup_jobs"));
    const commit = calls.findIndex((call) => call.sql === "COMMIT");
    expect(calls[retire]?.params).toEqual([[candidate.key], GALLERY_ORIGINAL_RETENTION_SECONDS]);
    expect(GALLERY_ORIGINAL_RETENTION_SECONDS).toBe(24 * 60 * 60);
    expect(swap).toBeLessThan(retire);
    expect(retire).toBeLessThan(commit);
  });

  test("a CAS miss deletes only the newly written key and never retires the original", async () => {
    const { storage, current, calls, candidate, deps } = setup();
    current.url = `/trends/${ITEM}/uploads/${CLIP}.png`; // owner replaced it meanwhile
    const [outcome] = await applyTrendMediaBackfill([candidate], deps);
    expect(outcome).toMatchObject({ status: "cas_miss", newUrl: null });
    expect(storage.puts).toHaveLength(1);
    expect(storage.deletes).toEqual(storage.puts);
    expect(storage.files.has(candidate.key)).toBe(true);
    expect(calls.some((call) => call.sql.includes("video_storage_cleanup_jobs"))).toBe(false);
  });

  test("a second run over its own output is a no-op", async () => {
    const { storage, current, candidate, deps } = setup();
    await applyTrendMediaBackfill([candidate], deps);
    const rerun = planTrendMediaBackfill([row({ thumbnail_url: current.url, submitted_url: current.url })]);
    let optimizerCalls = 0;
    const [outcome] = await applyTrendMediaBackfill(rerun.candidates, {
      ...deps,
      optimizeImage: async () => {
        optimizerCalls += 1;
        return webp(800, 32);
      },
    });
    expect(outcome).toMatchObject({ status: "kept", reason: "already_optimized" });
    expect(optimizerCalls).toBe(0);
    expect(storage.puts).toHaveLength(1);
  });

  test("a WebP still at most 1920px wide is kept; a wider one is re-encoded", async () => {
    const { storage, candidate, deps } = setup();
    const webpCandidate = { ...candidate, mime: "image/webp" };
    let optimizerCalls = 0;
    const counting = {
      ...deps,
      apply: false,
      optimizeImage: async () => {
        optimizerCalls += 1;
        return webp(1920, 32);
      },
    };
    storage.files.set(candidate.key, webp(1920, 400));
    const [kept] = await applyTrendMediaBackfill([webpCandidate], counting);
    expect(kept).toMatchObject({ status: "kept", reason: "already_optimized" });
    expect(optimizerCalls).toBe(0);
    storage.files.set(candidate.key, webp(1921, 400));
    const [wide] = await applyTrendMediaBackfill([webpCandidate], counting);
    expect(wide).toMatchObject({ status: "would_optimize" });
    expect(optimizerCalls).toBe(1);
  });

  test("an already-optimized clip and a missing source are reported, never written", async () => {
    const storage = new FakeStorage();
    storage.files.set(`gallery/trends/${ITEM}/${CLIP}.mov`, MP4_BYTES);
    const { pool, queries } = fakePool({ url: mov });
    const plan = planTrendMediaBackfill([
      row({ motion_url: mov, thumbnail_url: `/trends/${ITEM}/uploads/${MEDIA}.jpg` }),
    ]);
    const outcomes = await applyTrendMediaBackfill(plan.candidates, {
      pool,
      storage,
      apply: true,
      optimizeVideo: async () => ({ kind: "kept", reason: "already_optimized" }),
    });
    expect(outcomes.map((o) => [o.status, o.reason])).toEqual([
      ["failed", "source_missing"],
      ["kept", "already_optimized"],
    ]);
    expect(storage.puts).toEqual([]);
    expect(queries).toEqual([]);
  });

  test("a converted clip that fails verification is removed and reported as failed", async () => {
    const storage = new FakeStorage();
    storage.files.set(`gallery/trends/${ITEM}/${CLIP}.mov`, MP4_BYTES);
    const { pool, queries } = fakePool({ url: mov });
    const plan = planTrendMediaBackfill([row({ motion_url: mov })]);
    const [outcome] = await applyTrendMediaBackfill(plan.candidates, {
      pool,
      storage,
      apply: true,
      optimizeVideo: async () => ({ kind: "optimized", bytes: new Uint8Array(PNG_BYTES), reason: "compatibility" }),
    });
    expect(outcome?.status).toBe("failed");
    expect(storage.deletes).toEqual(storage.puts);
    expect(queries.some((q) => q.startsWith("UPDATE"))).toBe(false);
  });
});

/**
 * Fake pool over one gallery_items row: the SELECT reads it, the column CAS and
 * the poster CAS apply their guards to it. `beforeUpdate` simulates an author
 * edit landing between the optimizer's read and its write.
 */
function rowPool(state: TrendMediaRow | null, beforeUpdate: (sql: string) => void = () => undefined) {
  const queries: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    queries.push(sql);
    if (sql.startsWith("SELECT")) return { rows: state ? [{ ...state }] : [], rowCount: state ? 1 : 0 };
    if (!sql.startsWith("UPDATE gallery_items") || !state) return { rows: [], rowCount: 0 };
    beforeUpdate(sql);
    if (sql.includes("thumbnail_url IS NULL")) {
      if (state.thumbnail_url !== null) return { rows: [], rowCount: 0 };
      state.thumbnail_url = String(params[1]);
      return { rows: [{ id: state.id }], rowCount: 1 };
    }
    const columns = [...sql.matchAll(/(\w+) = \$3/g)].map((m) => m[1] as keyof TrendMediaRow);
    if (!columns.every((column) => state[column] === params[1])) return { rows: [], rowCount: 0 };
    for (const column of columns) state[column] = String(params[2]);
    return { rows: [{ id: state.id }], rowCount: 1 };
  };
  const client = { query, release() {} };
  return { pool: { connect: async () => client, query } as unknown as PgPool, queries };
}

describe("optimizeTrendMediaColumn", () => {
  const pngKey = `gallery/trends/${ITEM}/${MEDIA}.png`;
  const movKey = `gallery/trends/${ITEM}/${CLIP}.mov`;
  const POSTER = webp(1280, 48);

  function deps(storage: FakeStorage, pool: PgPool, overrides: Partial<TrendMediaOptimizeDeps> = {}) {
    const calls = { image: 0, video: 0, poster: [] as Array<{ bytes: Uint8Array; mime: string }> };
    const value: TrendMediaOptimizeDeps = {
      pool,
      storage,
      optimizeImage: async () => {
        calls.image += 1;
        return webp(1280, 64);
      },
      optimizeVideo: async () => {
        calls.video += 1;
        return { kind: "optimized", bytes: new Uint8Array(MP4_BYTES), reason: "compatibility" };
      },
      extractPoster: async (bytes, mime) => {
        calls.poster.push({ bytes, mime });
        return POSTER;
      },
      ...overrides,
    };
    return { value, calls };
  }

  test("optimizes a still, moves every column sharing it, keeps the original, adds no poster", async () => {
    const storage = new FakeStorage();
    storage.files.set(pngKey, PNG_BYTES);
    const state = row({ thumbnail_url: png, submitted_url: png });
    const { pool } = rowPool(state);
    const { value, calls } = deps(storage, pool);
    const result = await optimizeTrendMediaColumn(value, { itemId: ITEM, column: "submitted_url", sourceUrl: png });
    expect(result.outcome).toBe("optimized");
    expect(result.newUrl).toMatch(new RegExp(`^/trends/${ITEM}/uploads/[0-9a-f-]{36}\\.webp$`));
    expect(result.posterUrl).toBeUndefined();
    expect(state).toMatchObject({ thumbnail_url: result.newUrl, submitted_url: result.newUrl });
    expect(storage.files.has(pngKey)).toBe(true);
    expect(storage.deletes).toEqual([]);
    expect(calls.poster).toEqual([]);
  });

  test("a narrow WebP still is already optimized and nothing is written", async () => {
    const storage = new FakeStorage();
    const narrow = `/trends/${ITEM}/uploads/${MEDIA}.webp`;
    storage.files.set(`gallery/trends/${ITEM}/${MEDIA}.webp`, webp(1200, 400));
    const { pool, queries } = rowPool(row({ thumbnail_url: narrow }));
    const { value, calls } = deps(storage, pool);
    const result = await optimizeTrendMediaColumn(value, { itemId: ITEM, column: "thumbnail_url", sourceUrl: narrow });
    expect(result).toEqual({ outcome: "already_optimized" });
    expect(calls.image).toBe(0);
    expect(storage.puts).toEqual([]);
    expect(queries.some((q) => q.startsWith("UPDATE"))).toBe(false);
  });

  test("a column that no longer holds the source URL, or a deleted trend, is skipped unread", async () => {
    const storage = new FakeStorage();
    const replaced = `/trends/${ITEM}/uploads/${CLIP}.png`;
    const { pool } = rowPool(row({ thumbnail_url: replaced }));
    const { value, calls } = deps(storage, pool);
    expect(await optimizeTrendMediaColumn(value, { itemId: ITEM, column: "thumbnail_url", sourceUrl: png })).toEqual({
      outcome: "skipped_changed",
    });
    const gone = deps(storage, rowPool(null).pool).value;
    expect(await optimizeTrendMediaColumn(gone, { itemId: ITEM, column: "thumbnail_url", sourceUrl: png })).toEqual({
      outcome: "skipped_changed",
    });
    expect(calls.image).toBe(0);
    expect(storage.puts).toEqual([]);
  });

  test("an author replace between read and swap wins: skipped_changed and only the new key is removed", async () => {
    const storage = new FakeStorage();
    storage.files.set(pngKey, PNG_BYTES);
    const authorUrl = `/trends/${ITEM}/uploads/${CLIP}.jpg`;
    const state = row({ thumbnail_url: png });
    const { pool } = rowPool(state, () => {
      state.thumbnail_url = authorUrl;
    });
    const { value } = deps(storage, pool);
    const result = await optimizeTrendMediaColumn(value, { itemId: ITEM, column: "thumbnail_url", sourceUrl: png });
    expect(result).toEqual({ outcome: "skipped_changed" });
    expect(state.thumbnail_url).toBe(authorUrl);
    expect(storage.puts).toHaveLength(1);
    expect(storage.deletes).toEqual(storage.puts);
    expect(storage.files.has(pngKey)).toBe(true);
  });

  test("GIFs, animated stills, and link submissions are unsupported", async () => {
    const storage = new FakeStorage();
    const gif = `/trends/${ITEM}/uploads/${MEDIA}.gif`;
    const apng = new Uint8Array([...PNG_BYTES.subarray(0, 8), 0, 0, 0, 8, ...ascii("acTL"), ...new Array(12).fill(0)]);
    storage.files.set(pngKey, apng);
    const link = "https://example.com/site";
    const cases: Array<[TrendMediaRow, "thumbnail_url" | "submitted_url", string]> = [
      [row({ thumbnail_url: gif }), "thumbnail_url", gif],
      [row({ thumbnail_url: png }), "thumbnail_url", png],
      [row({ submitted_url: link }), "submitted_url", link],
    ];
    for (const [state, column, sourceUrl] of cases) {
      const { value, calls } = deps(storage, rowPool(state).pool);
      expect(await optimizeTrendMediaColumn(value, { itemId: ITEM, column, sourceUrl })).toEqual({
        outcome: "skipped_unsupported",
      });
      expect(calls.image).toBe(0);
    }
    expect(storage.puts).toEqual([]);
  });

  test("a video-only trend gets its clip optimized and a poster from the optimized clip", async () => {
    const storage = new FakeStorage();
    storage.files.set(movKey, MP4_BYTES);
    const state = row({ submitted_url: mov, motion_url: mov });
    const { value, calls } = deps(storage, rowPool(state).pool);
    const result = await optimizeTrendMediaColumn(value, { itemId: ITEM, column: "motion_url", sourceUrl: mov });
    expect(result.outcome).toBe("optimized");
    expect(result.newUrl).toMatch(/\.mp4$/);
    expect(result.posterUrl).toMatch(new RegExp(`^/trends/${ITEM}/uploads/[0-9a-f-]{36}\\.webp$`));
    expect(state).toEqual({
      id: ITEM,
      thumbnail_url: result.posterUrl ?? "",
      submitted_url: result.newUrl ?? "",
      motion_url: result.newUrl ?? "",
    });
    expect(calls.poster.map((c) => c.mime)).toEqual(["video/mp4"]);
    expect(storage.files.has(movKey)).toBe(true);
    expect(storage.puts).toHaveLength(2);
  });

  test("a shutdown after the clip swap still lets the poster finish", async () => {
    // Once the swap commits, a rerun sees the column changed and never makes a
    // poster, so the poster step must not be cut short by the shutdown signal.
    const storage = new FakeStorage();
    storage.files.set(movKey, MP4_BYTES);
    const state = row({ submitted_url: mov, motion_url: mov });
    const shutdown = new AbortController();
    const posterSignals: Array<AbortSignal | undefined> = [];
    const { value } = deps(storage, rowPool(state).pool, {
      optimizeVideo: async () => {
        shutdown.abort();
        return { kind: "optimized", bytes: new Uint8Array(MP4_BYTES), reason: "compatibility" };
      },
      extractPoster: async (_bytes, _mime, options) => {
        posterSignals.push(options?.signal);
        return options?.signal?.aborted ? null : POSTER;
      },
    });
    const result = await optimizeTrendMediaColumn(value, {
      itemId: ITEM,
      column: "motion_url",
      sourceUrl: mov,
      signal: shutdown.signal,
    });
    expect(result.outcome).toBe("optimized");
    expect(posterSignals).toEqual([undefined]);
    expect(result.posterUrl).toMatch(/\.webp$/);
    expect(state.thumbnail_url).toBe(result.posterUrl ?? "missing");
  });

  test("an already-optimized clip still gets a poster from its own bytes", async () => {
    const storage = new FakeStorage();
    storage.files.set(movKey, MP4_BYTES);
    const state = row({ motion_url: mov });
    const { value, calls } = deps(storage, rowPool(state).pool, {
      optimizeVideo: async () => ({ kind: "kept", reason: "already_optimized" }),
    });
    const result = await optimizeTrendMediaColumn(value, { itemId: ITEM, column: "motion_url", sourceUrl: mov });
    expect(result.outcome).toBe("already_optimized");
    expect(state.thumbnail_url).toBe(result.posterUrl ?? "missing");
    expect(calls.poster.map((c) => c.mime)).toEqual(["video/quicktime"]);
  });

  test("a trend that already has a still never gets a poster", async () => {
    const storage = new FakeStorage();
    storage.files.set(movKey, MP4_BYTES);
    const still = `/trends/${ITEM}/uploads/${MEDIA}.webp`;
    const state = row({ thumbnail_url: still, motion_url: mov });
    const { value, calls } = deps(storage, rowPool(state).pool);
    const result = await optimizeTrendMediaColumn(value, { itemId: ITEM, column: "motion_url", sourceUrl: mov });
    expect(result.posterUrl).toBeUndefined();
    expect(state.thumbnail_url).toBe(still);
    expect(calls.poster).toEqual([]);
  });

  test("an author cover set while the poster was made wins, and the poster file is removed", async () => {
    const storage = new FakeStorage();
    storage.files.set(movKey, MP4_BYTES);
    const authorStill = `/trends/${ITEM}/uploads/${MEDIA}.jpg`;
    const state = row({ motion_url: mov });
    const { pool } = rowPool(state, (sql) => {
      if (sql.includes("thumbnail_url IS NULL")) state.thumbnail_url = authorStill;
    });
    const { value } = deps(storage, pool);
    const result = await optimizeTrendMediaColumn(value, { itemId: ITEM, column: "motion_url", sourceUrl: mov });
    expect(result.outcome).toBe("optimized");
    expect(result.posterUrl).toBeUndefined();
    expect(state.thumbnail_url).toBe(authorStill);
    const posterKey = storage.puts.find((key) => key.endsWith(".webp"));
    expect(storage.deletes).toEqual([posterKey ?? "missing"]);
  });

  test("no extractable frame leaves the trend without a still and the clip swap stands", async () => {
    const storage = new FakeStorage();
    storage.files.set(movKey, MP4_BYTES);
    const state = row({ motion_url: mov });
    const { value } = deps(storage, rowPool(state).pool, { extractPoster: async () => null });
    const result = await optimizeTrendMediaColumn(value, { itemId: ITEM, column: "motion_url", sourceUrl: mov });
    expect(result.outcome).toBe("optimized");
    expect(result.posterUrl).toBeUndefined();
    expect(state.thumbnail_url).toBeNull();
    expect(state.motion_url).toBe(result.newUrl ?? "missing");
  });

  test("a missing source is terminal: unsupported, never retried, row untouched", async () => {
    const storage = new FakeStorage();
    const state = row({ motion_url: mov });
    const { value, calls } = deps(storage, rowPool(state).pool);
    expect(await optimizeTrendMediaColumn(value, { itemId: ITEM, column: "motion_url", sourceUrl: mov })).toEqual({
      outcome: "skipped_unsupported",
    });
    expect(calls.video).toBe(0);
    expect(state.motion_url).toBe(mov);
    expect(storage.puts).toEqual([]);
  });

  test("a clip over the probe limits is unsupported and gets no poster", async () => {
    const storage = new FakeStorage();
    storage.files.set(movKey, MP4_BYTES);
    const state = row({ motion_url: mov });
    const { value, calls } = deps(storage, rowPool(state).pool, {
      optimizeVideo: async () => ({ kind: "kept", reason: "exceeds_limits" }),
    });
    expect(await optimizeTrendMediaColumn(value, { itemId: ITEM, column: "motion_url", sourceUrl: mov })).toEqual({
      outcome: "skipped_unsupported",
    });
    expect(calls.poster).toEqual([]);
    expect(state).toMatchObject({ motion_url: mov, thumbnail_url: null });
  });

  test("a retryable failure throws and leaves the row alone", async () => {
    const storage = new FakeStorage();
    const state = row({ motion_url: mov });
    storage.files.set(movKey, MP4_BYTES);
    const failing = deps(storage, rowPool(state).pool, {
      optimizeVideo: async () => ({ kind: "failed", reason: "timeout" }),
    }).value;
    await expect(
      optimizeTrendMediaColumn(failing, { itemId: ITEM, column: "motion_url", sourceUrl: mov }),
    ).rejects.toThrow("timeout");
    expect(state.motion_url).toBe(mov);
    expect(storage.puts).toEqual([]);
  });
});

const databaseUrl = process.env.DATABASE_URL;
if (process.env.REQUIRE_DB === "1" && !databaseUrl) throw new Error("DATABASE_URL is required");
const DB_REACHABLE = databaseUrl ? await isDbReachable() : false;

describe.skipIf(!DB_REACHABLE)("trend media backfill against gallery_items", () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  // The backfill's own BEGIN/COMMIT become savepoints inside one outer transaction that is rolled back.
  const tx = {
    query: (sql: string, params?: unknown[]) =>
      client.query(
        sql === "BEGIN"
          ? "SAVEPOINT backfill"
          : sql === "COMMIT"
            ? "RELEASE SAVEPOINT backfill"
            : sql === "ROLLBACK"
              ? "ROLLBACK TO SAVEPOINT backfill"
              : sql,
        params,
      ),
    release() {},
  };
  const pool = { connect: async () => tx, query: tx.query } as unknown as PgPool;

  beforeAll(async () => {
    await client.connect();
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO gallery_items (id, title, category, thumbnail_url, submitted_url, motion_url)
       VALUES ($1, 'Backfill fixture', 'landing-page', $2, $2, $3)`,
      [ITEM, png, mov],
    );
  });
  afterAll(async () => {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.end();
  });

  test("selects the row, swaps the shared still, and leaves the motion column untouched", async () => {
    const selected = await client.query(TREND_MEDIA_BACKFILL_SELECT_SQL, [ITEM, 10]);
    const plan = planTrendMediaBackfill(selected.rows);
    expect(plan.candidates.map((c) => c.url)).toEqual([png, mov]);
    const storage = new FakeStorage();
    storage.files.set(`gallery/trends/${ITEM}/${MEDIA}.png`, PNG_BYTES);
    const [still] = plan.candidates;
    const [outcome] = await applyTrendMediaBackfill(still ? [still] : [], {
      pool,
      storage,
      apply: true,
      optimizeImage: async () => webp(1280, 64),
    });
    expect(outcome?.status).toBe("optimized");
    const after = await client.query(
      "SELECT thumbnail_url, submitted_url, motion_url FROM gallery_items WHERE id = $1",
      [ITEM],
    );
    expect(after.rows[0]).toEqual({ thumbnail_url: outcome?.newUrl, submitted_url: outcome?.newUrl, motion_url: mov });

    // Replaying the stale candidate is a CAS miss: the row no longer holds the old URL.
    const [stale] = await applyTrendMediaBackfill(still ? [still] : [], {
      pool,
      storage,
      apply: true,
      optimizeImage: async () => webp(1280, 64),
    });
    expect(stale?.status).toBe("cas_miss");
  });

  test("a video-only trend gets its clip and a poster swapped in, and a later author cover is never overwritten", async () => {
    const otherMov = `/trends/${OTHER}/uploads/${CLIP}.mov`;
    await client.query(
      `INSERT INTO gallery_items (id, title, category, submitted_url, motion_url)
       VALUES ($1, 'Video-only fixture', 'landing-page', $2, $2)`,
      [OTHER, otherMov],
    );
    const storage = new FakeStorage();
    storage.files.set(`gallery/trends/${OTHER}/${CLIP}.mov`, MP4_BYTES);
    const optimizeDeps: TrendMediaOptimizeDeps = {
      pool,
      storage,
      optimizeVideo: async () => ({ kind: "optimized", bytes: new Uint8Array(MP4_BYTES), reason: "smaller" }),
      extractPoster: async () => webp(1280, 48),
    };
    const result = await optimizeTrendMediaColumn(optimizeDeps, {
      itemId: OTHER,
      column: "motion_url",
      sourceUrl: otherMov,
    });
    expect(result.outcome).toBe("optimized");
    const after = await client.query(
      "SELECT thumbnail_url, submitted_url, motion_url FROM gallery_items WHERE id = $1",
      [OTHER],
    );
    expect(after.rows[0]).toEqual({
      thumbnail_url: result.posterUrl,
      submitted_url: result.newUrl,
      motion_url: result.newUrl,
    });
    // The poster is flagged as generated, and the swapped-out clip is queued for deletion after 24 h.
    const flagged = await client.query("SELECT thumbnail_auto_poster FROM gallery_items WHERE id = $1", [OTHER]);
    expect(flagged.rows[0]?.thumbnail_auto_poster).toBe(true);
    const retired = await client.query<{ hours: number }>(
      `SELECT EXTRACT(EPOCH FROM next_attempt_at - NOW()) / 3600 AS hours
         FROM video_storage_cleanup_jobs WHERE storage_path = $1`,
      [`gallery/trends/${OTHER}/${CLIP}.mov`],
    );
    expect(Number(retired.rows[0]?.hours)).toBeGreaterThan(23.9);
    expect(Number(retired.rows[0]?.hours)).toBeLessThanOrEqual(24);

    // The author sets a cover; a rerun on the new clip must not replace it with a poster.
    const authorStill = `/trends/${OTHER}/uploads/${MEDIA}.jpg`;
    await client.query("UPDATE gallery_items SET thumbnail_url = $2 WHERE id = $1", [OTHER, authorStill]);
    storage.files.set(`gallery/trends/${OTHER}/${(result.newUrl ?? "").split("/").at(-1)}`, MP4_BYTES);
    const rerun = await optimizeTrendMediaColumn(
      { ...optimizeDeps, optimizeVideo: async () => ({ kind: "kept", reason: "already_optimized" }) },
      { itemId: OTHER, column: "motion_url", sourceUrl: result.newUrl ?? "" },
    );
    expect(rerun).toEqual({ outcome: "already_optimized" });
    const final = await client.query("SELECT thumbnail_url FROM gallery_items WHERE id = $1", [OTHER]);
    expect(final.rows[0]?.thumbnail_url).toBe(authorStill);
  });
});
