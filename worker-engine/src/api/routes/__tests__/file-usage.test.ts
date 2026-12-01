/**
 * Route tests for GET /runs/:run_id/file-usage — happy + ACL/validation edges.
 */

import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { createFileUsageHandler } from "../file-usage.ts";

const TEAM = "11111111-1111-4111-8111-111111111111";
const OTHER_TEAM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER = "22222222-2222-4222-8222-222222222222";
const RUN = "33333333-3333-4333-8333-333333333333";
const FILE = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-05-03T12:00:00Z");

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

interface FakeQueryHandler {
  match: (sql: string) => boolean;
  rows: unknown[] | ((params: unknown[]) => unknown[]);
}

function makePool(handlers: FakeQueryHandler[]): PgPool {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      for (const h of handlers) {
        if (h.match(sql)) {
          return { rows: typeof h.rows === "function" ? h.rows(params) : h.rows };
        }
      }
      return { rows: [] };
    },
  } as unknown as PgPool;
}

const RUN_ACCESS = {
  match: (s: string) => s.includes("SELECT t.created_by, t.team_id") && s.includes("JOIN tasks"),
  rows: [{ created_by: null, team_id: TEAM }],
} satisfies FakeQueryHandler;

const RUN_EXISTS = {
  match: (s: string) => s.includes("SELECT id FROM runs WHERE id = $1"),
  rows: [{ id: RUN }],
} satisfies FakeQueryHandler;

describe("createFileUsageHandler", () => {
  test("returns project file usage rows for a run the caller can access through team membership", async () => {
    const pool = makePool([
      RUN_EXISTS,
      RUN_ACCESS,
      {
        match: (s) => s.includes("FROM project_file_usage pfu") && s.includes("JOIN project_files pf"),
        rows: (params) => {
          expect(params).toEqual([RUN]);
          return [
            {
              file_id: FILE,
              file_name: "brand-logo.svg",
              usage_type: "reused_asset",
              phase: "ui_design",
              role: "ui_designer",
              recorded_at: NOW,
            },
          ];
        },
      },
    ]);
    const handler = createFileUsageHandler(pool);

    const res = await handler(new Request(`http://localhost/runs/${RUN}/file-usage`), RUN, ctx());

    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{
      file_id: string;
      file_name: string;
      usage_type: string;
      phase: string;
      role: string;
      recorded_at: string;
    }>;
    expect(body).toEqual([
      {
        file_id: FILE,
        file_name: "brand-logo.svg",
        usage_type: "reused_asset",
        phase: "ui_design",
        role: "ui_designer",
        recorded_at: "2026-05-03T12:00:00.000Z",
      },
    ]);
  });

  test("rejects malformed run_id before querying", async () => {
    const handler = createFileUsageHandler(makePool([]));
    await expect(handler(new Request("http://localhost/runs/nope/file-usage"), "nope", ctx())).rejects.toThrow(
      /run_id/,
    );
  });

  test("rejects callers outside the run task team", async () => {
    const pool = makePool([RUN_EXISTS, RUN_ACCESS]);
    const handler = createFileUsageHandler(pool);

    await expect(handler(new Request(`http://localhost/runs/${RUN}/file-usage`), RUN, ctx(OTHER_TEAM))).rejects.toThrow(
      /access/,
    );
  });

  test("rejects a teammate who has no role on the run's private project", async () => {
    const PROJECT = "55555555-5555-4555-8555-555555555555";
    const pool = makePool([
      RUN_EXISTS,
      {
        match: (s) => s.includes("SELECT t.created_by, t.team_id") && s.includes("JOIN tasks"),
        rows: [{ created_by: "66666666-6666-4666-8666-666666666666", team_id: TEAM, project_id: PROJECT }],
      },
      {
        match: (s) => s.includes("FROM projects"),
        rows: [{ team_id: TEAM, status: "active", visibility: "private", default_access: "edit", created_by: null }],
      },
    ]);
    const handler = createFileUsageHandler(pool);

    await expect(handler(new Request(`http://localhost/runs/${RUN}/file-usage`), RUN, ctx())).rejects.toThrow(/access/);
  });

  test("returns 404 for a missing run instead of an empty usage list", async () => {
    const handler = createFileUsageHandler(makePool([{ match: (s) => s.includes("SELECT id FROM runs"), rows: [] }]));

    await expect(handler(new Request(`http://localhost/runs/${RUN}/file-usage`), RUN, ctx())).rejects.toThrow(
      /not found/i,
    );
  });
});
