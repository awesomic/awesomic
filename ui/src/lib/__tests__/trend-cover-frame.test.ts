import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { TREND_COVER_ASPECT_CLASS } from "../trend-submission-media";

/**
 * Trend covers are 16:9. Each card that shows one once declared its own frame, so a new card regressed
 * to 16:10 and cropped every cover's sides. Every file that resolves a trend cover now frames it with
 * the shared class and declares no ratio of its own; a new trend card is found by the same rule.
 */
const SRC = join(import.meta.dir, "../..");

/** Trend-cover surfaces, and loading placeholders for them, that do not call `resolveTrendTemplateMedia`. */
const OTHER_COVER_FRAMES = [
  "components/explore/ExploreFeatured.tsx",
  "components/gallery/similar-trends-section.tsx",
  "components/gallery/trends-category-sections.tsx",
  "pages/SubmissionCabinetPage.tsx",
];

/** Callers of the resolver that frame no cover, each with the reason. */
const NOT_A_COVER_FRAME: Record<string, string> = {
  "lib/trend-submission-media.ts": "defines the resolver and the frame class",
  "hooks/use-submission-draft.ts": "reads the media URLs for the submission form and renders nothing",
  "components/admin-trends/trends-manager-row.tsx": "a 48px square identity icon in the admin list, not a preview",
};

/** Source without whole-line comments; a `//` or `/*` inside a string or URL never hides code. */
function code(path: string): string {
  const source = readFileSync(join(SRC, path), "utf8");
  return source.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");
}

function coverFrameFiles(): string[] {
  const resolverCallers = [...new Glob("**/*.{ts,tsx}").scanSync(SRC)]
    .filter((path) => !/(?:^|\/)__tests__\/|\.test\.tsx?$/.test(path))
    .filter((path) => code(path).includes("resolveTrendTemplateMedia("));
  return [...new Set([...resolverCallers, ...OTHER_COVER_FRAMES])]
    .filter((path) => !(path in NOT_A_COVER_FRAME))
    .sort();
}

describe("trend cover frame", () => {
  test("is 16:9, the ratio covers are uploaded at", () => {
    expect(TREND_COVER_ASPECT_CLASS).toBe("aspect-video");
  });

  test("every trend-cover surface uses the shared frame and declares no ratio of its own", () => {
    const files = coverFrameFiles();
    // The surfaces a person sees today; the list may grow, never silently lose one.
    expect(files).toEqual(
      expect.arrayContaining([
        "components/chat/ShowcaseExampleRow.tsx",
        "components/explore/ExploreAgents.tsx",
        "components/explore/ExploreFeatured.tsx",
        "components/explore/explore-trend-card.tsx",
        "components/gallery/GalleryCard.tsx",
        "components/gallery/TrendDetailBody.tsx",
        "pages/SubmissionCabinetPage.tsx",
      ]),
    );
    const offenders = files.flatMap((path) => {
      const body = code(path);
      const ownRatios = [...body.matchAll(/(?:^|[\s"'`:])(?:[\w-]+:)*aspect-[\w[\]/.-]+/g)].map((m) =>
        m[0].replace(/^[\s"'`:]+/, ""),
      );
      const usesFrame = body.includes("TREND_COVER_ASPECT_CLASS");
      return usesFrame && ownRatios.length === 0
        ? []
        : [`${path}: ${usesFrame ? ownRatios.join(", ") : "no shared frame"}`];
    });
    expect(offenders).toEqual([]);
  });

  test("the public trends iframe, styled in its own CSS, frames covers at 16:9 too", () => {
    const css = code("pages/TrendsIframePage.tsx").match(/\.card-image\s*\{[^}]*\}/)?.[0] ?? "";
    expect(css.match(/aspect-ratio:\s*([^;]+);/)?.[1]?.replace(/\s/g, "")).toBe("16/9");
  });
});
