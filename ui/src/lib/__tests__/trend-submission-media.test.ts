import { describe, expect, it } from "bun:test";
import type { GalleryItem } from "../../api/gallery";
import {
  clampTrendDescription,
  isUploadedCoverPath,
  resolveTrendTemplateMedia,
  TREND_DESCRIPTION_MAX_BYTES,
  trendDescriptionBytes,
} from "../trend-submission-media";

const ITEM_ID = "11111111-1111-4111-8111-111111111111";
const MEDIA_ID = "22222222-2222-4222-8222-222222222222";
const UPLOADED_COVER = `/trends/${ITEM_ID}/uploads/${MEDIA_ID}.jpg`;
const UPLOADED_MOTION = `/api/trends/${ITEM_ID}/uploads/${MEDIA_ID}.mp4`;

function item(overrides: Partial<GalleryItem> = {}): GalleryItem {
  return {
    id: ITEM_ID,
    title: "Motion landing page",
    category: "landing-page",
    thumbnailUrl: null,
    accessType: "free",
    sortOrder: 1,
    createdAt: "2026-09-01T00:00:00Z",
    ...overrides,
  };
}

describe("isUploadedCoverPath", () => {
  it("admits only a still uploaded through the cabinet", () => {
    expect(isUploadedCoverPath(UPLOADED_COVER)).toBe(true);
    expect(isUploadedCoverPath(`/trends/${ITEM_ID}/uploads/${MEDIA_ID}.mp4`)).toBe(false);
    expect(isUploadedCoverPath("/artifacts/gallery/legacy.jpg")).toBe(false);
    expect(isUploadedCoverPath(null)).toBe(false);
  });
});

describe("resolveTrendTemplateMedia", () => {
  it("shows the author's own still and clip over the machine render, the motion column over a legacy clip", () => {
    const legacy = `/api/trends/${ITEM_ID}/uploads/33333333-3333-4333-8333-333333333333.mp4`;
    const render = {
      coverPosterUrl: "/api/artifacts/gallery-covers/render-1/poster.jpg",
      coverVideoUrl: "/api/artifacts/gallery-covers/render-1/cover.mp4",
    };
    expect(
      resolveTrendTemplateMedia(
        item({
          thumbnailUrl: UPLOADED_COVER,
          motionUrl: UPLOADED_MOTION,
          directMediaUrl: legacy,
          directMediaType: "video",
          ...render,
        }),
      ),
    ).toEqual({ posterUrl: UPLOADED_COVER, videoUrl: UPLOADED_MOTION });
    expect(
      resolveTrendTemplateMedia(item({ directMediaUrl: UPLOADED_MOTION, directMediaType: "video" })).videoUrl,
    ).toBe(UPLOADED_MOTION);
  });

  it("keeps a machine-rendered case on its render and falls back to a legacy thumbnail", () => {
    const legacyThumb = "/artifacts/gallery/legacy.jpg";
    expect(
      resolveTrendTemplateMedia(
        item({
          thumbnailUrl: legacyThumb,
          coverPosterUrl: "/api/artifacts/gallery-covers/render-1/poster.jpg",
          coverVideoUrl: "/api/artifacts/gallery-covers/render-1/cover.mp4",
        }),
      ),
    ).toEqual({
      posterUrl: "/api/artifacts/gallery-covers/render-1/poster.jpg",
      videoUrl: "/api/artifacts/gallery-covers/render-1/cover.mp4",
    });
    expect(resolveTrendTemplateMedia(item({ thumbnailUrl: legacyThumb }))).toEqual({
      posterUrl: legacyThumb,
      videoUrl: null,
    });
  });
});

describe("trend description byte budget", () => {
  it("counts UTF-8 bytes and JSON escapes, as the server measures them", () => {
    expect(trendDescriptionBytes("abc")).toBe(3);
    expect(trendDescriptionBytes("привет")).toBe(12);
    expect(trendDescriptionBytes('a\n"')).toBe(5);
  });

  it("cuts Cyrillic at half the Latin length and never splits a character", () => {
    expect(clampTrendDescription("a".repeat(9000))).toHaveLength(TREND_DESCRIPTION_MAX_BYTES);
    const cyrillic = clampTrendDescription("я".repeat(5000));
    expect(cyrillic).toBe("я".repeat(TREND_DESCRIPTION_MAX_BYTES / 2));
    const emoji = clampTrendDescription(`${"a".repeat(TREND_DESCRIPTION_MAX_BYTES - 2)}🚀`);
    expect(emoji).toBe("a".repeat(TREND_DESCRIPTION_MAX_BYTES - 2));
    expect(clampTrendDescription("short")).toBe("short");
  });
});
