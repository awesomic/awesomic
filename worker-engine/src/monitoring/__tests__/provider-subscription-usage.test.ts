import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";
import {
  loadProviderSubscriptionUsage,
  type ProviderSubscriptionUsageRow,
  parseProviderSubscriptionUsageRows,
} from "../provider-subscription-usage.ts";

const AS_OF = new Date("2026-08-03T12:00:00.000Z");
const DB_AVAILABLE = await isDbReachable();

function row(
  accountId: string,
  usageWindow: ProviderSubscriptionUsageRow["usage_window"],
  overrides: Partial<ProviderSubscriptionUsageRow> = {},
): ProviderSubscriptionUsageRow {
  return {
    account_id: accountId,
    usage_window: usageWindow,
    turns: "2",
    input_tokens: "120",
    output_tokens: "30",
    models: ["claude-opus-4-1", "claude-sonnet-4-5"],
    last_used_at: "2026-08-03T11:00:00.000Z",
    studio_credits_saved_usd: "1.25",
    ...overrides,
  };
}

describe("provider subscription usage", () => {
  test("assembles every fixed window for each current account and sorts models", () => {
    const parsed = parseProviderSubscriptionUsageRows(
      [
        row("account-b", "30d"),
        row("account-a", "24h", { models: ["z-model", "a-model", "a-model"] }),
        row("account-a", "7d"),
        row("account-a", "30d"),
        row("account-b", "24h", { last_used_at: null }),
        row("account-b", "7d"),
      ],
      AS_OF,
    );

    expect(parsed.as_of).toBe("2026-08-03T12:00:00.000Z");
    expect(parsed.accounts.map((account) => account.account_id)).toEqual(["account-a", "account-b"]);
    expect(parsed.accounts[0]?.windows["24h"].models).toEqual(["a-model", "z-model"]);
    expect(parsed.accounts[1]?.windows["24h"].last_used_at).toBeNull();
  });

  test("rejects malformed, negative, non-finite, and fractional count metrics", () => {
    const invalidRows: Array<Partial<ProviderSubscriptionUsageRow>> = [
      { turns: "NaN" },
      { turns: "1.5" },
      { input_tokens: "-2" },
      { output_tokens: "bad" },
      { studio_credits_saved_usd: "Infinity" },
      { studio_credits_saved_usd: "-0.01" },
    ];

    for (const invalid of invalidRows) {
      expect(() =>
        parseProviderSubscriptionUsageRows(
          [row("account-a", "24h", invalid), row("account-a", "7d"), row("account-a", "30d")],
          AS_OF,
        ),
      ).toThrow("Invalid provider subscription usage");
    }
  });

  test("rejects invalid timestamps, unknown or duplicate windows, and incomplete accounts", () => {
    expect(() =>
      parseProviderSubscriptionUsageRows(
        [row("account-a", "24h", { last_used_at: "not-a-date" }), row("account-a", "7d"), row("account-a", "30d")],
        AS_OF,
      ),
    ).toThrow("last_used_at");
    expect(() =>
      parseProviderSubscriptionUsageRows(
        [row("account-a", "24h"), row("account-a", "bad" as never), row("account-a", "30d")],
        AS_OF,
      ),
    ).toThrow("window");
    expect(() =>
      parseProviderSubscriptionUsageRows(
        [row("account-a", "24h"), row("account-a", "24h"), row("account-a", "30d")],
        AS_OF,
      ),
    ).toThrow("Duplicate");
    expect(() => parseProviderSubscriptionUsageRows([row("account-a", "24h"), row("account-a", "7d")], AS_OF)).toThrow(
      "Missing",
    );
  });

  test("covers zero accounts, half-open boundaries, revoked/deleted exclusion, and owner-scoped personal turns", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [] };
      },
    };

    const result = await loadProviderSubscriptionUsage(pool as never, "owner-1", AS_OF);

    expect(result).toEqual({ as_of: AS_OF.toISOString(), accounts: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toEqual([
      "owner-1",
      new Date("2026-08-02T12:00:00.000Z"),
      new Date("2026-07-27T12:00:00.000Z"),
      new Date("2026-07-04T12:00:00.000Z"),
      AS_OF,
    ]);
    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("account.user_id = $1");
    expect(sql).toContain("account.status <> 'revoked'");
    expect(sql).toContain("account.revoked_at IS NULL");
    expect(sql).toContain("CROSS JOIN windows");
    expect(sql).toContain("windows(usage_window, starts_at)");
    expect(sql).toContain("windows.usage_window");
    expect(sql).not.toContain("windows(window, starts_at)");
    expect(sql).toContain("usage.user_id = $1");
    expect(sql).toContain("selection.actor_user_id_snapshot = $1");
    expect(sql).toContain("usage.type = 'token'");
    expect(sql).toContain("selection.auth_source IN ('user_subscription', 'custom_proxy')");
    expect(sql).toContain("usage.auth_source = selection.auth_source");
    expect(sql).toContain("usage.funding_source = 'personal_subscription'");
    expect(sql).toContain("usage.recorded_at >= $4");
    expect(sql).toContain("usage.recorded_at < $5");
    expect(sql).toContain("COUNT(DISTINCT personal_usage.turn_key)");
    expect(sql).toContain("COALESCE(usage.raw_usage_json->>'message_id', usage.provider_auth_selection_id::text)");
    expect(sql).not.toContain("COUNT(DISTINCT personal_usage.session_id)");
    expect(sql).toContain("ARRAY_AGG(DISTINCT personal_usage.model ORDER BY personal_usage.model)");
    expect(sql).toContain("SUM(personal_usage.cost_usd)");
    expect(sql).not.toContain("studio_billable_cost_usd");
  });
});

describe.skipIf(!DB_AVAILABLE)("provider subscription usage SQL (db)", () => {
  test("includes personal connection usage only for the same owner and exact authentication source", async () => {
    const client = await (await getTestPool()).connect();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE TEMP TABLE provider_subscription_accounts (
        id text, user_id text, status text, revoked_at timestamptz
      ) ON COMMIT DROP`);
      await client.query(`CREATE TEMP TABLE provider_auth_selections (
        id text, account_id_snapshot text, actor_user_id_snapshot text, auth_source text, funding_source text
      ) ON COMMIT DROP`);
      await client.query(`CREATE TEMP TABLE usage_records (
        provider_auth_selection_id text, user_id text, type text, auth_source text, funding_source text,
        input_tokens bigint, output_tokens bigint, model text, cost_usd numeric, recorded_at timestamptz,
        raw_usage_json jsonb
      ) ON COMMIT DROP`);
      await client.query("INSERT INTO provider_subscription_accounts VALUES ('proxy', 'owner', 'ready', NULL)");
      await client.query(`INSERT INTO provider_auth_selections VALUES
        ('valid', 'proxy', 'owner', 'custom_proxy', 'personal_subscription'),
        ('sub-agent', 'proxy', 'owner', 'custom_proxy', 'personal_subscription'),
        ('other-actor', 'proxy', 'other', 'custom_proxy', 'personal_subscription')`);
      await client.query(`INSERT INTO usage_records VALUES
        ('valid', 'owner', 'token', 'custom_proxy', 'personal_subscription', 6, 12, 'test-model', 0.6, '2026-08-03T11:00:00Z', '{"message_id":"turn-1"}'),
        ('sub-agent', 'owner', 'token', 'custom_proxy', 'personal_subscription', 4, 8, 'test-model', 0.4, '2026-08-03T11:00:00Z', '{"message_id":"turn-1"}'),
        ('valid', 'owner', 'token', 'user_subscription', 'personal_subscription', 999, 999, 'wrong-source', 999, '2026-08-03T11:00:00Z', NULL),
        ('valid', 'other', 'token', 'custom_proxy', 'personal_subscription', 999, 999, 'wrong-user', 999, '2026-08-03T11:00:00Z', NULL),
        ('other-actor', 'owner', 'token', 'custom_proxy', 'personal_subscription', 999, 999, 'wrong-actor', 999, '2026-08-03T11:00:00Z', NULL)`);

      const result = await loadProviderSubscriptionUsage({ query: client.query.bind(client) } as never, "owner", AS_OF);
      expect(result.accounts).toHaveLength(1);
      for (const account of result.accounts) {
        for (const metrics of Object.values(account.windows)) {
          expect(metrics).toMatchObject({
            turns: 1,
            input_tokens: 10,
            output_tokens: 20,
            models: ["test-model"],
            studio_credits_saved_usd: 1,
          });
        }
      }
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test("executes the usage-window CTE in PostgreSQL", async () => {
    const result = await loadProviderSubscriptionUsage(await getTestPool(), randomUUID(), AS_OF);

    expect(result).toEqual({ as_of: AS_OF.toISOString(), accounts: [] });
  });
});
