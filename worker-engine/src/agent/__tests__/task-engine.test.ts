import { describe, expect, test } from "bun:test";
import { DEFAULT_TASK_ENGINE, isTaskEngine, TASK_ENGINES } from "../task-engine.ts";

describe("task-engine", () => {
  test("the closed literal set is exactly classic and thin, defaulting classic", () => {
    expect([...TASK_ENGINES]).toEqual(["classic", "thin"]);
    expect(DEFAULT_TASK_ENGINE).toBe("classic");
  });

  test("isTaskEngine accepts only the two literals", () => {
    expect(isTaskEngine("classic")).toBe(true);
    expect(isTaskEngine("thin")).toBe(true);
    for (const bad of ["", "Classic", "THIN", "sandbox", undefined, null, 1, {}]) {
      expect(isTaskEngine(bad)).toBe(false);
    }
  });
});
