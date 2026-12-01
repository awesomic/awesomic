import { describe, expect, test } from "bun:test";
import { formatAgentHours, formatAgentTime } from "../agent-time";

const MIN = 60;
const HOUR = 3_600;
const DAY = 86_400;

describe("formatAgentTime", () => {
  test("picks the largest unit that fits", () => {
    expect(formatAgentTime(0)).toBe("0 seconds");
    expect(formatAgentTime(1)).toBe("1 second");
    expect(formatAgentTime(45)).toBe("45 seconds");
    expect(formatAgentTime(MIN)).toBe("1 minute");
    expect(formatAgentTime(12 * MIN + 59)).toBe("12 minutes");
    expect(formatAgentTime(HOUR)).toBe("1 hour");
    expect(formatAgentTime(DAY)).toBe("1 day");
    expect(formatAgentTime(45 * DAY)).toBe("1.5 months");
    expect(formatAgentTime(365 * DAY)).toBe("1 year");
    expect(formatAgentTime(3 * 365 * DAY + 200 * DAY)).toBe("3.5 years");
  });

  test("keeps one decimal below 10 from hours up, whole numbers above", () => {
    expect(formatAgentTime(3.5 * HOUR)).toBe("3.5 hours");
    expect(formatAgentTime(9.99 * HOUR)).toBe("9.9 hours");
    expect(formatAgentTime(10.7 * HOUR)).toBe("10 hours");
    expect(formatAgentTime(23.9 * HOUR)).toBe("23 hours");
    expect(formatAgentTime(2.25 * DAY)).toBe("2.2 days");
  });

  test("rounds down so the total is never overstated", () => {
    expect(formatAgentTime(HOUR - 1)).toBe("59 minutes");
    expect(formatAgentTime(DAY - 1)).toBe("23 hours");
    expect(formatAgentTime(59.9)).toBe("59 seconds");
  });

  test("treats negative input as zero", () => {
    expect(formatAgentTime(-5)).toBe("0 seconds");
  });
});

describe("formatAgentHours", () => {
  test("keeps hours past a day, since parallel agents can fill more than 24 of them", () => {
    expect(formatAgentHours(105 * HOUR + 59 * MIN)).toBe("105 hours");
    expect(formatAgentHours(1_050 * HOUR)).toBe("1,050 hours");
    expect(formatAgentHours(4.45 * HOUR)).toBe("4.4 hours");
    expect(formatAgentHours(HOUR)).toBe("1 hour");
  });

  test("reads like formatAgentTime under an hour", () => {
    expect(formatAgentHours(0)).toBe("0 seconds");
    expect(formatAgentHours(12 * MIN)).toBe("12 minutes");
  });
});
