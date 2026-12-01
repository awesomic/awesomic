import type { InternalAdmissionMode } from "@/auth/internal-admission.ts";
import type { PgPool } from "@/db/pool.ts";
import type { AuthContext, createAuthMiddleware } from "./middleware/auth.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import { createInviteHandlers, type InviteHandlerOptions } from "./routes/invites.ts";
import { matchRunId, notFoundResponse } from "./utils.ts";

interface InviteHandlerDeps {
  pool: PgPool;
  internalAdmissionMode?: InternalAdmissionMode;
  options: InviteHandlerOptions;
  withAuth: ReturnType<typeof createAuthMiddleware>["withAuth"];
}

function notFound(): Promise<Response> {
  return Promise.resolve(notFoundResponse());
}

/** `/invites` (the caller's team) or `/teams/:teamId/invites`. */
function inviteTeamId(req: Request, ctx: AuthContext): string | null {
  const url = new URL(req.url);
  return url.pathname === "/invites" ? ctx.teamId : matchRunId(url.pathname, "/teams/", "/invites");
}

/** Compose the team-invite endpoints (create, list, revoke, validate, register, accept) in one boundary. */
export function createServerInviteHandlers(deps: InviteHandlerDeps) {
  const invites = createInviteHandlers(deps.pool, deps.internalAdmissionMode, deps.options);
  const pathId = (req: Request, prefix: string, suffix?: string) =>
    matchRunId(new URL(req.url).pathname, prefix, suffix);
  return {
    wrappedCreateInvite: withErrorHandler(
      deps.withAuth((req: Request, ctx: AuthContext) => {
        const teamId = inviteTeamId(req, ctx);
        return teamId ? invites.handleCreateInvite(req, ctx, teamId) : notFound();
      }),
    ),
    wrappedListInvites: withErrorHandler(
      deps.withAuth((req: Request, ctx: AuthContext) => {
        const teamId = inviteTeamId(req, ctx);
        return teamId ? invites.handleListInvites(req, ctx, teamId) : notFound();
      }),
    ),
    wrappedRevokeInvite: withErrorHandler(
      deps.withAuth((req: Request, ctx: AuthContext) => {
        const inviteId = pathId(req, "/invites/");
        return inviteId ? invites.handleRevokeInvite(req, ctx, inviteId) : notFound();
      }),
    ),
    wrappedValidateInvite: withErrorHandler((req: Request) => {
      const token = pathId(req, "/invites/", "/validate");
      return token ? invites.handleValidateInvite(req, token) : notFound();
    }),
    wrappedRegisterInvite: withErrorHandler((req: Request) => {
      const token = pathId(req, "/invites/", "/register");
      return token ? invites.handleRegisterInvite(req, token) : notFound();
    }),
    wrappedAcceptInvite: withErrorHandler(
      deps.withAuth((req: Request, ctx: AuthContext) => {
        const token = pathId(req, "/invites/", "/accept");
        return token ? invites.handleAcceptInvite(req, ctx, token) : notFound();
      }),
    ),
  };
}
