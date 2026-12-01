import { describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";
import { attentionOnlyAgentMessagePredicateSql } from "../../lib/readable-chat-message.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/317-agent-messages-session-attention-index.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file(
  "src/db/migrations/317-agent-messages-session-attention-index.down.sql",
).text();
const DB_REACHABLE = await isDbReachable();

const INDEX_NAME = "agent_messages_session_attention_idx";

function flat(sql: string): string {
  return sql.replace(/\s+/g, " ");
}

describe("317-agent-messages-session-attention-index migration", () => {
  test("creates exactly the index the down migration drops", () => {
    const created = [...MIGRATION_SQL.matchAll(/CREATE INDEX (\w+)/g)].map((m) => m[1]);
    const dropped = [...MIGRATION_DOWN_SQL.matchAll(/DROP INDEX IF EXISTS (\w+)/g)].map((m) => m[1]);
    expect(created).toEqual([INDEX_NAME]);
    expect(dropped).toEqual([INDEX_NAME]);
    expect(MIGRATION_SQL).not.toContain("CONCURRENTLY");
  });

  test("the index predicate is the attention predicate the unread laterals use", () => {
    // Widen the attention set in lib/readable-chat-message.ts and this fails:
    // the index would stop matching and the rail would walk every session row.
    const predicate = attentionOnlyAgentMessagePredicateSql("am").replace("am.", "");
    expect(flat(MIGRATION_SQL)).toContain(`ON agent_messages (session_id, created_at DESC) WHERE ${predicate};`);
  });

  /**
   * With sequential scans off, PostgreSQL still refuses a partial index whose
   * predicate the query does not imply, so the index in the plan proves the
   * predicates match.
   */
  test.skipIf(!DB_REACHABLE)("the newest-attention-row lookup uses the partial index", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const { rows } = await client.query<{ "QUERY PLAN": string }>(
        `EXPLAIN SELECT am.created_at
           FROM agent_messages am
          WHERE am.session_id = '00000000-0000-0000-0000-000000000000'::uuid
            AND ${attentionOnlyAgentMessagePredicateSql("am")}
          ORDER BY am.created_at DESC
          LIMIT 1`,
      );
      const plan = rows.map((r) => r["QUERY PLAN"]).join("\n");
      expect(plan).toContain(INDEX_NAME);
      expect(plan).not.toContain("Seq Scan on agent_messages");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
