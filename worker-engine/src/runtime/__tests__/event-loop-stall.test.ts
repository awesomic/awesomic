import { describe, expect, test } from "bun:test";
import { createEventLoopStallReporter } from "../runtime-metrics.ts";

function clock(start = 1_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("event-loop stall reporter (what was running when the worker froze)", () => {
  test("a short lag reports nothing", () => {
    const c = clock();
    const stalls = createEventLoopStallReporter({ now: c.now, thresholdMs: 500, minGapMs: 5_000 });
    expect(stalls.observe(120)).toBeNull();
  });

  test("a long lag names the requests still running, oldest first, with their age", () => {
    const c = clock();
    const stalls = createEventLoopStallReporter({ now: c.now, thresholdMs: 500, minGapMs: 5_000 });
    stalls.begin("GET /tasks");
    c.advance(100);
    stalls.begin("GET /agent/sessions/:sessionId/artifacts/discover");
    c.advance(1_900);
    const report = stalls.observe(1_800);
    expect(report?.stall_ms).toBe(1_800);
    expect(report?.in_flight).toEqual([
      { route: "GET /tasks", age_ms: 2_000 },
      { route: "GET /agent/sessions/:sessionId/artifacts/discover", age_ms: 1_900 },
    ]);
  });

  test("requests that finished during the stall are named too — the blocker has often just returned", () => {
    const c = clock();
    const stalls = createEventLoopStallReporter({ now: c.now, thresholdMs: 500, minGapMs: 5_000 });
    const earlier = stalls.begin("GET /home");
    c.advance(50);
    earlier();
    c.advance(5_000);
    const culprit = stalls.begin("GET [files.list]");
    c.advance(2_400);
    culprit();
    c.advance(10);
    const report = stalls.observe(2_000);
    expect(report?.finished_during).toEqual([{ route: "GET [files.list]", duration_ms: 2_400 }]);
    expect(report?.in_flight).toEqual([]);
  });

  test("only requests that finished inside the stall window count, not ones just before it", () => {
    const c = clock();
    const stalls = createEventLoopStallReporter({ now: c.now, thresholdMs: 500, minGapMs: 5_000 });
    const before = stalls.begin("GET /before");
    const inside = stalls.begin("GET /inside");
    c.advance(100);
    before(); // t=1_100: one tick before the stall begins
    c.advance(10); // stall starts at t=1_110
    c.advance(1); // t=1_111: inside the window
    inside();
    c.advance(999); // t=2_110: the late sample arrives
    const report = stalls.observe(1_000);
    expect(report?.finished_during).toEqual([{ route: "GET /inside", duration_ms: 111 }]);
  });

  test("one report per gap, so a frozen worker cannot flood the logs", () => {
    const c = clock();
    const stalls = createEventLoopStallReporter({ now: c.now, thresholdMs: 500, minGapMs: 5_000 });
    expect(stalls.observe(900)).not.toBeNull();
    c.advance(1_000);
    expect(stalls.observe(900)).toBeNull();
    c.advance(5_000);
    expect(stalls.observe(900)).not.toBeNull();
  });

  test("a request that ends twice or never started cannot corrupt the in-flight set", () => {
    const c = clock();
    const stalls = createEventLoopStallReporter({ now: c.now, thresholdMs: 500, minGapMs: 0 });
    const end = stalls.begin("GET /tasks");
    end();
    end();
    c.advance(600);
    expect(stalls.observe(600)?.in_flight).toEqual([]);
  });

  test("lists stay bounded however busy the worker is", () => {
    const c = clock();
    const stalls = createEventLoopStallReporter({ now: c.now, thresholdMs: 500, minGapMs: 0 });
    for (let i = 0; i < 50; i++) stalls.begin(`GET /r${i}`);
    for (let i = 0; i < 50; i++) stalls.begin(`GET /f${i}`)();
    c.advance(700);
    const report = stalls.observe(700);
    expect(report?.in_flight.length).toBe(10);
    expect(report?.finished_during.length).toBe(10);
    expect(report?.in_flight_total).toBe(50);
  });
});
