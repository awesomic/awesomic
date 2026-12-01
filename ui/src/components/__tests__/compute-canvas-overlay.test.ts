import { describe, expect, test } from "bun:test";
// Relative path (not @/lib/canvas-overlay) per AGENTS.md gotcha #13: bun test
// `@/*` alias flakes on freshly-added files until they are imported by a
// previously-cached module.
import { computeCanvasOverlay } from "../../lib/canvas-overlay";

/**
 * Truth-table tests for the canvas overlay decision. The function used to
 * be a sprawling `else if` chain inside the component; extracting it lets us
 * lock the behaviour without mounting the heavy ArtifactCanvas tree.
 *
 * Every test below was a real or potential regression caught during planning.
 */

const baseArgs = {
  hasTask: true,
  isFailed: false,
  hasArtifactUrl: false,
  isVariantsStillGenerating: false,
  isTaskRunning: false,
  isWaitingSelection: false,
  showVariantCanvas: false,
  showPresentationCanvas: false,
  showMultiPageCanvas: false,
  isResolvingArtifact: false,
  suppressFailedStateForPresentation: false,
};

describe("computeCanvasOverlay", () => {
  test("no task → empty", () => {
    expect(computeCanvasOverlay({ ...baseArgs, hasTask: false })).toBe("empty");
  });

  test("failed run with no artifact → failed", () => {
    expect(computeCanvasOverlay({ ...baseArgs, isFailed: true })).toBe("failed");
  });

  test("failed but presentation has at least one ready slide → no overlay (slides are the surface)", () => {
    expect(
      computeCanvasOverlay({
        ...baseArgs,
        isFailed: true,
        suppressFailedStateForPresentation: true,
        showPresentationCanvas: true,
      }),
    ).toBe(null);
  });

  test("variants still generating → loading (overlay sits ON TOP of draft artboards)", () => {
    expect(
      computeCanvasOverlay({
        ...baseArgs,
        isTaskRunning: true,
        isVariantsStillGenerating: true,
      }),
    ).toBe("loading");
  });

  test("task running, no canvas surface → loading", () => {
    expect(
      computeCanvasOverlay({
        ...baseArgs,
        isTaskRunning: true,
      }),
    ).toBe("loading");
  });

  test("REGRESSION: task running with presentation canvas → NO loading overlay", () => {
    // This is the exact live-slides bug:
    // a centered "UI Design 0/4" card was hiding the live slide strip.
    expect(
      computeCanvasOverlay({
        ...baseArgs,
        isTaskRunning: true,
        showPresentationCanvas: true,
      }),
    ).toBe(null);
  });

  test("task running with variant canvas → NO loading overlay (existing behaviour)", () => {
    expect(
      computeCanvasOverlay({
        ...baseArgs,
        isTaskRunning: true,
        showVariantCanvas: true,
      }),
    ).toBe(null);
  });

  test("waiting selection → NO loading overlay (variant picker shows inline)", () => {
    expect(
      computeCanvasOverlay({
        ...baseArgs,
        isTaskRunning: true,
        isWaitingSelection: true,
      }),
    ).toBe(null);
  });

  test("resolving artifact during task switch → resolving spinner", () => {
    expect(
      computeCanvasOverlay({
        ...baseArgs,
        isResolvingArtifact: true,
      }),
    ).toBe("resolving");
  });

  test("resolving artifact but presentation canvas already painted → no overlay", () => {
    expect(
      computeCanvasOverlay({
        ...baseArgs,
        isResolvingArtifact: true,
        showPresentationCanvas: true,
      }),
    ).toBe(null);
  });

  test("idle task, no artifact, no canvas → empty", () => {
    expect(computeCanvasOverlay(baseArgs)).toBe("empty");
  });

  test("idle task with completed artifact url → no overlay", () => {
    expect(
      computeCanvasOverlay({
        ...baseArgs,
        hasArtifactUrl: true,
      }),
    ).toBe(null);
  });

  test("idle task with presentation slides → no overlay", () => {
    expect(
      computeCanvasOverlay({
        ...baseArgs,
        showPresentationCanvas: true,
      }),
    ).toBe(null);
  });
});
