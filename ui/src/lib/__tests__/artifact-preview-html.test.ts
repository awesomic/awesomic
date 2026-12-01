import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DOMParser as LinkedomDOMParser } from "linkedom";
import { buildArtifactPreviewFetchInit, buildArtifactPreviewSrcDoc } from "../artifact-preview-html";

const originalDOMParser = globalThis.DOMParser;
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

beforeEach(() => {
  (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser =
    LinkedomDOMParser as unknown as typeof DOMParser;
  delete (globalThis as unknown as { window?: Window }).window;
});

afterEach(() => {
  if (originalDOMParser) {
    (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser = originalDOMParser;
  } else {
    delete (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser;
  }
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else delete (globalThis as unknown as { window?: Window }).window;
});

describe("buildArtifactPreviewSrcDoc", () => {
  it("never injects a base tag that lets generated content call a private route", () => {
    expect(
      buildArtifactPreviewSrcDoc("<html><head></head><body></body></html>", "/api/artifacts/r/ui_design/index.html"),
    ).not.toContain("<base");
  });

  it("injects a restrictive CSP for srcDoc previews", () => {
    expect(
      buildArtifactPreviewSrcDoc("<html><head></head><body></body></html>", "/api/artifacts/r/ui_design/index.html"),
    ).toContain("connect-src 'none'");
  });

  it("does not emit frame-ancestors in the meta CSP because browsers ignore it there", () => {
    expect(
      buildArtifactPreviewSrcDoc("<html><head></head><body></body></html>", "/api/artifacts/r/ui_design/index.html"),
    ).not.toContain("frame-ancestors");
  });

  it("allows Google Fonts so generated sites keep their typography in preview", () => {
    const out = buildArtifactPreviewSrcDoc(
      "<html><head></head><body></body></html>",
      "/api/artifacts/r/ui_design/index.html",
    );
    // Most generated landing pages load fonts via fonts.googleapis.com (CSS) +
    // fonts.gstatic.com (font files); the default 'self'-only CSP blocked them.
    expect(out).toContain("https://fonts.googleapis.com");
    expect(out).toContain("https://fonts.gstatic.com");
  });

  it("omits the height reporter by default (fixed-scale card/row previews ignore it)", () => {
    expect(
      buildArtifactPreviewSrcDoc("<html><head></head><body></body></html>", "/api/artifacts/r/ui_design/index.html"),
    ).not.toContain("somic:artifact-preview-height");
  });

  it("injects a height reporter when opted in for opaque-origin srcDoc measurement", () => {
    expect(
      buildArtifactPreviewSrcDoc("<html><head></head><body></body></html>", "/api/artifacts/r/ui_design/index.html", {
        heightReporter: true,
      }),
    ).toContain("somic:artifact-preview-height");
  });

  it("runs the generated page's own scripts for interactive previews (default)", () => {
    const out = buildArtifactPreviewSrcDoc(
      "<html><head></head><body></body></html>",
      "/api/artifacts/r/ui_design/index.html",
    );
    expect(out).toContain("'unsafe-eval'");
    expect(out).not.toContain("script-src 'none'");
    expect(out).not.toContain("backdrop-filter:none");
  });

  it("blocks scripts and neutralizes animation/blur for non-interactive thumbnails", () => {
    // Fixed-scale Recents/Projects card + row thumbnails: no JS, no continuous
    // GPU compositing — a scrolled grid used to pin the GPU with hundreds of
    // live animated previews.
    const out = buildArtifactPreviewSrcDoc(
      "<html><head></head><body></body></html>",
      "/api/artifacts/r/ui_design/index.html",
      { interactive: false },
    );
    expect(out).toContain("script-src 'none'");
    expect(out).not.toContain("'unsafe-eval'");
    expect(out).toContain("animation:none!important");
    expect(out).toContain("backdrop-filter:none!important");
  });

  it("appends the neutralizer after generated body content so it wins the cascade", () => {
    const out = buildArtifactPreviewSrcDoc(
      "<html><head></head><body>content</body></html>",
      "/api/artifacts/r/ui_design/index.html",
      { interactive: false },
    );
    expect(out.indexOf("animation:none!important")).toBeGreaterThan(out.indexOf("content"));
  });
});

describe("buildArtifactPreviewFetchInit", () => {
  it("includes the bearer token for protected file streams", () => {
    expect(buildArtifactPreviewFetchInit("token-1")).toEqual({
      credentials: "include",
      headers: { Authorization: "Bearer token-1" },
    });
  });
});
