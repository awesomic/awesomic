import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, withTx } from "@/__tests__/setup.ts";
import type { PgPool } from "@/db/pool.ts";
import { createTurnFailureStore, TURN_ATTEMPT_CLAIM_OPTION } from "@/queue/turn-failure-store.ts";

const DB_AVAILABLE = await isDbReachable();
const describeDatabase = DB_AVAILABLE ? describe : describe.skip;

describe("createTurnFailureStore", () => {
  test("records only a valid durable trigger and exact failed attempt", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(sql: string, params: unknown[]) {
        calls.push({ sql, params });
        return { rows: [{ id: "session-1" }] };
      },
    } as unknown as PgPool;
    const store = createTurnFailureStore(pool);

    expect(await store.recordFailure("session-1", "message-1", 2, "cli_missing")).toBe(true);
    expect(TURN_ATTEMPT_CLAIM_OPTION).toBe("turn_attempt_claim");
    expect(calls[0]?.sql).toContain("trigger.role = 'user'");
    expect(calls[0]?.sql).toContain("COALESCE(sessions.provider_options, '{}'::jsonb)");
    expect(calls[0]?.sql).toContain("'attempt_index', $3::integer");
    expect(calls[0]?.sql).toContain("newer.seq > trigger.seq");
    expect(calls[0]?.params).toEqual(["session-1", "message-1", 2, "cli_missing", "turn_attempt_claim"]);
    expect(await store.recordFailure("session-1", "message-1", 0, "cli_missing")).toBe(false);
    expect(calls).toHaveLength(1);
  });

  test("loads closed durable evidence and parses the attempt index", async () => {
    const pool = {
      async query(sql: string, params: unknown[]) {
        expect(sql).toContain("usage.raw_usage_json->>'message_id'");
        expect(sql).toContain("AND id = $2");
        expect(sql).toContain("retry.value->>'message_id' = $4::text");
        expect(sql).toContain("usage.raw_usage_json->>'message_id' = $4::text");
        expect(sql).toContain("effect.message_type IN ('tool_use', 'tool_result', 'file_write', 'sub_agent')");
        expect(sql).toContain("newer.seq > agent_messages.seq");
        expect(params).toEqual(["session-1", "message-1", TURN_ATTEMPT_CLAIM_OPTION, "message-1"]);
        return {
          rows: [
            {
              trigger_message_exists: true,
              has_failure_marker: true,
              attempt_index: "3",
              failure_class: "spawn_failure",
              has_transcript_side_effects: false,
              has_token_usage: false,
            },
          ],
        };
      },
    } as unknown as PgPool;

    expect(await createTurnFailureStore(pool).loadEvidence("session-1", "message-1")).toEqual({
      triggerMessageExists: true,
      hasFailureMarker: true,
      failedAttemptIndex: 3,
      failureClass: "spawn_failure",
      hasTranscriptSideEffects: false,
      hasTokenUsage: false,
    });
  });

  test("fails closed when the evidence row is absent or malformed", async () => {
    const pool = {
      async query() {
        return { rows: [] };
      },
    } as unknown as PgPool;

    expect(await createTurnFailureStore(pool).loadEvidence("session-1", "message-1")).toEqual({
      triggerMessageExists: false,
      hasFailureMarker: false,
      failedAttemptIndex: null,
      failureClass: null,
      hasTranscriptSideEffects: false,
      hasTokenUsage: false,
    });
  });
});

describeDatabase("createTurnFailureStore (real postgres)", () => {
  test("loads UUID message evidence and JSON text message IDs without a type mismatch", async () => {
    await withTx(await getTestPool(), async (client) => {
      const teamId = randomUUID();
      const userId = randomUUID();
      const taskId = randomUUID();
      const sessionId = randomUUID();
      const messageId = randomUUID();
      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'turn failure store', $2)`, [
        teamId,
        `turn-failure-store-${teamId}`,
      ]);
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`,
        [userId, `turn-failure-store-${userId}@test.local`, teamId],
      );
      await client.query(
        `INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'turn failure store', $2, $3)`,
        [taskId, teamId, userId],
      );
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', '/tmp')`,
        [sessionId, taskId],
      );
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', '{}'::jsonb)`,
        [messageId, sessionId],
      );
      await client.query(
        `INSERT INTO usage_records (session_id, user_id, team_id, type, model, input_tokens, output_tokens, cost_usd, cost_usd_source, raw_usage_json)
         VALUES ($1, $2, $3, 'token', 'test', 1, 1, 0, 'local_estimate', jsonb_build_object('message_id', $4::text))`,
        [sessionId, userId, teamId, messageId],
      );

      const store = createTurnFailureStore(client as unknown as PgPool);
      expect(await store.recordFailure(sessionId, messageId, 2, "cli_missing")).toBe(true);
      expect(await store.loadEvidence(sessionId, messageId)).toEqual({
        triggerMessageExists: true,
        hasFailureMarker: true,
        failedAttemptIndex: 2,
        failureClass: "cli_missing",
        hasTranscriptSideEffects: false,
        hasTokenUsage: true,
      });
    });
  });
  test("records and loads retry evidence for a queued question-answer turn", async () => {
    await withTx(await getTestPool(), async (client) => {
      const teamId = randomUUID();
      const userId = randomUUID();
      const taskId = randomUUID();
      const sessionId = randomUUID();
      const askedId = randomUUID();
      const answerId = randomUUID();
      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'turn failure answer', $2)`, [
        teamId,
        `turn-failure-answer-${teamId}`,
      ]);
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`,
        [userId, `turn-failure-answer-${userId}@test.local`, teamId],
      );
      await client.query(
        `INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'turn failure answer', $2, $3)`,
        [taskId, teamId, userId],
      );
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', '/tmp')`,
        [sessionId, taskId],
      );
      await client.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $3, 1, 'user', 'message', '{}'::jsonb),
                ($2, $3, 2, 'user', 'agent_answer', '{"type":"agent_answer"}'::jsonb)`,
        [askedId, answerId, sessionId],
      );

      const store = createTurnFailureStore(client as unknown as PgPool);
      expect(await store.recordFailure(sessionId, answerId, 1, "spawn_failure")).toBe(true);
      expect(await store.loadEvidence(sessionId, answerId)).toMatchObject({
        triggerMessageExists: true,
        hasFailureMarker: true,
        failedAttemptIndex: 1,
        failureClass: "spawn_failure",
      });
    });
  });
});
