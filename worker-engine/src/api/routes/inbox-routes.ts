import { type AuthContext, createAuthMiddleware } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { jsonResponse } from "@/api/utils.ts";
import { withChatV1Flag } from "@/chat/chat-v1-route-gate.ts";
import type { PgPool } from "@/db/pool.ts";
import { countNeedsYouZones, listNeedsYou, needsYouTotal } from "@/inbox/needs-you.ts";
export function createInboxRouteEntries(pool: PgPool): RouteEntry<AuthContext>[] {
  const { withAuth } = createAuthMiddleware(pool);
  return [
    {
      id: "inbox.list",
      method: "GET",
      path: "/inbox",
      access: "auth",
      handler: (req) =>
        withErrorHandler(
          withAuth(
            withChatV1Flag(pool, async (r, c) =>
              jsonResponse(await listNeedsYou(pool, c.userId, new URL(r.url).searchParams.get("cursor"))),
            ),
          ),
        )(req),
    },
    {
      id: "inbox.badges",
      method: "GET",
      path: "/me/badges",
      access: "auth",
      handler: (req) =>
        withErrorHandler(
          withAuth(
            withChatV1Flag(pool, async (_r, c) => {
              const by_zone = await countNeedsYouZones(pool, c.userId);
              return jsonResponse({ needs_you: needsYouTotal(by_zone), by_zone });
            }),
          ),
        )(req),
    },
  ];
}
