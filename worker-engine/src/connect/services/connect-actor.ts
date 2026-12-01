import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { UnauthorizedError } from "@/shared/errors.ts";
import { ConnectError, connectNotFound } from "../errors.ts";
import type { ConnectScope, ExternalPrincipal } from "../principal.ts";
import { getPublicOrigin } from "../public-origin.ts";

/** The Studio person an external client acts as, re-read from its live grant on every call. */
export type ExternalActor = { ctx: AuthContext; clientLabel: string; clientId: string | null };

export async function loadConnectActor(pool: PgPool, principal: ExternalPrincipal): Promise<ExternalActor> {
  const result = await pool.query<{
    email: string;
    name: string | null;
    avatar_url: string | null;
    team_id: string | null;
    team_name: string | null;
    team_role: string | null;
    label: string;
    client_id: string | null;
    client_name: string | null;
  }>(
    `SELECT u.email, u.name, u.avatar_url, u.team_id::text, team.name AS team_name, membership.role AS team_role,
            connection.label, connection.client_id, oauth.client_name
       FROM connect_grants connection
       JOIN users u ON u.id = connection.user_id
       LEFT JOIN teams team ON team.id = u.team_id
       LEFT JOIN memberships membership ON membership.user_id = u.id AND membership.team_id = u.team_id
       LEFT JOIN connect_oauth_clients oauth ON oauth.client_id = connection.client_id
      WHERE connection.id = $1 AND connection.user_id = $2 AND connection.revoked_at IS NULL AND u.disabled = FALSE
        AND (u.team_id IS NULL OR membership.user_id IS NOT NULL)`,
    [principal.grantId, principal.userId],
  );
  const row = result.rows[0];
  if (!row) throw connectNotFound();
  return {
    ctx: {
      userId: principal.userId,
      email: row.email,
      name: row.name ?? "",
      avatarUrl: row.avatar_url,
      userRole: "user",
      sessionToken: "",
      teamId: row.team_id,
      teamName: row.team_name,
      teamRole: row.team_role,
    },
    clientId: row.client_id,
    clientLabel: row.label.trim() || row.client_name?.trim() || principal.clientLabel,
  };
}

export function requireConnectScope(principal: ExternalPrincipal, scope: ConnectScope): void {
  if (principal.scopes.has(scope)) return;
  const reconnect = `${getPublicOrigin()}/settings/agent#connect`;
  const message =
    principal.kind === "personal_key"
      ? `This key is read-only. Create a new key with 'Read and start chats' at ${reconnect}`
      : `This connection is read-only. Reconnect at ${reconnect} and leave 'Allow starting chats' ticked`;
  throw new ConnectError("scope_missing", message);
}

/** A long poll re-checks this on every read: revoking a key ends the poll with a 401. */
export async function assertConnectGrantActive(pool: PgPool, principal: ExternalPrincipal): Promise<void> {
  const active = await pool.query(
    `SELECT 1 FROM connect_grants connection JOIN users u ON u.id = connection.user_id
      WHERE connection.id = $1 AND connection.user_id = $2 AND connection.revoked_at IS NULL AND u.disabled = FALSE`,
    [principal.grantId, principal.userId],
  );
  if (!active.rows[0]) throw new UnauthorizedError("Invalid or revoked connect token");
}
