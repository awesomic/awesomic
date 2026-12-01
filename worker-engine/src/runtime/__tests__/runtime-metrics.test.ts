import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import { createRouteDispatcher, routeTemplateLabel } from "@/api/route-registry.ts";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import {
  beginRouteInFlight,
  createEventLoopLagSampler,
  createRouteLatencyRecorder,
  createRuntimeMetricsCollector,
  EVENT_LOOP_SAMPLE_INTERVAL_MS,
  EVENT_LOOP_STALL_LOG_MESSAGE,
  getLatestRuntimeMetrics,
  LatencyWindow,
  parseRedisInfoField,
  percentile,
  RUNTIME_METRICS_LOG_MESSAGE,
  recordRouteTiming,
  startRuntimeMetrics,
} from "../runtime-metrics.ts";

const UUID = "00000000-0000-4000-8000-000000000001";
const fakePool = { totalCount: 28, idleCount: 20, waitingCount: 3 };
const fakeRedis = {
  info: async (section: string) =>
    section === "memory"
      ? "# Memory\r\nused_memory:1048576\r\nused_memory_human:1.00M\r\n"
      : "# Stats\r\nevicted_keys:7\r\nexpired_keys:2\r\n",
} as unknown as Redis;

describe("percentile", () => {
  test("nearest-rank over an ascending array", () => {
    const sorted = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(sorted, 50)).toBe(50);
    expect(percentile(sorted, 95)).toBe(95);
    expect(percentile(sorted, 99)).toBe(99);
    expect(percentile([42], 99)).toBe(42);
    expect(percentile([], 50)).toBe(0);
  });
});

describe("LatencyWindow", () => {
  test("keeps exact count and max while sampling beyond capacity", () => {
    const window = new LatencyWindow(10, () => 0.99);
    for (let i = 1; i <= 1_000; i += 1) window.add(i);
    const summary = window.summary();
    expect(summary.count).toBe(1_000);
    expect(summary.max_ms).toBe(1_000);
    expect(window.totalMs).toBe(500_500);
  });
});

describe("event-loop lag sampler", () => {
  test("measures how late each tick fires and resets on drain", () => {
    let clock = 0;
    const sampler = createEventLoopLagSampler({ now: () => clock, intervalMs: 500 });
    sampler.start();
    sampler.stop();
    for (const step of [500, 500, 500, 1_700, 510]) {
      clock += step;
      sampler.observe();
    }
    const lag = sampler.drain();
    expect(lag.count).toBe(5);
    expect(lag.max_ms).toBe(1_200);
    expect(lag.p50_ms).toBe(0);
    expect(lag.p99_ms).toBe(1_200);
    expect(sampler.drain().count).toBe(0);
  });
});

describe("route template labels", () => {
  test("use the static template without constraints, never the raw path", () => {
    expect(routeTemplateLabel({ id: "files.list", path: "/projects/:projectId(uuid)/files" }, "GET")).toBe(
      "GET /projects/:projectId/files",
    );
    expect(routeTemplateLabel({ id: "skills.get", path: "/skills/:skillId(segment)" }, "PATCH")).toBe(
      "PATCH /skills/:skillId",
    );
    expect(routeTemplateLabel({ id: "agent-session-events" }, "GET")).toBe("GET [agent-session-events]");
    expect(routeTemplateLabel({ id: "x", path: "/x" }, "BREW")).toBe("OTHER /x");
  });

  test("the dispatcher reports one timing per matched request under its template", async () => {
    const timings: Array<[string, number]> = [];
    const dispatcher = createRouteDispatcher({
      entries: [
        {
          id: "files.list",
          method: "GET",
          path: "/projects/:projectId(uuid)/files",
          access: "public",
          handler: () => new Response("ok"),
        },
      ],
      hasAuthCredential: () => true,
      requireAuth: false,
      unauthorizedResponse: () => new Response(null, { status: 401 }),
      onRouteTiming: (route, ms) => timings.push([route, ms]),
    });
    await dispatcher.handle(new Request(`http://w/projects/${UUID}/files?token=secret`));
    await dispatcher.handle(new Request("http://w/unmatched"));
    expect(timings).toHaveLength(1);
    expect(timings[0]?.[0]).toBe("GET /projects/:projectId/files");
  });
});

describe("route latency recorder", () => {
  test("summarizes each route and orders by total time", () => {
    const recorder = createRouteLatencyRecorder();
    for (let i = 0; i < 10; i += 1) recorder.record("GET /a", 1);
    recorder.record("GET /b", 500);
    const routes = recorder.drain();
    expect(routes.map((r) => r.route)).toEqual(["GET /b", "GET /a"]);
    expect(routes[1]).toMatchObject({ count: 10, p50_ms: 1, p95_ms: 1, p99_ms: 1, max_ms: 1, total_ms: 10 });
    expect(recorder.drain()).toEqual([]);
  });
});

describe("runtime metrics collector", () => {
  test("parses Redis INFO fields", () => {
    expect(parseRedisInfoField("used_memory:123\r\nused_memory_rss:9\r\n", "used_memory")).toBe(123);
    expect(parseRedisInfoField("evicted_keys:0\r\n", "evicted_keys")).toBe(0);
    expect(parseRedisInfoField("", "evicted_keys")).toBeNull();
  });

  test("reports pool pressure, acquire timeouts per window, and Redis memory", async () => {
    let timeouts = 5;
    const collector = createRuntimeMetricsCollector({
      pool: fakePool,
      redis: fakeRedis,
      routeRecorder: createRouteLatencyRecorder(),
      acquireTimeoutCount: () => timeouts,
    });
    timeouts = 7;
    const snapshot = await collector.collect();
    expect(snapshot).toMatchObject({
      pool_total: 28,
      pool_idle: 20,
      pool_waiting: 3,
      pool_acquire_timeouts: 2,
      redis_used_memory_bytes: 1_048_576,
      redis_evicted_keys: 7,
    });
    expect((await collector.collect()).pool_acquire_timeouts).toBe(0);
  });

  test("a Redis failure leaves Redis fields null instead of failing the line", async () => {
    const brokenRedis = { info: async () => Promise.reject(new Error("down")) } as unknown as Redis;
    const collector = createRuntimeMetricsCollector({
      pool: fakePool,
      redis: brokenRedis,
      routeRecorder: createRouteLatencyRecorder(),
    });
    const snapshot = await collector.collect();
    expect(snapshot.redis_used_memory_bytes).toBeNull();
    expect(snapshot.redis_evicted_keys).toBeNull();
  });
});

describe("the minute line", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("info");
  });
  afterEach(() => restoreLogLevel());

  test("carries every field, reaches /metrics, and never a raw URL or query string", async () => {
    const dispatcher = createRouteDispatcher({
      entries: [
        {
          id: "files.list",
          method: "GET",
          path: "/projects/:projectId(uuid)/files",
          access: "public",
          handler: () => new Response("ok"),
        },
      ],
      hasAuthCredential: () => true,
      requireAuth: false,
      unauthorizedResponse: () => new Response(null, { status: 401 }),
      onRouteTiming: recordRouteTiming,
    });

    const lines: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      if (typeof chunk === "string") lines.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    const metrics = startRuntimeMetrics({ pool: fakePool, redis: fakeRedis, windowMs: 30 });
    try {
      await dispatcher.handle(new Request(`http://w/projects/${UUID}/files?token=secret-value&q=hello`));
      const deadline = Date.now() + 2_000;
      while (!lines.some((line) => line.includes(RUNTIME_METRICS_LOG_MESSAGE)) && Date.now() < deadline) {
        await Bun.sleep(10);
      }
    } finally {
      metrics.stop();
      process.stdout.write = originalWrite;
    }

    const raw = lines.find((line) => line.includes(RUNTIME_METRICS_LOG_MESSAGE));
    if (!raw) throw new Error("no runtime metrics line was written");
    const entry = JSON.parse(raw) as Record<string, unknown>;
    for (const field of [
      "process_cpu_pct",
      "process_rss_mb",
      "container_memory_mb",
      "container_cpu_pct",
      "container_cpus",
      "host_cpu_pct",
      "host_load_1m",
      "host_cpus",
      "host_memory_available_mb",
      "host_disk_total_mb",
      "host_disk_available_mb",
      "artifacts_disk_total_mb",
      "artifacts_disk_available_mb",
      "event_loop_lag_p50_ms",
      "event_loop_lag_p99_ms",
      "event_loop_lag_max_ms",
      "pool_total",
      "pool_idle",
      "pool_waiting",
      "pool_acquire_timeouts",
      "redis_used_memory_bytes",
      "redis_evicted_keys",
      "route_count",
      "routes",
    ]) {
      expect(entry).toHaveProperty(field);
    }
    expect(entry.routes).toContainEqual(expect.objectContaining({ route: "GET /projects/:projectId/files", count: 1 }));
    expect(raw).not.toContain("?");
    expect(raw).not.toContain("secret-value");
    expect(raw).not.toContain(UUID);
    expect(getLatestRuntimeMetrics()?.pool_total).toBe(28);
  });
});

describe("the stall line", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("warn");
  });
  afterEach(() => restoreLogLevel());

  test("a handler that blocks the worker is named in the log, by template, without its URL", async () => {
    let handlerCpuMs = 0;
    const dispatcher = createRouteDispatcher({
      entries: [
        {
          id: "files.list",
          method: "GET",
          path: "/projects/:projectId(uuid)/files",
          access: "public",
          handler: () => {
            // Synchronous work the event loop cannot interrupt: what a stall is.
            const cpuBefore = process.cpuUsage();
            const until = performance.now() + 1_300;
            while (performance.now() < until) {}
            const spun = process.cpuUsage(cpuBefore);
            handlerCpuMs = (spun.user + spun.system) / 1_000;
            return new Response("ok");
          },
        },
      ],
      hasAuthCredential: () => true,
      requireAuth: false,
      unauthorizedResponse: () => new Response(null, { status: 401 }),
      onRouteTiming: recordRouteTiming,
      onRouteStart: beginRouteInFlight,
    });

    // Warnings may go to either stream depending on the logger's sink.
    const lines: string[] = [];
    const originalOut = process.stdout.write.bind(process.stdout);
    const originalErr = process.stderr.write.bind(process.stderr);
    const capture = ((chunk: unknown) => {
      if (typeof chunk === "string") lines.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    process.stdout.write = capture;
    process.stderr.write = capture;
    // Let earlier tests' timers settle, so the first lag tick measures only the handler's stall.
    await Bun.sleep(EVENT_LOOP_SAMPLE_INTERVAL_MS);
    const cpuAtStart = process.cpuUsage();
    const startedAt = performance.now();
    let wallSinceStart = 0;
    let cpuSinceStartMs = 0;
    const metrics = startRuntimeMetrics({ pool: fakePool, redis: fakeRedis, windowMs: 60_000 });
    try {
      // The first lag tick is the stall itself, so its window opens at sampler start.
      await dispatcher.handle(new Request(`http://w/projects/${UUID}/files?token=secret-value`));
      const deadline = Date.now() + 2_000;
      while (!lines.some((line) => line.includes(EVENT_LOOP_STALL_LOG_MESSAGE)) && Date.now() < deadline) {
        await Bun.sleep(10);
      }
      wallSinceStart = performance.now() - startedAt;
      const cpuSinceStart = process.cpuUsage(cpuAtStart);
      cpuSinceStartMs = (cpuSinceStart.user + cpuSinceStart.system) / 1_000;
    } finally {
      metrics.stop();
      process.stdout.write = originalOut;
      process.stderr.write = originalErr;
    }

    const raw = lines.find((line) => line.includes(EVENT_LOOP_STALL_LOG_MESSAGE));
    if (!raw) throw new Error("no stall line was written");
    const entry = JSON.parse(raw) as {
      stall_ms: number;
      finished_during: Array<{ route: string; duration_ms: number }>;
      heap_used_mb: number;
      window_ms: number;
      cpu_ms: number;
      cpu_busy_pct: number;
      throttled_ms: number | null;
      host_load_1m: number;
    };
    expect(entry.stall_ms).toBeGreaterThan(500);
    // The window covers the stall and starts at sampler start, never earlier.
    expect(entry.window_ms).toBeGreaterThanOrEqual(entry.stall_ms);
    expect(entry.window_ms).toBeLessThanOrEqual(Math.ceil(wallSinceStart) + 1);
    // Its CPU holds at least the handler's own spin and at most what the process used since start;
    // both bounds hold on a contended runner. "About 100% busy" is proven by the meter's own tests.
    expect(entry.cpu_ms).toBeGreaterThanOrEqual(Math.floor(handlerCpuMs) - 1);
    expect(entry.cpu_ms).toBeLessThanOrEqual(Math.ceil(cpuSinceStartMs) + 1);
    expect(entry.cpu_busy_pct).toBeGreaterThan(0);
    expect(entry.throttled_ms === null || typeof entry.throttled_ms === "number").toBe(true);
    expect(typeof entry.host_load_1m).toBe("number");
    expect(entry.finished_during.map((f) => f.route)).toContain("GET /projects/:projectId/files");
    expect(raw).toContain("finished_during_text");
    expect(typeof entry.heap_used_mb).toBe("number");
    expect(raw).not.toContain("secret-value");
    expect(raw).not.toContain(UUID);
  });
});
