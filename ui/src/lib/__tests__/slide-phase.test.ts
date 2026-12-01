import { describe, expect, test } from "bun:test";
import { extractSlidePhase } from "../slide-phase";

describe("extractSlidePhase", () => {
  test("relative path: returns phase token", () => {
    expect(extractSlidePhase("ui_design_presentations_p_slide_03/index.html")).toBe(
      "ui_design_presentations_p_slide_03",
    );
  });

  test("absolute API path: returns phase token (regression for phantom-slides bug)", () => {
    expect(extractSlidePhase("/api/artifacts/abc-123/ui_design_presentations_p_slide_07/index.html")).toBe(
      "ui_design_presentations_p_slide_07",
    );
  });

  test("3-digit slide index", () => {
    expect(extractSlidePhase("ui_design_presentations_p_slide_012/index.html")).toBe(
      "ui_design_presentations_p_slide_012",
    );
  });

  test("LP phase: returns null (not a slide path)", () => {
    expect(extractSlidePhase("ui_design/index.html")).toBeNull();
    expect(extractSlidePhase("/api/artifacts/abc/ui_design_p_index/index.html")).toBeNull();
  });

  test("malformed slide token: returns null", () => {
    expect(extractSlidePhase("ui_design_presentations_p_slide_abc/index.html")).toBeNull();
    expect(extractSlidePhase("ui_design_presentations_p_slide_/index.html")).toBeNull();
  });

  test("empty / null / undefined: returns null", () => {
    expect(extractSlidePhase("")).toBeNull();
    expect(extractSlidePhase(null)).toBeNull();
    expect(extractSlidePhase(undefined)).toBeNull();
  });

  test("phase name appearing mid-path also works", () => {
    expect(extractSlidePhase("nested/ui_design_presentations_p_slide_05/sub/index.html")).toBe(
      "ui_design_presentations_p_slide_05",
    );
  });
});
