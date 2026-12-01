import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { buildAccountSafetyRouteEntries } from "./server-route-account-safety-entries.ts";

describe("account and content-safety route registry", () => {
  test("registers the report, block, training and waitlist routes", () => {
    const entries = buildAccountSafetyRouteEntries({
      pool: {} as PgPool,
      withAuth: (handler) => (req) => handler(req, {} as never),
    });
    const routes = entries.map((entry) => `${[entry.method].flat().join(",")} ${entry.path}`);
    for (const route of [
      "POST /content-reports",
      "GET /admin/safety-reports",
      "PATCH /admin/safety-reports/:id(uuid)",
      "POST /user-blocks",
      "GET /user-blocks",
      "DELETE /user-blocks/:userId(uuid)",
    ]) {
      expect(routes).toContain(route);
    }
    expect(routes.some((route) => route.includes("/me/ai-training"))).toBe(true);
    expect(routes.some((route) => route.includes("waitlist"))).toBe(true);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
  });
});
