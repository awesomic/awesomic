import { describe, expect, it } from "bun:test";
import { getGeneratedArtifactViewportMetrics } from "../../../lib/generated-artifact-preview-metrics";

describe("getGeneratedArtifactViewportMetrics", () => {
  it("keeps fill-mode thumbnails bounded to the visible shell", () => {
    const metrics = getGeneratedArtifactViewportMetrics({
      desktopViewport: true,
      fitMode: "fill",
      shellHeight: 540,
      scale: 0.5,
      documentHeight: 9000,
      scaledHeight: 4500,
    });

    expect(metrics).toEqual({
      iframeHeight: 1080,
      reportedHeight: null,
      shouldMeasureDocument: false,
    });
  });

  it("reports measured height only for auto-height desktop previews", () => {
    const metrics = getGeneratedArtifactViewportMetrics({
      desktopViewport: true,
      fitMode: "auto-height",
      shellHeight: 540,
      scale: 0.5,
      documentHeight: 2600,
      scaledHeight: 1300,
    });

    expect(metrics).toEqual({
      iframeHeight: 2600,
      reportedHeight: 1300,
      shouldMeasureDocument: true,
    });
  });

  it("does not report heights for regular iframe previews", () => {
    const metrics = getGeneratedArtifactViewportMetrics({
      desktopViewport: false,
      fitMode: "auto-height",
      shellHeight: 540,
      scale: 1,
      documentHeight: 1800,
      scaledHeight: undefined,
    });

    expect(metrics).toEqual({
      iframeHeight: 1800,
      reportedHeight: null,
      shouldMeasureDocument: false,
    });
  });
});
