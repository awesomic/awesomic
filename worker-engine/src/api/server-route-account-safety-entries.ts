import type { PgPool } from "@/db/pool.ts";
import type { AuthContext, AuthHandler } from "./middleware/auth.ts";
import type { RouteEntry } from "./route-registry.ts";
import { createAdminSafetyReportRouteEntries } from "./routes/admin-safety-reports.ts";
import { createAdminWaitlistRouteEntries } from "./routes/admin-waitlist.ts";
import { createAiTrainingPreferenceRouteEntries } from "./routes/ai-training-preference.ts";
import { createContentReportRouteEntries } from "./routes/content-reports.ts";
import { createUserBlockRouteEntries } from "./routes/user-blocks.ts";

/**
 * Account and content-safety routes (waitlist review, content reports, the
 * dream's safety reports, creator blocks, and AI training), kept beside the central registry so
 * `server.ts` does not grow with each App Review requirement.
 */
export function buildAccountSafetyRouteEntries(deps: {
  pool: PgPool;
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
}): RouteEntry<AuthContext>[] {
  return [
    ...createAdminWaitlistRouteEntries(deps),
    ...createContentReportRouteEntries(deps),
    ...createAdminSafetyReportRouteEntries(deps),
    ...createUserBlockRouteEntries(deps),
    ...createAiTrainingPreferenceRouteEntries(deps),
  ];
}
