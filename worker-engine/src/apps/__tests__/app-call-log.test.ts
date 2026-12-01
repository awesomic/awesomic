import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { deleteAppCallLogOlderThan, insertAppCallLog, listAppCallActivity } from "../app-call-log.ts";

const viewer = (userId: string, teamId: string): AuthContext => ({
  userId,
  email: `${userId}@example.test`,
  name: userId,
  userRole: "user",
  sessionToken: "test",
  teamId,
  teamName: "Test team",
  teamRole: "member",
});

describe("app call activity", () => {
  test("writes metadata only and never accepts arguments or results", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const pool = {
      query: async (sql: string, values: unknown[]) => {
        calls.push({ sql, values });
        return { rows: [], rowCount: 1 };
      },
    } as unknown as PgPool;
    await insertAppCallLog(pool, {
      connectionId: "11111111-1111-4111-8111-111111111111",
      userId: "22222222-2222-4222-8222-222222222222",
      toolkit: "notion",
      toolSlug: "NOTION_CREATE_PAGE",
      status: "failed",
      errorCode: "upstream_timeout",
      durationMs: 12.7,
      sessionId: "33333333-3333-4333-8333-333333333333",
      projectId: null,
    });
    expect(calls[0]?.sql).not.toMatch(/arguments|result|payload/i);
    expect(calls[0]?.values).toEqual([
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "notion",
      "NOTION_CREATE_PAGE",
      "failed",
      "upstream_timeout",
      13,
      "33333333-3333-4333-8333-333333333333",
      null,
    ]);
  });

  test("sweeps rows older than the 90-day boundary", async () => {
    let call: { sql: string; values: unknown[] } | null = null;
    const pool = {
      query: async (sql: string, values: unknown[]) => {
        call = { sql, values };
        return { rows: [], rowCount: 4 };
      },
    } as unknown as PgPool;
    expect(await deleteAppCallLogOlderThan(pool)).toBe(4);
    expect(call).toEqual(expect.objectContaining({ values: [90] }));
  });

  test("refuses activity for a connection the caller does not own", async () => {
    let queries = 0;
    const pool = {
      query: async () => {
        queries += 1;
        return { rows: [], rowCount: 0 };
      },
    } as unknown as PgPool;
    expect(await listAppCallActivity(pool, viewer("other-user", "other-team"), "private-connection", 50)).toBeNull();
    expect(queries).toBe(1);
  });

  test("returns a chat id only when the viewer can open that chat", async () => {
    const ownerId = "11111111-1111-4111-8111-111111111111";
    const teamId = "22222222-2222-4222-8222-222222222222";
    const rows = [
      {
        at: "2026-10-16T10:00:00.000Z",
        tool_slug: "NOTION_CREATE_PAGE",
        status: "ok" as const,
        error_code: null,
        duration_ms: 12,
        session_id: "33333333-3333-4333-8333-333333333333",
        project_id: null,
        candidate_task_id: "44444444-4444-4444-8444-444444444444",
        task_created_by: ownerId,
        task_team_id: teamId,
        task_project_id: null,
      },
      {
        at: "2026-10-16T09:00:00.000Z",
        tool_slug: "NOTION_SEARCH",
        status: "ok" as const,
        error_code: null,
        duration_ms: 8,
        session_id: "55555555-5555-4555-8555-555555555555",
        project_id: null,
        candidate_task_id: "66666666-6666-4666-8666-666666666666",
        task_created_by: "77777777-7777-4777-8777-777777777777",
        task_team_id: teamId,
        task_project_id: null,
      },
      {
        at: "2026-10-16T08:00:00.000Z",
        tool_slug: "NOTION_FETCH",
        status: "failed" as const,
        error_code: "not_found",
        duration_ms: 4,
        session_id: "88888888-8888-4888-8888-888888888888",
        project_id: null,
        candidate_task_id: "99999999-9999-4999-8999-999999999999",
        task_created_by: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        task_team_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        task_project_id: null,
      },
      {
        at: "2026-10-16T07:00:00.000Z",
        tool_slug: "NOTION_UPDATE_PAGE",
        status: "ok" as const,
        error_code: null,
        duration_ms: 6,
        session_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        project_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        candidate_task_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        task_created_by: "ffffffff-ffff-4fff-8fff-ffffffffffff",
        task_team_id: teamId,
        task_project_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      },
    ];
    let queryNumber = 0;
    const pool = {
      query: async (sql: string, values: unknown[] = []) => {
        queryNumber += 1;
        if (queryNumber === 1) return { rows: [{ exists: true }], rowCount: 1 };
        if (queryNumber === 2) return { rows, rowCount: rows.length };
        if (sql.includes("FROM projects")) {
          expect(values[0]).toBe("dddddddd-dddd-4ddd-8ddd-dddddddddddd");
          const project = { team_id: teamId, visibility: "private", default_access: "edit", created_by: "x" };
          return { rows: [project], rowCount: 1 };
        }
        if (sql.includes("FROM project_collaborators")) return { rows: [], rowCount: 0 };
        // The viewer's group rule (a teammate's inbox chat, a team project); they are in no group.
        if (sql.includes("AS viewer_scope")) return { rows: [{ role: "member", viewer_scope: "team" }], rowCount: 1 };
        throw new Error(`Unexpected query: ${sql}; ${JSON.stringify(values)}`);
      },
    } as unknown as PgPool;

    const activity = await listAppCallActivity(pool, viewer(ownerId, teamId), "connection", 50);

    expect(activity?.map((item) => item.task_id)).toEqual([
      "44444444-4444-4444-8444-444444444444",
      "66666666-6666-4666-8666-666666666666",
      null,
      null,
    ]);
    expect(activity?.[0]).not.toHaveProperty("candidate_task_id");
    // Membership, rows, the teammate's inbox chat's group check, then the project chat's
    // project, collaborator and group-rule reads.
    expect(queryNumber).toBe(6);
  });
});
