/**
 * Renderer-level integration test for pptx-screens (read-only PPTX).
 *
 * We mock Playwright at the
 * module boundary so `bun test` doesn't need a real Chromium binary; we mock
 * the sidecar HTTP client so `bun test` doesn't need the Python container.
 *
 * Core invariant: read-only means every output slide is a single full-bleed
 * image. This holds for HTML runs AND native (slide.json) runs. There is no
 * "preserve structure with locks" path — locks are advisory in PowerPoint /
 * Keynote / Google Slides and don't actually prevent editing.
 */

import { afterEach, beforeAll, describe, expect, it, mock } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const PPTX_MAGIC = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14]); // "PK\x03\x04\x14"

// PNG bytes the stub Playwright "screenshots" — just need a recognizable
// payload we can assert was forwarded to the sidecar verbatim. 8-byte PNG
// header + IHDR-shaped tail keeps it identifiable in base64.
const STUB_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef]);
const STUB_PNG_B64 = Buffer.from(STUB_PNG).toString("base64");

// Capture the spec the renderer hands to the sidecar so we can assert on it.
let lastSpec: { slides?: { elements?: { type: string; src?: string }[] }[]; lockShapes?: boolean } | null = null;
let renderPptxImpl = async () => PPTX_MAGIC;
mock.module("../../pptx-sidecar-client.ts", () => {
  class PptxSidecarUnavailable extends Error {
    readonly code = "pptx_sidecar_unavailable" as const;
  }
  class PptxRenderError extends Error {
    readonly code = "pptx_render_failed" as const;
  }
  return {
    PptxSidecarUnavailable,
    PptxRenderError,
    renderPptx: async (req: { slides: unknown[]; lockShapes?: boolean }) => {
      lastSpec = req as typeof lastSpec;
      return renderPptxImpl();
    },
    pingSidecar: async () => true,
  };
});

// Stub Playwright: the renderer calls `chromium.launch().newContext().newPage()`
// and on the page calls setContent / evaluate / screenshot / close. Track
// page count so we can assert one screenshot per slide.
let pagesScreenshotted = 0;
let chromiumLaunches = 0;
mock.module("playwright-core", () => {
  const stubPage = {
    setContent: async () => undefined,
    evaluate: async () => undefined,
    screenshot: async () => {
      pagesScreenshotted += 1;
      return Buffer.from(STUB_PNG);
    },
    close: async () => undefined,
  };
  const stubContext = {
    newPage: async () => stubPage,
    close: async () => undefined,
    // The confined-context egress guard registers these on every network-loading slide.
    route: async () => undefined,
    routeWebSocket: async () => undefined,
    addInitScript: async () => undefined,
    on: () => undefined,
    once: () => undefined,
  };
  return {
    chromium: {
      launch: async () => {
        chromiumLaunches += 1;
        return {
          newContext: async () => stubContext,
          close: async () => undefined,
        };
      },
    },
  };
});

const { pptxScreensRenderer, PptxRequiresPresentationError, PptxJobTimeoutError } = await import("../pptx-screens.ts");

const tempDirs: string[] = [];

beforeAll(() => {
  expect(pptxScreensRenderer.format).toBe("pptx_screens");
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
  renderPptxImpl = async () => PPTX_MAGIC;
  lastSpec = null;
  pagesScreenshotted = 0;
  chromiumLaunches = 0;
});

function tempArtifactRoot(): string {
  const root = mkdtempSync(resolve(tmpdir(), "export-pptx-screens-test-"));
  tempDirs.push(root);
  return root;
}

function writeSlide(root: string, phase: string): void {
  const dir = join(root, phase);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><html><body>slide</body></html>");
}

/** Write a `slide.json` (no `index.html`) to mark a phase as native PPTX. */
function writeNativeSlide(root: string, phase: string, spec: object): void {
  const dir = join(root, phase);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "slide.json"), JSON.stringify(spec));
}

function buildInput(artifactRoot: string, selectedPhases: string[] = []) {
  return {
    runId: "00000000-0000-0000-0000-000000000000",
    artifactRoot,
    projectName: "deck",
    options: {},
    signal: new AbortController().signal,
    selectedPhases,
    runContext: { brief: null, role: "presentations", parentRunId: null, revisionFeedback: null },
  };
}

/** Sidecar payload invariant for read-only output. */
function expectFullBleedImageOnly(spec: typeof lastSpec): void {
  expect(spec).not.toBeNull();
  // No lockShapes — true read-only is one image per slide, not advisory locks.
  expect(spec?.lockShapes).toBeUndefined();
  for (const slide of spec?.slides ?? []) {
    expect(slide.elements?.length).toBe(1);
    const el = slide.elements?.[0];
    expect(el?.type).toBe("image");
    expect(el?.src).toBe(`data:image/png;base64,${STUB_PNG_B64}`);
  }
}

describe("pptx-screens renderer", () => {
  it("renders an HTML presentation deck and writes pptx-screens.pptx", async () => {
    const root = tempArtifactRoot();
    writeSlide(root, "ui_design_presentations_p_slide_01");
    writeSlide(root, "ui_design_presentations_p_slide_02");

    const result = await pptxScreensRenderer.render(buildInput(root));
    expect(result.contentType).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    expect(result.filename).toBe("deck.pptx");
    expect(result.metadata?.kind).toBe("presentation");
    expect(result.metadata?.slide_count).toBe(2);
    expect(result.metadata?.format).toBe("screens");
    expect(result.filePath.endsWith("pptx-screens.pptx")).toBe(true);

    const written = readFileSync(result.filePath);
    expect(written.slice(0, 4).toString("hex")).toBe("504b0304"); // PK zip magic
  });

  it("HTML run: forwards exactly one full-bleed image element per slide to the sidecar", async () => {
    const root = tempArtifactRoot();
    writeSlide(root, "ui_design_presentations_p_slide_01");
    writeSlide(root, "ui_design_presentations_p_slide_02");
    writeSlide(root, "ui_design_presentations_p_slide_03");

    await pptxScreensRenderer.render(buildInput(root));

    expect(pagesScreenshotted).toBe(3);
    expect(lastSpec?.slides?.length).toBe(3);
    expectFullBleedImageOnly(lastSpec);
  });

  it("throws PptxRequiresPresentationError for landing_page", async () => {
    const root = tempArtifactRoot();
    writeSlide(root, "ui_design");
    await expect(pptxScreensRenderer.render(buildInput(root))).rejects.toBeInstanceOf(PptxRequiresPresentationError);
  });

  it("throws PptxRequiresPresentationError for multi-page site", async () => {
    const root = tempArtifactRoot();
    writeSlide(root, "ui_design_p_index");
    writeSlide(root, "ui_design_p_pricing");
    await expect(pptxScreensRenderer.render(buildInput(root))).rejects.toBeInstanceOf(PptxRequiresPresentationError);
  });

  it("throws NoHtmlArtifactError when scan returns null (route maps to 422)", async () => {
    // Empty artifact dir — scan can't classify it. Renderer must throw the
    // typed error so the route returns NO_HTML_ARTIFACT (422), not a raw 500.
    // `materializeSlideSpecsAsHtml` runs first but is a no-op when there's
    // no slide.json, so this case still falls into the throw branch.
    const root = tempArtifactRoot();
    const { NoHtmlArtifactError } = await import("../../scan.ts");
    await expect(pptxScreensRenderer.render(buildInput(root))).rejects.toBeInstanceOf(NoHtmlArtifactError);
  });

  // -----------------------------------------------------------------------
  // Native-PPTX path: slide.json present → materialize as HTML, screenshot
  // each, embed as full-bleed image. Output is identical-shape to HTML run:
  // one image per slide, NO lockShapes, NO original SlideSpec elements.
  // These tests must run BEFORE the timeout test below — that test re-mocks
  // playwright-core which would otherwise replace our counter-tracking stub.
  // -----------------------------------------------------------------------

  it("native PPTX run: materializes slide.json → HTML and produces image-only output (true read-only)", async () => {
    const root = tempArtifactRoot();
    const slide1 = {
      width: 1920,
      height: 1080,
      backgroundColor: "#0A0A0F",
      elements: [
        { type: "text", x: 100, y: 200, width: 1700, height: 200, content: "Slide 1", fontSize: 96 },
        { type: "rect", x: 0, y: 1020, width: 1920, height: 60, fillColor: "#3B82F6" },
      ],
    };
    const slide2 = {
      width: 1920,
      height: 1080,
      elements: [{ type: "text", x: 50, y: 50, width: 800, height: 100, content: "Slide 2", fontSize: 64 }],
    };
    writeNativeSlide(root, "ui_design_presentations_p_slide_01", slide1);
    writeNativeSlide(root, "ui_design_presentations_p_slide_02", slide2);

    const result = await pptxScreensRenderer.render(
      buildInput(root, ["ui_design_presentations_p_slide_01", "ui_design_presentations_p_slide_02"]),
    );

    // Materialization wrote sibling index.html files (idempotent for any
    // future pdf/zip/standalone export over the same run).
    expect(existsSync(join(root, "ui_design_presentations_p_slide_01", "index.html"))).toBe(true);
    expect(existsSync(join(root, "ui_design_presentations_p_slide_02", "index.html"))).toBe(true);

    // Chromium WAS launched and a screenshot was taken per slide — the
    // native path no longer bypasses screenshots.
    expect(chromiumLaunches).toBe(1);
    expect(pagesScreenshotted).toBe(2);

    // Sidecar receives image-only spec, no lockShapes, no original SlideSpec
    // elements (text / rect were rasterized, not preserved as shapes).
    expectFullBleedImageOnly(lastSpec);
    expect(lastSpec?.slides?.length).toBe(2);

    // Output looks like a real PPTX file.
    expect(result.metadata?.kind).toBe("presentation");
    expect(result.metadata?.format).toBe("screens");
    expect(result.metadata?.slide_count).toBe(2);
    expect(result.filePath.endsWith("pptx-screens.pptx")).toBe(true);
    const written = readFileSync(result.filePath);
    expect(written.slice(0, 4).toString("hex")).toBe("504b0304");
  });

  it("native PPTX run with pre-existing index.html: still produces image-only output", async () => {
    // Defensive: a previous PDF export materializes index.html siblings, so
    // the screenshot path must run regardless of native vs HTML mix.
    const root = tempArtifactRoot();
    const slideSpec = {
      width: 1920,
      height: 1080,
      elements: [{ type: "text", x: 0, y: 0, width: 1920, height: 200, content: "Hi", fontSize: 96 }],
    };
    writeNativeSlide(root, "ui_design_presentations_p_slide_01", slideSpec);
    // Pre-existing materialized HTML sibling (e.g. from a prior PDF export).
    writeFileSync(
      join(root, "ui_design_presentations_p_slide_01", "index.html"),
      "<html><body>materialized</body></html>",
    );

    await pptxScreensRenderer.render(buildInput(root, ["ui_design_presentations_p_slide_01"]));

    expect(chromiumLaunches).toBe(1);
    expect(pagesScreenshotted).toBe(1);
    expectFullBleedImageOnly(lastSpec);
    // Original SlideSpec text element was NOT preserved — rasterized to bitmap.
    expect(lastSpec?.slides?.[0]?.elements?.[0]?.type).toBe("image");
  });

  it("fails closed with PptxJobTimeoutError when the total-job deadline trips mid-deck", async () => {
    const root = tempArtifactRoot();
    writeSlide(root, "ui_design_presentations_p_slide_01");
    writeSlide(root, "ui_design_presentations_p_slide_02");
    writeSlide(root, "ui_design_presentations_p_slide_03");

    // Drive the test deterministically: the first screenshot succeeds, then
    // synchronously aborts the caller signal — so when the loop checks the
    // signal before slide 2 it sees aborted and the renderer must throw.
    const ctrl = new AbortController();
    let calls = 0;
    mock.module("playwright-core", () => {
      const stubPage = {
        setContent: async () => undefined,
        evaluate: async () => undefined,
        screenshot: async () => {
          calls += 1;
          if (calls === 1) {
            ctrl.abort(); // simulate deadline fire after slide 1
          }
          return Buffer.from(STUB_PNG);
        },
        close: async () => undefined,
      };
      return {
        chromium: {
          launch: async () => ({
            newContext: async () => ({
              newPage: async () => stubPage,
              close: async () => undefined,
              route: async () => undefined,
              routeWebSocket: async () => undefined,
              addInitScript: async () => undefined,
              on: () => undefined,
              once: () => undefined,
            }),
            close: async () => undefined,
          }),
        },
      };
    });

    const { pptxScreensRenderer: r } = await import("../pptx-screens.ts");
    const input = buildInput(root);
    (input as { signal: AbortSignal }).signal = ctrl.signal;

    let caught: unknown = null;
    try {
      await r.render(input);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PptxJobTimeoutError);
    expect((caught as InstanceType<typeof PptxJobTimeoutError>).code).toBe("pptx_job_timeout");
    // Renderer must NOT have called the sidecar — partial decks must never
    // reach the cache as `done`.
    expect(lastSpec).toBeNull();
  });

  it("propagates sidecar errors unchanged (route handles HTTP mapping)", async () => {
    const root = tempArtifactRoot();
    writeSlide(root, "ui_design_presentations_p_slide_01");
    renderPptxImpl = async () => {
      const { PptxSidecarUnavailable } = await import("../../pptx-sidecar-client.ts");
      throw new PptxSidecarUnavailable("offline");
    };

    let caught: unknown = null;
    try {
      await pptxScreensRenderer.render(buildInput(root));
    } catch (err) {
      caught = err;
    }
    expect((caught as { code?: string })?.code).toBe("pptx_sidecar_unavailable");
  });
});
