import { describe, expect, test } from "bun:test";
import type { ArtifactPreview } from "@/api/artifact-discovery";
import {
  buildPreviewNavigation,
  isPresentationSlidePath,
  presentationBundleRootFromSlidePath,
  resolvePreviewSlideDeck,
  slideIndexFromPath,
  slidePathFromIndex,
} from "../preview-navigation";

const slide1: ArtifactPreview = {
  path: "slides/slide-01/index.html",
  kind: "slide",
  label: "Slide 01",
  slideIndex: 1,
};
const slide2: ArtifactPreview = {
  path: "slides/slide-02/index.html",
  kind: "slide",
  label: "Slide 02",
  slideIndex: 2,
};
const slide3: ArtifactPreview = {
  path: "slides/slide-03/index.html",
  kind: "slide",
  label: "Slide 03",
  slideIndex: 3,
};
const slides: ArtifactPreview[] = [slide1, slide2, slide3];

const pages: ArtifactPreview[] = [
  { path: "index.html", kind: "page", label: "Home" },
  { path: "about.html", kind: "page", label: "About" },
  { path: "contact.html", kind: "page" },
];

describe("buildPreviewNavigation — slides", () => {
  test("scopes same-index slides, neighbors, and persisted order to the selected bundle", () => {
    const deckA = [
      { ...slide1, path: "decks/alpha/slides/slide-01/index.html", bundleRoot: "decks/alpha" },
      { ...slide2, path: "decks/alpha/slides/slide-02/index.html", bundleRoot: "decks/alpha" },
    ];
    const deckB = [
      { ...slide1, path: "decks/bravo/slides/slide-01/index.html", bundleRoot: "decks/bravo" },
      { ...slide2, path: "decks/bravo/slides/slide-02/index.html", bundleRoot: "decks/bravo" },
    ];

    const nav = buildPreviewNavigation([...deckA, ...deckB], deckB[0].path, {
      authoritativeBundleRoot: undefined,
      slidePathAuthority: "artifact-discovery",
      fallbackFilePaths: deckA.map((slide) => slide.path),
      orderedSlidePaths: [deckA[1].path, deckB[1].path, deckB[0].path],
    });
    const alphaNav = buildPreviewNavigation([...deckA, ...deckB], deckA[0].path, {
      authoritativeBundleRoot: undefined,
      slidePathAuthority: "artifact-discovery",
    });

    expect(nav?.bundleRoot).toBe("decks/bravo");
    expect(nav?.entries.map((entry) => entry.path)).toEqual([deckB[1].path, deckB[0].path]);
    expect(nav).toMatchObject({
      currentIndex: 1,
      previousPath: deckB[1].path,
      nextPath: null,
    });
    expect(alphaNav?.bundleRoot).toBe("decks/alpha");
    expect(alphaNav?.entries.map((entry) => entry.path)).toEqual(deckA.map((slide) => slide.path));
  });

  test("keeps the legacy root bundle isolated from a nested deck", () => {
    const nested = [
      { ...slide1, path: "sales/slides/slide-01/index.html", bundleRoot: "sales" },
      { ...slide2, path: "sales/slides/slide-02/index.html", bundleRoot: "sales" },
    ];
    const nav = buildPreviewNavigation([...slides, ...nested], slide2.path, {
      authoritativeBundleRoot: undefined,
      slidePathAuthority: "artifact-discovery",
    });

    expect(nav?.bundleRoot).toBe("");
    expect(nav?.entries.map((entry) => entry.path)).toEqual(slides.map((slide) => slide.path));
  });

  test("uses the authoritative bundle for a selected nested download", () => {
    const bravo = [
      { ...slide1, path: "decks/bravo/slides/slide-01/index.html", bundleRoot: "decks/bravo" },
      { ...slide2, path: "decks/bravo/slides/slide-02/index.html", bundleRoot: "decks/bravo" },
    ];

    const nav = buildPreviewNavigation([...slides, ...bravo], "decks/bravo/bravo.pdf", {
      authoritativeBundleRoot: "decks/bravo",
      slidePathAuthority: "artifact-discovery",
    });

    expect(nav?.bundleRoot).toBe("decks/bravo");
    expect(nav?.entries.map((entry) => entry.path)).toEqual(bravo.map((slide) => slide.path));
  });

  test("uses the authoritative bundle for a trusted unlisted nested HTML file", () => {
    const bravo = [
      { ...slide1, path: "decks/bravo/slides/slide-01/index.html", bundleRoot: "decks/bravo" },
      { ...slide2, path: "decks/bravo/slides/slide-02/index.html", bundleRoot: "decks/bravo" },
    ];

    const nav = buildPreviewNavigation([...slides, ...bravo], "decks/bravo/custom/index.html", {
      authoritativeBundleRoot: "decks/bravo",
      slidePathAuthority: "artifact-discovery",
    });

    expect(nav?.bundleRoot).toBe("decks/bravo");
    expect(nav?.entries.map((entry) => entry.path)).toEqual(bravo.map((slide) => slide.path));
  });

  test("keeps explicit root authority and normal selected-preview inference as controls", () => {
    const nested = [
      { ...slide1, path: "decks/bravo/slides/slide-01/index.html", bundleRoot: "decks/bravo" },
      { ...slide2, path: "decks/bravo/slides/slide-02/index.html", bundleRoot: "decks/bravo" },
    ];

    const rootNav = buildPreviewNavigation([...slides, ...nested], "decks/bravo/bravo.pdf", {
      authoritativeBundleRoot: "",
      slidePathAuthority: "artifact-discovery",
    });
    const inferredNav = buildPreviewNavigation([...slides, ...nested], nested[0].path, {
      authoritativeBundleRoot: undefined,
      slidePathAuthority: "artifact-discovery",
    });

    expect(rootNav?.bundleRoot).toBe("");
    expect(rootNav?.entries.map((entry) => entry.path)).toEqual(slides.map((slide) => slide.path));
    expect(inferredNav?.bundleRoot).toBe("decks/bravo");
    expect(inferredNav?.entries.map((entry) => entry.path)).toEqual(nested.map((slide) => slide.path));
  });

  test("keeps the default numeric order when discovery returns slides out of order", () => {
    const reordered = [slide3, slide1, slide2];
    const nav = buildPreviewNavigation(reordered, slide1.path, {
      authoritativeBundleRoot: undefined,
      slidePathAuthority: "artifact-discovery",
    });

    expect(nav?.entries).toEqual([
      { path: slide1.path, label: "Slide 01" },
      { path: slide2.path, label: "Slide 02" },
      { path: slide3.path, label: "Slide 03" },
    ]);
    expect(nav).toMatchObject({ currentIndex: 0, previousPath: null, nextPath: slide2.path });
  });

  test("merges fallback-only slides into numeric default order", () => {
    const nav = buildPreviewNavigation([slide3], slide3.path, {
      authoritativeBundleRoot: undefined,
      slidePathAuthority: "workspace-fallback",
      fallbackFilePaths: [slide2.path, slide1.path],
    });

    expect(nav?.entries.map((entry) => entry.path)).toEqual([slide1.path, slide2.path, slide3.path]);
  });

  test("keeps manifest discovery authoritative over stale physical slide files", () => {
    const declaredSlides = Array.from({ length: 11 }, (_, offset): ArtifactPreview => {
      const slide = String(offset + 1).padStart(2, "0");
      return {
        path: `pitch/slides/slide-${slide}/index.html`,
        bundleRoot: "pitch",
        kind: "slide",
        slideIndex: offset + 1,
      };
    });
    const physicalSlidePaths = Array.from({ length: 20 }, (_, offset) => {
      const slide = String(offset + 1).padStart(2, "0");
      return `pitch/slides/slide-${slide}/index.html`;
    });

    const nav = buildPreviewNavigation(declaredSlides, declaredSlides[0]?.path ?? null, {
      authoritativeBundleRoot: "pitch",
      slidePathAuthority: "artifact-discovery",
      fallbackFilePaths: physicalSlidePaths,
    });

    expect(nav?.entries).toHaveLength(11);
    expect(nav?.entries.at(-1)?.path).toBe("pitch/slides/slide-11/index.html");
    expect(nav?.entries.some((entry) => entry.path.includes("slide-12"))).toBe(false);
  });

  test("applies a persisted display order after discovery", () => {
    const nav = buildPreviewNavigation(slides, slide1.path, {
      authoritativeBundleRoot: undefined,
      slidePathAuthority: "artifact-discovery",
      orderedSlidePaths: [slide3.path, slide1.path, slide2.path],
    });

    expect(nav?.entries).toEqual([
      { path: slide3.path, label: "Slide 01" },
      { path: slide1.path, label: "Slide 02" },
      { path: slide2.path, label: "Slide 03" },
    ]);
    expect(nav).toMatchObject({ currentIndex: 1, previousPath: slide3.path, nextPath: slide2.path });
  });

  test("returns neighboring slide paths for the current slide", () => {
    const nav = buildPreviewNavigation(slides, "slides/slide-02/index.html", {
      authoritativeBundleRoot: undefined,
      slidePathAuthority: "artifact-discovery",
    });
    expect(nav).toMatchObject({
      kind: "slide",
      currentIndex: 1,
      total: 3,
      currentPath: "slides/slide-02/index.html",
      currentLabel: "Slide 02",
      previousPath: "slides/slide-01/index.html",
      nextPath: "slides/slide-03/index.html",
    });
  });

  test("does not wrap at the first or last slide", () => {
    expect(
      buildPreviewNavigation(slides, "slides/slide-01/index.html", {
        authoritativeBundleRoot: undefined,
        slidePathAuthority: "artifact-discovery",
      })?.previousPath,
    ).toBeNull();
    expect(
      buildPreviewNavigation(slides, "slides/slide-03/index.html", {
        authoritativeBundleRoot: undefined,
        slidePathAuthority: "artifact-discovery",
      })?.nextPath,
    ).toBeNull();
  });

  test("uses slide numbering instead of raw file labels", () => {
    const nav = buildPreviewNavigation(
      [
        { path: "slides/slide-01/index.html", kind: "slide", label: "slide-01", slideIndex: 1 },
        { path: "slides/slide-02/index.html", kind: "slide", label: "slide-02", slideIndex: 2 },
      ],
      "slides/slide-01/index.html",
      {
        authoritativeBundleRoot: undefined,
        slidePathAuthority: "artifact-discovery",
      },
    );
    expect(nav?.currentLabel).toBe("Slide 01");
    expect(nav?.entries.map((e) => e.label)).toEqual(["Slide 01", "Slide 02"]);
  });

  test("uses replayed file paths when artifact discovery has not returned slide siblings yet", () => {
    const nav = buildPreviewNavigation([{ path: "index.html", kind: "single" }], "slides/slide-01/index.html", {
      authoritativeBundleRoot: undefined,
      slidePathAuthority: "workspace-fallback",
      fallbackFilePaths: ["slides/slide-01/index.html", "slides/slide-02/index.html", "slides/slide-03/index.html"],
    });
    expect(nav).toMatchObject({
      kind: "slide",
      currentIndex: 0,
      total: 3,
      currentLabel: "Slide 01",
      previousPath: null,
      nextPath: "slides/slide-02/index.html",
    });
  });

  test("infers a nested bundle from the selected canonical slide while discovery is unavailable", () => {
    const selectedPath = "pitch/slides/slide-01/index.html";
    const nav = buildPreviewNavigation([], selectedPath, {
      authoritativeBundleRoot: "",
      slidePathAuthority: "workspace-fallback",
      fallbackFilePaths: [selectedPath, "pitch/slides/slide-02/index.html", "other/slides/slide-01/index.html"],
    });

    expect(nav?.bundleRoot).toBe("pitch");
    expect(nav?.entries.map((entry) => entry.path)).toEqual([selectedPath, "pitch/slides/slide-02/index.html"]);
  });
});

describe("buildPreviewNavigation — pages", () => {
  test("scopes multi-page navigation to the selected manifest bundle", () => {
    const alpha = [
      { path: "sites/alpha/pages/home.html", bundleRoot: "sites/alpha", kind: "page" as const },
      { path: "sites/alpha/pages/about.html", bundleRoot: "sites/alpha", kind: "page" as const },
    ];
    const bravo = [
      { path: "sites/bravo/pages/home.html", bundleRoot: "sites/bravo", kind: "page" as const },
      { path: "sites/bravo/pages/about.html", bundleRoot: "sites/bravo", kind: "page" as const },
    ];

    const nav = buildPreviewNavigation([...alpha, ...bravo], bravo[0].path, {
      authoritativeBundleRoot: undefined,
      slidePathAuthority: "artifact-discovery",
    });

    expect(nav?.bundleRoot).toBe("sites/bravo");
    expect(nav?.entries.map((entry) => entry.path)).toEqual(bravo.map((entry) => entry.path));
  });

  test("lists multi-page entries in order with neighbors", () => {
    const nav = buildPreviewNavigation(pages, "about.html", {
      authoritativeBundleRoot: undefined,
      slidePathAuthority: "artifact-discovery",
    });
    expect(nav).toMatchObject({
      kind: "page",
      currentIndex: 1,
      total: 3,
      currentPath: "about.html",
      currentLabel: "About",
      previousPath: "index.html",
      nextPath: "contact.html",
    });
  });

  test("falls back to the path when a page has no label", () => {
    const nav = buildPreviewNavigation(pages, "contact.html", {
      authoritativeBundleRoot: undefined,
      slidePathAuthority: "artifact-discovery",
    });
    expect(nav?.currentLabel).toBe("contact.html");
  });

  test("defaults to the first entry when the selected path is unknown", () => {
    const nav = buildPreviewNavigation(pages, null, {
      authoritativeBundleRoot: undefined,
      slidePathAuthority: "artifact-discovery",
    });
    expect(nav?.currentIndex).toBe(0);
    expect(nav?.previousPath).toBeNull();
  });
});

describe("buildPreviewNavigation — non-navigable", () => {
  test("returns null for a single landing/banner", () => {
    expect(
      buildPreviewNavigation([{ path: "index.html", kind: "single" }], "index.html", {
        authoritativeBundleRoot: undefined,
        slidePathAuthority: "artifact-discovery",
      }),
    ).toBeNull();
  });

  test("returns null for a single page", () => {
    expect(
      buildPreviewNavigation([{ path: "index.html", kind: "page", label: "Home" }], "index.html", {
        authoritativeBundleRoot: undefined,
        slidePathAuthority: "artifact-discovery",
      }),
    ).toBeNull();
  });

  test("builds canonical slide paths from slide indexes", () => {
    expect(slidePathFromIndex(2)).toBe("slides/slide-02/index.html");
    expect(slidePathFromIndex(12)).toBe("slides/slide-12/index.html");
    expect(slidePathFromIndex(2, "decks/sales")).toBe("decks/sales/slides/slide-02/index.html");
    expect(slidePathFromIndex(0)).toBeNull();
  });

  test("recognizes nested slide paths and derives their owning bundle", () => {
    const path = "decks/sales/slides/slide-12/index.html";
    expect(isPresentationSlidePath(path)).toBe(true);
    expect(slideIndexFromPath(path)).toBe(12);
    expect(presentationBundleRootFromSlidePath(path)).toBe("decks/sales");
    expect(presentationBundleRootFromSlidePath(slide1.path)).toBe("");
    expect(presentationBundleRootFromSlidePath("decks/sales/index.html")).toBeNull();
  });

  test("rejects non-canonical slide paths before deriving a fallback bundle", () => {
    expect(presentationBundleRootFromSlidePath("../pitch/slides/slide-01/index.html")).toBeNull();
    expect(presentationBundleRootFromSlidePath("/pitch/slides/slide-01/index.html")).toBeNull();
    expect(presentationBundleRootFromSlidePath("pitch//slides/slide-01/index.html")).toBeNull();
  });
});

describe("resolvePreviewSlideDeck", () => {
  const options = { authoritativeBundleRoot: undefined, slidePathAuthority: "artifact-discovery" } as const;

  test("a one-slide deck is still a deck, even though there is nothing to switch to", () => {
    // This is the defect the helper exists for: geometry used to hang off the
    // switcher's "more than one entry" gate, so a single slide was not treated
    // as a slide at all and stretched to the panel.
    const deck = resolvePreviewSlideDeck([slide1], slide1.path, options);
    expect(deck).not.toBeNull();
    expect(deck?.entries).toHaveLength(1);
    expect(deck?.entries[0]?.path).toBe(slide1.path);
    expect(buildPreviewNavigation([slide1], slide1.path, options)).toBeNull();
  });

  test("beyond one slide it agrees with the navigation it underpins", () => {
    const deck = resolvePreviewSlideDeck(slides, slide2.path, options);
    const nav = buildPreviewNavigation(slides, slide2.path, options);
    expect(nav?.kind).toBe("slide");
    expect(deck?.entries).toEqual(nav?.entries);
    expect(deck?.bundleRoot).toBe(nav?.bundleRoot ?? "");
  });

  test("the legacy root bundle keeps its empty bundle root", () => {
    // `?? ` not `||`: a root-bundle deck's "" is a real value, and collapsing it
    // would resolve slides against the wrong bundle.
    expect(resolvePreviewSlideDeck(slides, slide1.path, options)?.bundleRoot).toBe("");
  });

  test("a nested bundle resolves to its own root", () => {
    const nested: ArtifactPreview[] = [
      { path: "decks/alpha/slides/slide-01/index.html", kind: "slide", bundleRoot: "decks/alpha", slideIndex: 1 },
      { path: "decks/alpha/slides/slide-02/index.html", kind: "slide", bundleRoot: "decks/alpha", slideIndex: 2 },
    ];
    const deck = resolvePreviewSlideDeck(nested, nested[1]?.path ?? null, options);
    expect(deck?.bundleRoot).toBe("decks/alpha");
    expect(deck?.entries.map((entry) => entry.path)).toEqual(nested.map((preview) => preview.path));
  });

  test("a site with no slides is not a deck", () => {
    expect(resolvePreviewSlideDeck(pages, "index.html", options)).toBeNull();
    expect(buildPreviewNavigation(pages, "index.html", options)?.kind).toBe("page");
  });

  test("the workspace-fallback authority finds slides the discovery list has not caught up with", () => {
    const deck = resolvePreviewSlideDeck([], slide1.path, {
      authoritativeBundleRoot: undefined,
      slidePathAuthority: "workspace-fallback",
      fallbackFilePaths: [slide1.path, slide2.path],
    });
    expect(deck?.entries).toHaveLength(2);
  });
});
