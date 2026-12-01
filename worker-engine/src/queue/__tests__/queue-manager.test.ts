/**
 * Tests for QueueManager.
 * Tests the v2 Redis FIFO queue.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import { deriveQueueGlobalMaxActive } from "@/shared/config.ts";
import {
  createQueueManager,
  QUEUE_WAKE_CHANNEL,
  QUEUE_WAKE_MESSAGE,
  type QueueManager,
  RECOVERY_LEASE_KEY,
  RECOVERY_OWNERSHIP_RECHECK_MS,
} from "../queue-manager.ts";
import type { QueueConfig, QueueJob } from "../types.ts";

/**
 * Mirrors the Lua `pcall(cjson.decode, raw)` guard: an undecodable payload and
 * one without a session key are both "present but unusable", never a loss.
 */
function decodeMockJob(raw: string): QueueJob | null {
  try {
    const parsed = JSON.parse(raw) as QueueJob;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Mock Redis that supports sorted sets, strings, sets, pipeline, and eval.
 *
 * It REIMPLEMENTS each Lua script in TypeScript, dispatched by `numKeys`. So a
 * test here proves how the manager handles a reply shape, never that the Lua
 * text produces it — the script's own contract needs a real Redis.
 */
class MockRedis {
  private data = new Map<string, string>();
  private sortedSets = new Map<string, Map<string, number>>();
  private sets = new Map<string, Set<string>>();
  private lists = new Map<string, string[]>();
  private readonly pubSubState: {
    clients: Set<MockRedis>;
    duplicates: MockRedis[];
    failedSubscribes: number;
  };
  private readonly subscriptions = new Set<string>();
  private readonly messageListeners = new Set<(channel: string, message: string) => void>();
  readonly publishedMessages: Array<{ channel: string; message: string }> = [];
  disconnectCalls = 0;

  constructor(pubSubState?: MockRedis["pubSubState"]) {
    this.pubSubState = pubSubState ?? {
      clients: new Set(),
      duplicates: [],
      failedSubscribes: 0,
    };
    this.pubSubState.clients.add(this);
  }

  duplicate(): MockRedis {
    const duplicate = new MockRedis(this.pubSubState);
    this.pubSubState.duplicates.push(duplicate);
    return duplicate;
  }

  failNextSubscribe(): void {
    this.pubSubState.failedSubscribes++;
  }

  get duplicateClients(): readonly MockRedis[] {
    return this.pubSubState.duplicates;
  }

  disconnect(): void {
    this.disconnectCalls++;
    this.pubSubState.clients.delete(this);
    this.subscriptions.clear();
    this.messageListeners.clear();
  }

  on(event: string, listener: (channel: string, message: string) => void): this {
    if (event === "message") this.messageListeners.add(listener);
    return this;
  }

  async subscribe(channel: string): Promise<number> {
    if (this.pubSubState.failedSubscribes > 0) {
      this.pubSubState.failedSubscribes--;
      throw new Error("subscribe failed");
    }
    this.subscriptions.add(channel);
    return this.subscriptions.size;
  }

  async publish(channel: string, message: string): Promise<number> {
    this.publishedMessages.push({ channel, message });
    let receivers = 0;
    for (const client of this.pubSubState.clients) {
      if (!client.subscriptions.has(channel)) continue;
      receivers++;
      for (const listener of client.messageListeners) listener(channel, message);
    }
    return receivers;
  }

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

  async zrangebyscore(key: string, min: number, max: number): Promise<string[]> {
    const set = this.sortedSets.get(key);
    if (!set) return [];
    return [...set.entries()]
      .filter(([, score]) => score >= min && score <= max)
      .sort((a, b) => a[1] - b[1])
      .map(([member]) => member);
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

  async set(key: string, value: string, ...options: Array<string | number>): Promise<string | null> {
    if (options.includes("NX") && this.data.has(key)) return null;
    this.data.set(key, value);
    return "OK";
  }

  async del(...keys: string[]): Promise<number> {
    let count = 0;
    for (const key of keys) {
      if (this.data.delete(key)) count++;
      if (this.sortedSets.delete(key)) count++;
      if (this.sets.delete(key)) count++;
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

  async sismember(key: string, member: string): Promise<number> {
    return this.sets.get(key)?.has(member) ? 1 : 0;
  }

  async smembers(key: string): Promise<string[]> {
    const set = this.sets.get(key);
    return set ? [...set] : [];
  }

  async scard(key: string): Promise<number> {
    const set = this.sets.get(key);
    return set ? set.size : 0;
  }

  async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    if (numKeys === 5) {
      const [jobKey, receiptKey, pendingKey, activeKey, enqueueTimesKey, jobId, serialized, timestamp, , digest] =
        args as [string, string, string, string, string, string, string, number, number, string];
      if ((await this.get(jobKey)) !== null) return [0, 0, 0];
      // Mirrors ENQUEUE_JOB_SCRIPT: [accepted, pending_pruned, active_pruned].
      // Guarded so an absent member costs no removal call: ZremRaceRedis counts
      // `zrem` invocations to simulate an interleaving the atomic script cannot
      // actually have, and an unconditional call would perturb that gate.
      const pendingPruned = (await this.zscore(pendingKey, jobId)) !== null ? await this.zrem(pendingKey, jobId) : 0;
      const activePruned = (await this.sismember(activeKey, jobId)) === 1 ? await this.srem(activeKey, jobId) : 0;
      if ((await this.zscore(enqueueTimesKey, jobId)) !== null) await this.zrem(enqueueTimesKey, jobId);
      await this.set(jobKey, serialized);
      await this.set(receiptKey, `${digest}:${pendingPruned}:${activePruned}`);
      await this.zadd(pendingKey, timestamp, jobId);
      await this.zadd(enqueueTimesKey, timestamp, jobId);
      return [1, pendingPruned, activePruned];
    }

    if (numKeys === 4) {
      const [activeKey, pendingKey, jobKey, receiptKey, jobId, score, receiptNonce, receiptTtl] = args as [
        string,
        string,
        string,
        string,
        string,
        number,
        string,
        number,
      ];
      if ((await this.get(receiptKey)) === receiptNonce) return 2;
      if ((await this.get(jobKey)) === null) {
        await this.zrem(pendingKey, jobId);
        await this.srem(activeKey, jobId);
        return 0;
      }
      await this.zadd(pendingKey, score, jobId);
      await this.srem(activeKey, jobId);
      await this.set(receiptKey, receiptNonce, "EX", receiptTtl);
      return 1;
    }

    if (script.includes("PREPARE") || (numKeys === 2 && script.includes("prepared_claim_token"))) {
      const [activeKey, jobKey, jobId, claimToken, reason, firstDeferredAt, notBefore] = args as [
        string,
        string,
        string,
        string,
        "personal_codex_account_in_use",
        string,
        string,
      ];
      if ((await this.sismember(activeKey, jobId)) !== 1) return 0;
      const raw = await this.get(jobKey);
      if (!raw) return 0;
      const job = JSON.parse(raw) as Omit<QueueJob, "deferral"> & { deferral?: Record<string, unknown> };
      if (job.deferral?.prepared_claim_token === claimToken) return 2;
      const prior = job.deferral?.reason === reason ? job.deferral : undefined;
      job.deferral = {
        reason,
        first_deferred_at: prior?.first_deferred_at ?? firstDeferredAt,
        count: Number(prior?.count ?? 0) + 1,
        not_before: notBefore,
        prepared_claim_token: claimToken,
      };
      await this.set(jobKey, JSON.stringify(job));
      return 1;
    }

    if (numKeys === 3 && script.includes('committed_claim_token = "startup_recovery"')) {
      const [activeKey, pendingKey, jobKey, jobId] = args as [string, string, string, string];
      const raw = await this.get(jobKey);
      if (!raw) return 0;
      const job = JSON.parse(raw) as Omit<QueueJob, "deferral"> & { deferral?: Record<string, unknown> };
      if (
        typeof job.deferral?.prepared_claim_token !== "string" &&
        typeof job.deferral?.handoff_claim_token !== "string"
      ) {
        return 0;
      }
      const score = Number(job.deferral.not_before);
      delete job.deferral.prepared_claim_token;
      delete job.deferral.handoff_claim_token;
      job.deferral.committed_claim_token = "startup_recovery";
      await this.set(jobKey, JSON.stringify(job));
      await this.zadd(pendingKey, score, jobId);
      await this.srem(activeKey, jobId);
      return 1;
    }

    if (
      numKeys === 3 &&
      script.includes("handoff_claim_token") &&
      !script.includes("committed_claim_token") &&
      !script.includes('redis.call("DEL", job_key)')
    ) {
      const [activeKey, _pendingKey, jobKey, jobId, claimToken] = args as [string, string, string, string, string];
      const raw = await this.get(jobKey);
      if (!raw) return 0;
      const job = JSON.parse(raw) as Omit<QueueJob, "deferral"> & { deferral?: Record<string, unknown> };
      if (job.deferral?.handoff_claim_token === claimToken) return 2;
      if (job.deferral?.prepared_claim_token !== claimToken) return -1;
      if ((await this.sismember(activeKey, jobId)) !== 1) return 0;
      delete job.deferral.prepared_claim_token;
      job.deferral.handoff_claim_token = claimToken;
      await this.set(jobKey, JSON.stringify(job));
      return 1;
    }

    if (numKeys === 3 && script.includes("committed_claim_token") && !script.includes('redis.call("DEL", job_key)')) {
      const [activeKey, pendingKey, jobKey, jobId, claimToken] = args as [string, string, string, string, string];
      const raw = await this.get(jobKey);
      if (!raw) return 0;
      const job = JSON.parse(raw) as Omit<QueueJob, "deferral"> & { deferral?: Record<string, unknown> };
      const deferral = job.deferral;
      if (!deferral || deferral.handoff_claim_token !== claimToken) {
        return deferral?.committed_claim_token === claimToken ? 2 : -1;
      }
      if ((await this.sismember(activeKey, jobId)) !== 1) return 0;
      const score = Number(deferral.not_before);
      delete deferral.handoff_claim_token;
      deferral.committed_claim_token = claimToken;
      await this.set(jobKey, JSON.stringify(job));
      await this.zadd(pendingKey, score, jobId);
      await this.srem(activeKey, jobId);
      return 1;
    }

    if (numKeys === 3 && script.includes('redis.call("DEL", job_key)')) {
      const [activeKey, pendingKey, jobKey, jobId, claimToken] = args as [string, string, string, string, string];
      const raw = await this.get(jobKey);
      if (!raw) return 0;
      const job = JSON.parse(raw) as Omit<QueueJob, "deferral"> & { deferral?: Record<string, unknown> };
      if (job.deferral?.prepared_claim_token !== claimToken && job.deferral?.handoff_claim_token !== claimToken) {
        return -1;
      }
      if ((await this.sismember(activeKey, jobId)) !== 1) return -1;
      await this.zrem(pendingKey, jobId);
      await this.srem(activeKey, jobId);
      await this.del(jobKey);
      return 1;
    }

    const pendingKey = args[0] as string;
    const activeKey = args[1] as string;
    const jobPrefix = args[2] as string;
    const maxActive = Number(args[3]);
    const now = Number(args[4]);

    // Mirrors CLAIM_NEXT_JOB_SCRIPT's five-slot reply shape:
    // [claimed_job_id_or_empty, active_pruned, pending_pruned, pending_unusable,
    //  active_unusable].
    let activePruned = 0;
    let pendingPruned = 0;
    let pendingUnusable = 0;
    let activeUnusable = 0;

    const activeIds = await this.smembers(activeKey);
    const activeSessionKeys = new Set<string>();
    for (const activeId of activeIds) {
      const raw = await this.get(`${jobPrefix}${activeId}`);
      if (!raw) {
        activePruned += await this.srem(activeKey, activeId);
        continue;
      }
      const decoded = decodeMockJob(raw);
      if (decoded?.session_key) {
        activeSessionKeys.add(decoded.session_key);
        continue;
      }
      activeUnusable += await this.srem(activeKey, activeId);
    }

    if ((await this.scard(activeKey)) >= maxActive)
      return ["", activePruned, pendingPruned, pendingUnusable, activeUnusable];

    const pendingJobIds = await this.zrangebyscore(pendingKey, Number.NEGATIVE_INFINITY, now);
    for (const jobId of pendingJobIds) {
      const raw = await this.get(`${jobPrefix}${jobId}`);
      if (!raw) {
        pendingPruned += await this.zrem(pendingKey, jobId);
        continue;
      }
      const job = decodeMockJob(raw);
      if (!job?.session_key) {
        pendingUnusable += await this.zrem(pendingKey, jobId);
        continue;
      }
      if (activeSessionKeys.has(job.session_key)) continue;
      if ((await this.zrem(pendingKey, jobId)) === 1) {
        await this.sadd(activeKey, jobId);
        return [jobId, activePruned, pendingPruned, pendingUnusable, activeUnusable];
      }
    }

    return ["", activePruned, pendingPruned, pendingUnusable, activeUnusable];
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

class ZremRaceRedis extends MockRedis {
  private waitingZrem = 0;
  private releaseZrem: (() => void) | null = null;
  private readonly gate = new Promise<void>((resolve) => {
    this.releaseZrem = resolve;
  });

  override async zrem(key: string, member: string): Promise<number> {
    if (key === "queue:pending" && member === "job-1") {
      this.waitingZrem += 1;
      if (this.waitingZrem >= 2) this.releaseZrem?.();
      await this.gate;
    }
    return super.zrem(key, member);
  }
}

class AppliedThenRejectedEnqueueRedis extends MockRedis {
  private rejectNextEnqueueReply = true;

  override async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    const result = await super.eval(script, numKeys, ...args);
    if (numKeys === 5 && this.rejectNextEnqueueReply) {
      this.rejectNextEnqueueReply = false;
      const [jobKey, , pendingKey, activeKey, enqueueTimesKey, jobId] = args as [
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      await this.zrem(pendingKey, jobId);
      await this.srem(activeKey, jobId);
      await this.zrem(enqueueTimesKey, jobId);
      await this.del(jobKey);
      throw new Error("enqueue reply lost after Redis commit");
    }
    return result;
  }
}

/**
 * Loses the enqueue reply AFTER the script committed, leaving the committed
 * state in place — the case where the receipt is the only remaining evidence of
 * what the enqueue repaired.
 */
class CommittedThenLostEnqueueReplyRedis extends MockRedis {
  private loseNextEnqueueReply = true;

  override async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    const result = await super.eval(script, numKeys, ...args);
    if (numKeys === 5 && this.loseNextEnqueueReply) {
      this.loseNextEnqueueReply = false;
      throw new Error("enqueue reply lost after Redis commit");
    }
    return result;
  }
}

/**
 * Commits the enqueue, then downgrades its receipt to the bare-digest format an
 * earlier deployment would have written, and only then loses the reply. So
 * recovery has to accept a receipt with no repair suffix, using the real digest
 * rather than one recomputed in the test.
 */
class LegacyReceiptEnqueueRedis extends MockRedis {
  override async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    const result = await super.eval(script, numKeys, ...args);
    if (numKeys !== 5) return result;
    const receiptKey = args[1] as string;
    const receipt = await this.get(receiptKey);
    const digest = receipt?.split(":")[0];
    if (digest) await this.set(receiptKey, digest);
    throw new Error("enqueue reply lost after Redis commit");
  }
}

/**
 * Holds every active-set SREM until two sweeps are inside it, so both see the
 * same missing payload and race for the single removal.
 */
class ConcurrentActiveSweepRedis extends MockRedis {
  private waiting = 0;
  private release: (() => void) | null = null;
  private readonly gate = new Promise<void>((resolve) => {
    this.release = resolve;
  });

  override async srem(key: string, member: string): Promise<number> {
    if (key === "queue:active_set") {
      this.waiting += 1;
      if (this.waiting >= 2) this.release?.();
      await this.gate;
    }
    return super.srem(key, member);
  }
}

class RejectedBeforeDeferRedis extends MockRedis {
  private rejectNextDefer = true;

  override async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    if (numKeys === 4 && this.rejectNextDefer) {
      this.rejectNextDefer = false;
      throw new Error("defer failed before Redis commit");
    }
    return super.eval(script, numKeys, ...args);
  }
}

class AppliedThenRejectedDeferRedis extends MockRedis {
  private rejectNextDeferReply = true;

  override async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    const result = await super.eval(script, numKeys, ...args);
    if (numKeys === 4 && this.rejectNextDeferReply) {
      this.rejectNextDeferReply = false;
      throw new Error("defer reply lost after Redis commit");
    }
    return result;
  }
}

class AppliedThenRejectedTypedCommitRedis extends MockRedis {
  private rejectNextCommitReply = true;

  override async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    const result = await super.eval(script, numKeys, ...args);
    if (
      numKeys === 3 &&
      script.includes("handoff_claim_token") &&
      !script.includes("committed_claim_token") &&
      this.rejectNextCommitReply
    ) {
      this.rejectNextCommitReply = false;
      throw new Error("typed defer commit reply lost after Redis commit");
    }
    return result;
  }
}

class ReleasedThenReclaimedThenRejectedRedis extends MockRedis {
  private rejectNextReleaseReply = true;

  override async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    const result = await super.eval(script, numKeys, ...args);
    if (
      numKeys === 3 &&
      script.includes("committed_claim_token") &&
      script.includes("handoff_claim_token") &&
      this.rejectNextReleaseReply
    ) {
      this.rejectNextReleaseReply = false;
      const [activeKey, pendingKey, _jobKey, jobId] = args as [string, string, string, string];
      await this.zrem(pendingKey, jobId);
      await this.sadd(activeKey, jobId);
      throw new Error("release reply lost after immediate reclaim");
    }
    return result;
  }
}

class AppliedThenReclaimedThenRejectedDeferRedis extends MockRedis {
  private rejectNextDeferReply = true;

  override async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    const result = await super.eval(script, numKeys, ...args);
    if (numKeys === 4 && this.rejectNextDeferReply) {
      this.rejectNextDeferReply = false;
      const [activeKey, pendingKey, , , jobId] = args as [string, string, string, string, string];
      await this.zrem(pendingKey, jobId);
      await this.sadd(activeKey, jobId);
      throw new Error("defer reply lost after Redis commit and immediate reclaim");
    }
    return result;
  }
}

class AppliedThenRejectedWithReceiptReadFailureRedis extends MockRedis {
  private rejectNextDeferReply = true;
  private failNextReceiptRead = false;

  override async get(key: string): Promise<string | null> {
    if (key.startsWith("queue:defer_receipt:") && this.failNextReceiptRead) {
      this.failNextReceiptRead = false;
      throw new Error("receipt read unavailable");
    }
    return super.get(key);
  }

  override async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    const result = await super.eval(script, numKeys, ...args);
    if (numKeys === 4 && this.rejectNextDeferReply) {
      this.rejectNextDeferReply = false;
      this.failNextReceiptRead = true;
      throw new Error("defer reply lost after Redis commit");
    }
    return result;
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

describe("QueueManager", () => {
  let redis: MockRedis;
  let manager: QueueManager;

  const config: QueueConfig = {
    global_max_active: 4,
    poll_interval_ms: 100,
  };

  beforeEach(async () => {
    redis = new MockRedis();
    manager = createQueueManager(redis as unknown as Redis, config);
  });

  test("pins the Redis queue wake wire contract", () => {
    expect(QUEUE_WAKE_CHANNEL).toBe("queue:wake");
    expect(QUEUE_WAKE_MESSAGE).toBe("ready");
  });

  test("enqueue and dequeue a single job", async () => {
    const job = createJob({ id: "job-1", session_key: "session-1" });
    await manager.enqueue(job);

    const dequeued = await manager.dequeue();
    expect(dequeued).not.toBeNull();
    expect(dequeued?.id).toBe("job-1");
  });

  test("enqueue with the same pending job id preserves the first payload and queue metadata", async () => {
    await manager.enqueue(
      createJob({
        id: "message-1",
        session_key: "session-1",
        payload: { version: "first" },
        created_at: new Date(1000),
      }),
    );
    await manager.enqueue(
      createJob({
        id: "message-1",
        session_key: "session-1",
        payload: { version: "retry" },
        created_at: new Date(2000),
      }),
    );

    expect(await redis.zscore("queue:pending", "message-1")).toBe("1000");
    expect(await redis.zscore("queue:enqueue_times", "message-1")).toBe("1000");
    const dequeued = await manager.dequeue();
    expect(dequeued?.id).toBe("message-1");
    expect(dequeued?.payload).toEqual({ version: "first" });
    expect(await redis.zscore("queue:enqueue_times", "message-1")).toBeNull();
    expect(redis.publishedMessages).toEqual([{ channel: QUEUE_WAKE_CHANNEL, message: QUEUE_WAKE_MESSAGE }]);
    expect(await manager.dequeue()).toBeNull();
  });

  test("enqueue with an active job id is a no-op and nack requeues the first payload", async () => {
    await manager.enqueue(
      createJob({
        id: "message-1",
        session_key: "session-1",
        payload: { version: "first" },
        created_at: new Date(1000),
      }),
    );
    expect((await manager.dequeue())?.payload).toEqual({ version: "first" });

    await manager.enqueue(
      createJob({
        id: "message-1",
        session_key: "session-1",
        payload: { version: "tampered" },
        created_at: new Date(2000),
      }),
    );

    expect(redis.publishedMessages).toEqual([{ channel: QUEUE_WAKE_CHANNEL, message: QUEUE_WAKE_MESSAGE }]);
    await manager.nack("message-1");
    expect((await manager.dequeue())?.payload).toEqual({ version: "first" });
    expect(redis.publishedMessages).toEqual([
      { channel: QUEUE_WAKE_CHANNEL, message: QUEUE_WAKE_MESSAGE },
      { channel: QUEUE_WAKE_CHANNEL, message: QUEUE_WAKE_MESSAGE },
    ]);
  });

  test("nack can delay a charged delivery retry until its due time", async () => {
    let now = 1_000;
    const delayedManager = createQueueManager(redis as unknown as Redis, config, { now: () => now });
    await delayedManager.enqueue(
      createJob({ id: "message-delayed-retry", session_key: "session-delayed-retry", created_at: new Date(now) }),
    );
    expect((await delayedManager.dequeue())?.id).toBe("message-delayed-retry");

    await delayedManager.nack("message-delayed-retry", { delayMs: 5_000 });
    expect(await redis.zscore("queue:pending", "message-delayed-retry")).toBe("6000");
    expect(await delayedManager.dequeue()).toBeNull();
    now = 6_000;
    expect((await delayedManager.dequeue())?.attempts).toBe(1);
  });

  test("defer requeues an active job without incrementing its delivery attempts", async () => {
    await manager.enqueue(createJob({ id: "message-deferred", session_key: "session-deferred" }));
    const claimed = await manager.dequeue();
    expect(claimed?.attempts).toBe(0);
    if (!claimed) throw new Error("expected claimed job");

    await manager.defer("message-deferred", claimed.claim_token);

    expect((await manager.dequeue())?.attempts).toBe(0);
  });

  test("defer can delay an uncharged delivery without incrementing its attempts", async () => {
    let now = 1_000;
    const delayedManager = createQueueManager(redis as unknown as Redis, config, { now: () => now });
    await delayedManager.enqueue(
      createJob({ id: "message-delayed-defer", session_key: "session-delayed-defer", created_at: new Date(now) }),
    );
    const claimed = await delayedManager.dequeue();
    if (!claimed) throw new Error("expected claimed job");

    await delayedManager.defer(claimed.id, claimed.claim_token, { delayMs: 5_000 });

    expect(await redis.zscore("queue:pending", claimed.id)).toBe("6000");
    expect(await delayedManager.dequeue()).toBeNull();
    now = 6_000;
    expect((await delayedManager.dequeue())?.attempts).toBe(0);
  });

  test("personal Codex contention defer stays exclusively active until settlement commits, then honors due time", async () => {
    let now = 1_000;
    const delayedManager = createQueueManager(redis as unknown as Redis, config, { now: () => now });
    await delayedManager.enqueue(
      createJob({ id: "message-account-busy", session_key: "session-account-busy", created_at: new Date(now) }),
    );
    const claimed = await delayedManager.dequeue();
    if (!claimed) throw new Error("expected claimed job");

    await delayedManager.prepareDefer?.("message-account-busy", claimed.claim_token, {
      reason: "personal_codex_account_in_use",
      notBefore: new Date(2_000),
    });

    await delayedManager.enqueue(
      createJob({ id: "message-ready", session_key: "session-ready", created_at: new Date(1_000) }),
    );
    expect((await delayedManager.dequeue())?.id).toBe("message-ready");
    await delayedManager.ack("message-ready");
    now = 2_000;
    expect(await delayedManager.dequeue()).toBeNull();

    await delayedManager.commitDefer?.("message-account-busy", claimed.claim_token);
    await delayedManager.releaseDefer?.("message-account-busy", claimed.claim_token);
    now = 1_999;
    expect(await delayedManager.dequeue()).toBeNull();
    now = 2_000;
    const retried = await delayedManager.dequeue();
    expect(retried?.attempts).toBe(0);
    expect(retried?.deferral).toEqual({
      reason: "personal_codex_account_in_use",
      first_deferred_at: new Date(1_000),
      not_before: new Date(2_000),
      count: 1,
      prepared: false,
    });
  });

  test("typed defer commit reconciles Redis reply loss without charging an attempt", async () => {
    const replyLossRedis = new AppliedThenRejectedTypedCommitRedis();
    const replyLossManager = createQueueManager(replyLossRedis as unknown as Redis, config, { now: () => 1_000 });
    await replyLossManager.enqueue(
      createJob({ id: "typed-reply-loss", session_key: "session-reply-loss", created_at: new Date(1_000) }),
    );
    const claimed = await replyLossManager.dequeue();
    if (!claimed) throw new Error("expected typed reply-loss claim");
    await replyLossManager.prepareDefer?.(claimed.id, claimed.claim_token, {
      reason: "personal_codex_account_in_use",
      notBefore: new Date(1_000),
    });

    await expect(replyLossManager.commitDefer?.(claimed.id, claimed.claim_token)).resolves.toBeUndefined();
    await replyLossManager.releaseDefer?.(claimed.id, claimed.claim_token);
    expect((await replyLossManager.dequeue())?.attempts).toBe(0);
  });

  test("prepared contention cancellation is claim-fenced and cannot delete a later claim", async () => {
    await manager.enqueue(createJob({ id: "message-cancel-busy", session_key: "session-cancel-busy" }));
    const firstClaim = await manager.dequeue();
    if (!firstClaim) throw new Error("expected first claim");
    await manager.prepareDefer?.("message-cancel-busy", firstClaim.claim_token, {
      reason: "personal_codex_account_in_use",
      notBefore: new Date(0),
    });
    await manager.commitDefer?.("message-cancel-busy", firstClaim.claim_token);
    await manager.releaseDefer?.("message-cancel-busy", firstClaim.claim_token);
    const secondClaim = await manager.dequeue();
    if (!secondClaim) throw new Error("expected second claim");

    await expect(manager.discardPreparedDefer?.("message-cancel-busy", firstClaim.claim_token)).rejects.toThrow(
      "lost claim",
    );
    expect(await redis.sismember("queue:active_set", "message-cancel-busy")).toBe(1);
    await manager.ack(secondClaim.id);
  });

  test("claim-fenced cancellation removes a committed exclusive handoff before it can run", async () => {
    await manager.enqueue(createJob({ id: "message-cancel-committed", session_key: "session-cancel-committed" }));
    const claim = await manager.dequeue();
    if (!claim) throw new Error("expected committed cancellation claim");
    await manager.prepareDefer?.(claim.id, claim.claim_token, {
      reason: "personal_codex_account_in_use",
      notBefore: new Date(0),
    });
    await manager.commitDefer?.(claim.id, claim.claim_token);
    expect(await manager.dequeue()).toBeNull();

    await expect(manager.discardPreparedDefer?.(claim.id, claim.claim_token)).resolves.toBeUndefined();
    expect(await redis.sismember("queue:active_set", claim.id)).toBe(0);
    expect(await redis.zscore("queue:pending", claim.id)).toBeNull();
    expect(await redis.get(`queue:job:${claim.id}`)).toBeNull();
  });

  test("release reply loss reconciles after an immediate reclaim without touching the new claim", async () => {
    const racedRedis = new ReleasedThenReclaimedThenRejectedRedis();
    const racedManager = createQueueManager(racedRedis as unknown as Redis, config);
    await racedManager.enqueue(createJob({ id: "release-reclaimed", session_key: "session-release-reclaimed" }));
    const claim = await racedManager.dequeue();
    if (!claim) throw new Error("expected release-reclaimed claim");
    await racedManager.prepareDefer?.(claim.id, claim.claim_token, {
      reason: "personal_codex_account_in_use",
      notBefore: new Date(0),
    });
    await racedManager.commitDefer?.(claim.id, claim.claim_token);

    await expect(racedManager.releaseDefer?.(claim.id, claim.claim_token)).resolves.toBeUndefined();
    expect(await racedRedis.sismember("queue:active_set", claim.id)).toBe(1);
    expect(await racedRedis.zscore("queue:pending", claim.id)).toBeNull();
    expect(await racedRedis.get(`queue:job:${claim.id}`)).not.toBeNull();
  });

  test("defer rejects missing durable job data instead of reporting a queued settlement", async () => {
    await manager.enqueue(createJob({ id: "message-missing-defer", session_key: "session-missing-defer" }));
    const claimed = await manager.dequeue();
    if (!claimed) throw new Error("expected claimed job");
    await redis.del("queue:job:message-missing-defer");

    await expect(manager.defer(claimed.id, claimed.claim_token)).rejects.toThrow("lost active job");
  });

  test("defer preserves active membership when Redis rejects before the atomic transfer", async () => {
    const rejectedRedis = new RejectedBeforeDeferRedis();
    const rejectedManager = createQueueManager(rejectedRedis as unknown as Redis, config);
    await rejectedManager.enqueue(createJob({ id: "message-defer-rejected", session_key: "session-deferred" }));
    const claimed = await rejectedManager.dequeue();
    expect(claimed?.id).toBe("message-defer-rejected");
    if (!claimed) throw new Error("expected claimed job");

    await expect(rejectedManager.defer("message-defer-rejected", claimed.claim_token)).rejects.toThrow(
      "defer failed before Redis commit",
    );

    expect(await rejectedRedis.sismember("queue:active_set", "message-defer-rejected")).toBe(1);
    expect(await rejectedRedis.zscore("queue:pending", "message-defer-rejected")).toBeNull();
  });

  test("defer reconciles Redis reply loss after the atomic transfer", async () => {
    const ambiguousRedis = new AppliedThenRejectedDeferRedis();
    const ambiguousManager = createQueueManager(ambiguousRedis as unknown as Redis, config);
    await ambiguousManager.enqueue(createJob({ id: "message-defer-ambiguous", session_key: "session-deferred" }));
    const claimed = await ambiguousManager.dequeue();
    expect(claimed?.id).toBe("message-defer-ambiguous");
    if (!claimed) throw new Error("expected claimed job");

    await expect(ambiguousManager.defer("message-defer-ambiguous", claimed.claim_token)).resolves.toBeUndefined();

    expect(await ambiguousRedis.sismember("queue:active_set", "message-defer-ambiguous")).toBe(0);
    expect(await ambiguousRedis.zscore("queue:pending", "message-defer-ambiguous")).toBe("0");
    expect((await ambiguousManager.dequeue())?.id).toBe("message-defer-ambiguous");
  });

  test("defer reconciles its immutable receipt when another worker reclaims before the lost reply", async () => {
    const racedRedis = new AppliedThenReclaimedThenRejectedDeferRedis();
    const racedManager = createQueueManager(racedRedis as unknown as Redis, config);
    await racedManager.enqueue(createJob({ id: "message-defer-reclaimed", session_key: "session-deferred" }));
    const claimed = await racedManager.dequeue();
    expect(claimed?.id).toBe("message-defer-reclaimed");
    if (!claimed) throw new Error("expected claimed job");

    await expect(racedManager.defer("message-defer-reclaimed", claimed.claim_token)).resolves.toBeUndefined();

    expect(await racedRedis.sismember("queue:active_set", "message-defer-reclaimed")).toBe(1);
    expect(await racedRedis.zscore("queue:pending", "message-defer-reclaimed")).toBeNull();
  });

  test("defer scopes ambiguous retries to their claim when a later claim also defers", async () => {
    const racedRedis = new AppliedThenRejectedWithReceiptReadFailureRedis();
    const racedManager = createQueueManager(racedRedis as unknown as Redis, config);
    await racedManager.enqueue(createJob({ id: "message-defer-retry", session_key: "session-deferred" }));
    const firstClaim = await racedManager.dequeue();
    expect(firstClaim?.id).toBe("message-defer-retry");
    if (!firstClaim) throw new Error("expected first claimed job");

    await expect(racedManager.defer("message-defer-retry", firstClaim.claim_token)).rejects.toThrow(
      "defer reply lost after Redis commit",
    );
    const secondClaim = await racedManager.dequeue();
    expect(secondClaim?.claim_token).not.toBe(firstClaim?.claim_token);
    if (!secondClaim) throw new Error("expected second claimed job");

    await expect(racedManager.defer("message-defer-retry", firstClaim.claim_token)).resolves.toBeUndefined();
    expect(await racedRedis.sismember("queue:active_set", "message-defer-retry")).toBe(1);
    expect(await racedRedis.zscore("queue:pending", "message-defer-retry")).toBeNull();

    await expect(racedManager.defer("message-defer-retry", secondClaim.claim_token)).resolves.toBeUndefined();
    expect(await racedRedis.sismember("queue:active_set", "message-defer-retry")).toBe(0);
    expect(await racedRedis.zscore("queue:pending", "message-defer-retry")).toBe("0");
  });

  test("enqueue repairs stale membership after job data expiry", async () => {
    await manager.enqueue(
      createJob({
        id: "message-1",
        payload: { version: "expired" },
        created_at: new Date(1000),
      }),
    );
    await redis.del("queue:job:message-1");

    await manager.enqueue(
      createJob({
        id: "message-1",
        payload: { version: "replacement" },
        created_at: new Date(2000),
      }),
    );

    expect(await redis.zscore("queue:pending", "message-1")).toBe("2000");
    expect((await manager.dequeue())?.payload).toEqual({ version: "replacement" });
    expect(redis.publishedMessages).toHaveLength(2);
  });

  test("enqueue reconciles a committed deterministic job after it is acked before the Redis reply arrives", async () => {
    const ambiguousRedis = new AppliedThenRejectedEnqueueRedis();
    const ambiguousManager = createQueueManager(ambiguousRedis as unknown as Redis, config);
    const job = createJob({
      id: "deterministic-message-1",
      session_key: "session-1",
      payload: { version: "only" },
      created_at: new Date(1000),
    });

    await expect(ambiguousManager.enqueue(job)).resolves.toBeUndefined();

    expect(await ambiguousManager.dequeue()).toBeNull();
    // Still a digest and nothing but a digest, now followed by the per-structure
    // repair this enqueue performed, which the reply-loss path reports from.
    expect(await ambiguousRedis.get("queue:enqueue_receipt:deterministic-message-1")).toMatch(/^[a-f0-9]{64}:\d+:\d+$/);
    expect(await ambiguousRedis.get("queue:enqueue_receipt:deterministic-message-1")).not.toContain("only");
    expect(ambiguousRedis.publishedMessages).toEqual([{ channel: QUEUE_WAKE_CHANNEL, message: QUEUE_WAKE_MESSAGE }]);
  });

  test("dequeue returns null when empty", async () => {
    const dequeued = await manager.dequeue();
    expect(dequeued).toBeNull();
  });

  test("blocking dequeue wakes immediately when a job is enqueued", async () => {
    const waiting = manager.dequeueBlocking?.({ timeoutMs: 1000 });
    await Bun.sleep(5);

    await manager.enqueue(createJob({ id: "wake-job", session_key: "wake-session" }));

    expect((await waiting)?.id).toBe("wake-job");
  });

  test("wake subscriber shutdown disconnects once and settles all active waiters", async () => {
    const waiting = Promise.all([
      manager.dequeueBlocking?.({ timeoutMs: 1000 }),
      manager.dequeueBlocking?.({ timeoutMs: 1000 }),
    ]);
    await Bun.sleep(5);
    expect(redis.duplicateClients).toHaveLength(1);

    await manager.shutdownWakeSubscriber?.();

    expect(await waiting).toEqual([null, null]);
    expect(redis.duplicateClients[0]?.disconnectCalls).toBe(1);
    expect(await manager.dequeueBlocking?.({ timeoutMs: 10 })).toBeNull();
    expect(redis.duplicateClients).toHaveLength(1);

    await manager.shutdownWakeSubscriber?.();
    expect(redis.duplicateClients[0]?.disconnectCalls).toBe(1);
  });

  test("failed wake subscription disconnects its duplicate without leaving a waiter", async () => {
    redis.failNextSubscribe();

    await expect(manager.dequeueBlocking?.({ timeoutMs: 1000 })).rejects.toThrow("subscribe failed");

    expect(redis.duplicateClients).toHaveLength(1);
    expect(redis.duplicateClients[0]?.disconnectCalls).toBe(1);
    expect(await manager.dequeueBlocking?.({ timeoutMs: 10 })).toBeNull();
    expect(redis.duplicateClients).toHaveLength(2);
    await manager.shutdownWakeSubscriber?.();
    expect(redis.duplicateClients[1]?.disconnectCalls).toBe(1);
  });

  test("blocking dequeue times out and aborts without claiming a job", async () => {
    let timedOut = false;
    const timeout = manager.dequeueBlocking?.({ timeoutMs: 20 }).then((job) => {
      timedOut = true;
      return job;
    });
    await Bun.sleep(5);
    expect(timedOut).toBe(false);
    expect(await timeout).toBeNull();

    const abortController = new AbortController();
    const aborted = manager.dequeueBlocking?.({
      signal: abortController.signal,
      timeoutMs: 1000,
    });
    abortController.abort();
    expect(await aborted).toBeNull();
  });

  test("blocking dequeue preserves FIFO order across wake-ups", async () => {
    const firstWaiting = manager.dequeueBlocking?.({ timeoutMs: 1000 });
    await Bun.sleep(5);
    await manager.enqueue(createJob({ id: "first", session_key: "session-1", created_at: new Date(1000) }));
    await manager.enqueue(createJob({ id: "second", session_key: "session-2", created_at: new Date(2000) }));

    expect((await firstWaiting)?.id).toBe("first");
    expect((await manager.dequeueBlocking?.({ timeoutMs: 1000 }))?.id).toBe("second");
  });

  test("blocking dequeue waits for ack when the next job belongs to an active session", async () => {
    await manager.enqueue(createJob({ id: "active", session_key: "same-session", created_at: new Date(1000) }));
    await manager.enqueue(createJob({ id: "blocked", session_key: "same-session", created_at: new Date(2000) }));
    expect((await manager.dequeue())?.id).toBe("active");

    let settled = false;
    const waiting = manager.dequeueBlocking?.({ timeoutMs: 1000 }).then((job) => {
      settled = true;
      return job;
    });
    await Bun.sleep(10);
    expect(settled).toBe(false);

    await manager.ack("active");
    expect((await waiting)?.id).toBe("blocked");
  });

  test("holds same-session jobs until the active job is acknowledged", async () => {
    const job1 = createJob({
      id: "job-1",
      session_key: "session-1",
      created_at: new Date(1000),
    });
    const job2 = createJob({
      id: "job-2",
      session_key: "session-1",
      created_at: new Date(2000),
    });

    await manager.enqueue(job1);
    await manager.enqueue(job2);

    const first = await manager.dequeue();
    expect(first?.id).toBe("job-1");

    const second = await manager.dequeue();
    expect(second).toBeNull();

    await manager.ack("job-1");
    const retry = await manager.dequeue();
    expect(retry?.id).toBe("job-2");
  });

  test("skips a blocked session and dequeues the next available session", async () => {
    const job1 = createJob({
      id: "job-1",
      session_key: "session-1",
      created_at: new Date(1000),
    });
    const job2 = createJob({
      id: "job-2",
      session_key: "session-1",
      created_at: new Date(2000),
    });
    const job3 = createJob({
      id: "job-3",
      session_key: "session-2",
      created_at: new Date(3000),
    });

    await manager.enqueue(job1);
    await manager.enqueue(job2);
    await manager.enqueue(job3);

    const first = await manager.dequeue();
    expect(first?.id).toBe("job-1");

    const second = await manager.dequeue();
    expect(second?.id).toBe("job-3");
  });

  test("global cap: limits concurrent jobs", async () => {
    const limitedConfig: QueueConfig = {
      global_max_active: 2,
      poll_interval_ms: 100,
    };
    const limitedManager = createQueueManager(redis as unknown as Redis, limitedConfig);

    // Create 3 jobs in different sessions
    const jobs = [
      createJob({ id: "j1", session_key: "s1", created_at: new Date(1000) }),
      createJob({ id: "j2", session_key: "s2", created_at: new Date(2000) }),
      createJob({ id: "j3", session_key: "s3", created_at: new Date(3000) }),
    ];

    for (const job of jobs) {
      await limitedManager.enqueue(job);
    }

    // Dequeue first two
    const first = await limitedManager.dequeue();
    expect(first).not.toBeNull();
    const second = await limitedManager.dequeue();
    expect(second).not.toBeNull();

    // Third should fail due to global cap
    const third = await limitedManager.dequeue();
    expect(third).toBeNull();
  });

  test("global cap: workers sharing one Redis never claim more than the derived cap together", async () => {
    // Two workers at 2 slots each: the cap is deriveQueueGlobalMaxActive(2, 2) = 4.
    const sharedConfig: QueueConfig = { global_max_active: deriveQueueGlobalMaxActive(2, 2), poll_interval_ms: 100 };
    const workerA = createQueueManager(redis as unknown as Redis, sharedConfig);
    const workerB = createQueueManager(redis as unknown as Redis, sharedConfig);
    for (let i = 0; i < 6; i++) {
      await workerA.enqueue(createJob({ id: `j${i}`, session_key: `s${i}`, created_at: new Date(1000 + i) }));
    }

    // Alternate claims between the workers. MockRedis's Lua stand-in is not
    // atomic, so concurrent claims are proven on a real Redis instead
    // (queue-manager-shared-cap.integration.test.ts).
    const claims = [];
    for (let i = 0; i < 3; i++) {
      claims.push(await workerA.dequeue(), await workerB.dequeue());
    }

    expect(claims.filter((job) => job !== null)).toHaveLength(4);
    expect((await workerB.getStats()).active_count).toBe(4);
    expect(await workerA.getRemainingCapacity()).toBe(0);
  });

  test("nack returns job to queue for retry", async () => {
    const job = createJob({ id: "job-1", session_key: "session-1" });
    await manager.enqueue(job);

    const dequeued = await manager.dequeue();
    expect(dequeued?.id).toBe("job-1");

    // Nack the job
    await manager.nack("job-1");

    // Job should be available again
    const retry = await manager.dequeue();
    expect(retry).not.toBeNull();
    expect(retry?.id).toBe("job-1");
  });

  test("getStats returns correct statistics", async () => {
    const job1 = createJob({
      id: "j1",
      session_key: "s1",
      created_at: new Date(1000),
    });
    const job2 = createJob({
      id: "j2",
      session_key: "s1",
      created_at: new Date(2000),
    });
    const job3 = createJob({
      id: "j3",
      session_key: "s2",
      created_at: new Date(3000),
    });

    await manager.enqueue(job1);
    await manager.enqueue(job2);
    await manager.enqueue(job3);

    // Dequeue one from each session
    await manager.dequeue();

    const stats = await manager.getStats();
    expect(stats.active_count).toBe(1);
    expect(stats.depth).toBe(2);
    expect(stats.lanes).toEqual({});
  });

  test("different sessions can run concurrently", async () => {
    const job1 = createJob({
      id: "j1",
      session_key: "s1",
      created_at: new Date(1000),
    });
    const job2 = createJob({
      id: "j2",
      session_key: "s2",
      created_at: new Date(2000),
    });

    await manager.enqueue(job1);
    await manager.enqueue(job2);

    const first = await manager.dequeue();
    const second = await manager.dequeue();

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    // Both sessions have one job each, both should be dequeued
    const ids = [first?.id, second?.id].sort();
    expect(ids).toEqual(["j1", "j2"]);
  });

  test("concurrent dequeue callers cannot claim the same pending job twice", async () => {
    const racingRedis = new ZremRaceRedis();
    const racingManager = createQueueManager(racingRedis as unknown as Redis, config);
    await racingManager.enqueue(createJob({ id: "job-1", session_key: "session-1" }));

    const [first, second] = await Promise.all([racingManager.dequeue(), racingManager.dequeue()]);

    const claimed = [first?.id, second?.id].filter(Boolean);
    expect(claimed).toEqual(["job-1"]);
    expect([first, second].filter((job) => job === null)).toHaveLength(1);
  });

  test("dequeue skips to next session when global cap race occurs", async () => {
    // Global cap = 2, fill one slot externally, leave room for one more
    const limitedConfig: QueueConfig = {
      global_max_active: 2,
      poll_interval_ms: 100,
    };
    const limitedManager = createQueueManager(redis as unknown as Redis, limitedConfig);

    // Create 3 jobs in different sessions
    const jobs = [
      createJob({ id: "j1", session_key: "s1", created_at: new Date(1000) }),
      createJob({ id: "j2", session_key: "s2", created_at: new Date(2000) }),
      createJob({ id: "j3", session_key: "s3", created_at: new Date(3000) }),
    ];

    for (const job of jobs) {
      await limitedManager.enqueue(job);
    }

    // Dequeue first two (fills global cap of 2)
    const first = await limitedManager.dequeue();
    expect(first).not.toBeNull();
    const second = await limitedManager.dequeue();
    expect(second).not.toBeNull();

    // Third should fail (global cap full)
    const third = await limitedManager.dequeue();
    expect(third).toBeNull();

    // Ack one job to free a slot
    if (!first) throw new Error("expected first job");
    await limitedManager.ack(first.id);

    // Now the remaining job should be dequeued.
    const fourth = await limitedManager.dequeue();
    expect(fourth).not.toBeNull();
    expect(fourth?.id).toBe("j3");
  });

  test("getRemainingCapacity returns correct value", async () => {
    const limitedConfig: QueueConfig = {
      global_max_active: 3,
      poll_interval_ms: 100,
    };
    const limitedManager = createQueueManager(redis as unknown as Redis, limitedConfig);

    // Cast to access getRemainingCapacity
    expect(await limitedManager.getRemainingCapacity()).toBe(3);

    const job1 = createJob({ id: "j1", session_key: "s1" });
    await limitedManager.enqueue(job1);
    await limitedManager.dequeue();

    expect(await limitedManager.getRemainingCapacity()).toBe(2);

    await limitedManager.ack("j1");
    expect(await limitedManager.getRemainingCapacity()).toBe(3);
  });

  test("getStats prunes active set entries whose job data has expired", async () => {
    // Plant a live active job (via the normal claim path).
    const liveJob = createJob({ id: "live-1", session_key: "session-live" });
    await manager.enqueue(liveJob);
    const dequeued = await manager.dequeue();
    expect(dequeued?.id).toBe("live-1");

    // Simulate orphans appearing AFTER claim: active set entries with no
    // backing queue:job:<id> hash (e.g. TTL expired, or a crash dropped the
    // payload). Inject them directly so getStats — not the Lua claim — has
    // to do the cleanup.
    await redis.sadd("queue:active_set", "orphan-job-1");
    await redis.sadd("queue:active_set", "orphan-job-2");

    // Pre-condition: three entries in the active set.
    expect((await redis.smembers("queue:active_set")).sort()).toEqual(["live-1", "orphan-job-1", "orphan-job-2"]);

    // getStats() goes through pruneMissingActiveJobs() — orphans should drop.
    const stats = await manager.getStats();
    expect(stats.active_count).toBe(1);
    expect(await redis.smembers("queue:active_set")).toEqual(["live-1"]);
  });

  test("dequeue Lua script cleans active orphans before evaluating capacity", async () => {
    // global_max_active = 2; pre-fill active set with 2 orphans (no job-data).
    // Without the orphan-cleanup branch in CLAIM_NEXT_JOB_SCRIPT, the queue
    // would report full and refuse the pending job forever.
    const limitedConfig: QueueConfig = {
      global_max_active: 2,
      poll_interval_ms: 100,
    };
    const limitedManager = createQueueManager(redis as unknown as Redis, limitedConfig);

    await redis.sadd("queue:active_set", "ghost-a");
    await redis.sadd("queue:active_set", "ghost-b");

    const job = createJob({ id: "real-1", session_key: "fresh-session" });
    await limitedManager.enqueue(job);

    const dequeued = await limitedManager.dequeue();
    expect(dequeued?.id).toBe("real-1");

    // Ghosts must be gone; only the real job is active.
    expect(await redis.smembers("queue:active_set")).toEqual(["real-1"]);
  });

  test("recoverStaleEntries requeues running active jobs back to pending in startup mode", async () => {
    const job = createJob({ id: "stuck-1", session_key: "session-stuck" });
    await manager.enqueue(job);

    // Move job into the active set, simulating a worker crash mid-flight.
    const dequeued = await manager.dequeue();
    expect(dequeued?.id).toBe("stuck-1");
    expect(await redis.smembers("queue:active_set")).toEqual(["stuck-1"]);

    // Startup recovery: run is still "running" in DB, so it should be
    // re-enqueued (active -> pending) and re-claimable on next dequeue.
    const checkRun = async (_runId: string) => true;
    const moved = await manager.recoverStaleEntries(checkRun, { requeueRunning: true });
    expect(moved).toBe(1);

    expect(await redis.smembers("queue:active_set")).toEqual([]);
    const reclaimed = await manager.dequeue();
    expect(reclaimed?.id).toBe("stuck-1");
  });

  test("startup requeue keeps a running job in one queue index at every step", async () => {
    // The orphan-session watchdog reads queue membership to decide which chats
    // are alive. A job briefly in neither index would read as an orphaned chat.
    class IndexWatchingRedis extends MockRedis {
      readonly outsideBothIndexes: string[] = [];
      override async srem(key: string, member: string): Promise<number> {
        const removed = await super.srem(key, member);
        const pending = (await this.zrange("queue:pending", 0, -1)).includes(member);
        const active = (await this.smembers("queue:active_set")).includes(member);
        if (!pending && !active && (await this.get(`queue:job:${member}`))) this.outsideBothIndexes.push(member);
        return removed;
      }
    }
    const watched = new IndexWatchingRedis();
    const watchedManager = createQueueManager(watched as unknown as Redis, config);
    await watchedManager.enqueue(createJob({ id: "restart-1", session_key: "session-restart" }));
    await watchedManager.dequeue();

    expect(await watchedManager.recoverStaleEntries(async () => true, { requeueRunning: true })).toBe(1);

    expect(watched.outsideBothIndexes).toEqual([]);
    expect(await watched.zrange("queue:pending", 0, -1)).toEqual(["restart-1"]);
  });

  test("recoverStaleEntries leaves a running job alone while another live worker owns it", async () => {
    let slept = 0;
    const ownedManager = createQueueManager(redis as unknown as Redis, config, {
      sleep: async () => {
        slept++;
      },
    });
    await ownedManager.enqueue(createJob({ id: "live-1", session_key: "session-live" }));
    await ownedManager.dequeue();

    const moved = await ownedManager.recoverStaleEntries(async () => true, {
      requeueRunning: true,
      isOwned: async () => true,
    });

    expect(moved).toBe(0);
    expect(slept).toBe(0);
    expect(await redis.smembers("queue:active_set")).toEqual(["live-1"]);
    expect(await ownedManager.dequeue()).toBeNull();
  });

  test("recoverStaleEntries keeps an owned job whose session is not marked running yet", async () => {
    const ownedManager = createQueueManager(redis as unknown as Redis, config, { sleep: async () => undefined });
    await ownedManager.enqueue(createJob({ id: "just-claimed", session_key: "session-claimed" }));
    await ownedManager.dequeue();

    // The other worker claimed it a moment ago; its session row still says queued.
    const moved = await ownedManager.recoverStaleEntries(async () => false, {
      requeueRunning: true,
      isOwned: async () => true,
    });

    expect(moved).toBe(0);
    expect(await redis.smembers("queue:active_set")).toEqual(["just-claimed"]);
    expect(await redis.get("queue:job:just-claimed")).not.toBeNull();
  });

  test("recoverStaleEntries requeues an unowned running job only after the recheck wait", async () => {
    const owned = new Set<string>();
    const sleeps: number[] = [];
    const recheckManager = createQueueManager(redis as unknown as Redis, config, {
      sleep: async (ms) => {
        sleeps.push(ms);
        // A live worker claimed "late-1" just before recovery and takes its lock during the wait.
        owned.add("late-1");
      },
    });
    await recheckManager.enqueue(createJob({ id: "late-1", session_key: "session-late" }));
    await recheckManager.enqueue(createJob({ id: "orphan-1", session_key: "session-orphan" }));
    await recheckManager.dequeue();
    await recheckManager.dequeue();

    const moved = await recheckManager.recoverStaleEntries(async () => true, {
      requeueRunning: true,
      isOwned: async (jobId) => owned.has(jobId),
    });

    expect(sleeps).toEqual([RECOVERY_OWNERSHIP_RECHECK_MS]);
    expect(moved).toBe(1);
    expect(await redis.smembers("queue:active_set")).toEqual(["late-1"]);
    expect((await recheckManager.dequeue())?.id).toBe("orphan-1");
  });

  test("recoverStaleEntries skips an unowned job that finished during the recheck wait", async () => {
    const finishingManager = createQueueManager(redis as unknown as Redis, config, {
      sleep: async () => {
        await finishingManager.ack("done-1");
      },
    });
    await finishingManager.enqueue(createJob({ id: "done-1", session_key: "session-done" }));
    await finishingManager.dequeue();

    const moved = await finishingManager.recoverStaleEntries(async () => true, {
      requeueRunning: true,
      isOwned: async () => false,
    });

    expect(moved).toBe(0);
    expect(await finishingManager.dequeue()).toBeNull();
  });

  test("recoverStaleEntries keeps a just-claimed queued job that takes its lock during the recheck wait", async () => {
    let locked = false;
    const sleeps: number[] = [];
    const claimManager = createQueueManager(redis as unknown as Redis, config, {
      sleep: async (ms) => {
        sleeps.push(ms);
        locked = true;
      },
    });
    await claimManager.enqueue(createJob({ id: "claimed-1", session_key: "session-claimed" }));
    await claimManager.dequeue();

    // The session still says `queued`: the claiming worker has not marked it running yet.
    const moved = await claimManager.recoverStaleEntries(async () => false, {
      requeueRunning: true,
      isOwned: async () => locked,
    });

    expect(sleeps).toEqual([RECOVERY_OWNERSHIP_RECHECK_MS]);
    expect(moved).toBe(0);
    expect(await redis.smembers("queue:active_set")).toEqual(["claimed-1"]);
    expect(await redis.get("queue:job:claimed-1")).not.toBeNull();
  });

  test("recoverStaleEntries removes an unowned not-running job only after the recheck wait", async () => {
    const events: string[] = [];
    const staleManager = createQueueManager(redis as unknown as Redis, config, {
      sleep: async () => {
        events.push(`slept:${(await redis.get("queue:job:stale-1")) !== null}`);
      },
    });
    await staleManager.enqueue(createJob({ id: "stale-1", session_key: "session-stale" }));
    await staleManager.dequeue();

    const moved = await staleManager.recoverStaleEntries(async () => false, {
      requeueRunning: true,
      isOwned: async () => false,
    });

    expect(events).toEqual(["slept:true"]);
    expect(moved).toBe(1);
    expect(await redis.smembers("queue:active_set")).toEqual([]);
    expect(await redis.get("queue:job:stale-1")).toBeNull();
  });

  test("recoverStaleEntries recovers a stranded contention handoff once its worker no longer owns it", async () => {
    let now = 1_000;
    const handoffManager = createQueueManager(redis as unknown as Redis, config, {
      now: () => now,
      sleep: async () => undefined,
    });
    await handoffManager.enqueue(
      createJob({ id: "handoff-1", session_key: "session-handoff", created_at: new Date(now) }),
    );
    const claimed = await handoffManager.dequeue();
    if (!claimed) throw new Error("expected handoff claim");
    await handoffManager.prepareDefer?.(claimed.id, claimed.claim_token, {
      reason: "personal_codex_account_in_use",
      notBefore: new Date(2_000),
    });
    // A draining worker committed the defer, then stopped before releasing it.
    await handoffManager.commitDefer?.(claimed.id, claimed.claim_token);
    expect(await redis.smembers("queue:active_set")).toEqual(["handoff-1"]);

    const moved = await handoffManager.recoverStaleEntries(async () => false, {
      requeueRunning: true,
      isOwned: async () => false,
    });

    expect(moved).toBe(1);
    expect(await redis.smembers("queue:active_set")).toEqual([]);
    now = 2_000;
    expect((await handoffManager.dequeue())?.id).toBe("handoff-1");
  });

  test("recoverStaleEntries skips while another worker holds the recovery lease, and frees its own", async () => {
    await manager.enqueue(createJob({ id: "orphan-2", session_key: "session-orphan-2" }));
    await manager.dequeue();
    const lockAware = createQueueManager(redis as unknown as Redis, config, { sleep: async () => undefined });
    const options = { requeueRunning: true, isOwned: async () => false };

    await redis.set(RECOVERY_LEASE_KEY, "other-worker", "PX", 60_000, "NX");
    expect(await lockAware.recoverStaleEntries(async () => true, options)).toBe(0);
    expect(await redis.smembers("queue:active_set")).toEqual(["orphan-2"]);

    await redis.del(RECOVERY_LEASE_KEY);
    expect(await lockAware.recoverStaleEntries(async () => true, options)).toBe(1);
    expect(await redis.get(RECOVERY_LEASE_KEY)).toBeNull();
  });

  test("startup recovery commits a prepared contention handoff even after the session reached queued", async () => {
    let now = 1_000;
    const delayedManager = createQueueManager(redis as unknown as Redis, config, { now: () => now });
    await delayedManager.enqueue(
      createJob({ id: "prepared-1", session_key: "session-prepared", created_at: new Date(now) }),
    );
    const claimed = await delayedManager.dequeue();
    if (!claimed) throw new Error("expected prepared claim");
    await delayedManager.prepareDefer?.(claimed.id, claimed.claim_token, {
      reason: "personal_codex_account_in_use",
      notBefore: new Date(2_000),
    });

    const moved = await delayedManager.recoverStaleEntries(async () => false, { requeueRunning: true });
    expect(moved).toBe(1);
    expect(await redis.smembers("queue:active_set")).toEqual([]);
    expect(await delayedManager.dequeue()).toBeNull();
    now = 2_000;
    const recovered = await delayedManager.dequeue();
    expect(recovered?.id).toBe("prepared-1");
    expect(recovered?.deferral?.prepared).toBe(false);
    expect(recovered?.attempts).toBe(0);
  });

  test("recoverStaleEntries cleans active jobs whose run is no longer running", async () => {
    const job = createJob({ id: "dead-1", session_key: "session-dead" });
    await manager.enqueue(job);
    await manager.dequeue();
    expect(await redis.smembers("queue:active_set")).toEqual(["dead-1"]);

    // Watchdog sweep: run says not-running → entry should be cleaned, job data
    // removed, and active set drained.
    const checkRun = async (_runId: string) => false;
    const cleaned = await manager.recoverStaleEntries(checkRun);
    expect(cleaned).toBe(1);

    expect(await redis.smembers("queue:active_set")).toEqual([]);
    expect(await redis.get("queue:job:dead-1")).toBeNull();

    // No requeue happened — pending stays empty.
    const next = await manager.dequeue();
    expect(next).toBeNull();
  });

  describe("silent queue-job payload loss becomes one structured event", () => {
    type Warning = { msg: string; extra?: Record<string, unknown> };

    function managerWithCapturedWarnings(client: MockRedis = redis): {
      queue: QueueManager;
      warnings: Warning[];
    } {
      const warnings: Warning[] = [];
      const queue = createQueueManager(client as unknown as Redis, config, {
        logger: { warn: (msg, extra) => warnings.push({ msg, extra }) },
      });
      return { queue, warnings };
    }

    function payloadEvents(warnings: Warning[]): Array<Record<string, unknown>> {
      return warnings
        .map((warning) => warning.extra ?? {})
        .filter((extra) => String(extra.event ?? "").startsWith("queue_job_payload_"));
    }

    test("an active membership whose payload is gone reports the active claim-script path", async () => {
      await redis.sadd("queue:active_set", "evicted-job");
      const { queue, warnings } = managerWithCapturedWarnings();

      expect(await queue.dequeue()).toBeNull();

      expect(payloadEvents(warnings)).toEqual([
        {
          event: "queue_job_payload_missing",
          queue_state: "active",
          detection_path: "claim_script",
          pruned_count: 1,
          replacement_accepted: false,
        },
      ]);
      expect(await redis.sismember("queue:active_set", "evicted-job")).toBe(0);
    });

    test("a pending membership whose payload is gone reports the pending claim-script path", async () => {
      await redis.zadd("queue:pending", 1000, "evicted-job");
      const { queue, warnings } = managerWithCapturedWarnings();

      expect(await queue.dequeue()).toBeNull();

      expect(payloadEvents(warnings)).toEqual([
        {
          event: "queue_job_payload_missing",
          queue_state: "pending",
          detection_path: "claim_script",
          pruned_count: 1,
          replacement_accepted: false,
        },
      ]);
      expect(await redis.zscore("queue:pending", "evicted-job")).toBeNull();
    });

    test("a payload lost between claim and load reports the claimed dequeue-load path", async () => {
      class LostAfterClaimRedis extends MockRedis {
        private claimed = false;
        override async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
          const reply = await super.eval(script, numKeys, ...args);
          if (numKeys === 2) this.claimed = true;
          return reply;
        }
        override async get(key: string): Promise<string | null> {
          if (this.claimed && key.startsWith("queue:job:")) return null;
          return super.get(key);
        }
      }
      const lossRedis = new LostAfterClaimRedis();
      const { queue, warnings } = managerWithCapturedWarnings(lossRedis);
      await queue.enqueue(createJob({ id: "job-1", session_key: "session-1" }));

      expect(await queue.dequeue()).toBeNull();

      expect(payloadEvents(warnings)).toEqual([
        {
          event: "queue_job_payload_missing",
          queue_state: "claimed",
          detection_path: "dequeue_load",
          pruned_count: 1,
          replacement_accepted: false,
        },
      ]);
      expect(await lossRedis.sismember("queue:active_set", "job-1")).toBe(0);
    });

    test("an enqueue that replaces stale membership reports the accepted replacement", async () => {
      await redis.zadd("queue:pending", 500, "message-1");
      await redis.zadd("queue:enqueue_times", 500, "message-1");
      const { queue, warnings } = managerWithCapturedWarnings();

      await queue.enqueue(createJob({ id: "message-1", session_key: "session-1", created_at: new Date(1000) }));

      expect(payloadEvents(warnings)).toEqual([
        {
          event: "queue_job_payload_missing",
          queue_state: "pending",
          detection_path: "enqueue_replacement",
          pruned_count: 1,
          replacement_accepted: true,
        },
      ]);
      expect(await redis.zscore("queue:pending", "message-1")).toBe("1000");
    });

    test("an enqueue replacing stale ACTIVE membership reports the active surface, not pending", async () => {
      await redis.sadd("queue:active_set", "message-1");
      const { queue, warnings } = managerWithCapturedWarnings();

      await queue.enqueue(createJob({ id: "message-1", session_key: "session-1", created_at: new Date(1000) }));

      expect(payloadEvents(warnings)).toEqual([
        {
          event: "queue_job_payload_missing",
          queue_state: "active",
          detection_path: "enqueue_replacement",
          pruned_count: 1,
          replacement_accepted: true,
        },
      ]);
      expect(await redis.sismember("queue:active_set", "message-1")).toBe(0);
    });

    test("an enqueue replacing stale membership in both structures reports each one once", async () => {
      await redis.zadd("queue:pending", 500, "message-1");
      await redis.sadd("queue:active_set", "message-1");
      const { queue, warnings } = managerWithCapturedWarnings();

      await queue.enqueue(createJob({ id: "message-1", session_key: "session-1", created_at: new Date(1000) }));

      expect(payloadEvents(warnings).map((event) => event.queue_state)).toEqual(["pending", "active"]);
    });

    test("a payload that is present but undecodable is reported as unusable, not as a loss", async () => {
      await redis.set("queue:job:broken-job", "{not json");
      await redis.zadd("queue:pending", 1000, "broken-job");
      const { queue, warnings } = managerWithCapturedWarnings();

      expect(await queue.dequeue()).toBeNull();

      expect(payloadEvents(warnings)).toEqual([
        {
          event: "queue_job_payload_unusable",
          queue_state: "pending",
          detection_path: "claim_script",
          pruned_count: 1,
        },
      ]);
    });

    test("the capacity sweep reports an active membership whose payload is gone", async () => {
      // `getStats`/`getRemainingCapacity` reach pruneMissingActiveJobs(), the
      // fourth declared detection path and the one the claim script never sees.
      await redis.sadd("queue:active_set", "evicted-job");
      await redis.sadd("queue:active_set", "second-evicted-job");
      const { queue, warnings } = managerWithCapturedWarnings();

      const stats = await queue.getStats();

      expect(stats.active_count).toBe(0);
      expect(payloadEvents(warnings)).toEqual([
        {
          event: "queue_job_payload_missing",
          queue_state: "active",
          detection_path: "active_prune",
          pruned_count: 2,
          replacement_accepted: false,
        },
      ]);
      expect(await redis.smembers("queue:active_set")).toEqual([]);
    });

    test("the capacity sweep stays silent when every active job still has its payload", async () => {
      const { queue, warnings } = managerWithCapturedWarnings();
      await queue.enqueue(createJob({ id: "job-1", session_key: "session-1" }));
      await queue.dequeue();

      expect(await queue.getRemainingCapacity()).toBe(config.global_max_active - 1);

      expect(payloadEvents(warnings)).toEqual([]);
    });

    test("a lost enqueue reply still reports the stale PENDING membership the receipt recorded", async () => {
      const lossRedis = new CommittedThenLostEnqueueReplyRedis();
      await lossRedis.zadd("queue:pending", 500, "message-1");
      const { queue, warnings } = managerWithCapturedWarnings(lossRedis);

      await queue.enqueue(createJob({ id: "message-1", session_key: "session-1", created_at: new Date(1000) }));

      expect(payloadEvents(warnings)).toEqual([
        {
          event: "queue_job_payload_missing",
          queue_state: "pending",
          detection_path: "enqueue_replacement",
          pruned_count: 1,
          replacement_accepted: true,
        },
      ]);
    });

    test("a lost enqueue reply still reports the stale ACTIVE membership the receipt recorded", async () => {
      const lossRedis = new CommittedThenLostEnqueueReplyRedis();
      await lossRedis.sadd("queue:active_set", "message-1");
      const { queue, warnings } = managerWithCapturedWarnings(lossRedis);

      await queue.enqueue(createJob({ id: "message-1", session_key: "session-1", created_at: new Date(1000) }));

      expect(payloadEvents(warnings)).toEqual([
        {
          event: "queue_job_payload_missing",
          queue_state: "active",
          detection_path: "enqueue_replacement",
          pruned_count: 1,
          replacement_accepted: true,
        },
      ]);
    });

    test("a lost enqueue reply on a clean queue reports nothing and still wakes the worker", async () => {
      const lossRedis = new CommittedThenLostEnqueueReplyRedis();
      const { queue, warnings } = managerWithCapturedWarnings(lossRedis);

      await queue.enqueue(createJob({ id: "message-1", session_key: "session-1", created_at: new Date(1000) }));

      expect(payloadEvents(warnings)).toEqual([]);
      expect(lossRedis.publishedMessages).toEqual([{ channel: QUEUE_WAKE_CHANNEL, message: QUEUE_WAKE_MESSAGE }]);
    });

    test("a bare-digest receipt from an earlier deployment still proves the committed write", async () => {
      const legacyRedis = new LegacyReceiptEnqueueRedis();
      await legacyRedis.zadd("queue:pending", 500, "message-1");
      const { queue, warnings } = managerWithCapturedWarnings(legacyRedis);

      await expect(
        queue.enqueue(createJob({ id: "message-1", session_key: "session-1", created_at: new Date(1000) })),
      ).resolves.toBeUndefined();

      // The digest still proves the write, so the enqueue reconciles. The
      // repair it performed is unrecoverable from a legacy receipt, and the
      // event stays silent rather than naming a surface it cannot know.
      expect(await legacyRedis.get("queue:enqueue_receipt:message-1")).toMatch(/^[a-f0-9]{64}$/);
      expect(payloadEvents(warnings)).toEqual([]);
      expect(legacyRedis.publishedMessages).toEqual([{ channel: QUEUE_WAKE_CHANNEL, message: QUEUE_WAKE_MESSAGE }]);
    });

    test("two concurrent capacity sweeps report one lost record once, not twice", async () => {
      const raceRedis = new ConcurrentActiveSweepRedis();
      await raceRedis.sadd("queue:active_set", "evicted-job");
      const { queue, warnings } = managerWithCapturedWarnings(raceRedis);

      const [first, second] = await Promise.all([queue.getStats(), queue.getStats()]);

      expect([first.active_count, second.active_count]).toEqual([0, 0]);
      expect(payloadEvents(warnings)).toEqual([
        {
          event: "queue_job_payload_missing",
          queue_state: "active",
          detection_path: "active_prune",
          pruned_count: 1,
          replacement_accepted: false,
        },
      ]);
    });

    test("a healthy enqueue and dequeue emits no payload event at all", async () => {
      const { queue, warnings } = managerWithCapturedWarnings();

      await queue.enqueue(createJob({ id: "job-1", session_key: "session-1" }));
      expect((await queue.dequeue())?.id).toBe("job-1");

      expect(payloadEvents(warnings)).toEqual([]);
    });
  });
});
