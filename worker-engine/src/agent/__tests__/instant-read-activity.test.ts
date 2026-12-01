import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, withTx } from "@/__tests__/setup.ts";
import { persistInstantRead } from "@/agent/instant-read.ts";
import type { PgPool } from "@/db/pool.ts";
import { AGENT_BOOT_NOTE_KIND_INSTANT_READ, AGENT_EVENT_TYPE_BOOT_NOTE } from "@/shared/types/events.ts";

const DB_AVAILABLE = await isDbReachable();
const describeDb = DB_AVAILABLE ? describe : describe.skip;

describeDb("persistInstantRead chat activity", () => {
  test("the early answer advances session recency and the chat's Recents activity", async () => {
    await withTx(await getTestPool(), async (client) => {
      const teamId = randomUUID();
      const userId = randomUUID();
      const taskId = randomUUID();
      const sessionId = randomUUID();
      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'ir', $2)`, [teamId, `ir-${teamId}`]);
      await client.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'ir', $3)`, [
        userId,
        `ir-${userId}@test.local`,
        teamId,
      ]);
      await client.query(
        `INSERT INTO tasks (id, team_id, created_by, title, updated_at) VALUES ($1, $2, $3, 'ir', '2026-01-01T00:00:00Z')`,
        [taskId, teamId, userId],
      );
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, updated_at)
         VALUES ($1, $2, 'claude', '/tmp', 'running', '2026-01-01T00:00:00Z')`,
        [sessionId, taskId],
      );

      const envelope = await persistInstantRead(client as unknown as PgPool, {
        id: randomUUID(),
        session_id: sessionId,
        role: "system",
        message_type: AGENT_EVENT_TYPE_BOOT_NOTE,
        content: { kind: AGENT_BOOT_NOTE_KIND_INSTANT_READ, text: "A launch page.", turn_id: "t1" },
        parent_id: null,
        subagent_id: null,
      });
      expect(envelope).not.toBeNull();

      const row = (
        await client.query<{ last_message_at: Date; last_activity_at: Date }>(
          `SELECT s.last_message_at, t.last_activity_at
             FROM agent_sessions s JOIN tasks t ON t.id = s.task_id
            WHERE s.id = $1`,
          [sessionId],
        )
      ).rows[0]!;
      expect(row.last_message_at.getTime()).toBe(new Date(envelope!.created_at).getTime());
      expect(row.last_activity_at.getTime()).toBeGreaterThan(new Date("2026-01-01T00:00:00Z").getTime());
    });
  });
});
