/**
 * `POST /marketplace/human-tasks/message`: a message on a Talent brief (#4990).
 *
 * A matching-first brief sends its Marketplace task in this same request, once the first message is
 * accepted, and that send acts from the brief's seat. So a session that may not send is refused
 * before the message is accepted: briefing admission (`assertHumanBriefingAdmission`) refuses an
 * impersonated session with 403, as Approve and Retry do.
 */

import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import { readJsonBody } from "@/api/utils.ts";
import type { BillingService } from "@/billing/billing-service.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  type AgentMessageMentionHook,
  type AgentMessageQueue,
  type AgentMessageTitleHook,
  createAgentMessageHandler,
} from "./agent-message.ts";

type AuthedHandler = (req: Request, ctx: AuthContext) => Promise<Response>;

export function createHumanBriefMessageRoute(deps: {
  /** The agent message handler with the `human_briefing` profile. */
  sendMessage: (req: Request, ctx: AuthContext) => Promise<Response>;
  /** Sends a matching-first brief's task after its first message; never throws. */
  matchingFirst: { afterFirstMessage(ctx: AuthContext, taskId: string): Promise<unknown> };
}) {
  return async (req: Request, ctx: AuthContext): Promise<Response> => {
    // The task id, read from a copy before the handler takes the body. Read with the handler's
    // own body cap, so the copy is bounded exactly like the original.
    const sent = await readJsonBody<{ task_id?: unknown; taskId?: unknown }>(req.clone()).catch(() => null);
    const response = await deps.sendMessage(req, ctx);
    const taskId = typeof sent?.task_id === "string" ? sent.task_id : sent?.taskId;
    // A Marketplace refusal leaves the brief "Couldn't send to matching".
    if (response.ok && typeof taskId === "string") await deps.matchingFirst.afterFirstMessage(ctx, taskId);
    return response;
  };
}

/**
 * The mounted brief message handler: the agent message handler with the `human_briefing` profile,
 * wrapped so a matching-first brief sends its task after the first accepted message. Null when the
 * agent loop's stores are not wired (the same condition as the agent message route).
 */
export function createHumanBriefMessageHandler(deps: {
  pool: PgPool;
  agentSessionStore?: AgentSessionStore;
  agentMessageQueue?: AgentMessageQueue;
  chatEventBus?: ChatEventBus;
  agentMessageTitleHook?: AgentMessageTitleHook;
  agentMessageMentionHook?: AgentMessageMentionHook;
  billingService?: BillingService;
  matchingFirst: { afterFirstMessage(ctx: AuthContext, taskId: string): Promise<unknown> };
  withAuth: (handler: AuthedHandler) => (req: Request) => Promise<Response>;
}): ((req: Request) => Promise<Response>) | null {
  const { agentSessionStore, agentMessageQueue, chatEventBus } = deps;
  if (!agentSessionStore || !chatEventBus || !agentMessageQueue) return null;
  const route = createHumanBriefMessageRoute({
    sendMessage: createAgentMessageHandler(deps.pool, agentSessionStore, agentMessageQueue, chatEventBus, {
      onUserMessage: deps.agentMessageTitleHook,
      onUserMessageMentions: deps.agentMessageMentionHook,
      billingService: deps.billingService,
      executionProfile: "human_briefing",
    }),
    matchingFirst: deps.matchingFirst,
  });
  // Briefing admission refuses an impersonated session before the message (and so a
  // matching-first send) is accepted, as Approve and Retry do.
  return withErrorHandler(deps.withAuth(route));
}
