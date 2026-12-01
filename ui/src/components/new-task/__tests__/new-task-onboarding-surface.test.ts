import { describe, expect, it } from "bun:test";
import { fitWelcomeStage, WELCOME_STAGE_WIDTH, welcomeSurface } from "../new-task-onboarding-surface";

describe("welcomeSurface", () => {
  it("opens the stories on a phone and the dialog on desktop", () => {
    expect(welcomeSurface({ phoneShell: true, roomyTouch: false })).toBe("stories");
    expect(welcomeSurface({ phoneShell: false, roomyTouch: false })).toBe("dialog");
  });

  it("opens the dialog on a tablet, including an iPad mini in the phone shell", () => {
    expect(welcomeSurface({ phoneShell: true, roomyTouch: true })).toBe("dialog");
    expect(welcomeSurface({ phoneShell: false, roomyTouch: true })).toBe("dialog");
  });
});

describe("fitWelcomeStage", () => {
  it("is the identity at the stage's own width", () => {
    expect(fitWelcomeStage(WELCOME_STAGE_WIDTH, 361)).toEqual({ scale: 1, stageHeight: 361 });
  });

  it("scales a wider frame uniformly and keeps the height it covers", () => {
    const fit = fitWelcomeStage(WELCOME_STAGE_WIDTH * 1.5, 540);
    expect(fit.scale).toBe(1.5);
    expect(fit.stageHeight).toBe(360);
  });

  it("does not divide by an unmeasured frame", () => {
    expect(fitWelcomeStage(0, 0)).toEqual({ scale: 1, stageHeight: 0 });
    expect(fitWelcomeStage(Number.NaN, 300)).toEqual({ scale: 1, stageHeight: 300 });
  });
});
