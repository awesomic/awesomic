import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { parseAgentMessageSkillSelection, resolvePromptSkills } from "../agent-message-skills.ts";

const SKILL_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_SKILL_ID = "22222222-2222-4222-8222-222222222222";
const VERSION_V1 = "33333333-3333-4333-8333-333333333333";
const VERSION_V2 = "44444444-4444-4444-8444-444444444444";
const TEAM_ID = "55555555-5555-4555-8555-555555555555";
const PROJECT_ID = "66666666-6666-4666-8666-666666666666";
const USER_ID = "77777777-7777-4777-8777-777777777777";
const MESSAGE_ID = "88888888-8888-4888-8888-888888888888";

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

function skillRow(overrides: Record<string, unknown> = {}) {
  return {
    id: SKILL_ID,
    slug: "launch-qa",
    name: "Launch QA",
    kind: "skill",
    source_kind: "manual",
    latest_version_id: VERSION_V2,
    created_by: USER_ID,
    owner_team_id: TEAM_ID,
    status: "active",
    visibility: "private",
    ...overrides,
  };
}

describe("agent-message skill selection", () => {
  test("normalizes selected ids and one frozen snake_case placement", () => {
    expect(
      parseAgentMessageSkillSelection(
        {
          skill_ids: [SKILL_ID, SKILL_ID],
          skill_placements: [{ skill_id: SKILL_ID, version_id: VERSION_V1, insert_at: 4 }],
        },
        12,
      ),
    ).toEqual({
      skillIds: [SKILL_ID],
      skillPlacements: [{ skillId: SKILL_ID, versionId: VERSION_V1, insertAt: 4 }],
    });
  });

  test("rejects a placement for a skill absent from skill_ids", () => {
    expect(() =>
      parseAgentMessageSkillSelection(
        {
          skill_ids: [SKILL_ID],
          skill_placements: [{ skill_id: OTHER_SKILL_ID, insert_at: 0 }],
        },
        12,
      ),
    ).toThrow("skill_placements must reference selected skill_ids");
  });

  test("restores a readable frozen retry version after latest advances", async () => {
    const pool = poolWithRows([
      [skillRow()],
      [{ skill_id: SKILL_ID, version_id: VERSION_V1 }],
      [{ id: VERSION_V1, skill_id: SKILL_ID }],
    ]);

    const result = await resolvePromptSkills(pool as unknown as PgPool, {
      skillIds: [SKILL_ID],
      skillPlacements: [],
      frozenMessageId: MESSAGE_ID,
      teamId: TEAM_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
    });

    expect(result).toEqual([expect.objectContaining({ id: SKILL_ID, latest_version_id: VERSION_V1 })]);
    expect(pool.calls[1]?.params).toEqual([MESSAGE_ID, [SKILL_ID]]);
  });

  test("rejects an unreadable private skill", async () => {
    const pool = poolWithRows([[skillRow({ created_by: OTHER_SKILL_ID })]]);

    await expect(
      resolvePromptSkills(pool as unknown as PgPool, {
        skillIds: [SKILL_ID],
        skillPlacements: [],
        teamId: TEAM_ID,
        projectId: PROJECT_ID,
        userId: USER_ID,
      }),
    ).rejects.toThrow("selected skills must be enabled for this project");
  });

  test("accepts a user-scoped skill for its owner", async () => {
    const pool = poolWithRows([[skillRow()]]);
    await expect(
      resolvePromptSkills(pool as unknown as PgPool, {
        skillIds: [SKILL_ID],
        skillPlacements: [],
        teamId: TEAM_ID,
        projectId: PROJECT_ID,
        userId: USER_ID,
      }),
    ).resolves.toHaveLength(1);
    expect(pool.calls[0]?.sql).toContain("sb.scope_type = 'user' AND sb.scope_id = $4");
    expect(pool.calls[0]?.params).toEqual([[SKILL_ID], TEAM_ID, PROJECT_ID, USER_ID]);
  });

  test("accepts a readable prompt without a persistent binding", async () => {
    const pool = poolWithRows([[skillRow({ kind: "prompt", visibility: "public", created_by: OTHER_SKILL_ID })]]);
    await expect(
      resolvePromptSkills(pool as unknown as PgPool, {
        skillIds: [SKILL_ID],
        skillPlacements: [],
        teamId: TEAM_ID,
        projectId: PROJECT_ID,
        userId: USER_ID,
      }),
    ).resolves.toMatchObject([{ id: SKILL_ID, kind: "prompt" }]);
    expect(pool.calls[0]?.sql).toContain("s.kind = 'prompt'");
  });

  test("rejects a requested version owned by another skill", async () => {
    const pool = poolWithRows([[skillRow()], [{ id: VERSION_V1, skill_id: OTHER_SKILL_ID }]]);

    await expect(
      resolvePromptSkills(pool as unknown as PgPool, {
        skillIds: [SKILL_ID],
        skillPlacements: [{ skillId: SKILL_ID, versionId: VERSION_V1, insertAt: 0 }],
        teamId: TEAM_ID,
        projectId: PROJECT_ID,
        userId: USER_ID,
      }),
    ).rejects.toThrow("selected skill version must belong to the selected skill");
  });
});
