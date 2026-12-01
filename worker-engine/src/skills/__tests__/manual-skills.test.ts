import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import {
  createManualSkill,
  manualSkillDigest,
  manualSkillManifest,
  manualSkillManifestFromFiles,
  updateManualSkill,
} from "../manual-skills.ts";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const TASK_ID = "33333333-3333-4333-8333-333333333333";

function fakePool() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes("INSERT INTO skills")) return { rows: [{ id: "skill-id" }] };
      if (sql.includes("INSERT INTO skill_versions")) return { rows: [{ id: "version-id" }] };
      if (sql.includes("INSERT INTO skill_bindings")) return { rows: [{ id: "binding-id" }] };
      return { rows: [] };
    },
    release: () => undefined,
  };
  return {
    calls,
    connect: async () => client,
  };
}

describe("manualSkillManifestFromFiles", () => {
  test("builds a multi-file manifest sorted by path with byte sizes", () => {
    const manifest = manualSkillManifestFromFiles([
      { path: "template/src/Root.tsx", content: "root" },
      { path: "SKILL.md", content: "# Skill" },
      { path: "render.ts", content: "export const x = 1;" },
    ]);

    expect(manifest.entrypoint).toBe("SKILL.md");
    expect(manifest.files.map((f) => f.path)).toEqual(["render.ts", "SKILL.md", "template/src/Root.tsx"]);
    expect(manifest.files.find((f) => f.path === "SKILL.md")?.size_bytes).toBe(Buffer.byteLength("# Skill"));
    expect(manifest.files.find((f) => f.path === "render.ts")?.content).toBe("export const x = 1;");
  });

  test("measures byte length, not character length, for multibyte content", () => {
    const manifest = manualSkillManifestFromFiles([{ path: "SKILL.md", content: "café ☕" }]);
    expect(manifest.files[0]?.size_bytes).toBe(Buffer.byteLength("café ☕"));
  });
});

describe("createManualSkill", () => {
  test("creates a manual skill, first version, and optional chat binding in one transaction", async () => {
    const pool = fakePool();

    const result = await createManualSkill(pool as unknown as PgPool, {
      name: "Launch QA",
      description: "Checklist for launch reviews",
      content: "# Launch QA\n\nReview every launch.",
      visibility: "private",
      category: "Quality",
      tags: ["qa", "launch"],
      teamId: TEAM_ID,
      userId: USER_ID,
      bindScope: { type: "task", id: TASK_ID },
    });

    expect(result).toMatchObject({
      skillId: "skill-id",
      versionId: "version-id",
      bindingId: "binding-id",
    });
    expect(result.slug).toMatch(/^launch-qa-[a-f0-9]{8}$/);
    expect(pool.calls.map((call) => call.sql)).toEqual(
      expect.arrayContaining([
        "BEGIN",
        expect.stringContaining("INSERT INTO skills"),
        expect.stringContaining("INSERT INTO skill_versions"),
        expect.stringContaining("UPDATE skills SET latest_version_id"),
        expect.stringContaining("INSERT INTO skill_bindings"),
        "COMMIT",
      ]),
    );
    const bindingCall = pool.calls.find((call) => call.sql.includes("INSERT INTO skill_bindings"));
    expect(bindingCall?.params).toEqual([
      "skill-id",
      "version-id",
      TEAM_ID,
      "task",
      TASK_ID,
      JSON.stringify({ mode: "pinned" }),
      USER_ID,
    ]);
  });

  test("rolls back when version creation fails", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      connect: async () => ({
        query: async (sql: string, params: unknown[] = []) => {
          calls.push({ sql, params });
          if (sql.includes("INSERT INTO skills")) return { rows: [{ id: "skill-id" }] };
          if (sql.includes("INSERT INTO skill_versions")) return { rows: [] };
          return { rows: [] };
        },
        release: () => undefined,
      }),
    };

    await expect(
      createManualSkill(pool as unknown as PgPool, {
        name: "Launch QA",
        description: "Checklist for launch reviews",
        content: "# Launch QA",
        visibility: "private",
        category: "Quality",
        tags: [],
        teamId: TEAM_ID,
        userId: USER_ID,
      }),
    ).rejects.toThrow("Failed to create skill version");
    expect(calls.at(-1)?.sql).toBe("ROLLBACK");
  });
});

describe("updateManualSkill freeze", () => {
  test("advances version_id only on managed team/project/task scopes", async () => {
    const pool = fakePool();

    await updateManualSkill(pool as unknown as PgPool, {
      skillId: "skill-id",
      name: "Launch QA",
      description: "Checklist",
      content: "# Launch QA v2",
      visibility: "private",
      category: "Quality",
      tags: [],
      teamId: TEAM_ID,
      userId: USER_ID,
    });

    const updateBindingsCall = pool.calls.find((call) => call.sql.includes("UPDATE skill_bindings"));
    expect(updateBindingsCall?.sql).toContain("scope_type IN ('team', 'project', 'task', 'user')");
    expect(updateBindingsCall?.sql).not.toContain("prompt");
    expect(updateBindingsCall?.params).toEqual(["version-id", "skill-id", TEAM_ID]);
  });
});

describe("content_digest parity across create and update", () => {
  const CONTENT = "# Launch QA\n\nReview every launch.";

  function versionInsertDigest(calls: Array<{ sql: string; params: unknown[] }>, digestIndex: number): unknown {
    return calls.find((call) => call.sql.includes("INSERT INTO skill_versions"))?.params[digestIndex];
  }

  test("create and update hash identical single-file content to the same digest so re-saving dedupes", async () => {
    const createPool = fakePool();
    await createManualSkill(createPool as unknown as PgPool, {
      name: "Launch QA",
      description: "Checklist",
      content: CONTENT,
      visibility: "private",
      category: "Quality",
      tags: [],
      teamId: TEAM_ID,
      userId: USER_ID,
    });

    const updatePool = fakePool();
    await updateManualSkill(updatePool as unknown as PgPool, {
      skillId: "skill-id",
      name: "Launch QA",
      description: "Checklist",
      content: CONTENT,
      visibility: "private",
      category: "Quality",
      tags: [],
      teamId: TEAM_ID,
      userId: USER_ID,
    });

    // create version insert: [skillId, contentDigest, ...]; update version insert: [skillId, label, contentDigest, ...]
    const createDigest = versionInsertDigest(createPool.calls, 1);
    const updateDigest = versionInsertDigest(updatePool.calls, 2);
    expect(createDigest).toBe(manualSkillDigest(manualSkillManifest(CONTENT)));
    expect(updateDigest).toBe(createDigest);
  });
});
