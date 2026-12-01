import { answerOwningUserTurnIdSql } from "@/agent/user-turn-message-types.ts";
import { readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  createProjectTransferService,
  normalizeTransferProjectInput,
  TransferPublicError,
} from "@/projects/project-transfer-service.ts";
import { TRANSFER_PROXY_PREFIX } from "@/projects/transfer-broker-contract.ts";
import { verifyTransferTurnCapability } from "@/projects/transfer-turn-capability.ts";
import type { RuntimeTokenStore, VerifyRuntimeTokenResult } from "@/runtime/runtime-token-store.ts";
import { RUNTIME_TOKEN_PREFIX } from "@/runtime/runtime-token-store.ts";
import { RUNTIME_TOKEN_AUDIENCE_TRANSFER } from "@/runtime/runtime-wire.ts";
import { isSandboxTokenRevoked, validateSandboxTokenWithScope } from "./tokens.ts";

export { TRANSFER_PROXY_PREFIX };

const BEARER_RE = /^Bearer\s+(.+)$/i;
const PUBLIC_TRANSFER_VALIDATION_ERRORS = new Set([
  "transfer_project_name_invalid",
  "transfer_project_name_too_large",
  "transfer_project_purpose_too_large",
  "transfer_project_source_key_invalid",
]);
const PUBLIC_TRANSFER_CAPACITY_ERRORS = new Set(["transfer_project_limit_exceeded", "transfer_memory_limit_exceeded"]);

/**
 * The typed message whose words granted the transfer, for a token bound to
 * either that message's turn or the turn an answer to its question started
 * (`$1` the session, `$2` the token's turn id).
 */
const TURN_SOURCE_MESSAGE_SQL = answerOwningUserTurnIdSql({
  sessionExpression: "$1",
  answerIdTextExpression: "$2::text",
  requireSameAuthor: true,
});

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

type VerifiedTransferToken = Pick<TransferTurnTokenSuccess, "sessionId" | "turnId"> & { actionId?: string };
type TransferTurnTokenSuccess = Extract<VerifyRuntimeTokenResult, { ok: true }>;

export async function handleTransferProxy(
  req: Request,
  deps: { pool: PgPool; runtimeTokenStore?: RuntimeTokenStore; transferCapabilitySecret?: string },
) {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const token = BEARER_RE.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!token) return json({ error: "transfer_capability_invalid" }, 401);

  let verified: VerifiedTransferToken | null = null;
  if (token.startsWith(RUNTIME_TOKEN_PREFIX)) {
    if (!deps.runtimeTokenStore?.verifyBoundTurn) return json({ error: "transfer_capability_invalid" }, 401);
    const result = await deps.runtimeTokenStore.verifyBoundTurn({ token, audience: RUNTIME_TOKEN_AUDIENCE_TRANSFER });
    if (result.ok && result.sessionId && result.turnId)
      verified = { sessionId: result.sessionId, turnId: result.turnId };
  } else if (token.startsWith("transfer_v1.")) {
    const result = verifyTransferTurnCapability(
      token,
      deps.transferCapabilitySecret ?? process.env.SOMIC_MEMORY_CAPABILITY_SECRET ?? "",
    );
    if (result) verified = { sessionId: result.sessionId, turnId: result.messageId, actionId: result.actionId };
  } else {
    const scope = validateSandboxTokenWithScope(token, RUNTIME_TOKEN_AUDIENCE_TRANSFER);
    if (scope?.turnScope && !(await isSandboxTokenRevoked(token))) {
      verified = { sessionId: scope.runScope, turnId: scope.turnScope };
    }
  }
  if (!verified) return json({ error: "transfer_capability_invalid" }, 401);

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req, { maxBytes: 32 * 1024 });
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  if (body.action !== "create_project" || !body.input || typeof body.input !== "object") {
    return json({ error: "invalid_action" }, 400);
  }
  const input = body.input as Record<string, unknown>;
  if (Object.keys(input).some((key) => !["name", "purpose", "source_key"].includes(key))) {
    return json({ error: "invalid_input" }, 400);
  }

  const action = await deps.pool.query<{
    id: string;
    user_id: string;
    team_id: string;
    source_message_key: string;
  }>(
    `SELECT a.id, a.user_id, a.team_id, a.source_message_key
       FROM memory_transfer_actions a
       JOIN agent_messages msg ON msg.id = a.source_message_id
       JOIN agent_sessions s ON s.id = msg.session_id
       JOIN tasks t ON t.id = s.task_id
       JOIN memberships member ON member.user_id = a.user_id AND member.team_id = a.team_id
      WHERE s.id = $1 AND a.source_message_id = COALESCE(${TURN_SOURCE_MESSAGE_SQL}, $2::text::uuid)
        AND a.projects_authorized = TRUE
        AND ($3::uuid IS NULL OR a.id = $3)
        AND a.session_id = s.id AND a.task_id = t.id AND t.project_id IS NULL
        AND t.created_by = a.user_id AND t.team_id IS NULL
        AND s.status = 'running'
        AND msg.role = 'user' AND msg.message_type = 'message'
        AND msg.content->>'type' = 'message' AND msg.content->>'role' = 'user'
        AND msg.content->'author'->>'id' = a.user_id::text
        AND NOT EXISTS (
          SELECT 1
            FROM agent_messages newer
           WHERE newer.session_id = s.id
             AND newer.role = 'user'
             AND newer.message_type = 'message'
             AND newer.seq > msg.seq
        )`,
    [verified.sessionId, verified.turnId, verified.actionId ?? null],
  );
  const row = action.rows[0];
  if (!row) return json({ error: "transfer_action_unauthorized" }, 403);

  // Validate locally so only errors deliberately produced by the transfer
  // input contract can become public; database/driver exceptions stay generic.
  try {
    normalizeTransferProjectInput({ name: input.name, purpose: input.purpose, sourceKey: input.source_key });
  } catch (error) {
    const code = error instanceof Error ? error.message : "transfer_failed";
    return json({ error: PUBLIC_TRANSFER_VALIDATION_ERRORS.has(code) ? code : "transfer_failed" }, 400);
  }
  try {
    return json(
      await createProjectTransferService(deps.pool).createProject({
        transferActionId: row.id,
        userId: row.user_id,
        teamId: row.team_id,
        sourceMessageKey: row.source_message_key,
        name: input.name,
        purpose: input.purpose,
        sourceKey: input.source_key,
      }),
    );
  } catch (_error) {
    const candidate = _error instanceof TransferPublicError ? _error : (_error as { cause?: unknown })?.cause;
    const code = candidate instanceof TransferPublicError ? candidate.publicCode : "";
    return json({ error: PUBLIC_TRANSFER_CAPACITY_ERRORS.has(code) ? code : "transfer_failed" }, 400);
  }
}
