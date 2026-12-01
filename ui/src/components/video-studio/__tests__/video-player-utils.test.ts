import { describe, expect, it } from "bun:test";
import {
  aspectRatioValue,
  clampFraction,
  formatTimecode,
  fractionFromPointer,
  playedFraction,
  timeFromFraction,
} from "../video-player-utils";

describe("formatTimecode", () => {
  it("formats sub-minute and minute positions as m:ss", () => {
    expect(formatTimecode(0)).toBe("0:00");
    expect(formatTimecode(5)).toBe("0:05");
    expect(formatTimecode(65)).toBe("1:05");
    expect(formatTimecode(599)).toBe("9:59");
  });

  it("formats positions past an hour as h:mm:ss", () => {
    expect(formatTimecode(3600)).toBe("1:00:00");
    expect(formatTimecode(3661)).toBe("1:01:01");
  });

  it("renders NaN/Infinity/negative as 0:00 — a fresh <video> reports NaN duration", () => {
    expect(formatTimecode(Number.NaN)).toBe("0:00");
    expect(formatTimecode(Number.POSITIVE_INFINITY)).toBe("0:00");
    expect(formatTimecode(-12)).toBe("0:00");
  });

  it("floors fractional seconds", () => {
    expect(formatTimecode(12.97)).toBe("0:12");
  });
});

describe("clampFraction", () => {
  it("passes values already inside 0..1", () => {
    expect(clampFraction(0)).toBe(0);
    expect(clampFraction(0.5)).toBe(0.5);
    expect(clampFraction(1)).toBe(1);
  });

  it("clamps out-of-range values to the nearest bound", () => {
    expect(clampFraction(-3)).toBe(0);
    expect(clampFraction(4.2)).toBe(1);
  });

  it("returns 0 for non-finite input", () => {
    expect(clampFraction(Number.NaN)).toBe(0);
    expect(clampFraction(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("fractionFromPointer", () => {
  it("maps a pointer inside the track to a 0..1 fraction", () => {
    expect(fractionFromPointer(100, { left: 100, width: 200 })).toBe(0);
    expect(fractionFromPointer(200, { left: 100, width: 200 })).toBe(0.5);
    expect(fractionFromPointer(300, { left: 100, width: 200 })).toBe(1);
  });

  it("clamps a pointer dragged past either edge of the track", () => {
    expect(fractionFromPointer(40, { left: 100, width: 200 })).toBe(0);
    expect(fractionFromPointer(900, { left: 100, width: 200 })).toBe(1);
  });

  it("returns 0 for a zero-width track", () => {
    expect(fractionFromPointer(150, { left: 100, width: 0 })).toBe(0);
  });
});

describe("timeFromFraction", () => {
  it("maps a fraction onto a seek time", () => {
    expect(timeFromFraction(0, 60)).toBe(0);
    expect(timeFromFraction(0.5, 60)).toBe(30);
    expect(timeFromFraction(1, 60)).toBe(60);
  });

  it("clamps the fraction before scaling", () => {
    expect(timeFromFraction(2, 60)).toBe(60);
    expect(timeFromFraction(-1, 60)).toBe(0);
  });

  it("returns 0 when duration is unknown or non-positive", () => {
    expect(timeFromFraction(0.5, Number.NaN)).toBe(0);
    expect(timeFromFraction(0.5, 0)).toBe(0);
  });
});

describe("playedFraction", () => {
  it("computes the played ratio", () => {
    expect(playedFraction(15, 60)).toBe(0.25);
    expect(playedFraction(60, 60)).toBe(1);
  });

  it("clamps a current time that overshoots the duration", () => {
    expect(playedFraction(90, 60)).toBe(1);
  });

  it("returns 0 when duration is unknown", () => {
    expect(playedFraction(10, Number.NaN)).toBe(0);
    expect(playedFraction(10, 0)).toBe(0);
  });
});

describe("aspectRatioValue", () => {
  it("returns the CSS aspect-ratio string for each supported ratio", () => {
    expect(aspectRatioValue("16:9")).toBe("16 / 9");
    expect(aspectRatioValue("9:16")).toBe("9 / 16");
    expect(aspectRatioValue("1:1")).toBe("1 / 1");
  });
});
