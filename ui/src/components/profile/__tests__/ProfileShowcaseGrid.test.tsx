import { describe, expect, mock, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { type GalleryItem, parseGalleryItemCoverFields } from "@/api/gallery";

// GalleryCard pulls a heavy `@/` import chain that bun test can't resolve; mock
// it so we unit-test ProfileShowcaseGrid's own behaviour (ordering, drag-gating,
// empty state) in isolation. Path resolves to ui/src/components/gallery/GalleryCard.
mock.module("../../gallery/GalleryCard", () => ({
  GalleryCard: ({ item }: { item: { title: string } }) => <div className="mock-card">{item.title}</div>,
}));

const { ProfileShowcaseGrid } = await import("../ProfileShowcaseGrid");

const item = (index: number, title: string): GalleryItem => {
  const id = `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  return parseGalleryItemCoverFields({
    id,
    title,
    category: "landing-page",
    thumbnailUrl: null,
    accessType: "free",
    sortOrder: 0,
    createdAt: "2026-01-01",
    coverVideoUrl: `/api/artifacts/gallery-covers/${id}/cover.mp4`,
    coverPosterUrl: `/api/artifacts/gallery-covers/${id}/poster.jpg`,
    coverGeneration: 1,
  });
};

describe("ProfileShowcaseGrid", () => {
  test("renders the user's items as cards, draggable for the owner", () => {
    const html = renderToString(
      <ProfileShowcaseGrid userId="u1" isOwner={true} items={[item(1, "Alpha"), item(2, "Beta")]} />,
    );
    expect(html).toContain("Alpha");
    expect(html).toContain("Beta");
    expect(html).toContain('draggable="true"');
  });

  test("non-owner items are not draggable", () => {
    const html = renderToString(<ProfileShowcaseGrid userId="u1" isOwner={false} items={[item(1, "Alpha")]} />);
    expect(html).toContain("Alpha");
    expect(html).not.toContain('draggable="true"');
  });

  test("shows an empty state (visitor copy) when there is no showcase", () => {
    const html = renderToString(<ProfileShowcaseGrid userId="u1" isOwner={false} items={[]} />);
    expect(html).toContain("No showcase yet");
    expect(html).toContain("showcased any pages"); // apostrophe is HTML-escaped in SSR output
  });

  test("does not render a public card until its complete ready motion cover is projected", () => {
    const html = renderToString(
      <ProfileShowcaseGrid
        userId="u1"
        isOwner={false}
        items={[item(1, "Ready"), { ...item(2, "Legacy"), coverVideoUrl: null }]}
      />,
    );
    expect(html).toContain("Ready");
    expect(html).not.toContain("Legacy");
  });

  test("renders a published direct upload without requiring a generated motion cover", () => {
    const direct = {
      ...item(1, "Uploaded image"),
      coverVideoUrl: null,
      coverPosterUrl: null,
      coverGeneration: null,
      directMediaUrl:
        "/api/trends/40000000-0000-4000-8000-000000000001/uploads/44444444-4444-4444-8444-444444444444.webp",
      directMediaType: "image" as const,
    };
    const html = renderToString(<ProfileShowcaseGrid userId="u1" isOwner={false} items={[direct]} />);

    expect(html).toContain("Uploaded image");
  });
});
