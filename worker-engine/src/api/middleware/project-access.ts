/**
 * `withProjectAccess` — the single, authoritative guard for every route that
 * touches a Projects resource. Enforces two invariants in order
 * (FINAL-PLAN §3.2.5):
 *
 *   1. Access scoping: the resolved project is loaded without a team filter,
 *      then `deriveProjectAccessRole` applies team, admin, collaborator, and
 *      orphan-task access consistently. Unauthorized access → 404.
 *   2. Existence: the resolved project must exist and not be archived
 *      /deleted. Missing → 404.
 *
 * Callers pass an `idResolver` that takes `(req, ctx)` and returns the
 * `project_id` (or throws for a malformed URL). Routes MUST derive the
 * project_id from a path param or `file_id` → `project_id` lookup — NEVER
 * trust a body-supplied `project_id` (§3.2.5 authz).
 */

import type { PgPool } from "@/db/pool.ts";
import {
  accessRoleAllows,
  type ProjectCapability,
  type ProjectDefaultAccess,
  type ProjectVisibility,
  resolveProjectAccess,
} from "@/projects/collaboration.ts";
import type { ExternalTalentAccess } from "@/projects/external-talent-access.ts";
import { ForbiddenError, NotFoundError } from "@/shared/errors.ts";
import { matchedResourceAdmitter } from "../route-registry.ts";
import type { AuthContext } from "./auth.ts";

export interface ProjectAccessContext extends AuthContext {
  /** Guaranteed non-null by the middleware (team scope is mandatory). */
  teamId: string;
  /** The project the middleware resolved + authorised. */
  projectId: string;
  /** Owning team for project-scoped storage keys; may differ from `teamId`. */
  projectTeamId: string;
  projectRole: "owner" | "editor" | "viewer";
  projectVisibility: ProjectVisibility;
  projectDefaultAccess: ProjectDefaultAccess;
  /** null = not an external talent; direct grants take precedence when both kinds exist. */
  externalTalent: ExternalTalentAccess;
  /**
   * Set only on a direct-message file route: the addressed file belongs to this DM and the
   * caller is one of its members. Absent on every project route, where a DM file never resolves.
   */
  privateChatId?: string;
}

export type ProjectAccessHandler = (req: Request, ctx: ProjectAccessContext) => Promise<Response>;

export type ProjectIdResolver = (req: Request, ctx: AuthContext) => Promise<string | null> | string | null;

/**
 * Team guard for routes that can't use the full `withProjectAccess` wrap
 * (e.g. `uploadInit` carries `project_id` in the body, not the path).
 * Projects are globally enabled; callers still need a team-scoped auth context.
 */
export async function requireProjectsFlag(_pool: PgPool, teamId: string | null): Promise<void> {
  if (!teamId) throw new NotFoundError("project", "not_found");
}

/**
 * Marks a handler that resolves the owning team of the resource it is about,
 * which is not always the caller's own team.
 *
 * A pre-handler policy that needs "which team does this write belong to?" cannot
 * answer it from the session, because a collaborator editing someone else's
 * project is legitimate here and forbidden in their own team. That is the same
 * reason `projectIdFromFileId` refuses to pre-filter by the caller's team. A
 * handler carrying this marker is where the answer lives, so a pre-handler
 * policy defers to it instead of guessing.
 */
export const RESOLVES_RESOURCE_TEAM = Symbol.for("awesomic.resolvesResourceTeam");

/** Whether this handler resolves the owning team of the resource it is about. */
export function resolvesResourceTeam(handler: unknown): boolean {
  return (
    typeof handler === "function" && (handler as unknown as Record<symbol, unknown>)[RESOLVES_RESOURCE_TEAM] === true
  );
}

/**
 * Stamps a handler as resolving its own resource team.
 *
 * Most routes call `withProjectAccess` *inside* the handler body, so the wrapper
 * that resolves the owning team is built and discarded inside a single call and
 * is never the function the dispatcher holds. Marking it there marked nothing
 * reachable — which is how a complete cross-team fix sat in the tree doing
 * nothing, with the registry census reading zero marked routes. The outer
 * wrappers propagate it outward instead, so the entry the dispatcher sees
 * carries the fact.
 */
export function markResourceTeamResolver<THandler>(handler: THandler): THandler {
  (handler as unknown as Record<symbol, unknown>)[RESOLVES_RESOURCE_TEAM] = true;
  return handler;
}

/**
 * Factory — returns `withProjectAccess(resolver)(authHandler)` that a route
 * wraps around its `handler`. Fully composable with `withAuth`.
 */
export function createProjectAccessMiddleware(pool: PgPool) {
  /**
   * The plan rule for a write into a project this team owns, or null to let it
   * through.
   *
   * The admitter is the one the dispatcher installed for this request, not a
   * second construction of the same rule. That is the whole point: the
   * dispatcher only wires a plan policy when billing is on, and building one
   * here independently left this path enforcing the rule in a deployment where
   * the pre-handler half had switched itself off — a Free member barred from
   * editing the project he had just created. Reading the admitter off the
   * request makes "billing off" mean off in both halves, with no second
   * condition to keep in step.
   */
  async function enforcePlanWrite(pg: PgPool, req: Request, teamId: string): Promise<Response | null> {
    const admit = matchedResourceAdmitter(req);
    if (!admit) return null;
    return admit(req, teamId);
  }

  function withProjectAccess(resolver: ProjectIdResolver, capability: ProjectCapability = "view") {
    return function wrap(handler: ProjectAccessHandler): (req: Request, ctx: AuthContext) => Promise<Response> {
      const wrapped = async (req: Request, ctx: AuthContext): Promise<Response> => {
        if (!ctx.teamId) {
          // No team on the caller → cannot address any project. 401-ish but
          // we surface 404 to avoid leaking the existence of the resource.
          throw new NotFoundError("project", "not_found");
        }

        // Resolve + authorise the target project.
        const projectId = await resolver(req, ctx);
        if (!projectId) throw new NotFoundError("project", "not_found");

        // Unscoped on team: `resolveProjectAccess` applies team, collaborator and
        // orphan rules, so cross-team collaborators resolve here.
        const access = await resolveProjectAccess(pool, projectId, ctx);
        if (!access || access.role === "none" || !accessRoleAllows(access.role, capability)) {
          throw new NotFoundError("project", "not_found");
        }
        const projectRole = access.role;

        // A write into this project is governed by *this project's* team, which
        // is the one thing the pre-handler guard could not know. Leaving it out
        // would let a Free collaborator from a pooled team write into a
        // per-member project, and would refuse an entitled collaborator whose
        // own team happens to be Free.
        //
        // The one exception is a designer — the Marketplace grant alone (`externalTalent`).
        // A designer always works on their own team's plan, the same team their turns bill
        // (`turn_payer_team_id`, migration 423), so the client's per-member plan never governs them.
        const refusal = await enforcePlanWrite(pool, req, access.externalTalent !== null ? ctx.teamId : access.teamId);
        if (refusal) return refusal;

        return handler(req, {
          ...ctx,
          teamId: ctx.teamId,
          projectId,
          projectTeamId: access.teamId,
          projectRole,
          projectVisibility: access.visibility,
          projectDefaultAccess: access.defaultAccess,
          externalTalent: access.externalTalent,
        });
      };
      // The marker is what lets a pre-handler policy know that guessing "the
      // caller's team" would be wrong here. See RESOLVES_RESOURCE_TEAM.
      return markResourceTeamResolver(wrapped);
    };
  }

  return { withProjectAccess };
}

/**
 * Resolver helper: pulls `:projectId` out of the URL path.
 * Works with `/api/projects/:projectId/…` shapes — callers pass the pattern
 * as a regex or use the helper + route-matcher.
 */
export function projectIdFromPath(pattern: RegExp): ProjectIdResolver {
  return (req: Request) => {
    const m = new URL(req.url).pathname.match(pattern);
    return m?.[1] ?? null;
  };
}

/**
 * Resolver helper: looks up a `file_id` → `project_id` so file-scoped routes
 * never trust a body-supplied project id. Authorization deliberately stays in
 * `withProjectAccess`; pre-filtering by the caller's current team would block
 * global admins, cross-team collaborators, and orphan-task viewers before the
 * authoritative access contract can run. A direct-message file never resolves:
 * project access does not grant it, only DM membership does (`private-chat-files.ts`).
 * Soft-deleted files stay excluded by default; restore and delete (whose retry answers with the original receipt)
 * opt into resolving them.
 */
export function projectIdFromFileId(
  pool: PgPool,
  filePattern: RegExp,
  options: { includeDeleted?: boolean } = {},
): ProjectIdResolver {
  return async (req: Request) => {
    const m = new URL(req.url).pathname.match(filePattern);
    const fileId = m?.[1];
    if (!fileId) return null;
    const res = await pool.query<{ project_id: string }>(
      `SELECT pf.project_id
       FROM project_files pf
       WHERE pf.id = $1 AND pf.private_chat_id IS NULL${options.includeDeleted ? "" : " AND pf.deleted_at IS NULL"}`,
      [fileId],
    );
    return res.rows[0]?.project_id ?? null;
  };
}

// Re-export so route files get the sentinel error shape from a single module.
export { ForbiddenError, NotFoundError };
