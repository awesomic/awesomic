import { describe, expect, test } from "bun:test";
import type { GalleryItem } from "../../api/gallery";
import { hasReadyGalleryMotionCover, hasReadyGalleryPublicMedia } from "../gallery-motion-cover";

const ITEM_ID = "11111111-1111-4111-8111-111111111111";
const AUTHOR_COVER = `/trends/${ITEM_ID}/uploads/22222222-2222-4222-8222-222222222222.jpg`;

const item = (overrides: Partial<GalleryItem> = {}): GalleryItem => ({
  id: ITEM_ID,
  title: "Motion site",
  category: "landing-pages",
  thumbnailUrl: null,
  accessType: "free",
  sortOrder: 1,
  createdAt: "2026-08-31T00:00:00Z",
  ...overrides,
});

describe("hasReadyGalleryMotionCover", () => {
  test("admits only the complete ready projection", () => {
    expect(
      hasReadyGalleryMotionCover(
        item({ coverVideoUrl: "/cover.mp4", coverPosterUrl: "/poster.jpg", coverGeneration: 1 }),
      ),
    ).toBe(true);
    expect(hasReadyGalleryMotionCover(item({ coverPosterUrl: "/poster.jpg", coverGeneration: 1 }))).toBe(false);
    expect(hasReadyGalleryMotionCover(item({ coverVideoUrl: "/cover.mp4", coverGeneration: 1 }))).toBe(false);
    expect(hasReadyGalleryMotionCover(item({ coverVideoUrl: "/cover.mp4", coverPosterUrl: "/poster.jpg" }))).toBe(
      false,
    );
  });

  test("keeps direct uploads out of the motion-only lifecycle check but admits complete direct media publicly", () => {
    const direct = item({
      directMediaUrl:
        "/api/trends/55555555-5555-4555-8555-555555555555/uploads/44444444-4444-4444-8444-444444444444.webp",
      directMediaType: "image",
    });
    expect(hasReadyGalleryMotionCover(direct)).toBe(false);
    expect(hasReadyGalleryPublicMedia(direct)).toBe(true);
    expect(hasReadyGalleryPublicMedia(item({ directMediaUrl: direct.directMediaUrl }))).toBe(false);
    expect(hasReadyGalleryPublicMedia(item({ directMediaType: "image" }))).toBe(false);
  });
});

describe("hasReadyGalleryPublicMedia and an author's own still", () => {
  test("admits a link case carrying only its author's still, never a legacy or machine thumbnail", () => {
    expect(hasReadyGalleryPublicMedia(item({ thumbnailUrl: AUTHOR_COVER }))).toBe(true);
    expect(hasReadyGalleryPublicMedia(item({ thumbnailUrl: "/artifacts/gallery/item-1.jpg" }))).toBe(false);
  });
});
