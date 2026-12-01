// Not in the open-source edition. Private source: same path.
// The open-source edition has no admin area: the brief planner's admin switch answers 404.
import type { AuthContext } from "@/api/middleware/auth.ts";

function notFound(): Response {
  return Response.json({ error: "Not found" }, { status: 404 });
}

export function createAdminBriefPlannerHandlers(_pool: unknown) {
  return {
    handleGetSettings: async (_req: Request, _ctx: AuthContext): Promise<Response> => notFound(),
    handlePatchSettings: async (_req: Request, _ctx: AuthContext): Promise<Response> => notFound(),
  };
}
