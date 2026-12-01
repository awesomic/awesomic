// Public-only test (open-source edition): a real core caller mounts the ee-admin stubs.
import { describe, expect, test } from "bun:test";
import { createAuthMiddleware } from "@/api/middleware/auth.ts";
import { buildAccountSafetyRouteEntries } from "@/api/server-route-account-safety-entries.ts";
import type { PgPool } from "@/db/pool.ts";
import { OSS_EDITION_HEADER, OSS_EDITION_NOT_INSTALLED } from "@/ee/not-installed.ts";
import { createUsageStore } from "@/monitoring/usage-store.ts";
import { createAdminUsersHandlers } from "../admin-users.ts";

const pool = { query: async () => ({ rows: [] }) } as unknown as PgPool;
const HIDDEN_ROUTES = ["admin.waitlist.list", "admin.waitlist.stats", "me.ai-training.get", "me.ai-training.put"];

describe("ee-admin stubs in the open-source edition", () => {
  test("the hidden admin routes are not mounted at all", () => {
    const withAuth = createAuthMiddleware(pool).withAuth;
    const ids = buildAccountSafetyRouteEntries({ pool, withAuth }).map((candidate) => candidate.id);
    for (const id of HIDDEN_ROUTES) expect(ids).not.toContain(id);
  });

  test("impersonation answers 404 with the marker", async () => {
    const res = await createAdminUsersHandlers(pool).handleImpersonateUser(new Request("http://local"));
    expect(res.status).toBe(404);
    expect(res.headers.get(OSS_EDITION_HEADER)).toBe(OSS_EDITION_NOT_INSTALLED);
  });

  test("team profitability is inert: the core usage store answers an empty list", async () => {
    expect(await createUsageStore(pool).getTeamProfitability()).toEqual([]);
  });
});
