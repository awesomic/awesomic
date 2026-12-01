import { afterEach, describe, expect, test } from "bun:test";
import { _resetKeyCacheForTests, encryptSecret } from "@/lib/secret-crypto.ts";
import { _resetTeamSecretKeyCacheForTests, encryptTeamSecret } from "@/secrets/team-secrets.ts";
import { resolveFigmaToken } from "../figma-token-resolver.ts";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";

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

function configureKeys() {
  process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
  process.env.FIGMA_PAT_ENC_KEY = "1".repeat(64);
  _resetTeamSecretKeyCacheForTests();
  _resetKeyCacheForTests();
}

afterEach(() => {
  delete process.env.SOMIC_SECRET_ENC_KEY;
  delete process.env.FIGMA_PAT_ENC_KEY;
  _resetTeamSecretKeyCacheForTests();
  _resetKeyCacheForTests();
});

describe("resolveFigmaToken", () => {
  test("prefers a project-bound Figma Tool OAuth token", async () => {
    configureKeys();
    const pool = poolWithRows([
      [
        {
          installation_id: "44444444-4444-4444-8444-444444444444",
          secret_key: "FIGMA_MCP_ACCESS_TOKEN",
          ciphertext: encryptTeamSecret("tool-token"),
          created_by: USER_ID,
          settings: { figma_user_handle: "designer" },
        },
      ],
    ]);

    const token = await resolveFigmaToken(pool as never, {
      teamId: TEAM_ID,
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      getOAuthAccessToken: async () => "user-token",
    });

    expect(token).toEqual({
      token: "tool-token",
      authKind: "oauth",
      source: "tool_oauth",
      connectedByUserId: USER_ID,
      connectedByLabel: "@designer",
    });
    // The actor and project ride along so their team group can withhold the team's credential.
    expect(pool.calls[0]?.params).toEqual([
      TEAM_ID,
      USER_ID,
      PROJECT_ID,
      null,
      "figma",
      ["FIGMA_OAUTH_ACCESS_TOKEN", "FIGMA_MCP_ACCESS_TOKEN"],
    ]);
    expect(pool.calls[0]?.sql).toContain("ms.slug = $5");
    expect(pool.calls[0]?.sql).toContain("mb.scope_type = 'project'");
  });

  test("falls back to the actor OAuth token when no Figma Tool binding exists", async () => {
    configureKeys();
    const pool = poolWithRows([[]]);

    const token = await resolveFigmaToken(pool as never, {
      teamId: TEAM_ID,
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      getOAuthAccessToken: async () => "user-token",
    });

    expect(token).toEqual({
      token: "user-token",
      authKind: "oauth",
      source: "user_oauth",
      connectedByUserId: USER_ID,
    });
  });

  test("resolves no token when the team only has a stored PAT — team PATs are no longer a credential", async () => {
    configureKeys();
    // The second row set is what a `SELECT figma_pat_encrypted FROM teams`
    // lookup would have returned; the resolver must never ask for it.
    const pool = poolWithRows([[], [{ figma_pat_encrypted: encryptSecret("team-pat") }]]);

    const token = await resolveFigmaToken(pool as never, {
      teamId: TEAM_ID,
      projectId: PROJECT_ID,
      actorUserId: USER_ID,
      getOAuthAccessToken: async () => null,
    });

    expect(token).toBeNull();
    expect(pool.calls).toHaveLength(1);
    expect(pool.calls.some((call) => call.sql.includes("figma_pat_encrypted"))).toBe(false);
  });
});
