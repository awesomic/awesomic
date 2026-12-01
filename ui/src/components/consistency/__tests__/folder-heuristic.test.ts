/**
 * Tests for the consistency UI's pure helpers.
 *
 * `inferFolderHeuristic` mirrors backend `classifyByFolderName` — they MUST
 * agree on the canonical folder set in spec §2.3 or the upload preview shows
 * one classification while the server stores another. `formatRelativeShort`
 * covers a row metadata display detail in ProposedFactsReview.
 * `countManifestFiles` covers the bundle-viewer header count.
 */

import { describe, expect, it } from "bun:test";
import { countManifestFiles } from "../ConsistencyBundleViewer";
import { inferFolderHeuristic } from "../FolderHeuristicPreview";
import { formatRelativeShort } from "../ProposedFactsReview";

describe("inferFolderHeuristic", () => {
  it("classifies Logo/ as strict-reuse logo", () => {
    expect(inferFolderHeuristic("Logo")).toEqual({
      assetClass: "logo",
      authority: "strict_reuse",
      reusePolicy: "strict_reuse",
      matchedFolder: "Logo",
    });
  });

  it("classifies Fonts/ as canonical reusable font", () => {
    const result = inferFolderHeuristic("Fonts");
    expect(result.assetClass).toBe("font");
    expect(result.reusePolicy).toBe("reusable");
  });

  it("matches BG Images / BG_Images / bg-images variants", () => {
    expect(inferFolderHeuristic("BG Images").assetClass).toBe("background_image");
    expect(inferFolderHeuristic("bg_images").assetClass).toBe("background_image");
    expect(inferFolderHeuristic("BG-Image").assetClass).toBe("background_image");
  });

  it("falls back to (other, inspiration, ask_first) for unknown folders", () => {
    expect(inferFolderHeuristic("RandomThing")).toEqual({
      assetClass: "other",
      authority: "inspiration",
      reusePolicy: "ask_first",
      matchedFolder: null,
    });
  });

  it("returns default when no parent folder is present", () => {
    expect(inferFolderHeuristic(null).matchedFolder).toBeNull();
  });
});

describe("formatRelativeShort", () => {
  const NOW = new Date("2026-04-30T12:00:00Z");

  it("formats sub-minute deltas in seconds", () => {
    expect(formatRelativeShort("2026-04-30T11:59:30Z", NOW)).toBe("30s");
  });

  it("formats minute / hour / day buckets", () => {
    expect(formatRelativeShort("2026-04-30T11:55:00Z", NOW)).toBe("5m");
    expect(formatRelativeShort("2026-04-30T09:00:00Z", NOW)).toBe("3h");
    expect(formatRelativeShort("2026-04-28T12:00:00Z", NOW)).toBe("2d");
  });

  it("returns empty string for malformed timestamps so the row doesn't show 'NaN'", () => {
    expect(formatRelativeShort("not-a-date", NOW)).toBe("");
  });
});

describe("countManifestFiles", () => {
  it("counts file-shaped objects (objects with `path`)", () => {
    expect(
      countManifestFiles({
        files: [
          { path: "a.css", sha: "x" },
          { path: "b.css", sha: "y" },
        ],
      }),
    ).toBe(2);
  });

  it("counts string entries (legacy bundle shape)", () => {
    expect(countManifestFiles({ files: ["a.css", "b.css", "c.png"] })).toBe(3);
  });

  it("returns 0 for empty manifests", () => {
    expect(countManifestFiles({})).toBe(0);
    expect(countManifestFiles(null)).toBe(0);
  });

  it("does not stack overflow on deeply nested manifests", () => {
    let nested: unknown = "leaf";
    for (let i = 0; i < 50; i++) nested = { wrap: nested };
    expect(() => countManifestFiles(nested)).not.toThrow();
  });
});
