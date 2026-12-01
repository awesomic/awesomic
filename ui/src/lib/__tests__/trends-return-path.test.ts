import { describe, expect, test } from "bun:test";
import { buildTrendsReturnPath, trendsReturnPathFromState } from "../trends-return-path";

describe("buildTrendsReturnPath", () => {
  test("returns the bare route when nothing is filtered", () => {
    expect(buildTrendsReturnPath(new URLSearchParams())).toBe("/explore?type=made");
  });

  test("keeps the filters the visitor was looking at", () => {
    expect(buildTrendsReturnPath(new URLSearchParams("category=dashboard&sort=newest"))).toBe(
      "/explore?category=dashboard&sort=newest&type=made",
    );
  });

  test("drops a one-shot copy instruction so auth cannot replay it", () => {
    expect(buildTrendsReturnPath(new URLSearchParams("copy=abc&category=dashboard"))).toBe(
      "/explore?category=dashboard&type=made",
    );
  });

  test("drops the redundant all-categories marker and empty values", () => {
    expect(buildTrendsReturnPath(new URLSearchParams("category=all&sort="))).toBe("/explore?type=made");
  });

  test("percent-encodes hostile query content so the path stays internal", () => {
    const path = buildTrendsReturnPath(new URLSearchParams([["category", "//evil.com"]]));
    expect(path.startsWith("/explore?")).toBe(true);
    expect(path).not.toContain("//evil.com");
  });

  test("keeps search and tag so a visitor returns to the same results after sign-in", () => {
    expect(buildTrendsReturnPath(new URLSearchParams("q=launch&tag=saas&copy=x"))).toBe(
      "/explore?q=launch&tag=saas&type=made",
    );
  });
});

describe("trendsReturnPathFromState", () => {
  test("returns the filtered list the card was opened from", () => {
    expect(trendsReturnPathFromState({ from: "/explore?type=made&q=launch" })).toBe("/explore?type=made&q=launch");
    expect(trendsReturnPathFromState({ from: "/explore?type=made" })).toBe("/explore?type=made");
  });

  test("falls back to the plain list for anything that is not an internal Trends list", () => {
    for (const from of ["/trends/abc", "//evil.com", "https://evil.com/trends", "/trendsx", "/trends?x#y", 42]) {
      expect(trendsReturnPathFromState({ from })).toBe("/explore?type=made");
    }
    expect(trendsReturnPathFromState(null)).toBe("/explore?type=made");
    expect(trendsReturnPathFromState(undefined)).toBe("/explore?type=made");
  });
});
