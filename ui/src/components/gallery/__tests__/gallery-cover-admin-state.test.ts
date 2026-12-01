import { describe, expect, test } from "bun:test";
import type { GalleryItem } from "../../../api/gallery";
import { deriveGalleryCoverAdminState } from "../gallery-cover-admin-state";

function item(status: GalleryItem["latestCoverStatus"], hasLastGood: boolean): GalleryItem {
  return {
    id: "item-1",
    title: "Cover",
    category: "landing-page",
    thumbnailUrl: null,
    accessType: "free",
    sortOrder: 1,
    createdAt: "2026-08-31T00:00:00Z",
    latestCoverStatus: status,
    ...(hasLastGood
      ? {
          coverVideoUrl: "/api/artifacts/gallery-covers/22222222-2222-4222-8222-222222222222/cover.mp4",
          coverPosterUrl: "/api/artifacts/gallery-covers/22222222-2222-4222-8222-222222222222/poster.jpg",
          coverGeneration: 1,
        }
      : {}),
  };
}

describe("deriveGalleryCoverAdminState", () => {
  test("distinguishes initial failure from last-good-preserved failure", () => {
    expect(deriveGalleryCoverAdminState(item("failed", false), null).message).toBe(
      "Cover rendering failed. No motion cover is available yet.",
    );
    expect(deriveGalleryCoverAdminState(item("failed", true), null).message).toBe(
      "We couldn't render a new cover. The previous cover is unchanged.",
    );
  });

  test("keeps ambiguous settlement visible and retry-blocked", () => {
    expect(deriveGalleryCoverAdminState(item("ambiguous", true), null)).toMatchObject({
      message: "Cover status is uncertain. Reconcile this render before retrying.",
      retryBlocked: true,
    });
  });

  test("reports cancelled and source-superseded outcomes distinctly", () => {
    expect(deriveGalleryCoverAdminState(item("cancelled", false), null).message).toContain("cancelled");
    expect(deriveGalleryCoverAdminState(item("superseded", true), null).message).toContain("source changed");
  });
});
