import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const table = await Bun.file("src/db/migrations/402-user-marketing-visitors.sql").text();
const up = await Bun.file("src/db/migrations/404-user-marketing-visitors-sync.sql").text();
const down = await Bun.file("src/db/migrations/404-user-marketing-visitors-sync.down.sql").text();
const available = await isDbReachable();

describe("user marketing visitors sync migration", () => {
  test.skipIf(!available)(
    "makes existing pairs due at once, allows only the named skip reasons, indexes the waiting pairs, and rolls back",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `mktvid404_${randomUUID().replaceAll("-", "")}`;
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET LOCAL search_path TO ${schema}`);
        await client.query("CREATE TABLE users (id UUID PRIMARY KEY)");
        await client.query(table);
        const [userId, before, after] = [randomUUID(), randomUUID(), randomUUID()];
        await client.query("INSERT INTO users (id) VALUES ($1)", [userId]);
        // A pair recorded before this migration: due at once, never failed, not skipped.
        await client.query(
          "INSERT INTO user_marketing_visitors (user_id, visitor_uuid, link_method) VALUES ($1, $2, 'register')",
          [userId, before],
        );
        await client.query(up);
        await client.query(up);
        await client.query(
          "INSERT INTO user_marketing_visitors (user_id, visitor_uuid, link_method) VALUES ($1, $2, 'sign_in')",
          [userId, after],
        );
        const rows = await client.query(
          `SELECT visitor_uuid::text, sync_attempts, sync_skipped_reason, next_sync_at <= now() AS due
             FROM user_marketing_visitors ORDER BY linked_at, visitor_uuid`,
        );
        expect(rows.rows.sort((a, b) => a.visitor_uuid.localeCompare(b.visitor_uuid))).toEqual(
          [
            { visitor_uuid: before, sync_attempts: 0, sync_skipped_reason: null, due: true },
            { visitor_uuid: after, sync_attempts: 0, sync_skipped_reason: null, due: true },
          ].sort((a, b) => a.visitor_uuid.localeCompare(b.visitor_uuid)),
        );

        // The one reason the sender writes (marketing-visitor-sync.ts `USER_LIMIT`); its db test writes it.
        const check = await client.query<{ def: string }>(
          `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
            WHERE conname = 'user_marketing_visitors_sync_skipped_reason_check'
              AND connamespace = $1::regnamespace`,
          [schema],
        );
        expect(check.rows).toHaveLength(1);
        const allowed = [...check.rows[0]!.def.matchAll(/'([a-z_]+)'::text/g)].map((match) => match[1]);
        expect(allowed).toEqual(["user_limit"]);
        await client.query("SAVEPOINT bad_reason");
        await expect(
          client.query("UPDATE user_marketing_visitors SET sync_skipped_reason = 'spam' WHERE visitor_uuid = $1", [
            before,
          ]),
        ).rejects.toThrow(/sync_skipped_reason_check/);
        await client.query("ROLLBACK TO SAVEPOINT bad_reason");

        const index = await client.query<{ def: string }>(
          `SELECT pg_get_indexdef(i.indexrelid) AS def FROM pg_index i
             JOIN pg_class c ON c.oid = i.indexrelid
            WHERE c.relname = 'user_marketing_visitors_sync_waiting_idx' AND c.relnamespace = $1::regnamespace`,
          [schema],
        );
        expect(index.rows[0]?.def).toContain("WHERE ((synced_at IS NULL) AND (sync_skipped_reason IS NULL))");

        await client.query(down);
        await client.query(down);
        const columns = await client.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns
            WHERE table_schema = $1 AND table_name = 'user_marketing_visitors' ORDER BY column_name`,
          [schema],
        );
        expect(columns.rows.map((row) => row.column_name)).toEqual([
          "link_method",
          "linked_at",
          "synced_at",
          "user_id",
          "visitor_uuid",
        ]);
        expect(
          (await client.query("SELECT to_regclass('user_marketing_visitors_sync_waiting_idx') AS t")).rows,
        ).toEqual([{ t: null }]);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    },
  );
});
