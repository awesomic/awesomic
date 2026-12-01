import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createAccountAppConnectionRevoker, createAccountAppPartnerSweep } from "@/apps/app-connection-revoke.ts";
import { createComposioClient } from "@/apps/composio-client.ts";
import { startFakeComposio } from "@/apps/testing/fake-composio.ts";
import { hashPassword } from "@/auth/helpers.ts";
import { getTestPool, isDbReachable } from "../__tests__/setup.ts";
import { createAccountDeletionService } from "./service.ts";

const DB_REACHABLE = await isDbReachable();

const storage = {
  async delete() {},
  async head() {
    return null;
  },
};

describe("account deletion removes connected apps", () => {
  test.skipIf(!DB_REACHABLE)(
    "a deleted account's Gmail grant, and any account Composio holds for it that we never recorded, is removed before the account goes",
    async () => {
      const pool = await getTestPool();
      const fake = startFakeComposio({ apiKey: "fake-composio-key" });
      const nonce = crypto.randomUUID();
      const password = "apps-delete-password";
      try {
        const user = await pool.query<{ id: string }>(
          "INSERT INTO users (email, password_hash, name, email_verified) VALUES ($1, $2, 'Apps Leaver', TRUE) RETURNING id",
          [`apps-leaver-${nonce}@example.test`, await hashPassword(password, 4)],
        );
        const userId = user.rows[0]?.id ?? "";
        const team = await pool.query<{ id: string }>(
          "INSERT INTO teams (name, slug) VALUES ('Apps Leaver workspace', $1) RETURNING id",
          [`personal-${userId}`],
        );
        const teamId = team.rows[0]?.id ?? "";
        await pool.query("INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'owner')", [userId, teamId]);
        await pool.query(
          `INSERT INTO app_catalog (toolkit, name, logo_url, connect_kind)
           VALUES ('gmail', 'Gmail', 'https://logos.composio.dev/api/gmail', 'oauth') ON CONFLICT (toolkit) DO NOTHING`,
        );
        const accountId = `ca_${nonce}`;
        fake.state.accounts.set(accountId, {
          id: accountId,
          user_id: `studio_user_${userId}`,
          toolkit: "gmail",
          auth_config_id: "ac_x",
          status: "ACTIVE",
          callback_url: "http://localhost/",
          display_name: null,
        });
        const connection = await pool.query<{ id: string }>(
          `INSERT INTO user_app_connections (user_id, toolkit, status, external_account_id)
           VALUES ($1, 'gmail', 'active', $2) RETURNING id`,
          [userId, accountId],
        );
        const connectionId = connection.rows[0]?.id ?? "";
        await pool.query(
          `INSERT INTO user_app_scopes (connection_id, user_id, toolkit, scope_type, scope_id)
           VALUES ($1, $2, 'gmail', 'team', $3)`,
          [connectionId, userId, teamId],
        );
        await pool.query(
          `INSERT INTO app_call_log (connection_id, user_id, toolkit, tool_slug, status, duration_ms)
           VALUES ($1, $2, 'gmail', 'GMAIL_FETCH_EMAILS', 'ok', 25)`,
          [connectionId, userId],
        );
        // A sign-in abandoned after Composio created the account: Composio has it, our rows do not.
        const orphanId = `ca_orphan_${nonce}`;
        const strangerId = `ca_stranger_${nonce}`;
        for (const [id, owner] of [
          [orphanId, `studio_user_${userId}`],
          [strangerId, `studio_user_${crypto.randomUUID()}`],
        ] as const) {
          fake.state.accounts.set(id, {
            id,
            user_id: owner,
            toolkit: "slack",
            auth_config_id: "ac_x",
            status: "INITIATED",
            callback_url: "http://localhost/",
            display_name: null,
          });
        }

        // Without a Composio client wired, deletion stops and retries rather than leaving the grant live.
        const unwired = createAccountDeletionService(pool, { storage });
        const ctx: AuthContext = {
          userId,
          email: `apps-leaver-${nonce}@example.test`,
          name: "Apps Leaver",
          userRole: "user",
          sessionToken: "apps-delete-test",
          teamId,
          teamName: "Apps Leaver workspace",
          teamRole: "owner",
        };
        const preview = (await (
          await unwired.preview(
            new Request("http://studio.test/auth/account-deletion/preview", {
              method: "POST",
              headers: { Origin: "http://studio.test" },
            }),
            ctx,
          )
        ).json()) as { preview_id: string };
        const confirm = await unwired.confirm(
          new Request("http://studio.test/auth/account-deletion/confirm", {
            method: "POST",
            headers: { Origin: "http://studio.test", "Content-Type": "application/json" },
            body: JSON.stringify({ preview_id: preview.preview_id, password }),
          }),
          ctx,
        );
        expect(confirm.status).toBe(202);
        let lastError: string | null = null;
        for (let attempt = 0; attempt < 200 && !lastError; attempt++) {
          const operation = await pool.query<{ last_error_code: string | null }>(
            "SELECT last_error_code FROM account_deletion_operations WHERE id = $1",
            [preview.preview_id],
          );
          lastError = operation.rows[0]?.last_error_code ?? null;
          if (!lastError) await Bun.sleep(10);
        }
        expect(lastError).toBe("CLEANUP_RETRY");
        expect(fake.state.accounts.get(accountId)?.status).toBe("ACTIVE");

        await pool.query(
          `UPDATE account_deletion_operations
              SET state = 'running', lease_token = gen_random_uuid(),
                  lease_expires_at = NOW() - INTERVAL '1 second', next_attempt_at = NOW()
            WHERE id = $1`,
          [preview.preview_id],
        );
        const client = createComposioClient({ apiKey: "fake-composio-key", baseUrl: fake.url });
        const wired = createAccountDeletionService(pool, {
          storage,
          revokeAppConnection: createAccountAppConnectionRevoker(pool, client),
          removeAppPartnerAccounts: createAccountAppPartnerSweep(client),
        });
        expect(await wired.processPending()).toBe(1);
        // The abandoned sign-in holds no grant: Composio refuses its revoke (409), and it is still deleted.
        expect(fake.state.revoked).toEqual([accountId]);
        expect(fake.state.deleted).toEqual([accountId, orphanId]);
        expect(fake.state.accounts.has(strangerId)).toBe(true);
        const operation = await pool.query<{ state: string }>(
          "SELECT state FROM account_deletion_operations WHERE id = $1",
          [preview.preview_id],
        );
        expect(operation.rows[0]?.state).toBe("complete");
        expect((await pool.query("SELECT 1 FROM user_app_connections WHERE user_id = $1", [userId])).rowCount).toBe(0);
        expect((await pool.query("SELECT 1 FROM user_app_scopes WHERE user_id = $1", [userId])).rowCount).toBe(0);
        expect((await pool.query("SELECT 1 FROM app_call_log WHERE user_id = $1", [userId])).rowCount).toBe(0);
        await pool.query("DELETE FROM account_deletion_operations WHERE id = $1", [preview.preview_id]);
      } finally {
        fake.stop();
      }
    },
    20_000,
  );
});
