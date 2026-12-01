/**
 * Queue Manager: minimal Redis FIFO for v2 agent turns.
 *
 * The old session/global lane split existed for the multi-step DAG runtime.
 * v2 runs one agent turn per queued job and relies on the agent session row +
 * worker concurrency for coordination, so this manager keeps only:
 *   - a pending sorted set ordered by enqueue time
 *   - an active set for capacity, stats, and startup recovery
 *   - per-job JSON payload keys for recovery/orphan detection
 */

import { createHash, randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { createLogger, type Logger } from "@/shared/logger.ts";
import type { ClaimedQueueJob, QueueConfig, QueueDeferralReason, QueueJob, QueueStats } from "./types.ts";

const log = createLogger("queue-manager");

const JOB_DATA_PREFIX = "queue:job:";
const JOB_ENQUEUE_RECEIPT_PREFIX = "queue:enqueue_receipt:";
const JOB_DEFER_RECEIPT_PREFIX = "queue:defer_receipt:";
const PENDING_JOBS_KEY = "queue:pending";
const ACTIVE_JOBS_KEY = "queue:active_set";
const QUEUE_ENQUEUE_TIMES_KEY = "queue:enqueue_times";
const QUEUE_LATENCIES_KEY = "queue:latencies";
export const QUEUE_WAKE_CHANNEL = "queue:wake";
export const QUEUE_WAKE_MESSAGE = "ready";
const DEFAULT_QUEUE_BLOCK_TIMEOUT_MS = 5000;
type QueueWakeResult = "notified" | "timeout" | "aborted" | "cancelled" | "shutdown";

/**
 * Membership can outlive its `queue:job:*` payload — the payload carries a TTL
 * and a lost key is evicted or expired on its own, while the pending sorted set
 * and the active set carry none. Every path below already repaired that state;
 * none of them said so, so a turn whose payload vanished looked to every
 * observer like a turn that had never been enqueued. This is the one stable
 * event name for that fact, and the enum values are the whole vocabulary a
 * consumer has to match on.
 *
 * Scope, deliberately narrow: this sees a payload lost while its membership
 * survived. Losing both at once (a Redis restart inside the RDB window, a
 * flush) leaves nothing here to notice, and no signal from this module means
 * "no partial loss", never "no loss".
 */
const QUEUE_JOB_PAYLOAD_MISSING_EVENT = "queue_job_payload_missing";
/** A payload that is present but cannot be used is a serialization fault, not a loss. */
const QUEUE_JOB_PAYLOAD_UNUSABLE_EVENT = "queue_job_payload_unusable";
/** Redis structure the surviving membership was found in. */
type QueueJobPayloadMissingState = "active" | "pending" | "claimed";
/** Code path that observed the loss. */
type QueueJobPayloadMissingPath = "claim_script" | "dequeue_load" | "enqueue_replacement" | "active_prune";
/** Injectable sink so a test can assert the structured event without intercepting stderr. */
type QueueLogger = Pick<Logger, "warn">;

/**
 * One lost record yields one signal: every caller removes the orphaned
 * membership in the same step, so the same job id cannot be re-observed.
 * Fields stay bounded — no payload, no run/session identity, no user data.
 */
function logQueueJobPayloadMissing(
  logger: QueueLogger,
  input: {
    queueState: QueueJobPayloadMissingState;
    detectionPath: QueueJobPayloadMissingPath;
    prunedCount: number;
    replacementAccepted: boolean;
  },
): void {
  if (input.prunedCount <= 0) return;
  logger.warn("queue job payload missing while its membership survived", {
    event: QUEUE_JOB_PAYLOAD_MISSING_EVENT,
    queue_state: input.queueState,
    detection_path: input.detectionPath,
    pruned_count: input.prunedCount,
    replacement_accepted: input.replacementAccepted,
  });
}

/**
 * Distinct from a loss: the payload was there and could not be decoded, or
 * carried no session key. That is a producer/serialization fault and wants a
 * different fix, so it never borrows the loss event's name.
 */
function logQueueJobPayloadUnusable(
  logger: QueueLogger,
  queueState: QueueJobPayloadMissingState,
  prunedCount: number,
): void {
  if (prunedCount <= 0) return;
  logger.warn("queue job payload present but unusable", {
    event: QUEUE_JOB_PAYLOAD_UNUSABLE_EVENT,
    queue_state: queueState,
    detection_path: "claim_script" satisfies QueueJobPayloadMissingPath,
    pruned_count: prunedCount,
  });
}

/** The claim script's five-slot reply, parsed once at this process boundary. */
type ClaimNextJobReply = {
  jobId: string | null;
  activePruned: number;
  pendingPruned: number;
  pendingUnusable: number;
  activeUnusable: number;
};

function replyCount(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

/**
 * A claimed id must never be lost to a shape surprise: dropping it would leave
 * the job in the active set with nobody holding it. So a bare-string reply is
 * still read as a claim, and only an unrecognisable reply yields "no claim".
 */
function parseClaimNextJobReply(reply: unknown): ClaimNextJobReply {
  if (typeof reply === "string") {
    return {
      jobId: reply.length > 0 ? reply : null,
      activePruned: 0,
      pendingPruned: 0,
      pendingUnusable: 0,
      activeUnusable: 0,
    };
  }
  if (!Array.isArray(reply)) {
    return { jobId: null, activePruned: 0, pendingPruned: 0, pendingUnusable: 0, activeUnusable: 0 };
  }
  const claimed = reply[0];
  return {
    jobId: typeof claimed === "string" && claimed.length > 0 ? claimed : null,
    activePruned: replyCount(reply[1]),
    pendingPruned: replyCount(reply[2]),
    pendingUnusable: replyCount(reply[3]),
    activeUnusable: replyCount(reply[4]),
  };
}

/**
 * The enqueue script's three-slot reply: whether the payload landed, and the
 * stale membership it replaced, counted separately per Redis structure so the
 * caller never has to guess which surface lost its payload.
 */
type EnqueueJobReply = { accepted: boolean; pendingPruned: number; activePruned: number };

function parseEnqueueJobReply(reply: unknown): EnqueueJobReply {
  if (Array.isArray(reply)) {
    return {
      accepted: replyCount(reply[0]) === 1,
      pendingPruned: replyCount(reply[1]),
      activePruned: replyCount(reply[2]),
    };
  }
  return { accepted: replyCount(reply) === 1, pendingPruned: 0, activePruned: 0 };
}
/**
 * The enqueue receipt: a digest that proves the committed payload, plus the
 * per-structure membership this enqueue repaired. A receipt written by an
 * earlier deployment is a bare digest with no suffix and stays valid — the
 * digest is the proof, the repair counts are extra.
 */
type EnqueueReceipt = { digest: string; pendingPruned: number; activePruned: number };

function parseEnqueueReceipt(receipt: string | null): EnqueueReceipt | null {
  if (!receipt) return null;
  const [digest, pending, active] = receipt.split(":");
  if (!digest) return null;
  return { digest, pendingPruned: replyCount(pending), activePruned: replyCount(active) };
}

interface DeferOperation {
  nonce: string;
  receiptKey: string;
  score: number;
  inFlight: Promise<void> | null;
}
/** Keep last N latency samples for p95 calculation */
const MAX_LATENCY_SAMPLES = 200;
const ENQUEUE_JOB_SCRIPT = `
local job_key = KEYS[1]
local receipt_key = KEYS[2]
local pending_key = KEYS[3]
local active_key = KEYS[4]
local enqueue_times_key = KEYS[5]
local job_id = ARGV[1]
local serialized_job = ARGV[2]
local timestamp = ARGV[3]
local ttl_seconds = ARGV[4]
local serialized_digest = ARGV[5]

-- A message id is the durable queue identity. Retransmits may reach this
-- boundary before the worker persists the queued follow-up, so preserve the
-- first payload across both pending and active states.
local existing_job = redis.call("GET", job_key)
if existing_job then
  return {0, 0, 0}
end

-- Membership without job data is stale (TTL expiry/crash). Match dequeue and
-- startup recovery by pruning it before accepting the replacement payload, and
-- report the counts PER STRUCTURE: a stale active membership and a stale
-- pending one are different failure surfaces, and one collapsed boolean would
-- force the caller to guess which. The enqueue_times entry is latency
-- bookkeeping paired with the pending entry, not a claimable membership, so it
-- is still pruned but never reported as a lost turn on its own.
local pending_pruned = redis.call("ZREM", pending_key, job_id)
local active_pruned = redis.call("SREM", active_key, job_id)
redis.call("ZREM", enqueue_times_key, job_id)
redis.call("SET", job_key, serialized_job, "EX", ttl_seconds)
-- The receipt proves a lost EVAL reply still committed THIS payload, and now
-- also carries the repair this enqueue performed, so the reply-loss path can
-- report a replaced stale membership instead of going silent.
redis.call("SET", receipt_key, serialized_digest .. ":" .. pending_pruned .. ":" .. active_pruned, "EX", ttl_seconds)
redis.call("ZADD", pending_key, timestamp, job_id)
redis.call("ZADD", enqueue_times_key, timestamp, job_id)
return {1, pending_pruned, active_pruned}
`;
const CLAIM_NEXT_JOB_SCRIPT = `
local pending_key = KEYS[1]
local active_key = KEYS[2]
local job_prefix = ARGV[1]
local max_active = tonumber(ARGV[2])
local now = tonumber(ARGV[3])

-- Returns a fixed five-slot reply on EVERY path so the caller can report the
-- repairs this claim performed: {claimed_job_id_or_empty, active_pruned,
-- pending_pruned, pending_unusable, active_unusable}. Never place a nil in the
-- table — Lua truncates an array at its first nil and the counts would vanish.
-- New counts are appended so an older caller reading four slots is unaffected.
local active_pruned = 0
local pending_pruned = 0
local pending_unusable = 0
local active_unusable = 0

local active_ids = redis.call("SMEMBERS", active_key)
local active_session_keys = {}
for _, active_id in ipairs(active_ids) do
  local raw = redis.call("GET", job_prefix .. active_id)
  if not raw then
    active_pruned = active_pruned + redis.call("SREM", active_key, active_id)
  else
    local ok, job = pcall(cjson.decode, raw)
    if ok and job and job.session_key then
      active_session_keys[job.session_key] = true
    else
      -- Same treatment the pending loop already gives an unusable payload. An
      -- active membership we cannot decode names no session, so it can neither
      -- gate a pending job nor ever be completed by its holder — but SCARD
      -- keeps counting it, so leaving it here consumes capacity permanently.
      active_unusable = active_unusable + redis.call("SREM", active_key, active_id)
    end
  end
end

if redis.call("SCARD", active_key) >= max_active then
  return {"", active_pruned, pending_pruned, pending_unusable, active_unusable}
end

local pending_ids = redis.call("ZRANGEBYSCORE", pending_key, "-inf", now)
for _, job_id in ipairs(pending_ids) do
  local raw = redis.call("GET", job_prefix .. job_id)
  if not raw then
    pending_pruned = pending_pruned + redis.call("ZREM", pending_key, job_id)
  else
    local ok, job = pcall(cjson.decode, raw)
    if not ok or not job or not job.session_key then
      pending_unusable = pending_unusable + redis.call("ZREM", pending_key, job_id)
    elseif not active_session_keys[job.session_key] then
      if redis.call("ZREM", pending_key, job_id) == 1 then
        redis.call("SADD", active_key, job_id)
        return {job_id, active_pruned, pending_pruned, pending_unusable, active_unusable}
      end
    end
  end
end

return {"", active_pruned, pending_pruned, pending_unusable, active_unusable}
`;
const DEFER_ACTIVE_JOB_SCRIPT = `
local active_key = KEYS[1]
local pending_key = KEYS[2]
local job_key = KEYS[3]
local receipt_key = KEYS[4]
local job_id = ARGV[1]
local score = ARGV[2]
local receipt_nonce = ARGV[3]
local receipt_ttl_seconds = ARGV[4]

-- A caller that lost both the script reply and its first receipt read retries
-- with the same operation key. Never transfer a newly-reclaimed job again.
if redis.call("GET", receipt_key) == receipt_nonce then
  return 2
end

-- Keep the active -> pending transition indivisible. A worker must never
-- strand durable job data outside both indexes if Redis fails between writes.
if not redis.call("GET", job_key) then
  redis.call("ZREM", pending_key, job_id)
  redis.call("SREM", active_key, job_id)
  return 0
end

redis.call("ZADD", pending_key, score, job_id)
redis.call("SREM", active_key, job_id)
redis.call("SET", receipt_key, receipt_nonce, "EX", receipt_ttl_seconds)
return 1
`;
const PREPARE_DEFERRED_JOB_SCRIPT = `
local active_key = KEYS[1]
local job_key = KEYS[2]
local job_id = ARGV[1]
local claim_token = ARGV[2]
local defer_reason = ARGV[3]
local first_deferred_at = ARGV[4]
local not_before = ARGV[5]
local ttl_seconds = ARGV[6]

if redis.call("SISMEMBER", active_key, job_id) ~= 1 then return 0 end
local raw_job = redis.call("GET", job_key)
if not raw_job then return 0 end
local ok, job = pcall(cjson.decode, raw_job)
if not ok or not job then return redis.error_reply("invalid queue job JSON") end

local deferral = job.deferral
if type(deferral) == "table" and deferral.prepared_claim_token == claim_token then return 2 end
if type(deferral) ~= "table" or deferral.reason ~= defer_reason then
  deferral = { reason = defer_reason, first_deferred_at = first_deferred_at, count = 0 }
end
deferral.count = tonumber(deferral.count or 0) + 1
deferral.not_before = not_before
deferral.prepared_claim_token = claim_token
deferral.committed_claim_token = nil
job.deferral = deferral
redis.call("SET", job_key, cjson.encode(job), "EX", ttl_seconds)
return 1
`;
const COMMIT_DEFERRED_JOB_SCRIPT = `
local active_key = KEYS[1]
local job_key = KEYS[3]
local job_id = ARGV[1]
local claim_token = ARGV[2]
local ttl_seconds = ARGV[3]

local raw_job = redis.call("GET", job_key)
if not raw_job then return 0 end
local ok, job = pcall(cjson.decode, raw_job)
if not ok or not job or type(job.deferral) ~= "table" then return 0 end
if job.deferral.handoff_claim_token == claim_token then return 2 end
if job.deferral.prepared_claim_token ~= claim_token then return -1 end
if redis.call("SISMEMBER", active_key, job_id) ~= 1 then return 0 end

job.deferral.prepared_claim_token = nil
job.deferral.handoff_claim_token = claim_token
redis.call("SET", job_key, cjson.encode(job), "EX", ttl_seconds)
return 1
`;
const RELEASE_DEFERRED_JOB_SCRIPT = `
local active_key = KEYS[1]
local pending_key = KEYS[2]
local job_key = KEYS[3]
local job_id = ARGV[1]
local claim_token = ARGV[2]
local ttl_seconds = ARGV[3]

local raw_job = redis.call("GET", job_key)
if not raw_job then return 0 end
local ok, job = pcall(cjson.decode, raw_job)
if not ok or not job or type(job.deferral) ~= "table" then return 0 end
if job.deferral.handoff_claim_token ~= claim_token then
  -- A later claimant clears committed_claim_token during prepare. Until then,
  -- this token alone proves the release applied, even if wake-up already moved
  -- the job from pending back to active before a lost reply is reconciled.
  if job.deferral.committed_claim_token == claim_token then return 2 end
  return -1
end
if redis.call("SISMEMBER", active_key, job_id) ~= 1 then return 0 end
local score = tonumber(job.deferral.not_before)
if not score then return redis.error_reply("invalid deferred job due time") end
job.deferral.handoff_claim_token = nil
job.deferral.committed_claim_token = claim_token
redis.call("SET", job_key, cjson.encode(job), "EX", ttl_seconds)
redis.call("ZADD", pending_key, score, job_id)
redis.call("SREM", active_key, job_id)
return 1
`;
const DISCARD_PREPARED_DEFER_SCRIPT = `
local active_key = KEYS[1]
local pending_key = KEYS[2]
local job_key = KEYS[3]
local job_id = ARGV[1]
local claim_token = ARGV[2]

local raw_job = redis.call("GET", job_key)
if not raw_job then return 0 end
local ok, job = pcall(cjson.decode, raw_job)
if not ok or not job or type(job.deferral) ~= "table" then return 0 end
if job.deferral.prepared_claim_token ~= claim_token and job.deferral.handoff_claim_token ~= claim_token then return -1 end
if redis.call("SISMEMBER", active_key, job_id) ~= 1 then return -1 end

redis.call("ZREM", pending_key, job_id)
redis.call("SREM", active_key, job_id)
redis.call("DEL", job_key)
return 1
`;
const RECOVER_PREPARED_DEFER_SCRIPT = `
local active_key = KEYS[1]
local pending_key = KEYS[2]
local job_key = KEYS[3]
local job_id = ARGV[1]
local ttl_seconds = ARGV[2]

local raw_job = redis.call("GET", job_key)
if not raw_job then return 0 end
local ok, job = pcall(cjson.decode, raw_job)
if not ok or not job or type(job.deferral) ~= "table" then return 0 end
if type(job.deferral.prepared_claim_token) ~= "string" and type(job.deferral.handoff_claim_token) ~= "string" then return 0 end
local score = tonumber(job.deferral.not_before)
if not score then return redis.error_reply("invalid deferred job due time") end

job.deferral.prepared_claim_token = nil
job.deferral.handoff_claim_token = nil
job.deferral.committed_claim_token = "startup_recovery"
redis.call("SET", job_key, cjson.encode(job), "EX", ttl_seconds)
redis.call("ZADD", pending_key, score, job_id)
redis.call("SREM", active_key, job_id)
return 1
`;

/**
 * One atomic read of every job the queue still owns: pending and active
 * membership plus each member's payload, in a single script so a job moving
 * between the two indexes is never missed. Cost tracks live jobs, never the
 * keyspace. Membership is the queue's truth — a payload outside both indexes
 * can never be claimed, so it is not returned.
 */
const READ_LIVE_JOB_PAYLOADS_SCRIPT = `
local job_prefix = ARGV[1]
local payloads = {}
local seen = {}
local function collect(job_ids)
  for _, job_id in ipairs(job_ids) do
    if not seen[job_id] then
      seen[job_id] = true
      local raw = redis.call("GET", job_prefix .. job_id)
      if raw then payloads[#payloads + 1] = raw end
    end
  end
end
collect(redis.call("ZRANGE", KEYS[1], 0, -1))
collect(redis.call("SMEMBERS", KEYS[2]))
return payloads
`;

/** Raw payloads of every pending or active job; replaces a blocking `KEYS queue:job:*` scan. */
export async function readLiveQueueJobPayloads(redis: Pick<Redis, "eval">): Promise<string[]> {
  const reply = await redis.eval(READ_LIVE_JOB_PAYLOADS_SCRIPT, 2, PENDING_JOBS_KEY, ACTIVE_JOBS_KEY, JOB_DATA_PREFIX);
  if (!Array.isArray(reply)) throw new Error("read live queue jobs: unexpected script reply");
  return reply.filter((raw): raw is string => typeof raw === "string");
}

export interface QueueManager {
  enqueue(job: QueueJob): Promise<void>;
  /** Load the durable job payload used to recognize accepted retransmits. */
  getJob?(jobId: string): Promise<QueueJob | null>;
  /**
   * The job only while it is still pending or active. Its payload can outlive that membership
   * (it carries a TTL and `ack` removes the two in separate steps), so a caller that waits on a
   * job must read this, not `getJob`.
   */
  getQueuedJob?(jobId: string): Promise<QueueJob | null>;
  dequeue(): Promise<ClaimedQueueJob | null>;
  /**
   * Wait for and atomically claim the next eligible job. Redis-backed queues
   * implement this with pub/sub wake-ups; in-memory/test queues may omit it and
   * let workers use the polling compatibility path.
   */
  dequeueBlocking?(options?: QueueDequeueOptions): Promise<ClaimedQueueJob | null>;
  /** Disconnect the owned Redis wake subscriber and settle any idle consumers. */
  shutdownWakeSubscriber?(): Promise<void>;
  ack(jobId: string): Promise<void>;
  nack(jobId: string, options?: QueueNackOptions): Promise<void>;
  /** Requeue an active job without charging a failed delivery attempt. */
  defer(jobId: string, claimToken: string, options?: QueueUnchargedDeferOptions): Promise<void>;
  /** Persist a typed deferral while the current claim remains exclusively active. */
  prepareDefer?(jobId: string, claimToken: string, options: QueueDeferOptions): Promise<void>;
  /** Expose a prepared deferral only after its visible session settlement commits. */
  commitDefer?(jobId: string, claimToken: string): Promise<void>;
  /** Release an exclusively committed handoff after its old interrupt owner unregisters. */
  releaseDefer?(jobId: string, claimToken: string): Promise<void>;
  /** Claim-fenced cancellation/CAS-loss cleanup while a typed defer remains exclusive. */
  discardPreparedDefer?(jobId: string, claimToken: string): Promise<void>;
  getStats(): Promise<QueueStats>;
  getRemainingCapacity(): Promise<number>;
  recoverStaleEntries(
    checkRun: (runId: string) => Promise<boolean>,
    options?: RecoverStaleEntriesOptions,
  ): Promise<number>;
}

export interface RecoverStaleEntriesOptions {
  requeueRunning?: boolean;
  /**
   * True while a live worker still runs this job (its ownership lock is held).
   * During a release the draining worker's turns stay in the active set; the
   * recovery every live worker runs (at boot and periodically) must leave them
   * alone instead of handing them out again. Giving it also takes the
   * cross-worker recovery lease.
   */
  isOwned?: (jobId: string) => Promise<boolean>;
}

/**
 * How long startup recovery waits before requeueing an unowned running job: a
 * live worker may have claimed it a moment ago and not yet taken its lock.
 */
export const RECOVERY_OWNERSHIP_RECHECK_MS = 2_000;

/** One queue recovery at a time across live workers; the lease lapses if its holder dies. */
export const RECOVERY_LEASE_KEY = "queue:recovery_lease";
const RECOVERY_LEASE_MS = 60_000;

export interface QueueNackOptions {
  /** Earliest time this charged delivery retry may be claimed. */
  delayMs?: number;
}

export interface QueueUnchargedDeferOptions {
  /** Earliest time this uncharged delivery deferral may be claimed. */
  delayMs?: number;
}

export interface QueueDeferOptions {
  reason: QueueDeferralReason;
  notBefore: Date;
}

export interface QueueDequeueOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Default TTL for job keys: 24 hours */
const DEFAULT_JOB_KEY_TTL = 86400;

function getJobKeyTtl(): number {
  const envVal = process.env.JOB_KEY_TTL_SECONDS;
  if (!envVal) return DEFAULT_JOB_KEY_TTL;
  const parsed = parseInt(envVal, 10);
  return Number.isNaN(parsed) || parsed <= 0 ? DEFAULT_JOB_KEY_TTL : parsed;
}

/** Compute p-th percentile from a number array (0-100). */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)]!;
}

export function createQueueManager(
  redis: Redis,
  config: QueueConfig,
  deps: { now?: () => number; logger?: QueueLogger; sleep?: (ms: number) => Promise<void> } = {},
): QueueManager {
  const jobKeyTtl = getJobKeyTtl();
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const queueLog = deps.logger ?? log;
  const wakeWaiters = new Set<(result: QueueWakeResult) => void>();
  const disconnectedWakeSubscribers = new WeakSet<Redis>();
  const deferOperations = new Map<string, DeferOperation>();
  let wakeSubscriber: Redis | null = null;
  let wakeSubscriberPromise: Promise<void> | null = null;
  let wakeSubscriberShutdown = false;

  function jobDataKey(jobId: string): string {
    return `${JOB_DATA_PREFIX}${jobId}`;
  }

  function jobEnqueueReceiptKey(jobId: string): string {
    return `${JOB_ENQUEUE_RECEIPT_PREFIX}${jobId}`;
  }

  function jobDeferReceiptKey(jobId: string, nonce: string): string {
    return `${JOB_DEFER_RECEIPT_PREFIX}${jobId}:${nonce}`;
  }

  function serializeJob(job: QueueJob): string {
    return JSON.stringify({
      ...job,
      created_at: job.created_at.toISOString(),
    });
  }

  async function loadJobData(jobId: string): Promise<QueueJob | null> {
    const data = await redis.get(jobDataKey(jobId));
    if (!data) return null;

    const parsed = JSON.parse(data) as Record<string, unknown>;
    const rawDeferral = parsed.deferral;
    const deferral =
      rawDeferral &&
      typeof rawDeferral === "object" &&
      !Array.isArray(rawDeferral) &&
      (rawDeferral as Record<string, unknown>).reason === "personal_codex_account_in_use" &&
      typeof (rawDeferral as Record<string, unknown>).first_deferred_at === "string" &&
      typeof (rawDeferral as Record<string, unknown>).not_before === "string" &&
      typeof (rawDeferral as Record<string, unknown>).count === "number"
        ? {
            reason: "personal_codex_account_in_use" as const,
            first_deferred_at: new Date((rawDeferral as Record<string, unknown>).first_deferred_at as string),
            not_before: new Date(Number((rawDeferral as Record<string, unknown>).not_before)),
            count: (rawDeferral as Record<string, unknown>).count as number,
            prepared:
              typeof (rawDeferral as Record<string, unknown>).prepared_claim_token === "string" ||
              typeof (rawDeferral as Record<string, unknown>).handoff_claim_token === "string",
          }
        : undefined;
    return {
      id: parsed.id as string,
      run_id: parsed.run_id as string,
      session_key: parsed.session_key as string,
      priority: parsed.priority as QueueJob["priority"],
      payload: parsed.payload as Record<string, unknown>,
      created_at: new Date(parsed.created_at as string),
      attempts: typeof parsed.attempts === "number" ? parsed.attempts : 0,
      ...(deferral ? { deferral } : {}),
    };
  }

  async function incrementJobAttempts(jobId: string): Promise<void> {
    const key = jobDataKey(jobId);
    const data = await redis.get(key);
    if (!data) return;
    const parsed = JSON.parse(data) as Record<string, unknown>;
    const attempts = typeof parsed.attempts === "number" ? parsed.attempts : 0;
    await redis.set(key, JSON.stringify({ ...parsed, attempts: attempts + 1 }), "EX", jobKeyTtl);
  }

  async function removeJobData(jobId: string): Promise<void> {
    await redis.del(jobDataKey(jobId));
  }

  async function pruneMissingActiveJobs(): Promise<number> {
    const activeJobIds = await redis.smembers(ACTIVE_JOBS_KEY);
    if (activeJobIds.length === 0) return 0;

    let liveCount = 0;
    let prunedCount = 0;
    for (const jobId of activeJobIds) {
      if (await redis.get(jobDataKey(jobId))) {
        liveCount++;
        continue;
      }
      // Count only the removal that actually happened. Two concurrent sweeps can
      // both observe the missing payload, but SREM removes the member once, so
      // crediting both would report one lost record twice.
      prunedCount += await redis.srem(ACTIVE_JOBS_KEY, jobId);
    }

    logQueueJobPayloadMissing(queueLog, {
      queueState: "active",
      detectionPath: "active_prune",
      prunedCount,
      replacementAccepted: false,
    });
    return liveCount;
  }

  async function activeCount(): Promise<number> {
    return pruneMissingActiveJobs();
  }

  async function claimNextJobId(): Promise<string | null> {
    const claimed = await redis.eval(
      CLAIM_NEXT_JOB_SCRIPT,
      2,
      PENDING_JOBS_KEY,
      ACTIVE_JOBS_KEY,
      JOB_DATA_PREFIX,
      config.global_max_active,
      now(),
    );
    const reply = parseClaimNextJobReply(claimed);
    // Each structure gets its own line: an evicted active payload and an
    // evicted pending one are different failures with different blast radius.
    logQueueJobPayloadMissing(queueLog, {
      queueState: "active",
      detectionPath: "claim_script",
      prunedCount: reply.activePruned,
      replacementAccepted: false,
    });
    logQueueJobPayloadMissing(queueLog, {
      queueState: "pending",
      detectionPath: "claim_script",
      prunedCount: reply.pendingPruned,
      replacementAccepted: false,
    });
    logQueueJobPayloadUnusable(queueLog, "active", reply.activeUnusable);
    logQueueJobPayloadUnusable(queueLog, "pending", reply.pendingUnusable);
    return reply.jobId;
  }

  async function recordDequeueLatency(jobId: string): Promise<void> {
    const enqueuedAt = await redis.zscore(QUEUE_ENQUEUE_TIMES_KEY, jobId);
    await redis.zrem(QUEUE_ENQUEUE_TIMES_KEY, jobId);
    if (!enqueuedAt) return;

    const latencyMs = Date.now() - Number(enqueuedAt);
    await redis.lpush(QUEUE_LATENCIES_KEY, String(latencyMs));
    await redis.ltrim(QUEUE_LATENCIES_KEY, 0, MAX_LATENCY_SAMPLES - 1);
  }

  async function requeue(jobId: string, score = 0): Promise<void> {
    await redis.zadd(PENDING_JOBS_KEY, score, jobId);
  }

  async function publishQueueWake(): Promise<void> {
    await redis.publish(QUEUE_WAKE_CHANNEL, QUEUE_WAKE_MESSAGE).catch((error: unknown) => {
      log.warn("Failed to publish queue wake-up", { error: String(error) });
    });
  }

  async function deferActiveJob(
    jobId: string,
    claimToken: string,
    options: QueueUnchargedDeferOptions = {},
  ): Promise<void> {
    const operationKey = `${jobId}:${claimToken}`;
    let operation = deferOperations.get(operationKey);
    if (!operation) {
      const nonce = randomUUID();
      const delayMs =
        Number.isFinite(options.delayMs) && (options.delayMs ?? 0) > 0 ? Math.floor(options.delayMs ?? 0) : 0;
      operation = {
        nonce,
        receiptKey: jobDeferReceiptKey(jobId, nonce),
        score: delayMs > 0 ? now() + delayMs : 0,
        inFlight: null,
      };
      deferOperations.set(operationKey, operation);
    }
    if (operation.inFlight) return operation.inFlight;

    const attempt = (async () => {
      try {
        const result = await redis.eval(
          DEFER_ACTIVE_JOB_SCRIPT,
          4,
          ACTIVE_JOBS_KEY,
          PENDING_JOBS_KEY,
          jobDataKey(jobId),
          operation.receiptKey,
          jobId,
          operation.score,
          operation.nonce,
          jobKeyTtl,
        );
        if (result !== 1 && result !== 2) throw new Error(`Queue defer lost active job ${jobId}`);
      } catch (error) {
        const committedNonce = await redis.get(operation.receiptKey).catch(() => null);
        if (committedNonce !== operation.nonce) throw error;
        log.warn("Recovered committed queue defer after Redis reply loss", { job_id: jobId });
      }

      await redis.del(operation.receiptKey).catch(() => undefined);
      if (deferOperations.get(operationKey) === operation) deferOperations.delete(operationKey);
      await publishQueueWake();
    })();
    operation.inFlight = attempt;
    try {
      await attempt;
    } finally {
      if (deferOperations.get(operationKey) === operation) operation.inFlight = null;
    }
  }

  async function prepareDeferredJob(jobId: string, claimToken: string, options: QueueDeferOptions): Promise<void> {
    const result = await redis.eval(
      PREPARE_DEFERRED_JOB_SCRIPT,
      2,
      ACTIVE_JOBS_KEY,
      jobDataKey(jobId),
      jobId,
      claimToken,
      options.reason,
      new Date(now()).toISOString(),
      String(options.notBefore.getTime()),
      jobKeyTtl,
    );
    if (result !== 1 && result !== 2) throw new Error(`Queue defer preparation lost claim for job ${jobId}`);
  }

  async function commitDeferredJob(jobId: string, claimToken: string): Promise<void> {
    const commit = () =>
      redis.eval(
        COMMIT_DEFERRED_JOB_SCRIPT,
        3,
        ACTIVE_JOBS_KEY,
        PENDING_JOBS_KEY,
        jobDataKey(jobId),
        jobId,
        claimToken,
        jobKeyTtl,
      );
    let result: unknown;
    try {
      result = await commit();
    } catch (error) {
      result = await commit().catch(() => null);
      if (result !== 1 && result !== 2) throw error;
      log.warn("Recovered committed typed queue defer after Redis reply loss", { job_id: jobId });
    }
    if (result !== 1 && result !== 2) throw new Error(`Queue defer commit lost claim for job ${jobId}`);
  }

  async function releaseDeferredJob(jobId: string, claimToken: string): Promise<void> {
    const release = () =>
      redis.eval(
        RELEASE_DEFERRED_JOB_SCRIPT,
        3,
        ACTIVE_JOBS_KEY,
        PENDING_JOBS_KEY,
        jobDataKey(jobId),
        jobId,
        claimToken,
        jobKeyTtl,
      );
    let result: unknown;
    try {
      result = await release();
    } catch (error) {
      result = await release().catch(() => null);
      if (result !== 1 && result !== 2) throw error;
      log.warn("Recovered released typed queue defer after Redis reply loss", { job_id: jobId });
    }
    if (result !== 1 && result !== 2) throw new Error(`Queue defer release lost claim for job ${jobId}`);
    await publishQueueWake();
  }

  async function discardPreparedDeferredJob(jobId: string, claimToken: string): Promise<void> {
    const result = await redis.eval(
      DISCARD_PREPARED_DEFER_SCRIPT,
      3,
      ACTIVE_JOBS_KEY,
      PENDING_JOBS_KEY,
      jobDataKey(jobId),
      jobId,
      claimToken,
    );
    if (result !== 1 && result !== 0) throw new Error(`Queue defer discard lost claim for job ${jobId}`);
    await publishQueueWake();
  }

  async function recoverPreparedDeferredJob(jobId: string): Promise<boolean> {
    const result = await redis.eval(
      RECOVER_PREPARED_DEFER_SCRIPT,
      3,
      ACTIVE_JOBS_KEY,
      PENDING_JOBS_KEY,
      jobDataKey(jobId),
      jobId,
      jobKeyTtl,
    );
    return result === 1;
  }

  async function ensureWakeSubscriber(): Promise<void> {
    if (wakeSubscriberShutdown) return;
    if (!wakeSubscriberPromise) {
      const subscriber = redis.duplicate();
      wakeSubscriber = subscriber;
      wakeSubscriberPromise = (async () => {
        subscriber.on("message", (channel) => {
          if (channel !== QUEUE_WAKE_CHANNEL || wakeSubscriberShutdown) return;
          for (const wake of [...wakeWaiters]) wake("notified");
        });
        await subscriber.subscribe(QUEUE_WAKE_CHANNEL);
      })().catch((error: unknown) => {
        if (wakeSubscriber === subscriber) wakeSubscriber = null;
        wakeSubscriberPromise = null;
        disconnectWakeSubscriber(subscriber);
        throw error;
      });
    }
    await wakeSubscriberPromise;
  }

  function disconnectWakeSubscriber(subscriber: Redis): void {
    if (disconnectedWakeSubscribers.has(subscriber)) return;
    disconnectedWakeSubscribers.add(subscriber);
    subscriber.disconnect();
  }

  async function dequeueNext(): Promise<ClaimedQueueJob | null> {
    while (true) {
      const jobId = await claimNextJobId();
      if (!jobId) return null;

      const job = await loadJobData(jobId);
      if (!job) {
        // The claim saw a payload and this load did not: the key went between
        // the two round-trips. The claim already moved the id into the active
        // set, so this is the only place that fact is observable. Report only if
        // this call is the one that released the membership — a racing sweep
        // that got there first already reported the same lost record.
        const released = await redis.srem(ACTIVE_JOBS_KEY, jobId);
        logQueueJobPayloadMissing(queueLog, {
          queueState: "claimed",
          detectionPath: "dequeue_load",
          prunedCount: released,
          replacementAccepted: false,
        });
        continue;
      }

      await recordDequeueLatency(jobId);
      return { ...job, claim_token: randomUUID() };
    }
  }

  return {
    async enqueue(job: QueueJob): Promise<void> {
      const timestamp = job.created_at.getTime();
      const serialized = serializeJob(job);
      const serializedDigest = createHash("sha256").update(serialized).digest("hex");
      let inserted: unknown;
      try {
        inserted = await redis.eval(
          ENQUEUE_JOB_SCRIPT,
          5,
          jobDataKey(job.id),
          jobEnqueueReceiptKey(job.id),
          PENDING_JOBS_KEY,
          ACTIVE_JOBS_KEY,
          QUEUE_ENQUEUE_TIMES_KEY,
          job.id,
          serialized,
          timestamp,
          jobKeyTtl,
          serializedDigest,
        );
      } catch (error) {
        const receipt = parseEnqueueReceipt(await redis.get(jobEnqueueReceiptKey(job.id)).catch(() => null));
        const receiptProvesWrite = receipt?.digest === serializedDigest;
        const currentJob = receiptProvesWrite ? null : await redis.get(jobDataKey(job.id)).catch(() => null);
        if (!receiptProvesWrite && currentJob !== serialized) throw error;
        log.warn("Recovered committed queue enqueue after Redis reply loss", {
          job_id: job.id,
          run_id: job.run_id,
        });
        // A lost reply must not lose the repair with it. The receipt records
        // what this enqueue pruned, so the same event fires here as on the
        // normal path. Recovering instead by matching the stored payload
        // carries no repair record, so that sub-path stays silent rather than
        // guessing a surface.
        logQueueJobPayloadMissing(queueLog, {
          queueState: "pending",
          detectionPath: "enqueue_replacement",
          prunedCount: receiptProvesWrite ? (receipt?.pendingPruned ?? 0) : 0,
          replacementAccepted: true,
        });
        logQueueJobPayloadMissing(queueLog, {
          queueState: "active",
          detectionPath: "enqueue_replacement",
          prunedCount: receiptProvesWrite ? (receipt?.activePruned ?? 0) : 0,
          replacementAccepted: true,
        });
        await publishQueueWake();
        return;
      }
      const enqueued = parseEnqueueJobReply(inserted);
      // Stale membership here means the previous attempt's payload is gone
      // while its place in line survived — the same loss, seen from the
      // producer side, and the replacement is what keeps the turn alive. The
      // id can be stale in either structure, so each one reports itself.
      logQueueJobPayloadMissing(queueLog, {
        queueState: "pending",
        detectionPath: "enqueue_replacement",
        prunedCount: enqueued.pendingPruned,
        replacementAccepted: enqueued.accepted,
      });
      logQueueJobPayloadMissing(queueLog, {
        queueState: "active",
        detectionPath: "enqueue_replacement",
        prunedCount: enqueued.activePruned,
        replacementAccepted: enqueued.accepted,
      });
      if (enqueued.accepted) await publishQueueWake();
    },

    async getJob(jobId: string): Promise<QueueJob | null> {
      return loadJobData(jobId);
    },

    async getQueuedJob(jobId: string): Promise<QueueJob | null> {
      const [pendingScore, active] = await Promise.all([
        redis.zscore(PENDING_JOBS_KEY, jobId),
        redis.sismember(ACTIVE_JOBS_KEY, jobId),
      ]);
      if (pendingScore === null && active !== 1) return null;
      return loadJobData(jobId);
    },

    async dequeue(): Promise<ClaimedQueueJob | null> {
      return dequeueNext();
    },

    async dequeueBlocking(options): Promise<ClaimedQueueJob | null> {
      const signal = options?.signal;
      const timeoutMs = options?.timeoutMs ?? DEFAULT_QUEUE_BLOCK_TIMEOUT_MS;
      if (signal?.aborted || wakeSubscriberShutdown) return null;

      const immediate = await dequeueNext();
      if (immediate) return immediate;
      await ensureWakeSubscriber();
      if (signal?.aborted || wakeSubscriberShutdown) return null;

      while (!signal?.aborted && !wakeSubscriberShutdown) {
        let settleWait: (result: QueueWakeResult) => void = () => undefined;
        const wait = new Promise<QueueWakeResult>((resolve) => {
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const onAbort = () => settleWait("aborted");
          const wake = (result: QueueWakeResult) => settleWait(result);
          settleWait = (result) => {
            if (settled) return;
            settled = true;
            wakeWaiters.delete(wake);
            if (timer) clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            resolve(result);
          };
          wakeWaiters.add(wake);
          timer = setTimeout(() => settleWait("timeout"), Math.max(0, timeoutMs));
          if (typeof timer.unref === "function") timer.unref();
          signal?.addEventListener("abort", onAbort, { once: true });
          if (signal?.aborted) settleWait("aborted");
        });

        // The waiter is registered before this second claim. That closes the
        // dequeue→subscribe race without treating blocked pending jobs as ready.
        let job: ClaimedQueueJob | null;
        try {
          job = await dequeueNext();
        } catch (error) {
          settleWait("cancelled");
          throw error;
        }
        if (job) {
          settleWait("cancelled");
          return job;
        }

        const result = await wait;
        if (result !== "notified") return null;
      }
      return null;
    },

    async shutdownWakeSubscriber(): Promise<void> {
      if (wakeSubscriberShutdown) return;
      wakeSubscriberShutdown = true;
      for (const settle of [...wakeWaiters]) settle("shutdown");
      const subscriber = wakeSubscriber;
      wakeSubscriber = null;
      wakeSubscriberPromise = null;
      if (subscriber) disconnectWakeSubscriber(subscriber);
    },

    async ack(jobId: string): Promise<void> {
      await redis.zrem(PENDING_JOBS_KEY, jobId);
      await redis.srem(ACTIVE_JOBS_KEY, jobId);
      await removeJobData(jobId);
      await publishQueueWake();
    },

    async nack(jobId: string, options: QueueNackOptions = {}): Promise<void> {
      const delayMs =
        Number.isFinite(options.delayMs) && (options.delayMs ?? 0) > 0 ? Math.floor(options.delayMs ?? 0) : 0;
      await incrementJobAttempts(jobId);
      // Pending before leaving active: the job is never in neither index, so its session's gate
      // holds throughout and a waiter reading membership (`getQueuedJob`) never sees it finished.
      await requeue(jobId, delayMs > 0 ? now() + delayMs : 0);
      await redis.srem(ACTIVE_JOBS_KEY, jobId);
      await publishQueueWake();
    },

    async defer(jobId: string, claimToken: string, options: QueueUnchargedDeferOptions = {}): Promise<void> {
      await deferActiveJob(jobId, claimToken, options);
    },

    async prepareDefer(jobId: string, claimToken: string, options: QueueDeferOptions): Promise<void> {
      await prepareDeferredJob(jobId, claimToken, options);
    },

    async commitDefer(jobId: string, claimToken: string): Promise<void> {
      await commitDeferredJob(jobId, claimToken);
    },

    async releaseDefer(jobId: string, claimToken: string): Promise<void> {
      await releaseDeferredJob(jobId, claimToken);
    },

    async discardPreparedDefer(jobId: string, claimToken: string): Promise<void> {
      await discardPreparedDeferredJob(jobId, claimToken);
    },

    async getStats(): Promise<QueueStats> {
      const rawLatencies = await redis.lrange(QUEUE_LATENCIES_KEY, 0, MAX_LATENCY_SAMPLES - 1);
      const latencies = rawLatencies.map(Number).sort((a, b) => a - b);

      return {
        depth: await redis.zcard(PENDING_JOBS_KEY),
        active_count: await activeCount(),
        p95_latency_ms: percentile(latencies, 95),
        lanes: {},
      };
    },

    async getRemainingCapacity(): Promise<number> {
      return Math.max(0, config.global_max_active - (await activeCount()));
    },

    async recoverStaleEntries(
      checkRun: (runId: string) => Promise<boolean>,
      options?: RecoverStaleEntriesOptions,
    ): Promise<number> {
      const requeueRunning = options?.requeueRunning === true;
      const isOwned = options?.isOwned;
      const activeJobIds = await redis.smembers(ACTIVE_JOBS_KEY);
      if (activeJobIds.length === 0) {
        log.info("Startup recovery: no active jobs");
        return 0;
      }
      // Every live worker runs this periodically. One run at a time across workers, so two
      // runs never requeue the same job twice around a claim that happened in between.
      const leaseToken = randomUUID();
      if (isOwned && (await redis.set(RECOVERY_LEASE_KEY, leaseToken, "PX", RECOVERY_LEASE_MS, "NX")) !== "OK") {
        log.info("Startup recovery: another worker is recovering the queue");
        return 0;
      }

      log.info("Startup recovery: checking active jobs", { count: activeJobIds.length });
      let cleaned = 0;
      let requeued = 0;

      async function recoverJob(jobId: string): Promise<void> {
        const jobData = await loadJobData(jobId);
        if (jobData?.deferral?.prepared) {
          if (await recoverPreparedDeferredJob(jobId)) {
            requeued++;
            log.info("Startup recovery: committed prepared queue defer", {
              job_id: jobId,
              run_id: jobData.run_id,
              reason: jobData.deferral.reason,
            });
          }
          return;
        }
        const isRunning = jobData ? await checkRun(jobData.run_id) : false;
        if (isRunning && !requeueRunning) return;
        if (isRunning) {
          // Pending before leaving active, as in `nack`: the job is never in
          // neither index, so a liveness read never sees its session as orphaned.
          await requeue(jobId);
          await redis.srem(ACTIVE_JOBS_KEY, jobId);
          requeued++;
          log.info("Startup recovery: requeued active running job", { job_id: jobId, run_id: jobData?.run_id });
          return;
        }
        await redis.srem(ACTIVE_JOBS_KEY, jobId);
        await removeJobData(jobId);
        cleaned++;
        log.info("Startup recovery: removed stale job", { job_id: jobId, run_id: jobData?.run_id ?? "unknown" });
      }

      try {
        if (!isOwned) {
          for (const jobId of activeJobIds) await recoverJob(jobId);
        } else {
          // A job another live worker holds is left alone whatever its session state. An
          // unowned one may have been claimed a moment ago (session still `queued` or
          // `running`) and not be locked yet: one wait for the whole batch, then only
          // a job still active and still unowned is recovered.
          const unowned: string[] = [];
          for (const jobId of activeJobIds) {
            if (await isOwned(jobId))
              log.info("Startup recovery: skipped job another live worker still runs", { job_id: jobId });
            else unowned.push(jobId);
          }
          if (unowned.length > 0) await sleep(RECOVERY_OWNERSHIP_RECHECK_MS);
          for (const jobId of unowned) {
            if ((await redis.sismember(ACTIVE_JOBS_KEY, jobId)) !== 1) continue;
            if (await isOwned(jobId)) {
              log.info("Startup recovery: skipped job another live worker took after claim", { job_id: jobId });
              continue;
            }
            await recoverJob(jobId);
          }
        }
      } finally {
        if (isOwned && (await redis.get(RECOVERY_LEASE_KEY)) === leaseToken) await redis.del(RECOVERY_LEASE_KEY);
      }

      log.info("Startup recovery complete", {
        cleaned,
        requeued,
        total: activeJobIds.length,
        mode: requeueRunning ? "startup" : "watchdog",
      });

      if (cleaned + requeued > 0) await publishQueueWake();
      return cleaned + requeued;
    },
  };
}
