import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, withTx } from "../../__tests__/setup.ts";

const UP = await Bun.file("src/db/migrations/378-native-push-tokens-session.sql").text();
const DOWN = await Bun.file("src/db/migrations/378-native-push-tokens-session.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("377 native_push_tokens.session_id migration", () => {
  test("binds a token to its session with a cascade and indexes the cascade lookup, replay-safe", () => {
    expect(UP).toContain("ADD COLUMN IF NOT EXISTS session_id UUID REFERENCES sessions(id) ON DELETE CASCADE;");
    expect(UP).toContain(
      "CREATE INDEX IF NOT EXISTS idx_native_push_tokens_session_id ON native_push_tokens(session_id);",
    );
    expect(DOWN).toContain("DROP INDEX IF EXISTS idx_native_push_tokens_session_id;");
    expect(DOWN).toContain("ALTER TABLE native_push_tokens DROP COLUMN IF EXISTS session_id;");
  });

  test.skipIf(!DB_REACHABLE)("deleting a session deletes its tokens and keeps unattributed ones", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(UP); // replay over the applied schema is a no-op
      const userId = randomUUID();
      await client.query("INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'hash')", [
        userId,
        `${userId}@example.test`,
      ]);
      const sessionId = randomUUID();
      await client.query(
        "INSERT INTO sessions (id, user_id, token, expires_at) VALUES ($1, $2, $3, now() + INTERVAL '1 day')",
        [sessionId, userId, `synthetic-${randomUUID()}`],
      );
      await client.query(
        `INSERT INTO native_push_tokens (user_id, token, session_id)
         VALUES ($1, 'synthetic-bound', $2), ($1, 'synthetic-legacy', NULL)`,
        [userId, sessionId],
      );

      await client.query("DELETE FROM sessions WHERE id = $1", [sessionId]);
      const left = await client.query<{ token: string }>("SELECT token FROM native_push_tokens WHERE user_id = $1", [
        userId,
      ]);
      expect(left.rows).toEqual([{ token: "synthetic-legacy" }]);
    });
  });
});
