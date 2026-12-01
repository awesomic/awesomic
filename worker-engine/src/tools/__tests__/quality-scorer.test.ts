import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scoreHtml } from "../quality-scorer.ts";

const TEST_DIR = join(tmpdir(), `quality-scorer-tests-${Date.now()}`);
const ORIGINAL_ARTIFACTS_DIR = process.env.ARTIFACTS_DIR;
const ORIGINAL_SOMIC_TASK_CWD = process.env.SOMIC_TASK_CWD;
const ORIGINAL_SPAWN = Bun.spawn;

function emptyValidatorStdout(): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode("[]"));
      controller.close();
    },
  });
}

beforeAll(async () => {
  await mkdir(TEST_DIR, { recursive: true });
  process.env.ARTIFACTS_DIR = TEST_DIR;
  process.env.SOMIC_TASK_CWD = TEST_DIR;
  // Stub html-validate subprocess for all scoreHtml tests. Saves ~200-400ms per
  // call (real `bun x html-validate` cold start). Tests that need real
  // validator output (e.g. "uses async Bun.spawn") override this locally.
  (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((..._args: unknown[]) => ({
    exited: Promise.resolve(0),
    stdout: emptyValidatorStdout(),
  })) as typeof Bun.spawn;
  // Touch every relative `<img src>` referenced by the PERFECT_HTML /
  // NO_VIEWPORT_HTML / IMAGES_WITHOUT_ALT_HTML fixtures so the new
  // broken-image check doesn't flag them as missing. Real runs ship
  // assets via stageStrictReuseAssets; tests fake the same disk layout.
  for (const f of [
    "hero.png",
    "feature1.png",
    "feature2.png",
    "cta.png",
    "img1.png",
    "img2.png",
    "img3.png",
    "img4.png",
  ]) {
    await writeFile(join(TEST_DIR, f), "stub", "utf-8");
  }
});

afterAll(async () => {
  (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ORIGINAL_SPAWN;
  if (ORIGINAL_ARTIFACTS_DIR === undefined) {
    delete process.env.ARTIFACTS_DIR;
  } else {
    process.env.ARTIFACTS_DIR = ORIGINAL_ARTIFACTS_DIR;
  }
  if (ORIGINAL_SOMIC_TASK_CWD === undefined) {
    delete process.env.SOMIC_TASK_CWD;
  } else {
    process.env.SOMIC_TASK_CWD = ORIGINAL_SOMIC_TASK_CWD;
  }
  await rm(TEST_DIR, { recursive: true, force: true });
});

async function writeTestHtml(name: string, content: string): Promise<string> {
  const filePath = join(TEST_DIR, name);
  await writeFile(filePath, content, "utf-8");
  return name;
}

function createMockStdout(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

// ---------------------------------------------------------------------------
// HTML fixtures
// ---------------------------------------------------------------------------

const PERFECT_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Perfect Landing Page</title>
</head>
<body>
  <section class="flex flex-col bg-white px-8 py-16">
    <h1 class="text-4xl font-bold text-gray-900">Welcome to Our Product</h1>
    <p class="text-lg text-gray-600">The best solution for your needs.</p>
    <img src="hero.png" alt="Hero image showing product interface" class="w-full rounded">
  </section>
  <section class="bg-gray-50 px-8 py-12">
    <h2 class="text-2xl font-semibold">Features</h2>
    <img src="feature1.png" alt="Feature one illustration" class="w-64 h-48">
    <img src="feature2.png" alt="Feature two illustration" class="w-64 h-48">
  </section>
  <section class="bg-blue-600 text-white px-8 py-12">
    <h2 class="text-2xl font-semibold">Get Started Today</h2>
    <img src="cta.png" alt="Call to action graphic" class="mx-auto">
  </section>
</body>
</html>`;

const NO_VIEWPORT_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>No Viewport Page</title>
</head>
<body>
  <section class="flex flex-col bg-white px-8 py-16">
    <h1 class="text-4xl font-bold">Heading</h1>
    <img src="img1.png" alt="Image one">
    <img src="img2.png" alt="Image two">
    <img src="img3.png" alt="Image three">
    <img src="img4.png" alt="Image four">
  </section>
  <section class="bg-gray-50 py-12">
    <h2 class="text-2xl">Section Two</h2>
  </section>
  <section class="bg-blue-600 py-12">
    <h2 class="text-2xl">Section Three</h2>
  </section>
</body>
</html>`;

const NO_H1_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>No H1</title>
</head>
<body>
  <section class="flex flex-col bg-white px-8 py-16">
    <h2 class="text-2xl font-bold">Not a H1</h2>
    <img src="img1.png" alt="Image one">
    <img src="img2.png" alt="Image two">
    <img src="img3.png" alt="Image three">
    <img src="img4.png" alt="Image four">
  </section>
  <section class="bg-gray-50 py-12">
    <h2 class="text-2xl">Section Two</h2>
  </section>
  <section class="bg-blue-600 py-12">
    <h2 class="text-2xl">Section Three</h2>
  </section>
</body>
</html>`;

const MULTIPLE_H1_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Multiple H1s</title>
</head>
<body>
  <section class="flex flex-col bg-white px-8 py-16">
    <h1 class="text-4xl font-bold">First Heading</h1>
    <h1 class="text-4xl font-bold">Second Heading</h1>
    <h1 class="text-4xl font-bold">Third Heading</h1>
    <img src="img1.png" alt="Image one">
    <img src="img2.png" alt="Image two">
    <img src="img3.png" alt="Image three">
    <img src="img4.png" alt="Image four">
  </section>
  <section class="bg-gray-50 py-12">
    <h2 class="text-2xl">Section Two</h2>
  </section>
  <section class="bg-blue-600 py-12">
    <h2 class="text-2xl">Section Three</h2>
  </section>
</body>
</html>`;

const IMAGES_WITHOUT_ALT_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Images Without Alt</title>
</head>
<body>
  <section class="flex flex-col bg-white px-8 py-16">
    <h1 class="text-4xl font-bold">Heading</h1>
    <img src="img1.png">
    <img src="img2.png">
  </section>
  <section class="bg-gray-50 py-12">
    <h2 class="text-2xl">Section Two</h2>
  </section>
  <section class="bg-blue-600 py-12">
    <h2 class="text-2xl">Section Three</h2>
  </section>
</body>
</html>`;

const NO_IMAGES_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>No Images</title>
</head>
<body>
  <section class="flex flex-col bg-white px-8 py-16">
    <h1 class="text-4xl font-bold">Heading</h1>
    <p class="text-lg text-gray-600">Content with no images at all.</p>
  </section>
  <section class="bg-gray-50 py-12">
    <h2 class="text-2xl">Section Two</h2>
  </section>
  <section class="bg-blue-600 py-12">
    <h2 class="text-2xl">Section Three</h2>
  </section>
</body>
</html>`;

const NO_SECTIONS_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>No Sections</title>
</head>
<body>
  <div class="flex flex-col bg-white px-8 py-16">
    <h1 class="text-4xl font-bold">Heading</h1>
    <img src="img1.png" alt="Image one">
    <img src="img2.png" alt="Image two">
    <img src="img3.png" alt="Image three">
    <img src="img4.png" alt="Image four">
  </div>
</body>
</html>`;

const NO_TAILWIND_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>No Tailwind</title>
  <style>
    body { margin: 0; font-family: sans-serif; }
    .hero { padding: 64px 32px; background: white; }
    .features { padding: 48px 32px; background: #f9fafb; }
    .cta { padding: 48px 32px; background: #2563eb; color: white; }
  </style>
</head>
<body>
  <section class="hero">
    <h1>Heading</h1>
    <img src="img1.png" alt="Image one">
    <img src="img2.png" alt="Image two">
    <img src="img3.png" alt="Image three">
    <img src="img4.png" alt="Image four">
  </section>
  <section class="features">
    <h2>Section Two</h2>
  </section>
  <section class="cta">
    <h2>Section Three</h2>
  </section>
</body>
</html>`;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("scoreHtml", () => {
  describe("perfect HTML", () => {
    test("returns high overall score (>=70 ignoring html_valid)", async () => {
      const filePath = await writeTestHtml("perfect.html", PERFECT_HTML);
      const result = await scoreHtml(filePath);

      // Non-validator points: responsive(10) + tailwind(10) + images(20) + sections(10) + a11y(20) = 70
      const nonValidatorScore =
        (result.has_responsive_meta ? 10 : 0) +
        (result.has_tailwind ? 10 : 0) +
        Math.min(20, result.image_count * 5) +
        (result.section_count >= 3 ? 10 : result.section_count >= 1 ? 5 : 0) +
        Math.round((result.a11y_score / 100) * 20);

      expect(nonValidatorScore).toBeGreaterThanOrEqual(70);
      expect(result.overall).toBeGreaterThanOrEqual(70);
    });

    test("detects all structural attributes correctly", async () => {
      const filePath = await writeTestHtml("perfect2.html", PERFECT_HTML);
      const result = await scoreHtml(filePath);

      expect(result.has_responsive_meta).toBe(true);
      expect(result.has_tailwind).toBe(true);
      expect(result.image_count).toBe(4);
      expect(result.section_count).toBe(3);
      expect(result.a11y_score).toBe(100);
      expect(result.issues.filter((i) => !i.startsWith("html-validate"))).toHaveLength(0);
    });
  });

  describe("missing viewport meta", () => {
    test("has_responsive_meta is false", async () => {
      const filePath = await writeTestHtml("no-viewport.html", NO_VIEWPORT_HTML);
      const result = await scoreHtml(filePath);

      expect(result.has_responsive_meta).toBe(false);
    });

    test("loses 10 pts compared to equivalent page with viewport", async () => {
      const withViewport = await writeTestHtml("with-viewport.html", PERFECT_HTML);
      const withoutViewport = await writeTestHtml("without-viewport.html", NO_VIEWPORT_HTML);

      const scoreWith = await scoreHtml(withViewport);
      const scoreWithout = await scoreHtml(withoutViewport);

      // Both should have same html_valid status (same validator), so diff should be exactly 10
      const diff = scoreWith.overall - scoreWithout.overall;
      expect(diff).toBe(10);
    });

    test("issues includes viewport warning", async () => {
      const filePath = await writeTestHtml("no-viewport2.html", NO_VIEWPORT_HTML);
      const result = await scoreHtml(filePath);

      expect(result.issues.some((i) => i.includes("viewport"))).toBe(true);
    });
  });

  describe("missing h1", () => {
    test("a11y_score loses 30 pts", async () => {
      const filePath = await writeTestHtml("no-h1.html", NO_H1_HTML);
      const result = await scoreHtml(filePath);

      // lang is present, no missing alts, so only the h1 deduction applies
      expect(result.a11y_score).toBe(70);
    });

    test("issues mentions missing h1", async () => {
      const filePath = await writeTestHtml("no-h1-2.html", NO_H1_HTML);
      const result = await scoreHtml(filePath);

      expect(result.issues.some((i) => i.includes("h1") && i.includes("lacks"))).toBe(true);
    });
  });

  describe("multiple h1s", () => {
    test("a11y_score loses 10 pts", async () => {
      const filePath = await writeTestHtml("multi-h1.html", MULTIPLE_H1_HTML);
      const result = await scoreHtml(filePath);

      // lang present, no missing alts — only multiple h1 deduction
      expect(result.a11y_score).toBe(90);
    });

    test("issues mentions multiple h1 headings", async () => {
      const filePath = await writeTestHtml("multi-h1-2.html", MULTIPLE_H1_HTML);
      const result = await scoreHtml(filePath);

      expect(result.issues.some((i) => i.includes("Multiple") && i.includes("h1"))).toBe(true);
    });
  });

  describe("images without alt attributes", () => {
    test("a11y_score loses 20 pts for 2 missing alts", async () => {
      const filePath = await writeTestHtml("no-alt.html", IMAGES_WITHOUT_ALT_HTML);
      const result = await scoreHtml(filePath);

      // lang present, single h1 — only 2 missing alts (2 * 10 = 20 deduction)
      expect(result.a11y_score).toBe(80);
    });

    test("image_count reflects actual img tags", async () => {
      const filePath = await writeTestHtml("no-alt-2.html", IMAGES_WITHOUT_ALT_HTML);
      const result = await scoreHtml(filePath);

      expect(result.image_count).toBe(2);
    });

    test("issues mentions images missing alt", async () => {
      const filePath = await writeTestHtml("no-alt-3.html", IMAGES_WITHOUT_ALT_HTML);
      const result = await scoreHtml(filePath);

      expect(result.issues.some((i) => i.includes("alt"))).toBe(true);
    });
  });

  describe("no images", () => {
    test("image_count is 0", async () => {
      const filePath = await writeTestHtml("no-images.html", NO_IMAGES_HTML);
      const result = await scoreHtml(filePath);

      expect(result.image_count).toBe(0);
    });

    test("loses all 20 image pts", async () => {
      const filePath = await writeTestHtml("no-images-2.html", NO_IMAGES_HTML);
      const result = await scoreHtml(filePath);

      // image pts = min(20, 0 * 5) = 0
      const imagePts = Math.min(20, result.image_count * 5);
      expect(imagePts).toBe(0);
    });

    test("issues mentions no images", async () => {
      const filePath = await writeTestHtml("no-images-3.html", NO_IMAGES_HTML);
      const result = await scoreHtml(filePath);

      expect(result.issues.some((i) => i.includes("No images"))).toBe(true);
    });
  });

  describe("broken_image_srcs — relative path verification", () => {
    test("relative <img src> that resolves: not flagged", async () => {
      // Stage logo next to the html file
      const stagedAt = join(TEST_DIR, "reference", "assets");
      await mkdir(stagedAt, { recursive: true });
      await Bun.write(join(stagedAt, "logo.png"), "PNG");

      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>x</title></head>
        <body><img src="reference/assets/logo.png" alt="brand"></body></html>`;
      const filePath = await writeTestHtml("broken-1.html", html);
      const result = await scoreHtml(filePath);

      expect(result.broken_image_srcs).toEqual([]);
    });

    test("relative <img src> with NO file on disk: flagged", async () => {
      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>x</title></head>
        <body><img src="reference/assets/missing.png" alt="brand"></body></html>`;
      const filePath = await writeTestHtml("broken-2.html", html);
      const result = await scoreHtml(filePath);

      expect(result.broken_image_srcs).toContain("reference/assets/missing.png");
      expect(result.issues.some((i) => i.includes("do not exist on disk"))).toBe(true);
    });

    test("absolute http(s) URLs are NOT verified (no network)", async () => {
      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>x</title></head>
        <body><img src="https://example.com/photo.jpg" alt="x"><img src="//cdn.example.com/x.png" alt="y"></body></html>`;
      const filePath = await writeTestHtml("broken-3.html", html);
      const result = await scoreHtml(filePath);

      expect(result.broken_image_srcs).toEqual([]);
    });

    test("data: URIs and inline svg are skipped", async () => {
      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>x</title></head>
        <body><img src="data:image/svg+xml;base64,PHN2Zy8+" alt="dot"></body></html>`;
      const filePath = await writeTestHtml("broken-4.html", html);
      const result = await scoreHtml(filePath);

      expect(result.broken_image_srcs).toEqual([]);
    });

    test("walks up one level (run-dir staging — what stageStrictReuseAssets writes)", async () => {
      // HTML lives at TEST_DIR/sub/index.html, asset at TEST_DIR/reference/assets/logo.png
      const sub = join(TEST_DIR, "broken-5-dir");
      await mkdir(sub, { recursive: true });
      const stagedAt = join(TEST_DIR, "reference", "assets");
      await mkdir(stagedAt, { recursive: true });
      await Bun.write(join(stagedAt, "logo.png"), "PNG");
      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>x</title></head>
        <body><img src="reference/assets/logo.png" alt="brand"></body></html>`;
      const htmlPath = join(sub, "index.html");
      await Bun.write(htmlPath, html);
      const result = await scoreHtml("broken-5-dir/index.html");

      expect(result.broken_image_srcs).toEqual([]);
    });
  });

  describe("placeholder_image_srcs — third-party random/stock services", () => {
    test("picsum.photos detected as placeholder", async () => {
      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>x</title></head>
        <body><img src="https://picsum.photos/seed/calvin/600" alt="kid"></body></html>`;
      const filePath = await writeTestHtml("placeholder-1.html", html);
      const result = await scoreHtml(filePath);

      expect(result.placeholder_image_srcs).toContain("https://picsum.photos/seed/calvin/600");
      expect(result.issues.some((i) => i.includes("placeholder services"))).toBe(true);
    });

    test("unsplash subdomain detected as placeholder", async () => {
      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>x</title></head>
        <body><img src="https://images.unsplash.com/photo-1581594" alt="hero"></body></html>`;
      const filePath = await writeTestHtml("placeholder-2.html", html);
      const result = await scoreHtml(filePath);

      expect(result.placeholder_image_srcs.length).toBe(1);
    });

    test("placehold.co + via.placeholder detected", async () => {
      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>x</title></head>
        <body>
          <img src="https://placehold.co/600x400" alt="a">
          <img src="https://via.placeholder.com/400" alt="b">
        </body></html>`;
      const filePath = await writeTestHtml("placeholder-3.html", html);
      const result = await scoreHtml(filePath);

      expect(result.placeholder_image_srcs.length).toBe(2);
    });

    test("loremflickr.com / fillmurray.com / placebear.com / dummyimage.com all detected", async () => {
      // PR #332 informational #2: PLACEHOLDER_IMAGE_HOSTS comment promises
      // a matching test for every host. Cover the four that lacked one so
      // future authors know the gate works end-to-end.
      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>x</title></head>
        <body>
          <img src="https://loremflickr.com/640/480" alt="a">
          <img src="https://www.fillmurray.com/200/300" alt="b">
          <img src="https://placebear.com/300/300" alt="c">
          <img src="https://dummyimage.com/600x400/000/fff" alt="d">
        </body></html>`;
      const filePath = await writeTestHtml("placeholder-untested-hosts.html", html);
      const result = await scoreHtml(filePath);

      expect(result.placeholder_image_srcs.length).toBe(4);
      expect(result.placeholder_image_srcs).toContain("https://loremflickr.com/640/480");
      expect(result.placeholder_image_srcs).toContain("https://www.fillmurray.com/200/300");
      expect(result.placeholder_image_srcs).toContain("https://placebear.com/300/300");
      expect(result.placeholder_image_srcs).toContain("https://dummyimage.com/600x400/000/fff");
    });

    test("legitimate brand CDN URL is NOT flagged", async () => {
      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>x</title></head>
        <body><img src="https://cdn.brand-site.example/logo.svg" alt="brand"></body></html>`;
      const filePath = await writeTestHtml("placeholder-4.html", html);
      const result = await scoreHtml(filePath);

      expect(result.placeholder_image_srcs).toEqual([]);
    });

    test("staged relative path is NOT flagged as placeholder", async () => {
      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>x</title></head>
        <body><img src="reference/assets/logo.png" alt="brand"></body></html>`;
      const filePath = await writeTestHtml("placeholder-5.html", html);
      const result = await scoreHtml(filePath);

      expect(result.placeholder_image_srcs).toEqual([]);
    });

    test("placeholder URL drags overall score down (-15 per occurrence)", async () => {
      const html = `<!DOCTYPE html><html lang="en"><head>
          <meta charset="utf-8"><meta name="viewport" content="width=device-width">
          <title>x</title><style>body{color:red}</style></head>
        <body>
          <section><h1>hi</h1></section><section>a</section><section>b</section><section>c</section>
          <img src="reference/assets/logo.png" alt="real">
          <img src="reference/assets/hero.png" alt="real2">
          <img src="reference/assets/feature1.png" alt="real3">
          <img src="https://picsum.photos/600" alt="placeholder">
        </body></html>`;
      // Stage all referenced asset paths so broken_image penalty doesn't
      // muddy the comparison — we want the picsum URL alone to drive the
      // score delta.
      const stagedAt = join(TEST_DIR, "reference", "assets");
      await mkdir(stagedAt, { recursive: true });
      for (const name of ["logo.png", "hero.png", "feature1.png"]) {
        await Bun.write(join(stagedAt, name), "PNG");
      }
      const filePath = await writeTestHtml("placeholder-score.html", html);
      const result = await scoreHtml(filePath);

      expect(result.placeholder_image_srcs).toEqual(["https://picsum.photos/600"]);
      // Without the picsum URL the page would score 100 (full marks). With it,
      // -15 from the placeholder penalty.
      expect(result.overall).toBeLessThanOrEqual(85);
    });
  });

  describe("no sections", () => {
    test("section_count is 0", async () => {
      const filePath = await writeTestHtml("no-sections.html", NO_SECTIONS_HTML);
      const result = await scoreHtml(filePath);

      expect(result.section_count).toBe(0);
    });

    test("loses all section pts", async () => {
      const withSections = await writeTestHtml("with-sections.html", PERFECT_HTML);
      const withoutSections = await writeTestHtml("without-sections.html", NO_SECTIONS_HTML);

      const scoreWith = await scoreHtml(withSections);
      const scoreWithout = await scoreHtml(withoutSections);

      // section pts: >=3 → 10, 0 → 0; diff should be exactly 10
      const diff = scoreWith.overall - scoreWithout.overall;
      expect(diff).toBe(10);
    });

    test("issues mentions no section elements", async () => {
      const filePath = await writeTestHtml("no-sections-2.html", NO_SECTIONS_HTML);
      const result = await scoreHtml(filePath);

      expect(result.issues.some((i) => i.includes("section") && i.includes("semantic"))).toBe(true);
    });
  });

  describe("no Tailwind classes", () => {
    test("has_tailwind is false", async () => {
      const filePath = await writeTestHtml("no-tailwind.html", NO_TAILWIND_HTML);
      const result = await scoreHtml(filePath);

      expect(result.has_tailwind).toBe(false);
    });

    test("has_styling is still true (custom CSS counts as styling)", async () => {
      const filePath = await writeTestHtml("no-tailwind-styled.html", NO_TAILWIND_HTML);
      const result = await scoreHtml(filePath);

      // NO_TAILWIND_HTML uses <style> block — has_styling = true, has_tailwind = false
      expect(result.has_styling).toBe(true);
      expect(result.has_tailwind).toBe(false);
    });

    test("no styling at all loses 10 styling pts", async () => {
      // Strip only <style> block — keep class attributes, sections, etc.
      const noStyleHtml = NO_TAILWIND_HTML.replace(/<style>[\s\S]*?<\/style>/, "");
      const filePath = await writeTestHtml("no-styling.html", noStyleHtml);
      const result = await scoreHtml(filePath);

      // Without Tailwind AND without <style> → has_styling = false → 0 styling pts
      expect(result.has_tailwind).toBe(false);
      expect(result.has_styling).toBe(false);

      // Compare styling component directly (overall diff includes html_valid change)
      const withStyle = await writeTestHtml("with-custom-style.html", NO_TAILWIND_HTML);
      const styledResult = await scoreHtml(withStyle);
      const stylingPtsWith = styledResult.has_styling ? 10 : 0;
      const stylingPtsWithout = result.has_styling ? 10 : 0;
      expect(stylingPtsWith - stylingPtsWithout).toBe(10);
    });
  });

  describe("non-existent file", () => {
    test("throws or rejects for missing file", async () => {
      const missingPath = "does-not-exist.html";

      await expect(scoreHtml(missingPath)).rejects.toThrow();
    });
  });

  describe("file path restrictions", () => {
    test("rejects files outside allowed artifact roots", async () => {
      const outsidePath = join(tmpdir(), `quality-scorer-outside-${Date.now()}.html`);
      await writeFile(outsidePath, PERFECT_HTML, "utf-8");

      try {
        await expect(scoreHtml(outsidePath)).rejects.toThrow("outside your task workspace");
      } finally {
        await rm(outsidePath, { force: true });
      }
    });

    test("does not accept legacy artifact env roots outside SOMIC_TASK_CWD", async () => {
      const legacyRoot = join(tmpdir(), `quality-scorer-legacy-root-${Date.now()}`);
      const legacyPath = join(legacyRoot, "legacy.html");
      const previousArtifactsDir = process.env.ARTIFACTS_DIR;
      process.env.ARTIFACTS_DIR = legacyRoot;
      await mkdir(legacyRoot, { recursive: true });
      await writeFile(legacyPath, PERFECT_HTML, "utf-8");

      try {
        await expect(scoreHtml(legacyPath)).rejects.toThrow("outside your task workspace");
      } finally {
        if (previousArtifactsDir === undefined) {
          delete process.env.ARTIFACTS_DIR;
        } else {
          process.env.ARTIFACTS_DIR = previousArtifactsDir;
        }
        await rm(legacyRoot, { recursive: true, force: true });
      }
    });

    test("rejects non-regular files", async () => {
      const dirPath = join(TEST_DIR, "not-a-regular-file");
      await mkdir(dirPath, { recursive: true });

      await expect(scoreHtml("not-a-regular-file")).rejects.toThrow("regular file");
    });
  });

  describe("html-validate execution", () => {
    test("uses async Bun.spawn and does not call Bun.spawnSync", async () => {
      const filePath = await writeTestHtml("async-validator.html", PERFECT_HTML);
      const originalSpawn = Bun.spawn;
      const originalSpawnSync = Bun.spawnSync;
      let spawnCalled = false;

      const fakeValidatorOutput = JSON.stringify([
        {
          messages: [
            {
              severity: 2,
              message: "Mock validator error",
              line: 12,
            },
          ],
        },
      ]);

      (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((..._args: unknown[]) => {
        spawnCalled = true;
        return {
          exited: Promise.resolve(1),
          stdout: createMockStdout(fakeValidatorOutput),
        };
      }) as typeof Bun.spawn;

      (Bun as unknown as { spawnSync: typeof Bun.spawnSync }).spawnSync = ((..._args: unknown[]) => {
        throw new Error("spawnSync should not be called");
      }) as typeof Bun.spawnSync;

      try {
        const result = await scoreHtml(filePath);
        expect(spawnCalled).toBe(true);
        expect(result.html_valid).toBe(false);
        expect(result.issues.some((issue) => issue.includes("Mock validator error"))).toBe(true);
      } finally {
        (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = originalSpawn;
        (Bun as unknown as { spawnSync: typeof Bun.spawnSync }).spawnSync = originalSpawnSync;
      }
    });
  });

  describe("scoring formula", () => {
    test("image pts capped at 20 regardless of image count", async () => {
      // PERFECT_HTML has 4 images → 4*5 = 20 (capped)
      const filePath = await writeTestHtml("image-cap.html", PERFECT_HTML);
      const result = await scoreHtml(filePath);

      const imagePts = Math.min(20, result.image_count * 5);
      expect(imagePts).toBe(20);
      expect(result.image_count).toBeGreaterThanOrEqual(4);
    });

    test("section pts: 1 section earns 5 pts", async () => {
      // One section only
      const oneSection = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>One Section</title>
</head>
<body>
  <section class="flex flex-col bg-white px-8">
    <h1 class="text-4xl font-bold">Heading</h1>
    <img src="img1.png" alt="one">
    <img src="img2.png" alt="two">
    <img src="img3.png" alt="three">
    <img src="img4.png" alt="four">
  </section>
</body>
</html>`;
      const filePath = await writeTestHtml("one-section.html", oneSection);
      const result = await scoreHtml(filePath);

      expect(result.section_count).toBe(1);
      // section_count >= 1 but < 3 → 5 pts
      // Compare: three-section version gives 10 pts, so diff = 5
      const withThreeSections = await writeTestHtml("three-sections.html", PERFECT_HTML);
      const scoreThree = await scoreHtml(withThreeSections);
      const scoreOne = result;

      const diff = scoreThree.overall - scoreOne.overall;
      expect(diff).toBe(5);
    });

    test("overall score is sum of component scores", async () => {
      const filePath = await writeTestHtml("formula-check.html", PERFECT_HTML);
      const result = await scoreHtml(filePath);

      const htmlValidPts = result.html_valid ? 30 : 0;
      const responsivePts = result.has_responsive_meta ? 10 : 0;
      const tailwindPts = result.has_tailwind ? 10 : 0;
      const imagePts = Math.min(20, result.image_count * 5);
      const sectionPts = result.section_count >= 3 ? 10 : result.section_count >= 1 ? 5 : 0;
      const a11yPts = Math.round((result.a11y_score / 100) * 20);

      const expected = htmlValidPts + responsivePts + tailwindPts + imagePts + sectionPts + a11yPts;
      expect(result.overall).toBe(expected);
    });
  });

  describe("a11y: lang attribute", () => {
    test("missing lang attribute deducts 10 from a11y_score", async () => {
      const noLangHtml = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>No Lang</title>
</head>
<body>
  <section class="flex bg-white px-8">
    <h1 class="text-4xl">Heading</h1>
    <img src="img1.png" alt="one">
  </section>
</body>
</html>`;
      const filePath = await writeTestHtml("no-lang.html", noLangHtml);
      const result = await scoreHtml(filePath);

      // Only deduction is missing lang (-10)
      expect(result.a11y_score).toBe(90);
      expect(result.issues.some((i) => i.includes("lang"))).toBe(true);
    });
  });

  describe("a11y: form inputs without labels", () => {
    test("inputs without labels deduct 20 from a11y_score", async () => {
      const formNoLabels = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Form No Labels</title>
</head>
<body>
  <section class="flex bg-white px-8">
    <h1 class="text-4xl">Sign Up</h1>
    <input type="text" placeholder="Name">
    <input type="email" placeholder="Email">
  </section>
</body>
</html>`;
      const filePath = await writeTestHtml("form-no-labels.html", formNoLabels);
      const result = await scoreHtml(filePath);

      // lang present, single h1, no imgs missing alt, inputs without labels (-20)
      expect(result.a11y_score).toBe(80);
      expect(result.issues.some((i) => i.includes("label"))).toBe(true);
    });
  });
});
