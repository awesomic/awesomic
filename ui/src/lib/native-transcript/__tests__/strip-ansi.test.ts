import { describe, expect, test } from "bun:test";
import { stripAnsi } from "../strip-ansi";

describe("stripAnsi", () => {
  test("removes color, cursor, and OSC title sequences", () => {
    expect(stripAnsi("\u001b[31mred\u001b[0m\u001b[2K\u001b]0;title\u0007done")).toBe("reddone");
  });

  test("preserves ordinary and HTML-looking text", () => {
    expect(stripAnsi("<script>alert('x')</script> plain text")).toBe("<script>alert('x')</script> plain text");
  });
});
