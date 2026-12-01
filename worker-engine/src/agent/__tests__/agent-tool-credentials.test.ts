import { afterEach, describe, expect, test } from "bun:test";
import { _resetTeamSecretKeyCacheForTests, encryptTeamSecret } from "@/secrets/team-secrets.ts";
import { resolveAgentToolCredential } from "../agent-tool-credentials.ts";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const TASK_ID = "33333333-3333-4333-8333-333333333333";
const USER_ID = "44444444-4444-4444-8444-444444444444";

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

function configureKey() {
  process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
  _resetTeamSecretKeyCacheForTests();
}

afterEach(() => {
  delete process.env.SOMIC_SECRET_ENC_KEY;
  _resetTeamSecretKeyCacheForTests();
});

describe("resolveAgentToolCredential", () => {
  test("resolves a scoped connected Agent Tool secret", async () => {
    configureKey();
    const pool = poolWithRows([
      [
        {
          installation_id: "55555555-5555-4555-8555-555555555555",
          secret_key: "ACCESS_TOKEN",
          ciphertext: encryptTeamSecret("tool-token"),
          created_by: USER_ID,
          settings: { connected_by_label: "@designer" },
          source_scope: "project",
        },
      ],
    ]);

    const credential = await resolveAgentToolCredential(pool as never, {
      teamId: TEAM_ID,
      projectId: PROJECT_ID,
      taskId: TASK_ID,
      slug: "figma",
      secretKeys: ["ACCESS_TOKEN", "API_KEY"],
    });

    expect(credential).toEqual({
      secret: "tool-token",
      secretKey: "ACCESS_TOKEN",
      installationId: "55555555-5555-4555-8555-555555555555",
      createdBy: USER_ID,
      settings: { connected_by_label: "@designer" },
      sourceScope: "project",
    });
    // No person named: the chat's creator's team group decides whether the team's credential applies.
    expect(pool.calls[0]?.params).toEqual([TEAM_ID, null, PROJECT_ID, TASK_ID, "figma", ["ACCESS_TOKEN", "API_KEY"]]);
    expect(pool.calls[0]?.sql).toContain("ms.slug = $5");
    expect(pool.calls[0]?.sql).toContain("s.secret_key = ANY($6::text[])");
  });

  test("returns null when no connected Agent Tool secret exists", async () => {
    configureKey();
    const pool = poolWithRows([[]]);

    await expect(
      resolveAgentToolCredential(pool as never, {
        teamId: TEAM_ID,
        slug: "figma",
        secretKeys: ["ACCESS_TOKEN"],
      }),
    ).resolves.toBeNull();
  });
});
