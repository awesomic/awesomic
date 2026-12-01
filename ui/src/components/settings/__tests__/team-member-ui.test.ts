import { describe, expect, test } from "bun:test";
import { displayTeamRole, parseSpendLimitInput, spendLimitSummary, spendLimitSummaryVariants } from "../team-member-ui";

describe("displayTeamRole", () => {
  test.each([
    ["owner", "owner"],
    ["member", "member"],
    ["admin", "member"],
  ])("%s reads as %s", (role, expected) => {
    expect(displayTeamRole(role)).toBe(expected);
  });
});

describe("spendLimitSummary", () => {
  test("no limit", () => {
    expect(spendLimitSummary(null)).toEqual({ text: "No spending limit", usedUp: false });
  });

  test("money left", () => {
    expect(spendLimitSummary({ limitUsd: 30, spentUsd: 10, remainingUsd: 20 })).toEqual({
      text: "$20.00 left of $30.00 limit",
      usedUp: false,
    });
  });

  test.each([
    ["spent exactly", { limitUsd: 30, spentUsd: 30, remainingUsd: 0 }, "Limit used up: $30.00 of $30.00"],
    ["overspent", { limitUsd: 30, spentUsd: 34.29, remainingUsd: -4.29 }, "Limit used up: $34.29 of $30.00"],
  ])("%s reads as used up", (_label, limit, text) => {
    expect(spendLimitSummary(limit)).toEqual({ text, usedUp: true });
  });
});

describe("spendLimitSummaryVariants", () => {
  test("a used-up limit reads in the destructive tone, otherwise muted", () => {
    expect(spendLimitSummaryVariants({ usedUp: true })).toBe("text-xs tabular-nums text-destructive");
    expect(spendLimitSummaryVariants({ usedUp: false })).toBe("text-xs tabular-nums text-muted-foreground");
  });
});

describe("parseSpendLimitInput", () => {
  test.each([
    ["", null],
    ["   ", null],
    ["0", 0],
    ["25", 25],
    [" 12.345 ", 12.35],
  ])("%p is a limit of %p", (text, limitUsd) => {
    expect(parseSpendLimitInput(text)).toEqual({ ok: true, limitUsd });
  });

  test.each(["-5", "abc", "1e400"])("%p is refused", (text) => {
    expect(parseSpendLimitInput(text)).toEqual({ ok: false });
  });
});
