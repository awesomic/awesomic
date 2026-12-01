import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { validate } from "../agent-message.ts";
import { parseAppIds, resolvePromptApps } from "../agent-message-apps.ts";

const APP_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_APP_ID = "22222222-2222-4222-8222-222222222222";
const TEAM_ID = "33333333-3333-4333-8333-333333333333";
const TASK_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";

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

function appRow(overrides: Record<string, unknown> = {}) {
  return { installation_id: APP_ID, slug: "github-prs", display_name: "GitHub PRs", ...overrides };
}

describe("parseAppIds", () => {
  test("accepts an absent field and an empty array", () => {
    expect(parseAppIds(undefined)).toEqual([]);
    expect(parseAppIds(null)).toEqual([]);
    expect(parseAppIds([])).toEqual([]);
  });

  test("keeps first-seen order and drops duplicates", () => {
    expect(parseAppIds([OTHER_APP_ID, APP_ID, OTHER_APP_ID])).toEqual([OTHER_APP_ID, APP_ID]);
  });

  test("rejects a non-array", () => {
    expect(() => parseAppIds("nope")).toThrow("app_ids must be an array");
  });

  test("rejects more than ten selected apps", () => {
    const ids = Array.from({ length: 11 }, (_, index) => `1111111${index % 10}-1111-4111-8111-111111111111`);
    expect(() => parseAppIds(ids)).toThrow("too many apps selected (max 10)");
  });

  test("rejects a non-uuid entry", () => {
    expect(() => parseAppIds([APP_ID, "github-prs"])).toThrow("app_ids must contain valid UUIDs");
  });
});

describe("resolvePromptApps", () => {
  test("returns no apps without a query when nothing was picked", async () => {
    const pool = poolWithRows([]);
    await expect(
      resolvePromptApps(pool as unknown as PgPool, { appIds: [], taskId: TASK_ID, teamId: TEAM_ID, userId: USER_ID }),
    ).resolves.toEqual([]);
    expect(pool.calls).toHaveLength(0);
  });

  test("rejects picked apps outside a team chat", async () => {
    const pool = poolWithRows([]);
    await expect(
      resolvePromptApps(pool as unknown as PgPool, {
        appIds: [APP_ID],
        taskId: TASK_ID,
        teamId: null,
        userId: USER_ID,
      }),
    ).rejects.toThrow("apps can only be used in team chats");
  });

  test("maps resolved rows to camelCase payloads in request order", async () => {
    const pool = poolWithRows([
      [appRow({ installation_id: OTHER_APP_ID, slug: "linear", display_name: "Linear" }), appRow()],
    ]);
    await expect(
      resolvePromptApps(pool as unknown as PgPool, {
        appIds: [APP_ID, OTHER_APP_ID],
        taskId: TASK_ID,
        teamId: TEAM_ID,
        userId: USER_ID,
      }),
    ).resolves.toEqual([
      { installationId: APP_ID, slug: "github-prs", displayName: "GitHub PRs" },
      { installationId: OTHER_APP_ID, slug: "linear", displayName: "Linear" },
    ]);
  });

  test("names the exact id that no longer resolves", async () => {
    const pool = poolWithRows([[appRow()]]);
    await expect(
      resolvePromptApps(pool as unknown as PgPool, {
        appIds: [APP_ID, OTHER_APP_ID],
        taskId: TASK_ID,
        teamId: TEAM_ID,
        userId: USER_ID,
      }),
    ).rejects.toThrow("App no longer available");

    const pool2 = poolWithRows([[appRow()]]);
    const error: unknown = await resolvePromptApps(pool2 as unknown as PgPool, {
      appIds: [APP_ID, OTHER_APP_ID],
      taskId: TASK_ID,
      teamId: TEAM_ID,
      userId: USER_ID,
    }).then(
      () => null,
      (err: unknown) => err,
    );
    expect((error as { fields?: Record<string, string> }).fields).toEqual({ app_ids: OTHER_APP_ID });
  });

  test("scopes the existence query to the task's four binding scopes", async () => {
    const pool = poolWithRows([[appRow()]]);
    await resolvePromptApps(pool as unknown as PgPool, {
      appIds: [APP_ID],
      taskId: TASK_ID,
      teamId: TEAM_ID,
      userId: USER_ID,
    });
    const [call] = pool.calls;
    expect(call?.params).toEqual([[APP_ID], TASK_ID, TEAM_ID, USER_ID]);
    const sql = call?.sql ?? "";
    expect(sql).toContain("mb.scope_type = 'team' AND mb.scope_id IS NULL");
    expect(sql).toContain("mb.scope_type = 'project' AND mb.scope_id = t.project_id");
    expect(sql).toContain("mb.scope_type = 'task' AND mb.scope_id = t.id");
    expect(sql).toContain("mb.scope_type = 'user' AND mb.scope_id = $4");
    expect(sql).toContain("mb.enabled = TRUE");
    expect(sql).not.toContain("ciphertext");
  });
});

describe("POST /agent/message body admission", () => {
  test("carries deduped app_ids onto the validated turn input", () => {
    expect(
      validate({ task_id: TASK_ID, content: "use the app", app_ids: [APP_ID, APP_ID, OTHER_APP_ID] }).appIds,
    ).toEqual([APP_ID, OTHER_APP_ID]);
  });

  test("leaves appIds empty when the field is absent", () => {
    expect(validate({ task_id: TASK_ID, content: "plain turn" }).appIds).toEqual([]);
  });

  test("rejects a malformed app id before any DB work", () => {
    expect(() => validate({ task_id: TASK_ID, content: "bad", app_ids: ["github-prs"] })).toThrow(
      "app_ids must contain valid UUIDs",
    );
  });
});
