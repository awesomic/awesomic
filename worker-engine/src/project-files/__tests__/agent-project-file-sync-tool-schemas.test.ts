import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import { listAvailableProjectsForAgent, type ProjectFileSyncScope } from "../agent-project-file-sync.ts";
import {
  LIST_AVAILABLE_PROJECTS_TOOL_SCHEMA,
  LIST_PROJECT_FILES_TOOL_SCHEMA,
  MAX_FILES_LIMIT,
  MAX_PROJECTS_LIMIT,
} from "../agent-project-file-sync-tool-schemas.ts";

const projects = z.object(LIST_AVAILABLE_PROJECTS_TOOL_SCHEMA);
const files = z.object(LIST_PROJECT_FILES_TOOL_SCHEMA);
const sourceProjectId = "71b35894-8c5a-4d2a-9bbf-048cadfe15d2";

describe("project-file listing tool inputs", () => {
  test("accepts the over-cap limit and empty search agents send in Production", () => {
    // Exact Production arguments that were refused with "Too big: expected number to be <=20 at limit"
    // and "Too small: expected string to have >=1 characters at query".
    expect(projects.safeParse({ limit: 100, query: "Olena Konoval" }).success).toBe(true);
    expect(files.safeParse({ limit: 100, query: "", source_project_id: sourceProjectId }).success).toBe(true);
    expect(files.safeParse({ source_project_id: sourceProjectId, kind: "" }).success).toBe(true);
  });

  test("still refuses arguments the listing cannot use", () => {
    expect(projects.safeParse({ limit: "100" }).success).toBe(false);
    expect(projects.safeParse({ limit: 2.5 }).success).toBe(false);
    expect(projects.safeParse({ query: "x".repeat(201) }).success).toBe(false);
    expect(files.safeParse({ query: "logo" }).success).toBe(false);
    expect(files.safeParse({ source_project_id: "not-a-uuid" }).success).toBe(false);
  });

  test("states the result cap in words, since Codex drops `maximum` from the schema it shows", () => {
    const advertised = z.toJSONSchema(projects, { io: "input" }) as {
      properties: Record<string, { maximum?: number; description?: string }>;
    };
    // `.int()` alone emits the safe-integer ceiling; no cap an agent can hit is advertised.
    expect(advertised.properties.limit?.maximum).toBe(Number.MAX_SAFE_INTEGER);
    expect(LIST_AVAILABLE_PROJECTS_TOOL_SCHEMA.limit.description).toContain(`at most ${MAX_PROJECTS_LIMIT}`);
    expect(LIST_PROJECT_FILES_TOOL_SCHEMA.limit.description).toContain(`at most ${MAX_FILES_LIMIT}`);
    expect(LIST_PROJECT_FILES_TOOL_SCHEMA.query.description).toContain("empty means no filter");
  });

  test("the listing clamps an over-cap limit and ignores an empty search", async () => {
    const calls: { sql: string; params: unknown[] }[] = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [] };
      },
    } as never;
    const scope = {
      teamId: "11111111-1111-4111-8111-111111111111",
      actorUserId: "22222222-2222-4222-8222-222222222222",
      projectId: "33333333-3333-4333-8333-333333333333",
    } as ProjectFileSyncScope;

    await listAvailableProjectsForAgent(pool, scope, { limit: 100, query: "" });
    await listAvailableProjectsForAgent(pool, scope, { limit: 5, query: "brand" });

    const [overCap, withinCap] = calls;
    // The SQL over-fetches 3x the clamped limit to leave room for access filtering.
    expect(overCap?.params.at(-1)).toBe(MAX_PROJECTS_LIMIT * 3);
    expect(overCap?.sql).not.toContain("LIKE");
    expect(withinCap?.params.at(-1)).toBe(15);
    expect(withinCap?.sql).toContain("LIKE");
  });
});
