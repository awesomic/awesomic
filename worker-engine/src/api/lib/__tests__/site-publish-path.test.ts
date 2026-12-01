import { describe, expect, test } from "bun:test";
import {
  contentWrittenAtUs,
  distinctSitePublishPageRows,
  isFolderIndexSitePage,
  latestFolderChainClaim,
  sitePagePublicDir,
  sitePublishPageRowPath,
  siteRootDirOf,
  siteRootRelativeRefPath,
} from "../site-publish-path.ts";

describe("siteRootRelativeRefPath", () => {
  test("a homepage at the project root reads from the project root, exactly as before", () => {
    expect(siteRootRelativeRefPath("/assets/app.js", "")).toBe("assets/app.js");
  });

  test("a homepage in a folder reads from that folder", () => {
    expect(siteRootRelativeRefPath("/assets/app.js", "out")).toBe("out/assets/app.js");
  });

  test("a ref cannot climb above the site root", () => {
    expect(siteRootRelativeRefPath("/../secret/x.js", "out")).toBe("out/secret/x.js");
  });
});

describe("siteRootDirOf", () => {
  test("is the folder that holds every page, or empty at the project root", () => {
    expect(siteRootDirOf(["out/index.html"])).toBe("out");
    expect(siteRootDirOf(["out/index.html", "out/about/index.html"])).toBe("out");
    expect(siteRootDirOf(["apps/web/out/index.html"])).toBe("apps/web/out");
    expect(siteRootDirOf(["index.html"])).toBe("");
    expect(siteRootDirOf([])).toBe("");
  });

  test("a site whose pages sit in different folders is served from the folder they share", () => {
    // A homepage that is a slide, plus a case-study page at the project root:
    // the case study's `/assets/…` refs name project-root files.
    expect(siteRootDirOf(["deck/slides/slide-01/index.html", "index.html"])).toBe("");
    expect(siteRootDirOf(["site/en/index.html", "site/de/index.html"])).toBe("site");
  });

  test("compares whole folder names, not string prefixes", () => {
    expect(siteRootDirOf(["out/index.html", "output/index.html"])).toBe("");
  });
});

describe("folder pages", () => {
  test("a page whose source is a folder's index.html is that folder's page", () => {
    expect(isFolderIndexSitePage("/promo-a", "promo-a/index.html")).toBe(true);
    expect(isFolderIndexSitePage("/deck/02", "deck/slides/slide-02/index.html")).toBe(true);
  });

  test("a flat page, the homepage, and a page with no known source are not", () => {
    expect(isFolderIndexSitePage("/promo-a/storyboard", "promo-a/storyboard.html")).toBe(false);
    expect(isFolderIndexSitePage("/", "promo-b/index.html")).toBe(false);
    expect(isFolderIndexSitePage("/promo-a", undefined)).toBe(false);
    expect(isFolderIndexSitePage("/promo-a", "promo-a/Index.html")).toBe(false);
  });

  test("a page path that names a file is served as that file, whatever its source", () => {
    expect(isFolderIndexSitePage("/promo-a/index.html", "promo-a/index.html")).toBe(false);
    expect(isFolderIndexSitePage("/about.html", "about/index.html")).toBe(false);
    expect(sitePagePublicDir("/promo-a/index.html", "promo-a/index.html")).toBe("/promo-a");
  });

  test("a dotted folder is still a folder", () => {
    expect(isFolderIndexSitePage("/v2.0", "v2.0/index.html")).toBe(true);
  });

  test("a folder page's refs resolve inside its own address; a flat page's beside it", () => {
    expect(sitePagePublicDir("/promo-a", "promo-a/index.html")).toBe("/promo-a");
    expect(sitePagePublicDir("/promo-a/storyboard", "promo-a/storyboard.html")).toBe("/promo-a");
    expect(sitePagePublicDir("/", "index.html")).toBe("/");
  });

  test("a folder page's published row is the folder index the server redirects to", () => {
    expect(sitePublishPageRowPath({ path: "/promo-a", folderIndex: true })).toBe("/promo-a/index.html");
    expect(sitePublishPageRowPath({ path: "/promo-a", folderIndex: false })).toBe("/promo-a");
    expect(sitePublishPageRowPath({ path: "/promo-a" })).toBe("/promo-a");
    expect(sitePublishPageRowPath({ path: "/", folderIndex: true })).toBe("/");
  });

  test("two pages from different files that would answer one address are refused as ambiguous", () => {
    expect(() =>
      distinctSitePublishPageRows([
        { path: "/promo-a", folderIndex: true, sourceStoragePath: "projects/p/promo-a/index.html" },
        { path: "/promo-a/index.html", folderIndex: false, sourceStoragePath: "projects/p/promo-b/index.html" },
      ]),
    ).toThrow('ambiguous_assets: ["/promo-a/index.html"]');
    expect(() =>
      distinctSitePublishPageRows([
        { path: "/promo-a", folderIndex: true, sourceStoragePath: null },
        { path: "/promo-a/index.html", folderIndex: false, sourceStoragePath: null },
      ]),
    ).toThrow('ambiguous_assets: ["/promo-a/index.html"]');
    expect(() =>
      distinctSitePublishPageRows([
        {
          path: "/blog/a",
          folderIndex: true,
          sourcePath: "out/blog/a/index.html",
          sourceStoragePath: "projects/p/v1/index.html",
        },
        {
          path: "/blog/a/index.html",
          folderIndex: false,
          sourcePath: "out/blog/a.html",
          sourceStoragePath: "projects/p/v1/a.html",
        },
      ]),
    ).toThrow(
      "/blog/a/index.html is claimed by out/blog/a/index.html (page /blog/a) and out/blog/a.html (page /blog/a/index.html).",
    );
    const pages = [
      { path: "/", folderIndex: false, sourceStoragePath: "projects/p/index.html" },
      { path: "/promo-a", folderIndex: true, sourceStoragePath: "projects/p/promo-a/index.html" },
      { path: "/promo-a/storyboard", folderIndex: false, sourceStoragePath: "projects/p/promo-a/storyboard.html" },
    ];
    expect(distinctSitePublishPageRows(pages)).toEqual(pages);
  });

  test("a folder page also registered at its index.html file publishes once, as the folder page", () => {
    const folder = { path: "/about", folderIndex: true, sourceStoragePath: "projects/p/about/index.html" };
    const file = { path: "/about/index.html", folderIndex: false, sourceStoragePath: "projects/p/about/index.html" };
    expect(distinctSitePublishPageRows([file, folder])).toEqual([folder]);
    expect(distinctSitePublishPageRows([folder, file])).toEqual([folder]);
  });
});

describe("latestFolderChainClaim", () => {
  type Claim = { name: string; inFolder: boolean; written: string | null };
  const pick = (claims: Claim[]) =>
    latestFolderChainClaim(claims, {
      inFolderChainAtPath: (claim) => claim.inFolder,
      writtenAtUs: (claim) => contentWrittenAtUs(claim.written),
    })?.name;

  test("the folder copy wins when it holds the latest write", () => {
    expect(
      pick([
        { name: "flat", inFolder: false, written: "1" },
        { name: "folder", inFolder: true, written: "2" },
      ]),
    ).toBe("folder");
  });

  test("a flat twin with newer bytes leaves the path ambiguous rather than serving the older folder copy", () => {
    expect(
      pick([
        { name: "flat", inFolder: false, written: "3" },
        { name: "folder", inFolder: true, written: "2" },
      ]),
    ).toBeUndefined();
  });

  test("no folder copy, two folder copies, or an unknown write time never win", () => {
    expect(pick([{ name: "flat", inFolder: false, written: "9" }])).toBeUndefined();
    expect(
      pick([
        { name: "a", inFolder: true, written: "1" },
        { name: "b", inFolder: true, written: "2" },
      ]),
    ).toBeUndefined();
    expect(
      pick([
        { name: "flat", inFolder: false, written: "1" },
        { name: "folder", inFolder: true, written: null },
      ]),
    ).toBeUndefined();
    expect(
      pick([
        { name: "flat", inFolder: false, written: null },
        { name: "folder", inFolder: true, written: "2" },
      ]),
    ).toBeUndefined();
  });
});
