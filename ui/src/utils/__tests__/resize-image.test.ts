import { describe, expect, it } from "bun:test";
import {
  containInSquare,
  fitLongestSide,
  fitTeamLogo,
  MAX_TEAM_LOGO_SOURCE_BYTES,
  TeamLogoSourceTooLargeError,
  UnsupportedImageError,
} from "../resize-image";

describe("fitLongestSide", () => {
  it("keeps a wide wordmark wide: no square padding", () => {
    expect(fitLongestSide(400, 100, 256)).toEqual({ width: 256, height: 64 });
  });

  it("keeps a tall logo tall", () => {
    expect(fitLongestSide(100, 200, 256)).toEqual({ width: 128, height: 256 });
  });

  it("scales a small square up to the full size", () => {
    expect(fitLongestSide(32, 32, 256)).toEqual({ width: 256, height: 256 });
  });

  it("never rounds an extreme ratio down to zero pixels", () => {
    expect(fitLongestSide(5000, 2, 256)).toEqual({ width: 256, height: 1 });
  });

  it("becomes a square when the source reports no intrinsic size (an SVG without width/height)", () => {
    expect(fitLongestSide(0, 0, 256)).toEqual({ width: 256, height: 256 });
  });
});

describe("containInSquare", () => {
  it("fits a wide logo to the full width, centered vertically", () => {
    expect(containInSquare(400, 100, 64)).toEqual({ x: 0, y: 24, width: 64, height: 16 });
  });

  it("fits a tall logo to the full height, centered horizontally", () => {
    expect(containInSquare(100, 200, 256)).toEqual({ x: 64, y: 0, width: 128, height: 256 });
  });
});

describe("fitTeamLogo", () => {
  it("refuses types outside the logo allowlist before decoding anything", async () => {
    await expect(fitTeamLogo(new Blob(["<html>"], { type: "text/html" }))).rejects.toBeInstanceOf(
      UnsupportedImageError,
    );
    await expect(fitTeamLogo(new Blob(["GIF89a"], { type: "image/gif" }))).rejects.toBeInstanceOf(
      UnsupportedImageError,
    );
    await expect(fitTeamLogo(new Blob(["?"]))).rejects.toBeInstanceOf(UnsupportedImageError);
  });

  it("refuses a source photo over 20 MB before decoding it", async () => {
    const huge = new Blob([new Uint8Array(MAX_TEAM_LOGO_SOURCE_BYTES + 1)], { type: "image/jpeg" });
    await expect(fitTeamLogo(huge)).rejects.toBeInstanceOf(TeamLogoSourceTooLargeError);
  });
});
