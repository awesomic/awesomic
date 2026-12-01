import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import type { AgentMessageQueue, SubmitAgentTurnDeps } from "@/api/lib/agent-turn-submit.ts";
import { type AuthContext, createAuthMiddleware } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { BillingService } from "@/billing/billing-service.ts";
import { withChatV1Flag } from "@/chat/chat-v1-route-gate.ts";
import { listChatQuestions } from "@/chat-agent/questions.ts";
import { getRunSummary, listProjectRunSummaries } from "@/chat-agent/run-summary-reads.ts";
import { getChatTimeline } from "@/chat-agent/timeline.ts";
import { type ChatTurnInput, startChatTurn } from "@/chat-agent/turns.ts";
import type { PgPool } from "@/db/pool.ts";
import { WorkerError } from "@/shared/errors.ts";
export interface ChatAgentDeps {
  pool: PgPool;
  agentSessionStore?: AgentSessionStore;
  agentMessageQueue?: AgentMessageQueue;
  chatEventBus?: ChatEventBus;
  billingService?: BillingService;
}
export function createChatAgentRouteEntries(deps: ChatAgentDeps): RouteEntry<AuthContext>[] {
  const { pool } = deps;
  const { withAuth } = createAuthMiddleware(pool);
  const route = (
    id: string,
    method: "GET" | "POST",
    path: string,
    run: (req: Request, ctx: AuthContext, params: Record<string, string>) => Promise<Response>,
  ): RouteEntry<AuthContext> => ({
    id,
    method,
    path,
    access: "auth",
    handler: (req, rc) =>
      withErrorHandler(
        withAuth(
          withChatV1Flag(
            pool,
            (r, c) => run(r, c, rc.params),
            async (_r, ctx) => {
              if (rc.params.chatId)
                return (
                  (await pool.query<{ team_id: string }>("SELECT team_id FROM tasks WHERE id=$1", [rc.params.chatId]))
                    .rows[0]?.team_id ?? null
                );
              if (rc.params.projectId)
                return (
                  (
                    await pool.query<{ team_id: string }>("SELECT team_id FROM projects WHERE id=$1", [
                      rc.params.projectId,
                    ])
                  ).rows[0]?.team_id ?? null
                );
              return ctx.teamId;
            },
          ),
        ),
      )(req),
  });
  const id = (params: Record<string, string>, key: string) => {
    const value = params[key];
    if (!value) throw new WorkerError("Invalid route", "INVALID_ROUTE", 400);
    return value;
  };
  return [
    route("chat.agent.turn", "POST", "/chats/:chatId(uuid)/turns", async (r, c, p) => {
      if (!deps.agentSessionStore || !deps.agentMessageQueue || !deps.chatEventBus)
        throw new WorkerError("Agent service is unavailable", "AGENT_UNAVAILABLE", 503);
      const turnDeps: SubmitAgentTurnDeps = {
        pool,
        store: deps.agentSessionStore,
        queue: deps.agentMessageQueue,
        bus: deps.chatEventBus,
        billingService: deps.billingService,
      };
      const result = await startChatTurn(turnDeps, c, id(p, "chatId"), await readJsonBody<ChatTurnInput>(r));
      const { replay, ...body } = result;
      return jsonResponse(body, replay ? 200 : 202);
    }),
    route("chat.agent.summary", "GET", "/chats/:chatId(uuid)/run-summary", async (_r, c, p) =>
      jsonResponse(await getRunSummary(pool, c, id(p, "chatId"))),
    ),
    route("chat.agent.summaries", "GET", "/projects/:projectId(uuid)/run-summaries", async (r, c, p) =>
      jsonResponse(
        await listProjectRunSummaries(
          pool,
          c,
          id(p, "projectId"),
          (new URL(r.url).searchParams.get("ids") ?? "").split(",").filter(Boolean),
        ),
      ),
    ),
    route("chat.agent.timeline", "GET", "/chats/:chatId(uuid)/timeline", async (r, c, p) => {
      const q = new URL(r.url).searchParams;
      return jsonResponse(
        await getChatTimeline(pool, c, id(p, "chatId"), {
          before: q.get("before") ?? undefined,
          limit: q.has("limit") ? Number(q.get("limit")) : undefined,
        }),
      );
    }),
    route("chat.agent.questions", "GET", "/chats/:chatId(uuid)/questions", async (_r, c, p) =>
      jsonResponse(await listChatQuestions(pool, c, id(p, "chatId"))),
    ),
  ];
}
