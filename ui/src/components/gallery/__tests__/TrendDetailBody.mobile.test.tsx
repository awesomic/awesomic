import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { GalleryItem } from "@/api/gallery";
import { TrendDetailBody } from "../TrendDetailBody";

const item: GalleryItem = {
  id: "project-1",
  title: "Coffee launch with a title that must wrap on a phone",
  category: "landing-page",
  thumbnailUrl: null,
  accessType: "free",
  sortOrder: 0,
  status: "pending",
  isPublished: false,
  createdAt: "2026-10-16T00:00:00.000Z",
  metadata: {
    description: "A long project description must wrap inside the phone viewport instead of widening the popup.",
  },
  tags: ["explore", "landing-page"],
  models: ["fable-5"],
};

describe("TrendDetailBody phone layout", () => {
  test("stacks project preview and details in one shrinkable column", () => {
    const html = renderToString(
      <MemoryRouter initialEntries={[{ pathname: "/explore/p/project-1", state: { ownItem: item } }]}>
        <TrendDetailBody itemId={item.id} embedded />
      </MemoryRouter>,
    );
    const { document } = parseHTML(html);
    const body = document.querySelector<HTMLElement>("[data-testid='trend-detail-body']");
    const grid = document.querySelector<HTMLElement>("[data-testid='trend-detail-grid']");

    expect(body?.className).toContain("min-w-0");
    expect(body?.className).toContain("max-w-full");
    // Clipped, not hidden: a hidden overflow would make the body a scroll container and strand the sticky Remix bar.
    expect(body?.className).toContain("overflow-x-clip");
    expect(body?.className).not.toContain("overflow-x-hidden");
    expect(grid?.className).toContain("grid-cols-1");
    expect(grid?.className).toContain("xl:grid-cols-[minmax(0,1fr)_24rem]");
    expect(grid?.className).not.toContain("min-w-[");
  });
});
