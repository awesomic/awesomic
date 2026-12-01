/**
 * Worker runtime metrics: once a minute, one structured log line (it reaches
 * Sentry Logs through the shared logger) and the same snapshot on `/metrics`.
 *
 * Covers the four signals an incident needs and nothing else today exposes:
 * event-loop lag, per-route latency, pg pool pressure, and Redis memory. This
 * module only observes — it never restarts, kills, or throttles anything.
 *
 * Privacy: route keys are static route templates from the route registry (never
 * a raw URL, id, or query string); no request body, header, or user value is
 * recorded.
 */

import type Redis from "ioredis";
import { getPoolAcquireTimeoutCount, type PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import {
  createResourceUsageSampler,
  createStallCpuMeter,
  type ResourceUsage,
  type StallCpuReading,
} from "./resource-usage.ts";

const log = createLogger("runtime-metrics");

/** One log line + `/metrics` refresh per window. */
export const RUNTIME_METRICS_INTERVAL_MS = 60_000;
/** Event-loop lag sampler period: 120 samples a minute, negligible cost. */
export const EVENT_LOOP_SAMPLE_INTERVAL_MS = 500;
/** Per-route sample cap per window; beyond it reservoir sampling keeps percentiles honest. */
const MAX_SAMPLES_PER_ROUTE = 2_000;
/** The log line carries the routes with the most total time; `/metrics` carries all. */
const LOGGED_ROUTE_LIMIT = 25;
/** Redis INFO must never stall the metrics tick on a wedged Redis. */
const REDIS_INFO_TIMEOUT_MS = 2_000;
/** The one log message, named so the emitter and its test agree. */
export const RUNTIME_METRICS_LOG_MESSAGE = "Runtime metrics";

export interface LatencySummary {
  count: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  max_ms: number;
}

export interface RouteLatencySummary extends LatencySummary {
  route: string;
  total_ms: number;
}

export interface RuntimeMetricsSnapshot extends ResourceUsage {
  window_ms: number;
  event_loop_lag_p50_ms: number;
  event_loop_lag_p99_ms: number;
  event_loop_lag_max_ms: number;
  pool_total: number;
  pool_idle: number;
  pool_waiting: number;
  /** Queued-acquire timeouts during this window. */
  pool_acquire_timeouts: number;
  redis_used_memory_bytes: number | null;
  /** Redis-lifetime counter (resets only when Redis restarts). */
  redis_evicted_keys: number | null;
  routes: RouteLatencySummary[];
  collected_at: string;
}

/** Nearest-rank percentile over an ascending array; 0 for an empty array. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] ?? 0;
}

const round = (ms: number): number => Math.round(ms * 10) / 10;

/** Bounded per-window latency recorder: exact count/max/total, reservoir-sampled percentiles. */
export class LatencyWindow {
  private samples: number[] = [];
  private count = 0;
  private max = 0;
  private total = 0;

  constructor(
    private readonly capacity = MAX_SAMPLES_PER_ROUTE,
    private readonly random: () => number = Math.random,
  ) {}

  add(ms: number): void {
    this.count += 1;
    this.total += ms;
    if (ms > this.max) this.max = ms;
    if (this.samples.length < this.capacity) {
      this.samples.push(ms);
      return;
    }
    const slot = Math.floor(this.random() * this.count);
    if (slot < this.capacity) this.samples[slot] = ms;
  }

  get size(): number {
    return this.count;
  }

  get totalMs(): number {
    return this.total;
  }

  summary(): LatencySummary {
    const sorted = [...this.samples].sort((a, b) => a - b);
    return {
      count: this.count,
      p50_ms: round(percentile(sorted, 50)),
      p95_ms: round(percentile(sorted, 95)),
      p99_ms: round(percentile(sorted, 99)),
      max_ms: round(this.max),
    };
  }
}

export interface LagSamplerDeps {
  now?: () => number;
  intervalMs?: number;
  /** Every measured lag, as it is measured; the stall reporter listens here. */
  onSample?: (lagMs: number) => void;
}

/**
 * Timer-drift sampler: schedule a tick every `intervalMs`; how late it fires
 * is how long the event loop was blocked. `observe` is exported for tests.
 */
export function createEventLoopLagSampler(deps: LagSamplerDeps = {}) {
  const now = deps.now ?? (() => performance.now());
  const intervalMs = deps.intervalMs ?? EVENT_LOOP_SAMPLE_INTERVAL_MS;
  let window = new LatencyWindow();
  let last = now();
  let timer: ReturnType<typeof setInterval> | null = null;

  function observe(): void {
    const current = now();
    const lag = Math.max(0, current - last - intervalMs);
    window.add(lag);
    last = current;
    deps.onSample?.(lag);
  }

  return {
    observe,
    start(): void {
      if (timer) return;
      last = now();
      timer = setInterval(observe, intervalMs);
      timer.unref?.();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
    },
    /** Summary of the window so far, then start a fresh window. */
    drain(): LatencySummary {
      const summary = window.summary();
      window = new LatencyWindow();
      return summary;
    },
  };
}

/** One sample this late means the worker stopped serving everyone; worth one log line. */
export const EVENT_LOOP_STALL_THRESHOLD_MS = 500;
/** At most one stall line per this gap, so a worker frozen in a loop cannot flood the logs. */
export const EVENT_LOOP_STALL_MIN_GAP_MS = 5_000;
export const EVENT_LOOP_STALL_LOG_MESSAGE = "Event loop stall";
const STALL_LIST_LIMIT = 10;
const FINISHED_RING_LIMIT = 200;

export interface EventLoopStallReport {
  stall_ms: number;
  in_flight_total: number;
  /** Requests still running when the stall ended, oldest first. */
  in_flight: Array<{ route: string; age_ms: number }>;
  /** Requests that returned during the stall, longest first: the blocker has often just finished. */
  finished_during: Array<{ route: string; duration_ms: number }>;
}

/**
 * The minute summary says the worker froze for seconds; it cannot say why,
 * because the frozen code is synchronous and leaves no trace of its own. This
 * keeps the requests in flight and the ones that just returned, so the moment a
 * sample comes back late it can name what the worker was doing.
 */
export function createEventLoopStallReporter(
  deps: { now?: () => number; thresholdMs?: number; minGapMs?: number } = {},
) {
  const now = deps.now ?? (() => performance.now());
  const thresholdMs = deps.thresholdMs ?? EVENT_LOOP_STALL_THRESHOLD_MS;
  const minGapMs = deps.minGapMs ?? EVENT_LOOP_STALL_MIN_GAP_MS;
  const inFlight = new Map<number, { route: string; startedAt: number }>();
  const finished: Array<{ route: string; startedAt: number; endedAt: number }> = [];
  let nextId = 0;
  let lastReportAt = Number.NEGATIVE_INFINITY;

  return {
    /** Mark a request as running; call the returned function once it ends. */
    begin(route: string): () => void {
      const id = nextId++;
      inFlight.set(id, { route, startedAt: now() });
      return () => {
        const entry = inFlight.get(id);
        if (!entry) return;
        inFlight.delete(id);
        finished.push({ ...entry, endedAt: now() });
        if (finished.length > FINISHED_RING_LIMIT) finished.splice(0, finished.length - FINISHED_RING_LIMIT);
      };
    },
    /** A report when `lagMs` is a stall worth logging, else null. */
    observe(lagMs: number): EventLoopStallReport | null {
      if (lagMs < thresholdMs) return null;
      const at = now();
      if (at - lastReportAt < minGapMs) return null;
      lastReportAt = at;
      // The loop was blocked for the last `lagMs`; a synchronous blocker returns at about `at`.
      const since = at - lagMs;
      return {
        stall_ms: round(lagMs),
        in_flight_total: inFlight.size,
        in_flight: [...inFlight.values()]
          .sort((a, b) => a.startedAt - b.startedAt)
          .slice(0, STALL_LIST_LIMIT)
          .map((e) => ({ route: e.route, age_ms: round(at - e.startedAt) })),
        finished_during: finished
          .filter((f) => f.endedAt >= since)
          .sort((a, b) => b.endedAt - b.startedAt - (a.endedAt - a.startedAt))
          .slice(0, STALL_LIST_LIMIT)
          .map((f) => ({ route: f.route, duration_ms: round(f.endedAt - f.startedAt) })),
      };
    },
  };
}

/** Per-route latency windows keyed by route template label. */
export function createRouteLatencyRecorder() {
  let windows = new Map<string, LatencyWindow>();
  return {
    record(route: string, ms: number): void {
      let window = windows.get(route);
      if (!window) {
        window = new LatencyWindow();
        windows.set(route, window);
      }
      window.add(ms);
    },
    /** All routes' summaries, most total time first, then start a fresh window. */
    drain(): RouteLatencySummary[] {
      const summaries = [...windows].map(([route, window]) => ({
        route,
        ...window.summary(),
        total_ms: round(window.totalMs),
      }));
      windows = new Map();
      return summaries.sort((a, b) => b.total_ms - a.total_ms);
    },
  };
}

/** Read one integer field from a Redis `INFO` section; null when absent. */
export function parseRedisInfoField(info: string, field: string): number | null {
  const match = info.match(new RegExp(`^${field}:(\\d+)\\s*$`, "m"));
  return match?.[1] ? Number(match[1]) : null;
}

async function readRedisInfo(redis: Redis): Promise<{ usedMemory: number | null; evictedKeys: number | null }> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error("redis INFO timed out")), REDIS_INFO_TIMEOUT_MS);
  });
  try {
    const [memory, stats] = await Promise.race([Promise.all([redis.info("memory"), redis.info("stats")]), deadline]);
    return {
      usedMemory: parseRedisInfoField(memory, "used_memory"),
      evictedKeys: parseRedisInfoField(stats, "evicted_keys"),
    };
  } finally {
    clearTimeout(timeout);
  }
}

export interface RuntimeMetricsDeps {
  pool: Pick<PgPool, "totalCount" | "idleCount" | "waitingCount">;
  redis?: Redis;
  windowMs?: number;
  lagSampler?: ReturnType<typeof createEventLoopLagSampler>;
  routeRecorder?: ReturnType<typeof createRouteLatencyRecorder>;
  resourceSampler?: ReturnType<typeof createResourceUsageSampler>;
  acquireTimeoutCount?: () => number;
}

const routeRecorder = createRouteLatencyRecorder();
let latestSnapshot: RuntimeMetricsSnapshot | null = null;

const stallReporter = createEventLoopStallReporter();

/** Mark a request as running for stall attribution; call the result when it ends (route dispatcher). */
export function beginRouteInFlight(route: string): () => void {
  return stallReporter.begin(route);
}

function logStall(lagMs: number, cpu: StallCpuReading): void {
  const report = stallReporter.observe(lagMs);
  if (!report) return;
  // Heap size beside the stall: a multi-second freeze with an idle request list
  // and a large heap points at the garbage collector rather than our code.
  const memory = process.memoryUsage();
  log.warn(EVENT_LOOP_STALL_LOG_MESSAGE, {
    ...report,
    // Read cpu_ms against stall_ms, not cpu_busy_pct against a fixed bar: the window
    // is the stall plus one full 500 ms sampler interval, so a fully busy 500 ms
    // stall reads anywhere from 50% to 100%. cpu_ms near or above stall_ms: usually our own code or the
    // collector (it is the whole process, so another thread can produce it too).
    // cpu_ms far below stall_ms: off the CPU — a synchronous I/O wait, a busy host
    // (see host_load_1m), or the CPU quota. `throttled_ms` is the whole container's throttling in the same
    // window, so it points at the quota without proving the worker was the one held.
    ...cpu,
    // Sentry keeps scalar attributes only; the same lists as text stay searchable there.
    in_flight_text: report.in_flight.map((e) => `${e.route} ${e.age_ms}ms`).join("; "),
    finished_during_text: report.finished_during.map((e) => `${e.route} ${e.duration_ms}ms`).join("; "),
    rss_mb: Math.round(memory.rss / 1_048_576),
    heap_used_mb: Math.round(memory.heapUsed / 1_048_576),
  });
}

/** Record one handled request against its route template label (called by the route dispatcher). */
export function recordRouteTiming(route: string, ms: number): void {
  routeRecorder.record(route, ms);
}

/** The most recent minute's snapshot, for `/metrics`; null until the first window closes. */
export function getLatestRuntimeMetrics(): RuntimeMetricsSnapshot | null {
  return latestSnapshot;
}

/** Close one window: drain samplers, read pool + Redis, build the snapshot. */
export function createRuntimeMetricsCollector(deps: RuntimeMetricsDeps) {
  // Created with the lag sampler, so the first stall window starts when sampling
  // starts, not at module import; sampled on every tick, stall or not, so a
  // stall's reading covers only that stall.
  const stallCpu = createStallCpuMeter();
  const lagSampler =
    deps.lagSampler ?? createEventLoopLagSampler({ onSample: (lag) => logStall(lag, stallCpu.sample()) });
  const routes = deps.routeRecorder ?? routeRecorder;
  const acquireTimeoutCount = deps.acquireTimeoutCount ?? getPoolAcquireTimeoutCount;
  let lastAcquireTimeouts = acquireTimeoutCount();
  const resources = deps.resourceSampler ?? createResourceUsageSampler();
  // Prime the CPU baseline so the first window already carries a CPU share.
  resources.sample();

  return {
    lagSampler,
    async collect(): Promise<RuntimeMetricsSnapshot> {
      const lag = lagSampler.drain();
      const routeSummaries = routes.drain();
      const acquireTimeouts = acquireTimeoutCount();
      const redisInfo = deps.redis
        ? await readRedisInfo(deps.redis).catch((err: unknown) => {
            log.warn("Runtime metrics: Redis INFO unavailable", {
              error: err instanceof Error ? err.message : String(err),
            });
            return { usedMemory: null, evictedKeys: null };
          })
        : { usedMemory: null, evictedKeys: null };
      const snapshot: RuntimeMetricsSnapshot = {
        window_ms: deps.windowMs ?? RUNTIME_METRICS_INTERVAL_MS,
        event_loop_lag_p50_ms: lag.p50_ms,
        event_loop_lag_p99_ms: lag.p99_ms,
        event_loop_lag_max_ms: lag.max_ms,
        pool_total: deps.pool.totalCount,
        pool_idle: deps.pool.idleCount,
        pool_waiting: deps.pool.waitingCount,
        pool_acquire_timeouts: acquireTimeouts - lastAcquireTimeouts,
        redis_used_memory_bytes: redisInfo.usedMemory,
        redis_evicted_keys: redisInfo.evictedKeys,
        routes: routeSummaries,
        ...resources.sample(),
        collected_at: new Date().toISOString(),
      };
      lastAcquireTimeouts = acquireTimeouts;
      return snapshot;
    },
  };
}

/** The log-line payload: the snapshot with routes trimmed to the heaviest ones. */
export function runtimeMetricsLogFields(snapshot: RuntimeMetricsSnapshot): Record<string, unknown> {
  return {
    ...snapshot,
    route_count: snapshot.routes.length,
    routes: snapshot.routes.slice(0, LOGGED_ROUTE_LIMIT),
  };
}

/** Start the lag sampler and the once-a-minute log line. Timers are unref'd; observation only. */
export function startRuntimeMetrics(deps: RuntimeMetricsDeps): { stop(): void } {
  const collector = createRuntimeMetricsCollector(deps);
  collector.lagSampler.start();
  let collecting = false;
  const timer = setInterval(() => {
    if (collecting) return;
    collecting = true;
    collector
      .collect()
      .then((snapshot) => {
        latestSnapshot = snapshot;
        log.info(RUNTIME_METRICS_LOG_MESSAGE, runtimeMetricsLogFields(snapshot));
      })
      .catch((err: unknown) => {
        log.warn("Runtime metrics collection failed", { error: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        collecting = false;
      });
  }, deps.windowMs ?? RUNTIME_METRICS_INTERVAL_MS);
  timer.unref?.();
  return {
    stop(): void {
      clearInterval(timer);
      collector.lagSampler.stop();
    },
  };
}
