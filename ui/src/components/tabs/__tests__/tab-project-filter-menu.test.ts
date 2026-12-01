import { describe, expect, test } from "bun:test";
import { matchProjects, switcherProjects } from "../TabProjectFilter";

describe("project switcher lists", () => {
  test("projects with open tabs lead by tab count then recency; the rest follow newest first", () => {
    const projects = [
      { id: "old", name: "Old", status: "active", updatedAt: "2026-01-01" },
      { id: "new", name: "New", status: "active", updatedAt: "2026-03-01" },
      { id: "one-a", name: "One A", status: "active", updatedAt: "2026-02-01" },
      { id: "one-b", name: "One B", status: "active", updatedAt: "2026-02-02" },
      { id: "busy", name: "Busy", status: "active", updatedAt: "2025-01-01" },
      { id: "gone", name: "Gone", status: "archived", updatedAt: "2026-04-01" },
    ];
    const counts = new Map([
      ["busy", 3],
      ["one-a", 1],
      ["one-b", 1],
    ]);
    const { open, rest } = switcherProjects(projects, counts);
    expect(open.map((project) => project.id)).toEqual(["busy", "one-b", "one-a"]);
    expect(rest.map((project) => project.id)).toEqual(["new", "old"]);
  });

  test("search is a plain case-insensitive substring of the name, names that start with it first", () => {
    const projects = [
      { name: "Fintech Onboarding Flow" },
      { name: "Bookstore Newsletter" },
      { name: "Zebra stripes" },
      { name: "Brand colors" },
      { name: "Brewmont" },
    ];
    expect(matchProjects(projects, "BRA").map((project) => project.name)).toEqual(["Brand colors", "Zebra stripes"]);
    expect(matchProjects(projects, "  ")).toHaveLength(5);
    expect(matchProjects(projects, "qq")).toEqual([]);
  });
});
