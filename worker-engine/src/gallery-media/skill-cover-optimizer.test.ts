import { describe, expect, test } from "bun:test";
import { MemoryGalleryStorage } from "@/__tests__/memory-gallery-storage.ts";
import type { PgPool } from "@/db/pool.ts";
import { GALLERY_ORIGINAL_RETENTION_SECONDS } from "./backfill.ts";
import { optimizeSkillCover } from "./skill-cover-optimizer.ts";

const SKILL_ID = "11111111-1111-4111-8111-111111111111";
const SOURCE_MEDIA = "22222222-2222-4222-8222-222222222222";
const SOURCE_URL = `/skills/${SKILL_ID}/cover/${SOURCE_MEDIA}.mov`;
const SOURCE_KEY = `gallery/skills/${SKILL_ID}/${SOURCE_MEDIA}.mov`;
const OLD_POSTER = `/skills/${SKILL_ID}/cover/33333333-3333-4333-8333-333333333333.webp`;
const MOV_BYTES = new Uint8Array([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, 9, 9, 9, 9, 9, 9]);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const MP4_BYTES = new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 1, 2]);
const WEBP_BYTES = new Uint8Array([
  ...new TextEncoder().encode("RIFF"),
  4,
  0,
  0,
  0,
  ...new TextEncoder().encode("WEBP"),
]);

function memoryStorage(): MemoryGalleryStorage {
  const storage = new MemoryGalleryStorage();
  storage.objects.set(SOURCE_KEY, MOV_BYTES);
  return storage;
}

/** One skill row; `onLock` runs when the swap locks the row, standing in for a concurrent author edit. */
function memoryPool(row: { cover_url: string | null; cover_poster_url: string | null }, onLock = () => {}) {
  const cleanups: Array<{ keys: unknown; delay: unknown }> = [];
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("SELECT cover_url FROM skills")) return { rows: [{ cover_url: row.cover_url }], rowCount: 1 };
    if (sql.includes("FOR UPDATE")) {
      onLock();
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE skills SET cover_url")) {
      row.cover_url = params[1] as string;
      row.cover_poster_url = params[2] as string | null;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO video_storage_cleanup_jobs")) {
      cleanups.push({ keys: params[0], delay: params[1] });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  const pool = { query, connect: async () => ({ query, release: () => undefined }) };
  return { pool: pool as unknown as PgPool, cleanups, row };
}

const noPoster = async () => null;
const poster = async () => Uint8Array.from(WEBP_BYTES);

describe("skill video cover optimizer", () => {
  test("swaps in the web copy and a poster together, retiring the old poster now and the original later", async () => {
    const { pool, cleanups, row } = memoryPool({ cover_url: SOURCE_URL, cover_poster_url: OLD_POSTER });
    const storage = memoryStorage();
    const seen: string[] = [];
    const result = await optimizeSkillCover(
      {
        pool,
        storage,
        optimizeVideo: async (bytes, mime) => {
          seen.push(`${mime}:${bytes.byteLength}`);
          return { kind: "optimized", bytes: Uint8Array.from(MP4_BYTES), reason: "compatibility" };
        },
        extractPoster: async (_bytes, mime) => {
          seen.push(`poster:${mime}`);
          return Uint8Array.from(WEBP_BYTES);
        },
      },
      { skillId: SKILL_ID, sourceUrl: SOURCE_URL },
    );
    expect(seen).toEqual([`video/quicktime:${MOV_BYTES.byteLength}`, "poster:video/mp4"]);
    expect(result.outcome).toBe("optimized");
    expect(result.newUrl).toMatch(new RegExp(`^/skills/${SKILL_ID}/cover/[0-9a-f-]{36}\\.mp4$`));
    expect(result.posterUrl).toMatch(new RegExp(`^/skills/${SKILL_ID}/cover/[0-9a-f-]{36}\\.webp$`));
    expect(row).toEqual({ cover_url: String(result.newUrl), cover_poster_url: String(result.posterUrl) });
    expect(cleanups).toEqual([
      { keys: [SOURCE_KEY], delay: GALLERY_ORIGINAL_RETENTION_SECONDS },
      { keys: [`gallery/skills/${SKILL_ID}/33333333-3333-4333-8333-333333333333.webp`], delay: 0 },
    ]);
    expect(storage.objects.size).toBe(3);
  });

  test("a clip that is already web-ready keeps its URL and only gains a poster", async () => {
    const { pool, cleanups, row } = memoryPool({ cover_url: SOURCE_URL, cover_poster_url: null });
    const result = await optimizeSkillCover(
      {
        pool,
        storage: memoryStorage(),
        optimizeVideo: async () => ({ kind: "kept", reason: "already_optimized" }),
        extractPoster: poster,
      },
      { skillId: SKILL_ID, sourceUrl: SOURCE_URL },
    );
    expect(result.outcome).toBe("already_optimized");
    expect(row.cover_url).toBe(SOURCE_URL);
    expect(row.cover_poster_url).toBe(String(result.posterUrl));
    expect(cleanups).toEqual([]);
  });

  test("skips a cover the author already replaced without reading or encoding it", async () => {
    const { pool } = memoryPool({ cover_url: `/skills/${SKILL_ID}/cover/${SOURCE_MEDIA}.mp4`, cover_poster_url: null });
    const result = await optimizeSkillCover(
      {
        pool,
        storage: memoryStorage(),
        optimizeVideo: async () => {
          throw new Error("must not encode");
        },
      },
      { skillId: SKILL_ID, sourceUrl: SOURCE_URL },
    );
    expect(result).toEqual({ outcome: "skipped_changed" });
  });

  test("a cover replaced during the encode wins, and the new files are removed", async () => {
    const state = { cover_url: SOURCE_URL as string | null, cover_poster_url: null as string | null };
    const { pool, cleanups } = memoryPool(state, () => {
      state.cover_url = `/skills/${SKILL_ID}/cover/44444444-4444-4444-8444-444444444444.png`;
    });
    const storage = memoryStorage();
    const result = await optimizeSkillCover(
      {
        pool,
        storage,
        optimizeVideo: async () => ({ kind: "optimized", bytes: Uint8Array.from(MP4_BYTES), reason: "smaller" }),
        extractPoster: poster,
      },
      { skillId: SKILL_ID, sourceUrl: SOURCE_URL },
    );
    expect(result).toEqual({ outcome: "skipped_changed" });
    expect([...storage.objects.keys()]).toEqual([SOURCE_KEY]);
    expect(storage.deleted).toHaveLength(2);
    expect(cleanups).toEqual([]);
  });

  test("a shutdown during the poster releases the job instead of swapping without a poster", async () => {
    const { pool, row } = memoryPool({ cover_url: SOURCE_URL, cover_poster_url: null });
    const controller = new AbortController();
    await expect(
      optimizeSkillCover(
        {
          pool,
          storage: memoryStorage(),
          optimizeVideo: async () => ({ kind: "optimized", bytes: Uint8Array.from(MP4_BYTES), reason: "smaller" }),
          extractPoster: async () => {
            controller.abort();
            return null;
          },
        },
        { skillId: SKILL_ID, sourceUrl: SOURCE_URL, signal: controller.signal },
      ),
    ).rejects.toThrow();
    expect(row.cover_url).toBe(SOURCE_URL);
  });

  test("an encoder failure throws so the queue retries it", async () => {
    const { pool } = memoryPool({ cover_url: SOURCE_URL, cover_poster_url: null });
    await expect(
      optimizeSkillCover(
        {
          pool,
          storage: memoryStorage(),
          optimizeVideo: async () => ({ kind: "failed", reason: "timeout" }),
          extractPoster: noPoster,
        },
        { skillId: SKILL_ID, sourceUrl: SOURCE_URL },
      ),
    ).rejects.toThrow("skill cover optimization failed: timeout");
  });

  test("a queued still is swapped for its WebP under the same compare-and-swap, original retired later", async () => {
    const png = `/skills/${SKILL_ID}/cover/${SOURCE_MEDIA}.png`;
    const { pool, cleanups, row } = memoryPool({ cover_url: png, cover_poster_url: null });
    const storage = memoryStorage();
    storage.objects.set(`gallery/skills/${SKILL_ID}/${SOURCE_MEDIA}.png`, PNG_BYTES);
    const seen: string[] = [];
    const result = await optimizeSkillCover(
      {
        pool,
        storage,
        optimizeImage: async (_bytes, mime) => {
          seen.push(mime);
          return Uint8Array.from(WEBP_BYTES);
        },
        optimizeVideo: async () => {
          throw new Error("a still must not reach the video encoder");
        },
      },
      { skillId: SKILL_ID, sourceUrl: png },
    );
    expect(seen).toEqual(["image/png"]);
    expect(result.outcome).toBe("optimized");
    expect(result.newUrl).toMatch(new RegExp(`^/skills/${SKILL_ID}/cover/[0-9a-f-]{36}\\.webp$`));
    expect(result.posterUrl).toBeUndefined();
    expect(row).toEqual({ cover_url: String(result.newUrl), cover_poster_url: null });
    expect(cleanups).toEqual([
      { keys: [`gallery/skills/${SKILL_ID}/${SOURCE_MEDIA}.png`], delay: GALLERY_ORIGINAL_RETENTION_SECONDS },
    ]);
  });

  test("a still the encoder cannot shrink keeps its URL and leaves no new file", async () => {
    const png = `/skills/${SKILL_ID}/cover/${SOURCE_MEDIA}.png`;
    const { pool, cleanups, row } = memoryPool({ cover_url: png, cover_poster_url: null });
    const storage = memoryStorage();
    storage.objects.set(`gallery/skills/${SKILL_ID}/${SOURCE_MEDIA}.png`, PNG_BYTES);
    const result = await optimizeSkillCover(
      { pool, storage, optimizeImage: async () => null },
      { skillId: SKILL_ID, sourceUrl: png },
    );
    expect(result).toEqual({ outcome: "already_optimized" });
    expect(row).toEqual({ cover_url: png, cover_poster_url: null });
    expect(storage.objects.size).toBe(2);
    expect(cleanups).toEqual([]);
  });

  test("a GIF still is never re-encoded, so its animation survives", async () => {
    const gif = `/skills/${SKILL_ID}/cover/${SOURCE_MEDIA}.gif`;
    const { pool } = memoryPool({ cover_url: gif, cover_poster_url: null });
    const storage = memoryStorage();
    storage.objects.set(`gallery/skills/${SKILL_ID}/${SOURCE_MEDIA}.gif`, new TextEncoder().encode("GIF89a......"));
    const result = await optimizeSkillCover(
      {
        pool,
        storage,
        optimizeImage: async () => {
          throw new Error("must not encode a GIF");
        },
      },
      { skillId: SKILL_ID, sourceUrl: gif },
    );
    expect(result).toEqual({ outcome: "skipped_unsupported" });
  });

  test.each([
    `/skills/${SKILL_ID}/cover/${SOURCE_MEDIA}.svg`,
    `/skills/55555555-5555-4555-8555-555555555555/cover/${SOURCE_MEDIA}.mov`,
  ])("never optimizes an unparseable cover or another skill's file: %p", async (url) => {
    const { pool } = memoryPool({ cover_url: url, cover_poster_url: null });
    const result = await optimizeSkillCover(
      { pool, storage: memoryStorage(), extractPoster: noPoster },
      { skillId: SKILL_ID, sourceUrl: url },
    );
    expect(result).toEqual({ outcome: "skipped_unsupported" });
  });
});
