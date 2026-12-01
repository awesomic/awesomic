import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";
import { maybeRecordTurnResult } from "../turn-result-updater.ts";

/**
 * The SQL that picks a turn's files and stores its result, run against PostgreSQL: the unit tests
 * stub the pool, so a wrong span bound or JSONB operator there would still pass. The two tables the
 * query reads are built in a throwaway schema with the columns it touches.
 */
const DB_REACHABLE = await isDbReachable();

describe("turn result updater against PostgreSQL", () => {
  test.skipIf(!DB_REACHABLE)(
    "counts the chat's own and a native sub-agent's writes, not an isolated copy's or the next turn's, and stores once",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `turn_result_${randomUUID().replaceAll("-", "")}`;
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET LOCAL search_path TO ${schema}, public`);
        await client.query(`CREATE TABLE agent_messages (
          id UUID PRIMARY KEY,
          session_id UUID NOT NULL,
          seq BIGINT NOT NULL,
          role TEXT NOT NULL,
          message_type TEXT NOT NULL,
          content JSONB NOT NULL,
          subagent_id TEXT
        )`);
        await client.query(`CREATE TABLE agent_turn_settlements (
          session_id UUID NOT NULL,
          turn_id UUID NOT NULL,
          reply_message_id UUID,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);

        const sessionId = randomUUID();
        const turnId = randomUUID();
        const replyId = randomUUID();
        let seq = 0;
        const row = async (
          id: string,
          role: string,
          messageType: string,
          content: unknown,
          subagentId: string | null = null,
        ) => {
          seq += 1;
          await client.query(
            `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, subagent_id)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
            [id, sessionId, seq, role, messageType, JSON.stringify(content), subagentId],
          );
        };
        const write = (path: string, extra: Record<string, unknown> = {}) => ({
          type: "file_write",
          path,
          size: 10,
          mimeType: "text/html",
          deletedAt: null,
          ...extra,
        });
        await row(turnId, "user", "message", { type: "message", role: "user", text: "build a site" });
        await row(randomUUID(), "system", "file_write", write("index.html"));
        // Claude's own sub-agent: it works in the project folder and nothing marks its write.
        await row(randomUUID(), "system", "file_write", write("native/about.html", { subagentId: "task-1" }), "task-1");
        // A Studio sub-agent that worked on a throwaway copy: the runner marked its write.
        await row(
          randomUUID(),
          "system",
          "file_write",
          write("copy/hidden.html", { subagentId: "copy-1", isolatedWorkspace: true }),
          "copy-1",
        );
        await row(replyId, "assistant", "message", { type: "message", role: "assistant", text: "Site is ready." });
        // The next typed turn: its writes belong to the next reply.
        await row(randomUUID(), "user", "message", { type: "message", role: "user", text: "more" });
        await row(randomUUID(), "system", "file_write", write("next.html"));
        await client.query(
          `INSERT INTO agent_turn_settlements (session_id, turn_id, reply_message_id) VALUES ($1, $2, $3)`,
          [sessionId, turnId, replyId],
        );

        const published: unknown[] = [];
        const deps = {
          pool: { query: (sql: string, params?: unknown[]) => client.query(sql, params) },
          bus: { publishSide: (_sessionId: string, event: unknown) => void published.push(event) },
        };

        const stored = await maybeRecordTurnResult(deps as never, {
          sessionId,
          terminalStatus: "idle",
          turnMessageId: turnId,
        });

        expect(stored?.messageId).toBe(replyId);
        expect(stored?.result).toMatchObject({
          kind: "website",
          main: { path: "index.html", count: 2 },
          files: ["index.html", "native/about.html"],
          extraFiles: 0,
        });
        const reply = await client.query<{ content: { result?: { files: string[] } } }>(
          "SELECT content FROM agent_messages WHERE id = $1",
          [replyId],
        );
        expect(reply.rows[0]?.content.result?.files).toEqual(["index.html", "native/about.html"]);
        expect(published).toHaveLength(1);

        // Stored once: a second run finds the result already there and writes and publishes nothing.
        const again = await maybeRecordTurnResult(deps as never, {
          sessionId,
          terminalStatus: "idle",
          turnMessageId: turnId,
        });
        expect(again).toBeNull();
        expect(published).toHaveLength(1);
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    },
  );
});
