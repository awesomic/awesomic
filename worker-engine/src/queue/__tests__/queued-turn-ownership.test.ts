import { describe, expect, test } from "bun:test";
import { refreshQueuedTurnClaim } from "../queued-turn-ownership.ts";

describe("refreshQueuedTurnClaim", () => {
  test("uses the prior claim as a CAS fence and writes the picked-up user id", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rowCount: 1, rows: [] };
      },
    };

    await expect(
      refreshQueuedTurnClaim({
        pool: pool as never,
        sessionId: "session-a",
        turnId: "message-b",
        priorClaim: "message-a",
      }),
    ).resolves.toBe(true);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("to_jsonb($3::text)");
    expect(calls[0]?.sql).toContain("provider_options ->> $2 IS NOT DISTINCT FROM $4");
    expect(calls[0]?.sql).toContain("WHERE id = $3");
    expect(calls[0]?.params).toEqual(["session-a", "studio_turn_claim_message_id", "message-b", "message-a"]);
  });

  test("reports a newer-claim race as not owned", async () => {
    const pool = { query: async () => ({ rowCount: 0, rows: [] }) };
    await expect(
      refreshQueuedTurnClaim({
        pool: pool as never,
        sessionId: "session-a",
        turnId: "message-b",
        priorClaim: "message-a",
      }),
    ).resolves.toBe(false);
  });
});
