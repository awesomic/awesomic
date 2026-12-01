import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validatePresentationRenderFit } from "../presentation-render-fit.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "somic-render-fit-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("validatePresentationRenderFit", () => {
  test("reports 16:9 presentation viewport fit per slide", async () => {
    await writeSlide(
      "slide-01",
      `<main style="box-sizing:border-box;width:100vw;height:100vh;padding:48px;overflow:hidden">Fits</main>`,
    );
    await writeSlide("slide-02", `<main style="height:1400px">Too tall</main>`);

    const result = await validatePresentationRenderFit({
      rootDir: root,
      slidePaths: ["slides/slide-01/index.html", "slides/slide-02/index.html"],
      browserFactory: fakeBrowserFactory(),
    });

    expect(result.ok).toBe(false);
    expect(result.slides[0]).toMatchObject({
      path: "slides/slide-01/index.html",
      verticalOverflow: false,
      horizontalOverflow: false,
      missingAssets: [],
    });
    expect(result.slides[1]).toMatchObject({
      path: "slides/slide-02/index.html",
      verticalOverflow: true,
      horizontalOverflow: false,
    });
    expect(result.issues).toEqual([
      {
        path: "slides/slide-02/index.html",
        message: expect.stringContaining("exceeds 1280x720 viewport"),
      },
    ]);
  }, 30_000);

  test("fails a slide whose local visual dependencies are missing", async () => {
    await writeSlide(
      "slide-01",
      `<style>@font-face{font-family:Missing;src:url('../../images/fonts/missing.woff2')}</style><main><img src="../../images/missing.png" alt="Missing visual">Broken</main>`,
    );

    const result = await validatePresentationRenderFit({
      rootDir: root,
      slidePaths: ["slides/slide-01/index.html"],
      browserFactory: missingAssetBrowserFactory(),
    });

    expect(result.ok).toBe(false);
    expect(result.slides[0]?.missingAssets).toEqual(expect.arrayContaining(["images/missing.png"]));
    expect(result.issues).toContainEqual({
      path: "slides/slide-01/index.html",
      message: expect.stringContaining("missing local assets"),
    });
  }, 30_000);

  test("serves cache-busted local assets without treating the query as a file path", async () => {
    await mkdir(join(root, "images"), { recursive: true });
    await writeFile(join(root, "images", "present.png"), "image", "utf-8");
    await writeSlide("slide-01", `<main><img src="../../images/present.png?v=1" alt="Present visual"></main>`);

    const result = await validatePresentationRenderFit({
      rootDir: root,
      slidePaths: ["slides/slide-01/index.html"],
      browserFactory: requestedAssetBrowserFactory("../../images/present.png?v=1"),
    });

    expect(result.ok).toBe(true);
    expect(result.slides[0]?.missingAssets).toEqual([]);
  });

  test("ignores Chromium's automatic favicon request across a five-slide deck", async () => {
    const slidePaths = Array.from({ length: 5 }, (_, index) => {
      const slug = `slide-${String(index + 1).padStart(2, "0")}`;
      return `slides/${slug}/index.html`;
    });
    await Promise.all(
      slidePaths.map((path) =>
        writeSlide(path.split("/")[1] ?? "slide-01", `<main style="width:100vw;height:100vh">Fits</main>`),
      ),
    );

    const result = await validatePresentationRenderFit({
      rootDir: root,
      slidePaths,
      browserFactory: automaticFaviconBrowserFactory(),
    });

    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.slides).toHaveLength(5);
    expect(result.slides.every((slide) => slide.missingAssets.length === 0)).toBe(true);
  });

  test("reports a missing favicon when the slide explicitly authors the request", async () => {
    await writeSlide("slide-01", '<link rel="icon" href="/favicon.ico"><main>Explicit favicon</main>');

    const result = await validatePresentationRenderFit({
      rootDir: root,
      slidePaths: ["slides/slide-01/index.html"],
      browserFactory: automaticFaviconBrowserFactory(),
    });

    expect(result.ok).toBe(false);
    expect(result.slides[0]?.missingAssets).toEqual(["favicon.ico"]);
    expect(result.issues).toEqual([
      {
        path: "slides/slide-01/index.html",
        message: "slides/slide-01/index.html has missing local assets: favicon.ico",
      },
    ]);
  });

  for (const cssAssetRef of ["/favicon.ico", "../favicon.ico"]) {
    test(`reports a missing favicon authored by linked CSS as ${cssAssetRef}`, async () => {
      await mkdir(join(root, "styles"), { recursive: true });
      await writeFile(join(root, "styles", "deck.css"), `.hero { background: url("${cssAssetRef}"); }`, "utf-8");
      await writeSlide(
        "slide-01",
        '<link rel="stylesheet" href="../../styles/deck.css"><main class="hero">CSS favicon</main>',
      );

      const result = await validatePresentationRenderFit({
        rootDir: root,
        slidePaths: ["slides/slide-01/index.html"],
        browserFactory: cssAuthoredFaviconBrowserFactory(cssAssetRef),
      });

      expect(result.ok).toBe(false);
      expect(result.slides[0]?.missingAssets).toEqual(["favicon.ico"]);
      expect(result.issues).toEqual([
        {
          path: "slides/slide-01/index.html",
          message: "slides/slide-01/index.html has missing local assets: favicon.ico",
        },
      ]);
    });
  }
});

function fakeBrowserFactory() {
  return async () => {
    let currentUrl = "";
    return {
      async newContext() {
        return {
          async newPage() {
            return {
              async goto(url: string) {
                currentUrl = url;
              },
              async evaluate<T>() {
                const isTall = currentUrl.includes("slide-02");
                return {
                  title: isTall ? "slide-02" : "slide-01",
                  scrollWidth: 1280,
                  scrollHeight: isTall ? 1400 : 720,
                } as T;
              },
              async close() {},
            };
          },
          async close() {},
        };
      },
      async close() {},
    };
  };
}

function missingAssetBrowserFactory() {
  return requestedAssetBrowserFactory("../../images/missing.png");
}

function requestedAssetBrowserFactory(relativeAssetUrl: string) {
  return async () => ({
    async newContext() {
      return {
        async newPage() {
          return {
            async goto(url: string) {
              const response = await fetch(new URL(relativeAssetUrl, url));
              if (!response.ok && !relativeAssetUrl.includes("missing")) {
                throw new Error(`expected local asset to load, got ${response.status}`);
              }
            },
            async evaluate<T>() {
              return { title: "slide-01", scrollWidth: 1280, scrollHeight: 720 } as T;
            },
            async close() {},
          };
        },
        async close() {},
      };
    },
    async close() {},
  });
}

function automaticFaviconBrowserFactory() {
  return async () => ({
    async newContext() {
      return {
        async newPage() {
          return {
            async goto(url: string) {
              const pageResponse = await fetch(url);
              if (!pageResponse.ok) {
                throw new Error(`expected slide document to load, got ${pageResponse.status}`);
              }
              await fetch(new URL("/favicon.ico", url));
            },
            async evaluate<T>() {
              return { title: "clean slide", scrollWidth: 1280, scrollHeight: 720 } as T;
            },
            async close() {},
          };
        },
        async close() {},
      };
    },
    async close() {},
  });
}

function cssAuthoredFaviconBrowserFactory(cssAssetRef: string) {
  return async () => ({
    async newContext() {
      return {
        async newPage() {
          return {
            async goto(url: string) {
              const pageResponse = await fetch(url);
              if (!pageResponse.ok) {
                throw new Error(`expected slide document to load, got ${pageResponse.status}`);
              }
              const stylesheetUrl = new URL("../../styles/deck.css", url);
              const stylesheetResponse = await fetch(stylesheetUrl);
              if (!stylesheetResponse.ok) {
                throw new Error(`expected linked stylesheet to load, got ${stylesheetResponse.status}`);
              }
              await fetch(new URL(cssAssetRef, stylesheetUrl));
            },
            async evaluate<T>() {
              return { title: "CSS favicon", scrollWidth: 1280, scrollHeight: 720 } as T;
            },
            async close() {},
          };
        },
        async close() {},
      };
    },
    async close() {},
  });
}

async function writeSlide(slug: string, body: string): Promise<void> {
  const dir = join(root, "slides", slug);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><title>${slug}</title></head><body style="margin:0">${body}</body></html>`,
    "utf-8",
  );
}
