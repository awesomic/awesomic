import { describe, expect, test } from "bun:test";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { holdCustomMcpSignInActor } from "../custom-mcp-oauth-routes.ts";

const READY = await isDbReachable();
const id = (result: { rows: Array<{ id: string }> }) => result.rows[0]!.id;

describe.skipIf(!READY)("custom MCP OAuth registration race", () => {
  test("an endpoint edit committed after exchange and before upsert leaves no token", async () => {
    if (!READY) return;
    const pool = await getTestPool();
    const nonce = crypto.randomUUID();
    const teamId = id(
      await pool.query<{ id: string }>("INSERT INTO teams (name,slug) VALUES ('OAuth race',$1) RETURNING id", [
        `oauth-race-${nonce}`,
      ]),
    );
    let userId: string | null = null;
    try {
      userId = id(
        await pool.query<{ id: string }>(
          `INSERT INTO users (email,password_hash,name,email_verified)
        VALUES ($1,'test','OAuth race',TRUE) RETURNING id`,
          [`oauth-race-${nonce}@example.test`],
        ),
      );
      await pool.query("INSERT INTO memberships (user_id,team_id,role) VALUES ($1,$2,'member')", [userId, teamId]);
      const serverId = id(
        await pool.query<{ id: string }>(
          `INSERT INTO mcp_servers
        (slug,display_name,description,category,visibility,source_kind,owner_team_id,created_by,status)
        VALUES ($1,'Race','Race','custom','private','team_private',$2,$3,'active') RETURNING id`,
          [`race-${nonce}`, teamId, userId],
        ),
      );
      const versionId = id(
        await pool.query<{ id: string }>(
          `INSERT INTO mcp_server_versions
        (server_id,version_label,protocol_version,transport_kind,endpoint_url,content_digest,validation_status)
        VALUES ($1,'v1','2025-03-26','streamable_http','https://old.example.test/mcp',$2,'passed') RETURNING id`,
          [serverId, nonce],
        ),
      );
      await pool.query("UPDATE mcp_servers SET latest_version_id=$2 WHERE id=$1", [serverId, versionId]);
      const installationId = id(
        await pool.query<{ id: string }>(
          `INSERT INTO mcp_installations
        (team_id,server_id,version_id,installed_by,status) VALUES ($1,$2,$3,$4,'configured') RETURNING id`,
          [teamId, serverId, versionId, userId],
        ),
      );
      const registrationId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO mcp_custom_oauth_clients
        (installation_id,registration_id,issuer,authorization_endpoint,token_endpoint,registration_endpoint,resource,client_id,redirect_uri)
        VALUES ($1,$2,'https://auth.example.test','https://auth.example.test/authorize','https://auth.example.test/token',
          'https://auth.example.test/register','https://old.example.test/mcp','client','https://app.example.test/api/apps/connections/callback')`,
        [installationId, registrationId],
      );

      const callbackClient = await pool.connect();
      const editClient = await pool.connect();
      try {
        // The provider exchange has completed. The editor now commits the endpoint-change invalidation.
        await editClient.query("BEGIN");
        await editClient.query("DELETE FROM mcp_custom_oauth_clients WHERE installation_id=$1", [installationId]);
        await editClient.query("COMMIT");
        await expect(
          callbackClient.query(
            `INSERT INTO mcp_user_oauth_tokens
          (installation_id,user_id,registration_id,access_ciphertext,connected_at)
          VALUES ($1,$2,$3,'encrypted-test-token',now())`,
            [installationId, userId, registrationId],
          ),
        ).rejects.toThrow();
        expect(
          (await callbackClient.query("SELECT 1 FROM mcp_user_oauth_tokens WHERE installation_id=$1", [installationId]))
            .rowCount,
        ).toBe(0);
      } finally {
        callbackClient.release();
        editClient.release();
      }
    } finally {
      await pool.query("DELETE FROM teams WHERE id=$1", [teamId]);
      if (userId) await pool.query("DELETE FROM users WHERE id=$1", [userId]);
    }
  });

  test("team removal and a finishing sign-in wait on each other without a deadlock, and the sign-in loses", async () => {
    if (!READY) return;
    const pool = await getTestPool();
    const nonce = crypto.randomUUID();
    const teamId = id(
      await pool.query<{ id: string }>("INSERT INTO teams (name,slug) VALUES ('OAuth offboarding',$1) RETURNING id", [
        `oauth-offboard-${nonce}`,
      ]),
    );
    let userId: string | null = null;
    try {
      userId = id(
        await pool.query<{ id: string }>(
          `INSERT INTO users (email,password_hash,name,email_verified,team_id)
        VALUES ($1,'test','OAuth offboarding',TRUE,$2) RETURNING id`,
          [`oauth-offboard-${nonce}@example.test`, teamId],
        ),
      );
      await pool.query("INSERT INTO memberships (user_id,team_id,role) VALUES ($1,$2,'member')", [userId, teamId]);
      const removal = await pool.connect();
      const callback = await pool.connect();
      try {
        // Team removal's own order (team-settings.ts): the membership first, then the user's current team.
        await removal.query("BEGIN");
        await removal.query("SET LOCAL lock_timeout = '3s'");
        await removal.query("DELETE FROM memberships WHERE user_id = $1 AND team_id = $2", [userId, teamId]);
        // The callback's final write starts meanwhile: it holds the account and waits on the membership.
        await callback.query("BEGIN");
        await callback.query("SET LOCAL lock_timeout = '3s'");
        const held = holdCustomMcpSignInActor(callback, userId, teamId);
        await Bun.sleep(100);
        // Removal must not wait on the callback's account lock — that wait would close a cycle.
        await removal.query("UPDATE users SET team_id = NULL WHERE id = $1 AND team_id = $2", [userId, teamId]);
        await removal.query("COMMIT");
        // Released, the callback finds no membership and writes nothing.
        expect(await held).toBe(false);
        await callback.query("ROLLBACK");
      } finally {
        await removal.query("ROLLBACK").catch(() => undefined);
        await callback.query("ROLLBACK").catch(() => undefined);
        removal.release();
        callback.release();
      }
    } finally {
      await pool.query("DELETE FROM teams WHERE id=$1", [teamId]);
      if (userId) await pool.query("DELETE FROM users WHERE id=$1", [userId]);
    }
  });
});
