import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { isCustomProxyEnabledForUser } from "@/integrations/custom-proxy-team-flag.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const UP = await Bun.file("src/db/migrations/307-team-custom-proxy-flag.sql").text();
const DOWN = await Bun.file("src/db/migrations/307-team-custom-proxy-flag.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("307 team custom proxy flag migration", () => {
  test("backfills only teams with a live proxy connection and keeps other flags", () => {
    expect(UP).toContain("COALESCE(t.feature_flags, '{}'::jsonb) || jsonb_build_object('custom_proxy', true)");
    expect(UP).toContain("a.connection_kind = 'custom_proxy'");
    expect(UP).toContain("a.status <> 'revoked'");
    expect(DOWN).toContain("feature_flags - 'custom_proxy'");
  });

  test.skipIf(!DB_REACHABLE)("turns the flag on for proxy teams and the gate follows it", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `team_custom_proxy_307_${randomUUID().replaceAll("-", "")}`;
    const proxyUser = randomUUID();
    const plainUser = randomUUID();
    const revokedUser = randomUUID();
    const proxyTeam = randomUUID();
    const plainTeam = randomUUID();
    const revokedTeam = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query(`CREATE TABLE teams (id UUID PRIMARY KEY, feature_flags JSONB NOT NULL DEFAULT '{}'::jsonb)`);
      await client.query(`CREATE TABLE memberships (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL, team_id UUID NOT NULL)`);
      await client.query(`CREATE TABLE provider_subscription_accounts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL,
        connection_kind TEXT NOT NULL, status TEXT NOT NULL)`);
      await client.query(
        `INSERT INTO teams (id, feature_flags) VALUES ($1, '{"projects": true}'), ($2, '{}'), ($3, '{}')`,
        [proxyTeam, plainTeam, revokedTeam],
      );
      await client.query(`INSERT INTO memberships (user_id, team_id) VALUES ($1, $2), ($3, $4), ($5, $6)`, [
        proxyUser,
        proxyTeam,
        plainUser,
        plainTeam,
        revokedUser,
        revokedTeam,
      ]);
      await client.query(
        `INSERT INTO provider_subscription_accounts (user_id, connection_kind, status)
         VALUES ($1, 'custom_proxy', 'ready'), ($2, 'subscription', 'ready'), ($3, 'custom_proxy', 'revoked')`,
        [proxyUser, plainUser, revokedUser],
      );

      expect(await isCustomProxyEnabledForUser(client, proxyUser)).toBe(false);
      await client.query(UP);

      const flags = await client.query<{ id: string; feature_flags: Record<string, unknown> }>(
        `SELECT id, feature_flags FROM teams`,
      );
      const byId = new Map(flags.rows.map((row) => [row.id, row.feature_flags]));
      expect(byId.get(proxyTeam)).toEqual({ projects: true, custom_proxy: true });
      expect(byId.get(plainTeam)).toEqual({});
      expect(byId.get(revokedTeam)).toEqual({});
      expect(await isCustomProxyEnabledForUser(client, proxyUser)).toBe(true);
      expect(await isCustomProxyEnabledForUser(client, plainUser)).toBe(false);

      await client.query(DOWN);
      const afterDown = await client.query<{ feature_flags: Record<string, unknown> }>(
        `SELECT feature_flags FROM teams WHERE id = $1`,
        [proxyTeam],
      );
      expect(afterDown.rows[0]?.feature_flags).toEqual({ projects: true });
      expect(await isCustomProxyEnabledForUser(client, proxyUser)).toBe(false);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
