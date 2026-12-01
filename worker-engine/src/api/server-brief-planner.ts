import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import type { AgentMessageQueue } from "@/api/lib/agent-turn-submit-inputs.ts";
import type { AuthContext, createAuthMiddleware } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { RouteContext } from "@/api/route-registry.ts";
import { createAdminBriefPlannerHandlers } from "@/api/routes/admin-brief-planner.ts";
import { createBrandLogoHandler } from "@/api/routes/brand-logo.ts";
import { createBriefPlannerHandlers } from "@/api/routes/brief-planner.ts";
import type { ServerDeps } from "@/api/server.ts";

/**
 * The brief planner's server wiring (AWE-242, AWE-244).
 *
 * The planning step before a task's first build, its Admin switch and the
 * brand's logo route.
 *
 * They live here, out of `server.ts` and `server-route-entries.ts`: both
 * hosts are over 2000 lines, and a feature that grows one has to leave it
 * smaller. This module creates the handlers and wraps them; the route host
 * asks for the entries.
 */

type AuthMiddleware = ReturnType<typeof createAuthMiddleware>;

/** The wrapped handlers the brief planner's routes need. */
export interface BriefPlannerScope {
  wrappedAdminBriefPlannerSettings: (req: Request, ctx: RouteContext<AuthContext>) => Promise<Response>;
  wrappedAdminBriefPlannerUpdateSettings: (req: Request, ctx: RouteContext<AuthContext>) => Promise<Response>;
  wrappedBriefPlannerStart: (req: Request, ctx: RouteContext<AuthContext>) => Promise<Response>;
  wrappedBriefPlannerGet: (req: Request, ctx: RouteContext<AuthContext>) => Promise<Response>;
  wrappedBriefPlannerAnswer: (req: Request, ctx: RouteContext<AuthContext>) => Promise<Response>;
  wrappedBriefPlannerRetry: (req: Request, ctx: RouteContext<AuthContext>) => Promise<Response>;
  wrappedBriefPlannerAdjust: (req: Request, ctx: RouteContext<AuthContext>) => Promise<Response>;
  wrappedBriefPlannerDecision: (req: Request, ctx: RouteContext<AuthContext>) => Promise<Response>;
  wrappedBriefPlannerBuild: (req: Request, ctx: RouteContext<AuthContext>) => Promise<Response>;
  wrappedBriefPlannerConfirmBrand: (req: Request, ctx: RouteContext<AuthContext>) => Promise<Response>;
  wrappedBriefPlannerSiteIntent: (req: Request, ctx: RouteContext<AuthContext>) => Promise<Response>;
  wrappedBrandLogoGet: (req: Request) => Promise<Response>;
}

/**
 * The brief planner's handlers, wrapped for the route host.
 *
 * The build goes through the same turn core as `/agent/message`, so the trial,
 * the quota, the billing hold and the busy 409 behave as they do today. The
 * plan itself needs no agent runtime.
 */
export function createBriefPlannerServerScope(
  deps: ServerDeps,
  { withAuth }: Pick<AuthMiddleware, "withAuth">,
): BriefPlannerScope {
  const briefPlanner = createBriefPlannerHandlers(deps.pool, {
    billingService: deps.billingService,
    ...(deps.agentSessionStore && deps.chatEventBus && deps.agentMessageQueue
      ? {
          turnDeps: {
            pool: deps.pool,
            store: deps.agentSessionStore as AgentSessionStore,
            queue: deps.agentMessageQueue as AgentMessageQueue,
            bus: deps.chatEventBus as ChatEventBus,
            ...(deps.billingService ? { billingService: deps.billingService } : {}),
          },
        }
      : {}),
  });
  // Admin: the brief planner's on/off switch.
  const adminBriefPlanner = createAdminBriefPlannerHandlers(deps.pool);
  // The brand logo (AWE-244): the bytes the crawler found, served from
  // Studio's own origin. Public like `teams.logo.get` — an <img> cannot carry
  // a bearer token, and the version in the URL is the secret.
  const brandLogo = createBrandLogoHandler({ pool: deps.pool });
  return {
    wrappedAdminBriefPlannerSettings: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => adminBriefPlanner.handleGetSettings(req, ctx)),
    ),
    wrappedAdminBriefPlannerUpdateSettings: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => adminBriefPlanner.handlePatchSettings(req, ctx)),
    ),
    wrappedBriefPlannerStart: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => briefPlanner.handleStart(req, ctx)),
    ),
    wrappedBriefPlannerGet: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => briefPlanner.handleGet(req, ctx)),
    ),
    wrappedBriefPlannerAnswer: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => briefPlanner.handleAnswer(req, ctx)),
    ),
    wrappedBriefPlannerRetry: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => briefPlanner.handleRetry(req, ctx)),
    ),
    wrappedBriefPlannerAdjust: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => briefPlanner.handleAdjust(req, ctx)),
    ),
    wrappedBriefPlannerDecision: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => briefPlanner.handleDecision(req, ctx)),
    ),
    wrappedBriefPlannerBuild: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => briefPlanner.handleBuild(req, ctx)),
    ),
    wrappedBriefPlannerConfirmBrand: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => briefPlanner.handleConfirmBrand(req, ctx)),
    ),
    wrappedBriefPlannerSiteIntent: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => briefPlanner.handleSiteIntent(req, ctx)),
    ),
    wrappedBrandLogoGet: withErrorHandler((req: Request) => brandLogo.handleGetLogo(req)),
  };
}
