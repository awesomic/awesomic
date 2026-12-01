import { describe, expect, test } from "bun:test";
import { explainWithOnlyIndexes } from "../../__tests__/query-plan.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";
import { CHAT_MESSAGE_JOINS, readableAgentMessagePredicateSql } from "../../lib/readable-chat-message.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/231-task-list-message-preview-index.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file("src/db/migrations/231-task-list-message-preview-index.down.sql").text();
const TASK_DB_SRC = await Bun.file("src/api/task-db.ts").text();
const SIDEBAR_SRC = await Bun.file("src/api/routes/sidebar-navigation.ts").text();
const DB_REACHABLE = await isDbReachable();

const INDEX_NAME = "agent_messages_session_message_idx";

/** Collapse whitespace so SQL formatting differences never fail a parity check. */
function flat(sql: string): string {
  return sql.replace(/\s+/g, " ");
}

describe("231-task-list-message-preview-index migration", () => {
  test("creates exactly the index the down migration drops", () => {
    const created = [...MIGRATION_SQL.matchAll(/CREATE INDEX (\w+)/g)].map((m) => m[1]);
    const dropped = [...MIGRATION_DOWN_SQL.matchAll(/DROP INDEX IF EXISTS (\w+)/g)].map((m) => m[1]);
    expect(created).toEqual([INDEX_NAME]);
    expect(dropped).toEqual([INDEX_NAME]);
  });

  test("every reader of the transcript still filters on the predicate the partial index is built for", () => {
    // The preview laterals in the chat list and the unread lateral in the
    // sidebar rail all restrict to `message` rows of one session. Drop or widen
    // any of those predicates and the planner silently stops using this index,
    // putting production back on the scan that OOMed it.
    //
    // The predicate itself moved into `lib/readable-chat-message.ts` so the two
    // projections cannot drift apart; this asserts the shared rule still opens
    // with `message_type`, and that both readers go through it.
    expect(flat(readableAgentMessagePredicateSql("am"))).toStartWith("am.message_type = 'message'");
    expect(TASK_DB_SRC).toContain('readableAgentMessagePredicateSql("am")');
    expect(flat(TASK_DB_SRC)).toContain("WHERE s.task_id = t.id");
    // The rail reads the shared content-clock joins, which carry the predicate per session.
    expect(SIDEBAR_SRC).toMatch(/\$\{CHAT_MESSAGE_JOINS\}/);
    expect(flat(CHAT_MESSAGE_JOINS)).toContain(
      `WHERE am.session_id = live_session.id AND ${flat(readableAgentMessagePredicateSql("am"))}`,
    );
    expect(flat(MIGRATION_SQL)).toContain(
      "ON agent_messages (session_id, created_at DESC) WHERE message_type = 'message'",
    );
  });

  test("the rail and the task list ask the same question about what is readable", () => {
    // A chat that reads unread in the rail and read in Recents is the same bug
    // the unread marker was fixed for, one surface over. Neither projection may
    // reach for `agent_sessions.last_message_at`: that clock advances on tool
    // and lifecycle rows too.
    for (const source of [TASK_DB_SRC, SIDEBAR_SRC]) {
      expect(source).toContain('from "@/lib/readable-chat-message.ts"');
    }
    expect(TASK_DB_SRC).toContain('readableTaskMessagePredicateSql("tm")');
    expect(flat(CHAT_MESSAGE_JOINS)).toContain("FROM task_messages tm");
    expect(flat(CHAT_MESSAGE_JOINS)).not.toContain("MAX(live_session.last_message_at)");
  });

  test("no index is created CONCURRENTLY", () => {
    // migrate.ts wraps every migration in BEGIN/COMMIT, and CREATE INDEX
    // CONCURRENTLY cannot run inside a transaction block.
    expect(MIGRATION_SQL).not.toContain("CONCURRENTLY");
  });

  test.skipIf(!DB_REACHABLE)("the index exists after migrations apply", async () => {
    const pool = await getTestPool();
    const { rows } = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1`,
      [INDEX_NAME],
    );
    expect(rows.map((r) => r.indexname)).toEqual([INDEX_NAME]);
  });

  /**
   * For a *partial* index, PostgreSQL refuses the index unless the query
   * predicate implies the index predicate, so the index appearing here is
   * proof the predicates still match rather than proof the index exists.
   *
   * The plan runs with only this index (explainWithOnlyIndexes) and with bitmap
   * scans off, because the claim is the ordered index scan the LIMIT 1 rides
   * on. In the shared lane database the planner once chose a backward scan of
   * agent_messages_session_created_idx with a message_type filter, an equally
   * valid plan that said nothing about this index.
   */
  test.skipIf(!DB_REACHABLE)("the newest-message preview lookup uses the partial index", async () => {
    const plan = await explainWithOnlyIndexes(
      "agent_messages",
      [INDEX_NAME],
      `SELECT am.created_at
         FROM agent_messages am
        WHERE am.session_id = '00000000-0000-0000-0000-000000000000'::uuid
          AND am.message_type = 'message'
        ORDER BY am.created_at DESC
        LIMIT 1`,
      ["enable_bitmapscan"],
    );
    // An ordered (index-only) scan of this index, not a bitmap scan plus a sort.
    expect(plan).toMatch(new RegExp(`Index (Only )?Scan using ${INDEX_NAME} `));
    expect(plan).not.toContain("Seq Scan on agent_messages");
    expect(plan).not.toContain("SubPlan");
  });
});
