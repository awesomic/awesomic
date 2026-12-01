/**
 * `withVideoProjectAccess` — the single guard for every route that touches a
 * Video Studio resource (Feature 20). Enforces team scoping on a
 * `video_projects` row: the resolved project's `team_id` must match the
 * caller's `teamId` from `AuthContext` (and, for a member whose team group sees
 * only their own work, the caller made it).
 *
 * Callers pass an `idResolver` that takes `(req, ctx)` and returns the
 * video-project id (or null for a malformed URL). Routes MUST derive the id
 * from the `/api/video-projects/:id/…` path param — never trust a body value.
 */

import type { PgPool } from "@/db/pool.ts";
import { canSeeTeammatesWork, parseViewerScope, viewerScopeSql } from "@/projects/viewer-scope.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import { isValidUUID } from "@/shared/validation.ts";
import type { AuthContext } from "./auth.ts";

interface VideoProjectRow {
  id: string;
  team_id: string;
  status: string;
  created_by: string | null;
}

export interface VideoProjectAccessContext extends AuthContext {
  /** Guaranteed non-null by the middleware (team scope is mandatory). */
  teamId: string;
  /** The video-project id the middleware resolved + authorised. */
  videoProjectId: string;
  /** The video-project row the middleware loaded + authorised. */
  videoProject: VideoProjectRow;
}

export type VideoProjectAccessHandler = (req: Request, ctx: VideoProjectAccessContext) => Promise<Response>;

export type VideoProjectIdResolver = (req: Request, ctx: AuthContext) => Promise<string | null> | string | null;

async function loadVideoProject(pool: PgPool, videoProjectId: string): Promise<VideoProjectRow | null> {
  const projRes = await pool.query<VideoProjectRow>(
    `SELECT id, team_id, status, created_by
       FROM video_projects
      WHERE id = $1`,
    [videoProjectId],
  );
  return projRes.rows[0] ?? null;
}

type VideoProjectViewer = Pick<AuthContext, "userId" | "userRole" | "teamId" | "teamRole">;

/**
 * A video project is its team's — every member opens it — except a member whose
 * team group sees only their own work, who opens only the ones they made.
 */
async function canOpenVideoProject(pool: PgPool, videoProject: VideoProjectRow, viewer: VideoProjectViewer) {
  if (videoProject.team_id !== viewer.teamId) return false;
  if (videoProject.created_by !== null && videoProject.created_by === viewer.userId) return true;
  return canSeeTeammatesWork(pool, videoProject.team_id, viewer);
}

/**
 * Whether `userId` may open the video project, judged in the project's own team
 * rather than a request's current team — for paths that act on someone's behalf
 * outside a request: a chat message naming a video project, and the agent tools
 * working on it. Callers check first that the project is in the chat's team; this
 * adds only the viewer-scope rule. False when the project does not exist.
 */
export async function canUserOpenVideoProject(
  pool: Pick<PgPool, "query">,
  videoProjectId: string,
  userId: string | null,
): Promise<boolean> {
  const res = await pool.query<{
    created_by: string | null;
    team_role: AuthContext["teamRole"];
    user_role: AuthContext["userRole"] | null;
    viewer_scope: string;
  }>(
    `SELECT vp.created_by::text AS created_by, m.role AS team_role, u.role AS user_role,
            ${viewerScopeSql("vp.team_id", "$2::uuid")} AS viewer_scope
       FROM video_projects vp
       LEFT JOIN memberships m ON m.team_id = vp.team_id AND m.user_id = $2
       LEFT JOIN users u ON u.id = $2
      WHERE vp.id = $1`,
    [videoProjectId, userId],
  );
  const row = res.rows[0];
  if (!row) return false;
  // A chat whose creator's account is gone, or who has left the team, has no one
  // whose scope could narrow it: only current teammates can open and continue it
  // (authorizeTaskAccess needs a membership), so it is judged as the team's.
  if (userId === null || row.team_role === null || row.created_by === userId) return true;
  if (row.user_role === "admin" || row.team_role === "owner" || row.team_role === "admin") return true;
  return parseViewerScope(row.viewer_scope) !== "own";
}

/**
 * The video project when `viewer` may access it, else null — the same scoping
 * `withVideoProjectAccess` enforces, for callers outside a request.
 */
export async function findTeamVideoProject(
  pool: PgPool,
  videoProjectId: string,
  viewer: VideoProjectViewer | null,
): Promise<VideoProjectRow | null> {
  if (!viewer?.teamId) return null;
  const videoProject = await loadVideoProject(pool, videoProjectId);
  return videoProject && (await canOpenVideoProject(pool, videoProject, viewer)) ? videoProject : null;
}

/**
 * Factory — returns `withVideoProjectAccess(resolver)(authHandler)` that a
 * route wraps around its `handler`. Fully composable with `withAuth`.
 */
export function createVideoProjectAccessMiddleware(pool: PgPool) {
  function withVideoProjectAccess(resolver: VideoProjectIdResolver) {
    return function wrap(handler: VideoProjectAccessHandler): (req: Request, ctx: AuthContext) => Promise<Response> {
      return async (req: Request, ctx: AuthContext): Promise<Response> => {
        if (!ctx.teamId) {
          // No team on the caller → cannot address any video project.
          throw new NotFoundError("video_project", "not_found");
        }

        // Resolve the target video project.
        const videoProjectId = await resolver(req, ctx);
        if (!videoProjectId) throw new NotFoundError("video_project", "not_found");
        if (!isValidUUID(videoProjectId)) {
          throw new ValidationError("Malformed video-project id", { id: "must be a valid UUID" });
        }

        const videoProject = await loadVideoProject(pool, videoProjectId);
        if (!videoProject) throw new NotFoundError("video_project", videoProjectId);
        // Cross-team access collapses to 404 — a 403 would leak that the UUID
        // is a real project. Mirrors project-access.ts (team-scoped 404).
        if (!(await canOpenVideoProject(pool, videoProject, ctx)))
          throw new NotFoundError("video_project", "not_found");

        return handler(req, {
          ...ctx,
          teamId: ctx.teamId,
          videoProjectId,
          videoProject,
        });
      };
    };
  }

  return { withVideoProjectAccess };
}

/**
 * Resolver helper: pulls `:id` out of the URL path.
 * Works with `/api/video-projects/:id/…` shapes.
 */
export function videoProjectIdFromPath(pattern: RegExp): VideoProjectIdResolver {
  return (req: Request) => {
    const m = new URL(req.url).pathname.match(pattern);
    return m?.[1] ?? null;
  };
}

// Re-export so route files get the sentinel error shape from a single module.
export { NotFoundError, ValidationError };
