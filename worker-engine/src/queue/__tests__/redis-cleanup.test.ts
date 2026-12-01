/**
 * Tests for Redis auto-cleanup features:
 * - RD-001: TTL on job keys (configurable via JOB_KEY_TTL_SECONDS)
 * - RD-003: GET /queue/stats response shape
 */

import { beforeEach, describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import { createQueueStatsHandler } from "@/api/routes/queue-stats.ts";
import { createQueueManager, type QueueManager } from "../queue-manager.ts";
import type { QueueConfig, QueueJob } from "../types.ts";

// ---- Mock Redis with TTL tracking ----

class MockRedisWithTtl {
  private data = new Map<string, string>();
  private sortedSets = new Map<string, Map<string, number>>();
  private sets = new Map<string, Set<string>>();
  private lists = new Map<string, string[]>();
  /** Tracks TTLs set via SET ... EX */
  public ttls = new Map<string, number>();

  async zadd(key: string, score: number, member: string): Promise<number> {
    if (!this.sortedSets.has(key)) {
      this.sortedSets.set(key, new Map());
    }
    const set = this.sortedSets.get(key)!;
    const isNew = !set.has(member);
    set.set(member, score);
    return isNew ? 1 : 0;
  }

  async zrange(key: string, start: number, stop: number): Promise<string[]> {
    const set = this.sortedSets.get(key);
    if (!set) return [];
    const entries = [...set.entries()].sort((a, b) => a[1] - b[1]);
    const end = stop === -1 ? entries.length : stop + 1;
    return entries.slice(start, end).map(([member]) => member);
  }

  async zrem(key: string, member: string): Promise<number> {
    const set = this.sortedSets.get(key);
    if (!set?.has(member)) return 0;
    set.delete(member);
    return 1;
  }

  async zcard(key: string): Promise<number> {
    const set = this.sortedSets.get(key);
    return set ? set.size : 0;
  }

  async zscore(key: string, member: string): Promise<string | null> {
    const set = this.sortedSets.get(key);
    if (!set?.has(member)) return null;
    return String(set.get(member));
  }

  async lpush(key: string, ...values: string[]): Promise<number> {
    if (!this.lists.has(key)) {
      this.lists.set(key, []);
    }
    const list = this.lists.get(key)!;
    list.unshift(...values);
    return list.length;
  }

  async ltrim(key: string, start: number, stop: number): Promise<string> {
    const list = this.lists.get(key);
    if (list) {
      const end = stop === -1 ? list.length : stop + 1;
      this.lists.set(key, list.slice(start, end));
    }
    return "OK";
  }

  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    const list = this.lists.get(key);
    if (!list) return [];
    const end = stop === -1 ? list.length : stop + 1;
    return list.slice(start, end);
  }

  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }

  async publish(_channel: string, _message: string): Promise<number> {
    return 0;
  }

  async set(key: string, value: string, ex?: string, ttl?: number): Promise<string> {
    this.data.set(key, value);
    if (ex === "EX" && ttl !== undefined) {
      this.ttls.set(key, ttl);
    }
    return "OK";
  }

  async del(...keys: string[]): Promise<number> {
    let count = 0;
    for (const key of keys) {
      if (this.data.delete(key)) count++;
      if (this.sortedSets.delete(key)) count++;
      if (this.sets.delete(key)) count++;
      this.ttls.delete(key);
    }
    return count;
  }

  async sadd(key: string, member: string): Promise<number> {
    if (!this.sets.has(key)) {
      this.sets.set(key, new Set());
    }
    const set = this.sets.get(key)!;
    const isNew = !set.has(member);
    set.add(member);
    return isNew ? 1 : 0;
  }

  async srem(key: string, member: string): Promise<number> {
    const set = this.sets.get(key);
    if (!set?.has(member)) return 0;
    set.delete(member);
    return 1;
  }

  async smembers(key: string): Promise<string[]> {
    const set = this.sets.get(key);
    return set ? [...set] : [];
  }

  async scard(key: string): Promise<number> {
    const set = this.sets.get(key);
    return set ? set.size : 0;
  }

  async eval(_script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    if (numKeys === 5) {
      const [jobKey, receiptKey, pendingKey, activeKey, enqueueTimesKey, jobId, serialized, timestamp, ttl, digest] =
        args as [string, string, string, string, string, string, string, number, number, string];
      if ((await this.get(jobKey)) !== null) return 0;
      if ((await this.zscore(pendingKey, jobId)) !== null) await this.zrem(pendingKey, jobId);
      if ((await this.smembers(activeKey)).includes(jobId)) await this.srem(activeKey, jobId);
      if ((await this.zscore(enqueueTimesKey, jobId)) !== null) await this.zrem(enqueueTimesKey, jobId);
      await this.set(jobKey, serialized, "EX", ttl);
      await this.set(receiptKey, digest, "EX", ttl);
      await this.zadd(pendingKey, timestamp, jobId);
      await this.zadd(enqueueTimesKey, timestamp, jobId);
      return 1;
    }

    const pendingKey = args[0] as string;
    const activeKey = args[1] as string;
    const jobPrefix = args[2] as string;
    const maxActive = Number(args[3]);

    const activeIds = await this.smembers(activeKey);
    const activeSessionKeys = new Set<string>();
    for (const activeId of activeIds) {
      const raw = await this.get(`${jobPrefix}${activeId}`);
      if (!raw) {
        await this.srem(activeKey, activeId);
        continue;
      }
      activeSessionKeys.add((JSON.parse(raw) as QueueJob).session_key);
    }

    if ((await this.scard(activeKey)) >= maxActive) return null;

    const pendingJobIds = await this.zrange(pendingKey, 0, -1);
    for (const jobId of pendingJobIds) {
      const raw = await this.get(`${jobPrefix}${jobId}`);
      if (!raw) {
        await this.zrem(pendingKey, jobId);
        continue;
      }
      const job = JSON.parse(raw) as QueueJob;
      if (activeSessionKeys.has(job.session_key)) continue;
      if ((await this.zrem(pendingKey, jobId)) === 1) {
        await this.sadd(activeKey, jobId);
        return jobId;
      }
    }

    return null;
  }

  pipeline() {
    const self = this;
    const ops: Array<() => Promise<unknown>> = [];

    const chain = {
      zadd(key: string, score: number, member: string) {
        ops.push(() => self.zadd(key, score, member));
        return chain;
      },
      zrem(key: string, member: string) {
        ops.push(() => self.zrem(key, member));
        return chain;
      },
      set(key: string, value: string) {
        ops.push(() => self.set(key, value));
        return chain;
      },
      del(...keys: string[]) {
        ops.push(() => self.del(...keys));
        return chain;
      },
      srem(key: string, member: string) {
        ops.push(() => self.srem(key, member));
        return chain;
      },
      async exec() {
        const results: Array<[Error | null, unknown]> = [];
        for (const op of ops) {
          try {
            const result = await op();
            results.push([null, result]);
          } catch (err) {
            results.push([err as Error, null]);
          }
        }
        return results;
      },
    };

    return chain;
  }
}

function createJob(overrides: Partial<QueueJob> = {}): QueueJob {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    run_id: overrides.run_id ?? crypto.randomUUID(),
    session_key: overrides.session_key ?? "session-1",
    priority: overrides.priority ?? "normal",
    payload: overrides.payload ?? {},
    created_at: overrides.created_at ?? new Date(),
  };
}

const config: QueueConfig = {
  global_max_active: 4,
  poll_interval_ms: 100,
};

// ---- RD-001: TTL on job keys ----

describe("RD-001: Job key TTL", () => {
  let redis: MockRedisWithTtl;
  let manager: QueueManager;

  beforeEach(() => {
    // Clear env override so default is used
    delete process.env.JOB_KEY_TTL_SECONDS;
    redis = new MockRedisWithTtl();
    manager = createQueueManager(redis as unknown as Redis, config);
  });

  test("enqueue sets TTL on job_data key (default 86400)", async () => {
    const job = createJob({ id: "job-ttl-1" });
    await manager.enqueue(job);

    const ttl = redis.ttls.get("queue:job:job-ttl-1");
    expect(ttl).toBe(86400);
    expect(redis.ttls.get("queue:enqueue_receipt:job-ttl-1")).toBe(86400);
  });

  test("respects JOB_KEY_TTL_SECONDS env var", async () => {
    process.env.JOB_KEY_TTL_SECONDS = "3600";
    const customRedis = new MockRedisWithTtl();
    const customManager = createQueueManager(customRedis as unknown as Redis, config);

    const job = createJob({ id: "job-custom-ttl" });
    await customManager.enqueue(job);

    const ttl = customRedis.ttls.get("queue:job:job-custom-ttl");
    expect(ttl).toBe(3600);
    expect(customRedis.ttls.get("queue:enqueue_receipt:job-custom-ttl")).toBe(3600);

    delete process.env.JOB_KEY_TTL_SECONDS;
  });
});

// ---- RD-003: GET /queue/stats response shape ----

describe("RD-003: Queue stats endpoint", () => {
  let redis: MockRedisWithTtl;
  let manager: QueueManager;

  beforeEach(() => {
    redis = new MockRedisWithTtl();
    manager = createQueueManager(redis as unknown as Redis, config);
  });

  test("returns correct response shape when empty", async () => {
    const handler = createQueueStatsHandler(manager);
    const response = await handler();

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toHaveProperty("active_jobs");
    expect(body).toHaveProperty("pending_jobs");
    expect(body).toHaveProperty("lanes");
    expect(body.active_jobs).toBe(0);
    expect(body.pending_jobs).toBe(0);
  });

  test("returns correct counts with enqueued and active jobs", async () => {
    const job1 = createJob({ id: "j1", session_key: "s1", created_at: new Date(1000) });
    const job2 = createJob({ id: "j2", session_key: "s2", created_at: new Date(2000) });
    const job3 = createJob({ id: "j3", session_key: "s1", created_at: new Date(3000) });

    await manager.enqueue(job1);
    await manager.enqueue(job2);
    await manager.enqueue(job3);

    await manager.dequeue();

    const handler = createQueueStatsHandler(manager);
    const response = await handler();
    const body = (await response.json()) as Record<string, unknown>;

    expect(body.active_jobs).toBe(1);
    expect(body.pending_jobs).toBe(2);
    expect(typeof body.lanes).toBe("object");
  });

  test("lanes are empty in the v2 FIFO queue", async () => {
    const job1 = createJob({ id: "j1", session_key: "s1", created_at: new Date(1000) });
    const job2 = createJob({ id: "j2", session_key: "s2", created_at: new Date(2000) });

    await manager.enqueue(job1);
    await manager.enqueue(job2);

    await manager.dequeue();

    const handler = createQueueStatsHandler(manager);
    const response = await handler();
    const body = (await response.json()) as Record<string, unknown>;

    expect(body.lanes).toEqual({});
  });
});

// ---- RD-002: recoverStaleEntries (watchdog logic) ----

describe("RD-002: Stale entry recovery", () => {
  let redis: MockRedisWithTtl;
  let manager: QueueManager;

  beforeEach(() => {
    redis = new MockRedisWithTtl();
    manager = createQueueManager(redis as unknown as Redis, config);
  });

  test("recoverStaleEntries removes jobs whose runs are not running", async () => {
    // Enqueue and dequeue a job to make it active
    const job = createJob({ id: "stale-1", run_id: "run-stale-1", session_key: "s1" });
    await manager.enqueue(job);
    await manager.dequeue();

    // Simulate: run is no longer running in PG
    const cleaned = await manager.recoverStaleEntries(async () => false);
    expect(cleaned).toBe(1);

    // After cleanup, capacity should be restored
    const remaining = await manager.getRemainingCapacity();
    expect(remaining).toBe(4);
  });

  test("recoverStaleEntries keeps jobs whose runs are still running", async () => {
    const job = createJob({ id: "active-1", run_id: "run-active-1", session_key: "s1" });
    await manager.enqueue(job);
    await manager.dequeue();

    // Simulate: run is still running in PG
    const cleaned = await manager.recoverStaleEntries(async () => true);
    expect(cleaned).toBe(0);

    // Capacity should still be reduced by 1
    const remaining = await manager.getRemainingCapacity();
    expect(remaining).toBe(3);
  });

  test("recoverStaleEntries requeues running jobs in startup mode", async () => {
    const job = createJob({ id: "startup-1", run_id: "run-startup-1", session_key: "s1" });
    await manager.enqueue(job);
    await manager.dequeue();

    const recovered = await manager.recoverStaleEntries(async () => true, { requeueRunning: true });
    expect(recovered).toBe(1);

    // Global capacity should be restored because active lock was released.
    const remaining = await manager.getRemainingCapacity();
    expect(remaining).toBe(4);

    // Job should be available to dequeue again after requeue.
    const requeued = await manager.dequeue();
    expect(requeued?.id).toBe("startup-1");
  });

  test("recoverStaleEntries returns 0 when no active jobs", async () => {
    const cleaned = await manager.recoverStaleEntries(async () => false);
    expect(cleaned).toBe(0);
  });

  test("dequeue prunes active entries whose job data expired", async () => {
    const active1 = createJob({ id: "active-expired-1", run_id: "run-active-expired-1", session_key: "s1" });
    const active2 = createJob({ id: "active-expired-2", run_id: "run-active-expired-2", session_key: "s2" });
    const active3 = createJob({ id: "active-expired-3", run_id: "run-active-expired-3", session_key: "s3" });
    const active4 = createJob({ id: "active-expired-4", run_id: "run-active-expired-4", session_key: "s4" });
    const pending = createJob({ id: "pending-after-expired", run_id: "run-pending", session_key: "s5" });

    await manager.enqueue(active1);
    await manager.enqueue(active2);
    await manager.enqueue(active3);
    await manager.enqueue(active4);
    await manager.dequeue();
    await manager.dequeue();
    await manager.dequeue();
    await manager.dequeue();

    await redis.del("queue:job:active-expired-1", "queue:job:active-expired-2");
    await manager.enqueue(pending);

    const dequeued = await manager.dequeue();
    expect(dequeued?.id).toBe("pending-after-expired");
    expect(await manager.getRemainingCapacity()).toBe(1);
  });
});
