import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { GalleryItem, TrendSection } from "../../../api/gallery";
import { TrendsCategorySections } from "../trends-category-sections";

function item(id: string, category: string): GalleryItem {
  return {
    id,
    title: `Trend ${id}`,
    category,
    thumbnailUrl: null,
    accessType: "free",
    sortOrder: 0,
    createdAt: "2026-10-01T00:00:00Z",
  };
}

function section(slug: string, label: string, count: number, total = count): TrendSection {
  return { slug, label, total, items: Array.from({ length: count }, (_, i) => item(`${slug}-${i}`, slug)) };
}

let mounted: Root | null = null;

function render(props: Partial<Parameters<typeof TrendsCategorySections>[0]> & { mobile?: boolean }): {
  container: HTMLElement;
  priorities: Map<string, boolean>;
} {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const mobile = props.mobile ?? false;
  // Another suite may leave `matchMedia` as a read-only global that linkedom
  // windows inherit, so define it instead of assigning it.
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({ matches: mobile, addEventListener() {}, removeEventListener() {} }),
  });
  Object.assign(globalThis, { document, window, IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.getElementById("root") as unknown as HTMLElement;
  const priorities = new Map<string, boolean>();
  const root = createRoot(container);
  mounted = root;
  act(() => {
    root.render(
      <MemoryRouter>
        <TrendsCategorySections
          sections={props.sections ?? null}
          error={props.error ?? null}
          onRetry={props.onRetry ?? (() => {})}
          {...(props.tone ? { tone: props.tone } : {})}
          {...(props.view ? { view: props.view } : {})}
          renderCard={(entry, { priority }) => {
            priorities.set(entry.id, priority);
            return <article data-card={entry.id}>{entry.title}</article>;
          }}
        />
      </MemoryRouter>,
    );
  });
  return { container, priorities };
}

afterEach(() => {
  if (mounted) act(() => mounted?.unmount());
  mounted = null;
});

describe("TrendsCategorySections", () => {
  test("desktop: one block per category with a category link, See all count and up to 6 cards", () => {
    const { container, priorities } = render({
      sections: [section("landing-page", "Landing pages", 6, 14), section("apps", "Apps", 2)],
    });

    expect(container.querySelector("[data-trend-sections]")?.getAttribute("data-trend-sections")).toBe("grid");
    const blocks = [...container.querySelectorAll("[data-trend-section]")];
    expect(blocks.map((block) => block.getAttribute("data-trend-section"))).toEqual(["landing-page", "apps"]);
    const first = blocks[0];
    expect(first?.querySelector("h3 a")?.getAttribute("href")).toBe(
      "/explore?category=landing-page&sort=curated&type=made",
    );
    expect(first?.querySelector("h3")?.textContent).toBe("Landing pages");
    const seeAll = first?.querySelector('[aria-label="See all 14 Landing pages"]');
    expect(seeAll?.getAttribute("href")).toBe("/explore?category=landing-page&sort=curated&type=made");
    expect(seeAll?.textContent).toContain("See all (14)");
    expect(first?.querySelectorAll("[data-card]")).toHaveLength(6);
    expect(first?.querySelector("ul")?.getAttribute("class")).toContain("xl:grid-cols-3");

    // The first desktop row of the first block loads eagerly; nothing else does.
    expect(priorities.get("landing-page-0")).toBe(true);
    expect(priorities.get("landing-page-2")).toBe(true);
    expect(priorities.get("landing-page-3")).toBe(false);
    expect(priorities.get("apps-0")).toBe(false);
  });

  test("desktop list view stacks each block's cards; phones keep the carousel", () => {
    const list = render({ view: "list", sections: [section("apps", "Apps", 2)] }).container;
    expect(list.querySelector("[data-trend-sections]")?.getAttribute("data-trend-sections")).toBe("list");
    expect(list.querySelector("ul")?.getAttribute("class")).toContain("flex-col");
    act(() => mounted?.unmount());
    mounted = null;
    const phone = render({ mobile: true, view: "list", sections: [section("apps", "Apps", 2)] }).container;
    expect(phone.querySelector("[data-trend-sections]")?.getAttribute("data-trend-sections")).toBe("carousel");
  });

  test("on-image tone keeps headings and See all readable over the New page photo; default stays themed", () => {
    const onImage = render({ mobile: true, tone: "on-image", sections: [section("apps", "Apps", 1)] }).container;
    expect(onImage.querySelector("h3")?.getAttribute("class")).toContain("text-white");
    expect(onImage.querySelector('[aria-label="See all 1 Apps"]')?.getAttribute("class")).toContain("text-white");
    act(() => mounted?.unmount());

    const plain = render({ mobile: true, sections: [section("apps", "Apps", 1)] }).container;
    expect(plain.querySelector("h3")?.getAttribute("class")).toContain("text-foreground");
    expect(plain.querySelector('[aria-label="See all 1 Apps"]')?.getAttribute("class")).not.toContain("text-white");
  });

  test("mobile: each block is a contained horizontal snap carousel", () => {
    const { container, priorities } = render({ mobile: true, sections: [section("apps", "Apps", 3)] });

    expect(container.querySelector("[data-trend-sections]")?.getAttribute("data-trend-sections")).toBe("carousel");
    const list = container.querySelector("[data-trend-section] ul");
    const classes = (list?.getAttribute("class") ?? "").split(/\s+/);
    expect(classes).toEqual(
      expect.arrayContaining(["snap-x", "snap-mandatory", "overflow-x-auto", "overscroll-x-contain"]),
    );
    const card = container.querySelector("[data-trend-section] li");
    expect((card?.getAttribute("class") ?? "").split(/\s+/)).toEqual(expect.arrayContaining(["w-5/6", "snap-start"]));
    expect(priorities.get("apps-1")).toBe(true);
    expect(priorities.get("apps-2")).toBe(false);
  });

  test("shows a skeleton until the first answer arrives", () => {
    const { container } = render({ sections: null });
    expect(container.querySelector("[data-trend-sections-loading]")).not.toBeNull();
    expect(container.querySelector("[data-card]")).toBeNull();
  });

  test("a first-load error offers Retry", () => {
    const onRetry = mock(() => {});
    const { container } = render({ sections: null, error: "offline", onRetry });
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry");
    expect(container.querySelector("[data-trend-sections-error]")).not.toBeNull();
    act(() => retry?.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  test("cached blocks win over a later refresh error", () => {
    const { container } = render({ sections: [section("apps", "Apps", 1)], error: "offline" });
    expect(container.querySelector("[data-trend-sections-error]")).toBeNull();
    expect(container.querySelector("[data-card]")).not.toBeNull();
  });

  test("no non-empty category shows the empty state", () => {
    const { container } = render({ sections: [section("apps", "Apps", 0)] });
    expect(container.querySelector("[data-trend-sections-empty]")?.textContent).toContain("No trends yet");
  });
});
