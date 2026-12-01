import { describe, expect, test } from "bun:test";
import { chatImageGridColumns, chatImageLayoutFor } from "../chat-image";

describe("chat image sets", () => {
  test("a lone image keeps its shape; several become gallery tiles", () => {
    expect(chatImageLayoutFor(1)).toBe("single");
    expect(chatImageLayoutFor(1, "compact")).toBe("compact");
    expect(chatImageLayoutFor(2)).toBe("tile");
    expect(chatImageLayoutFor(5, "compact")).toBe("tile");
  });

  test("pairs sit side by side, four make a 2×2, other counts run in rows of three", () => {
    expect([2, 3, 4, 5, 6, 7].map(chatImageGridColumns)).toEqual([2, 3, 2, 3, 3, 3]);
  });
});
