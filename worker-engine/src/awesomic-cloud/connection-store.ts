import type { PgPool } from "@/db/pool.ts";
import { decryptTeamSecret, encryptTeamSecret } from "@/secrets/team-secrets.ts";
import { createLogger } from "@/shared/logger.ts";

/**
 * The one `awesomic_connection` row of this Studio. The refresh token is the connecting
 * admin's Awesomic user token (scopes `instance content:read`); it is stored only encrypted
 * and never leaves this module in a log line or an API answer.
 */
const AWESOMIC_CONNECTION_STATUSES = ["pending", "connected", "disconnected"] as const;
export type AwesomicConnectionStatus = (typeof AWESOMIC_CONNECTION_STATUSES)[number];

export interface AwesomicConnection {
  readonly instanceId: string;
  readonly status: AwesomicConnectionStatus;
  readonly teamId: string | null;
  readonly oauthClientId: string | null;
  readonly connectedBy: { readonly name: string | null; readonly email: string } | null;
  readonly connectedAt: string | null;
  readonly lastHeartbeatAt: string | null;
  readonly lastContentSyncAt: string | null;
}

const log = createLogger("awesomic-connection");

type Db = Pick<PgPool, "query">;

interface ConnectionDbRow {
  instance_id: string;
  status: string;
  team_id: string | null;
  oauth_client_id: string | null;
  connected_by_name: string | null;
  connected_by_email: string | null;
  connected_at: Date | null;
  last_heartbeat_at: Date | null;
  last_content_sync_at: Date | null;
}

function parseStatus(value: string): AwesomicConnectionStatus {
  const status = AWESOMIC_CONNECTION_STATUSES.find((member) => member === value);
  if (!status) throw new Error(`awesomic_connection has an unknown status: ${value}`);
  return status;
}

const iso = (value: Date | null) => (value ? value.toISOString() : null);

/** Reads the row, creating it (status `pending`, a fresh instance id) the first time. */
export async function readAwesomicConnection(db: Db): Promise<AwesomicConnection> {
  await db.query("INSERT INTO awesomic_connection (singleton) VALUES (TRUE) ON CONFLICT (singleton) DO NOTHING");
  const { rows } = await db.query<ConnectionDbRow>(
    `SELECT c.instance_id, c.status, c.team_id, c.oauth_client_id, u.name AS connected_by_name,
            u.email AS connected_by_email, c.connected_at, c.last_heartbeat_at, c.last_content_sync_at
       FROM awesomic_connection c LEFT JOIN users u ON u.id = c.connected_by`,
  );
  const row = rows[0];
  if (!row) throw new Error("awesomic_connection row is missing after insert");
  return {
    instanceId: row.instance_id,
    status: parseStatus(row.status),
    teamId: row.team_id,
    oauthClientId: row.oauth_client_id,
    connectedBy: row.connected_by_email ? { name: row.connected_by_name, email: row.connected_by_email } : null,
    connectedAt: iso(row.connected_at),
    lastHeartbeatAt: iso(row.last_heartbeat_at),
    lastContentSyncAt: iso(row.last_content_sync_at),
  };
}

export async function saveAwesomicConnected(
  db: Db,
  input: { teamId: string; oauthClientId: string; refreshToken: string; userId: string },
): Promise<void> {
  await db.query(
    `UPDATE awesomic_connection
        SET status = 'connected', team_id = $1, oauth_client_id = $2, refresh_token_enc = $3, connected_by = $4,
            connected_at = NOW(), updated_at = NOW()`,
    [input.teamId, input.oauthClientId, encryptTeamSecret(input.refreshToken), input.userId],
  );
}

/** Awesomic rotates the refresh token on every use; only the newest one is kept. */
export async function saveRotatedAwesomicRefreshToken(db: Db, refreshToken: string): Promise<void> {
  await db.query(
    "UPDATE awesomic_connection SET refresh_token_enc = $1, updated_at = NOW() WHERE status = 'connected'",
    [encryptTeamSecret(refreshToken)],
  );
}

/** The stored token, or `null` when not connected. An unreadable token disconnects. */
export async function readAwesomicRefreshToken(db: Db): Promise<{ clientId: string; refreshToken: string } | null> {
  const { rows } = await db.query<{ oauth_client_id: string; refresh_token_enc: string }>(
    "SELECT oauth_client_id, refresh_token_enc FROM awesomic_connection WHERE status = 'connected'",
  );
  const row = rows[0];
  if (!row) return null;
  try {
    return { clientId: row.oauth_client_id, refreshToken: decryptTeamSecret(row.refresh_token_enc) };
  } catch {
    log.warn("Stored Awesomic token cannot be decrypted; marking the Studio disconnected", {
      event: "awesomic.token_unreadable",
    });
    await markAwesomicDisconnected(db);
    return null;
  }
}

/** Disconnect, revocation on Awesomic, or "Continue without Awesomic": no token, no step. */
export async function markAwesomicDisconnected(db: Db): Promise<void> {
  await db.query(
    `UPDATE awesomic_connection
        SET status = 'disconnected', team_id = NULL, oauth_client_id = NULL, refresh_token_enc = NULL,
            connected_by = NULL, connected_at = NULL, updated_at = NOW()`,
  );
}

export async function markAwesomicHeartbeat(db: Db): Promise<void> {
  await db.query("UPDATE awesomic_connection SET last_heartbeat_at = NOW() WHERE status = 'connected'");
}
