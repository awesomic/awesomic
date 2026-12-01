import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRecurrence } from "@/scheduling/recurrence.ts";

const WORKER_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const COPIES = [
  ".claude/skills/schedule-management/SKILL.md",
  ".codex/skills/schedule-management/SKILL.md",
  ".opencode/skills/schedule-management/SKILL.md",
  "src/agent/capabilities/skills/schedule-management/SKILL.md",
] as const;

describe("schedule-management skill parity", () => {
  test("keeps all provider copies byte-identical", () => {
    const values = COPIES.map((path) => readFileSync(join(WORKER_ROOT, path), "utf8"));
    const baseline = values[0];
    if (baseline === undefined) throw new Error("schedule-management skill copies are missing");
    for (const value of values.slice(1)) expect(value).toBe(baseline);
  });

  test("every recurrence shape the handbook teaches is one the schedule door accepts", () => {
    const value = readFileSync(join(WORKER_ROOT, COPIES[3]), "utf8");
    const shapes = [...value.matchAll(/`(\{ "kind": [^`]+\})`/g)].map((match) => JSON.parse(match[1] as string));
    expect(shapes.map((shape) => shape.kind)).toEqual(["once", "interval", "daily", "weekly", "monthly", "cron"]);
    for (const shape of shapes) expect(() => parseRecurrence(shape)).not.toThrow();
  });
});
