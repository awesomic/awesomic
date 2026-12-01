import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { createAccountDeletionService } from "@/account-deletion/service.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { hashPassword } from "@/auth/helpers.ts";
import { authenticateConnectBearer } from "./bearer.ts";
import { createPersonalKey, revokeGrant } from "./store.ts";
import { hashConnectToken, mintConnectToken, tokenLast4 } from "./tokens.ts";

const DB_REACHABLE = await isDbReachable();
const RESOURCE = "https://studio.example/mcp";

describe("connect store against PostgreSQL", () => {
  test.skipIf(!DB_REACHABLE)("enforces revocation, disable, membership, and deletion cascades per call", async () => {
    const pool = await getTestPool();
    const nonce = randomUUID();
    const team = await pool.query<{ id: string }>(
      "INSERT INTO teams (name, slug) VALUES ('Connect DB', $1) RETURNING id",
      [`connect-${nonce}`],
    );
    const teamId = team.rows[0]?.id;
    if (!teamId) throw new Error("connect DB fixture did not create a team");
    const user = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, name, email_verified, team_id, role)
       VALUES ($1, $2, 'Connect Admin', TRUE, $3, 'admin') RETURNING id`,
      [`connect-${nonce}@example.test`, await hashPassword("test-password"), teamId],
    );
    const userId = user.rows[0]?.id;
    if (!userId) throw new Error("connect DB fixture did not create a user");
    await pool.query("INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'owner')", [userId, teamId]);
    try {
      const first = await createPersonalKey(pool, { userId, label: "First", scopes: ["read"], resource: RESOURCE });
      const principal = await authenticateConnectBearer(
        pool,
        new Request(RESOURCE, { headers: { Authorization: `Bearer ${first.token}` } }),
        RESOURCE,
      );
      expect(principal).toMatchObject({ userId, teamId, userRole: "user" });
      expect(await revokeGrant(pool, userId, first.key.id, "personal_key")).toBe(true);
      await expect(
        authenticateConnectBearer(
          pool,
          new Request(RESOURCE, { headers: { Authorization: `Bearer ${first.token}` } }),
          RESOURCE,
        ),
      ).rejects.toThrow("Invalid or revoked");

      const disabled = await createPersonalKey(pool, {
        userId,
        label: "Disabled",
        scopes: ["read"],
        resource: RESOURCE,
      });
      await pool.query("UPDATE users SET disabled = TRUE WHERE id = $1", [userId]);
      await expect(
        authenticateConnectBearer(
          pool,
          new Request(RESOURCE, { headers: { Authorization: `Bearer ${disabled.token}` } }),
          RESOURCE,
        ),
      ).rejects.toThrow("Invalid or revoked");
      await pool.query("UPDATE users SET disabled = FALSE WHERE id = $1", [userId]);
      await pool.query("DELETE FROM memberships WHERE user_id = $1 AND team_id = $2", [userId, teamId]);
      await expect(
        authenticateConnectBearer(
          pool,
          new Request(RESOURCE, { headers: { Authorization: `Bearer ${disabled.token}` } }),
          RESOURCE,
        ),
      ).rejects.toThrow("Invalid or revoked");

      await pool.query("DELETE FROM users WHERE id = $1", [userId]);
      expect((await pool.query("SELECT 1 FROM connect_grants WHERE user_id = $1", [userId])).rowCount).toBe(0);
      expect((await pool.query("SELECT 1 FROM connect_tokens WHERE grant_id = $1", [disabled.key.id])).rowCount).toBe(
        0,
      );
    } finally {
      await pool.query("DELETE FROM users WHERE id = $1", [userId]);
      await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
    }
  });

  test.skipIf(!DB_REACHABLE)(
    "rejects token confusion and cascades client deletion to the next bearer call",
    async () => {
      const pool = await getTestPool();
      const nonce = randomUUID();
      const user = await pool.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, name, email_verified)
       VALUES ($1, $2, 'Connect Confusion', TRUE) RETURNING id`,
        [`connect-confusion-${nonce}@example.test`, await hashPassword("test-password")],
      );
      const userId = user.rows[0]?.id;
      if (!userId) throw new Error("connect confusion fixture did not create a user");
      const clientId = `dcr_${randomUUID()}`;
      try {
        const key = await createPersonalKey(pool, { userId, label: "Hash only", scopes: ["read"], resource: RESOURCE });
        const storedGrant = await pool.query("SELECT * FROM connect_grants WHERE id = $1", [key.key.id]);
        const storedToken = await pool.query("SELECT * FROM connect_tokens WHERE grant_id = $1", [key.key.id]);
        const persisted = JSON.stringify([storedGrant.rows, storedToken.rows]);
        expect(persisted).not.toContain(key.token);
        expect(persisted).not.toContain(key.token.slice("awsk_".length));

        const last = key.token.at(-1);
        const flipped = `${key.token.slice(0, -1)}${last === "A" ? "B" : "A"}`;
        await expect(
          authenticateConnectBearer(
            pool,
            new Request(RESOURCE, { headers: { Authorization: `Bearer ${flipped}` } }),
            RESOURCE,
          ),
        ).rejects.toMatchObject({ statusCode: 401 });
        await expect(
          authenticateConnectBearer(
            pool,
            new Request(RESOURCE, { headers: { Authorization: `Bearer ${key.token}` } }),
            "https://other.example/mcp",
          ),
        ).rejects.toMatchObject({ statusCode: 401 });

        await pool.query("INSERT INTO connect_oauth_clients (client_id, client_name) VALUES ($1, 'Cascade client')", [
          clientId,
        ]);
        const grant = await pool.query<{ id: string }>(
          `INSERT INTO connect_grants (user_id, kind, client_id, label, scopes, resource)
         VALUES ($1, 'oauth', $2, 'Cascade client', ARRAY['read'], $3) RETURNING id`,
          [userId, clientId, RESOURCE],
        );
        const grantId = grant.rows[0]?.id;
        if (!grantId) throw new Error("connect confusion fixture did not create a grant");
        const expiredAccess = mintConnectToken("access");
        const keyHashUnderAccessPrefix = mintConnectToken("access");
        const validAccess = mintConnectToken("access");
        await pool.query(
          `INSERT INTO connect_tokens (grant_id, kind, token_hash, last4, expires_at)
         VALUES
           ($1, 'access', $2, $3, now() - interval '1 minute'),
           ($1, 'key', $4, $5, NULL),
           ($1, 'access', $6, $7, now() + interval '1 hour')`,
          [
            grantId,
            hashConnectToken(expiredAccess),
            tokenLast4(expiredAccess),
            hashConnectToken(keyHashUnderAccessPrefix),
            tokenLast4(keyHashUnderAccessPrefix),
            hashConnectToken(validAccess),
            tokenLast4(validAccess),
          ],
        );
        for (const rejected of [expiredAccess, keyHashUnderAccessPrefix]) {
          await expect(
            authenticateConnectBearer(
              pool,
              new Request(RESOURCE, { headers: { Authorization: `Bearer ${rejected}` } }),
              RESOURCE,
            ),
          ).rejects.toMatchObject({ statusCode: 401 });
        }
        await expect(
          authenticateConnectBearer(
            pool,
            new Request(RESOURCE, { headers: { Authorization: `Bearer ${validAccess}` } }),
            RESOURCE,
          ),
        ).resolves.toMatchObject({ grantId });

        await pool.query("DELETE FROM connect_oauth_clients WHERE client_id = $1", [clientId]);
        await expect(
          authenticateConnectBearer(
            pool,
            new Request(RESOURCE, { headers: { Authorization: `Bearer ${validAccess}` } }),
            RESOURCE,
          ),
        ).rejects.toMatchObject({ statusCode: 401 });
      } finally {
        await pool.query("DELETE FROM connect_oauth_clients WHERE client_id = $1", [clientId]);
        await pool.query("DELETE FROM users WHERE id = $1", [userId]);
      }
    },
  );

  test.skipIf(!DB_REACHABLE)("the real account-deletion service removes grants and every token", async () => {
    const pool = await getTestPool();
    const nonce = randomUUID();
    const password = "test-password";
    const email = `connect-delete-${nonce}@example.test`;
    const user = await pool.query<{ id: string }>(
      "INSERT INTO users (email, password_hash, name, email_verified) VALUES ($1, $2, 'Delete Connect', TRUE) RETURNING id",
      [email, await hashPassword(password)],
    );
    const userId = user.rows[0]?.id;
    if (!userId) throw new Error("connect deletion fixture did not create a user");
    const key = await createPersonalKey(pool, { userId, label: "Delete me", scopes: ["read"], resource: RESOURCE });
    const refresh = mintConnectToken("refresh");
    await pool.query(
      `INSERT INTO connect_tokens (grant_id, kind, token_hash, last4, expires_at)
       VALUES ($1, 'refresh', $2, $3, now() + interval '30 days')`,
      [key.key.id, hashConnectToken(refresh), tokenLast4(refresh)],
    );
    const service = createAccountDeletionService(pool, {
      async deleteProjectDrive() {
        return "absent";
      },
      storage: {
        async delete() {},
        async head() {
          return null;
        },
      },
    });
    const ctx: AuthContext = {
      userId,
      email,
      name: "Delete Connect",
      userRole: "user",
      sessionToken: `session-${nonce}`,
      teamId: null,
      teamName: null,
      teamRole: null,
    };
    const previewResponse = await service.preview(
      new Request("http://studio.test/auth/account-deletion/preview", {
        method: "POST",
        headers: { Origin: "http://studio.test" },
      }),
      ctx,
    );
    const previewId = ((await previewResponse.json()) as { preview_id: string }).preview_id;
    const confirm = await service.confirm(
      new Request("http://studio.test/auth/account-deletion/confirm", {
        method: "POST",
        headers: { Origin: "http://studio.test", "Content-Type": "application/json" },
        body: JSON.stringify({ preview_id: previewId, password }),
      }),
      ctx,
    );
    expect(confirm.status).toBe(202);
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await service.processPending();
      const state = await pool.query<{ state: string }>("SELECT state FROM account_deletion_operations WHERE id = $1", [
        previewId,
      ]);
      if (state.rows[0]?.state === "complete") break;
      await Bun.sleep(20);
    }
    expect((await pool.query("SELECT 1 FROM users WHERE id = $1", [userId])).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM connect_grants WHERE id = $1", [key.key.id])).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM connect_tokens WHERE grant_id = $1", [key.key.id])).rowCount).toBe(0);
    await pool.query("DELETE FROM account_deletion_operations WHERE id = $1", [previewId]);
  });
});
