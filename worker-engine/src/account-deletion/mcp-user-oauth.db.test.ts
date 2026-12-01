import { describe, expect, test } from "bun:test";
import type { RevocableCustomMcpGrant } from "@/agent/custom-mcp-oauth.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { hashPassword } from "@/auth/helpers.ts";
import { getTestPool, isDbReachable } from "../__tests__/setup.ts";
import { createAccountDeletionService } from "./service.ts";

/**
 * A deleted account's custom-app sign-ins are revoked at their providers:
 * the ones in the personal workspace right after confirm removes that
 * workspace's installations, the rest as a recorded effect before the
 * personal-app purge. Afterwards neither OAuth table keeps a row of theirs.
 */

const DB_REACHABLE = await isDbReachable();

const storage = {
  async delete() {},
  async head() {
    return null;
  },
};

describe("account deletion removes custom-app sign-ins", () => {
  test.skipIf(!DB_REACHABLE)(
    "every grant is handed to the provider-side revoke, the team app's while its registration still exists, and no row survives",
    async () => {
      const pool = await getTestPool();
      const nonce = crypto.randomUUID();
      const password = "mcp-oauth-delete-password";
      const userId = (
        await pool.query<{ id: string }>(
          "INSERT INTO users (email, password_hash, name, email_verified) VALUES ($1, $2, 'OAuth Leaver', TRUE) RETURNING id",
          [`oauth-leaver-${nonce}@example.test`, await hashPassword(password, 4)],
        )
      ).rows[0]!.id;
      const colleagueId = (
        await pool.query<{ id: string }>(
          "INSERT INTO users (email, password_hash, name, email_verified) VALUES ($1, 'x', 'Colleague', TRUE) RETURNING id",
          [`oauth-colleague-${nonce}@example.test`],
        )
      ).rows[0]!.id;
      const personalTeamId = (
        await pool.query<{ id: string }>(
          "INSERT INTO teams (name, slug) VALUES ('OAuth Leaver workspace', $1) RETURNING id",
          [`personal-${userId}`],
        )
      ).rows[0]!.id;
      const companyTeamId = (
        await pool.query<{ id: string }>("INSERT INTO teams (name, slug) VALUES ('OAuth company', $1) RETURNING id", [
          `oauth-company-${nonce}`,
        ])
      ).rows[0]!.id;
      await pool.query(
        `INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member'), ($4, $3, 'owner')`,
        [userId, personalTeamId, companyTeamId, colleagueId],
      );

      /** One custom app in `teamId` with a registration and the leaver's grant; returns the grant id. */
      async function appWithGrant(teamId: string, createdBy: string, visibility: string, host: string) {
        const serverId = (
          await pool.query<{ id: string }>(
            `INSERT INTO mcp_servers (slug, display_name, description, category, visibility, source_kind, owner_team_id, created_by, status)
             VALUES ($1, 'OAuth app', 'app', 'custom', $2, 'team_private', $3, $4, 'active') RETURNING id`,
            [`${host}-${nonce}`, visibility, teamId, createdBy],
          )
        ).rows[0]!.id;
        const versionId = (
          await pool.query<{ id: string }>(
            `INSERT INTO mcp_server_versions (server_id, version_label, protocol_version, transport_kind, endpoint_url, content_digest, validation_status)
             VALUES ($1, 'v1', '2025-03-26', 'streamable_http', $2, $3, 'passed') RETURNING id`,
            [serverId, `https://${host}.example.test/mcp`, `${host}-${nonce}`],
          )
        ).rows[0]!.id;
        await pool.query("UPDATE mcp_servers SET latest_version_id = $2 WHERE id = $1", [serverId, versionId]);
        const installationId = (
          await pool.query<{ id: string }>(
            `INSERT INTO mcp_installations (team_id, server_id, version_id, installed_by, status)
             VALUES ($1, $2, $3, $4, 'configured') RETURNING id`,
            [teamId, serverId, versionId, createdBy],
          )
        ).rows[0]!.id;
        const registrationId = crypto.randomUUID();
        await pool.query(
          `INSERT INTO mcp_custom_oauth_clients
             (installation_id, registration_id, issuer, authorization_endpoint, token_endpoint, registration_endpoint,
              revocation_endpoint, resource, client_id, redirect_uri)
           VALUES ($1, $2, $3, $3 || '/authorize', $3 || '/token', $3 || '/register', $3 || '/revoke', $4, 'public-client',
                   'https://app.example.test/api/apps/connections/callback')`,
          [installationId, registrationId, `https://auth-${host}.example.test`, `https://${host}.example.test/mcp`],
        );
        const grantId = (
          await pool.query<{ id: string }>(
            `INSERT INTO mcp_user_oauth_tokens (installation_id, user_id, registration_id, access_ciphertext, refresh_ciphertext)
             VALUES ($1, $2, $3, 'enc:access', 'enc:refresh') RETURNING id`,
            [installationId, userId, registrationId],
          )
        ).rows[0]!.id;
        return { serverId, registrationId, grantId };
      }
      const personalApp = await appWithGrant(personalTeamId, userId, "private", "personal");
      const teamApp = await appWithGrant(companyTeamId, colleagueId, "team", "company");

      const revoked: Array<{ grant: RevocableCustomMcpGrant; registrationPresent: boolean; stashed: boolean }> = [];
      let operationId: string | null = null;
      const service = createAccountDeletionService(pool, {
        storage,
        revokeMcpUserGrant: async (grant) => {
          const registration = await pool.query(
            "SELECT 1 FROM mcp_custom_oauth_clients c JOIN mcp_user_oauth_tokens t ON t.registration_id = c.registration_id WHERE t.id = $1",
            [grant.id],
          );
          // The durable record the effect runs from: the grant copied onto the operation at confirm.
          const manifest = await pool.query<{ ids: string[] | null }>(
            `SELECT ARRAY(SELECT g->>'id' FROM jsonb_array_elements(COALESCE(effect_manifest->'mcp_user_oauth_grants', '[]'::jsonb)) g) AS ids
               FROM account_deletion_operations WHERE id = $1`,
            [operationId],
          );
          revoked.push({
            grant,
            registrationPresent: registration.rowCount === 1,
            stashed: (manifest.rows[0]?.ids ?? []).includes(grant.id),
          });
        },
      });
      const ctx: AuthContext = {
        userId,
        email: `oauth-leaver-${nonce}@example.test`,
        name: "OAuth Leaver",
        userRole: "user",
        sessionToken: "oauth-delete-test",
        teamId: personalTeamId,
        teamName: "OAuth Leaver workspace",
        teamRole: "owner",
      };
      const preview = (await (
        await service.preview(
          new Request("http://studio.test/auth/account-deletion/preview", {
            method: "POST",
            headers: { Origin: "http://studio.test" },
          }),
          ctx,
        )
      ).json()) as { preview_id: string };
      operationId = preview.preview_id;
      const confirm = await service.confirm(
        new Request("http://studio.test/auth/account-deletion/confirm", {
          method: "POST",
          headers: { Origin: "http://studio.test", "Content-Type": "application/json" },
          body: JSON.stringify({ preview_id: preview.preview_id, password }),
        }),
        ctx,
      );
      expect(confirm.status).toBe(202);
      let state: string | null = null;
      let lastError: string | null = null;
      for (let attempt = 0; attempt < 400 && state !== "complete" && !lastError; attempt++) {
        const operation = await pool.query<{ state: string; last_error_code: string | null }>(
          "SELECT state, last_error_code FROM account_deletion_operations WHERE id = $1",
          [preview.preview_id],
        );
        state = operation.rows[0]?.state ?? null;
        lastError = operation.rows[0]?.last_error_code ?? null;
        if (state !== "complete") await Bun.sleep(10);
      }
      expect(lastError).toBeNull();
      expect(state).toBe("complete");

      const byGrant = new Map(revoked.map((entry) => [entry.grant.id, entry]));
      expect([...byGrant.keys()].sort()).toEqual([personalApp.grantId, teamApp.grantId].sort());
      // The personal workspace's installations go at confirm; that grant was copied onto the operation first and
      // the durable effect runner revoked it from that copy (its registration row is already gone by then).
      const personal = byGrant.get(personalApp.grantId)!;
      expect(personal.stashed).toBe(true);
      expect(personal.registrationPresent).toBe(false);
      expect(personal.grant.revocation_endpoint).toBe("https://auth-personal.example.test/revoke");
      // The team app's grant is an effect that runs while its registration is still there.
      const team = byGrant.get(teamApp.grantId)!;
      expect(team.registrationPresent).toBe(true);
      expect(team.grant.revocation_endpoint).toBe("https://auth-company.example.test/revoke");
      expect((await pool.query("SELECT 1 FROM mcp_user_oauth_tokens WHERE user_id = $1", [userId])).rowCount).toBe(0);
      expect(
        (
          await pool.query("SELECT 1 FROM mcp_custom_oauth_clients WHERE registration_id = $1", [
            personalApp.registrationId,
          ])
        ).rowCount,
      ).toBe(0);
      // The colleague's team app and its registration stay.
      expect(
        (
          await pool.query("SELECT 1 FROM mcp_custom_oauth_clients WHERE registration_id = $1", [
            teamApp.registrationId,
          ])
        ).rowCount,
      ).toBe(1);
      expect((await pool.query("SELECT 1 FROM users WHERE id = $1", [userId])).rowCount).toBe(0);

      await pool.query("DELETE FROM account_deletion_operations WHERE id = $1", [preview.preview_id]);
      await pool.query("DELETE FROM teams WHERE id = $1", [companyTeamId]);
      await pool.query("DELETE FROM users WHERE id = $1", [colleagueId]);
    },
    30_000,
  );
});
