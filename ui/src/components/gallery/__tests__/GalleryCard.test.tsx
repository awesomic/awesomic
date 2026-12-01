import { describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import type { GalleryItem } from "../../../api/gallery";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();
const { GalleryCard } = await import("../GalleryCard");

function item(overrides: Partial<GalleryItem> = {}): GalleryItem {
  return {
    id: "item-1",
    title: "Motion landing page",
    category: "landing-pages",
    thumbnailUrl: "/artifacts/gallery/item-1/thumbnail.png",
    accessType: "free",
    sortOrder: 1,
    // The server's verdict; the card no longer infers Remix from a run or source link.
    remixable: true,
    createdAt: "2026-08-31T00:00:00Z",
    ...overrides,
  };
}

function renderCard(card: ReactNode): string {
  return renderToStaticMarkup(<MemoryRouter>{card}</MemoryRouter>);
}

describe("GalleryCard motion cover", () => {
  test("renders a server-vetted direct image without requiring a generated motion cover", () => {
    const html = renderCard(
      <GalleryCard
        item={item({
          remixable: false,
          thumbnailUrl: null,
          directMediaUrl:
            "/api/trends/55555555-5555-4555-8555-555555555555/uploads/44444444-4444-4444-8444-444444444444.webp",
          directMediaType: "image",
        })}
      />,
    );

    expect(html).toContain("/api/trends/55555555-5555-4555-8555-555555555555/uploads/");
    expect(html).toContain("<img");
    expect(html).not.toContain("<video");
    expect(html).toContain('href="/trends/item-1"');
  });

  test("renders a direct video through the lazy gallery playback path", () => {
    const html = renderCard(
      <GalleryCard
        item={item({
          remixable: false,
          thumbnailUrl: null,
          directMediaUrl:
            "/api/trends/55555555-5555-4555-8555-555555555555/uploads/44444444-4444-4444-8444-444444444444.mp4",
          directMediaType: "video",
        })}
      />,
    );

    expect(html).toContain("<video");
    expect(html).toContain('preload="none"');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>(?:(?!<\/button>)[\s\S])*Remix/);
  });

  test("paints the poster first and renders a silent inline loop with zero initial MP4 bytes", () => {
    const html = renderCard(
      <GalleryCard
        item={item({
          coverPosterUrl: "/api/artifacts/gallery-covers/render-1/poster.jpg",
          coverVideoUrl: "/api/artifacts/gallery-covers/render-1/cover.mp4",
          coverGeneration: 1,
        })}
      />,
    );

    expect(html).toContain("poster.jpg");
    expect(html).toContain("<video");
    expect(html).toContain('preload="none"');
    expect(html.toLowerCase()).toContain("playsinline");
    expect(html.toLowerCase()).toContain("loop");
    expect(html).not.toContain('src="/api/artifacts/gallery-covers/render-1/cover.mp4"');
  });

  test("never displays the submitted email when the public-safe creator name is absent", () => {
    const html = renderCard(
      <GalleryCard item={item({ submittedByName: null, submittedByEmail: "private@example.com" })} />,
    );

    expect(html).not.toContain("private@example.com");
    expect(html).not.toContain("Submitted by");
  });

  test("links the public-safe creator's avatar to their profile", () => {
    const html = renderCard(
      <GalleryCard
        item={item({
          submittedByName: "Alexandra Example",
          submittedByEmail: "private@example.com",
          author: {
            id: "creator-1",
            displayName: "Alexandra Example",
            handle: "alexandra",
            avatarUrl: null,
            profileUrl: "/u/creator-1",
          },
        })}
      />,
    );

    expect(html).toContain('aria-label="View Alexandra Example&#x27;s profile"');
    expect(html).toContain('href="/u/creator-1"');
    expect(html).not.toContain("private@example.com");
  });

  test("hides creator identity when the public author projection is absent", () => {
    const html = renderCard(
      <GalleryCard
        item={item({
          submittedByName: "Alexandra Example",
          submittedByEmail: "private@example.com",
          author: null,
        })}
      />,
    );

    expect(html).toContain("Private creator");
    expect(html).toContain(">?</span>");
    expect(html).not.toContain("Alexandra Example");
    expect(html).not.toContain("private@example.com");
    expect(html).not.toContain("View Alexandra Example&#x27;s profile");
  });

  test("keeps a photo or last-good cover visible without card error copy", () => {
    const rendering = renderCard(
      <GalleryCard
        item={item({
          coverPosterUrl: "/api/artifacts/gallery-covers/old/poster.jpg",
          coverVideoUrl: "/api/artifacts/gallery-covers/old/cover.mp4",
          latestCoverStatus: "running",
        })}
      />,
    );
    const failed = renderCard(
      <GalleryCard
        item={item({
          coverPosterUrl: "/api/artifacts/gallery-covers/old/poster.jpg",
          coverVideoUrl: "/api/artifacts/gallery-covers/old/cover.mp4",
          coverGeneration: 1,
          latestCoverStatus: "failed",
        })}
      />,
    );

    expect(rendering).toContain("old/poster.jpg");
    expect(failed).toContain("old/poster.jpg");
    expect(failed).toContain("<video");
    expect(failed).not.toContain('role="alert"');
    expect(failed).not.toContain("previous cover is unchanged");
    const withoutVideo = renderCard(<GalleryCard item={item({ latestCoverStatus: "failed" })} />);
    expect(withoutVideo).toContain("thumbnail.png");
    expect(withoutVideo).not.toContain("<video");
    expect(withoutVideo).not.toContain("Cover rendering failed");
  });

  test("uses crawlable keyboard-reachable links for catalog and profile cards", () => {
    const interactive = renderCard(<GalleryCard item={item()} />);
    const linked = renderCard(<GalleryCard item={item()} href="/showcase/item-1" />);

    expect(interactive).toContain('href="/trends/item-1"');
    expect(linked).toContain('href="/showcase/item-1"');
    expect(linked).toContain("focus-visible:ring-2");
  });

  test("renders an available Remix action with the enabled outline treatment", () => {
    const { document } = parseHTML(renderCard(<GalleryCard item={item()} />));
    const remix = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("Remix"));

    expect(remix?.hasAttribute("disabled")).toBe(false);
    expect(remix?.getAttribute("data-variant")).toBe("outline");
  });

  test("links up to three tags to the Explore list filtered by each", () => {
    const html = renderCard(<GalleryCard item={item({ tags: ["saas", "ai & ml", "launch", "fourth"] })} />);

    expect(html).toContain('href="/explore?tag=saas&amp;type=made"');
    expect(html).toContain('href="/explore?tag=ai+%26+ml&amp;type=made"');
    expect(html).toContain("#launch");
    expect(html).not.toContain("#fourth");
  });

  test("links the category chip to that category on Explore", () => {
    const html = renderCard(<GalleryCard item={item({ category: "social-media" })} />);
    expect(html).toContain('href="/explore?category=social-media&amp;type=made"');
  });

  test("shows the first two description sentences as clamped plain text and no date", () => {
    const html = renderCard(
      <GalleryCard
        item={item({
          metadata: { description: "A bold landing page. Built in one chat! <b>Third</b> sentence." },
          createdAt: "2026-08-31T00:00:00Z",
        })}
      />,
    );
    expect(html).toContain(
      '<p class="line-clamp-2 text-xs text-muted-foreground">A bold landing page. Built in one chat!</p>',
    );
    expect(html).not.toContain("Third");
    expect(html).not.toMatch(/2026|Aug/);
    expect(renderCard(<GalleryCard item={item({ metadata: {} })} />)).not.toContain("line-clamp-2");
  });

  test("footer shows up to three model links and no like or remix counters", () => {
    const html = renderCard(
      <GalleryCard
        item={item({
          likeCount: 12,
          likedByMe: true,
          copyCount: 3,
          models: ["claude-code", "codex", "cursor", "opencode"],
        })}
      />,
    );
    expect(html).not.toContain("aria-pressed");
    expect(html).not.toContain("12 likes");
    expect(html).not.toContain("Copied by 3 people");
    expect(html).toContain('href="/explore?model=claude-code&amp;type=made"');
    expect(html).toContain('href="/explore?model=cursor&amp;type=made"');
    expect(html).not.toContain('href="/explore?model=opencode&amp;type=made"');
    expect(html).toContain("flex-wrap");
  });

  test("a card with no models still pins its action row to the bottom", () => {
    const html = renderCard(<GalleryCard item={item({ models: [], copyCount: 3 })} />);
    expect(html).not.toContain("/explore?model=");
    expect(html).toContain('class="flex items-center gap-1.5 mt-auto"');
  });

  test("a card has no like toggle", () => {
    const html = renderCard(<GalleryCard item={item({ status: "pending" })} />);
    expect(html).not.toContain("aria-pressed");
  });

  test("lazy-loads below-the-fold posters and prioritises first-row posters", () => {
    const cover = {
      coverPosterUrl: "/api/artifacts/gallery-covers/render-1/poster.jpg",
      coverVideoUrl: "/api/artifacts/gallery-covers/render-1/cover.mp4",
      coverGeneration: 1,
    };
    const lazy = renderCard(<GalleryCard item={item(cover)} />);
    const eager = renderCard(<GalleryCard item={item(cover)} priority />);

    expect(lazy).toContain('loading="lazy"');
    expect(lazy).toContain('decoding="async"');
    expect(lazy).toContain('width="960" height="540"');
    expect(lazy).not.toContain("fetchpriority");
    expect(lazy).toContain('poster="/api/artifacts/gallery-covers/render-1/poster.jpg"');
    expect(eager).toContain('loading="eager"');
    expect(eager).toContain('fetchPriority="high"');
    expect(lazy).toContain("gallery-card-intrinsic");
    expect(lazy).not.toContain("contain-intrinsic-size");
  });

  test("opens the detail page with the list it came from, filters included", async () => {
    const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document: dom.document,
      window: dom.window,
      navigator: {},
      HTMLElement: dom.window.HTMLElement,
      Event: dom.window.Event,
      MouseEvent: dom.window.MouseEvent ?? dom.window.Event,
      IntersectionObserver: undefined,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = dom.document.getElementById("root") as HTMLElement;
    const root = createRoot(container);
    function Detail() {
      return <p data-from>{JSON.stringify(useLocation().state)}</p>;
    }

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/trends?q=launch&tag=saas"]}>
          <Routes>
            <Route path="/trends" element={<GalleryCard item={item()} />} />
            <Route path="/trends/:id" element={<Detail />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    const title = Array.from(container.querySelectorAll("a")).find((a) => a.textContent === "Motion landing page");
    const click = new dom.window.Event("click", { bubbles: true, cancelable: true });
    Object.assign(click, { button: 0 });
    await act(async () => title?.dispatchEvent(click));

    expect(container.querySelector("[data-from]")?.textContent).toBe(
      JSON.stringify({ from: "/trends?q=launch&tag=saas" }),
    );
    await act(async () => root.unmount());
  });

  test("shows a replacement poster after the previous poster failed", async () => {
    const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document: dom.document,
      window: dom.window,
      navigator: {},
      HTMLElement: dom.window.HTMLElement,
      HTMLVideoElement: dom.window.HTMLVideoElement,
      Event: dom.window.Event,
      IntersectionObserver: undefined,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    Object.defineProperties(dom.window.HTMLElement.prototype, {
      play: { configurable: true, value: () => Promise.resolve() },
      pause: { configurable: true, value: () => {} },
      load: { configurable: true, value: () => {} },
    });
    const container = dom.document.getElementById("root") as HTMLElement;
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <GalleryCard
            item={item({
              coverPosterUrl: "/api/artifacts/gallery-covers/old/poster.jpg",
              coverVideoUrl: "/api/artifacts/gallery-covers/old/cover.mp4",
              coverGeneration: 1,
            })}
          />
        </MemoryRouter>,
      );
    });
    const oldPoster = container.querySelector("img") as HTMLImageElement;
    await act(async () => oldPoster.dispatchEvent(new Event("error")));
    expect(container.querySelector("img")).toBeNull();

    await act(async () => {
      root.render(
        <MemoryRouter>
          <GalleryCard
            item={item({
              coverPosterUrl: "/api/artifacts/gallery-covers/new/poster.jpg",
              coverVideoUrl: "/api/artifacts/gallery-covers/new/cover.mp4",
              coverGeneration: 2,
            })}
          />
        </MemoryRouter>,
      );
    });
    expect(container.querySelector("img")?.getAttribute("src")).toContain("new/poster.jpg");

    await act(async () => root.unmount());
  });

  test("keeps mobile restricted last-good Play operable without an error alert", async () => {
    const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    const play = mock(() => Promise.resolve());
    Object.assign(globalThis, {
      document: dom.document,
      window: dom.window,
      navigator: {
        connection: { saveData: true, addEventListener() {}, removeEventListener() {} },
      },
      HTMLElement: dom.window.HTMLElement,
      HTMLVideoElement: dom.window.HTMLVideoElement,
      Event: dom.window.Event,
      IntersectionObserver: undefined,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    Object.defineProperty(dom.window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: query.includes("reduced-motion") || query.includes("max-width"),
        addEventListener() {},
        removeEventListener() {},
      }),
    });
    Object.defineProperties(dom.window.HTMLElement.prototype, {
      play: { configurable: true, value: play },
      pause: { configurable: true, value: () => {} },
      load: { configurable: true, value: () => {} },
    });
    const container = dom.document.getElementById("root") as HTMLElement;
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <GalleryCard
            item={item({
              coverPosterUrl: "/api/artifacts/gallery-covers/22222222-2222-4222-8222-222222222222/poster.jpg",
              coverVideoUrl: "/api/artifacts/gallery-covers/22222222-2222-4222-8222-222222222222/cover.mp4",
              coverGeneration: 1,
              latestCoverStatus: "failed",
            })}
          />
        </MemoryRouter>,
      );
    });
    const playButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Play preview"),
    ) as HTMLButtonElement;
    const preview = container.querySelector("video")?.parentElement;
    expect(preview?.contains(playButton)).toBe(true);
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await act(async () => playButton.dispatchEvent(new Event("click", { bubbles: true })));
    expect(container.querySelector("video")?.getAttribute("src")).toContain("cover.mp4");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(play).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });
});

describe("GalleryCard grid variant", () => {
  test("frames the grid cover at 16:9, the ratio covers are uploaded and previewed at, so none is cropped", () => {
    document.body.innerHTML = renderCard(<GalleryCard item={item()} />);
    const card = document.querySelector('[data-gallery-card-variant="grid"]');
    const preview = card?.firstElementChild?.className.split(/\s+/) ?? [];
    expect(preview).toContain("aspect-video");
    expect(preview.filter((name) => name.includes("aspect-"))).toEqual(["aspect-video"]);
  });
});

describe("GalleryCard list variant", () => {
  test("scales gallery media to 1.05 over 0.4 seconds on hover", () => {
    document.body.innerHTML = renderCard(<GalleryCard item={item()} />);
    const media = document.querySelector("img");
    const classes = media?.className.split(/\s+/) ?? [];
    expect(classes).toContain("group-hover:scale-105");
    expect(classes).toContain("duration-[400ms]");
  });

  test("stays a horizontal row at every width with a small phone thumb and a two-line title", () => {
    document.body.innerHTML = renderCard(<GalleryCard item={item()} variant="list" />);
    const card = document.querySelector('[data-gallery-card-variant="list"]');
    const classes = card?.className.split(/\s+/) ?? [];
    expect(classes).toContain("flex-row");
    expect(classes).not.toContain("flex-col");
    const preview = card?.firstElementChild?.className.split(/\s+/) ?? [];
    expect(preview).toEqual(expect.arrayContaining(["w-28", "aspect-video", "sm:w-2/5"]));
    expect(document.querySelector("a.line-clamp-2")).not.toBeNull();
  });
});
