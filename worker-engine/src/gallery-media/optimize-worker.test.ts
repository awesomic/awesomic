import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import {
  createGalleryMediaOptimizeWorker,
  GALLERY_MEDIA_OPTIMIZE_MAX_ATTEMPTS,
  type GalleryMediaOptimizeProcessor,
  runNextGalleryMediaOptimization,
} from "./optimize-worker.ts";

const ITEM_ID = "33333333-3333-4333-8333-333333333333";
const SOURCE_URL = `/trends/${ITEM_ID}/uploads/44444444-4444-4444-8444-444444444444.mov`;

const SKILL_ID = "55555555-5555-4555-8555-555555555555";
const COVER_URL = `/skills/${SKILL_ID}/cover/66666666-6666-4666-8666-666666666666.mov`;

/** Answers the claim with one job (or none) and records every settle. */
function fakePool(
  job: {
    attempts: number;
    owner?: { gallery_item_id: string | null; skill_id: string | null; media_column: string };
  } | null,
  settleRowCount = 1,
) {
  const settles: unknown[][] = [];
  let claims = 0;
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes("last_error = 'lease_expired'")) return { rows: [], rowCount: 0 };
      if (sql.includes("FOR UPDATE SKIP LOCKED")) {
        claims += 1;
        const rows =
          job && claims === 1
            ? [
                {
                  id: "job-1",
                  gallery_item_id: ITEM_ID,
                  skill_id: null,
                  media_column: "submitted_url",
                  ...job.owner,
                  source_url: job.owner?.skill_id ? COVER_URL : SOURCE_URL,
                  attempts: job.attempts,
                },
              ]
            : [];
        return { rows, rowCount: rows.length };
      }
      // The real processor re-reads the row; here the author already replaced the file.
      if (sql.startsWith("SELECT cover_url FROM skills")) {
        return { rows: [{ cover_url: "/skills/newer.mp4" }] };
      }
      if (sql.startsWith("SELECT id, thumbnail_url, submitted_url, motion_url FROM gallery_items")) {
        return { rows: [{ id: ITEM_ID, thumbnail_url: null, submitted_url: "/trends/newer.mp4", motion_url: null }] };
      }
      if (sql.includes("SET status = $3")) {
        settles.push(params);
        return { rows: [], rowCount: settleRowCount };
      }
      if (sql.includes("attempts = attempts - 1")) {
        settles.push(["released", ...params]);
        return { rows: [], rowCount: settleRowCount };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  return { pool: pool as unknown as PgPool, settles };
}

describe("gallery media optimize worker", () => {
  test("is idle when nothing is queued and never calls the processor", async () => {
    const { pool, settles } = fakePool(null);
    let called = false;
    const result = await runNextGalleryMediaOptimization({
      pool,
      processJob: async () => {
        called = true;
        return { outcome: "optimized" };
      },
    });
    expect(result).toBe("idle");
    expect(called).toBe(false);
    expect(settles).toEqual([]);
  });

  test.each([
    { outcome: "optimized", status: "done" },
    { outcome: "already_optimized", status: "done" },
    { outcome: "skipped_changed", status: "skipped" },
    { outcome: "skipped_unsupported", status: "skipped" },
  ] as const)("records $outcome as $status for exactly the claimed file", async ({ outcome, status }) => {
    const { pool, settles } = fakePool({ attempts: 1 });
    const seen: unknown[] = [];
    const result = await runNextGalleryMediaOptimization({
      pool,
      processJob: async (input) => {
        seen.push(input);
        return { outcome };
      },
    });
    expect(seen).toEqual([
      {
        itemId: ITEM_ID,
        skillId: null,
        column: "submitted_url",
        sourceUrl: SOURCE_URL,
        signal: expect.any(AbortSignal),
      },
    ]);
    expect(result).toBe(status);
    // Settles are fenced to this claim's attempt number.
    expect(settles).toEqual([["job-1", 1, status, null]]);
  });

  test("puts a failed job back for another try, then fails it with a bounded error on the last attempt", async () => {
    const longError = "x".repeat(2_000);
    const failing: GalleryMediaOptimizeProcessor = async () => {
      throw new Error(longError);
    };

    const early = fakePool({ attempts: 1 });
    expect(await runNextGalleryMediaOptimization({ pool: early.pool, processJob: failing })).toBe("retry");
    expect(early.settles[0]?.slice(0, 3)).toEqual(["job-1", 1, "pending"]);

    const last = fakePool({ attempts: GALLERY_MEDIA_OPTIMIZE_MAX_ATTEMPTS });
    expect(await runNextGalleryMediaOptimization({ pool: last.pool, processJob: failing })).toBe("failed");
    expect(last.settles[0]?.[2]).toBe("failed");
    expect(String(last.settles[0]?.[3])).toHaveLength(500);
  });

  test("stop() kills the in-flight job and puts it back without spending the attempt", async () => {
    const { pool, settles } = fakePool({ attempts: 2 });
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const worker = createGalleryMediaOptimizeWorker({
      pool,
      // Stands in for a 5 minute encode that only ends when its signal kills it.
      processJob: ({ signal }) =>
        new Promise((_, reject) => {
          started();
          signal.addEventListener("abort", () => reject(new Error("trend media optimization failed: aborted")));
        }),
    });
    const tick = worker.tick();
    await running;
    const stopStarted = Date.now();
    await worker.stop();
    await tick;
    expect(Date.now() - stopStarted).toBeLessThan(1_000);
    expect(settles).toEqual([["released", "job-1", 2]]);
  });

  test("reports a lost lease instead of overwriting a newer claim", async () => {
    const { pool } = fakePool({ attempts: 1 }, 0);
    expect(await runNextGalleryMediaOptimization({ pool, processJob: async () => ({ outcome: "optimized" }) })).toBe(
      "lost_lease",
    );
  });

  test("never overlaps ticks and swallows a database failure", async () => {
    const { pool } = fakePool({ attempts: 1 });
    let release: () => void = () => undefined;
    let calls = 0;
    const worker = createGalleryMediaOptimizeWorker({
      pool,
      processJob: async () => {
        calls += 1;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { outcome: "optimized" };
      },
    });
    const first = worker.tick();
    await Bun.sleep(5);
    await worker.tick();
    expect(calls).toBe(1);
    release();
    await first;

    const broken = {
      query: async () => {
        throw new Error("database unavailable");
      },
    } as unknown as PgPool;
    const brokenWorker = createGalleryMediaOptimizeWorker({
      pool: broken,
      processJob: async () => ({ outcome: "optimized" }),
    });
    await expect(brokenWorker.tick()).resolves.toBeUndefined();
    await brokenWorker.stop();
    await worker.stop();
  });

  test("defaults to the real one-column optimizer, which skips a file the author already replaced", async () => {
    const { pool, settles } = fakePool({ attempts: 1 });
    const storage = {
      put: async () => {
        throw new Error("must not write");
      },
      getStream: async () => {
        throw new Error("must not read");
      },
      head: async () => null,
      delete: async () => undefined,
    };
    const worker = createGalleryMediaOptimizeWorker({ pool, storage });
    await worker.tick();
    await worker.stop();
    expect(settles).toEqual([["job-1", 1, "skipped", null]]);
  });

  test("hands a skill cover job to the processor by its skill, and the default skips a replaced cover", async () => {
    const owner = { gallery_item_id: null, skill_id: SKILL_ID, media_column: "cover_url" };
    const seen: unknown[] = [];
    await runNextGalleryMediaOptimization({
      pool: fakePool({ attempts: 1, owner }).pool,
      processJob: async (input) => {
        seen.push(input);
        return { outcome: "optimized" };
      },
    });
    expect(seen).toEqual([
      { itemId: null, skillId: SKILL_ID, column: "cover_url", sourceUrl: COVER_URL, signal: expect.any(AbortSignal) },
    ]);

    const { pool, settles } = fakePool({ attempts: 1, owner });
    const storage = {
      put: async () => {
        throw new Error("must not write");
      },
      getStream: async () => {
        throw new Error("must not read");
      },
      head: async () => null,
      delete: async () => undefined,
    };
    const worker = createGalleryMediaOptimizeWorker({ pool, storage });
    await worker.tick();
    await worker.stop();
    expect(settles).toEqual([["job-1", 1, "skipped", null]]);
  });

  test.each([
    { gallery_item_id: ITEM_ID, skill_id: SKILL_ID, media_column: "cover_url" },
    { gallery_item_id: null, skill_id: SKILL_ID, media_column: "submitted_url" },
    { gallery_item_id: ITEM_ID, skill_id: null, media_column: "cover_url" },
  ])("refuses a job whose owner and column do not pair up: %p", async (owner) => {
    const { pool } = fakePool({ attempts: 1, owner });
    let called = false;
    await expect(
      runNextGalleryMediaOptimization({
        pool,
        processJob: async () => {
          called = true;
          return { outcome: "optimized" };
        },
      }),
    ).rejects.toThrow("unknown owner or column");
    expect(called).toBe(false);
  });
});
