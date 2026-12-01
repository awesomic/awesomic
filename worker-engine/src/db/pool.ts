/**
 * PostgreSQL connection pool.
 * Uses the `pg` library for database connectivity.
 */

import pg from "pg";
import { workerRuntimeTurnLockPoolMax } from "../queue/runtime-turn-lock-pool.ts";
import { createLogger } from "../shared/logger.ts";

const log = createLogger("db");

const { Pool } = pg;

export type PgPool = InstanceType<typeof Pool>;

let pool: PgPool | null = null;

/** Historical default pool size — floor when concurrency is small/unset. */
const DEFAULT_POOL_MAX = 20;

/**
 * Pool size for an MCP tool subprocess. Each stdio tool runs as its own OS
 * process with its own pool, so this multiplies by the number of concurrent
 * tool subprocesses rather than by WORKER_CONCURRENCY. Two covers the handful
 * of queries one tool call makes and keeps the aggregate Postgres connection
 * budget honest; the shared in-process pool is sized separately by
 * computePoolMax. Every createPool caller under src/tools/ uses this.
 */
export const MCP_SUBPROCESS_POOL_MAX = 2;
/** Extra connections above worker concurrency for health checks, recovery
 *  sweeps, migrations, and the HTTP API's own queries running alongside turns. */
const POOL_HEADROOM = 8;
/** Don't let the pool claim more than this fraction of postgres
 *  max_connections. Crossing it risks "too many clients" for other services
 *  (MCP subprocesses, psql, admin). Warn, don't cap. */
const SAFE_MAX_CONNECTIONS_FRACTION = 0.8;
/** Production's `max_connections`, set in docker-compose.prod.yml. Keep the two in step. */
export const ASSUMED_PG_MAX_CONNECTIONS = 2300;
/**
 * Ceiling for one worker's shared query pool. A turn holds a query client only
 * per query or transaction, and most of a turn waits on the provider with none
 * held, so the pool does not need to grow one-for-one with turns. Capping it is
 * what lets six workers' declared pools fit max_connections.
 */
const QUERY_POOL_CAP = 40;
/** Hub-only API/broker pool; 1 hub + two six-worker groups exactly fit the safe Production share. */
export const RUNNER_HUB_POOL_MAX = 14;
/** One connection for each of the hub's two isolated advisory-lock pools. */
export const RUNNER_HUB_LOCK_POOL_MAX = 1;

/**
 * Pool `max` for a given worker concurrency.
 *
 * `concurrency` is the agent-worker's in-flight turn limit. Each concurrent
 * turn issues DB queries, so the pool grows with it as
 * `max(DEFAULT_POOL_MAX, concurrency + POOL_HEADROOM)`, up to QUERY_POOL_CAP.
 * Callers that don't pass it keep the historical default.
 */
export function computePoolMax(concurrency?: number): number {
  if (!concurrency || concurrency <= 0) return DEFAULT_POOL_MAX;
  return Math.min(QUERY_POOL_CAP, Math.max(DEFAULT_POOL_MAX, concurrency + POOL_HEADROOM));
}

/** Dedicated app/dev-server operation lock pool in each worker (main.ts). Fixed, not per turn. */
export const WORKER_DEV_SERVER_OPERATION_LOCK_POOL_MAX = 8;
/** Job-ownership session: one pg.Client for the process lifetime (queue/job-ownership-lock.ts). */
const JOB_OWNERSHIP_CONNECTIONS = 1;
/** Provider-auth lock pool, counted as if its feature is on (main.ts). */
const PROVIDER_AUTH_LOCK_CONNECTIONS = 1;
/** Default `.fig` parse lanes (FIG_PARSE_CONCURRENCY in main.ts), each a subprocess with its own pool. */
const FIG_PARSE_SUBPROCESS_LANES = 2;
/**
 * Transient MCP tool subprocesses spawned by this worker's turns, each with a
 * MCP_SUBPROCESS_POOL_MAX pool that opens lazily per tool call. An allowance,
 * not a declared maximum; the load test measures it.
 */
const MCP_SUBPROCESS_CONNECTION_ALLOWANCE = 20;

/**
 * Every Postgres connection one worker process may hold at WORKER_CONCURRENCY
 * `concurrency`: shared query pool, turn-lock pool (one pinned connection per
 * turn plus project VM holders), dev-server operation locks, job ownership,
 * provider auth, `.fig` parse subprocesses, and the MCP subprocess allowance.
 * 142 at 60, 152 at 70. A release runs two worker groups side by side, so the
 * deployment needs `2 × replicas × reserve ≤ 0.8 × max_connections`.
 *
 * Public-site traffic still shares the query pool; a separate site pool is
 * not built yet, so it adds nothing here.
 */
export function perWorkerConnectionReserve(concurrency: number): number {
  return (
    computePoolMax(concurrency) +
    workerRuntimeTurnLockPoolMax(concurrency) +
    WORKER_DEV_SERVER_OPERATION_LOCK_POOL_MAX +
    JOB_OWNERSHIP_CONNECTIONS +
    PROVIDER_AUTH_LOCK_CONNECTIONS +
    FIG_PARSE_SUBPROCESS_LANES * MCP_SUBPROCESS_POOL_MAX +
    MCP_SUBPROCESS_CONNECTION_ALLOWANCE
  );
}

/**
 * Largest pool `max` that stays within a safe fraction of postgres
 * max_connections. Crossing it risks "too many clients" for other services, so
 * `createPool` warns (it does not cap).
 */
export function safePoolCeiling(): number {
  return Math.floor(ASSUMED_PG_MAX_CONNECTIONS * SAFE_MAX_CONNECTIONS_FRACTION);
}

export interface CreatePoolOptions {
  /** In-flight turn limit used to size the shared worker pool. Ignored when `max` is set. */
  concurrency?: number;
  /**
   * Explicit pool `max`, taking precedence over `computePoolMax(concurrency)`.
   * Use for small dedicated pools (e.g. a per-subprocess MCP tool pool) that must
   * NOT inherit the shared pool's DEFAULT_POOL_MAX floor.
   */
  max?: number;
}

/**
 * pg-pool's hardcoded message when a queued `pool.connect()` caller times out
 * waiting for a client to free up (i.e. the pool is saturated at `max`). See
 * pg-pool/index.js `connect()` — this is a plain `Error`, no error code, and
 * it is raised ONLY on the queued-acquire path. A client that times out
 * establishing a new backend connection gets a different message
 * ("Connection terminated due to connection timeout"), so matching this exact
 * string means "we waited in the queue and never got a client".
 */
const ACQUIRE_TIMEOUT_MESSAGE = "timeout exceeded when trying to connect";

/** True for pg's queued-acquire timeout: the pool stayed saturated for the whole wait. */
export function isPoolAcquireTimeout(err: unknown): err is Error {
  return err instanceof Error && err.message === ACQUIRE_TIMEOUT_MESSAGE;
}

/** The one acquire-timeout log line, named so the emitter and its test agree. */
const ACQUIRE_TIMEOUT_LOG_MESSAGE = "Pool acquire timeout — pool saturated";

/** Process-lifetime count of queued-acquire timeouts, read by the runtime metrics line. */
let acquireTimeoutCount = 0;

/** Queued-acquire timeouts since process start, across every instrumented pool. */
export function getPoolAcquireTimeoutCount(): number {
  return acquireTimeoutCount;
}

/** What one `pool.connect()` attempt knew about the pool when it started waiting. */
interface AcquireAttempt {
  /**
   * Unformatted capture of the acquiring stack. Holding the object rather than
   * a finished string is what keeps this instrumentation off the hot path:
   * `Error.captureStackTrace` only installs a lazy accessor, while READING
   * `.stack` is what forces V8 to format the trace. Every `pool.query()` in the
   * worker passes through here, so the read happens once per timeout instead of
   * once per query.
   */
  readonly stackHolder: { stack?: string };
  /** Waiters already queued ahead of this caller. */
  readonly waitingAhead: number;
}

/**
 * Cheap half: mark where `pool.connect()` was called, without paying to format
 * the trace. Runs on every acquire.
 */
function captureAcquireStack(): { stack?: string } {
  const holder: { stack?: string } = {};
  Error.captureStackTrace(holder, captureAcquireStack);
  return holder;
}

/**
 * Expensive half: turn a captured stack into a best-effort label for the code
 * that asked for the client, so the timeout line points at the offending call
 * site instead of only "the shared pool timed out somewhere". Runs only when a
 * timeout actually fires.
 */
function formatAcquireCallSite(holder: { stack?: string }): string {
  const frames = (holder.stack ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "));
  const ownFrame = (line: string): boolean => line.includes("/db/pool.ts");
  // Skip this file's wrapper frames AND `pg`'s own. `pool.query()` reaches the
  // wrapper through pg-pool's internal `Pool.query`, so without the second
  // skip every query-path timeout would be blamed on node_modules instead of
  // the repository code that issued the query.
  const caller = frames.find((line) => !ownFrame(line) && !line.includes("node_modules"));
  return caller ?? frames.find((line) => !ownFrame(line)) ?? frames[0] ?? "unknown call site";
}

/**
 * Emit the acquire-timeout line, but only for pg's queued-acquire timeout.
 * Any other failure is somebody else's error and is left alone.
 */
function logAcquireTimeout(pgPool: PgPool, attempt: AcquireAttempt, err: unknown): void {
  if (!isPoolAcquireTimeout(err)) return;
  acquireTimeoutCount += 1;
  log.error(ACQUIRE_TIMEOUT_LOG_MESSAGE, {
    call_site: formatAcquireCallSite(attempt.stackHolder),
    // pg-pool drops the timed-out waiter from `_pendingQueue` BEFORE it
    // rejects it (the `removeWhere(...)` inside its connect timer), so a bare
    // `waitingCount` reports one waiter fewer than were really queued — 0 for
    // an isolated timeout, which reads as "nobody was waiting" and inverts the
    // exact signal this line exists to provide. Count this caller back in.
    waiting_count: pgPool.waitingCount + 1,
    // Queue depth this caller found on arrival. Together with the count above
    // it separates a burst that saturated the pool (deep queue on arrival)
    // from a client held across an await (arrives alone, still starves).
    waiting_count_at_acquire: attempt.waitingAhead,
    total_count: pgPool.totalCount,
    idle_count: pgPool.idleCount,
    error: err.message,
  });
}

/**
 * Wrap `pgPool.connect` so an acquire that fails with pg's queued-acquire
 * timeout logs pool saturation stats and the acquiring call site before the
 * original error propagates unchanged. Callers that succeed, or that fail for
 * another reason, see no added behavior.
 *
 * Both acquire forms are instrumented on purpose. `pool.query()` — how nearly
 * every query in this repository reaches the database — does NOT use the
 * promise form: pg-pool's own `query()` calls `this.connect((err, client) =>
 * …)`, the callback form. Instrumenting only the promise form would leave the
 * majority of production acquires silent, which is precisely the blind spot
 * issue #2206 exists to remove.
 */
function instrumentAcquireTelemetry(pgPool: PgPool): void {
  const originalConnect = pgPool.connect.bind(pgPool) as unknown as (...args: unknown[]) => unknown;
  const instrumented = (...args: unknown[]): unknown => {
    const attempt: AcquireAttempt = {
      stackHolder: captureAcquireStack(),
      waitingAhead: pgPool.waitingCount,
    };
    const [first, ...rest] = args;
    if (typeof first === "function") {
      // Callback form. Log, then hand pg's own callback the untouched error
      // and arguments so its control flow is byte-for-byte what it was.
      const callback = first as (...callbackArgs: unknown[]) => unknown;
      const wrapped = (err: unknown, ...callbackRest: unknown[]): unknown => {
        logAcquireTimeout(pgPool, attempt, err);
        return callback(err, ...callbackRest);
      };
      return originalConnect(wrapped, ...rest);
    }
    return (originalConnect(...args) as Promise<unknown>).catch((err: unknown) => {
      logAcquireTimeout(pgPool, attempt, err);
      throw err;
    });
  };
  pgPool.connect = instrumented as unknown as PgPool["connect"];
}

/**
 * Create and return a PostgreSQL connection pool.
 * Reuses existing pool if already created.
 */
export function createPool(databaseUrl: string, concurrencyOrOptions?: number | CreatePoolOptions): PgPool {
  if (pool) return pool;

  const options: CreatePoolOptions =
    typeof concurrencyOrOptions === "number" ? { concurrency: concurrencyOrOptions } : (concurrencyOrOptions ?? {});
  const max = options.max ?? computePoolMax(options.concurrency);

  const safeCeiling = safePoolCeiling();
  if (max > safeCeiling) {
    log.warn("DB pool max exceeds a safe fraction of postgres max_connections", {
      pool_max: max,
      assumed_pg_max_connections: ASSUMED_PG_MAX_CONNECTIONS,
      safe_ceiling: safeCeiling,
      hint: "Lower WORKER_CONCURRENCY or raise postgres max_connections; other services also need connections.",
    });
  }

  pool = new Pool({
    connectionString: databaseUrl,
    max,
    idleTimeoutMillis: 30_000,
    // NOTE: the pool's size is capped (computePoolMax) so six workers fit
    // max_connections; this timeout stays unchanged. The acquire-timeout
    // telemetry below is the signal that the cap queues too long.
    connectionTimeoutMillis: 5_000,
  });
  log.info("DB pool created", { max });

  pool.on("error", (err: Error) => {
    log.error("Unexpected pool error", { error: err.message });
  });
  instrumentAcquireTelemetry(pool);

  return pool;
}

/**
 * Close the pool and all connections.
 */
export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
    log.info("Pool closed");
  }
}

/**
 * Check if the database is reachable.
 */
export async function checkHealth(): Promise<boolean> {
  if (!pool) return false;
  try {
    const client = await pool.connect();
    try {
      await client.query("SELECT 1");
      return true;
    } finally {
      client.release();
    }
  } catch {
    return false;
  }
}
