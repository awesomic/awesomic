import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/352-apps-usage-payers.sql").text();
const down = await Bun.file("src/db/migrations/352-apps-usage-payers.down.sql").text();
const DB_AVAILABLE = await isDbReachable();
const HASH = "b".repeat(64);

async function seedChat(client: PgClient, opts: { teamless?: boolean } = {}) {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'm352', $2)`, [teamId, `m352-${teamId}`]);
  await client.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'm352', $3)`, [
    userId,
    `m352-${userId}@test.local`,
    teamId,
  ]);
  await client.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'm352')`, [
    taskId,
    opts.teamless ? null : teamId,
    userId,
  ]);
  await client.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', '/tmp')`, [
    sessionId,
    taskId,
  ]);
  return { teamId, userId, sessionId };
}

async function rejects(client: PgClient, sql: string, values: unknown[]): Promise<boolean> {
  await client.query("SAVEPOINT attempt");
  try {
    await client.query(sql, values);
    await client.query("RELEASE SAVEPOINT attempt");
    return false;
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    return true;
  }
}

const INSERT_DETACHED = `INSERT INTO usage_records (user_id, team_id, type, model, input_tokens, output_tokens,
                                                    cost_usd, cost_usd_source, idempotency_key)
                         VALUES ($1, NULL, $2, 'composio:call:gmail:GMAIL_FETCH_EMAILS', 0, 0, 0.0005, 'provider', $3)`;

describe("352 apps usage payers SQL", () => {
  test("the rollback drops the payer table and restores the dictation-only exemption", () => {
    expect(down).toContain("DROP TABLE IF EXISTS app_session_payers");
    expect(down).toContain("DROP TRIGGER IF EXISTS trg_user_app_sessions_payer");
    expect(down).toContain("NEW.type = 'audio_transcription' AND NEW.idempotency_key IS NOT NULL");
    expect(down).not.toMatch(/DELETE\s+FROM\s+usage_records/i);
    expect(up).toContain("NEW.type IN ('audio_transcription', 'connector_usage')");
  });
});

describe.skipIf(!DB_AVAILABLE)("352 apps usage payers (db)", () => {
  test("every Composio session names its payer, and the payer outlives the chat", async () => {
    await withTx(await getTestPool(), async (client) => {
      const chat = await seedChat(client);
      const personal = await seedChat(client, { teamless: true });
      const insert = `INSERT INTO user_app_sessions (agent_session_id, user_id, composio_session_id, toolkits_hash)
                      VALUES ($1, $2, $3, $4)`;
      await client.query(insert, [chat.sessionId, chat.userId, "trs_352_a", HASH]);
      await client.query(insert, [personal.sessionId, personal.userId, "trs_352_p", HASH]);
      // A replaced session keeps the old id's payer too.
      await client.query(`UPDATE user_app_sessions SET composio_session_id = 'trs_352_b' WHERE agent_session_id = $1`, [
        chat.sessionId,
      ]);
      const payers = async () =>
        (
          await client.query<{
            composio_session_id: string;
            user_id: string;
            team_id: string | null;
            chat: string | null;
          }>(
            // Exact ids: in LIKE, `_` matches any character, so 'trs_352_%' also matched another
            // test's committed random `trs_<uuid>` session whose id happened to start with 352.
            `SELECT composio_session_id, user_id, team_id, agent_session_id AS chat FROM app_session_payers
              WHERE composio_session_id = ANY($1::text[]) ORDER BY composio_session_id`,
            [["trs_352_a", "trs_352_b", "trs_352_p"]],
          )
        ).rows;
      expect(await payers()).toEqual([
        { composio_session_id: "trs_352_a", user_id: chat.userId, team_id: chat.teamId, chat: chat.sessionId },
        { composio_session_id: "trs_352_b", user_id: chat.userId, team_id: chat.teamId, chat: chat.sessionId },
        // A team-less chat is paid from the person's own balance, never their team's.
        { composio_session_id: "trs_352_p", user_id: personal.userId, team_id: null, chat: personal.sessionId },
      ]);

      await client.query(`DELETE FROM agent_sessions WHERE id = $1`, [chat.sessionId]);
      expect((await payers()).filter((row) => row.user_id === chat.userId)).toEqual([
        { composio_session_id: "trs_352_a", user_id: chat.userId, team_id: chat.teamId, chat: null },
        { composio_session_id: "trs_352_b", user_id: chat.userId, team_id: chat.teamId, chat: null },
      ]);
    });
  });

  test("a keyed app charge may stand without a chat; other spend still needs one", async () => {
    await withTx(await getTestPool(), async (client) => {
      const chat = await seedChat(client);
      expect(
        await rejects(client, INSERT_DETACHED, [chat.userId, "connector_usage", `connector_usage:${randomUUID()}`]),
      ).toBe(false);
      expect(await rejects(client, INSERT_DETACHED, [chat.userId, "connector_usage", null])).toBe(true);
      expect(await rejects(client, INSERT_DETACHED, [chat.userId, "token", `k:${randomUUID()}`])).toBe(true);
    });
  });

  test("down then up applies cleanly", async () => {
    await withTx(await getTestPool(), async (client) => {
      const chat = await seedChat(client);
      await client.query(down);
      expect(
        await rejects(client, INSERT_DETACHED, [chat.userId, "connector_usage", `connector_usage:${randomUUID()}`]),
      ).toBe(true);
      await client.query(up);
      expect(
        await rejects(client, INSERT_DETACHED, [chat.userId, "connector_usage", `connector_usage:${randomUUID()}`]),
      ).toBe(false);
    });
  });
});
