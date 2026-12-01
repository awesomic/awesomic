import {
  AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD,
  AGENT_MESSAGE_BILLING_IDENTITY_FIELD,
  AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD,
  AGENT_MESSAGE_ROUTE_DECISION_FIELD,
  AGENT_MESSAGE_ROUTING_REASON_FIELD,
} from "@/agent/message-execution-context.ts";
import { serializeRouteDecision } from "@/agent/model-capabilities/persistence.ts";
import { NO_DECLARED_NATIVE_TASK_MCP_CONTEXT } from "@/agent/providers/cursor/native-task-context.ts";
import { admitTaskTurnRoute } from "@/api/lib/agent-turn-admission.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { createProjectTransferService } from "@/projects/project-transfer-service.ts";

const PUBLIC_TRANSFER_SUBMISSION_ERRORS = new Set([
  "transfer_request_invalid",
  "transfer_source_invalid",
  "transfer_action_unauthorized",
]);

export function createMemoryTransferHandler(
  pool: PgPool,
  queue?: {
    enqueueAgentTurn(input: {
      sessionId: string;
      taskId: string;
      messageId: string;
      actorUserId: string;
    }): Promise<unknown>;
  },
  admit: typeof admitTaskTurnRoute = admitTaskTurnRoute,
) {
  const service = createProjectTransferService(pool);
  return async (req: Request, ctx: AuthContext): Promise<Response> => {
    try {
      const body = await readJsonBody<Record<string, unknown>>(req, { maxBytes: 220_000 });
      if (
        Object.keys(body).some((key) => !["text", "include_projects"].includes(key)) ||
        typeof body.text !== "string" ||
        typeof body.include_projects !== "boolean"
      ) {
        return jsonResponse({ code: "transfer_request_invalid" }, 400);
      }
      if (!queue) return jsonResponse({ code: "transfer_queue_unavailable" }, 503);
      if (!ctx.teamId) return jsonResponse({ code: "transfer_action_unauthorized" }, 403);

      // This door is route-bound before it may create an action, task, session,
      // message, or outbox row. The transfer owns no pre-existing project.
      const route = await admit(pool, {
        actorUserId: ctx.userId,
        teamId: ctx.teamId,
        projectId: null,
        requestedProvider: "cursor",
        bindingLocked: true,
        nativeMcpRequirements: NO_DECLARED_NATIVE_TASK_MCP_CONTEXT,
        // The turn runs the server's own "Transfer my Memory" line, never a tag.
        prompt: null,
      });
      const action = await service.createTransferJob({
        userId: ctx.userId,
        teamId: ctx.teamId,
        externalContent: body.text,
        includeProjects: body.include_projects,
        executionContext: {
          provider: route.provider,
          [AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD]: route.executionRoute.requestedProvider,
          [AGENT_MESSAGE_ROUTING_REASON_FIELD]: route.executionRoute.reason,
          [AGENT_MESSAGE_BILLING_IDENTITY_FIELD]: route.billingIdentity,
          [AGENT_MESSAGE_ROUTE_DECISION_FIELD]: serializeRouteDecision(route.decision),
          [AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD]: false,
          ...(route.effectiveModel ? { model: route.effectiveModel } : {}),
        },
      });
      const queued = await service.dispatchTransferJob(action.actionId, (input) =>
        queue.enqueueAgentTurn({ ...input, actorUserId: ctx.userId }),
      );
      return jsonResponse({ action: { ...action, queued } }, 202);
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (PUBLIC_TRANSFER_SUBMISSION_ERRORS.has(code))
        return jsonResponse({ code }, code.endsWith("unauthorized") ? 403 : 400);
      if (code.startsWith("AGENT_") || code.includes("route"))
        return jsonResponse({ code: "transfer_route_unavailable" }, 409);
      return jsonResponse({ code: "transfer_failed" }, 500);
    }
  };
}
