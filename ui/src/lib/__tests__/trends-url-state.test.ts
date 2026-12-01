import { describe, expect, test } from "bun:test";
import {
  isTrendsSectionsView,
  readTrendsUrlState,
  trendsCategoryHref,
  trendsModelHref,
  trendsTagHref,
  writeTrendsUrlState,
} from "../trends-url-state";

const read = (query: string) => readTrendsUrlState(new URLSearchParams(query));
const write = (query: string, patch: Parameters<typeof writeTrendsUrlState>[1]) =>
  writeTrendsUrlState(new URLSearchParams(query), patch).toString();

describe("readTrendsUrlState", () => {
  test("an empty URL is the default view", () => {
    expect(read("")).toEqual({
      category: "all",
      sort: "newest",
      q: "",
      tag: "",
      model: "",
      liked: false,
      view: "grid",
    });
  });

  test("reads every control and ignores an unknown sort", () => {
    expect(read("category=apps&sort=oldest&q=launch%20page&tag=%20saas%20&model=%20codex%20&liked=1")).toEqual({
      category: "apps",
      sort: "oldest",
      q: "launch page",
      tag: "saas",
      model: "codex",
      liked: true,
      view: "grid",
    });
    expect(read("sort=bogus").sort).toBe("newest");
  });

  test("only liked=1 opens the Liked list", () => {
    expect(read("liked=true").liked).toBe(false);
    expect(read("liked=0").liked).toBe(false);
  });
});

describe("writeTrendsUrlState", () => {
  test("round-trips a full view", () => {
    const view = {
      category: "apps",
      sort: "curated",
      q: "50%_off",
      tag: "saas",
      model: "cursor/claude-sonnet-4-6",
      liked: true,
      view: "list",
    } as const;
    expect(read(write("", view))).toEqual(view);
  });

  test("omits defaults instead of writing them", () => {
    expect(
      write("category=apps&sort=oldest&q=x&tag=y&model=codex&liked=1&view=list", {
        category: "all",
        sort: "newest",
        q: "  ",
        tag: "",
        model: " ",
        liked: false,
        view: "grid",
      }),
    ).toBe("");
  });

  test("view=list is the only non-default layout; anything else reads as grid", () => {
    expect(read("view=list").view).toBe("list");
    expect(read("view=grid").view).toBe("grid");
    expect(read("view=table").view).toBe("grid");
    expect(write("", { view: "list" })).toBe("view=list");
    expect(write("view=list", { view: "grid" })).toBe("");
  });

  test("keeps keys it does not own, such as the one-shot copy", () => {
    expect(write("copy=abc&category=apps", { q: "hero" })).toBe("copy=abc&category=apps&q=hero");
  });

  test("keeps typed search text as-is so the input never loses a trailing space", () => {
    expect(read(write("", { q: "hero " })).q).toBe("hero ");
  });
});

describe("isTrendsSectionsView", () => {
  test("the curated All view shows category blocks", () => {
    expect(isTrendsSectionsView(read("sort=curated"))).toBe(true);
    expect(isTrendsSectionsView(read("sort=curated&category=all"))).toBe(true);
    expect(isTrendsSectionsView(read("sort=curated&copy=abc"))).toBe(true);
  });

  test("the bare All view is a newest-first grid", () => {
    expect(isTrendsSectionsView(read(""))).toBe(false);
  });

  test("any filter, a non-curated sort, a category or the Liked list is a flat grid", () => {
    for (const query of ["q=hero", "tag=saas", "model=codex", "category=apps", "liked=1"]) {
      expect(isTrendsSectionsView(read(`sort=curated&${query}`))).toBe(false);
    }
    expect(isTrendsSectionsView(read("sort=oldest"))).toBe(false);
  });

  test("a whitespace-only search still counts as no search", () => {
    expect(isTrendsSectionsView(read("sort=curated&q=%20%20"))).toBe(true);
  });
});

describe("trend list links", () => {
  test("links a tag to the filtered list", () => {
    expect(trendsTagHref("saas")).toBe("/explore?tag=saas&type=made");
    expect(trendsTagHref("ai & ml")).toBe("/explore?tag=ai+%26+ml&type=made");
    expect(trendsTagHref(" ")).toBe("/explore?type=made");
  });

  test("links a category to its grid, and All to the bare list", () => {
    expect(trendsCategoryHref("social-media")).toBe("/explore?category=social-media&type=made");
    expect(trendsCategoryHref("all")).toBe("/explore?type=made");
  });

  test("links a model to the list filtered by it", () => {
    expect(trendsModelHref("cursor/claude-sonnet-4-6")).toBe("/explore?model=cursor%2Fclaude-sonnet-4-6&type=made");
    expect(trendsModelHref("")).toBe("/explore?type=made");
  });
});
