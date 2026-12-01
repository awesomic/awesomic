import type { PgPool } from "@/db/pool.ts";
import { appLogoPathSql, type ConnectionStatus, VISIBLE_CONNECTION_STATUSES } from "./app-wire.ts";

/**
 * `user_app_connections` reads and writes. Every statement is scoped by
 * `user_id`, so a caller that passes someone else's row id gets nothing back.
 */

const PENDING_CONNECTION_TTL_SECONDS = 15 * 60;

export interface AppConnectionRow {
  id: string;
  toolkit: string;
  name: string;
  logo_url: string;
  external_account_id: string | null;
  account_label: string | null;
  status: ConnectionStatus;
  enabled: boolean;
  created_at: Date;
  last_used_at: Date | null;
}

const SELECT_ROW = `c.id, c.toolkit, catalog.name, ${appLogoPathSql("c.toolkit")} AS logo_url, c.external_account_id, c.account_label,
  c.status, c.enabled, c.created_at, c.last_used_at`;

export function createAppConnectionsStore(pool: PgPool) {
  return {
    /** The person's apps: live and no-longer-supported rows, newest first. */
    async listVisible(userId: string): Promise<AppConnectionRow[]> {
      const result = await pool.query<AppConnectionRow>(
        `SELECT ${SELECT_ROW}
           FROM user_app_connections c JOIN app_catalog catalog ON catalog.toolkit = c.toolkit
          WHERE c.user_id = $1 AND c.status = ANY($2::text[])
          ORDER BY c.created_at DESC`,
        [userId, VISIBLE_CONNECTION_STATUSES],
      );
      return result.rows;
    },

    /** Apps of a chain the person left before it finished, while that chain is still fresh. */
    async listUnfinished(userId: string): Promise<Array<{ toolkit: string; name: string }>> {
      const result = await pool.query<{ toolkit: string; name: string }>(
        `SELECT DISTINCT ON (c.toolkit) c.toolkit, catalog.name
           FROM user_app_connections c JOIN app_catalog catalog ON catalog.toolkit = c.toolkit
          WHERE c.user_id = $1 AND c.status = 'pending' AND c.expires_at > NOW()
            AND NOT EXISTS (
              SELECT 1 FROM user_app_connections live
               WHERE live.user_id = c.user_id AND live.toolkit = c.toolkit AND live.status = 'active')
          ORDER BY c.toolkit, c.created_at DESC`,
        [userId],
      );
      return result.rows;
    },

    /**
     * One pending row per app of a new chain. Older pending rows for the same
     * apps are closed first, so a restarted chain supersedes the abandoned one.
     */
    async createPending(userId: string, queueId: string, toolkits: readonly string[]): Promise<Record<string, string>> {
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        await db.query(
          `UPDATE user_app_connections
              SET status = 'failed', last_error_code = 'superseded', queue_id = NULL, expires_at = NULL, updated_at = NOW()
            WHERE user_id = $1 AND status = 'pending' AND toolkit = ANY($2::text[])`,
          [userId, toolkits],
        );
        const inserted = await db.query<{ id: string; toolkit: string }>(
          `INSERT INTO user_app_connections (user_id, toolkit, queue_id, expires_at, status)
           SELECT $1, toolkit, $2, NOW() + ($4::int * INTERVAL '1 second'), 'pending'
             FROM UNNEST($3::text[]) AS toolkit
           RETURNING id, toolkit`,
          [userId, queueId, toolkits, PENDING_CONNECTION_TTL_SECONDS],
        );
        await db.query("COMMIT");
        return Object.fromEntries(inserted.rows.map((row) => [row.toolkit, row.id]));
      } catch (err) {
        await db.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        db.release();
      }
    },

    async markFailed(userId: string, connectionId: string, code: string): Promise<void> {
      await pool.query(
        `UPDATE user_app_connections
            SET status = 'failed', last_error_code = $3, queue_id = NULL, expires_at = NULL, updated_at = NOW()
          WHERE id = $1 AND user_id = $2 AND status = 'pending'`,
        [connectionId, userId, code.slice(0, 64)],
      );
    },

    async markQueueFailed(userId: string, queueId: string, code: string): Promise<void> {
      await pool.query(
        `UPDATE user_app_connections
            SET status = 'failed', last_error_code = $3, queue_id = NULL, expires_at = NULL, updated_at = NOW()
          WHERE user_id = $1 AND queue_id = $2 AND status = 'pending'`,
        [userId, queueId, code.slice(0, 64)],
      );
    },

    /**
     * Turn a pending row live. The person's previous live row for the same app
     * is retired in the same transaction (one live row per person and app) and
     * its Composio account id returned, so the caller can remove it there.
     * Returns null when the row is no longer pending (superseded or expired).
     */
    async activate(
      userId: string,
      connectionId: string,
      externalAccountId: string | null,
      label: string | null,
    ): Promise<{ replacedAccountIds: string[] } | null> {
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        const row = await db.query<{ toolkit: string }>(
          `SELECT toolkit FROM user_app_connections
            WHERE id = $1 AND user_id = $2 AND status = 'pending' FOR UPDATE`,
          [connectionId, userId],
        );
        const toolkit = row.rows[0]?.toolkit;
        if (!toolkit) {
          await db.query("ROLLBACK");
          return null;
        }
        const replaced = await db.query<{ external_account_id: string | null }>(
          `UPDATE user_app_connections
              SET status = 'revoked', last_error_code = 'replaced', updated_at = NOW()
            WHERE user_id = $1 AND toolkit = $2 AND status IN ('active', 'expired') AND id <> $3
            RETURNING external_account_id`,
          [userId, toolkit, connectionId],
        );
        await db.query(
          `UPDATE user_app_connections
              SET status = 'active', external_account_id = $3, account_label = $4, queue_id = NULL,
                  expires_at = NULL, last_error_code = NULL, enabled = TRUE, updated_at = NOW()
            WHERE id = $1 AND user_id = $2`,
          [connectionId, userId, externalAccountId, label?.slice(0, 200) ?? null],
        );
        await db.query("COMMIT");
        return {
          replacedAccountIds: replaced.rows
            .map((r) => r.external_account_id)
            .filter((id): id is string => id !== null && id !== externalAccountId),
        };
      } catch (err) {
        await db.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        db.release();
      }
    },

    async setEnabled(userId: string, connectionId: string, enabled: boolean): Promise<AppConnectionRow | null> {
      const result = await pool.query<AppConnectionRow>(
        `UPDATE user_app_connections c SET enabled = $3, updated_at = NOW()
           FROM app_catalog catalog
          WHERE c.id = $1 AND c.user_id = $2 AND c.status = ANY($4::text[]) AND catalog.toolkit = c.toolkit
          RETURNING ${SELECT_ROW}`,
        [connectionId, userId, enabled, VISIBLE_CONNECTION_STATUSES],
      );
      return result.rows[0] ?? null;
    },

    async findVisible(userId: string, connectionId: string): Promise<AppConnectionRow | null> {
      const result = await pool.query<AppConnectionRow>(
        `SELECT ${SELECT_ROW}
           FROM user_app_connections c JOIN app_catalog catalog ON catalog.toolkit = c.toolkit
          WHERE c.id = $1 AND c.user_id = $2 AND c.status = ANY($3::text[])`,
        [connectionId, userId, VISIBLE_CONNECTION_STATUSES],
      );
      return result.rows[0] ?? null;
    },

    async markRevoked(userId: string, connectionId: string): Promise<void> {
      await pool.query(
        `UPDATE user_app_connections SET status = 'revoked', enabled = FALSE, updated_at = NOW()
          WHERE id = $1 AND user_id = $2 AND status <> 'revoked'`,
        [connectionId, userId],
      );
    },

    /**
     * Webhook status from Composio for an account we already bound to a person.
     * Never binds a new account: only the browser callback can prove whose it is.
     */
    async applyAccountStatus(externalAccountId: string, status: "active" | "expired"): Promise<boolean> {
      const from = status === "active" ? "expired" : "active";
      const result = await pool.query(
        `UPDATE user_app_connections SET status = $2, updated_at = NOW()
          WHERE external_account_id = $1 AND status = $3`,
        [externalAccountId, status, from],
      );
      return (result.rowCount ?? 0) > 0;
    },
  };
}

export type AppConnectionsStore = ReturnType<typeof createAppConnectionsStore>;
