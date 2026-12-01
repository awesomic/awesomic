import type { PgPool } from "@/db/pool.ts";
import type { AuthHandler } from "./middleware/auth.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import { createSkillsRoutes } from "./routes/skills.ts";
import { createSkillCoverRoutes } from "./routes/skills-cover.ts";

type AuthWrapper = (handler: AuthHandler) => (req: Request) => Promise<Response>;

export function createServerSkillsHandlers(deps: {
  pool: PgPool;
  withAuth: AuthWrapper;
  withOptionalAuth: AuthWrapper;
}) {
  const routes = createSkillsRoutes({ pool: deps.pool });
  const coverRoutes = createSkillCoverRoutes({ pool: deps.pool });
  const auth = (handler: AuthHandler) => withErrorHandler(deps.withAuth(handler));
  const optionalAuth = (handler: AuthHandler) => withErrorHandler(deps.withOptionalAuth(handler));

  return {
    wrappedListSkills: optionalAuth(routes.listSkills),
    wrappedCreateSkill: auth(routes.createSkill),
    wrappedUpdateSkill: auth(routes.updateSkill),
    wrappedGetSkill: optionalAuth(routes.getSkill),
    wrappedGetSkillFiles: optionalAuth(routes.getSkillFiles),
    wrappedLikeSkill: auth(routes.likeSkill),
    wrappedUnlikeSkill: auth(routes.unlikeSkill),
    wrappedBindSkillToTask: auth(routes.bindSkillToTask),
    wrappedUnbindSkillFromTask: auth(routes.unbindSkillFromTask),
    wrappedListSkillBindings: auth(routes.listSkillBindings),
    wrappedPutSkillCover: auth(coverRoutes.putSkillCover),
    wrappedDeleteSkillCover: auth(coverRoutes.deleteSkillCover),
    wrappedGetSkillCoverAsset: optionalAuth(coverRoutes.getSkillCoverAsset),
  } satisfies Record<string, (req: Request) => Promise<Response | null>>;
}
