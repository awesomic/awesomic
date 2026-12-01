import { describe, expect, test } from "bun:test";
import { moveItemTo } from "../reorder-list";

const id = (x: { id: string }) => x.id;
const ids = (xs: { id: string }[]) => xs.map((x) => x.id).join(",");
const list = (s: string) => s.split(",").map((id) => ({ id }));

describe("moveItemTo", () => {
  test("moves an earlier item to a later slot", () => {
    expect(ids(moveItemTo(list("a,b,c,d"), id, "a", "c"))).toBe("b,c,a,d");
  });

  test("moves a later item to an earlier slot", () => {
    expect(ids(moveItemTo(list("a,b,c,d"), id, "d", "b"))).toBe("a,d,b,c");
  });

  test("is a no-op when from === over (same reference)", () => {
    const xs = list("a,b,c");
    expect(moveItemTo(xs, id, "b", "b")).toBe(xs);
  });

  test("is a no-op when an id is missing (same reference)", () => {
    const xs = list("a,b,c");
    expect(moveItemTo(xs, id, "x", "b")).toBe(xs);
    expect(moveItemTo(xs, id, "a", "z")).toBe(xs);
  });

  test("does not mutate the input", () => {
    const xs = list("a,b,c");
    moveItemTo(xs, id, "a", "c");
    expect(ids(xs)).toBe("a,b,c");
  });
});
