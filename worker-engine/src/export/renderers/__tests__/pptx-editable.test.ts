/**
 * Renderer-level integration test for pptx-editable.
 *
 * Two dependencies are mocked at the module boundary:
 *   - `slide-spec-builder` (Playwright DOM walk) — returns a canned spec so
 *     we don't launch Chromium in `bun test`.
 *   - `pptx-sidecar-client` (HTTP) — returns canned PPTX bytes so we don't
 *     need the Python container running.
 *
 * What we lock down:
 *   - presentation kind → file written to artifacts/{runId}/exports/pptx-editable.pptx
 *     with the right content-type + filename.
 *   - non-presentation kinds (landing_page, site) → PptxRequiresPresentationError
 *     so the route maps it to a clean 422 PPTX_REQUIRES_PRESENTATION.
 *   - sidecar unavailable → error bubbles up unchanged (route maps to 503).
 */

import { afterEach, beforeAll, describe, expect, it, mock } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const PPTX_MAGIC = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14]); // "PK\x03\x04\x14"

// Canned spec exercises every element type the editable renderer can emit
// post-Phase-3: rect (with opacity), image (with opacity), text, plus a
// slide-level background colour. The mock keeps the bytes deterministic; the
// sidecar mock returns valid PK-magic bytes so the file passes the smoke check.
mock.module("../../slide-spec-builder.ts", () => ({
  PRESENTATION_VIEWPORT: { width: 1920, height: 1080 },
  buildSlideSpec: async () => ({
    width: 1920,
    height: 1080,
    backgroundColor: "#0a0a0f",
    elements: [
      { type: "rect", x: 0, y: 0, width: 1920, height: 1080, fillColor: "#0a0a0f" },
      { type: "rect", x: 100, y: 100, width: 400, height: 80, fillColor: "#c1440e", opacity: 0.5 },
      { type: "image", x: 200, y: 200, width: 300, height: 300, src: "data:image/png;base64,AA==", opacity: 0.13 },
      { type: "text", x: 0, y: 0, width: 100, height: 40, content: "stub" },
    ],
  }),
  rgbToHex: () => null,
  parseRgba: () => null,
  parseWeight: () => 400,
}));

let renderPptxImpl = async () => PPTX_MAGIC;
let lastSpec: unknown = null;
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
    renderPptx: async (req: unknown) => {
      lastSpec = req;
      return renderPptxImpl();
    },
    pingSidecar: async () => true,
  };
});

mock.module("playwright-core", () => ({
  chromium: {
    launch: async () => ({
      newContext: async () => ({}),
      close: async () => {},
    }),
  },
}));

const { pptxEditableRenderer, PptxRequiresPresentationError } = await import("../pptx-editable.ts");

const tempDirs: string[] = [];

beforeAll(() => {
  expect(pptxEditableRenderer.format).toBe("pptx_editable");
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
  // Reset the sidecar stub between tests.
  renderPptxImpl = async () => PPTX_MAGIC;
  lastSpec = null;
});

function tempArtifactRoot(): string {
  const root = mkdtempSync(resolve(tmpdir(), "export-pptx-test-"));
  tempDirs.push(root);
  return root;
}

function writeSlide(root: string, phase: string): void {
  const dir = join(root, phase);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><html><body>slide</body></html>");
}

/** Write `slide.json` (no `index.html`) — marks the phase as native PPTX. */
function writeNativeSlide(root: string, phase: string, spec: object): void {
  const dir = join(root, phase);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "slide.json"), JSON.stringify(spec));
}

function buildInput(artifactRoot: string) {
  return {
    runId: "00000000-0000-0000-0000-000000000000",
    artifactRoot,
    projectName: "deck",
    options: {},
    signal: new AbortController().signal,
    selectedPhases: [],
    runContext: { brief: null, role: "presentations", parentRunId: null, revisionFeedback: null },
  };
}

describe("pptx-editable renderer", () => {
  it("renders a presentation deck and writes the file", async () => {
    const root = tempArtifactRoot();
    writeSlide(root, "ui_design_presentations_p_slide_01");
    writeSlide(root, "ui_design_presentations_p_slide_02");

    const result = await pptxEditableRenderer.render(buildInput(root));
    expect(result.contentType).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    expect(result.filename).toBe("deck.pptx");
    expect(result.metadata?.kind).toBe("presentation");
    expect(result.metadata?.slide_count).toBe(2);

    const written = readFileSync(result.filePath);
    expect(written.slice(0, 4).toString("hex")).toBe("504b0304"); // PK zip magic
  });

  it("forwards rect / image / text elements + slide background to the sidecar (Phase 3 fidelity)", async () => {
    const root = tempArtifactRoot();
    writeSlide(root, "ui_design_presentations_p_slide_01");

    await pptxEditableRenderer.render(buildInput(root));

    const spec = lastSpec as {
      slides?: { backgroundColor?: string; elements?: { type: string; opacity?: number }[] }[];
    };
    const slide = spec.slides?.[0];
    expect(slide?.backgroundColor).toBe("#0a0a0f");
    const types = slide?.elements?.map((e) => e.type) ?? [];
    expect(types).toContain("rect");
    expect(types).toContain("image");
    expect(types).toContain("text");
    // Per-element opacity survives the boundary.
    const rectWithOpacity = slide?.elements?.find((e) => e.type === "rect" && e.opacity !== undefined);
    expect(rectWithOpacity?.opacity).toBe(0.5);
    const imageWithOpacity = slide?.elements?.find((e) => e.type === "image" && e.opacity !== undefined);
    expect(imageWithOpacity?.opacity).toBe(0.13);
  });

  it("throws PptxRequiresPresentationError for landing_page", async () => {
    const root = tempArtifactRoot();
    writeSlide(root, "ui_design"); // single-page = landing_page kind
    await expect(pptxEditableRenderer.render(buildInput(root))).rejects.toBeInstanceOf(PptxRequiresPresentationError);
  });

  it("throws PptxRequiresPresentationError for multi-page site", async () => {
    const root = tempArtifactRoot();
    writeSlide(root, "ui_design_p_index");
    writeSlide(root, "ui_design_p_pricing");
    await expect(pptxEditableRenderer.render(buildInput(root))).rejects.toBeInstanceOf(PptxRequiresPresentationError);
  });

  it("throws NoHtmlArtifactError when scan returns null (route maps to 422)", async () => {
    // Empty artifact dir — scan can't classify it. Renderer must throw the
    // typed error so the route returns NO_HTML_ARTIFACT (422), not a raw 500.
    // Pre-fix this branch threw `new Error("No HTML artifacts...")` with no
    // .code, falling through to the route's `throw err` and producing 500.
    const root = tempArtifactRoot();
    const { NoHtmlArtifactError } = await import("../../scan.ts");
    await expect(pptxEditableRenderer.render(buildInput(root))).rejects.toBeInstanceOf(NoHtmlArtifactError);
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
      await pptxEditableRenderer.render(buildInput(root));
    } catch (err) {
      caught = err;
    }
    expect((caught as { code?: string })?.code).toBe("pptx_sidecar_unavailable");
  });

  // -----------------------------------------------------------------------
  // Native-PPTX path: slide.json present → renderer skips Chromium DOM walk
  // and ships the spec straight to the sidecar with original SlideSpec
  // elements preserved (text remains text, rect remains rect — editable).
  // -----------------------------------------------------------------------

  it("native PPTX run: skips Chromium DOM walk and forwards SlideSpec to sidecar", async () => {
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

    const result = await pptxEditableRenderer.render({
      ...buildInput(root),
      selectedPhases: ["ui_design_presentations_p_slide_01", "ui_design_presentations_p_slide_02"],
    });

    expect(result.metadata?.kind).toBe("presentation");
    expect(result.metadata?.slide_count).toBe(2);
    expect(result.metadata?.format).toBe("editable");
    expect(result.metadata?.source).toBe("native");

    // Sidecar received native SlideSpec elements verbatim — text + rect
    // preserved (NOT flattened to images like the read-only path).
    const spec = lastSpec as { slides?: { elements?: { type: string; content?: string }[] }[] };
    expect(spec.slides?.length).toBe(2);
    expect(spec.slides?.[0]?.elements?.length).toBe(2);
    const firstSlideTypes = spec.slides?.[0]?.elements?.map((e) => e.type) ?? [];
    expect(firstSlideTypes).toContain("text");
    expect(firstSlideTypes).toContain("rect");
    const firstText = spec.slides?.[0]?.elements?.find((e) => e.type === "text");
    expect(firstText?.content).toBe("Slide 1");

    // Output is a real PPTX file.
    const written = readFileSync(result.filePath);
    expect(written.slice(0, 4).toString("hex")).toBe("504b0304");
    expect(result.filePath.endsWith("pptx-editable.pptx")).toBe(true);
  });

  it("native PPTX run: budget overflow surfaces as export_too_large (route 413)", async () => {
    // Skip this test in environments where Bun's fs can't write big files
    // — test exercises the worker-side cap before the sidecar even sees it.
    const root = tempArtifactRoot();
    // Two slides each referencing a 25 MB image — total > 40 MB cap.
    mkdirSync(join(root, "ui_design_presentations_p_slide_01", "images"), { recursive: true });
    mkdirSync(join(root, "ui_design_presentations_p_slide_02", "images"), { recursive: true });
    const big = Buffer.alloc(3 * 1024 * 1024, 0x42); // 3 MB raw → ~4 MB base64 each
    writeFileSync(join(root, "ui_design_presentations_p_slide_01", "images", "a.png"), big);
    writeFileSync(join(root, "ui_design_presentations_p_slide_02", "images", "a.png"), big);
    // Pre-fill the budget by writing a spec heavy enough that two pushes
    // tip over. We can't control the budget directly via the public API,
    // so write 12 slides each contributing ~4 MB → ~48 MB.
    for (let i = 1; i <= 12; i++) {
      const phase = `ui_design_presentations_p_slide_${String(i).padStart(2, "0")}`;
      mkdirSync(join(root, phase, "images"), { recursive: true });
      writeFileSync(join(root, phase, "images", "a.png"), big);
      writeNativeSlide(root, phase, {
        width: 1920,
        height: 1080,
        elements: [{ type: "image", x: 0, y: 0, width: 1920, height: 1080, src: "images/a.png" }],
      });
    }

    let caught: unknown = null;
    try {
      await pptxEditableRenderer.render({
        ...buildInput(root),
        selectedPhases: Array.from(
          { length: 12 },
          (_, i) => `ui_design_presentations_p_slide_${String(i + 1).padStart(2, "0")}`,
        ),
      });
    } catch (err) {
      caught = err;
    }
    // Route maps `export_too_large` → HTTP 413.
    expect((caught as { code?: string })?.code).toBe("export_too_large");
  });
});
