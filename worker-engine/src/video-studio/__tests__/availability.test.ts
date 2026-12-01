import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { readVideoStudioEnabled, readVideoStudioSettings, writeVideoStudioEnabled } from "../availability.ts";

const ADMIN = "11111111-1111-4111-8111-111111111111";

function poolOf(answer: (sql: string, params: unknown[]) => { rows: unknown[] } | Error) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      const result = answer(sql, params);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as PgPool;
  return { pool, calls };
}

const stored = (enabled: unknown, rest: Record<string, unknown> = {}) => ({
  rows: [{ video_studio_enabled: enabled, updated_by: null, updated_by_name: null, updated_at: null, ...rest }],
});

describe("Video Studio availability setting", () => {
  test("reads who last changed it and when", async () => {
    const at = new Date("2026-11-10T12:00:00Z");
    const { pool } = poolOf(() => stored(true, { updated_by: ADMIN, updated_by_name: "Ada Admin", updated_at: at }));
    expect(await readVideoStudioSettings(pool)).toEqual({
      enabled: true,
      updatedBy: ADMIN,
      updatedByName: "Ada Admin",
      updatedAt: at,
    });
  });

  test("a missing row is off and was never changed", async () => {
    const { pool } = poolOf(() => ({ rows: [] }));
    expect(await readVideoStudioSettings(pool)).toEqual({
      enabled: false,
      updatedBy: null,
      updatedByName: null,
      updatedAt: null,
    });
    expect(await readVideoStudioEnabled(pool)).toBe(false);
  });

  test("only a stored boolean true is on", async () => {
    for (const value of [false, null, undefined, "true", 1, "t"]) {
      const { pool } = poolOf(() => stored(value));
      expect(await readVideoStudioEnabled(pool)).toBe(false);
    }
    const { pool } = poolOf(() => stored(true));
    expect(await readVideoStudioEnabled(pool)).toBe(true);
  });

  test("a failed read is off, never a thrown error", async () => {
    const { pool } = poolOf(() => new Error("connection terminated"));
    expect(await readVideoStudioEnabled(pool)).toBe(false);
    await expect(readVideoStudioSettings(pool)).rejects.toThrow("connection terminated");
  });

  test("writes the switch with its author as typed parameters, then reads it back", async () => {
    const { pool, calls } = poolOf((sql) =>
      sql.includes("INSERT") ? { rows: [] } : stored(true, { updated_by: ADMIN }),
    );
    const saved = await writeVideoStudioEnabled(pool, true, ADMIN);
    expect(saved.enabled).toBe(true);
    expect(saved.updatedBy).toBe(ADMIN);
    expect(calls[0]?.sql).toContain("INSERT INTO video_studio_settings");
    expect(calls[0]?.sql).toContain("ON CONFLICT (id) DO UPDATE");
    expect(calls[0]?.params).toEqual([true, ADMIN]);
  });
});
