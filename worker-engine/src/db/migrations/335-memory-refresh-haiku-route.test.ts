import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MEMORY_REFRESH_MODEL, MEMORY_REFRESH_PROVIDER } from "@/memory/memory-refresh-request.ts";

const UP = readFileSync(join(import.meta.dir, "335-memory-refresh-haiku-route.sql"), "utf8");
const DOWN = readFileSync(join(import.meta.dir, "335-memory-refresh-haiku-route.down.sql"), "utf8");

describe("Memory refresh Haiku route migration", () => {
  test("pins the same route the worker sends", () => {
    expect(UP).toContain(`CHECK (provider = '${MEMORY_REFRESH_PROVIDER}')`);
    expect(UP).toContain(`CHECK (model = '${MEMORY_REFRESH_MODEL}')`);
    expect(UP).toContain(`SET DEFAULT '${MEMORY_REFRESH_MODEL}'`);
    expect(UP.indexOf("DROP CONSTRAINT personal_memory_refresh_settings_model_check")).toBeLessThan(
      UP.indexOf("SET provider = 'anthropic', model = 'claude-haiku-5-5'"),
    );
  });

  test("resumes only refresh that paused itself, never a user's own disable", () => {
    const resume = UP.split(";").find((statement) => statement.includes("SET enabled = TRUE")) ?? "";
    expect(resume).toContain("WHERE paused_reason = 'two_consecutive_failures'");
  });

  test("moves the daily window to 04:00 local for rows still on the 02:00 default", () => {
    const move = UP.split(";").find((statement) => statement.includes("SET window_start_minute = 240")) ?? "";
    expect(move).toContain("WHERE window_start_minute = 120");
    expect(UP).toContain("ALTER COLUMN window_start_minute SET DEFAULT 240");
    expect(DOWN).toContain("ALTER COLUMN window_start_minute SET DEFAULT 120");
  });

  test("down restores the Cursor pin without re-pausing anyone", () => {
    expect(DOWN).toContain("CHECK (model = 'cursor/gemini-3.7-flash-high')");
    expect(DOWN).not.toContain("paused_reason");
  });
});
