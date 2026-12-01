import type { PgPool } from "@/db/pool.ts";
import type { ConnectScope, ExternalPrincipal } from "./principal.ts";
import { externalPrincipal } from "./principal.ts";
import { hashConnectToken, mintConnectToken, tokenLast4 } from "./tokens.ts";

interface GrantView {
  id: string;
  kind: "oauth" | "personal_key";
  label: string;
  scopes: ConnectScope[];
  resource: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  redirect_host?: string | null;
}

interface PersonalKeyView extends GrantView {
  last4: string;
}

export async function createPersonalKey(
  pool: PgPool,
  input: { userId: string; label: string; scopes: ConnectScope[]; resource: string },
): Promise<{ key: PersonalKeyView; token: string }> {
  const plaintext = mintConnectToken("key");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const grant = await client.query<GrantView>(
      `INSERT INTO connect_grants (user_id, kind, label, scopes, resource)
       VALUES ($1, 'personal_key', $2, $3, $4)
       RETURNING id, kind, label, scopes, resource, created_at, last_used_at, revoked_at`,
      [input.userId, input.label, input.scopes, input.resource],
    );
    const row = grant.rows[0];
    if (!row) throw new Error("CONNECT_GRANT_INSERT_FAILED");
    const last4 = tokenLast4(plaintext);
    await client.query(`INSERT INTO connect_tokens (grant_id, kind, token_hash, last4) VALUES ($1, 'key', $2, $3)`, [
      row.id,
      hashConnectToken(plaintext),
      last4,
    ]);
    await client.query("COMMIT");
    return { key: { ...row, last4 }, token: plaintext };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function listGrants(pool: PgPool, userId: string, kind?: GrantView["kind"]): Promise<GrantView[]> {
  const result = await pool.query<GrantView>(
    `SELECT g.id, g.kind, g.label, g.scopes, g.resource, g.created_at, g.last_used_at, g.revoked_at,
            CASE
              WHEN g.kind = 'oauth' THEN NULLIF(split_part(regexp_replace(client.redirect_uris->>0, '^[^:]+://', ''), '/', 1), '')
              ELSE NULL
            END AS redirect_host
       FROM connect_grants g
       LEFT JOIN connect_oauth_clients client ON client.client_id = g.client_id
      WHERE g.user_id = $1 AND g.revoked_at IS NULL AND ($2::text IS NULL OR g.kind = $2)
      ORDER BY g.created_at DESC`,
    [userId, kind ?? null],
  );
  return result.rows;
}

export async function listPersonalKeys(pool: PgPool, userId: string): Promise<PersonalKeyView[]> {
  const result = await pool.query<PersonalKeyView>(
    `SELECT g.id, g.kind, g.label, g.scopes, g.resource, g.created_at, g.last_used_at, g.revoked_at, t.last4
       FROM connect_grants g
       JOIN connect_tokens t ON t.grant_id = g.id AND t.kind = 'key'
      WHERE g.user_id = $1 AND g.kind = 'personal_key' AND g.revoked_at IS NULL
      ORDER BY g.created_at DESC`,
    [userId],
  );
  return result.rows;
}

export async function revokeGrant(
  pool: PgPool,
  userId: string,
  grantId: string,
  kind?: GrantView["kind"],
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `UPDATE connect_grants SET revoked_at = COALESCE(revoked_at, now())
        WHERE id = $1 AND user_id = $2 AND ($3::text IS NULL OR kind = $3) RETURNING id`,
      [grantId, userId, kind ?? null],
    );
    if (result.rowCount === 1) await client.query(`DELETE FROM connect_tokens WHERE grant_id = $1`, [grantId]);
    await client.query("COMMIT");
    return result.rowCount === 1;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function authenticateToken(
  pool: PgPool,
  token: string,
  resource: string,
): Promise<ExternalPrincipal | null> {
  const result = await pool.query<{
    grant_id: string;
    kind: "oauth" | "personal_key";
    user_id: string;
    team_id: string | null;
    scopes: ConnectScope[];
    label: string;
  }>(
    `SELECT g.id AS grant_id, g.kind, g.user_id, u.team_id, g.scopes, g.label
       FROM connect_tokens t JOIN connect_grants g ON g.id = t.grant_id
       JOIN users u ON u.id = g.user_id
       LEFT JOIN memberships m ON m.user_id = u.id AND m.team_id = u.team_id
      WHERE t.token_hash = $1 AND (t.expires_at IS NULL OR t.expires_at > now())
        AND t.consumed_at IS NULL AND t.kind IN ('key', 'access')
        AND ((t.kind = 'key' AND $3) OR (t.kind = 'access' AND $4))
        AND g.revoked_at IS NULL AND g.resource = $2 AND u.disabled = FALSE
        AND (u.team_id IS NULL OR m.user_id IS NOT NULL)`,
    [hashConnectToken(token), resource, token.startsWith("awsk_"), token.startsWith("awat_")],
  );
  const row = result.rows[0];
  if (!row) return null;
  await pool.query(
    `UPDATE connect_grants SET last_used_at = now()
      WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
    [row.grant_id],
  );
  return externalPrincipal({
    grantId: row.grant_id,
    kind: row.kind,
    userId: row.user_id,
    teamId: row.team_id,
    scopes: new Set(row.scopes),
    clientLabel: row.label,
  });
}
