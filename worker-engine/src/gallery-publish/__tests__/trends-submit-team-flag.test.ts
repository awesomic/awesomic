import { describe, expect, test } from "bun:test";
import { ForbiddenError } from "@/shared/errors.ts";
import {
  assertTrendsSubmitEnabled,
  isTrendsSubmitEnabled,
  TRENDS_SUBMIT_FORBIDDEN_MESSAGE,
  TRENDS_SUBMIT_TEAM_FLAG,
} from "../trends-submit-team-flag.ts";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";

function flagPool(enabled: boolean | undefined) {
  const calls: Array<{ sql: string; params: unknown[] | undefined }> = [];
  const pool = {
    async query(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      return { rows: enabled === undefined ? [] : [{ enabled }], rowCount: enabled === undefined ? 0 : 1 };
    },
  };
  return { pool: pool as never, calls };
}

describe("trends submit team flag", () => {
  test("the wire key is trends_submit", () => {
    expect(TRENDS_SUBMIT_TEAM_FLAG).toBe("trends_submit");
  });

  test("reads the caller's active team flag as a strict JSON true", async () => {
    const { pool, calls } = flagPool(true);
    expect(await isTrendsSubmitEnabled(pool, TEAM_ID)).toBe(true);
    expect(calls[0]?.sql).toContain("feature_flags -> 'trends_submit' = 'true'::jsonb");
    expect(calls[0]?.params).toEqual([TEAM_ID]);
  });

  test("off when the flag is off, the team is missing, or there is no active team", async () => {
    expect(await isTrendsSubmitEnabled(flagPool(false).pool, TEAM_ID)).toBe(false);
    expect(await isTrendsSubmitEnabled(flagPool(undefined).pool, TEAM_ID)).toBe(false);
    const noTeam = flagPool(true);
    expect(await isTrendsSubmitEnabled(noTeam.pool, null)).toBe(false);
    expect(noTeam.calls).toHaveLength(0);
  });

  test("assert throws a 403 with a human message when off", async () => {
    const err = await assertTrendsSubmitEnabled(flagPool(false).pool, TEAM_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect((err as ForbiddenError).message).toBe(TRENDS_SUBMIT_FORBIDDEN_MESSAGE);
    await expect(assertTrendsSubmitEnabled(flagPool(true).pool, TEAM_ID)).resolves.toBeUndefined();
  });
});
