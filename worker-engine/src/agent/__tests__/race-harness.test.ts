import { describe, expect, test } from "bun:test";
import { createRaceHarness } from "./race-harness.ts";

describe("createRaceHarness", () => {
  test("deterministically interleaves two operations at named instruction points", async () => {
    const race = createRaceHarness({
      first: ["after-read"],
      second: ["after-read"],
    } as const);
    const order: string[] = [];

    const run = async (operation: "first" | "second") => {
      order.push(`${operation}:before`);
      await race.pauseAt(operation, "after-read");
      order.push(`${operation}:after`);
    };

    const first = run("first");
    await race.waitUntilPaused("first", "after-read");
    const second = run("second");
    await race.waitUntilPaused("second", "after-read");

    race.release("second", "after-read");
    await second;
    race.release("first", "after-read");
    await first;

    expect(order).toEqual(["first:before", "second:before", "second:after", "first:after"]);
    expect(() => race.assertComplete()).not.toThrow();
  });

  test("rejects a harness that does not name exactly two operations", () => {
    expect(() => createRaceHarness({ only: ["after-read"] } as const)).toThrow("exactly two operations");
    expect(() =>
      createRaceHarness({
        first: ["after-read"],
        second: ["after-read"],
        third: ["after-read"],
      } as const),
    ).toThrow("exactly two operations");
  });

  test("fails fast on duplicate pauses and early or duplicate releases", async () => {
    const race = createRaceHarness({
      first: ["before-write"],
      second: ["before-write"],
    } as const);

    expect(() => race.release("first", "before-write")).toThrow("before it paused");

    const firstPause = race.pauseAt("first", "before-write");
    await race.waitUntilPaused("first", "before-write");
    await expect(race.pauseAt("first", "before-write")).rejects.toThrow("more than once");

    race.release("first", "before-write");
    await firstPause;
    expect(() => race.release("first", "before-write")).toThrow("more than once");
  });
});
