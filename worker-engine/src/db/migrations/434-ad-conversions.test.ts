import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/434-ad-conversions.sql").text();
const down = await Bun.file("src/db/migrations/434-ad-conversions.down.sql").text();
const available = await isDbReachable();

describe("ad conversions migration", () => {
  test.skipIf(!available)(
    "keeps one conversion per platform, event and account, one account per click, due at once, admits only known platforms and events, goes with the user, and rolls back",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `adconv434_${randomUUID().replaceAll("-", "")}`;
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET LOCAL search_path TO ${schema}`);
        await client.query("CREATE TABLE users (id UUID PRIMARY KEY)");
        await client.query(up);
        await client.query(up);

        const userId = randomUUID();
        await client.query("INSERT INTO users (id) VALUES ($1)", [userId]);
        await client.query(
          "INSERT INTO ad_conversions (platform, event, user_id) VALUES ('linkedin', 'account_created', $1)",
          [userId],
        );
        const row = await client.query(
          `SELECT click_id, attempts, sent_at, rejected_at, last_error,
                  next_attempt_at <= now() AS due, happened_at IS NOT NULL AS has_happened_at
             FROM ad_conversions WHERE user_id = $1`,
          [userId],
        );
        expect(row.rows).toEqual([
          {
            click_id: null,
            attempts: 0,
            sent_at: null,
            rejected_at: null,
            last_error: null,
            due: true,
            has_happened_at: true,
          },
        ]);

        const rejects = async (sql: string, params: unknown[], pattern: RegExp) => {
          await client.query("SAVEPOINT attempt");
          await expect(client.query(sql, params)).rejects.toThrow(pattern);
          await client.query("ROLLBACK TO SAVEPOINT attempt");
        };
        await rejects(
          "INSERT INTO ad_conversions (platform, event, user_id) VALUES ('linkedin', 'account_created', $1)",
          [userId],
          /ad_conversions_pkey/,
        );
        await rejects(
          "INSERT INTO ad_conversions (platform, event, user_id) VALUES ('openai', 'account_created', $1)",
          [userId],
          /ad_conversions_platform_check/,
        );
        await rejects(
          "INSERT INTO ad_conversions (platform, event, user_id) VALUES ('linkedin', 'first_success', $1)",
          [userId],
          /ad_conversions_event_check/,
        );
        for (const clickId of ["", "x".repeat(2049)]) {
          await rejects(
            "INSERT INTO ad_conversions (platform, event, user_id, click_id) VALUES ('linkedin', 'account_created', $1, $2)",
            [randomUUID(), clickId],
            /ad_conversions_click_id_check/,
          );
        }

        // One click credits one account per platform and event; no click is no limit.
        const clickId = randomUUID();
        const clickOwner = randomUUID();
        const secondUser = randomUUID();
        await client.query("INSERT INTO users (id) VALUES ($1), ($2)", [clickOwner, secondUser]);
        await client.query(
          "INSERT INTO ad_conversions (platform, event, user_id, click_id) VALUES ('linkedin', 'account_created', $1, $2)",
          [clickOwner, clickId],
        );
        await rejects(
          "INSERT INTO ad_conversions (platform, event, user_id, click_id) VALUES ('linkedin', 'account_created', $1, $2)",
          [secondUser, clickId],
          /ad_conversions_click_id_key/,
        );
        await client.query(
          "INSERT INTO ad_conversions (platform, event, user_id, click_id) VALUES ('linkedin', 'account_created', $1, NULL)",
          [secondUser],
        );

        const indexes = await client.query<{ indexdef: string }>(
          "SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'ad_conversions'",
          [schema],
        );
        const waiting = indexes.rows.find((index) => index.indexdef.includes("ad_conversions_waiting_idx"));
        expect(waiting?.indexdef).toContain("(platform, next_attempt_at)");
        expect(waiting?.indexdef).toContain("WHERE ((sent_at IS NULL) AND (rejected_at IS NULL))");
        const clickKey = indexes.rows.find((index) => index.indexdef.includes("ad_conversions_click_id_key"));
        expect(clickKey?.indexdef).toContain("UNIQUE INDEX");
        expect(clickKey?.indexdef).toContain("(platform, event, click_id) WHERE (click_id IS NOT NULL)");
        expect(indexes.rows.some((index) => index.indexdef.includes("ad_conversions_happened_at_idx"))).toBe(true);
        expect(indexes.rows.some((index) => index.indexdef.includes("ad_conversions_user_id_idx"))).toBe(true);

        await client.query("DELETE FROM users WHERE id = $1", [userId]);
        expect((await client.query("SELECT 1 FROM ad_conversions WHERE user_id = $1", [userId])).rowCount).toBe(0);

        await client.query(down);
        await client.query(down);
        expect((await client.query("SELECT to_regclass('ad_conversions') AS t")).rows).toEqual([{ t: null }]);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    },
  );
});
