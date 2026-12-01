import { describe, expect, test } from "bun:test";
import type { ScannedFile } from "../types.ts";
import { extractVocabulary } from "../vocabulary.ts";

function file(path: string, body: string): ScannedFile {
  return { path, body, size_bytes: body.length, category: "state" };
}

describe("extractVocabulary", () => {
  test("happy path — categories: [now, next, later]", () => {
    const out = extractVocabulary([file("src/store.ts", `export const categories = ["now", "next", "later"];`)]);
    expect(out[0]?.key).toBe("categories");
    expect(out[0]?.values).toEqual(["now", "next", "later"]);
  });

  test("colon-form (object literal)", () => {
    const out = extractVocabulary([
      file(
        "src/state.ts",
        `export const initialState = {
           statuses: ["draft", "active", "archived"],
         };`,
      ),
    ]);
    expect(out[0]?.key).toBe("statuses");
    expect(out[0]?.values).toEqual(["draft", "active", "archived"]);
  });

  test("rejects arrays with too few elements", () => {
    const out = extractVocabulary([file("a.ts", `export const x = ["only"];`)]);
    expect(out).toEqual([]);
  });

  test("rejects arrays with too many elements (>10)", () => {
    const items = Array.from({ length: 12 }, (_, i) => `"v${i}"`).join(", ");
    const out = extractVocabulary([file("a.ts", `export const x = [${items}];`)]);
    expect(out).toEqual([]);
  });

  test("rejects non-label-shaped values (URLs, JSX, paths)", () => {
    const out = extractVocabulary([file("a.ts", `const urls = ["https://a.com", "https://b.com", "https://c.com"];`)]);
    expect(out).toEqual([]);
  });

  test("first occurrence wins on duplicate key across files", () => {
    const out = extractVocabulary([
      file("a.ts", `const tags = ["alpha", "beta", "gamma"];`),
      file("b.ts", `const tags = ["x", "y", "z"];`),
    ]);
    expect(out.length).toBe(1);
    expect(out[0]?.values).toEqual(["alpha", "beta", "gamma"]);
  });

  test("caps at 5 keys total", () => {
    const lines: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      lines.push(`const k${i} = ["a", "b", "c"];`);
    }
    const out = extractVocabulary([file("a.ts", lines.join("\n"))]);
    expect(out.length).toBe(5);
  });

  test("ideal length 4 wins ties", () => {
    const out = extractVocabulary([
      file("a.ts", `const big = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];`), // length 9 → score 75
      file("b.ts", `const small = ["a", "b"];`), // length 2 → score 90
      file("c.ts", `const ideal = ["a", "b", "c", "d"];`), // length 4 → score 100
    ]);
    expect(out[0]?.key).toBe("ideal");
  });

  test("body=null skipped", () => {
    const out = extractVocabulary([{ path: "a.ts", body: null, size_bytes: 0, category: "state" }]);
    expect(out).toEqual([]);
  });

  test("non-vocab extension skipped", () => {
    const out = extractVocabulary([file("a.css", `--cats: ["now", "next", "later"];`)]);
    expect(out).toEqual([]);
  });

  test("supports .tsx files (state in components)", () => {
    const out = extractVocabulary([file("Hooks.tsx", `const tabs = ["overview", "details", "history"];`)]);
    expect(out[0]?.values).toEqual(["overview", "details", "history"]);
  });

  test("'as const' suffix is tolerated", () => {
    const out = extractVocabulary([file("a.ts", `export const PHASES = ["draft","review","ship"] as const;`)]);
    expect(out[0]?.values).toEqual(["draft", "review", "ship"]);
  });
});
