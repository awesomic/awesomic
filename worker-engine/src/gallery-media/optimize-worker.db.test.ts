import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { GALLERY_MEDIA_OPTIMIZE_MAX_ATTEMPTS, runNextGalleryMediaOptimization } from "./optimize-worker.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("gallery media optimize jobs against PostgreSQL", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  /** Runs inside one rolled-back transaction with an otherwise empty queue. */
  async function withQueue(run: (client: PoolClient, itemId: string) => Promise<void>): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM gallery_media_optimize_jobs");
      const itemId = randomUUID();
      await client.query(`INSERT INTO gallery_items (id, title, category) VALUES ($1, 'Media', 'landing-page')`, [
        itemId,
      ]);
      await run(client, itemId);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }

  async function enqueue(client: PoolClient, itemId: string, ext: string, createdAt: string): Promise<string> {
    const result = await client.query<{ id: string }>(
      `INSERT INTO gallery_media_optimize_jobs (gallery_item_id, media_column, source_url, created_at)
       VALUES ($1, 'submitted_url', $2, NOW() - $3::interval) RETURNING id::text`,
      [itemId, `/trends/${itemId}/uploads/${randomUUID()}.${ext}`, createdAt],
    );
    return String(result.rows[0]?.id);
  }

  async function job(client: PoolClient, id: string) {
    const result = await client.query<{
      status: string;
      attempts: number;
      leased: boolean;
      last_error: string | null;
    }>(
      `SELECT status, attempts, lease_until > NOW() AS leased, last_error
         FROM gallery_media_optimize_jobs WHERE id = $1`,
      [id],
    );
    return result.rows[0];
  }

  test("claims the oldest pending job with a lease and skips one already running", async () => {
    await withQueue(async (client, itemId) => {
      const older = await enqueue(client, itemId, "mov", "2 minutes");
      const newer = await enqueue(client, itemId, "mp4", "1 minute");
      const sources = await client.query<{ id: string; source_url: string }>(
        `SELECT id::text, source_url FROM gallery_media_optimize_jobs`,
      );
      const urlOf = (id: string) => sources.rows.find((row) => row.id === id)?.source_url;
      const seen: string[] = [];

      // The first claim is the older job, leased while it runs; the newer one is
      // claimed next even though the older is still running.
      await runNextGalleryMediaOptimization({
        pool: client,
        processJob: async (input) => {
          seen.push(input.sourceUrl);
          expect(input).toMatchObject({ itemId, column: "submitted_url" });
          expect(await job(client, older)).toMatchObject({ status: "running", attempts: 1, leased: true });
          await runNextGalleryMediaOptimization({
            pool: client,
            processJob: async (inner) => {
              seen.push(inner.sourceUrl);
              return { outcome: "optimized" };
            },
          });
          return { outcome: "optimized" };
        },
      });
      expect(seen).toEqual([String(urlOf(older)), String(urlOf(newer))]);
      expect(
        await runNextGalleryMediaOptimization({ pool: client, processJob: async () => ({ outcome: "optimized" }) }),
      ).toBe("idle");
    });
  });

  test("a job aborted by shutdown goes back to pending with its attempt refunded", async () => {
    await withQueue(async (client, itemId) => {
      const id = await enqueue(client, itemId, "mov", "1 minute");
      const controller = new AbortController();
      const result = await runNextGalleryMediaOptimization({
        pool: client,
        signal: controller.signal,
        processJob: async () => {
          controller.abort();
          throw new Error("trend media optimization failed: aborted");
        },
      });
      expect(result).toBe("released");
      expect(await job(client, id)).toMatchObject({ status: "pending", attempts: 0, leased: null, last_error: null });
    });
  });

  test("retries a failure, then fails it for good with a bounded error", async () => {
    await withQueue(async (client, itemId) => {
      const id = await enqueue(client, itemId, "mov", "1 minute");
      const failing = async () => {
        throw new Error("ffmpeg exited 1 ".repeat(100));
      };
      for (let attempt = 1; attempt < GALLERY_MEDIA_OPTIMIZE_MAX_ATTEMPTS; attempt += 1) {
        expect(await runNextGalleryMediaOptimization({ pool: client, processJob: failing })).toBe("retry");
        expect(await job(client, id)).toMatchObject({ status: "pending", attempts: attempt, leased: null });
      }
      expect(await runNextGalleryMediaOptimization({ pool: client, processJob: failing })).toBe("failed");
      const failed = await job(client, id);
      expect(failed).toMatchObject({ status: "failed", attempts: GALLERY_MEDIA_OPTIMIZE_MAX_ATTEMPTS });
      expect(failed?.last_error?.length).toBe(500);
      expect(await runNextGalleryMediaOptimization({ pool: client, processJob: failing })).toBe("idle");
    });
  });

  test("records done and skipped outcomes", async () => {
    await withQueue(async (client, itemId) => {
      const optimized = await enqueue(client, itemId, "mov", "2 minutes");
      const changed = await enqueue(client, itemId, "mp4", "1 minute");
      const outcomes = ["optimized", "skipped_changed"] as const;
      let index = 0;
      const processJob = async () => ({ outcome: outcomes[index++] ?? "optimized" });
      expect(await runNextGalleryMediaOptimization({ pool: client, processJob })).toBe("done");
      expect(await runNextGalleryMediaOptimization({ pool: client, processJob })).toBe("skipped");
      expect(await job(client, optimized)).toMatchObject({ status: "done", leased: null, last_error: null });
      expect(await job(client, changed)).toMatchObject({ status: "skipped", leased: null });
    });
  });

  test("recovers a crashed worker's expired lease, and fails one that used its last attempt", async () => {
    await withQueue(async (client, itemId) => {
      const crashed = await enqueue(client, itemId, "mov", "2 minutes");
      const exhausted = await enqueue(client, itemId, "mp4", "1 minute");
      await client.query(
        `UPDATE gallery_media_optimize_jobs
            SET status = 'running', lease_until = NOW() - interval '1 minute',
                attempts = CASE WHEN id = $1 THEN 1 ELSE $2 END
          WHERE id = ANY($3::uuid[])`,
        [crashed, GALLERY_MEDIA_OPTIMIZE_MAX_ATTEMPTS, [crashed, exhausted]],
      );
      const seen: string[] = [];
      const result = await runNextGalleryMediaOptimization({
        pool: client,
        processJob: async (input) => {
          seen.push(input.sourceUrl);
          return { outcome: "optimized" };
        },
      });
      expect(result).toBe("done");
      expect(seen).toHaveLength(1);
      expect(await job(client, crashed)).toMatchObject({ status: "done", attempts: 2 });
      expect(await job(client, exhausted)).toMatchObject({
        status: "failed",
        attempts: GALLERY_MEDIA_OPTIMIZE_MAX_ATTEMPTS,
        last_error: "lease_expired",
      });
    });
  });

  test("claims a skill cover job in queue order and hands over its skill, not a trend", async () => {
    await withQueue(async (client, itemId) => {
      const skillId = randomUUID();
      await client.query(
        `INSERT INTO skills (id, slug, name, description, category, source_kind, visibility, status)
         VALUES ($1, $2, 'Cover', 'Cover test', 'Brand Kit', 'manual', 'private', 'active')`,
        [skillId, `cover-${skillId}`],
      );
      const coverUrl = `/skills/${skillId}/cover/${randomUUID()}.mov`;
      await client.query(
        `INSERT INTO gallery_media_optimize_jobs (skill_id, media_column, source_url, created_at)
         VALUES ($1, 'cover_url', $2, NOW() - interval '2 minutes')`,
        [skillId, coverUrl],
      );
      await enqueue(client, itemId, "mp4", "1 minute");
      const seen: unknown[] = [];
      const processJob = async (input: unknown) => {
        seen.push(input);
        return { outcome: "optimized" as const };
      };
      expect(await runNextGalleryMediaOptimization({ pool: client, processJob })).toBe("done");
      expect(await runNextGalleryMediaOptimization({ pool: client, processJob })).toBe("done");
      expect(seen[0]).toMatchObject({ itemId: null, skillId, column: "cover_url", sourceUrl: coverUrl });
      expect(seen[1]).toMatchObject({ itemId, skillId: null, column: "submitted_url" });
    });
  });

  test("a settle from a stale claim cannot overwrite the newer claim", async () => {
    await withQueue(async (client, itemId) => {
      const id = await enqueue(client, itemId, "mov", "1 minute");
      const result = await runNextGalleryMediaOptimization({
        pool: client,
        processJob: async () => {
          // Another worker reclaimed the job while this one was still encoding.
          await client.query(`UPDATE gallery_media_optimize_jobs SET attempts = attempts + 1 WHERE id = $1`, [id]);
          return { outcome: "optimized" };
        },
      });
      expect(result).toBe("lost_lease");
      expect(await job(client, id)).toMatchObject({ status: "running", attempts: 2 });
    });
  });
});
