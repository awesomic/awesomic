import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { getTestPool, isDbReachable, withTx } from "@/__tests__/setup.ts";
import { createAuthMiddleware } from "../auth.ts";

const DB_REACHABLE = await isDbReachable();

interface SessionExpiryRow {
  seconds_remaining: number;
}

async function secondsRemaining(
  pool: { query: <T>(sql: string, params: unknown[]) => Promise<{ rows: T[] }> },
  token: string,
) {
  const result = await pool.query<SessionExpiryRow>(
    "SELECT EXTRACT(EPOCH FROM (expires_at - NOW()))::float8 AS seconds_remaining FROM sessions WHERE token = $1",
    [token],
  );
  return result.rows[0]?.seconds_remaining;
}

describe.skipIf(!DB_REACHABLE)("auth session refresh PostgreSQL boundary", () => {
  test("keeps fresh sessions unchanged, extends eligible sessions, and rejects expiry races", async () => {
    await withTx(await getTestPool(), async (client) => {
      const pool = client as never;
      const userId = randomUUID();
      const freshToken = `synthetic-fresh-${randomUUID()}`;
      const eligibleToken = `synthetic-eligible-${randomUUID()}`;
      const expiryRaceToken = `synthetic-expiry-race-${randomUUID()}`;
      const expiredToken = `synthetic-expired-${randomUUID()}`;

      await client.query("INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'synthetic-hash')", [
        userId,
        `session-refresh-${userId}@example.test`,
      ]);
      await client.query(
        `INSERT INTO sessions (user_id, token, expires_at)
         VALUES
           ($1, $2, NOW() + INTERVAL '25 days'),
           ($1, $3, NOW() + INTERVAL '22 days 23 hours 59 minutes 55 seconds'),
           ($1, $4, NOW() + INTERVAL '1 minute'),
           ($1, $5, NOW() - INTERVAL '1 minute')`,
        [userId, freshToken, eligibleToken, expiryRaceToken, expiredToken],
      );

      const { withAuth } = createAuthMiddleware(pool);
      const admitted = async (_request: Request, context: { sessionToken: string }) =>
        new Response(context.sessionToken, { status: 200 });

      const freshResponse = await withAuth(admitted as never)(
        new Request("https://test.local/auth", { headers: { Authorization: `Bearer ${freshToken}` } }),
      );
      expect(await freshResponse.text()).toBe(freshToken);
      expect(freshResponse.headers.get("Set-Cookie")).toContain(`__Host-somic_session=${freshToken}`);
      expect(await secondsRemaining(client, freshToken)).toBeGreaterThan(24 * 24 * 60 * 60);
      expect(await secondsRemaining(client, freshToken)).toBeLessThan(26 * 24 * 60 * 60);

      const eligibleResponse = await withAuth(admitted as never)(
        new Request("https://test.local/auth", { headers: { Cookie: `__Host-somic_session=${eligibleToken}` } }),
      );
      expect(await eligibleResponse.text()).toBe(eligibleToken);
      expect(eligibleResponse.headers.get("Set-Cookie")).toContain(`__Host-somic_session=${eligibleToken}`);
      expect(await secondsRemaining(client, eligibleToken)).toBeGreaterThan(29.9 * 24 * 60 * 60);
      expect(await secondsRemaining(client, eligibleToken)).toBeLessThan(30.1 * 24 * 60 * 60);

      const expiryRaceResponse = await withAuth(async () => {
        await client.query("UPDATE sessions SET expires_at = NOW() - INTERVAL '1 second' WHERE token = $1", [
          expiryRaceToken,
        ]);
        return new Response("handler completed", { status: 200 });
      })(new Request("https://test.local/auth", { headers: { Cookie: `__Host-somic_session=${expiryRaceToken}` } }));
      expect(await expiryRaceResponse.text()).toBe("handler completed");
      expect(expiryRaceResponse.headers.get("Set-Cookie")).toBeNull();
      expect(await secondsRemaining(client, expiryRaceToken)).toBeLessThan(0);

      await expect(
        withAuth(admitted as never)(
          new Request("https://test.local/auth", { headers: { Authorization: `Bearer ${expiredToken}` } }),
        ),
      ).rejects.toThrow("Invalid or expired session");
      expect(await secondsRemaining(client, expiredToken)).toBeLessThan(0);
    });
  });
});
