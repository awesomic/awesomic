// Public-only test (open-source edition): the ee-billing stubs keep the Studio free and unlimited.
import { describe, expect, test } from "bun:test";
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import { planWriteAdmission } from "@/api/middleware/plan-write-guard.ts";
import { createRouteDispatcher } from "@/api/route-registry.ts";
import type { PgPool } from "@/db/pool.ts";
import { createBillingComposition } from "../composition.ts";
import { createBillingRouteEntries } from "../route-entries.ts";

const withAuth = (handler: AuthHandler) => (req: Request) => handler(req, { userId: "u1" } as AuthContext);

describe("ee-billing stubs in the open-source edition", () => {
  test("no billing service is built even with BILLING_ENABLED, so every turn takes the free branch", () => {
    const billing = createBillingComposition({} as PgPool, { billingEnabled: true }, null);
    expect(billing).toEqual({});
    expect(billing.billingService).toBeUndefined();
  });

  test("no billing route is mounted: the route table has no /billing/* path", () => {
    expect(createBillingRouteEntries({ withAuth })).toEqual([]);
  });

  test("the plan write guard passes every write through, even with billing switched on", async () => {
    let reached = 0;
    const dispatcher = createRouteDispatcher({
      entries: [
        {
          id: "projects.create",
          method: "POST",
          path: "/projects",
          access: "auth",
          handler: async () => {
            reached += 1;
            return new Response(null, { status: 201 });
          },
        },
      ],
      hasAuthCredential: () => true,
      requireAuth: true,
      unauthorizedResponse: () => new Response(null, { status: 401 }),
      ...planWriteAdmission({ pool: {} as PgPool, billingEnabled: true }),
    });
    const res = await dispatcher.handle(
      new Request("http://local/projects", { method: "POST", headers: { authorization: "Bearer t" } }),
    );
    expect(res?.status).toBe(201);
    expect(reached).toBe(1);
  });
});
