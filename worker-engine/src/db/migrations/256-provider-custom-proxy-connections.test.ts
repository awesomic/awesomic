import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const UP = await Bun.file("src/db/migrations/256-provider-custom-proxy-connections.sql").text();
const DOWN = await Bun.file("src/db/migrations/256-provider-custom-proxy-connections.down.sql").text();
const DB_REACHABLE = await isDbReachable();

const WIDENED_SOURCES = "auth_source IN ('user_subscription', 'custom_proxy')";

describe("256 provider custom proxy connections migration", () => {
  test("adds the connection kind and proxy base URL with a paired fail-closed check", () => {
    expect(UP).toContain("ADD COLUMN connection_kind TEXT NOT NULL DEFAULT 'subscription'");
    expect(UP).toContain("ADD COLUMN proxy_base_url TEXT");
    expect(UP).toContain("CHECK (connection_kind IN ('subscription', 'custom_proxy'))");
    expect(UP).toContain("WHEN status = 'revoked' THEN proxy_base_url IS NULL");
    expect(UP).toContain("ELSE (connection_kind = 'custom_proxy') = (proxy_base_url IS NOT NULL)");
    expect(UP).toContain("char_length(proxy_base_url) BETWEEN 1 AND 2048");
  });

  test("widens every personal auth_source clause to admit custom_proxy without touching studio", () => {
    expect(UP).toContain("CHECK (auth_source IN ('user_subscription', 'custom_proxy', 'studio'))");
    expect(UP.match(/auth_source IN \('user_subscription', 'custom_proxy', 'studio'\)/g)).toHaveLength(2);
    // source_snapshot + reason on selections, personal_funding on usage_records.
    expect(UP.match(new RegExp(WIDENED_SOURCES.replaceAll("(", "\\(").replaceAll(")", "\\)"), "g"))).toHaveLength(3);
    // The materialization branch stays subscription-only: proxy turns never write lifecycle columns.
    expect(UP.match(/auth_source = 'user_subscription'/g)).toHaveLength(1);
    expect(UP.indexOf("auth_source = 'user_subscription'")).toBeGreaterThan(
      UP.indexOf("provider_auth_selections_materialization_lifecycle_check"),
    );
    expect(UP).toContain("AND funding_source = 'personal_subscription'");
    // The 252 identity-detached branch survives the redefinition.
    expect(UP).toContain("identity_detached_at IS NOT NULL");
  });

  test("restores the pre-256 constraints and refuses rollback while proxy rows exist", () => {
    expect(DOWN).toContain("WHERE connection_kind = 'custom_proxy'");
    expect(DOWN).toContain("provider_auth_selections WHERE auth_source = 'custom_proxy'");
    expect(DOWN).toContain("usage_records WHERE auth_source = 'custom_proxy'");
    expect(DOWN).toContain("RAISE EXCEPTION");
    expect(DOWN.indexOf("RAISE EXCEPTION")).toBeLessThan(DOWN.indexOf("DROP COLUMN connection_kind"));
    expect(DOWN).toContain("CHECK (auth_source IN ('user_subscription', 'studio'))");
    expect(DOWN).not.toContain(WIDENED_SOURCES);
    expect(DOWN).toContain("DROP COLUMN proxy_base_url");
  });

  test.skipIf(!DB_REACHABLE)("enforces the proxy pairing, admits proxy selections, and rolls back", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `custom_proxy_256_${randomUUID().replaceAll("-", "")}`;
    const actor = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query(`CREATE TABLE provider_subscription_accounts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        label TEXT NOT NULL DEFAULT 'row',
        status TEXT NOT NULL DEFAULT 'ready'
      )`);
      await client.query(`CREATE TABLE provider_auth_selections (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        auth_source TEXT NOT NULL,
        funding_source TEXT NOT NULL,
        actor_user_id_snapshot UUID,
        account_id_snapshot UUID,
        account_label_snapshot TEXT,
        auth_epoch_snapshot UUID,
        identity_detached_at TIMESTAMPTZ,
        selection_reason TEXT,
        materialization_generation UUID,
        materialization_started_at TIMESTAMPTZ,
        materialization_expires_at TIMESTAMPTZ,
        cleanup_verified_at TIMESTAMPTZ,
        materialization_runtime_kind TEXT,
        materialization_runtime_server_id TEXT,
        materialization_sandbox_name TEXT,
        CONSTRAINT provider_auth_selections_auth_source_check
          CHECK (auth_source IN ('user_subscription', 'studio')),
        CONSTRAINT provider_auth_selections_source_snapshot_check CHECK (TRUE),
        CONSTRAINT provider_auth_selections_reason_check CHECK (TRUE),
        CONSTRAINT provider_auth_selections_materialization_lifecycle_check CHECK (TRUE)
      )`);
      await client.query(`CREATE TABLE usage_records (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        type TEXT NOT NULL DEFAULT 'token',
        auth_source TEXT NOT NULL DEFAULT 'studio',
        funding_source TEXT NOT NULL DEFAULT 'studio',
        provider_auth_selection_id UUID,
        CONSTRAINT usage_records_auth_source_check CHECK (auth_source IN ('user_subscription', 'studio')),
        CONSTRAINT usage_records_personal_funding_check CHECK (TRUE)
      )`);
      await client.query(UP);

      const subscription = await client.query<{ connection_kind: string; proxy_base_url: string | null }>(
        `INSERT INTO provider_subscription_accounts DEFAULT VALUES RETURNING connection_kind, proxy_base_url`,
      );
      expect(subscription.rows).toEqual([{ connection_kind: "subscription", proxy_base_url: null }]);
      const proxyAccount = randomUUID();
      await client.query(
        `INSERT INTO provider_subscription_accounts (id, connection_kind, proxy_base_url)
         VALUES ($1, 'custom_proxy', 'https://proxy.example.com')`,
        [proxyAccount],
      );
      for (const [kind, url] of [
        ["custom_proxy", null],
        ["subscription", "https://proxy.example.com"],
        ["custom_proxy", ""],
        ["custom_proxy", "a".repeat(2049)],
        ["custom_proxy", "http://proxy.example.com"],
        ["direct", null],
      ] as const) {
        await client.query("SAVEPOINT pairing");
        await expect(
          client.query(`INSERT INTO provider_subscription_accounts (connection_kind, proxy_base_url) VALUES ($1, $2)`, [
            kind,
            url,
          ]),
        ).rejects.toThrow();
        await client.query("ROLLBACK TO SAVEPOINT pairing");
      }

      // Disconnect drops the URL with the ciphertext; a revoked row that keeps
      // its endpoint, or a live proxy row without one, fails closed.
      await client.query("SAVEPOINT revoke_keeps_url");
      await expect(
        client.query(`UPDATE provider_subscription_accounts SET status = 'revoked' WHERE id = $1`, [proxyAccount]),
      ).rejects.toThrow(/proxy_base_url_check/);
      await client.query("ROLLBACK TO SAVEPOINT revoke_keeps_url");
      await client.query("SAVEPOINT revoke");
      const revoked = await client.query<{ status: string; proxy_base_url: string | null }>(
        `UPDATE provider_subscription_accounts SET status = 'revoked', proxy_base_url = NULL
         WHERE id = $1 RETURNING status, proxy_base_url`,
        [proxyAccount],
      );
      expect(revoked.rows).toEqual([{ status: "revoked", proxy_base_url: null }]);
      await client.query("ROLLBACK TO SAVEPOINT revoke");

      const selection = await client.query<{ id: string }>(
        `INSERT INTO provider_auth_selections
           (auth_source, funding_source, actor_user_id_snapshot, account_id_snapshot,
            account_label_snapshot, auth_epoch_snapshot)
         VALUES ('custom_proxy', 'personal_subscription', $1, $2, 'Claude proxy 1', $3)
         RETURNING id`,
        [actor, proxyAccount, randomUUID()],
      );
      const selectionId = selection.rows[0]?.id;
      for (const bad of [
        // A proxy selection funds like a personal subscription, never Studio.
        `('custom_proxy', 'studio', '${actor}', '${proxyAccount}', 'Claude proxy 1', '${randomUUID()}')`,
        // ...and carries its account snapshot.
        `('custom_proxy', 'personal_subscription', '${actor}', NULL, NULL, NULL)`,
        // A studio selection still requires a reason.
        `('studio', 'studio', '${actor}', NULL, NULL, NULL)`,
      ]) {
        await client.query("SAVEPOINT selection");
        await expect(
          client.query(
            `INSERT INTO provider_auth_selections
               (auth_source, funding_source, actor_user_id_snapshot, account_id_snapshot,
                account_label_snapshot, auth_epoch_snapshot)
             VALUES ${bad}`,
          ),
        ).rejects.toThrow();
        await client.query("ROLLBACK TO SAVEPOINT selection");
      }

      // A proxy selection with NULL lifecycle columns inserted above; one that
      // claims a materialization must fail closed.
      await client.query("SAVEPOINT lifecycle");
      await expect(
        client.query(
          `INSERT INTO provider_auth_selections
             (auth_source, funding_source, actor_user_id_snapshot, account_id_snapshot,
              account_label_snapshot, auth_epoch_snapshot, materialization_generation,
              materialization_started_at, materialization_expires_at, materialization_runtime_kind)
           VALUES ('custom_proxy', 'personal_subscription', $1, $2, 'Claude proxy 1', $3, $4,
                   now(), now() + interval '1 hour', 'host')`,
          [actor, proxyAccount, randomUUID(), randomUUID()],
        ),
      ).rejects.toThrow(/materialization_lifecycle_check/);
      await client.query("ROLLBACK TO SAVEPOINT lifecycle");

      await client.query(
        `INSERT INTO usage_records (auth_source, funding_source, provider_auth_selection_id)
         VALUES ('custom_proxy', 'personal_subscription', $1)`,
        [selectionId],
      );
      await client.query("SAVEPOINT usage");
      await expect(
        client.query(`INSERT INTO usage_records (auth_source, funding_source) VALUES ('custom_proxy', 'studio')`),
      ).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT usage");

      await client.query("SAVEPOINT down_guard");
      await expect(client.query(DOWN)).rejects.toThrow(
        "Cannot roll back migration 256 while custom proxy connections exist",
      );
      await client.query("ROLLBACK TO SAVEPOINT down_guard");

      await client.query(`DELETE FROM usage_records`);
      await client.query(`DELETE FROM provider_auth_selections`);
      await client.query(`DELETE FROM provider_subscription_accounts WHERE connection_kind = 'custom_proxy'`);
      await client.query(DOWN);
      const columns = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'provider_subscription_accounts' ORDER BY ordinal_position`,
        [schema],
      );
      expect(columns.rows.map((row) => row.column_name)).toEqual(["id", "label", "status"]);
      await client.query("SAVEPOINT restored");
      await expect(
        client.query(
          `INSERT INTO provider_auth_selections
             (auth_source, funding_source, actor_user_id_snapshot, account_id_snapshot,
              account_label_snapshot, auth_epoch_snapshot)
           VALUES ('custom_proxy', 'personal_subscription', $1, $2, 'Claude proxy 1', $3)`,
          [actor, randomUUID(), randomUUID()],
        ),
      ).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT restored");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
