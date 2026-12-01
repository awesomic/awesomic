import { describe, expect, test } from "bun:test";
import { clampIncomingFiles } from "../prompt-attachments";

describe("clampIncomingFiles", () => {
  test("accepts everything when under the limit", () => {
    const result = clampIncomingFiles(2, ["a", "b", "c"], 10);
    expect(result.accepted).toEqual(["a", "b", "c"]);
    expect(result.clamped).toBe(false);
  });

  test("clamps to the remaining slots when the batch overflows", () => {
    const result = clampIncomingFiles(8, ["a", "b", "c", "d"], 10);
    expect(result.accepted).toEqual(["a", "b"]);
    expect(result.clamped).toBe(true);
  });

  test("accepts none and flags clamped when already at the limit", () => {
    const result = clampIncomingFiles(10, ["a"], 10);
    expect(result.accepted).toEqual([]);
    expect(result.clamped).toBe(true);
  });

  test("fills exactly to the limit without flagging clamped", () => {
    const result = clampIncomingFiles(7, ["a", "b", "c"], 10);
    expect(result.accepted).toEqual(["a", "b", "c"]);
    expect(result.clamped).toBe(false);
  });
});
