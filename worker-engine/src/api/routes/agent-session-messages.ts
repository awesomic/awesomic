import { toPublicAgentEnvelope } from "@/agent/public-agent-envelope.ts";
import { type AgentMessageRow, rowToEnvelope } from "@/agent/session-message-row.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireAgentSessionViewer } from "@/api/middleware/require-owner.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID, UnauthorizedError, ValidationError } from "@/shared/index.ts";
import { jsonResponse } from "../utils.ts";

export const AGENT_SESSION_MESSAGES_ROUTE_PATH = "/agent/sessions/:sessionId(uuid)/messages";
export const AGENT_SESSION_MESSAGES_MAX_ROWS = 2_000;

type AuthorizeSession = (pool: PgPool, sessionId: string, ctx: AuthContext) => Promise<void>;

interface AgentSessionMessagesDeps {
  authorizeSession?: AuthorizeSession;
}

const SESSION_MESSAGES_PATH_PATTERN = /^\/agent\/sessions\/([0-9a-f-]+)\/messages$/i;

function parseSeq(value: string | null, name: string): number {
  if (value === null || !/^\d+$/.test(value)) {
    throw new ValidationError(`${name} must be a non-negative safe integer`, {
      [name]: "must be a non-negative safe integer",
    });
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new ValidationError(`${name} must be a non-negative safe integer`, {
      [name]: "must be a non-negative safe integer",
    });
  }
  return parsed;
}

export function createAgentSessionMessagesHandler(pool: PgPool, deps: AgentSessionMessagesDeps = {}) {
  const authorizeSession = deps.authorizeSession ?? requireAgentSessionViewer;

  return async function handleAgentSessionMessages(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.searchParams.has("access_token")) {
      throw new UnauthorizedError("access_token query authentication is not accepted for agent session messages");
    }
    const sessionId = url.pathname.match(SESSION_MESSAGES_PATH_PATTERN)?.[1];
    if (!sessionId || !isValidUUID(sessionId)) {
      throw new ValidationError("session_id must be a valid UUID", { session_id: "must be a valid UUID" });
    }
    const fromSeq = parseSeq(url.searchParams.get("from_seq"), "from_seq");
    const toSeq = parseSeq(url.searchParams.get("to_seq"), "to_seq");
    if (fromSeq > toSeq) {
      throw new ValidationError("from_seq must be less than or equal to to_seq", {
        from_seq: "must be less than or equal to to_seq",
      });
    }

    await authorizeSession(pool, sessionId, ctx);
    const result = await pool.query<AgentMessageRow>(
      `SELECT am.id, am.session_id, am.seq, am.role, am.message_type, am.content,
              am.parent_id, am.subagent_id, am.created_at,
              u.id::text AS author_id, u.email AS author_email, u.name AS author_name,
              u.avatar_url AS author_avatar_url
         FROM agent_messages am
         JOIN agent_sessions s ON s.id = am.session_id
         LEFT JOIN tasks t ON t.id = s.task_id
         LEFT JOIN users u ON u.id = t.created_by
        WHERE am.session_id = $1 AND am.seq BETWEEN $2 AND $3
        ORDER BY am.seq ASC
        LIMIT $4`,
      [sessionId, fromSeq, toSeq, AGENT_SESSION_MESSAGES_MAX_ROWS + 1],
    );
    const rows = result.rows.slice(0, AGENT_SESSION_MESSAGES_MAX_ROWS);
    const lastRow = rows[rows.length - 1];
    return jsonResponse({
      messages: rows.map((row) => toPublicAgentEnvelope(rowToEnvelope(row))),
      next_from_seq: result.rows.length > AGENT_SESSION_MESSAGES_MAX_ROWS && lastRow ? Number(lastRow.seq) + 1 : null,
    });
  };
}
