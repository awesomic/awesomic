import { describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";
import type { PgPool } from "../../db/pool.ts";
import { createUsageStore } from "../usage-store.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("usage token funding sources (db)", () => {
  test("separates Studio-credit, subscription, and personal connection tokens while preserving charges and user/team/date scope", async () => {
    const client = await (await getTestPool()).connect();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE TEMP TABLE usage_records (
        user_id text, team_id text, session_id text, run_id text,
        recorded_at timestamptz, type text, funding_source text, auth_source text,
        input_tokens bigint, output_tokens bigint,
        cache_read_input_tokens bigint, cache_creation_input_tokens bigint,
        cost_usd numeric,
        studio_billable_cost_usd numeric GENERATED ALWAYS AS
          (CASE WHEN funding_source = 'personal_subscription' THEN 0 ELSE cost_usd END) STORED
      ) ON COMMIT DROP`);
      await client.query(
        "CREATE TEMP TABLE users (id text, email text, name text, role text NOT NULL DEFAULT 'user') ON COMMIT DROP",
      );
      await client.query(
        "INSERT INTO users (id, email, name) VALUES ('one', 'one@example.test', 'One'), ('two', 'two@example.test', 'Two')",
      );
      await client.query(`INSERT INTO usage_records
        (user_id, team_id, session_id, recorded_at, type, funding_source, auth_source,
         input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, cost_usd)
        VALUES
        ('one', 'team', 's1', '2026-10-02', 'token', 'studio', 'studio', 10, 20, 30, 40, 2),
        ('one', 'team', 's2', '2026-10-02', 'token', 'personal_subscription', 'user_subscription', 50, 60, 70, 80, 5),
        ('one', 'team', 's3', '2026-10-02', 'token', 'personal_subscription', 'custom_proxy', 90, 100, 110, 120, 9),
        ('one', 'team', 's4', '2026-10-02', 'image_gen', 'studio', 'studio', 999, 999, 999, 999, 3),
        ('two', 'team', 's5', '2026-10-02', 'token', 'studio', 'studio', 1, 2, 3, 4, 1),
        ('one', 'other-team', 's6', '2026-10-02', 'token', 'studio', 'studio', 999, 999, 999, 999, 999),
        ('one', 'team', 's7', '2026-09-01', 'token', 'studio', 'studio', 999, 999, 999, 999, 999)`);

      const store = createUsageStore({ query: client.query.bind(client) } as unknown as PgPool, {
        costBasis: "studio_billable",
      });
      const filters = { teamId: "team", userId: "one", from: "2026-10-01", to: "2026-10-02" };
      const summary = await store.getSummary(filters);
      const [user] = await store.getByUser(filters);
      const expected = {
        studio_tokens: {
          input_tokens: 10,
          output_tokens: 20,
          cache_read_input_tokens: 30,
          cache_creation_input_tokens: 40,
        },
        subscription_tokens: {
          input_tokens: 140,
          output_tokens: 160,
          cache_read_input_tokens: 180,
          cache_creation_input_tokens: 200,
        },
        total_cost_usd: 5,
        token_cost_usd: 2,
      };
      expect(summary).toMatchObject(expected);
      expect(user).toMatchObject({ ...expected, user_id: "one" });
      expect(await store.getByUser(filters)).toHaveLength(1);

      const team = await store.getSummary({ ...filters, userId: undefined });
      expect(team.studio_tokens).toEqual({
        input_tokens: 11,
        output_tokens: 22,
        cache_read_input_tokens: 33,
        cache_creation_input_tokens: 44,
      });
      expect(team.subscription_tokens).toEqual(expected.subscription_tokens);
      expect(team.total_cost_usd).toBe(6);

      const empty = await store.getSummary({ teamId: "empty-team" });
      const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
      expect(empty.studio_tokens).toEqual(zero);
      expect(empty.subscription_tokens).toEqual(zero);
      expect(empty.total_cost_usd).toBe(0);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
