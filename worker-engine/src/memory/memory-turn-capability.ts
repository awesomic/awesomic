import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { answerOwningUserTurnIdSql } from "@/agent/user-turn-message-types.ts";
import type { PgPool } from "@/db/pool.ts";
import { normalizeSandboxProxyOrigin } from "@/sandbox/proxy/sandbox-proxy-origin.ts";
import { PROJECT_VM_SESSION_CEILING_MS } from "@/sandbox/timeout-deadline.ts";
import { MEMORY_PROXY_PREFIX } from "./memory-broker-contract.ts";

export const MEMORY_CAPABILITY_PREFIX = "mem_v1.";
/** A turn may run to the session ceiling; each use re-checks that the turn is still running. */
export const MEMORY_CAPABILITY_TTL_MS = PROJECT_VM_SESSION_CEILING_MS;

export interface MemoryTurnCapabilityClaims {
  readonly sessionId: string;
  readonly messageId: string;
  readonly userId: string;
  readonly expiresAt: number;
}

export interface MemoryBrokerCapability {
  readonly url: string;
  readonly token: string;
  /** Proof that this turn may change Memory; issued for every eligible owner turn. */
  readonly mutationGrant: string;
}

interface MemoryAuthorityRow {
  user_id: string;
}

function sign(encodedClaims: string, secret: string): string {
  return createHmac("sha256", secret).update(encodedClaims).digest("base64url");
}

export function issueMemoryTurnCapability(
  claims: Omit<MemoryTurnCapabilityClaims, "expiresAt">,
  secret: string,
  options: { now?: number; ttlMs?: number } = {},
): string {
  if (secret.length < 32) throw new Error("memory_capability_secret_unavailable");
  const now = options.now ?? Date.now();
  const encodedClaims = Buffer.from(
    JSON.stringify({
      v: 1,
      session_id: claims.sessionId,
      message_id: claims.messageId,
      user_id: claims.userId,
      expires_at: now + (options.ttlMs ?? MEMORY_CAPABILITY_TTL_MS),
      nonce: randomBytes(16).toString("base64url"),
    }),
  ).toString("base64url");
  return `${MEMORY_CAPABILITY_PREFIX}${encodedClaims}.${sign(encodedClaims, secret)}`;
}

export function verifyMemoryTurnCapability(
  token: string,
  secret: string,
  expected?: {
    sessionId?: string;
    messageId?: string;
    userId?: string;
    now?: number;
  },
): MemoryTurnCapabilityClaims | null {
  if (secret.length < 32 || !token.startsWith(MEMORY_CAPABILITY_PREFIX)) return null;
  const body = token.slice(MEMORY_CAPABILITY_PREFIX.length);
  const separator = body.lastIndexOf(".");
  if (separator <= 0) return null;
  const encodedClaims = body.slice(0, separator);
  const received = Buffer.from(body.slice(separator + 1));
  const calculated = Buffer.from(sign(encodedClaims, secret));
  if (received.length !== calculated.length || !timingSafeEqual(received, calculated)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encodedClaims, "base64url").toString("utf8")) as Record<string, unknown>;
    if (
      parsed.v !== 1 ||
      typeof parsed.session_id !== "string" ||
      typeof parsed.message_id !== "string" ||
      typeof parsed.user_id !== "string" ||
      typeof parsed.expires_at !== "number" ||
      typeof parsed.nonce !== "string" ||
      parsed.expires_at <= (expected?.now ?? Date.now())
    ) {
      return null;
    }
    if (expected?.sessionId !== undefined && parsed.session_id !== expected.sessionId) return null;
    if (expected?.messageId !== undefined && parsed.message_id !== expected.messageId) return null;
    if (expected?.userId !== undefined && parsed.user_id !== expected.userId) return null;
    return {
      sessionId: parsed.session_id,
      messageId: parsed.message_id,
      userId: parsed.user_id,
      expiresAt: parsed.expires_at,
    };
  } catch {
    return null;
  }
}

/**
 * The typed message whose words authorize Memory, for a turn keyed by either
 * that message or an answer to a question it asked (`$1` the turn id, `$2` the
 * session). The authority checks still require a typed message.
 */
const TURN_SOURCE_MESSAGE_SQL = answerOwningUserTurnIdSql({
  sessionExpression: "$2",
  answerIdTextExpression: "$1::text",
  requireSameAuthor: true,
});

export async function resolveMemoryBrokerCapability(
  pool: PgPool,
  input: { sessionId: string; taskId: string; messageId: string; secret?: string; proxyBaseUrl?: string },
): Promise<MemoryBrokerCapability | null> {
  if (!input.secret || !input.proxyBaseUrl) return null;
  let origin: string;
  try {
    origin = normalizeSandboxProxyOrigin(input.proxyBaseUrl).origin;
  } catch {
    return null;
  }
  const result = await pool.query<MemoryAuthorityRow>(
    `SELECT t.created_by::text AS user_id
       FROM agent_messages msg
       JOIN agent_sessions s ON s.id=msg.session_id
       JOIN tasks t ON t.id=s.task_id
       LEFT JOIN projects p ON p.id=t.project_id
       LEFT JOIN memory_transfer_actions transfer
         ON transfer.source_message_id=msg.id
        AND transfer.user_id=t.created_by
        AND transfer.task_id=t.id AND transfer.session_id=s.id
       LEFT JOIN memberships transfer_member
         ON transfer_member.user_id=transfer.user_id AND transfer_member.team_id=transfer.team_id
      WHERE msg.id=COALESCE(${TURN_SOURCE_MESSAGE_SQL}, $1::text::uuid) AND s.id=$2 AND t.id=$3
        AND s.status='running'
        AND msg.role='user' AND msg.message_type='message'
        AND msg.content->>'type'='message' AND msg.content->>'role'='user'
        AND msg.content->'author'->>'id'=t.created_by::text
        AND (
          (t.project_id IS NULL AND t.team_id IS NULL AND transfer.id IS NOT NULL AND transfer_member.user_id IS NOT NULL)
          OR (p.visibility='private' AND p.created_by=t.created_by)
        )
        AND NOT EXISTS (
          SELECT 1
            FROM agent_messages newer
           WHERE newer.session_id=s.id
             AND newer.role='user'
             AND newer.message_type='message'
             AND newer.seq>msg.seq
        )`,
    [input.messageId, input.sessionId, input.taskId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const token = issueMemoryTurnCapability(
    { sessionId: input.sessionId, messageId: input.messageId, userId: row.user_id },
    input.secret,
  );
  return {
    url: `${origin}${MEMORY_PROXY_PREFIX}`,
    token,
    mutationGrant: token,
  };
}
