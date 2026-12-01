import { describe, expect, test } from "bun:test";
import type { HomeTask } from "@/api/home";
import { allResultsTabAfterQuery, newestFirst } from "../home-search";

describe("allResultsTabAfterQuery", () => {
  test("a new search opens on All", () => {
    expect(allResultsTabAfterQuery("", "lo", false)).toBe(true);
  });

  test("typing within a search keeps the tab the person picked", () => {
    expect(allResultsTabAfterQuery("lo", "log", false)).toBe(false);
    expect(allResultsTabAfterQuery("lo", "log", true)).toBe(true);
  });

  test("clearing the search leaves All, so the chosen column comes back", () => {
    expect(allResultsTabAfterQuery("logo", "", true)).toBe(false);
    expect(allResultsTabAfterQuery("logo", "   ", true)).toBe(false);
  });

  test("whitespace alone is not a search", () => {
    expect(allResultsTabAfterQuery("", "  ", false)).toBe(false);
  });
});

describe("newestFirst", () => {
  const task = (id: string, lastActivityAt: string) => ({ id, lastActivityAt }) as HomeTask;

  test("orders by the most recent activity without touching the input", () => {
    const input = [
      task("old", "2026-01-01T00:00:00Z"),
      task("new", "2026-03-01T00:00:00Z"),
      task("mid", "2026-02-01T00:00:00Z"),
    ];
    expect(newestFirst(input).map((t) => t.id)).toEqual(["new", "mid", "old"]);
    expect(input.map((t) => t.id)).toEqual(["old", "new", "mid"]);
  });
});
