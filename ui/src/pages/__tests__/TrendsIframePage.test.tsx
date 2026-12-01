import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { GalleryItem } from "../../api/gallery";

// `mock.module` is process-wide: the UI focused lane runs this file in its own process.
const playbackVideoUrls: Array<string | null | undefined> = [];
mock.module("@/components/gallery/use-gallery-video-playback", () => ({
  galleryMediaUrl: (path: string) => path,
  useGalleryVideoPlayback: (_ownerId: string, videoUrl: string | null | undefined) => {
    playbackVideoUrls.push(videoUrl);
    return {
      containerRef: { current: null },
      videoRef: { current: null },
      onCanPlay: () => {},
      onPlaying: () => {},
      onError: () => {},
      videoPlaying: false,
      showPlayPreview: false,
      playExplicitly: () => {},
    };
  },
}));

const { TrendsIframeGallery } = await import("../TrendsIframePage");

function item(id: string, overrides: Partial<GalleryItem> = {}): GalleryItem {
  return {
    id,
    title: `Design ${id}`,
    category: "landing-pages",
    thumbnailUrl: `/artifacts/gallery/${id}/thumbnail.png`,
    accessType: "free",
    sortOrder: 1,
    runId: `run-${id}`,
    createdAt: "2026-08-31T00:00:00Z",
    ...overrides,
  };
}

describe("TrendsIframeGallery", () => {
  test("renders only complete motion covers with poster-first zero-byte video", () => {
    const html = renderToStaticMarkup(
      <TrendsIframeGallery
        items={[
          item("ready", {
            coverPosterUrl: "/api/artifacts/gallery-covers/ready/poster.jpg",
            coverVideoUrl: "/api/artifacts/gallery-covers/ready/cover.mp4",
            coverGeneration: 2,
          }),
          item("missing-video", {
            coverPosterUrl: "/api/artifacts/gallery-covers/incomplete/poster.jpg",
            coverGeneration: 1,
          }),
        ]}
      />,
    );

    expect(html).toContain("Design ready");
    expect(html).not.toContain("Design missing-video");
    expect(html).toContain("ready/poster.jpg");
    expect(html).toContain("<video");
    expect(html).toContain('preload="none"');
    expect(html).not.toContain('src="/api/artifacts/gallery-covers/ready/cover.mp4"');
  });

  test("keeps the public-safe creator name visible and never falls back to email", () => {
    const html = renderToStaticMarkup(
      <TrendsIframeGallery
        items={[
          item("creator", {
            coverPosterUrl: "/api/artifacts/gallery-covers/creator/poster.jpg",
            coverVideoUrl: "/api/artifacts/gallery-covers/creator/cover.mp4",
            coverGeneration: 1,
            author: {
              id: "user-1",
              displayName: "Alexandra Example",
              handle: null,
              avatarUrl: null,
              profileUrl: "/u/user-1",
            },
            submittedByName: "Managed-only name",
            submittedByEmail: "private@example.com",
          }),
        ]}
      />,
    );

    expect(html).toContain("Created by Alexandra Example");
    expect(html).not.toContain("Managed-only name");
    expect(html).not.toContain("private@example.com");
  });

  test("an embed shows no publish date and no like or copy state", () => {
    const html = renderToStaticMarkup(
      <TrendsIframeGallery
        items={[
          item("social", {
            coverPosterUrl: "/api/artifacts/gallery-covers/social/poster.jpg",
            coverVideoUrl: "/api/artifacts/gallery-covers/social/cover.mp4",
            coverGeneration: 1,
            createdAt: "2026-09-20T00:00:00Z",
            likeCount: 12,
            likedByMe: true,
            copyCount: 4,
          }),
        ]}
      />,
    );

    expect(html).toContain("Design social");
    expect(html).not.toMatch(/Sep|2026|09\/20/);
    expect(html).not.toContain("aria-pressed");
    expect(html).not.toMatch(/\b(12|4)\b/);
  });

  test("shows the existing iframe empty state when every row is incomplete", () => {
    const html = renderToStaticMarkup(
      <TrendsIframeGallery items={[item("incomplete", { coverPosterUrl: "/poster.jpg" })]} />,
    );

    expect(html).toContain("No trending pages yet.");
    expect(html).not.toContain("Design incomplete");
  });

  test("renders direct image and video uploads without requiring generated cover fields", () => {
    playbackVideoUrls.length = 0;
    const directVideoUrl =
      "/api/trends/66666666-6666-4666-8666-666666666666/uploads/77777777-7777-4777-8777-777777777777.mp4";
    const html = renderToStaticMarkup(
      <TrendsIframeGallery
        items={[
          item("image", {
            runId: null,
            thumbnailUrl: null,
            directMediaUrl:
              "/api/trends/55555555-5555-4555-8555-555555555555/uploads/44444444-4444-4444-8444-444444444444.webp",
            directMediaType: "image",
          }),
          item("video", {
            runId: null,
            thumbnailUrl: null,
            directMediaUrl: directVideoUrl,
            directMediaType: "video",
          }),
        ]}
      />,
    );

    expect(html).toContain("Design image");
    expect(html).toContain("44444444-4444-4444-8444-444444444444.webp");
    expect(html).toContain("Design video");
    expect(html).toContain("<video");
    expect(playbackVideoUrls).toContain(directVideoUrl);
  });
});
