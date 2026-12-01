import { describe, expect, test } from "bun:test";
import type { AgentSession } from "@/agent/session.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  createSkillHandlers,
  SKILL_TOOL_CAPABILITY_CLASS,
  SOMIC_SKILL_MCP_SERVER,
  SOMIC_SKILL_TOOL_NAMES,
} from "../skill-tool.ts";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const TASK_ID = "33333333-3333-4333-8333-333333333333";
const PROJECT_ID = "44444444-4444-4444-8444-444444444444";

function fakeSession(): AgentSession {
  return { id: "sess1", task_id: TASK_ID } as unknown as AgentSession;
}

function fakePool() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  let skillRows: unknown[] = [
    {
      id: "skill-id",
      slug: "launch-qa-12345678",
      name: "Launch QA",
      description: "Checklist for launch reviews",
      long_description: null,
      visibility: "private",
      category: "Quality",
      tags: ["qa", "launch"],
      source_kind: "manual",
      created_by: USER_ID,
      status: "active",
      owner_team_id: TEAM_ID,
      latest_version_id: "version-id",
      latest_version_label: "v1",
    },
  ];
  let versionRows: unknown[] = [];
  let versionSkillId = "skill-id";
  let actorUserId = USER_ID;
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes("SELECT id::text") && sql.includes("FROM skill_versions")) return { rows: [] };
      if (sql.includes("SELECT COUNT(*) AS count")) return { rows: [{ count: "1" }] };
      if (sql.includes("INSERT INTO skills")) return { rows: [{ id: "skill-id" }] };
      if (sql.includes("INSERT INTO skill_versions")) return { rows: [{ id: "version-id" }] };
      if (sql.includes("INSERT INTO skill_bindings")) return { rows: [{ id: "binding-id" }] };
      return { rows: [] };
    },
    release: () => undefined,
  };
  return {
    calls,
    setSkillRow: (next: Record<string, unknown>) => {
      const current = skillRows[0];
      skillRows = [{ ...(typeof current === "object" && current ? current : {}), ...next }];
    },
    setSkillRows: (rows: unknown[]) => {
      skillRows = rows;
    },
    setVersionRows: (rows: unknown[]) => {
      versionRows = rows;
    },
    setVersionSkillId: (skillId: string) => {
      versionSkillId = skillId;
    },
    setActorUserId: (userId: string) => {
      actorUserId = userId;
    },
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes("FROM skill_versions")) {
        if (sql.includes("skill_id = $2") && params[1] !== versionSkillId) return { rows: [] };
        return { rows: versionRows };
      }
      if (sql.includes("FROM skills")) return { rows: skillRows };
      return { rows: [{ team_id: TEAM_ID, actor_user_id: actorUserId, project_id: PROJECT_ID }] };
    },
    connect: async () => client,
  };
}

describe("skill tool — names + capability classes", () => {
  test("exposes skill create/update/list/read tool names", () => {
    expect(SOMIC_SKILL_TOOL_NAMES).toEqual([
      "mcp__skills__skill_create",
      "mcp__skills__skill_update",
      "mcp__skills__skill_list",
      "mcp__skills__skill_read",
    ]);
    expect(SOMIC_SKILL_MCP_SERVER).toBe("skills");
    expect(SKILL_TOOL_CAPABILITY_CLASS.skill_create).toBe("skill");
    expect(SKILL_TOOL_CAPABILITY_CLASS.skill_update).toBe("skill");
    expect(SKILL_TOOL_CAPABILITY_CLASS.skill_list).toBe("skill");
    expect(SKILL_TOOL_CAPABILITY_CLASS.skill_read).toBe("skill");
  });
});

describe("skill tool — handlers", () => {
  test("create persists a manual skill and pins it to the current chat by default", async () => {
    const pool = fakePool();
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const res = await h.create({
      name: "Launch QA",
      description: "Checklist for launch reviews",
      skillMd: "# Launch QA\n\nReview every launch.",
      visibility: "private",
      category: "Quality",
      tags: ["qa", "launch"],
    });

    expect(res.content[0]?.text).toContain("Created skill");
    expect(res.content[0]?.text).toContain("pinned to this chat");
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

  test("update versions a manual skill and advances active bindings", async () => {
    const pool = fakePool();
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const res = await h.update({
      skillRef: "launch-qa-12345678",
      skillMd: "# Launch QA\n\nReview every launch and write a status report.",
      description: "Updated launch review checklist",
    });

    expect(res.content[0]?.text).toContain("Updated skill");
    expect(res.content[0]?.text).toContain("latest version");
    const selectCall = pool.calls.find((call) => call.sql.includes("FROM skills"));
    expect(selectCall?.params).toEqual([TEAM_ID, "launch-qa-12345678"]);
    const updateSkillCall = pool.calls.find((call) => call.sql.includes("UPDATE skills"));
    expect(updateSkillCall?.params).toEqual([
      "Launch QA",
      "Updated launch review checklist",
      null,
      "private",
      "Quality",
      ["qa", "launch"],
      "version-id",
      "skill-id",
    ]);
    const updateBindingsCall = pool.calls.find((call) => call.sql.includes("UPDATE skill_bindings"));
    expect(updateBindingsCall?.sql).toContain("scope_type IN ('team', 'project', 'task', 'user')");
    expect(updateBindingsCall?.params).toEqual(["version-id", "skill-id", TEAM_ID]);
  });

  test("update rejects non-manual skills", async () => {
    const pool = fakePool();
    pool.setSkillRow({ source_kind: "github" });
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const res = await h.update({
      skillRef: "system-skill",
      skillMd: "# System Skill\n\nDo not edit.",
    });

    expect(res.content[0]?.text).toContain("only user-created skills can be updated");
    expect(pool.calls.some((call) => call.sql.includes("UPDATE skills"))).toBe(false);
  });

  // The admin error KPI and chat-health page only count a tool_result whose
  // persisted envelope has `isError` true (admin-errors.ts,
  // admin-chat-health.ts). A failure returned as plain text is invisible there.
  test("a rejected skill update is reported as an MCP error, not plain text", async () => {
    const pool = fakePool();
    pool.setSkillRow({ source_kind: "github" });
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const res = await h.update({ skillRef: "system-skill", skillMd: "# System Skill\n\nDo not edit." });

    expect(res.isError).toBe(true);
  });

  test("a successful skill create is not reported as an MCP error", async () => {
    const pool = fakePool();
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const res = await h.create({
      name: "Launch QA",
      description: "Checklist for launch reviews",
      skillMd: "# Launch QA\n\nReview every launch.",
    });

    expect(res.isError).toBeUndefined();
  });

  test("create rejects a whitespace-only SKILL.md before any catalog write", async () => {
    const pool = fakePool();
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const res = await h.create({
      name: "Blank Skill",
      description: "Must not save",
      skillMd: "  \n",
    });

    expect(res.isError).toBe(true);
    expect(pool.calls.some((call) => call.sql.includes("INSERT INTO skills"))).toBe(false);
  });

  test("list returns readable active system/manual skills and omits private/github", async () => {
    const pool = fakePool();
    pool.setSkillRows([
      {
        id: "public-id",
        slug: "launch-qa",
        name: "Launch QA",
        description: "Checklist",
        source_kind: "manual",
        visibility: "public",
        status: "active",
        owner_team_id: TEAM_ID,
        created_by: USER_ID,
        latest_version_id: "v1",
        latest_version_label: "v1",
      },
      {
        id: "private-other",
        slug: "secret-qa",
        name: "Secret QA",
        description: "Hidden",
        source_kind: "manual",
        visibility: "private",
        status: "active",
        owner_team_id: TEAM_ID,
        created_by: "other-user",
        latest_version_id: "v1",
        latest_version_label: "v1",
      },
    ]);
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const res = await h.list({});
    const payload = JSON.parse(res.content[0]?.text ?? "{}") as {
      skills: Array<{ slug: string; source_kind: string; latest_version_label: string | null }>;
      truncated: boolean;
    };
    expect(payload.skills.map((skill) => skill.slug)).toEqual(["launch-qa"]);
    expect(payload.skills[0]?.latest_version_label).toBe("v1");
    expect(payload.truncated).toBe(false);
    const listSql = pool.calls.find((call) => call.sql.includes("source_kind IN ('system', 'manual')"))?.sql ?? "";
    expect(listSql).toContain("s.source_kind IN ('system', 'manual')");
    expect(listSql).toContain("s.status = 'active'");
    expect(listSql).toContain("s.created_by = $1::uuid");
    expect(listSql).toContain("s.owner_team_id = $2::uuid");
    expect(listSql).toContain("AND sv.skill_id = s.id");
    expect(listSql).toContain("LIMIT 51");
    expect(pool.calls.some((call) => call.sql.includes("INSERT INTO skill_bindings"))).toBe(false);
  });

  test("list returns 50 skills and honestly reports when another readable result exists", async () => {
    const pool = fakePool();
    pool.setSkillRows(
      Array.from({ length: 51 }, (_, index) => ({
        id: `skill-${index}`,
        slug: `skill-${index}`,
        name: `Skill ${index}`,
        description: "Readable skill",
        source_kind: "manual",
        visibility: "private",
        status: "active",
        owner_team_id: TEAM_ID,
        created_by: USER_ID,
        latest_version_id: `version-${index}`,
        latest_version_label: `v${index}`,
      })),
    );
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const res = await h.list({});
    const payload = JSON.parse(res.content[0]?.text ?? "{}") as { skills: unknown[]; truncated: boolean };

    expect(payload.skills).toHaveLength(50);
    expect(payload.truncated).toBe(true);
    expect(pool.calls.find((call) => call.sql.includes("source_kind IN ('system', 'manual')"))?.sql).toContain(
      "LIMIT 51",
    );
  });

  test("read returns exact latest manifest files and does not bind", async () => {
    const pool = fakePool();
    pool.setSkillRow({
      latest_version_id: "version-id",
      latest_version_label: "v2",
      status: "active",
      owner_team_id: TEAM_ID,
    });
    pool.setVersionRows([
      {
        manifest: {
          entrypoint: "SKILL.md",
          files: [{ path: "SKILL.md", content: "# Launch QA\n\nExact saved body." }],
        },
      },
    ]);
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const res = await h.read({ skillRef: "launch-qa-12345678" });
    const payload = JSON.parse(res.content[0]?.text ?? "{}") as {
      slug: string;
      latest_version_label: string;
      files: Array<{ path: string; content: string | null }>;
    };
    expect(payload.slug).toBe("launch-qa-12345678");
    expect(payload.latest_version_label).toBe("v2");
    expect(payload.files).toEqual([{ path: "SKILL.md", content: "# Launch QA\n\nExact saved body." }]);
    expect(pool.calls.find((call) => call.sql.includes("FROM skills"))?.sql).toContain("AND sv.skill_id = s.id");
    const versionCall = pool.calls.find((call) => call.sql.includes("FROM skill_versions"));
    expect(versionCall?.sql).toContain("skill_id = $2");
    expect(versionCall?.params).toEqual(["version-id", "skill-id"]);
    expect(pool.calls.some((call) => call.sql.includes("INSERT INTO skill_bindings"))).toBe(false);
    expect(pool.calls.some((call) => call.sql.includes("UPDATE skill_bindings"))).toBe(false);
  });

  test("read denies a latest version that belongs to a different skill", async () => {
    const pool = fakePool();
    pool.setVersionSkillId("different-skill-id");
    pool.setVersionRows([
      {
        manifest: {
          files: [{ path: "SKILL.md", content: "# Other skill" }],
        },
      },
    ]);
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const res = await h.read({ skillRef: "launch-qa-12345678" });

    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("skill not found");
    expect(pool.calls.find((call) => call.sql.includes("FROM skill_versions"))?.params).toEqual([
      "version-id",
      "skill-id",
    ]);
  });

  test.each([
    ["whitespace alias", " references/guide.md"],
    ["empty segment", "references//guide.md"],
    ["dot segment", "references/./guide.md"],
    ["backslash alias", "references\\guide.md"],
    ["control character", "references/guide.md\n"],
    ["non-NFC spelling", "re\u0301ferences/guide.md"],
  ])("read rejects a %s with the runtime manifest policy", async (_label, unsafePath) => {
    const pool = fakePool();
    pool.setVersionRows([
      {
        manifest: {
          files: [
            { path: "SKILL.md", content: "# Launch QA" },
            { path: unsafePath, content: "unsafe" },
          ],
        },
      },
    ]);
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const res = await h.read({ skillRef: "launch-qa-12345678" });

    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("saved skill manifest is invalid");
  });

  test("read rejects case-folded collisions with the runtime manifest policy", async () => {
    const pool = fakePool();
    pool.setVersionRows([
      {
        manifest: {
          files: [
            { path: "SKILL.md", content: "# Launch QA" },
            { path: "references/Guide.md", content: "first" },
            { path: "references/guide.md", content: "second" },
          ],
        },
      },
    ]);
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const res = await h.read({ skillRef: "launch-qa-12345678" });

    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("saved skill manifest is invalid");
  });

  test.each([
    [
      "more than 16 path segments",
      [
        { path: "SKILL.md", content: "# Launch QA" },
        { path: `${Array.from({ length: 16 }, () => "deep").join("/")}/guide.md`, content: "too deep" },
      ],
    ],
    [
      "a path longer than 512 bytes",
      [
        { path: "SKILL.md", content: "# Launch QA" },
        { path: `${"x".repeat(510)}.md`, content: "too long" },
      ],
    ],
    [
      "33 files",
      [
        { path: "SKILL.md", content: "# Launch QA" },
        ...Array.from({ length: 32 }, (_, index) => ({ path: `file-${index}.md`, content: "" })),
      ],
    ],
    [
      "a file larger than 200 KB",
      [
        { path: "SKILL.md", content: "# Launch QA" },
        { path: "large.md", content: "x".repeat(200_001) },
      ],
    ],
    [
      "more than 2 MiB total",
      [
        { path: "SKILL.md", content: "# Launch QA" },
        ...Array.from({ length: 11 }, (_, index) => ({
          path: `large-${index}.md`,
          content: "x".repeat(200_000),
        })),
      ],
    ],
  ])("read rejects a manifest with %s", async (_label, files) => {
    const pool = fakePool();
    pool.setVersionRows([{ manifest: { files } }]);
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const res = await h.read({ skillRef: "launch-qa-12345678" });

    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("saved skill manifest is invalid");
  });

  test("read reports unauthorized private skills as an MCP error", async () => {
    const pool = fakePool();
    pool.setSkillRow({
      slug: "secret-qa",
      created_by: "other-user",
      visibility: "private",
      source_kind: "manual",
      status: "active",
      owner_team_id: TEAM_ID,
    });
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const res = await h.read({ skillRef: "secret-qa" });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("skill not found");
  });

  test("list and read authorize as the current message author instead of the task owner", async () => {
    const pool = fakePool();
    pool.setActorUserId("55555555-5555-4555-8555-555555555555");
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const listed = await h.list({});
    const payload = JSON.parse(listed.content[0]?.text ?? "{}") as { skills: unknown[] };
    expect(payload.skills).toEqual([]);

    const read = await h.read({ skillRef: "launch-qa-12345678" });
    expect(read.isError).toBe(true);
    expect(read.content[0]?.text).toContain("skill not found");
    expect(pool.calls.filter((call) => call.sql.includes("JOIN agent_messages"))).toHaveLength(2);
  });

  test("read fails honestly when the latest manual version has no non-empty SKILL.md", async () => {
    const pool = fakePool();
    pool.setVersionRows([
      {
        manifest: {
          entrypoint: "SKILL.md",
          files: [
            { path: "SKILL.md", content: "  \n" },
            { path: "notes.md", content: "Fallback text must not become the handbook." },
          ],
        },
      },
    ]);
    const h = createSkillHandlers({ pool: pool as unknown as PgPool, currentMessageId: "message-id" }, fakeSession());

    const res = await h.read({ skillRef: "launch-qa-12345678" });

    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("saved skill has no SKILL.md");
  });
});
