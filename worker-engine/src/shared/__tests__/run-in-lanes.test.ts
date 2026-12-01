import { describe, expect, test } from "bun:test";
import { runInLanes } from "../run-in-lanes.ts";

describe("runInLanes", () => {
  test("runs every item with at most the given lanes in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    const seen: number[] = [];
    await runInLanes([1, 2, 3, 4, 5], 2, async (item) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Bun.sleep(1);
      seen.push(item);
      inFlight--;
    });
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5]);
    expect(peak).toBe(2);
  });

  test("the first failure stops new items and every lane settles before it is thrown", async () => {
    const started: number[] = [];
    let slowFinished = false;
    const run = runInLanes([1, 2, 3, 4], 2, async (item) => {
      started.push(item);
      if (item === 1) {
        await Bun.sleep(20);
        slowFinished = true;
        return;
      }
      throw new Error(`boom ${item}`);
    });
    await expect(run).rejects.toThrow("boom 2");
    expect(slowFinished).toBe(true);
    expect(started).toEqual([1, 2]);
  });

  test("an aborted signal stops the lanes", async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(runInLanes([1], 1, async () => undefined, abort.signal)).rejects.toThrow();
  });

  test("no items runs nothing", async () => {
    await runInLanes([], 4, async () => {
      throw new Error("never");
    });
  });
});
