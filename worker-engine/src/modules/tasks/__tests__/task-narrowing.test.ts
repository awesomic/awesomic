import { describe, expect, test } from "bun:test";
import { isNarrowedTaskSearch, parseTaskQuery, type TaskSearchFilters } from "../domain/task.ts";

const filters = (overrides: Partial<TaskSearchFilters>): TaskSearchFilters => ({
  query: null,
  kind: "all",
  projectId: null,
  teamId: null,
  lifecycle: "active",
  ...overrides,
});

describe("isNarrowedTaskSearch", () => {
  test("a project, a team, an id or a title of 3+ characters narrows; nothing or a short title does not", () => {
    expect(isNarrowedTaskSearch(filters({}))).toBe(false);
    expect(isNarrowedTaskSearch(filters({ query: parseTaskQuery("ab") }))).toBe(false);
    expect(isNarrowedTaskSearch(filters({ query: parseTaskQuery("abc") }))).toBe(true);
    expect(isNarrowedTaskSearch(filters({ query: parseTaskQuery("11111111-1111-4111-8111-111111111111") }))).toBe(true);
    expect(isNarrowedTaskSearch(filters({ projectId: "p" }))).toBe(true);
    expect(isNarrowedTaskSearch(filters({ teamId: "t" }))).toBe(true);
  });
});
