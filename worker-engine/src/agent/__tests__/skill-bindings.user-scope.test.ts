import { describe, expect, test } from "bun:test";
import { resolveTaskRuntimeSkillState } from "../skill-bindings.ts";

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const MESSAGE_ID = "22222222-2222-4222-8222-222222222222";
const TEAM_ID = "33333333-3333-4333-8333-333333333333";
const USER_ID = "44444444-4444-4444-8444-444444444444";

describe("user-scoped runtime skills", () => {
  test("matches the authenticated message author and records the personal source", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const rows = [
      [{ team_id: TEAM_ID, project_id: null, created_by: USER_ID, actor_user_id: USER_ID }],
      [
        {
          skill_id: "55555555-5555-4555-8555-555555555555",
          version_id: null,
          source_scope_id: USER_ID,
          team_id: TEAM_ID,
          user_id: USER_ID,
          slug: "personal-writing",
          source_kind: "manual",
          source_scope: "user_always_on",
        },
      ],
    ];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: rows.shift() ?? [] };
      },
    };
    const state = await resolveTaskRuntimeSkillState(pool as never, TASK_ID, MESSAGE_ID);
    expect(state.bindings[0]).toMatchObject({ sourceScope: "user_always_on", userId: USER_ID });
    expect(calls[1]?.sql).toContain("sb.scope_type = 'user'");
    expect(calls[1]?.sql).toContain("sb.created_by::text");
  });
});
