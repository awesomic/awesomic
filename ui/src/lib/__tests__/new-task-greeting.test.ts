import { describe, expect, test } from "bun:test";
import { buildNewTaskGreeting, GREETINGS } from "../new-task-greeting";

function localDate(hour: number, day = 11, minute = 0): Date {
  return new Date(2026, 7, day, hour, minute, 0);
}

function greetingsAcrossDays(name: string | null, hour: number, days = 120, minute = 0): string[] {
  return Array.from({ length: days }, (_, day) => buildNewTaskGreeting(name, localDate(hour, day + 1, minute)));
}

function rendered(line: string, name: string): string {
  return line.replace("{name}", name);
}

const timeGated = GREETINGS.filter(({ time }) => time !== "any").map(({ line }) => rendered(line, "Maya"));
const dayOnly = GREETINGS.filter(({ time }) => time === "day").map(({ line }) => rendered(line, "Maya"));
const moments = [
  [0, 0],
  [4, 59],
  [5, 0],
  [9, 0],
  [21, 59],
  [22, 0],
  [23, 59],
] as const;
const nightOnly = GREETINGS.filter(({ time }) => time === "night").map(({ line }) => rendered(line, "Maya"));

describe("new task greeting", () => {
  test("uses only the first name and stays stable for the same moment", () => {
    const greetings = greetingsAcrossDays("  Maya Rivera  ", 9, 30);

    expect(greetings.some((greeting) => greeting.includes("Maya"))).toBe(true);
    expect(greetings.every((greeting) => !greeting.includes("Rivera"))).toBe(true);
    expect(buildNewTaskGreeting("  Maya Rivera  ", localDate(9))).toBe(greetings[10]);
  });

  test("keeps the day's line across every hour, including 22:00 and 05:00, unless it is time-gated", () => {
    let checkedDays = 0;
    for (let day = 1; day <= 365; day += 1) {
      const noon = buildNewTaskGreeting("Maya", localDate(12, day));
      const lateNight = buildNewTaskGreeting("Maya", localDate(23, day));
      // A time-gated pick swaps at the boundary by design; every other day must hold.
      if (timeGated.includes(noon) || timeGated.includes(lateNight)) continue;
      checkedDays += 1;
      for (const [hour, minute] of moments) {
        expect(buildNewTaskGreeting("Maya", localDate(hour, day, minute))).toBe(noon);
      }
    }
    expect(checkedDays).toBeGreaterThan(300);
  });

  test("rotates lines across days", () => {
    expect(new Set(greetingsAcrossDays("Maya", 13, 8)).size).toBeGreaterThan(1);
  });

  test("shows night-only lines only from 22:00 to 04:59 and day-only lines only outside it", () => {
    const day = [5, 12, 21].flatMap((hour) => greetingsAcrossDays("Maya", hour, 365, hour === 21 ? 59 : 0));
    const night = [22, 0, 4].flatMap((hour) => greetingsAcrossDays("Maya", hour, 365, hour === 4 ? 59 : 0));

    for (const line of nightOnly) {
      expect(day).not.toContain(line);
      expect(night).toContain(line);
    }
    for (const line of dayOnly) {
      expect(night).not.toContain(line);
      expect(day).toContain(line);
    }
  });

  test("reads naturally without a name", () => {
    const greetings = [...greetingsAcrossDays(null, 13), ...greetingsAcrossDays(null, 23)];

    expect(greetings.filter((greeting) => /\{|, ?$|, ?\?$/.test(greeting))).toEqual([]);
    expect(GREETINGS.every(({ line }) => !line.includes("{name}") || line.includes(", {name}"))).toBe(true);
  });

  test("inserts names literally, even with replacement patterns", () => {
    const greetings = greetingsAcrossDays("$&Bo", 13, 60);

    expect(greetings.some((greeting) => greeting.includes("$&Bo"))).toBe(true);
    expect(greetings.filter((greeting) => greeting.includes("{name}"))).toEqual([]);
  });

  test("caps unusually long names so the hero remains usable", () => {
    const greetings = greetingsAcrossDays("ABCDEFGHIJKLMNOPQRSTUVWXYZ Rivera", 19, 30);
    const greeting = greetings.find((line) => line.includes("ABCDEFGHIJKLMNO")) ?? "";

    expect(greeting).toContain("ABCDEFGHIJKLMNO…");
    expect(greeting).not.toContain("PQRSTUVWXYZ");
  });

  test("keeps every curated line compact, distinct, dash-free and without a closing period", () => {
    const lines = GREETINGS.map(({ line }) => line);
    const longest = lines.map((line) => Array.from(rendered(line, "ABCDEFGHIJKLMNO…")).length);

    expect(new Set(lines).size).toBe(lines.length);
    expect(Math.max(...longest)).toBeLessThanOrEqual(50);
    expect(lines.filter((line) => /[–—]/.test(line))).toEqual([]);
    expect(lines.filter((line) => /\.$/.test(line))).toEqual([]);
  });
});
