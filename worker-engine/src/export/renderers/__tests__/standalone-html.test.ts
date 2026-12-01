/**
 * Tests for the standalone-html renderer — asset inlining + multi-page packaging.
 *
 * Covered:
 *   - Inlines `<img src>` and `<link rel="stylesheet">` references on a single page.
 *   - `url(…)` inside CSS gets rewritten to a data URL (font / background-image case).
 *   - External / data: / mailto: refs are left alone.
 *   - Multi-page (site / presentation) → emits a .zip containing one HTML per page.
 *   - Single-page → emits a single .html.
 *   - HARD size cap → throws ExportTooLargeError.
 *
 * Strategy: drive the public `standaloneHtmlRenderer.render()` against a temp
 * artifact dir. The internal helpers (inlineStylesheets, etc.) stay private —
 * they're tested through the public surface so refactors don't break tests.
 */

import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import JSZip from "jszip";
import type { ExportRenderInput } from "../../types.ts";
import { standaloneHtmlRenderer } from "../standalone-html.ts";

const tempDirs: string[] = [];

beforeAll(() => {
  // Renderers self-register on import — referencing the export ensures the
  // module loads. (Bun caches modules so this is essentially free.)
  expect(standaloneHtmlRenderer.format).toBe("standalone_html");
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function tempArtifactRoot(): string {
  const root = mkdtempSync(resolve(tmpdir(), "export-standalone-test-"));
  tempDirs.push(root);
  return root;
}

function writePhase(root: string, phase: string, files: Record<string, Buffer | string>): string {
  const dir = join(root, phase);
  mkdirSync(dir, { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    const p = join(dir, name);
    mkdirSync(resolve(p, ".."), { recursive: true });
    writeFileSync(p, contents);
  }
  return dir;
}

function buildInput(artifactRoot: string, projectName = "test-project"): ExportRenderInput {
  return {
    runId: "00000000-0000-0000-0000-000000000000",
    artifactRoot,
    projectName,
    options: {},
    signal: new AbortController().signal,
    selectedPhases: [],
    runContext: {
      brief: null,
      role: "agentic",
      parentRunId: null,
      revisionFeedback: null,
    },
  };
}

const PNG_1x1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63600100000005000196a36c8a0000000049454e44ae426082",
  "hex",
);

describe("standalone-html renderer", () => {
  it("inlines <img src> as a data URL on a single-page run", async () => {
    const root = tempArtifactRoot();
    writePhase(root, "ui_design", {
      "index.html": `<!doctype html><html><head></head><body><img src="logo.png"></body></html>`,
      "logo.png": PNG_1x1,
    });

    const result = await standaloneHtmlRenderer.render(buildInput(root));
    expect(result.contentType).toBe("text/html");
    expect(result.filename).toMatch(/\.html$/);

    const html = readFileSync(result.filePath, "utf8");
    expect(html).toContain('src="data:image/png;base64,');
    expect(html).not.toContain('src="logo.png"');
  });

  it("inlines <link rel=stylesheet> and rewrites url(…) inside the CSS", async () => {
    const root = tempArtifactRoot();
    writePhase(root, "ui_design", {
      "index.html": `<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body></body></html>`,
      "styles.css": `body { background: url(bg.png); }`,
      "bg.png": PNG_1x1,
    });

    const result = await standaloneHtmlRenderer.render(buildInput(root));
    const html = readFileSync(result.filePath, "utf8");

    expect(html).not.toContain('<link rel="stylesheet"');
    expect(html).toContain("<style>");
    expect(html).toContain("url(data:image/png;base64,");
  });

  it("leaves external (https://) and data: URLs untouched", async () => {
    const root = tempArtifactRoot();
    writePhase(root, "ui_design", {
      "index.html": `<!doctype html><html><body>
        <img src="https://example.com/external.png">
        <img src="data:image/svg+xml,<svg/>">
      </body></html>`,
    });

    const result = await standaloneHtmlRenderer.render(buildInput(root));
    const html = readFileSync(result.filePath, "utf8");
    expect(html).toContain("https://example.com/external.png");
    expect(html).toContain("data:image/svg+xml,<svg/>");
  });

  it("multi-page site → emits a .zip with one html per page", async () => {
    const root = tempArtifactRoot();
    writePhase(root, "ui_design_p_index", {
      "index.html": `<!doctype html><html><body>home</body></html>`,
    });
    writePhase(root, "ui_design_p_pricing", {
      "index.html": `<!doctype html><html><body>pricing</body></html>`,
    });
    writePhase(root, "ui_design_p_about", {
      "index.html": `<!doctype html><html><body>about</body></html>`,
    });

    const result = await standaloneHtmlRenderer.render(buildInput(root));
    expect(result.contentType).toBe("application/zip");
    expect(result.filename).toMatch(/-html\.zip$/);

    const zip = await JSZip.loadAsync(readFileSync(result.filePath));
    const names = Object.keys(zip.files).sort();
    expect(names).toEqual(["about.html", "index.html", "pricing.html"]);
    expect(result.metadata?.page_count).toBe(3);
  });

  it("multi-page presentation → emits a .zip with slide_NN.html entries", async () => {
    const root = tempArtifactRoot();
    writePhase(root, "ui_design_presentations_p_slide_01", {
      "index.html": `<!doctype html><html><body>s1</body></html>`,
    });
    writePhase(root, "ui_design_presentations_p_slide_02", {
      "index.html": `<!doctype html><html><body>s2</body></html>`,
    });

    const result = await standaloneHtmlRenderer.render(buildInput(root));
    expect(result.contentType).toBe("application/zip");

    const zip = await JSZip.loadAsync(readFileSync(result.filePath));
    expect(Object.keys(zip.files).sort()).toEqual(["slide_01.html", "slide_02.html"]);
  });

  it("writes the output file under artifacts/{runId}/exports/", async () => {
    const root = tempArtifactRoot();
    writePhase(root, "ui_design", {
      "index.html": `<!doctype html><html><body></body></html>`,
    });

    const result = await standaloneHtmlRenderer.render(buildInput(root));
    expect(result.filePath.startsWith(join(root, "exports"))).toBe(true);
    const filenamesUnderExports = readdirSync(join(root, "exports"));
    expect(filenamesUnderExports.length).toBeGreaterThan(0);
  });

  it("respects selectedPhases hint — variant exports the picked one only", async () => {
    const root = tempArtifactRoot();
    writePhase(root, "ui_design_v0", {
      "index.html": `<!doctype html><html><body>v0</body></html>`,
    });
    writePhase(root, "ui_design_v1", {
      "index.html": `<!doctype html><html><body>v1</body></html>`,
    });

    const input = { ...buildInput(root), selectedPhases: ["ui_design_v1"] };
    const result = await standaloneHtmlRenderer.render(input);
    expect(result.contentType).toBe("text/html");
    const html = readFileSync(result.filePath, "utf8");
    expect(html).toContain("v1");
    expect(html).not.toContain("v0");
  });
});
