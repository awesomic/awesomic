import { describe, expect, test } from "bun:test";
import { canonicalizeMemoryContent } from "../memory-parser.ts";

describe("memory content canonicalizer", () => {
  test("normalizes line endings and removes control or bidi characters", () => {
    expect(canonicalizeMemoryContent("  A\r\nB\u202e  ")).toBe("A\nB");
  });
});
