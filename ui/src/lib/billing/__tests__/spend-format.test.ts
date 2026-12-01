import { describe, expect, test } from "bun:test";
import { formatSpendUsd } from "../spend-format";

describe("formatSpendUsd", () => {
  test("spend that rounds to zero cents says it is under a cent", () => {
    expect(formatSpendUsd(0.0006)).toBe("<$0.01");
    expect(formatSpendUsd(0.0036)).toBe("<$0.01");
  });

  test("nothing spent and cent-sized spend read as dollars and cents", () => {
    expect(formatSpendUsd(0)).toBe("$0.00");
    expect(formatSpendUsd(0.005)).toBe("$0.01");
    expect(formatSpendUsd(12.345)).toBe("$12.35");
    expect(formatSpendUsd(1234.5)).toBe("$1,234.50");
  });
});
