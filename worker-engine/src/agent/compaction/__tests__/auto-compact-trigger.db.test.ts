import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "../../../__tests__/setup.ts";
import { estimateSessionContextTokens, shouldAutoCompact } from "../auto-compact-trigger.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("estimateSessionContextTokens", () => {
  async function seedSession(client: PgClient, provider = "claude"): Promise<string> {
    const teamId = randomUUID();
    const userId = randomUUID();
    const taskId = randomUUID();
    const sessionId = randomUUID();
    await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'ctx estimate', $2)`, [
      teamId,
      `ctx-estimate-${teamId}`,
    ]);
    await client.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'ctx estimate', $3)`,
      [userId, `ctx-estimate-${userId}@test.local`, teamId],
    );
    await client.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'ctx estimate')`, [
      taskId,
      teamId,
      userId,
    ]);
    await client.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, $3, '/tmp/ctx-estimate')`,
      [sessionId, taskId, provider],
    );
    return sessionId;
  }

  async function addMessage(
    client: PgClient,
    sessionId: string,
    seq: number,
    messageType: string,
    content: Record<string, unknown>,
    options: { subagentId?: string; createdAt?: string } = {},
  ): Promise<void> {
    await client.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, subagent_id, created_at)
       VALUES ($1, $2, $3, 'assistant', $4, $5::jsonb, $6, COALESCE($7::timestamptz, now()))`,
      [
        randomUUID(),
        sessionId,
        seq,
        messageType,
        JSON.stringify(content),
        options.subagentId ?? null,
        options.createdAt ?? null,
      ],
    );
  }

  /** Characters the stored JSONB renders to — what the estimate counts. */
  async function renderedChars(client: PgClient, content: Record<string, unknown>): Promise<number> {
    const { rows } = await client.query<{ chars: number }>(`SELECT char_length($1::jsonb::text) AS chars`, [
      JSON.stringify(content),
    ]);
    return Number(rows[0]?.chars ?? 0);
  }

  test("uses the provider's own report and ignores billed usage entirely", async () => {
    await withTx(await getTestPool(), async (client) => {
      const sessionId = await seedSession(client);
      // The 2026-10-07 shape: cold-cache turns re-wrote the prefix so often that
      // the billed sum reached 2.0M on a 179k context. Billed usage must not move
      // the measurement at all.
      await client.query(
        `INSERT INTO usage_records (
           session_id, type, model, input_tokens, cache_creation_input_tokens,
           cache_read_input_tokens, output_tokens, recorded_at
         ) VALUES ($1, 'token', 'claude-opus-5-5', 40000, 1800000, 9000000, 160000, now())`,
        [sessionId],
      );
      await client.query(
        `UPDATE agent_sessions SET last_context_tokens = 178800, last_context_tokens_at = now() WHERE id = $1`,
        [sessionId],
      );

      const size = await estimateSessionContextTokens(client as unknown as PgPool, sessionId);
      expect(size).toEqual({ tokens: 178_800, source: "observed" });
      expect(shouldAutoCompact(size.tokens, 900_000)).toBe(false);
    });
  });

  // Cursor reports no per-request usage, and any provider can have a turn that
  // measured nothing — the worker then writes null. The size comes from the
  // transcript, never from the billed usage the old trigger summed.
  test("without an observation, estimates from the root transcript and not from billed usage", async () => {
    await withTx(await getTestPool(), async (client) => {
      const sessionId = await seedSession(client, "cursor");
      const message = { type: "message", text: "x".repeat(4_000) };
      const toolResult = { type: "tool_result", output: "y".repeat(8_000) };
      await addMessage(client, sessionId, 1, "message", message);
      await addMessage(client, sessionId, 2, "tool_result", toolResult);
      // Not part of the root window: a subagent's own rows and Studio bookkeeping.
      await addMessage(
        client,
        sessionId,
        3,
        "message",
        { type: "message", text: "z".repeat(40_000) },
        {
          subagentId: "task-1",
        },
      );
      await addMessage(client, sessionId, 4, "lifecycle", { type: "lifecycle", note: "w".repeat(40_000) });
      await client.query(
        `INSERT INTO usage_records (session_id, type, model, input_tokens, cache_creation_input_tokens, output_tokens, recorded_at)
         VALUES ($1, 'token', 'cursor/composer-2.5', 900000, 900000, 900000, now())`,
        [sessionId],
      );

      const chars = (await renderedChars(client, message)) + (await renderedChars(client, toolResult));
      const size = await estimateSessionContextTokens(client as unknown as PgPool, sessionId);
      expect(size).toEqual({ tokens: Math.ceil(chars / 4), source: "transcript_estimate" });
    });
  });

  test("a cleared observation defers to the transcript instead of reusing a stale number", async () => {
    await withTx(await getTestPool(), async (client) => {
      const sessionId = await seedSession(client);
      await client.query(
        `UPDATE agent_sessions SET last_context_tokens = 20000, last_context_tokens_at = now() WHERE id = $1`,
        [sessionId],
      );
      await addMessage(client, sessionId, 1, "message", { type: "message", text: "a".repeat(800_000) });

      // Still the stale 20k while the observation stands...
      expect(await estimateSessionContextTokens(client as unknown as PgPool, sessionId)).toEqual({
        tokens: 20_000,
        source: "observed",
      });

      // ...and the grown transcript once a turn that measured nothing clears it.
      await client.query(`UPDATE agent_sessions SET last_context_tokens = NULL WHERE id = $1`, [sessionId]);
      const size = await estimateSessionContextTokens(client as unknown as PgPool, sessionId);
      expect(size.source).toBe("transcript_estimate");
      expect(size.tokens).toBeGreaterThan(200_000);
      expect(shouldAutoCompact(size.tokens, 180_000)).toBe(true);
    });
  });

  test("after a compaction, ignores the older observation and counts only from the boundary's recap on", async () => {
    await withTx(await getTestPool(), async (client) => {
      const sessionId = await seedSession(client, "codex");
      await client.query(
        `UPDATE agent_sessions
            SET last_context_tokens = 190000, last_context_tokens_at = '2026-08-05T10:00:00Z'
          WHERE id = $1`,
        [sessionId],
      );
      await addMessage(
        client,
        sessionId,
        1,
        "message",
        { type: "message", text: "old".repeat(200_000) },
        {
          createdAt: "2026-08-05T09:59:00Z",
        },
      );
      const boundary = { type: "compact_boundary", summary: "recap ".repeat(100) };
      await addMessage(client, sessionId, 2, "compact_boundary", boundary, { createdAt: "2026-08-05T10:01:00Z" });
      const reply = { type: "message", text: "new reply" };
      await addMessage(client, sessionId, 3, "message", reply, { createdAt: "2026-08-05T10:02:00Z" });

      const chars = (await renderedChars(client, boundary)) + (await renderedChars(client, reply));
      const size = await estimateSessionContextTokens(client as unknown as PgPool, sessionId);
      expect(size).toEqual({ tokens: Math.ceil(chars / 4), source: "transcript_estimate" });
    });
  });
});
