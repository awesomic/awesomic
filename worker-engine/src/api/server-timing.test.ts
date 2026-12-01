import { expect, test } from "bun:test";
import { createServerTiming, upstreamTimings } from "./server-timing.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("lists each step in the order it started, then the total, as name;dur=ms", async () => {
  const timing = createServerTiming();
  await timing.time("flags", async () => "on");
  await Promise.all([timing.time("marketplace", () => wait(20)), timing.time("studio", () => wait(1))]);
  const header = timing.header();
  expect(header).toMatch(/^flags;dur=\d+\.\d, marketplace;dur=\d+\.\d, studio;dur=\d+\.\d, total;dur=\d+\.\d$/);
  const marketplace = Number(header.match(/marketplace;dur=([\d.]+)/)?.[1]);
  expect(marketplace).toBeGreaterThanOrEqual(15);
});

test("a step that throws still records its time and passes the error on", async () => {
  const timing = createServerTiming();
  await expect(timing.time("board", () => Promise.reject(new Error("down")))).rejects.toThrow("down");
  expect(timing.header()).toMatch(/^board;dur=\d+\.\d, total;dur=\d+\.\d$/);
});

test("a recorded wait and relayed upstream entries keep their place", () => {
  const timing = createServerTiming();
  timing.record("marketplace_ratelimit_wait", 0);
  timing.relay(upstreamTimings('db;dur=41.2, serialize;dur=8, tasks;desc="312"', ["db", "serialize", "tasks"]), "pz_");
  expect(timing.header()).toMatch(
    /^marketplace_ratelimit_wait;dur=0\.0, pz_db;dur=41\.2, pz_serialize;dur=8, pz_tasks;desc="312", total;dur=[\d.]+$/,
  );
});

test("an upstream header gives only the named entries and only numeric durations or short descriptions", () => {
  expect(
    upstreamTimings('db;dur=1.5;desc="x, cfExtPri", other;dur=9, serialize;dur=abc, tasks;desc="12";dur=3', [
      "db",
      "serialize",
      "tasks",
    ]),
  ).toEqual([
    { name: "db", params: "dur=1.5" },
    { name: "tasks", params: 'desc="12";dur=3' },
  ]);
  expect(upstreamTimings(null, ["db"])).toEqual([]);
});
