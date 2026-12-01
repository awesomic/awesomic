import type { AuthContext } from "@/api/middleware/auth.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { BRAND_LOGO_ROUTE_PATH } from "@/api/routes/brand-logo.ts";
import type { ServerRouteEntriesScope } from "@/api/server-route-entries.ts";

/**
 * The brief planner's routes (AWE-242, AWE-244).
 *
 * They live here, out of `server-route-entries.ts`: that host is over 2000
 * lines, and a feature that grows one has to leave it smaller.
 */
export function buildBriefPlannerRouteEntries(
  scope: ServerRouteEntriesScope,
): Array<RouteEntry<AuthContext> | false | null | undefined> {
  const {
    wrappedAdminBriefPlannerSettings,
    wrappedAdminBriefPlannerUpdateSettings,
    wrappedBriefPlannerStart,
    wrappedBriefPlannerGet,
    wrappedBriefPlannerAnswer,
    wrappedBriefPlannerRetry,
    wrappedBriefPlannerAdjust,
    wrappedBriefPlannerDecision,
    wrappedBriefPlannerBuild,
    wrappedBriefPlannerConfirmBrand,
    wrappedBriefPlannerSiteIntent,
    wrappedBrandLogoGet,
  } = scope;
  return [
    {
      id: "admin.brief-planner.settings",
      method: "GET",
      path: "/admin/brief-planner/settings",
      access: "auth",
      handler: wrappedAdminBriefPlannerSettings,
    },
    {
      id: "admin.brief-planner.settings.update",
      method: "PATCH",
      path: "/admin/brief-planner/settings",
      access: "auth",
      handler: wrappedAdminBriefPlannerUpdateSettings,
    },
    {
      id: "brief-planner.start",
      method: "POST",
      path: "/tasks/:taskId(uuid)/brief/start",
      access: "auth",
      handler: wrappedBriefPlannerStart,
    },
    {
      id: "brief-planner.get",
      method: "GET",
      path: "/tasks/:taskId(uuid)/brief",
      access: "auth",
      handler: wrappedBriefPlannerGet,
    },
    {
      id: "brief-planner.answer",
      method: "POST",
      path: "/tasks/:taskId(uuid)/brief/answer",
      access: "auth",
      handler: wrappedBriefPlannerAnswer,
    },
    {
      // "Try again" on a plan whose planning failed (#4715).
      id: "brief-planner.retry",
      method: "POST",
      path: "/tasks/:taskId(uuid)/brief/retry",
      access: "auth",
      handler: wrappedBriefPlannerRetry,
    },
    {
      // "Adjust answers" on a Ready brief (#4710).
      id: "brief-planner.adjust",
      method: "POST",
      path: "/tasks/:taskId(uuid)/brief/adjust",
      access: "auth",
      handler: wrappedBriefPlannerAdjust,
    },
    {
      // How the planner decided, also for a task sent straight to build (#4710).
      id: "brief-planner.decision",
      method: "GET",
      path: "/tasks/:taskId(uuid)/brief/decision",
      access: "auth",
      handler: wrappedBriefPlannerDecision,
    },
    {
      id: "brief-planner.build",
      method: "POST",
      path: "/tasks/:taskId(uuid)/brief/build",
      access: "auth",
      handler: wrappedBriefPlannerBuild,
    },
    {
      // "Use this brand": the brand the lookup found becomes the team's brand,
      // once. A team that already has a brand keeps it and the route answers
      // 409, so the client asks instead of overwriting (AWE-244).
      id: "brief-planner.brand.confirm",
      method: "POST",
      path: "/tasks/:taskId(uuid)/brief/brand/confirm",
      access: "auth",
      handler: wrappedBriefPlannerConfirmBrand,
    },
    {
      // "My brand" / "Reference" for a site the client named: it decides
      // whether that site is looked up for the brand (#4462).
      id: "brief-planner.site-intent",
      method: "POST",
      path: "/tasks/:taskId(uuid)/brief/site-intent",
      access: "auth",
      handler: wrappedBriefPlannerSiteIntent,
    },
    {
      // Public like `teams.logo.get`: an <img> cannot carry a bearer token,
      // and the version in the URL is the secret (AWE-244).
      id: "teams.brand-logo.get",
      method: "GET",
      access: "public",
      when: ({ pathname }) => BRAND_LOGO_ROUTE_PATH.test(pathname),
      handler: wrappedBrandLogoGet,
    },
  ];
}
