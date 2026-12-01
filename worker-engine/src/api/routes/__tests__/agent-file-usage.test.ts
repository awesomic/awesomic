/**
 * Route tests for GET /agent/tasks/:task_id/file-usage.
 */

import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { createAgentFileUsageHandler } from "../agent-file-usage.ts";

const TEAM = "11111111-1111-4111-8111-111111111111";
const OTHER_TEAM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER = "22222222-2222-4222-8222-222222222222";
const TASK = "33333333-3333-4333-8333-333333333333";
const SESSION = "55555555-5555-4555-8555-555555555555";
const FILE = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-05-03T12:00:00Z");

interface FakeQueryHandler {
  match: (sql: string) => boolean;
  rows: unknown[] | ((params: unknown[]) => unknown[]);
}

function ctx(teamId: string | null = TEAM): AuthContext {
  return {
    userId: USER,
    email: "u@example.com",
    name: "u",
    userRole: "user",
    sessionToken: "token",
    teamId,
    teamName: "T",
    teamRole: "member",
  };
}

function makePool(handlers: FakeQueryHandler[]): PgPool {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      for (const h of handlers) {
        if (h.match(sql)) return { rows: typeof h.rows === "function" ? h.rows(params) : h.rows };
      }
      return { rows: [] };
    },
  } as unknown as PgPool;
}

const TASK_ACCESS = {
  match: (s: string) =>
    s.includes("SELECT created_by, team_id, project_id, kind, parent_task_id FROM tasks WHERE id = $1"),
  rows: [{ created_by: null, team_id: TEAM }],
} satisfies FakeQueryHandler;

describe("createAgentFileUsageHandler", () => {
  test("returns task-scoped file usage rows for an accessible task", async () => {
    const pool = makePool([
      TASK_ACCESS,
      {
        match: (s) => s.includes("FROM agent_file_usage afu") && s.includes("JOIN project_files pf"),
        rows: (params) => {
          expect(params).toEqual([TASK, null]);
          return [
            {
              task_id: TASK,
              session_id: null,
              source_run_id: null,
              source_usage_id: null,
              file_id: FILE,
              file_name: "brand-logo.svg",
              path: "references/brand-logo.svg",
              usage_type: "reference_only",
              phase: "workspace_seed",
              role: "agent",
              recorded_at: NOW,
            },
          ];
        },
      },
    ]);
    const handler = createAgentFileUsageHandler(pool);

    const res = await handler(new Request(`http://localhost/agent/tasks/${TASK}/file-usage`), ctx());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      {
        task_id: TASK,
        session_id: null,
        source_run_id: null,
        source_usage_id: null,
        file_id: FILE,
        file_name: "brand-logo.svg",
        path: "references/brand-logo.svg",
        usage_type: "reference_only",
        phase: "workspace_seed",
        role: "agent",
        recorded_at: "2026-05-03T12:00:00.000Z",
      },
    ]);
  });

  test("validates task_id before querying", async () => {
    const handler = createAgentFileUsageHandler(makePool([]));
    await expect(handler(new Request("http://localhost/agent/tasks/nope/file-usage"), ctx())).rejects.toThrow(
      /task_id/,
    );
  });

  test("rejects callers outside the task team", async () => {
    const handler = createAgentFileUsageHandler(makePool([TASK_ACCESS]));
    await expect(
      handler(new Request(`http://localhost/agent/tasks/${TASK}/file-usage`), ctx(OTHER_TEAM)),
    ).rejects.toThrow(/access/);
  });

  test("rejects a session_id from another task", async () => {
    const handler = createAgentFileUsageHandler(
      makePool([
        TASK_ACCESS,
        {
          match: (s) => s.includes("SELECT task_id FROM agent_sessions WHERE id = $1"),
          rows: [{ task_id: "99999999-9999-4999-8999-999999999999" }],
        },
      ]),
    );

    await expect(
      handler(new Request(`http://localhost/agent/tasks/${TASK}/file-usage?session_id=${SESSION}`), ctx()),
    ).rejects.toThrow(/session_id/);
  });
});
