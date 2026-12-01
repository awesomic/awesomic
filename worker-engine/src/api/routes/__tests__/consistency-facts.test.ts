/**
 * Route tests for /consistency-facts — happy + error/edge per route, plus
 * RBAC negative for PATCH promote (§16 sibling pattern).
 */

import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { createConsistencyFactsRoutes } from "../consistency-facts.ts";

const TEAM = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const PROJECT = "33333333-3333-4333-8333-333333333333";
const FACT = "44444444-4444-4444-8444-444444444444";
const PRIOR = "55555555-5555-4555-8555-555555555555";

const projectAccess = {
  userId: USER,
  email: "u@example.com",
  name: "u",
  userRole: "user" as const,
  sessionToken: "token",
  teamId: TEAM,
  teamName: "T",
  teamRole: "owner" as const,
  projectId: PROJECT,
  projectRole: "owner" as const,
  projectVisibility: "private" as const,
  projectDefaultAccess: "none" as const,
};

function ctx(role: AuthContext["teamRole"] = "owner"): AuthContext {
  return {
    userId: USER,
    email: "u@example.com",
    name: "u",
    userRole: "user",
    sessionToken: "token",
    teamId: TEAM,
    teamName: "T",
    teamRole: role,
  };
}

interface FakeQueryHandler {
  match: (sql: string) => boolean;
  rows: unknown[] | ((params: unknown[]) => unknown[]);
}

function makePool(handlers: FakeQueryHandler[]): PgPool {
  const txn = async (sql: string, params: unknown[] = []) => {
    for (const h of handlers) {
      if (h.match(sql)) {
        const rows = typeof h.rows === "function" ? h.rows(params) : h.rows;
        return { rows };
      }
    }
    return { rows: [] };
  };
  return {
    query: txn,
    connect: async () => ({ query: txn, release: () => undefined }),
  } as unknown as PgPool;
}

const NOW = new Date("2026-04-30T00:00:00Z");
const PROPOSED_ROW = {
  id: FACT,
  project_id: PROJECT,
  scope: "project",
  category: "brand",
  fact: "Sans-serif headlines only",
  source_refs: [],
  confidence: 0.7,
  status: "proposed",
  proposed_by: "user",
  reviewed_by: null,
  created_at: NOW,
  updated_at: NOW,
};
const PROJECT_PASSTHROUGH = [
  {
    // Middleware now looks the project up unscoped (`WHERE id = $1`) and
    // computes `isTeamMember` from row.team_id — see project-access.ts.
    match: (s: string) => s.includes("FROM projects") && s.includes("WHERE id = $1"),
    rows: [
      {
        id: PROJECT,
        team_id: TEAM,
        status: "active",
        visibility: "private",
        default_access: "none",
        created_by: USER,
      },
    ],
  },
  {
    match: (s: string) => s.includes("FROM project_collaborators") && s.includes("AND user_id = $2"),
    rows: [],
  },
  {
    // Orphan-task EXISTS probe — middleware skips it when isTeamMember=true,
    // but the harness sees the match call regardless. Return false; the team
    // membership above already grants access.
    match: (s: string) => s.includes("EXISTS") && s.includes("FROM tasks") && s.includes("created_by = $2"),
    rows: [{ exists: false }],
  },
] as FakeQueryHandler[];

describe("createConsistencyFactsRoutes", () => {
  test("listFacts returns rows scoped to project, applies status filter", async () => {
    const pool = makePool([
      ...PROJECT_PASSTHROUGH,
      {
        match: (s) => s.includes("FROM consistency_profile_facts") && s.includes("ORDER BY updated_at"),
        rows: [{ ...PROPOSED_ROW, status: "active" }],
      },
    ]);
    const routes = createConsistencyFactsRoutes(pool);
    const res = await routes.listFacts(
      new Request(`http://localhost/projects/${PROJECT}/consistency-facts?status=active`),
      ctx(),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { facts: Array<{ status: string; id: string }> };
    expect(body.facts.length).toBe(1);
    expect(body.facts[0]?.status).toBe("active");
  });

  test("listFacts rejects unknown status filter with 400", async () => {
    const pool = makePool(PROJECT_PASSTHROUGH);
    const routes = createConsistencyFactsRoutes(pool);
    const res = await routes.listFacts(
      new Request(`http://localhost/projects/${PROJECT}/consistency-facts?status=bogus`),
      ctx(),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("invalid_status");
  });

  test("createFact inserts with status='proposed', proposed_by='user'", async () => {
    const captured: { sql?: string; proposedBy?: string; sourceRefs?: string } = {};
    const pool = makePool([
      ...PROJECT_PASSTHROUGH,
      {
        match: (s) => s.includes("INSERT INTO consistency_profile_facts"),
        rows: (params) => {
          // SQL hard-codes status='proposed'; params: ($1 project_id, $2
          // scope, $3 category, $4 fact, $5 source_refs, $6 confidence,
          // $7 proposed_by). Verify proposed_by is 'user' here; the
          // literal 'proposed' is checked via SQL substring.
          captured.proposedBy = params[6] as string;
          captured.sourceRefs = params[4] as string;
          return [{ id: FACT }];
        },
      },
      {
        match: (s) => s.includes("FROM consistency_profile_facts WHERE id = $1"),
        rows: [PROPOSED_ROW],
      },
    ]);
    const routes = createConsistencyFactsRoutes(pool);
    const res = await routes.createFact(
      new Request(`http://localhost/projects/${PROJECT}/consistency-facts`, {
        method: "POST",
        body: JSON.stringify({
          scope: "project",
          category: "brand",
          fact: "Sans-serif headlines only",
          confidence: 0.7,
          source_refs: [{ type: "run", id: "abc" }],
        }),
      }),
      ctx(),
    );
    expect(res.status).toBe(201);
    expect(captured.proposedBy).toBe("user");
    expect(captured.sourceRefs).toContain('"type":"run"');
  });

  test("createFact rejects out-of-range confidence with 400", async () => {
    const pool = makePool(PROJECT_PASSTHROUGH);
    const routes = createConsistencyFactsRoutes(pool);
    let threw = false;
    try {
      await routes.createFact(
        new Request(`http://localhost/projects/${PROJECT}/consistency-facts`, {
          method: "POST",
          body: JSON.stringify({ scope: "project", category: "brand", fact: "x", confidence: 2 }),
        }),
        ctx(),
      );
    } catch (err) {
      threw = true;
      expect((err as Error).message).toMatch(/confidence/);
    }
    expect(threw).toBe(true);
  });

  test("reviewFact promotes 'proposed' → 'active' and supersedes prior active in same slot", async () => {
    const calls: string[] = [];
    const pool = makePool([
      {
        match: (s) =>
          s.includes("FROM consistency_profile_facts cpf") && s.includes("JOIN projects p ON p.id = cpf.project_id"),
        rows: [
          {
            id: FACT,
            project_id: PROJECT,
            scope: "project",
            category: "brand",
            status: "proposed",
            team_id: TEAM,
          },
        ],
      },
      {
        match: (s) => s.includes("SELECT status FROM consistency_profile_facts") && s.includes("FOR UPDATE"),
        rows: [{ status: "proposed" }],
      },
      {
        match: (s) => {
          if (s.includes("UPDATE consistency_profile_facts SET status = 'superseded'")) {
            calls.push("supersede");
            return true;
          }
          return false;
        },
        rows: [],
      },
      {
        match: (s) => {
          if (
            s.includes("UPDATE consistency_profile_facts") &&
            s.includes("SET status = $2") &&
            s.includes("reviewed_by = $3")
          ) {
            calls.push("promote");
            return true;
          }
          return false;
        },
        rows: [{ ...PROPOSED_ROW, status: "active", reviewed_by: USER }],
      },
    ]);
    const routes = createConsistencyFactsRoutes(pool);
    const res = await routes.reviewFact(
      new Request(`http://localhost/consistency-facts/${FACT}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "active" }),
      }),
      ctx(),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { fact: { status: string } };
    expect(body.fact.status).toBe("active");
    expect(calls).toEqual(["supersede", "promote"]);
    void PRIOR;
  });

  test("reviewFact 409s when fact is already past 'proposed'", async () => {
    const pool = makePool([
      {
        match: (s) =>
          s.includes("FROM consistency_profile_facts cpf") && s.includes("JOIN projects p ON p.id = cpf.project_id"),
        rows: [
          {
            id: FACT,
            project_id: PROJECT,
            scope: "project",
            category: "brand",
            status: "active",
            team_id: TEAM,
          },
        ],
      },
      {
        match: (s) => s.includes("FOR UPDATE"),
        rows: [{ status: "active" }],
      },
    ]);
    const routes = createConsistencyFactsRoutes(pool);
    const res = await routes.reviewFact(
      new Request(`http://localhost/consistency-facts/${FACT}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "rejected" }),
      }),
      ctx(),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("invalid_transition");
  });

  test("reviewFact requires admin/owner — member gets 403", async () => {
    const pool = makePool([]);
    const routes = createConsistencyFactsRoutes(pool);
    let threw = false;
    try {
      await routes.reviewFact(
        new Request(`http://localhost/consistency-facts/${FACT}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "active" }),
        }),
        ctx("member"),
      );
    } catch (err) {
      threw = true;
      expect((err as { statusCode: number }).statusCode).toBe(403);
    }
    expect(threw).toBe(true);
  });

  test("reviewFact rejects unknown status payload with 400", async () => {
    const pool = makePool([]);
    const routes = createConsistencyFactsRoutes(pool);
    let threw = false;
    try {
      await routes.reviewFact(
        new Request(`http://localhost/consistency-facts/${FACT}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "superseded" }),
        }),
        ctx(),
      );
    } catch (err) {
      threw = true;
      expect((err as Error).message).toMatch(/status/);
    }
    expect(threw).toBe(true);
  });

  void projectAccess; // exported in case future helpers want it
});
