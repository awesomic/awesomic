import { describe, expect, test } from "bun:test";
import { canSubmitToTrends, TRENDS_SUBMIT_TEAM_FLAG } from "./trends-submit";

describe("canSubmitToTrends", () => {
  test("names the server's team flag key", () => {
    expect(TRENDS_SUBMIT_TEAM_FLAG).toBe("trends_submit");
  });

  test("on only when the active team has the flag, in either wire casing", () => {
    expect(canSubmitToTrends({ featureFlags: { trendsSubmit: true } })).toBe(true);
    expect(canSubmitToTrends({ feature_flags: { trends_submit: true } })).toBe(true);
    expect(canSubmitToTrends({ featureFlags: '{"trends_submit":true}' })).toBe(true);
  });

  test("off by default, when false, and signed out", () => {
    expect(canSubmitToTrends({ featureFlags: {} })).toBe(false);
    expect(canSubmitToTrends({ featureFlags: { trendsSubmit: false } })).toBe(false);
    expect(canSubmitToTrends(null)).toBe(false);
  });
});
