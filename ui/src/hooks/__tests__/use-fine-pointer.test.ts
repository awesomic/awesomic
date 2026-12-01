import { describe, expect, it } from "bun:test";
import { FINE_POINTER_QUERY, prefersFinePointer } from "../use-fine-pointer";

describe("prefersFinePointer", () => {
  it("asks the pointer media feature, not the viewport width", () => {
    const asked: string[] = [];
    prefersFinePointer((query) => {
      asked.push(query);
      return { matches: true };
    });
    expect(asked).toEqual([FINE_POINTER_QUERY]);
  });

  it("answers with the query result, and falls back to fine where matchMedia is unusable", () => {
    expect(prefersFinePointer(() => ({ matches: true }))).toBe(true);
    expect(prefersFinePointer(() => ({ matches: false }))).toBe(false);
    expect(prefersFinePointer(undefined)).toBe(true);
    expect(prefersFinePointer(null as never)).toBe(true);
    expect(
      prefersFinePointer(() => {
        throw new Error("no media support");
      }),
    ).toBe(true);
  });
});
