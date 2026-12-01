import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";
import { ProviderSubscriptionErrorCode } from "../../integrations/provider-subscription-contract.ts";
import { normalizeLegacyProviderAccountFailures } from "../../integrations/provider-subscription-legacy-compatibility.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/244-remove-provider-cleanup-failure-state.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file(
  "src/db/migrations/244-remove-provider-cleanup-failure-state.down.sql",
).text();
const DB_REACHABLE = await isDbReachable();
// The codes that existed when 244 shipped. The migration text is frozen, so the
// list must be too: a code added to the contract later is not a 244 concern.
const FUNCTIONAL_ERROR_CODES = [
  ProviderSubscriptionErrorCode.FeatureDisabled,
  ProviderSubscriptionErrorCode.ProviderDisabled,
  ProviderSubscriptionErrorCode.RiskAckRequired,
  ProviderSubscriptionErrorCode.AuthExpired,
  ProviderSubscriptionErrorCode.ProviderLimit,
  ProviderSubscriptionErrorCode.AccountInUse,
  ProviderSubscriptionErrorCode.DecryptFailed,
  ProviderSubscriptionErrorCode.DisconnectedMidTurn,
  ProviderSubscriptionErrorCode.SelectionStale,
  ProviderSubscriptionErrorCode.MaterializeFailed,
  ProviderSubscriptionErrorCode.ConnectValidationFailed,
  ProviderSubscriptionErrorCode.DeviceFlowExpired,
  ProviderSubscriptionErrorCode.DeviceFlowCancelled,
  ProviderSubscriptionErrorCode.DeviceFlowUnavailable,
] as const;

describe("244-remove-provider-cleanup-failure-state migration", () => {
  test("normalizes only obsolete cleanup failures and retains historical columns", () => {
    expect(MIGRATION_SQL).toContain("WHERE last_error_code = 'cleanup_failed'");
    expect(MIGRATION_SQL).toContain("cleanup_recovery_error_code IN (");
    for (const code of FUNCTIONAL_ERROR_CODES) expect(MIGRATION_SQL).toContain(`'${code}'`);
    expect(MIGRATION_SQL).toContain("THEN cleanup_recovery_error_code");
    expect(MIGRATION_SQL).toContain("cleanup_recovery_error_code = NULL");
    expect(MIGRATION_SQL).not.toContain("DROP COLUMN");
    expect(MIGRATION_SQL).not.toContain("DELETE FROM");
    expect(MIGRATION_DOWN_SQL).not.toContain("UPDATE provider_subscription_accounts");
  });

  test.skipIf(!DB_REACHABLE)("preserves disabled, revoked, and real-error rows byte for byte", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `provider_cleanup_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      const ownerId = randomUUID();
      const foreignUserId = randomUUID();
      await client.query(
        `CREATE TABLE provider_subscription_accounts (
           id UUID PRIMARY KEY,
           user_id UUID NOT NULL,
           status TEXT NOT NULL,
           last_error_code TEXT,
           cleanup_recovery_error_code TEXT,
           marker TEXT NOT NULL,
           updated_at TIMESTAMPTZ NOT NULL
         )`,
      );
      const rows: Array<readonly [string, string, string, string | null, string]> = [
        [randomUUID(), "attention", "cleanup_failed", "provider_limit", "eligible-cleanup"],
        [randomUUID(), "attention", "cleanup_failed", null, "empty-cleanup"],
        [randomUUID(), "attention", "cleanup_failed", "auth_expired", "auth-expired-cleanup"],
        [randomUUID(), "attention", "cleanup_failed", "decrypt_failed", "decrypt-failed-cleanup"],
        [randomUUID(), "attention", "cleanup_failed", "materialize_failed", "materialize-failed-cleanup"],
        [randomUUID(), "disabled", "cleanup_failed", "auth_expired", "disabled-cleanup"],
        [randomUUID(), "revoked", "cleanup_failed", "decrypt_failed", "revoked-cleanup"],
        [randomUUID(), "attention", "auth_expired", "provider_limit", "real-auth-error"],
        [randomUUID(), "ready", "provider_limit", null, "real-limit-error"],
        ...FUNCTIONAL_ERROR_CODES.map(
          (code) => [randomUUID(), "attention", "cleanup_failed", code, `functional-${code}`] as const,
        ),
      ];
      for (const row of rows) {
        await client.query(
          `INSERT INTO provider_subscription_accounts
             (id, user_id, status, last_error_code, cleanup_recovery_error_code, marker, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, '2026-08-28T12:00:00Z')`,
          [row[0], ownerId, row[1], row[2], row[3], row[4]],
        );
      }
      const realBefore = await client.query(
        `SELECT id, status, last_error_code, cleanup_recovery_error_code, marker, updated_at
           FROM provider_subscription_accounts
          WHERE marker LIKE 'real-%'
          ORDER BY marker`,
      );

      await client.query(MIGRATION_SQL);

      const normalized = await client.query<{
        status: string;
        last_error_code: string | null;
        cleanup_recovery_error_code: string | null;
        marker: string;
      }>(
        `SELECT status, last_error_code, cleanup_recovery_error_code, marker
           FROM provider_subscription_accounts
          WHERE marker LIKE '%-cleanup'
          ORDER BY marker`,
      );
      expect(normalized.rows).toEqual([
        {
          status: "attention",
          last_error_code: "auth_expired",
          cleanup_recovery_error_code: null,
          marker: "auth-expired-cleanup",
        },
        {
          status: "attention",
          last_error_code: "decrypt_failed",
          cleanup_recovery_error_code: null,
          marker: "decrypt-failed-cleanup",
        },
        {
          status: "disabled",
          last_error_code: "auth_expired",
          cleanup_recovery_error_code: null,
          marker: "disabled-cleanup",
        },
        {
          status: "ready",
          last_error_code: "provider_limit",
          cleanup_recovery_error_code: null,
          marker: "eligible-cleanup",
        },
        {
          status: "ready",
          last_error_code: null,
          cleanup_recovery_error_code: null,
          marker: "empty-cleanup",
        },
        {
          status: "attention",
          last_error_code: "materialize_failed",
          cleanup_recovery_error_code: null,
          marker: "materialize-failed-cleanup",
        },
        {
          status: "revoked",
          last_error_code: "decrypt_failed",
          cleanup_recovery_error_code: null,
          marker: "revoked-cleanup",
        },
      ]);
      const realAfter = await client.query(
        `SELECT id, status, last_error_code, cleanup_recovery_error_code, marker, updated_at
           FROM provider_subscription_accounts
          WHERE marker LIKE 'real-%'
          ORDER BY marker`,
      );
      expect(realAfter.rows).toEqual(realBefore.rows);

      const functional = await client.query<{
        status: string;
        last_error_code: string | null;
        cleanup_recovery_error_code: string | null;
        marker: string;
      }>(
        `SELECT status, last_error_code, cleanup_recovery_error_code, marker
           FROM provider_subscription_accounts
          WHERE marker LIKE 'functional-%'
          ORDER BY marker`,
      );
      // This historical migration keeps its original mapping; runtime normalization can evolve.
      expect(functional.rows).toEqual(
        FUNCTIONAL_ERROR_CODES.map((code) => ({
          status: ["auth_expired", "decrypt_failed", "materialize_failed"].includes(code) ? "attention" : "ready",
          last_error_code: code,
          cleanup_recovery_error_code: null,
          marker: `functional-${code}`,
        })).sort((left, right) => left.marker.localeCompare(right.marker)),
      );

      const lateEligible = normalized.rows.find((row) => row.marker === "eligible-cleanup");
      const lateAttention = normalized.rows.find((row) => row.marker === "auth-expired-cleanup");
      const lateDisabled = normalized.rows.find((row) => row.marker === "disabled-cleanup");
      for (const late of [lateEligible, lateAttention, lateDisabled]) {
        if (!late) throw new Error("mixed-version cleanup fixture is missing");
      }
      const lateIds = await client.query<{ id: string; marker: string }>(
        `SELECT id, marker
           FROM provider_subscription_accounts
          WHERE marker IN ('eligible-cleanup', 'auth-expired-cleanup', 'disabled-cleanup')`,
      );
      const idByMarker = new Map(lateIds.rows.map((row) => [row.marker, row.id]));
      const lateWrites = [
        [idByMarker.get("eligible-cleanup"), "attention", "provider_limit"],
        [idByMarker.get("auth-expired-cleanup"), "attention", "auth_expired"],
        [idByMarker.get("disabled-cleanup"), "disabled", "decrypt_failed"],
      ] as const;
      for (const [id, status, recoveryCode] of lateWrites) {
        if (!id) throw new Error("mixed-version cleanup fixture id is missing");
        await client.query(
          `UPDATE provider_subscription_accounts
              SET status = $2,
                  last_error_code = 'cleanup_failed',
                  cleanup_recovery_error_code = $3
            WHERE id = $1`,
          [id, status, recoveryCode],
        );
        const beforeForeignRepair = await client.query(`SELECT * FROM provider_subscription_accounts WHERE id = $1`, [
          id,
        ]);
        expect(await normalizeLegacyProviderAccountFailures(client, { userId: foreignUserId, accountId: id })).toBe(0);
        expect((await client.query(`SELECT * FROM provider_subscription_accounts WHERE id = $1`, [id])).rows).toEqual(
          beforeForeignRepair.rows,
        );
        expect(await normalizeLegacyProviderAccountFailures(client, { userId: ownerId, accountId: id })).toBe(1);
      }
      const mixedVersion = await client.query<{
        status: string;
        last_error_code: string | null;
        cleanup_recovery_error_code: string | null;
        marker: string;
      }>(
        `SELECT status, last_error_code, cleanup_recovery_error_code, marker
           FROM provider_subscription_accounts
          WHERE marker IN ('eligible-cleanup', 'auth-expired-cleanup', 'disabled-cleanup')
          ORDER BY marker`,
      );
      expect(mixedVersion.rows).toEqual([
        {
          status: "ready",
          last_error_code: "auth_expired",
          cleanup_recovery_error_code: null,
          marker: "auth-expired-cleanup",
        },
        {
          status: "disabled",
          last_error_code: "decrypt_failed",
          cleanup_recovery_error_code: null,
          marker: "disabled-cleanup",
        },
        {
          status: "ready",
          last_error_code: "provider_limit",
          cleanup_recovery_error_code: null,
          marker: "eligible-cleanup",
        },
      ]);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
