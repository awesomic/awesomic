import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { bindPromptSkillSnapshots } from "../prompt-skill-bindings.ts";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const SKILL_ID = "33333333-3333-4333-8333-333333333333";
const MESSAGE_ID = "44444444-4444-4444-8444-444444444444";
const VERSION_V2 = "55555555-5555-4555-8555-555555555555";

describe("bindPromptSkillSnapshots", () => {
  test("keeps the first non-null prompt version_id on conflict", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows: [] };
      },
    };

    await bindPromptSkillSnapshots(pool as unknown as PgPool, MESSAGE_ID, [
      { skillId: SKILL_ID, versionId: VERSION_V2, teamId: TEAM_ID, userId: USER_ID },
    ]);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("version_id = COALESCE(skill_bindings.version_id, EXCLUDED.version_id)");
    expect(calls[0]?.sql).not.toContain("version_id = EXCLUDED.version_id");
    expect(calls[0]?.sql).toContain("settings = EXCLUDED.settings");
    expect(calls[0]?.params).toEqual([SKILL_ID, VERSION_V2, TEAM_ID, MESSAGE_ID, USER_ID]);
  });
});
