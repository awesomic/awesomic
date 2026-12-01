import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { ValidationError } from "@/shared/index.ts";
import { createAuthHandlers } from "../auth.ts";
import { USER_PAYLOAD_SQL_COLUMNS } from "../user-payload.ts";

const USER_ID = "22222222-2222-4222-8222-222222222222";
const STORED_TOGGLES = {
  providers: { claude: false },
  models: { "gpt-5.5": false },
};

function authContext(): AuthContext {
  return {
    userId: USER_ID,
    email: "u@example.com",
    name: "u",
    userRole: "user",
    sessionToken: "token",
    teamId: null,
    teamName: null,
    teamRole: null,
  };
}

function userRow(agentModelToggles: unknown = STORED_TOGGLES) {
  return {
    id: USER_ID,
    email: "u@example.com",
    name: "u",
    role: "user",
    avatar_url: null,
    profile_public: true,
    agent_model_toggles: agentModelToggles,
  };
}

function makePool(rowsForSql: (sql: string, params: unknown[]) => unknown[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    return { rows: rowsForSql(sql, params) };
  };
  return { pool: { query } as unknown as PgPool, calls };
}

function patchRequest(body: unknown): Request {
  return new Request("http://x/auth/me", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("/auth/me — agent_model_toggles", () => {
  test("GET returns the validated sparse wire field", async () => {
    const { pool, calls } = makePool((sql) => (sql.includes("FROM users WHERE id") ? [userRow()] : []));
    const response = await createAuthHandlers(pool).handleGetMe(new Request("http://x/auth/me"), authContext());
    const body = (await response.json()) as { user: { agentModelToggles: unknown } };

    expect(body.user.agentModelToggles).toEqual(STORED_TOGGLES);
    expect(calls[0]?.sql).toContain("agent_model_toggles");
  });

  test("PATCH validates and persists the snake_case wire field", async () => {
    const next = { providers: { codex: false }, models: { "claude-sonnet-5": false } };
    const { pool, calls } = makePool((sql) => (sql.includes("UPDATE users SET") ? [userRow(next)] : []));
    const response = await createAuthHandlers(pool).handleUpdateMe(
      patchRequest({ agent_model_toggles: next }),
      authContext(),
    );
    const body = (await response.json()) as { user: { agentModelToggles: unknown } };

    expect(body.user.agentModelToggles).toEqual(next);
    const update = calls.find((call) => call.sql.includes("UPDATE users SET"));
    expect(update?.sql).toContain("agent_model_toggles = $");
    expect(update?.sql).toContain(`RETURNING ${USER_PAYLOAD_SQL_COLUMNS}`);
    expect(update?.params).toContainEqual(next);
  });

  test("PATCH rejects unknown ids and non-boolean values before querying", async () => {
    const { pool, calls } = makePool(() => []);
    await expect(
      createAuthHandlers(pool).handleUpdateMe(
        patchRequest({ agent_model_toggles: { providers: { gemini: false }, models: {} } }),
        authContext(),
      ),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      createAuthHandlers(pool).handleUpdateMe(
        patchRequest({ agent_model_toggles: { providers: {}, models: { "gpt-5.5": "off" } } }),
        authContext(),
      ),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
  });

  test("empty PATCH preserves and returns the stored preference", async () => {
    const { pool, calls } = makePool((sql) => (sql.includes("FROM users WHERE id") ? [userRow()] : []));
    const response = await createAuthHandlers(pool).handleUpdateMe(patchRequest({}), authContext());
    const body = (await response.json()) as { user: { agentModelToggles: unknown } };

    expect(body.user.agentModelToggles).toEqual(STORED_TOGGLES);
    expect(calls.some((call) => call.sql.includes("UPDATE users SET"))).toBe(false);
  });
});
