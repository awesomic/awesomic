import { describe, expect, it } from "bun:test";
import { fitStoryStage, resolveStoryTap, STORY_STAGE, stepStory } from "./welcome-stories";

describe("welcome stories", () => {
  it("splits a tap into back and next halves", () => {
    expect(resolveStoryTap({ x: 100, width: 390, movedPx: 2 })).toBe("back");
    expect(resolveStoryTap({ x: 300, width: 390, movedPx: 2 })).toBe("next");
  });

  it("treats a drag as no navigation", () => {
    expect(resolveStoryTap({ x: 300, width: 390, movedPx: 40 })).toBe("none");
  });

  it("stays inside the story range", () => {
    expect(stepStory(0, 6, "back")).toBe(0);
    expect(stepStory(2, 6, "next")).toBe(3);
    expect(stepStory(5, 6, "next")).toBe(5);
  });

  it("fits the phone card: full width, capped at 3:4", () => {
    const fit = fitStoryStage(388, 600);
    expect(fit.scale).toBeCloseTo(388 / STORY_STAGE.width);
    expect(fit.stageHeight).toBe(STORY_STAGE.maxHeight);
  });

  it("gives a mid-height card the height it has", () => {
    const fit = fitStoryStage(436, 450);
    expect(fit.scale).toBe(1);
    expect(fit.stageHeight).toBe(450);
  });

  it("shrinks the whole stage once a short card reaches the desktop proportion", () => {
    const fit = fitStoryStage(390, 200);
    expect(fit.scale).toBeCloseTo(200 / STORY_STAGE.minHeight);
    expect(fit.stageHeight).toBe(STORY_STAGE.minHeight);
  });

  it("switches to shrinking at the minimum stage height", () => {
    const atMin = fitStoryStage(436, STORY_STAGE.minHeight);
    expect(atMin).toEqual({ scale: 1, stageHeight: STORY_STAGE.minHeight });
    const below = fitStoryStage(436, STORY_STAGE.minHeight - 24);
    expect(below.stageHeight).toBe(STORY_STAGE.minHeight);
    expect(below.scale).toBeLessThan(1);
  });

  it("stays finite before the card has a size", () => {
    expect(fitStoryStage(0, 0)).toEqual({ scale: 0, stageHeight: STORY_STAGE.minHeight });
  });
});
