import { describe, expect, test } from "bun:test";
import {
  createProjectTransferService,
  normalizeTransferProjectInput,
  TRANSFER_MAX_EXTERNAL_BYTES,
  TRANSFER_MAX_MEMORY_SAVES,
  TRANSFER_MAX_PROJECTS,
  transferMemorySourceKey,
} from "../project-transfer-service.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const TEAM = "22222222-2222-4222-8222-222222222222";
const MESSAGE = "44444444-4444-4444-8444-444444444444";
const ACTION = "55555555-5555-4555-8555-555555555555";

function projectPool(existing: { id: string; name: string; description: string | null } | null = null) {
  const calls: string[] = [];
  const client = {
    async query(sql: string) {
      calls.push(sql);
      if (
        [
          "BEGIN",
          "COMMIT",
          "ROLLBACK",
          "SAVEPOINT transfer_project_slug",
          "RELEASE SAVEPOINT transfer_project_slug",
        ].includes(sql)
      ) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("FROM memory_transfer_actions a")) {
        return {
          rows: [
            {
              id: ACTION,
              user_id: USER,
              team_id: TEAM,
              source_message_id: MESSAGE,
              source_message_key: MESSAGE,
              projects_authorized: true,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM project_creation_provenance provenance")) {
        return { rows: existing ? [existing] : [], rowCount: existing ? 1 : 0 };
      }
      if (sql.includes("COUNT(*)::text AS count")) return { rows: [{ count: "0" }], rowCount: 1 };
      if (sql.includes("INSERT INTO projects (")) {
        return {
          rows: [{ id: "66666666-6666-4666-8666-666666666666", name: "Client portal", description: null }],
          rowCount: 1,
        };
      }
      if (sql.includes("INSERT INTO project_creation_provenance")) return { rows: [], rowCount: 1 };
      if (sql.includes("INSERT INTO project_workspace_rollout_state")) {
        return {
          rows: [
            {
              project_id: "66666666-6666-4666-8666-666666666666",
              operation_id: "77777777-7777-4777-8777-777777777777",
              cohort_key: "native",
              origin: "native_project",
              state: "applied",
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("INSERT INTO project_workspace_rollout_events")) return { rows: [], rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    },
    release() {},
  };
  return { calls, pool: { connect: async () => client } as never };
}

describe("project transfer service", () => {
  test("normalizes bounded names, purposes, and stable source keys", () => {
    expect(
      normalizeTransferProjectInput({
        name: "  Client\r\n portal  ",
        purpose: " Rebuild\tcheckout ",
        sourceKey: " Client Portal / 2026 ",
      }),
    ).toEqual({
      name: "Client portal",
      purpose: "Rebuild checkout",
      sourceKey: "client-portal-2026",
    });
    expect(TRANSFER_MAX_PROJECTS).toBe(10);
    expect(TRANSFER_MAX_MEMORY_SAVES).toBe(20);
    expect(TRANSFER_MAX_EXTERNAL_BYTES).toBe(200_000);
    expect(transferMemorySourceKey(ACTION, "same content")).toBe(transferMemorySourceKey(ACTION, "same content"));
    expect(transferMemorySourceKey(ACTION, "same content")).not.toBe(
      transferMemorySourceKey("66666666-6666-4666-8666-666666666666", "same content"),
    );
  });

  test("rejects empty and oversized values", () => {
    expect(() => normalizeTransferProjectInput({ name: " ", sourceKey: "one" })).toThrow(
      "transfer_project_name_invalid",
    );
    expect(() => normalizeTransferProjectInput({ name: "One", purpose: "x".repeat(1001), sourceKey: "one" })).toThrow(
      "transfer_project_purpose_too_large",
    );
    expect(() => normalizeTransferProjectInput({ name: "One", sourceKey: "***" })).toThrow(
      "transfer_project_source_key_invalid",
    );
  });

  test("creates a private additive project and records provenance", async () => {
    const { calls, pool } = projectPool();
    const result = await createProjectTransferService(pool).createProject({
      transferActionId: ACTION,
      userId: USER,
      teamId: TEAM,
      sourceMessageKey: MESSAGE,
      name: "Client portal",
      sourceKey: "client-portal",
    });
    expect(result).toMatchObject({ created: true, project: { name: "Client portal" } });
    expect(calls.find((sql) => sql.includes("INSERT INTO projects ("))).toContain("'private', 'view'");
    expect(calls.some((sql) => /UPDATE projects|DELETE FROM projects|project_collaborators/.test(sql))).toBe(false);
  });

  test("returns the existing project without creating or reseeding", async () => {
    const existing = { id: "88888888-8888-4888-8888-888888888888", name: "Existing", description: null };
    const { calls, pool } = projectPool(existing);
    const result = await createProjectTransferService(pool).createProject({
      transferActionId: ACTION,
      userId: USER,
      teamId: TEAM,
      sourceMessageKey: MESSAGE,
      name: "Ignored retry name",
      sourceKey: "client-portal",
    });
    expect(result).toEqual({ project: existing, created: false });
    expect(calls.some((sql) => sql.includes("INSERT INTO projects ("))).toBe(false);
    expect(calls.some((sql) => sql.includes("INSERT INTO project_workspace_rollout_state"))).toBe(false);
  });
});
