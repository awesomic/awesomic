import { describe, expect, test } from "bun:test";
import { recordResolvedSkillUsage, resolveTaskRuntimeSkillState, resolveTaskRuntimeSkills } from "../skill-bindings.ts";

const TASK_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TEAM_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PROJECT_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const USER_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const MESSAGE_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const SKILL_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";

function poolWithRows(rows: unknown[][]) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      return { rows: rows.shift() ?? [] };
    },
  };
}

describe("resolveTaskRuntimeSkills", () => {
  test("returns no override when the task has no active selected skills", async () => {
    const pool = poolWithRows([[{ team_id: TEAM_ID, project_id: PROJECT_ID, created_by: USER_ID }], []]);

    await expect(resolveTaskRuntimeSkills(pool as never, TASK_ID)).resolves.toEqual([]);
  });

  test("resolves prompt/task/project/team skills with base safety skills", async () => {
    const pool = poolWithRows([
      [{ team_id: TEAM_ID, project_id: PROJECT_ID, created_by: USER_ID, actor_user_id: USER_ID }],
      [
        {
          skill_id: SKILL_ID,
          version_id: null,
          team_id: TEAM_ID,
          user_id: USER_ID,
          slug: "image-prompting",
          source_kind: "system",
          source_scope: "prompt_slash",
        },
        {
          skill_id: "99999999-9999-4999-8999-999999999999",
          version_id: null,
          team_id: TEAM_ID,
          user_id: USER_ID,
          slug: "brand-consistency",
          source_kind: "system",
          source_scope: "project_always_on",
        },
      ],
    ]);

    await expect(resolveTaskRuntimeSkills(pool as never, TASK_ID, MESSAGE_ID)).resolves.toEqual([
      "artifact-planning",
      "workspace-safety",
      "brand-consistency",
      "image-prompting",
    ]);
    expect(pool.calls[1]?.params).toEqual([TEAM_ID, TASK_ID, PROJECT_ID, USER_ID, MESSAGE_ID]);
    expect(pool.calls[1]?.sql).toContain("sb.scope_type = 'prompt'");
    expect(pool.calls[1]?.sql).toContain("sb.scope_type = 'task'");
    expect(pool.calls[1]?.sql).toContain("sb.scope_type = 'project'");
    expect(pool.calls[1]?.sql).toContain("sb.scope_type = 'team'");
    expect(pool.calls[1]?.sql).toContain("settings->>'mode' = 'always_on'");
  });

  test("reuses the latest persisted explicit prompt selection for a resumed session", async () => {
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const pool = poolWithRows([
      [{ team_id: TEAM_ID, project_id: PROJECT_ID, created_by: USER_ID, actor_user_id: USER_ID }],
      [
        {
          skill_id: SKILL_ID,
          version_id: null,
          team_id: TEAM_ID,
          user_id: USER_ID,
          slug: "presentation-design",
          source_kind: "system",
          source_scope: "prompt_slash",
        },
      ],
    ]);

    await expect(resolveTaskRuntimeSkills(pool as never, TASK_ID, MESSAGE_ID, sessionId)).resolves.toEqual([
      "artifact-planning",
      "workspace-safety",
      "presentation-design",
    ]);
    expect(pool.calls[1]?.params).toEqual([TEAM_ID, TASK_ID, PROJECT_ID, USER_ID, MESSAGE_ID, sessionId]);
    expect(pool.calls[1]?.sql).toContain("prior_message.session_id");
    expect(pool.calls[1]?.sql).toContain("current_binding.team_id = $1");
    expect(pool.calls[1]?.sql).toContain("prior_binding.team_id = $1");
    expect(pool.calls[1]?.sql).toContain("current_binding.enabled = TRUE");
    expect(pool.calls[1]?.sql).toContain("prior_binding.enabled = TRUE");
    expect(pool.calls[1]?.sql).toContain("current_binding.created_by::text");
    expect(pool.calls[1]?.sql).toContain("prior_binding.created_by::text");
    expect(pool.calls[1]?.sql).toContain("prior_message.content #>> '{author,id}'");
    expect(pool.calls[1]?.sql).toContain("prior_message.seq <");
    expect(pool.calls[1]?.sql).toContain("ORDER BY prior_message.seq DESC");
    expect(pool.calls[1]?.sql).not.toContain("artifactContext");
  });

  test("ignores stale unknown slugs from old bindings", async () => {
    const pool = poolWithRows([
      [{ team_id: TEAM_ID, project_id: null, created_by: USER_ID }],
      [
        {
          skill_id: SKILL_ID,
          version_id: null,
          team_id: TEAM_ID,
          user_id: USER_ID,
          slug: "unknown-skill",
          source_kind: "system",
          source_scope: "task_pinned",
        },
      ],
    ]);

    await expect(resolveTaskRuntimeSkills(pool as never, TASK_ID)).resolves.toEqual([]);
  });

  test("returns usage metadata for active bound skills", async () => {
    const pool = poolWithRows([
      [{ team_id: TEAM_ID, project_id: PROJECT_ID, created_by: USER_ID, actor_user_id: USER_ID }],
      [
        {
          skill_id: SKILL_ID,
          version_id: null,
          team_id: TEAM_ID,
          user_id: USER_ID,
          slug: "image-prompting",
          source_kind: "system",
          source_scope: "prompt_slash",
        },
      ],
    ]);

    await expect(resolveTaskRuntimeSkillState(pool as never, TASK_ID, MESSAGE_ID)).resolves.toMatchObject({
      bindings: [
        {
          skillId: SKILL_ID,
          teamId: TEAM_ID,
          userId: USER_ID,
          slug: "image-prompting",
          sourceKind: "system",
          sourceScope: "prompt_slash",
        },
      ],
    });
  });

  test("passes active manual skills through with base safety skills", async () => {
    const pool = poolWithRows([
      [{ team_id: TEAM_ID, project_id: PROJECT_ID, created_by: USER_ID }],
      [
        {
          skill_id: SKILL_ID,
          version_id: "11111111-1111-4111-8111-111111111111",
          team_id: TEAM_ID,
          user_id: USER_ID,
          slug: "launch-qa-12345678",
          source_kind: "manual",
          source_scope: "project_always_on",
        },
      ],
    ]);

    await expect(resolveTaskRuntimeSkills(pool as never, TASK_ID)).resolves.toEqual([
      "artifact-planning",
      "workspace-safety",
      "launch-qa-12345678",
    ]);
  });

  test("fails closed when a current user message has no authenticated actor", async () => {
    const pool = poolWithRows([
      [{ team_id: TEAM_ID, project_id: PROJECT_ID, created_by: USER_ID, actor_user_id: null }],
    ]);

    await expect(resolveTaskRuntimeSkillState(pool as never, TASK_ID, MESSAGE_ID)).resolves.toEqual({
      skills: [],
      bindings: [],
      teamId: TEAM_ID,
      userId: null,
    });
    expect(pool.calls).toHaveLength(1);
    expect(pool.calls[0]?.params).toEqual([TASK_ID, MESSAGE_ID, null]);
  });
});

describe("recordResolvedSkillUsage", () => {
  test("inserts usage events and refreshes skill stats", async () => {
    const pool = poolWithRows([[{ skill_id: SKILL_ID }], []]);

    await recordResolvedSkillUsage(pool as never, {
      taskId: TASK_ID,
      sessionId: "11111111-1111-4111-8111-111111111111",
      bindings: [
        {
          skillId: SKILL_ID,
          versionId: null,
          sourceScopeId: MESSAGE_ID,
          teamId: TEAM_ID,
          userId: USER_ID,
          slug: "image-prompting",
          sourceKind: "system",
          sourceScope: "prompt_slash",
        },
      ],
    });

    expect(pool.calls[0]?.sql).toContain("INSERT INTO skill_usage_events");
    expect(pool.calls[0]?.params).toEqual([
      SKILL_ID,
      null,
      TEAM_ID,
      USER_ID,
      TASK_ID,
      "11111111-1111-4111-8111-111111111111",
      "prompt_slash",
    ]);
    expect(pool.calls[1]?.sql).toContain("INSERT INTO skill_stats");
    expect(pool.calls[1]?.sql).toContain("FROM skill_usage_events");
    expect(pool.calls[1]?.params).toEqual([[SKILL_ID]]);
  });

  test("records runtime-selected system skills without explicit bindings", async () => {
    const pool = poolWithRows([
      [
        {
          skill_id: SKILL_ID,
          version_id: "11111111-1111-4111-8111-111111111111",
          slug: "landing-page-craft",
        },
      ],
      [{ skill_id: SKILL_ID }],
      [],
    ]);

    await recordResolvedSkillUsage(pool as never, {
      taskId: TASK_ID,
      sessionId: "22222222-2222-4222-8222-222222222222",
      teamId: TEAM_ID,
      userId: USER_ID,
      runtimeSkills: ["artifact-planning", "landing-page-craft", "unknown-skill"],
      bindings: [],
    });

    expect(pool.calls[0]?.sql).toContain("FROM skills");
    expect(pool.calls[0]?.sql).toContain("slug = ANY");
    expect(pool.calls[0]?.params).toEqual([["artifact-planning", "landing-page-craft"]]);
    expect(pool.calls[1]?.params).toEqual([
      SKILL_ID,
      "11111111-1111-4111-8111-111111111111",
      TEAM_ID,
      USER_ID,
      TASK_ID,
      "22222222-2222-4222-8222-222222222222",
      "runtime_auto",
    ]);
    expect(pool.calls[2]?.sql).toContain("INSERT INTO skill_stats");
    expect(pool.calls[2]?.params).toEqual([[SKILL_ID]]);
  });
});
