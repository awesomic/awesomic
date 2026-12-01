import { describe, expect, mock, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";
import { createTeamSettingsHandlers } from "../team-settings.ts";

const TEAM_ID = "00000000-0000-0000-0000-000000000001";

const OWNER_CTX: AuthContext = {
  userId: "00000000-0000-0000-0000-000000000002",
  email: "owner@test.local",
  name: "Owner",
  userRole: "user",
  sessionToken: "token",
  teamId: TEAM_ID,
  teamName: "Team",
  teamRole: "owner",
};

function jsonReq(body: unknown): Request {
  return new Request("http://test/teams/settings", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function teamRow(overrides: Record<string, unknown> = {}) {
  return {
    id: TEAM_ID,
    name: "Team",
    slug: "team",
    domain_allowlist: [],
    join_code: null,
    max_usage_per_user_monthly_usd: "75.50",
    feature_flags: {},
    created_at: new Date("2026-06-01T00:00:00Z"),
    ...overrides,
  };
}

describe("team settings routes", () => {
  test("invite-only admission disables every join-code entry point without querying the database", async () => {
    const query = mock(async () => ({ rows: [] }));
    const handlers = createTeamSettingsHandlers({ query } as any, "invite-only");

    await expect(
      handlers.handleGenerateJoinCode(new Request("http://test/teams/join-code", { method: "POST" }), OWNER_CTX),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(
      await handlers.handleValidateJoinCode(new Request("http://test/join/code"), "code").then((res) => res.json()),
    ).toEqual({ valid: false });
    await expect(
      handlers.handleAcceptJoinCode(new Request("http://test/join/code", { method: "POST" }), OWNER_CTX, "code"),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(query).not.toHaveBeenCalled();
  });

  test("GET /teams/settings includes the per-user monthly usage cap", async () => {
    const pool = {
      query: mock(async () => ({ rows: [teamRow()] })),
    };
    const handlers = createTeamSettingsHandlers(pool as any);

    const res = await handlers.handleGetSettings(new Request("http://test/teams/settings"), OWNER_CTX);
    const json = (await res.json()) as { team: { maxUsagePerUserMonthlyUsd: number | null; humanMatch: boolean } };

    expect(json.team.maxUsagePerUserMonthlyUsd).toBe(75.5);
    expect(json.team.humanMatch).toBe(false);
  });

  test("GET /teams/settings includes enabled Human match", async () => {
    const pool = { query: mock(async () => ({ rows: [teamRow({ feature_flags: { human_match: true } })] })) };
    const handlers = createTeamSettingsHandlers(pool as any);
    const res = await handlers.handleGetSettings(new Request("http://test/teams/settings"), OWNER_CTX);
    expect((await res.json()).team.humanMatch).toBe(true);
  });

  test("owner PATCH /teams/settings persists Human match and returns it", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: mock(async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [teamRow({ feature_flags: { human_match: params[0] } })] };
      }),
    };
    const handlers = createTeamSettingsHandlers(pool as any);
    const res = await handlers.handleUpdateSettings(jsonReq({ human_match: true }), OWNER_CTX);
    expect(calls[0]?.sql).toContain("human_match");
    expect(calls[0]?.params).toEqual([true, TEAM_ID]);
    expect((await res.json()).team.humanMatch).toBe(true);
  });

  test("member and app-admin member cannot PATCH Human match", async () => {
    const pool = { query: mock(async () => ({ rows: [teamRow()] })) };
    const handlers = createTeamSettingsHandlers(pool as any);
    const member = { ...OWNER_CTX, teamRole: "member" as const };
    const appAdmin = { ...member, userRole: "admin" as const };
    await expect(handlers.handleUpdateSettings(jsonReq({ humanMatch: true }), member)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(handlers.handleUpdateSettings(jsonReq({ humanMatch: true }), appAdmin)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  test("PATCH /teams/settings persists a positive per-user monthly usage cap", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: mock(async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [teamRow({ max_usage_per_user_monthly_usd: params[0] })] };
      }),
    };
    const handlers = createTeamSettingsHandlers(pool as any);

    const res = await handlers.handleUpdateSettings(jsonReq({ maxUsagePerUserMonthlyUsd: 42.239 }), OWNER_CTX);
    const json = (await res.json()) as { team: { maxUsagePerUserMonthlyUsd: number | null } };

    expect(calls[0]?.sql).toContain("max_usage_per_user_monthly_usd = $1");
    expect(calls[0]?.params).toEqual([42.24, TEAM_ID]);
    expect(json.team.maxUsagePerUserMonthlyUsd).toBe(42.24);
  });

  test("PATCH /teams/settings accepts the snake_case usage cap payload sent over the API boundary", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: mock(async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [teamRow({ max_usage_per_user_monthly_usd: params[0] })] };
      }),
    };
    const handlers = createTeamSettingsHandlers(pool as any);

    const res = await handlers.handleUpdateSettings(jsonReq({ max_usage_per_user_monthly_usd: 100 }), OWNER_CTX);
    const json = (await res.json()) as { team: { maxUsagePerUserMonthlyUsd: number | null } };

    expect(calls[0]?.sql).toContain("max_usage_per_user_monthly_usd = $1");
    expect(calls[0]?.params).toEqual([100, TEAM_ID]);
    expect(json.team.maxUsagePerUserMonthlyUsd).toBe(100);
  });

  test("PATCH /teams/settings clears the per-user monthly usage cap with null", async () => {
    const pool = {
      query: mock(async (_sql: string, params: unknown[]) => ({
        rows: [teamRow({ max_usage_per_user_monthly_usd: params[0] })],
      })),
    };
    const handlers = createTeamSettingsHandlers(pool as any);

    const res = await handlers.handleUpdateSettings(jsonReq({ maxUsagePerUserMonthlyUsd: null }), OWNER_CTX);
    const json = (await res.json()) as { team: { maxUsagePerUserMonthlyUsd: number | null } };

    expect(json.team.maxUsagePerUserMonthlyUsd).toBeNull();
  });

  test("PATCH /teams/settings rejects non-positive per-user monthly usage caps", async () => {
    const pool = {
      query: mock(async () => ({ rows: [] })),
    };
    const handlers = createTeamSettingsHandlers(pool as any);

    await expect(
      handlers.handleUpdateSettings(jsonReq({ maxUsagePerUserMonthlyUsd: 0 }), OWNER_CTX),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("PATCH /teams/settings accepts snake_case domain allowlist payloads", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: mock(async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [teamRow({ domain_allowlist: params[0] })] };
      }),
    };
    const handlers = createTeamSettingsHandlers(pool as any);

    const res = await handlers.handleUpdateSettings(jsonReq({ domain_allowlist: ["example.test"] }), OWNER_CTX);
    const json = (await res.json()) as { team: { domainAllowlist: string[] } };

    expect(calls[0]?.sql).toContain("domain_allowlist = $1");
    expect(calls[0]?.params).toEqual([["example.test"], TEAM_ID]);
    expect(json.team.domainAllowlist).toEqual(["example.test"]);
  });

  describe("removing a member from a plan-per-member team", () => {
    const TARGET_ID = "00000000-0000-0000-0000-000000000009";

    /** Records the order of every statement and every booking, so the test can
     * assert on *when* the seat was booked and not merely that it was. */
    function removalPool(order: string[]) {
      const record = (sql: string) => {
        order.push(sql);
        return { rows: [{ role: "member" }] };
      };
      const client = {
        query: mock(async (sql: string) => {
          order.push(sql);
          return { rows: [] };
        }),
        release: mock(() => {}),
      };
      return {
        query: mock(async (sql: string) => record(sql)),
        connect: mock(async () => client),
      };
    }

    const evictQueries = {
      query: mock(async (sql: string) => {
        if (sql.includes("agent_sessions") || sql.includes("project_chats")) return { rows: [] };
        return { rows: [] };
      }),
    };

    function removeMember(handlers: ReturnType<typeof createTeamSettingsHandlers>): Promise<Response> {
      return handlers.handleRemoveMember(
        new Request(`http://test/teams/members/${TARGET_ID}`, { method: "DELETE" }),
        OWNER_CTX,
        TARGET_ID,
      );
    }

    test("books the seat down before the delete transaction opens", async () => {
      const order: string[] = [];
      const scheduleMemberToFree = mock(async () => {
        order.push("scheduleMemberToFree");
        return { booked: true };
      }) as never;
      const handlers = createTeamSettingsHandlers(removalPool(order) as any, "public", {
        teamPlans: { scheduleMemberToFree },
      });

      const response = await removeMember(handlers);

      expect(response.status).toBe(200);
      const bookedAt = order.indexOf("scheduleMemberToFree");
      const beganAt = order.indexOf("BEGIN");
      expect(bookedAt).toBeGreaterThanOrEqual(0);
      // The seat is still on the invoice until the renewal, so the booking has to
      // be the thing that happens *before* the membership goes — not after, and not
      // inside a transaction that would roll it back with the delete.
      expect(bookedAt).toBeLessThan(beganAt);
    });

    test("a refused booking leaves the membership in place", async () => {
      const order: string[] = [];
      const scheduleMemberToFree = mock(async () => {
        order.push("scheduleMemberToFree");
        throw new ForbiddenError("The team owner pays for this plan");
      }) as never;
      const handlers = createTeamSettingsHandlers(removalPool(order) as any, "public", {
        teamPlans: { scheduleMemberToFree },
      });

      await expect(removeMember(handlers)).rejects.toBeInstanceOf(ForbiddenError);
      expect(order).not.toContain("BEGIN");
      expect(order.some((step) => step.startsWith("DELETE FROM memberships"))).toBe(false);
    });

    test("without the billing dependency the removal behaves exactly as it did", async () => {
      const order: string[] = [];
      const handlers = createTeamSettingsHandlers(removalPool(order) as any);

      const response = await removeMember(handlers);

      expect(response.status).toBe(200);
      expect(order.some((step) => step.startsWith("DELETE FROM memberships"))).toBe(true);
    });

    test("the reason names the admin's own removal, not a departure", async () => {
      const order: string[] = [];
      const reasons: string[] = [];
      const scheduleMemberToFree = mock(async (_teamId: string, _userId: string, reason: string) => {
        reasons.push(reason);
        order.push("scheduleMemberToFree");
        return { booked: true };
      }) as never;
      const handlers = createTeamSettingsHandlers(removalPool(order) as any, "public", {
        teamPlans: { scheduleMemberToFree },
      });

      await removeMember(handlers);

      expect(reasons).toEqual(["member_removed"]);
    });
  });

  describe("PATCH /teams/members/:userId — one member's models", () => {
    const TARGET = "00000000-0000-0000-0000-000000000003";

    function memberReq(body: unknown): Request {
      return new Request(`http://test/teams/members/${TARGET}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    }

    function poolWithTarget(targetRole: string) {
      const calls: Array<{ sql: string; params: unknown[] }> = [];
      const pool = {
        query: mock(async (sql: string, params: unknown[]) => {
          calls.push({ sql, params });
          if (sql.startsWith("SELECT role FROM memberships")) return { rows: [{ role: targetRole }] };
          return { rows: [], rowCount: sql.startsWith("UPDATE") ? 1 : 0 };
        }),
      };
      return { pool, calls };
    }

    test("the owner stores a member's list without touching their role", async () => {
      const { pool, calls } = poolWithTarget("member");
      const handlers = createTeamSettingsHandlers(pool as any);

      const res = await handlers.handleUpdateMember(
        memberReq({ allowed_agent_models: ["gpt-5.6-terra", " gpt-5.6-terra "] }),
        OWNER_CTX,
        TARGET,
      );

      expect(calls.some((call) => call.sql.includes("SET role"))).toBe(false);
      const update = calls.find((call) => call.sql.includes("SET allowed_agent_models"));
      expect(update?.params).toEqual([["gpt-5.6-terra"], TARGET, TEAM_ID]);
      expect(await res.json()).toEqual({
        message: "Models updated",
        role: "member",
        allowed_agent_models: ["gpt-5.6-terra"],
      });
    });

    test("an id the catalog no longer has is stored as sent, exactly as the team list stores one", async () => {
      // The owner's dialog keeps a retired id through every toggle; the server must not
      // be the one to drop it.
      const { pool, calls } = poolWithTarget("member");
      const handlers = createTeamSettingsHandlers(pool as any);

      await handlers.handleUpdateMember(
        memberReq({ allowed_agent_models: ["gpt-5.6-terra", "retired/model"] }),
        OWNER_CTX,
        TARGET,
      );

      const update = calls.find((call) => call.sql.includes("SET allowed_agent_models"));
      expect(update?.params).toEqual([["gpt-5.6-terra", "retired/model"], TARGET, TEAM_ID]);
    });

    test("an emptied or null list clears the personal limit to NULL, never an empty array", async () => {
      for (const cleared of [[], null]) {
        const { pool, calls } = poolWithTarget("member");
        const handlers = createTeamSettingsHandlers(pool as any);
        await handlers.handleUpdateMember(memberReq({ allowedAgentModels: cleared }), OWNER_CTX, TARGET);
        expect(calls.find((call) => call.sql.includes("SET allowed_agent_models"))?.params[0]).toBeNull();
      }
    });

    test("a role-only change still behaves exactly as before", async () => {
      const { pool, calls } = poolWithTarget("member");
      const handlers = createTeamSettingsHandlers(pool as any);

      const res = await handlers.handleUpdateMember(memberReq({ role: "owner" }), OWNER_CTX, TARGET);

      expect(calls.some((call) => call.sql.includes("SET allowed_agent_models"))).toBe(false);
      expect(await res.json()).toEqual({ message: "Role updated", role: "owner" });
    });

    test("a role and a model list in one request change both and answer as a role change", async () => {
      const { pool, calls } = poolWithTarget("member");
      const handlers = createTeamSettingsHandlers(pool as any);

      const res = await handlers.handleUpdateMember(
        memberReq({ role: "member", allowed_agent_models: ["gpt-5.6-terra"] }),
        OWNER_CTX,
        TARGET,
      );

      expect(calls.find((call) => call.sql.includes("SET role"))?.params).toEqual(["member", TARGET, TEAM_ID]);
      expect(calls.find((call) => call.sql.includes("SET allowed_agent_models"))?.params).toEqual([
        ["gpt-5.6-terra"],
        TARGET,
        TEAM_ID,
      ]);
      expect(await res.json()).toEqual({
        message: "Role updated",
        role: "member",
        allowed_agent_models: ["gpt-5.6-terra"],
      });
    });

    test.each([
      ["names neither a role nor a list", {}],
      ["names a role that does not exist", { role: "admin" }],
      ["names a null role", { role: null }],
      ["pairs a list with a role that does not exist", { role: "admin", allowed_agent_models: ["gpt-5.5"] }],
    ])("a request that %s is refused as a bad role before anything is read or written", async (_label, body) => {
      const { pool, calls } = poolWithTarget("member");
      const handlers = createTeamSettingsHandlers(pool as any);

      await expect(handlers.handleUpdateMember(memberReq(body), OWNER_CTX, TARGET)).rejects.toThrow(
        new ValidationError("Role must be 'member' or 'owner'"),
      );
      expect(calls).toHaveLength(0);
    });

    test("a plain member cannot restrict anyone, and nobody can restrict themselves", async () => {
      const { pool } = poolWithTarget("member");
      const handlers = createTeamSettingsHandlers(pool as any);
      const member = { ...OWNER_CTX, teamRole: "member" as const };

      await expect(
        handlers.handleUpdateMember(memberReq({ allowed_agent_models: ["gpt-5.5"] }), member, TARGET),
      ).rejects.toThrow(ForbiddenError);
      await expect(
        handlers.handleUpdateMember(
          new Request(`http://test/teams/members/${OWNER_CTX.userId}`, {
            method: "PATCH",
            body: JSON.stringify({ allowed_agent_models: ["gpt-5.5"] }),
          }),
          OWNER_CTX,
          OWNER_CTX.userId,
        ),
      ).rejects.toThrow(ForbiddenError);
    });

    test("an owner's models are the team's: nobody narrows them, and a stale list can still be cleared", async () => {
      const { pool, calls } = poolWithTarget("owner");
      const handlers = createTeamSettingsHandlers(pool as any);

      await expect(
        handlers.handleUpdateMember(memberReq({ allowed_agent_models: ["gpt-5.5"] }), OWNER_CTX, TARGET),
      ).rejects.toThrow("A team owner's models cannot be limited");
      expect(calls.some((call) => call.sql.includes("SET allowed_agent_models"))).toBe(false);

      await handlers.handleUpdateMember(memberReq({ allowed_agent_models: null }), OWNER_CTX, TARGET);
      expect(calls.find((call) => call.sql.includes("SET allowed_agent_models"))?.params).toEqual([
        null,
        TARGET,
        TEAM_ID,
      ]);
    });

    test("making someone an owner and narrowing their models in one request is refused before any write", async () => {
      const { pool, calls } = poolWithTarget("member");
      const handlers = createTeamSettingsHandlers(pool as any);

      await expect(
        handlers.handleUpdateMember(memberReq({ role: "owner", allowed_agent_models: ["gpt-5.5"] }), OWNER_CTX, TARGET),
      ).rejects.toThrow("A team owner's models cannot be limited");
      expect(calls.some((call) => call.sql.startsWith("UPDATE"))).toBe(false);
    });

    test("a promotion that lands between the role read and the model write still wins", async () => {
      // The role read says member; by the write the person is an owner, so the
      // conditional write matches no row and nothing is narrowed.
      const pool = {
        query: mock(async (sql: string) =>
          sql.startsWith("SELECT role FROM memberships") || sql.startsWith("SELECT 1 FROM memberships")
            ? { rows: [{ role: "member" }] }
            : { rows: [], rowCount: 0 },
        ),
      };
      const handlers = createTeamSettingsHandlers(pool as any);

      await expect(
        handlers.handleUpdateMember(memberReq({ allowed_agent_models: ["gpt-5.5"] }), OWNER_CTX, TARGET),
      ).rejects.toThrow("A team owner's models cannot be limited");
      const write = pool.query.mock.calls.find(([sql]) => String(sql).includes("SET allowed_agent_models"));
      expect(String(write?.[0])).toContain("role <> 'owner'");
    });

    test("a member removed between the role read and the model write is not found, not called an owner", async () => {
      const pool = {
        query: mock(async (sql: string) =>
          sql.startsWith("SELECT role FROM memberships") ? { rows: [{ role: "member" }] } : { rows: [], rowCount: 0 },
        ),
      };
      const handlers = createTeamSettingsHandlers(pool as any);

      await expect(
        handlers.handleUpdateMember(memberReq({ allowed_agent_models: ["gpt-5.5"] }), OWNER_CTX, TARGET),
      ).rejects.toThrow(NotFoundError);
    });

    test("an app admin who is not the owner cannot restrict an owner", async () => {
      const { pool } = poolWithTarget("owner");
      const handlers = createTeamSettingsHandlers(pool as any);
      const appAdmin = { ...OWNER_CTX, userRole: "admin" as const, teamRole: "member" as const };

      await expect(
        handlers.handleUpdateMember(memberReq({ allowed_agent_models: ["gpt-5.5"] }), appAdmin, TARGET),
      ).rejects.toThrow(ForbiddenError);
    });

    test("a model list and a spending limit cannot travel in one request", async () => {
      const { pool, calls } = poolWithTarget("member");
      const handlers = createTeamSettingsHandlers(pool as any);

      await expect(
        handlers.handleUpdateMember(
          memberReq({ allowed_agent_models: ["gpt-5.5"], spend_limit_usd: 30 }),
          OWNER_CTX,
          TARGET,
        ),
      ).rejects.toThrow(ValidationError);
      expect(calls).toHaveLength(0);
    });

    test("a malformed list is refused before anything is written", async () => {
      const { pool, calls } = poolWithTarget("member");
      const handlers = createTeamSettingsHandlers(pool as any);

      await expect(
        handlers.handleUpdateMember(memberReq({ allowed_agent_models: ["gpt-5.5", ""] }), OWNER_CTX, TARGET),
      ).rejects.toThrow(ValidationError);
      expect(calls).toHaveLength(0);
    });
  });
});

describe("a member's spending limit, set from the team's own settings", () => {
  const MEMBER_ID = "00000000-0000-0000-0000-000000000003";
  const LIMIT = { limitUsd: 30, spentUsd: 34.29, remainingUsd: -4.29 };

  function memberReq(body: unknown): Request {
    return new Request(`http://test/teams/members/${MEMBER_ID}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  function billing(updated = true) {
    const calls: unknown[][] = [];
    return {
      calls,
      service: {
        setMemberSpendLimit: async (...args: unknown[]) => {
          calls.push(args);
          return updated;
        },
        getTeamMemberSpendLimits: async () => new Map([[MEMBER_ID, LIMIT]]),
      },
    };
  }

  function rolePool(role: string | null) {
    return { query: mock(async (_sql: string) => ({ rows: role ? [{ role }] : [] })) };
  }

  test.each([
    ["the team owner", OWNER_CTX],
    ["a platform admin supporting the team", { ...OWNER_CTX, userRole: "admin", teamRole: "member" }],
  ])("%s sets it and gets back what the member has left", async (_who, ctx) => {
    const { calls, service } = billing();
    const handlers = createTeamSettingsHandlers(rolePool("member") as any, "public", {
      billingService: service as any,
    });

    const res = await handlers.handleUpdateMember(memberReq({ spend_limit_usd: 100.004 }), ctx, MEMBER_ID);

    expect(calls).toEqual([[TEAM_ID, MEMBER_ID, 100]]);
    expect(await res.json()).toEqual({ spend_limit: { limit_usd: 30, spent_usd: 34.29, remaining_usd: -4.29 } });
  });

  test("null removes it", async () => {
    const { calls, service } = billing();
    const handlers = createTeamSettingsHandlers(rolePool("member") as any, "public", {
      billingService: service as any,
    });

    await handlers.handleUpdateMember(memberReq({ spend_limit_usd: null }), OWNER_CTX, MEMBER_ID);

    expect(calls).toEqual([[TEAM_ID, MEMBER_ID, null]]);
  });

  test.each([
    ["a plain member", "member"],
    ["a team admin, who cannot open Team settings either", "admin"],
  ])("%s cannot set anyone's limit", async (_who, teamRole) => {
    const { calls, service } = billing();
    const handlers = createTeamSettingsHandlers(rolePool("member") as any, "public", {
      billingService: service as any,
    });

    await expect(
      handlers.handleUpdateMember(memberReq({ spend_limit_usd: 10 }), { ...OWNER_CTX, teamRole }, MEMBER_ID),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  test("nobody sets their own limit", async () => {
    const handlers = createTeamSettingsHandlers(rolePool("owner") as any, "public", {
      billingService: billing().service as any,
    });

    await expect(
      handlers.handleUpdateMember(memberReq({ spend_limit_usd: 10 }), OWNER_CTX, OWNER_CTX.userId),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  test.each([
    ["a negative amount", { spend_limit_usd: -1 }],
    ["text", { spend_limit_usd: "30" }],
    ["a role change in the same request", { spend_limit_usd: 30, role: "member" }],
  ])("refuses %s", async (_label, body) => {
    const { calls, service } = billing();
    const handlers = createTeamSettingsHandlers(rolePool("member") as any, "public", {
      billingService: service as any,
    });

    await expect(handlers.handleUpdateMember(memberReq(body), OWNER_CTX, MEMBER_ID)).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(calls).toEqual([]);
  });

  test("an owner cannot be limited, and the refusal says so", async () => {
    const handlers = createTeamSettingsHandlers(rolePool("owner") as any, "public", {
      billingService: billing(false).service as any,
    });

    await expect(handlers.handleUpdateMember(memberReq({ spend_limit_usd: 10 }), OWNER_CTX, MEMBER_ID)).rejects.toThrow(
      "A team owner's spending cannot be limited",
    );
  });

  test("promoting a member to owner drops their limit and their model list in the same update", async () => {
    const pool = rolePool("member");
    const handlers = createTeamSettingsHandlers(pool as any, "public", { billingService: billing().service as any });

    await handlers.handleUpdateMember(memberReq({ role: "owner" }), OWNER_CTX, MEMBER_ID);

    const update = pool.query.mock.calls.map(([sql]) => sql).find((sql) => sql.includes("UPDATE memberships"));
    expect(update).toContain("spend_limit_usd = CASE WHEN $1 = 'owner' THEN NULL");
    // An owner's models are the team's: a narrowing left behind would keep restricting
    // them, and they cannot edit their own membership to lift it.
    // Demoting an owner drops the list too (`role` on the right of SET is the old role):
    // readers ignore an owner's stored list, so it must not reappear on the new member.
    expect(update).toContain(
      "allowed_agent_models = CASE WHEN $1 = 'owner' OR role = 'owner' THEN NULL ELSE allowed_agent_models END",
    );
  });
});

describe("who may change a member's role", () => {
  const MEMBER_ID = "00000000-0000-0000-0000-000000000004";
  const MEMBER_CTX: AuthContext = { ...OWNER_CTX, userId: MEMBER_ID, teamRole: "member" };
  const TEAM_ADMIN_CTX: AuthContext = { ...MEMBER_CTX, teamRole: "admin" };

  function roleReq(targetId: string, role: string): Request {
    return new Request(`http://test/teams/members/${targetId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role }),
    });
  }

  function targetPool(role: string) {
    return { query: mock(async (_sql: string) => ({ rows: [{ role }] })) };
  }

  function updates(pool: ReturnType<typeof targetPool>) {
    return pool.query.mock.calls.filter(([sql]) => sql.includes("UPDATE memberships"));
  }

  test.each([
    ["a member", MEMBER_CTX, MEMBER_ID],
    ["a team-level admin", TEAM_ADMIN_CTX, MEMBER_ID],
    ["a member, for someone else", MEMBER_CTX, OWNER_CTX.userId],
  ])("%s cannot make anyone an owner", async (_label, ctx, targetId) => {
    const pool = targetPool("member");
    const handlers = createTeamSettingsHandlers(pool as any);

    await expect(handlers.handleUpdateMember(roleReq(targetId, "owner"), ctx, targetId)).rejects.toThrow(
      new ForbiddenError("Admin access required"),
    );
    expect(pool.query).not.toHaveBeenCalled();
  });

  test("an owner cannot change their own role", async () => {
    const pool = targetPool("owner");
    const handlers = createTeamSettingsHandlers(pool as any);

    await expect(
      handlers.handleUpdateMember(roleReq(OWNER_CTX.userId, "member"), OWNER_CTX, OWNER_CTX.userId),
    ).rejects.toThrow(new ForbiddenError("Cannot modify your own role"));
    expect(updates(pool)).toEqual([]);
  });

  test("a platform admin who is not the team's owner cannot change an owner's role", async () => {
    const pool = targetPool("owner");
    const handlers = createTeamSettingsHandlers(pool as any);
    const platformAdmin: AuthContext = { ...MEMBER_CTX, userRole: "admin" };

    await expect(
      handlers.handleUpdateMember(roleReq(OWNER_CTX.userId, "member"), platformAdmin, OWNER_CTX.userId),
    ).rejects.toThrow(new ForbiddenError("Only the team owner can modify owner roles"));
    expect(updates(pool)).toEqual([]);
  });

  test("the owner can make a member an owner", async () => {
    const pool = targetPool("member");
    const handlers = createTeamSettingsHandlers(pool as any);

    const res = await handlers.handleUpdateMember(roleReq(MEMBER_ID, "owner"), OWNER_CTX, MEMBER_ID);

    expect(res.status).toBe(200);
    expect(updates(pool)).toHaveLength(1);
  });
});

describe("the team's budget and the budget each new member starts with", () => {
  const BUDGET = { budgetUsd: 1000, spentUsd: 230, remainingUsd: 770 };

  function budgetBilling(budget: typeof BUDGET | null = BUDGET) {
    const reads: string[][] = [];
    return {
      reads,
      service: {
        getTeamBudgets: async (teamIds: readonly string[]) => {
          reads.push([...teamIds]);
          return new Map(budget ? [[TEAM_ID, budget]] : []);
        },
      },
    };
  }

  function recordingPool(row: Record<string, unknown> = {}) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    return {
      calls,
      pool: {
        query: mock(async (sql: string, params: unknown[] = []) => {
          calls.push({ sql, params });
          return { rows: [teamRow(row)] };
        }),
      },
    };
  }

  test("GET shows the team's budget read-only, with what is spent and left", async () => {
    const { pool } = recordingPool({ new_member_budget_usd: "30.00" });
    const { reads, service } = budgetBilling();
    const handlers = createTeamSettingsHandlers(pool as any, "public", { billingService: service as any });

    const json = await (await handlers.handleGetSettings(new Request("http://test/teams/settings"), OWNER_CTX)).json();

    expect(json.team.team_budget).toEqual({ budget_usd: 1000, spent_usd: 230, remaining_usd: 770 });
    expect(json.team.new_member_budget_usd).toBe(30);
    expect(reads).toEqual([[TEAM_ID]]);
  });

  test("GET answers null for a team without either", async () => {
    const { pool } = recordingPool();
    const handlers = createTeamSettingsHandlers(pool as any, "public", {
      billingService: budgetBilling(null).service as any,
    });

    const json = await (await handlers.handleGetSettings(new Request("http://test/teams/settings"), OWNER_CTX)).json();

    expect(json.team.team_budget).toBeNull();
    expect(json.team.new_member_budget_usd).toBeNull();
  });

  test.each([
    ["the team owner", OWNER_CTX],
    ["a platform admin supporting the team", { ...OWNER_CTX, userRole: "admin" as const, teamRole: "member" as const }],
  ])("%s sets the new-member budget, rounded to cents, and gets both back", async (_who, ctx) => {
    const { pool, calls } = recordingPool({ new_member_budget_usd: "30.01" });
    const handlers = createTeamSettingsHandlers(pool as any, "public", {
      billingService: budgetBilling().service as any,
    });

    const res = await handlers.handleUpdateSettings(jsonReq({ new_member_budget_usd: 30.005 }), ctx);
    const json = await res.json();

    expect(calls[0]?.sql).toContain("new_member_budget_usd = $1");
    expect(calls[0]?.sql).toContain("RETURNING id, name, slug");
    expect(calls[0]?.params).toEqual([30.01, TEAM_ID]);
    expect(json.team.new_member_budget_usd).toBe(30.01);
    expect(json.team.team_budget).toEqual({ budget_usd: 1000, spent_usd: 230, remaining_usd: 770 });
  });

  test("null or an empty field clears it", async () => {
    for (const value of [null, ""]) {
      const { pool, calls } = recordingPool();
      const handlers = createTeamSettingsHandlers(pool as any, "public", {
        billingService: budgetBilling().service as any,
      });
      await handlers.handleUpdateSettings(jsonReq({ newMemberBudgetUsd: value }), OWNER_CTX);
      expect(calls[0]?.params).toEqual([null, TEAM_ID]);
    }
  });

  test.each([
    ["zero", 0],
    ["a negative amount", -5],
    ["an amount that rounds to zero", 0.004],
    ["more than the member-limit ceiling", 1_000_000.01],
    ["text", "30"],
  ])("refuses %s before writing", async (_what, value) => {
    const { pool, calls } = recordingPool();
    const handlers = createTeamSettingsHandlers(pool as any, "public", {
      billingService: budgetBilling().service as any,
    });

    await expect(
      handlers.handleUpdateSettings(jsonReq({ new_member_budget_usd: value }), OWNER_CTX),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
  });

  test.each([
    ["a plain member", "member"],
    ["a team admin, who cannot set member limits either", "admin"],
  ])("%s cannot set it", async (_who, teamRole) => {
    const { pool, calls } = recordingPool();
    const handlers = createTeamSettingsHandlers(pool as any, "public", {
      billingService: budgetBilling().service as any,
    });

    await expect(
      handlers.handleUpdateSettings(jsonReq({ new_member_budget_usd: 30 }), { ...OWNER_CTX, teamRole }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  test("the team's own budget cannot be set from Team settings", async () => {
    const { pool, calls } = recordingPool();
    const handlers = createTeamSettingsHandlers(pool as any, "public", {
      billingService: budgetBilling().service as any,
    });

    await expect(handlers.handleUpdateSettings(jsonReq({ budget_usd: 5000 }), OWNER_CTX)).rejects.toThrow(
      /No valid fields to update/,
    );
    expect(calls).toEqual([]);
  });
});
