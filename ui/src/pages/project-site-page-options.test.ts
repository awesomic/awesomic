import { describe, expect, test } from "bun:test";
import {
  CREATE_NEW_PAGE_TARGET,
  derivePagePathFromFileName,
  derivePageTitleFromFileName,
  filterSitePages,
  findProjectFileForPreviewPath,
  isPublishableHtmlFile,
  pageSourceDisplayPaths,
  pageSourceFileName,
  pageSourcePath,
  resolveDefaultPageTarget,
  SITE_PAGES_PER_VIEW,
  selectPublishableHtmlFiles,
  sliceSitePages,
} from "./project-site-page-options";

describe("project site page options", () => {
  test("derives a publish path from generated HTML filenames", () => {
    expect(derivePagePathFromFileName("verify.full.html")).toBe("/verify-full");
    expect(derivePagePathFromFileName("pages/About Us.html")).toBe("/about-us");
    expect(derivePagePathFromFileName("index.html")).toBe("/");
  });

  test("derives readable labels and titles", () => {
    expect(derivePageTitleFromFileName("verify.full.html")).toBe("Verify Full");
    expect(derivePageTitleFromFileName("_verify_full.html")).toBe("Verify Full");
  });

  test("uses canonical source paths and exact preview matches before basename fallback", () => {
    const files = [
      { id: "site", name: "index.html", metadata: { sourcePath: "site/index.html" } },
      { id: "marketing", name: "index.html", metadata: { sourcePath: "marketing/index.html" } },
    ] as never;
    expect(pageSourceFileName(files[0])).toBe("index.html");
    expect(pageSourcePath(files[0])).toBe("site/index.html");
    expect(findProjectFileForPreviewPath(files, "marketing/index.html")?.id).toBe("marketing");
    expect(findProjectFileForPreviewPath(files, "site/index.html")?.id).toBe("site");
  });

  test("keeps the distinguishing path suffix when long same-named files need compact display", () => {
    const files = [
      { id: "site", name: "index.html", metadata: { sourcePath: "generated/site/landing/index.html" } },
      { id: "marketing", name: "index.html", metadata: { sourcePath: "generated/marketing/landing/index.html" } },
    ] as never;
    const displayPaths = pageSourceDisplayPaths(files);
    expect(displayPaths.get("site")).toBe("…/site/landing/index.html");
    expect(displayPaths.get("marketing")).toBe("…/marketing/landing/index.html");
  });

  test("compares trailing segments when same-named paths have different depths", () => {
    const files = [
      { id: "short", name: "index.html", metadata: { sourcePath: "a/x/index.html" } },
      { id: "long", name: "index.html", metadata: { sourcePath: "long/a/x/index.html" } },
    ] as never;
    const displayPaths = pageSourceDisplayPaths(files);
    expect(displayPaths.get("short")).toBe("a/x/index.html");
    expect(displayPaths.get("long")).toBe("long/a/x/index.html");
  });

  test("accepts HTML by MIME type or filename", () => {
    expect(isPublishableHtmlFile({ name: "verify.full.html", mimeType: null } as never)).toBe(true);
    expect(isPublishableHtmlFile({ name: "_verify_full.html", mimeType: null } as never)).toBe(true);
    expect(isPublishableHtmlFile({ name: "render.bin", mimeType: "text/html" } as never)).toBe(true);
    expect(isPublishableHtmlFile({ name: "image.png", mimeType: "image/png" } as never)).toBe(false);
  });

  test("selects publishable HTML from all project file kinds", () => {
    const files = [
      { id: "asset", name: "image.png", mimeType: "image/png", kind: "file" },
      { id: "verify", name: "_verify_full.html", mimeType: "text/html", kind: "file" },
      { id: "generated", name: "index.html", mimeType: "text/html", kind: "generated_artifact" },
    ] as never;
    expect(selectPublishableHtmlFiles(files).map((file) => file.id)).toEqual(["verify", "generated"]);
  });

  test("matches a preview path to a project file by source path or basename", () => {
    const files = [
      {
        id: "src",
        name: "_verify_src.html",
        mimeType: "text/html",
        storagePath: "project-files/src-version",
        metadata: { source_path: "_verify_src.html" },
      },
      {
        id: "full",
        name: "_verify_full.html",
        mimeType: "text/html",
        storagePath: "project-files/full-version",
        metadata: { sourcePath: "workspace/_verify_full.html" },
      },
    ] as never;
    expect(findProjectFileForPreviewPath(files, "_verify_full.html")?.id).toBe("full");
    expect(findProjectFileForPreviewPath(files, "workspace/_verify_src.html")?.id).toBe("src");
  });

  test("defaults publish target to an existing page when file source or path already matches", () => {
    const pages = [
      { id: "home", path: "/", htmlStoragePath: "project-files/home" },
      { id: "verify", path: "/verify-full", htmlStoragePath: "project-files/old" },
    ] as never;
    expect(
      resolveDefaultPageTarget(pages, {
        name: "_verify_full.html",
        storagePath: "project-files/old",
        metadata: {},
      } as never),
    ).toBe("verify");
    expect(
      resolveDefaultPageTarget(pages, {
        name: "_verify_full.html",
        storagePath: "project-files/new",
        metadata: {},
      } as never),
    ).toBe("verify");
    expect(
      resolveDefaultPageTarget(pages, {
        name: "pricing.html",
        storagePath: "project-files/pricing",
        metadata: {},
      } as never),
    ).toBe(CREATE_NEW_PAGE_TARGET);
  });

  test("shortens a long path to its last two segments when no other file shares the name", () => {
    const files = [
      { id: "about", name: "about.html", metadata: { sourcePath: "generated/site/landing/about.html" } },
      { id: "index", name: "index.html", metadata: { sourcePath: "generated/site/landing/index.html" } },
    ] as never;
    expect(pageSourceDisplayPaths(files).get("about")).toBe("…/landing/about.html");
  });

  test("filters site pages by public path or title, ignoring case and surrounding spaces", () => {
    const pages = [
      { id: "home", path: "/", title: "Home" },
      { id: "pricing", path: "/pricing", title: "Plans" },
      { id: "about", path: "/about-us", title: "About Us" },
    ] as never;
    expect(filterSitePages(pages, "").map((page) => page.id)).toEqual(["home", "pricing", "about"]);
    expect(filterSitePages(pages, "  PRIC ").map((page) => page.id)).toEqual(["pricing"]);
    expect(filterSitePages(pages, "plans").map((page) => page.id)).toEqual(["pricing"]);
    expect(filterSitePages(pages, "nothing")).toEqual([]);
  });

  test("shows one bounded view of site pages and clamps an out-of-range view", () => {
    const pages = Array.from({ length: SITE_PAGES_PER_VIEW * 2 + 5 }, (_, index) => ({ id: `p${index}` })) as never;
    const firstView = sliceSitePages(pages, 0);
    expect(firstView.pages).toHaveLength(SITE_PAGES_PER_VIEW);
    expect(firstView).toMatchObject({ viewIndex: 0, viewCount: 3, first: 1, last: SITE_PAGES_PER_VIEW });

    const lastView = sliceSitePages(pages, 99);
    expect(lastView.pages.map((page) => page.id)).toEqual(["p40", "p41", "p42", "p43", "p44"]);
    expect(lastView).toMatchObject({ viewIndex: 2, first: 41, last: 45 });

    expect(sliceSitePages([], 3)).toMatchObject({ pages: [], viewIndex: 0, viewCount: 1, first: 0, last: 0 });
  });
});
