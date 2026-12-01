/**
 * The team-settings route family: the team's own settings, its usage, its join
 * code, and who is on the team.
 *
 * It lives here rather than in `server.ts` because `server.ts` is already past
 * the large-file line and this family is the part that keeps growing — every new
 * member action adds a handler and a route. `server.ts` now mounts one call.
 *
 * The join-code and member routes keep parsing their own ids out of the pathname
 * instead of declaring `:code`/`:userId` params. That is inherited verbatim from
 * where they were: their matching predicate is a prefix, and a param template
 * would change which paths reach them.
 */

import { recordUserAction } from "@/admin-profiles/record-user-action.ts";
import type { InternalAdmissionMode } from "@/auth/internal-admission.ts";
import type { BillingService } from "@/billing/billing-service.ts";
import type { MemberRemovalOutcome } from "@/billing/team-plan-removal.ts";
import type { BrowserCleanupService } from "@/browser-store/member-cleanup.ts";
import type { PgPool } from "@/db/pool.ts";
import type { AuthContext, AuthHandler } from "../middleware/auth.ts";
import { withErrorHandler } from "../middleware/error-handler.ts";
import type { RouteEntry } from "../route-registry.ts";
import { matchRunId } from "../utils.ts";
import { createTeamGroupHandlers } from "./team-groups.ts";
import { createTeamLogoHandlers, TEAM_LOGO_ROUTE_PATH } from "./team-logo.ts";
import { createTeamSettingsHandlers } from "./team-settings.ts";
import { createTeamUsageHandlers } from "./team-usage.ts";

export interface TeamSettingsRouteDeps {
  notifyRemovedChatMember?: import("../lib/evict-removed-member-chats.ts").NotifyRemovedChatMember;
  pool: PgPool;
  billingService?: BillingService;
  /**
   * Undefined when the config has no opinion, which the handlers read as the
   * default (`public`) — the same reading they got when `server.ts` passed the
   * config value straight through.
   */
  internalAdmissionMode: InternalAdmissionMode | undefined;
  /**
   * Books a departed member's seat down to Free at the renewal, or is absent when
   * billing is not wired — in which case removal behaves exactly as it did before
   * this dependency existed rather than failing.
   */
  scheduleMemberToFree?: (teamId: string, userId: string, reason: string) => Promise<MemberRemovalOutcome>;
  /** Re-picks the team's included-seat holders once a removal is committed. */
  syncIncludedSeats?: ((teamId: string) => Promise<unknown>) | undefined;
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
  /** Stops a removed member's in-app browsers; absent where no browser runs. */
  browser?: BrowserCleanupService;
}

function notFound(): Response {
  return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
    status: 404,
    headers: { "Content-Type": "application/json" },
  });
}

export function createTeamSettingsRouteEntries(deps: TeamSettingsRouteDeps): RouteEntry<AuthContext>[] {
  const teamSettingsHandlers = createTeamSettingsHandlers(deps.pool, deps.internalAdmissionMode, {
    notifyRemovedChatMember: deps.notifyRemovedChatMember,
    billingService: deps.billingService,
    ...(deps.browser ? { browser: deps.browser } : {}),
    // Removing a member also has to book their seat down at the renewal, or the
    // team keeps paying for someone who no longer has access.
    teamPlans: deps.scheduleMemberToFree
      ? {
          scheduleMemberToFree: deps.scheduleMemberToFree,
          ...(deps.syncIncludedSeats ? { syncIncludedSeats: deps.syncIncludedSeats } : {}),
        }
      : undefined,
  });
  const teamUsageHandlers = createTeamUsageHandlers(deps.pool, deps.billingService);
  const teamGroupHandlers = createTeamGroupHandlers(deps.pool, deps.internalAdmissionMode);
  const teamLogoHandlers = createTeamLogoHandlers(deps.pool);
  const auth = (handler: AuthHandler) => withErrorHandler(deps.withAuth(handler));

  const memberTargetUserId = (pathname: string): string | null => {
    const segments = pathname.split("/");
    // /teams/members/:userId -> ["", "teams", "members", ":userId"]
    const targetUserId = segments[3];
    return targetUserId && segments[1] === "teams" && segments[2] === "members" ? targetUserId : null;
  };

  const joinCodeOf = (pathname: string): string | null => matchRunId(pathname, "/join/");

  // /teams/groups/:id and /teams/groups/:id/join-code
  const groupPath = (pathname: string, suffix: "" | "/join-code"): string | null => {
    const match = /^\/teams\/groups\/([^/]+)(\/join-code)?$/.exec(pathname);
    return match?.[1] && (match[2] ?? "") === suffix ? match[1] : null;
  };
  const groupRoute = (
    id: string,
    method: "PATCH" | "DELETE" | "POST",
    suffix: "" | "/join-code",
    handle: (req: Request, ctx: AuthContext, groupId: string) => Promise<Response>,
  ): RouteEntry<AuthContext> => ({
    id,
    method,
    access: "auth",
    when: ({ pathname }) => groupPath(pathname, suffix) !== null,
    handler: auth(async (req, ctx) => {
      const groupId = groupPath(new URL(req.url).pathname, suffix);
      return groupId ? handle(req, ctx, groupId) : notFound();
    }),
  });

  return [
    {
      id: "teams.settings.get",
      method: "GET",
      path: "/teams/settings",
      access: "auth",
      handler: auth((req, ctx) => teamSettingsHandlers.handleGetSettings(req, ctx)),
    },
    {
      id: "teams.settings.patch",
      method: "PATCH",
      path: "/teams/settings",
      access: "auth",
      handler: auth(async (req, ctx) => {
        const response = await teamSettingsHandlers.handleUpdateSettings(req, ctx);
        if (response.ok) void recordUserAction(deps.pool, ctx, "settings_changed");
        return response;
      }),
    },
    {
      id: "teams.usage.get",
      method: "GET",
      path: "/teams/usage",
      access: "auth",
      handler: auth((req, ctx) => teamUsageHandlers.handleGetUsage(req, ctx)),
    },
    {
      id: "teams.logo.upload",
      method: "POST",
      path: "/teams/logo",
      access: "auth",
      handler: auth((req, ctx) => teamLogoHandlers.handleUploadLogo(req, ctx)),
    },
    {
      id: "teams.logo.delete",
      method: "DELETE",
      path: "/teams/logo",
      access: "auth",
      handler: auth((req, ctx) => teamLogoHandlers.handleDeleteLogo(req, ctx)),
    },
    {
      // Public like `users.avatar`: an <img> or <link rel="icon"> cannot carry a bearer token.
      id: "teams.logo.get",
      method: "GET",
      access: "public",
      when: ({ pathname }) => TEAM_LOGO_ROUTE_PATH.test(pathname),
      handler: withErrorHandler((req: Request) => teamLogoHandlers.handleGetLogo(req)),
    },
    {
      id: "teams.join-code.post",
      method: "POST",
      path: "/teams/join-code",
      access: "auth",
      handler: auth((req, ctx) => teamSettingsHandlers.handleGenerateJoinCode(req, ctx)),
    },
    {
      id: "teams.join-code.delete",
      method: "DELETE",
      path: "/teams/join-code",
      access: "auth",
      handler: auth((req, ctx) => teamSettingsHandlers.handleDeleteJoinCode(req, ctx)),
    },
    {
      id: "teams.groups.list",
      method: "GET",
      path: "/teams/groups",
      access: "auth",
      handler: auth((req, ctx) => teamGroupHandlers.handleList(req, ctx)),
    },
    {
      id: "teams.groups.create",
      method: "POST",
      path: "/teams/groups",
      access: "auth",
      handler: auth((req, ctx) => teamGroupHandlers.handleCreate(req, ctx)),
    },
    groupRoute("teams.groups.patch", "PATCH", "", teamGroupHandlers.handleUpdate),
    groupRoute("teams.groups.delete", "DELETE", "", teamGroupHandlers.handleDelete),
    groupRoute("teams.groups.join-code.post", "POST", "/join-code", teamGroupHandlers.handleGenerateJoinCode),
    groupRoute("teams.groups.join-code.delete", "DELETE", "/join-code", teamGroupHandlers.handleDeleteJoinCode),
    {
      id: "join.validate",
      method: "GET",
      access: "public",
      when: ({ pathname }) => pathname.startsWith("/join/"),
      handler: withErrorHandler(async (req: Request) => {
        const joinCode = joinCodeOf(new URL(req.url).pathname);
        return joinCode ? teamSettingsHandlers.handleValidateJoinCode(req, joinCode) : notFound();
      }),
    },
    {
      id: "join.accept",
      method: "POST",
      access: "auth",
      when: ({ pathname }) => pathname.startsWith("/join/"),
      handler: auth(async (req, ctx) => {
        const joinCode = joinCodeOf(new URL(req.url).pathname);
        return joinCode ? teamSettingsHandlers.handleAcceptJoinCode(req, ctx, joinCode) : notFound();
      }),
    },
    {
      id: "teams.members.patch",
      method: "PATCH",
      access: "auth",
      when: ({ pathname }) => pathname.startsWith("/teams/members/"),
      handler: auth(async (req, ctx) => {
        const targetUserId = memberTargetUserId(new URL(req.url).pathname);
        return targetUserId ? teamSettingsHandlers.handleUpdateMember(req, ctx, targetUserId) : notFound();
      }),
    },
    {
      id: "teams.members.delete",
      method: "DELETE",
      access: "auth",
      when: ({ pathname }) => pathname.startsWith("/teams/members/"),
      handler: auth(async (req, ctx) => {
        const targetUserId = memberTargetUserId(new URL(req.url).pathname);
        return targetUserId ? teamSettingsHandlers.handleRemoveMember(req, ctx, targetUserId) : notFound();
      }),
    },
  ];
}
