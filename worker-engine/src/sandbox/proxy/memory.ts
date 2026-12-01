import { answerOwningUserTurnIdSql } from "@/agent/user-turn-message-types.ts";
import { readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { MEMORY_MUTATION_GRANT_HEADER, MEMORY_PROXY_PREFIX } from "@/memory/memory-broker-contract.ts";
import { createMemoryService, MemoryRevisionError, type MemoryService } from "@/memory/memory-service.ts";
import { MEMORY_CAPABILITY_PREFIX, verifyMemoryTurnCapability } from "@/memory/memory-turn-capability.ts";
import type { RuntimeTokenStore } from "@/runtime/runtime-token-store.ts";
import { RUNTIME_TOKEN_PREFIX } from "@/runtime/runtime-token-store.ts";
import { RUNTIME_TOKEN_AUDIENCE_MEMORY } from "@/runtime/runtime-wire.ts";
import { isSandboxTokenRevoked, validateSandboxTokenWithScope } from "./tokens.ts";

export { MEMORY_PROXY_PREFIX };

const BEARER_RE = /^Bearer\s+(.+)$/i;
function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

export async function handleMemoryProxy(
  req: Request,
  deps: {
    pool: PgPool;
    runtimeTokenStore?: RuntimeTokenStore;
    memoryCapabilitySecret?: string;
    memoryService?: MemoryService;
  },
) {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const token = BEARER_RE.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!token) return json({ error: "memory_capability_invalid" }, 401);
  let sessionId: string | null = null;
  let messageId: string | null = null;
  let capabilityUserId: string | null = null;
  const capabilitySecret = deps.memoryCapabilitySecret ?? process.env.SOMIC_MEMORY_CAPABILITY_SECRET ?? "";
  if (token.startsWith(RUNTIME_TOKEN_PREFIX)) {
    if (!deps.runtimeTokenStore?.verifyBoundTurn) return json({ error: "memory_capability_invalid" }, 401);
    const verified = await deps.runtimeTokenStore.verifyBoundTurn({ token, audience: RUNTIME_TOKEN_AUDIENCE_MEMORY });
    if (!verified.ok || !verified.sessionId || !verified.turnId)
      return json({ error: "memory_capability_invalid" }, 401);
    sessionId = verified.sessionId;
    messageId = verified.turnId;
  } else if (token.startsWith(MEMORY_CAPABILITY_PREFIX)) {
    const verified = verifyMemoryTurnCapability(token, capabilitySecret);
    if (!verified) return json({ error: "memory_capability_invalid" }, 401);
    sessionId = verified.sessionId;
    messageId = verified.messageId;
    capabilityUserId = verified.userId;
  } else {
    const scope = validateSandboxTokenWithScope(token, RUNTIME_TOKEN_AUDIENCE_MEMORY);
    if (!scope || (await isSandboxTokenRevoked(token))) return json({ error: "memory_capability_invalid" }, 401);
    sessionId = scope.runScope;
    messageId = scope.turnScope ?? null;
  }
  if (!sessionId || !messageId) return json({ error: "memory_capability_invalid" }, 403);
  // `source_message_id` is the typed message whose words authorize Memory: the
  // token's own turn, or the turn whose question the token's answer turn resolved.
  const session = await deps.pool.query<{ user_id: string; source_message_id: string }>(
    `SELECT t.created_by AS user_id, m.id::text AS source_message_id
      FROM agent_sessions s
      JOIN tasks t ON t.id=s.task_id
      JOIN agent_messages m ON m.session_id=s.id
       AND m.id=COALESCE(${answerOwningUserTurnIdSql({ sessionExpression: "$1", answerIdTextExpression: "$2::text", requireSameAuthor: true })}, $2::text::uuid)
      WHERE s.id=$1 AND s.status='running'
        AND m.role='user' AND m.message_type='message'
        AND m.content->>'type'='message' AND m.content->>'role'='user'
        AND m.content->'author'->>'id'=t.created_by::text
        AND NOT EXISTS (
          SELECT 1
            FROM agent_messages newer
           WHERE newer.session_id=s.id
             AND newer.role='user'
             AND newer.message_type='message'
             AND newer.seq>m.seq
        )`,
    [sessionId, messageId],
  );
  const userId = session.rows[0]?.user_id;
  const sourceMessageId = session.rows[0]?.source_message_id;
  if (!userId || !sourceMessageId || (capabilityUserId !== null && capabilityUserId !== userId))
    return json({ error: "memory_capability_invalid" }, 403);
  const transferAction = await deps.pool.query<{
    id: string;
    team_id: string;
    source_message_key: string;
  }>(
    `SELECT a.id, a.team_id, a.source_message_key
       FROM memory_transfer_actions a
       JOIN agent_messages msg ON msg.id=a.source_message_id
       JOIN agent_sessions s ON s.id=msg.session_id
       JOIN tasks t ON t.id=s.task_id
       JOIN memberships member ON member.user_id=a.user_id AND member.team_id=a.team_id
      WHERE a.source_message_id=$1 AND s.id=$2 AND a.user_id=$3
        AND a.session_id=s.id AND a.task_id=t.id AND t.project_id IS NULL
        AND t.created_by=a.user_id AND t.team_id IS NULL
        AND msg.role='user' AND msg.message_type='message'
        AND msg.content->>'type'='message' AND msg.content->>'role'='user'
        AND msg.content->'author'->>'id'=a.user_id::text`,
    [sourceMessageId, sessionId, userId],
  );
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req, { maxBytes: 64 * 1024 });
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const action = body.action;
  const input = (body.input && typeof body.input === "object" ? body.input : {}) as Record<string, unknown>;
  try {
    const service = deps.memoryService ?? createMemoryService(deps.pool);
    const requireMutationGrant = () => {
      const grant = req.headers.get(MEMORY_MUTATION_GRANT_HEADER) ?? "";
      if (!verifyMemoryTurnCapability(grant, capabilitySecret, { sessionId, messageId, userId })) {
        throw new Error("memory_mutation_grant_required");
      }
    };
    if (action === "save") {
      requireMutationGrant();
      if (
        input.consent !== "explicit_current_user_request" ||
        typeof input.content !== "string" ||
        typeof input.category !== "string"
      )
        throw new Error("memory_explicit_consent_required");
      const action = transferAction.rows[0];
      const result = await service.saveExplicit(
        userId,
        input.category as never,
        input.content,
        sourceMessageId,
        action && typeof action.id === "string"
          ? {
              actionId: action.id,
              teamId: action.team_id,
              sourceMessageId,
              sourceMessageKey: action.source_message_key,
            }
          : undefined,
      );
      return json(result);
    }
    if (action === "list") return json(await service.list(userId));
    if (action === "update") {
      requireMutationGrant();
      if (input.consent !== "explicit_current_user_request") throw new Error("memory_explicit_consent_required");
      if (!Number.isInteger(input.expected_revision) || (input.expected_revision as number) < 0)
        throw new Error("memory_revision_required");
      return json(
        await service.updateExplicit(
          userId,
          String(input.id),
          input.category as never,
          input.content as string | undefined,
          typeof input.expected_revision === "number" ? input.expected_revision : undefined,
          sourceMessageId,
        ),
      );
    }
    if (action === "delete") {
      requireMutationGrant();
      if (input.consent !== "explicit_current_user_request") throw new Error("memory_explicit_consent_required");
      if (!Number.isInteger(input.expected_revision) || (input.expected_revision as number) < 0)
        throw new Error("memory_revision_required");
      return json(
        await service.removeExplicit(
          userId,
          String(input.id),
          typeof input.expected_revision === "number" ? input.expected_revision : undefined,
          sourceMessageId,
        ),
      );
    }
    return json({ error: "invalid_action" }, 400);
  } catch (error) {
    if (error instanceof MemoryRevisionError) {
      return json({ error: error.message, current_revision: error.current_revision }, 409);
    }
    return json({ error: error instanceof Error ? error.message : "memory_failed" }, 400);
  }
}
