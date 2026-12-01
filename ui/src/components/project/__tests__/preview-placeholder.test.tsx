import { describe, expect, test } from "bun:test";
import { FileCode, FileText, Film, Image, Presentation, Table } from "lucide-react";
import { placeholderOrbFor, previewContentKindIcon } from "../preview-placeholder";

describe("preview placeholder helpers", () => {
  test("keeps the gradient orb placement deterministic while varying by seed", () => {
    expect(placeholderOrbFor("task-a")).toEqual(placeholderOrbFor("task-a"));
    const placements = new Set(
      Array.from({ length: 24 }, (_, index) => {
        const orb = placeholderOrbFor(`task-${index}`);
        return `${orb.top}:${orb.left}`;
      }),
    );
    expect(placements.size).toBeGreaterThan(3);
    for (const orb of Array.from({ length: 12 }, (_, index) => placeholderOrbFor(`seed-${index}`))) {
      expect(orb.top).toMatch(/^-?\d+%$/);
      expect(orb.left).toMatch(/^-?\d+%$/);
    }
  });

  test("maps every known kind to the prescribed lucide icon and degrades unknown kinds", () => {
    expect(previewContentKindIcon("document")).toBe(FileText);
    expect(previewContentKindIcon("image")).toBe(Image);
    expect(previewContentKindIcon("data")).toBe(Table);
    expect(previewContentKindIcon("presentation")).toBe(Presentation);
    expect(previewContentKindIcon("code")).toBe(FileCode);
    expect(previewContentKindIcon("video")).toBe(Film);
    expect(previewContentKindIcon("unexpected")).toBe(FileText);
  });
});
