import { createHash } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import type { ActiveAppConnection } from "./app-chat-access.ts";
import { composioUserId } from "./app-wire.ts";
import { ComposioError } from "./composio-client.ts";
import type { ComposioSessionScope, ComposioToolRouter } from "./composio-tool-router.ts";

/**
 * One Composio tool-router session per chat and person (`user_app_sessions`),
 * created on the person's first app call in that chat. Its toolkits and the
 * connected account pinned to each follow the person's live connections: when
 * they change (connect, pause, reconnect), the next call PATCHes the session
 * once, keyed by `toolkits_hash`.
 */

export function sessionScopeOf(connections: readonly ActiveAppConnection[]): ComposioSessionScope {
  const accounts: Record<string, string | null> = {};
  for (const connection of connections) accounts[connection.toolkit] = connection.externalAccountId;
  return { accounts };
}

function sessionScopeHash(scope: ComposioSessionScope): string {
  const pairs = Object.entries(scope.accounts).sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify(pairs)).digest("hex");
}

/** The Composio session id to run this person's calls in for this chat. */
export async function ensureComposioSession(
  deps: { pool: PgPool; router: ComposioToolRouter },
  chat: { sessionId: string; userId: string },
  scope: ComposioSessionScope,
): Promise<string> {
  const { pool, router } = deps;
  const hash = sessionScopeHash(scope);
  const existing = await pool.query<{ composio_session_id: string; toolkits_hash: string }>(
    `SELECT composio_session_id, toolkits_hash FROM user_app_sessions WHERE agent_session_id = $1 AND user_id = $2`,
    [chat.sessionId, chat.userId],
  );
  const row = existing.rows[0];
  if (row && row.toolkits_hash === hash) return row.composio_session_id;
  if (row) {
    try {
      await router.updateSession(row.composio_session_id, scope);
      await pool.query(
        `UPDATE user_app_sessions SET toolkits_hash = $3, updated_at = NOW()
          WHERE agent_session_id = $1 AND user_id = $2`,
        [chat.sessionId, chat.userId, hash],
      );
      return row.composio_session_id;
    } catch (err) {
      // A session Composio no longer has is replaced below; anything else fails the call.
      if (!(err instanceof ComposioError && (err.status === 404 || err.status === 410))) throw err;
    }
  }
  const created = await router.createSession(composioUserId(chat.userId), scope);
  const saved = await pool.query<{ composio_session_id: string }>(
    `INSERT INTO user_app_sessions (agent_session_id, user_id, composio_session_id, toolkits_hash)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (agent_session_id, user_id) DO UPDATE
       SET composio_session_id = EXCLUDED.composio_session_id, toolkits_hash = EXCLUDED.toolkits_hash,
           updated_at = NOW()
     RETURNING composio_session_id`,
    [chat.sessionId, chat.userId, created.sessionId, hash],
  );
  return saved.rows[0]?.composio_session_id ?? created.sessionId;
}
