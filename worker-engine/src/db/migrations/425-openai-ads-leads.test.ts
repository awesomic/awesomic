import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/425-openai-ads-leads.sql").text();
const down = await Bun.file("src/db/migrations/425-openai-ads-leads.down.sql").text();
const available = await isDbReachable();

describe("openai ads leads migration", () => {
  test.skipIf(!available)(
    "keeps one lead per account and per click, due at once, bounds the click id, indexes the waiting rows, goes with the user, and rolls back",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `oailead412_${randomUUID().replaceAll("-", "")}`;
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET LOCAL search_path TO ${schema}`);
        await client.query("CREATE TABLE users (id UUID PRIMARY KEY)");
        await client.query(up);
        await client.query(up);

        const userId = randomUUID();
        await client.query("INSERT INTO users (id) VALUES ($1)", [userId]);
        await client.query("INSERT INTO openai_ads_leads (user_id, oppref) VALUES ($1, 'click')", [userId]);
        const row = await client.query(
          `SELECT attempts, sent_at, rejected_at, last_error, ip_address, user_agent,
                  next_attempt_at <= now() AS due, created_at IS NOT NULL AS has_created_at
             FROM openai_ads_leads WHERE user_id = $1`,
          [userId],
        );
        expect(row.rows).toEqual([
          {
            attempts: 0,
            sent_at: null,
            rejected_at: null,
            last_error: null,
            ip_address: null,
            user_agent: null,
            due: true,
            has_created_at: true,
          },
        ]);

        await client.query("SAVEPOINT second");
        await expect(
          client.query("INSERT INTO openai_ads_leads (user_id, oppref) VALUES ($1, 'other')", [userId]),
        ).rejects.toThrow(/openai_ads_leads_pkey/);
        await client.query("ROLLBACK TO SAVEPOINT second");
        const other = randomUUID();
        await client.query("INSERT INTO users (id) VALUES ($1)", [other]);
        await client.query("SAVEPOINT same_click");
        await expect(
          client.query("INSERT INTO openai_ads_leads (user_id, oppref) VALUES ($1, 'click')", [other]),
        ).rejects.toThrow(/openai_ads_leads_oppref_key/);
        await client.query("ROLLBACK TO SAVEPOINT same_click");
        for (const oppref of ["", "x".repeat(2049)]) {
          await client.query("SAVEPOINT bad_click");
          await expect(
            client.query("INSERT INTO openai_ads_leads (user_id, oppref) VALUES ($1, $2)", [other, oppref]),
          ).rejects.toThrow(/openai_ads_leads_oppref_check/);
          await client.query("ROLLBACK TO SAVEPOINT bad_click");
        }

        const indexes = await client.query<{ indexdef: string }>(
          "SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'openai_ads_leads'",
          [schema],
        );
        const waiting = indexes.rows.find((index) => index.indexdef.includes("openai_ads_leads_waiting_idx"));
        expect(waiting?.indexdef).toContain("(next_attempt_at)");
        expect(waiting?.indexdef).toContain("WHERE ((sent_at IS NULL) AND (rejected_at IS NULL))");
        expect(indexes.rows.some((index) => index.indexdef.includes("openai_ads_leads_created_at_idx"))).toBe(true);

        await client.query("DELETE FROM users WHERE id = $1", [userId]);
        expect((await client.query("SELECT 1 FROM openai_ads_leads WHERE user_id = $1", [userId])).rowCount).toBe(0);

        await client.query(down);
        await client.query(down);
        expect((await client.query("SELECT to_regclass('openai_ads_leads') AS t")).rows).toEqual([{ t: null }]);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    },
  );
});
