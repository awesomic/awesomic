import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";
import { canReadSkill } from "@/skills/skill-access.ts";
import { createSkillsRoutes, MANAGED_SKILL_SCOPES } from "../skills.ts";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const SKILL_ID = "33333333-3333-4333-8333-333333333333";
const TASK_ID = "44444444-4444-4444-8444-444444444444";

const authCtx: AuthContext = {
  userId: USER_ID,
  email: "user@test.local",
  name: "User",
  userRole: "user",
  sessionToken: "token",
  teamId: TEAM_ID,
  teamName: "Team",
  teamRole: "member",
};

function skillRow(overrides: Record<string, unknown> = {}) {
  return {
    id: SKILL_ID,
    slug: "artifact-planning",
    name: "Artifact Planning",
    description: "Choose the right artifact shape.",
    long_description: null,
    kind: "skill",
    owner_team_id: null,
    created_by: null,
    visibility: "public",
    category: "Project Ops",
    tags: ["artifacts"],
    source_kind: "system",
    source_url: null,
    source_repo: null,
    source_path: "worker-engine/src/agent/capabilities/skills/artifact-planning",
    license: "Awesomic system",
    status: "active",
    latest_version_id: null,
    latest_version_label: null,
    validation_status: null,
    risk_level: null,
    file_count: null,
    size_bytes: null,
    source_commit_sha: null,
    likes_count: 3,
    installs_count: 1,
    runs_count: 7,
    active_users_30d: 2,
    last_used_at: null,
    liked_by_me: false,
    installed: false,
    created_at: "2026-05-26T10:00:00Z",
    updated_at: "2026-05-26T10:00:00Z",
    cover_url: null,
    cover_poster_url: null,
    ...overrides,
  };
}

function poolWithRows(rows: unknown[][]) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    return { rows: rows.shift() ?? [] };
  };
  return {
    calls,
    query,
    connect: async () => ({
      query,
      release: () => undefined,
    }),
  };
}

function bindingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "55555555-5555-4555-8555-555555555555",
    skill_id: SKILL_ID,
    version_id: null,
    team_id: TEAM_ID,
    scope_type: "task",
    scope_id: TASK_ID,
    enabled: true,
    priority: 0,
    created_at: "2026-05-26T10:05:00Z",
    ...overrides,
  };
}

describe("createSkillsRoutes", () => {
  let tempRoot: string | null = null;

  afterEach(async () => {
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
      tempRoot = null;
    }
  });

  test("lists readable skills with stats and liked state", async () => {
    const pool = poolWithRows([[skillRow({ liked_by_me: true })]]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.listSkills(new Request("http://x/skills?q=artifact&sort=popular"), authCtx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { skills: Array<Record<string, unknown>> };
    expect(body.skills).toHaveLength(1);
    expect(body.skills[0]).toMatchObject({
      slug: "artifact-planning",
      likes_count: 3,
      liked_by_me: true,
      active_users_30d: 2,
    });
    expect(pool.calls[0]?.params).toContain("%artifact%");
    expect(pool.calls[0]?.sql).toContain("s.visibility IN ('public', 'community') AND s.status = 'active'");
    expect(pool.calls[0]?.sql).toContain("s.kind = $3");
    expect(pool.calls[0]?.params).toContain("skill");
  });

  test("returns a skill's optional cover and poster on the wire", async () => {
    const cover = `/skills/${SKILL_ID}/cover/66666666-6666-4666-8666-666666666666.mp4`;
    const poster = `/skills/${SKILL_ID}/cover/77777777-7777-4777-8777-777777777777.webp`;
    const pool = poolWithRows([[skillRow({ cover_url: cover, cover_poster_url: poster })], [skillRow()]]);
    const routes = createSkillsRoutes({ pool: pool as never });
    const listed = await routes.listSkills(new Request("http://x/skills"), authCtx);
    await expect(listed.json()).resolves.toMatchObject({ skills: [{ cover_url: cover, cover_poster_url: poster }] });
    expect(pool.calls[0]?.sql).toContain("s.cover_url,");
    const single = await routes.getSkill(new Request(`http://x/skills/${SKILL_ID}`), authCtx);
    await expect(single.json()).resolves.toMatchObject({ skill: { cover_url: null, cover_poster_url: null } });
  });

  test("filters prompts explicitly", async () => {
    const pool = poolWithRows([[skillRow({ kind: "prompt" })]]);
    const routes = createSkillsRoutes({ pool: pool as never });
    const res = await routes.listSkills(new Request("http://x/skills?kind=prompt"), authCtx);
    await expect(res.json()).resolves.toMatchObject({ skills: [{ kind: "prompt" }] });
    expect(pool.calls[0]?.params).toContain("prompt");
  });

  test("lists task-scoped installed state when a chat scope is provided", async () => {
    const pool = poolWithRows([[skillRow({ installed: true })]]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.listSkills(
      new Request(`http://x/skills?scope_type=task&scope_id=${TASK_ID}&installed=true`),
      authCtx,
    );
    const body = (await res.json()) as { skills: Array<Record<string, unknown>> };
    expect(body.skills[0]).toMatchObject({ installed: true });
    expect(pool.calls[0]?.params).toEqual([TEAM_ID, USER_ID, TASK_ID, "skill"]);
    expect(pool.calls[0]?.sql).toContain("sb.scope_type = 'task'");
    expect(pool.calls[0]?.sql).toContain("sb.scope_id = $3");
  });

  test("project-scoped installed includes team All-projects or this project", async () => {
    const projectId = "66666666-6666-4666-8666-666666666666";
    const pool = poolWithRows([
      [{ team_id: TEAM_ID, visibility: "team", default_access: "view", created_by: null }],
      [],
      [skillRow({ installed: true })],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.listSkills(
      new Request(`http://x/skills?scope_type=project&scope_id=${projectId}&installed=true`),
      authCtx,
    );
    expect(res.status).toBe(200);
    const sql = pool.calls.at(-1)?.sql ?? "";
    expect(sql).toContain("sb.scope_type = 'team' AND sb.scope_id IS NULL");
    expect(sql).toContain("sb.scope_type = 'project' AND sb.scope_id = $3");
    expect(sql).not.toContain("sb.scope_type = 'task'");
    expect(pool.calls.at(-1)?.params).toEqual([TEAM_ID, USER_ID, projectId, "skill"]);
  });

  test("project-scoped list for a cross-team collaborator reads the project's team skills", async () => {
    const projectId = "66666666-6666-4666-8666-666666666666";
    const projectTeamId = "77777777-7777-4777-8777-777777777777";
    const pool = poolWithRows([
      [{ team_id: projectTeamId, visibility: "private", default_access: "view", created_by: "client-owner" }],
      [{ role: "viewer" }],
      // Still a member of the project's team, working from their own current team.
      [{ has_project_team_membership: true, has_task_as_creator: false }],
      [skillRow({ installed: true })],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.listSkills(
      new Request(`http://x/skills?scope_type=project&scope_id=${projectId}&installed=true`),
      authCtx,
    );
    expect(res.status).toBe(200);
    expect(pool.calls.at(-1)?.params).toEqual([projectTeamId, USER_ID, projectId, "skill"]);
  });

  test("project-scoped list keeps the caller's team when the project is not visible to them", async () => {
    const projectId = "66666666-6666-4666-8666-666666666666";
    const pool = poolWithRows([
      [
        {
          team_id: "77777777-7777-4777-8777-777777777777",
          visibility: "private",
          default_access: "view",
          created_by: null,
        },
      ],
      [],
      [{ exists: false }],
      [skillRow()],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    await routes.listSkills(new Request(`http://x/skills?scope_type=project&scope_id=${projectId}`), authCtx);
    expect(pool.calls.at(-1)?.params).toEqual([TEAM_ID, USER_ID, projectId, "skill"]);
  });

  test("denies cross-team private skill detail", async () => {
    const pool = poolWithRows([
      [skillRow({ owner_team_id: "99999999-9999-4999-8999-999999999999", visibility: "private" })],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    await expect(routes.getSkill(new Request("http://x/skills/artifact-planning"), authCtx)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  test("allows teammates to read team-owned public draft skills", async () => {
    const pool = poolWithRows([[skillRow({ created_by: "999", owner_team_id: TEAM_ID, status: "draft" })]]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.getSkill(new Request("http://x/skills/artifact-planning"), authCtx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { skill: Record<string, unknown> };
    expect(body.skill).toMatchObject({ owner_team_id: TEAM_ID, status: "draft", visibility: "public" });
  });

  test("returns system SKILL.md content from disk", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "somic-skills-"));
    await mkdir(join(tempRoot, "artifact-planning"), { recursive: true });
    await writeFile(
      join(tempRoot, "artifact-planning", "SKILL.md"),
      "# Artifact Planning\n\nUse files deliberately.\n",
    );
    const pool = poolWithRows([[skillRow()]]);
    const routes = createSkillsRoutes({ pool: pool as never, systemSkillsRoot: tempRoot });

    const res = await routes.getSkillFiles(new Request("http://x/skills/artifact-planning/files"), authCtx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      entrypoint: string;
      files: Array<{ path: string; size_bytes: number; content: string | null }>;
    };
    expect(body.entrypoint).toBe("SKILL.md");
    expect(body.files).toEqual([
      { path: "SKILL.md", size_bytes: 45, content: "# Artifact Planning\n\nUse files deliberately.\n" },
    ]);
  });

  test("like is idempotent and returns the refreshed skill", async () => {
    const pool = poolWithRows([[skillRow()], [], [], [skillRow({ liked_by_me: true, likes_count: 4 })]]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.likeSkill(
      new Request("http://x/skills/artifact-planning/like", { method: "POST" }),
      authCtx,
    );
    const body = (await res.json()) as { skill: Record<string, unknown> };
    expect(body.skill).toMatchObject({ liked_by_me: true, likes_count: 4 });
    expect(pool.calls[1]?.sql).toContain("ON CONFLICT (skill_id, user_id) DO NOTHING");
    expect(pool.calls[2]?.sql).toContain("likes_count");
  });

  test("binds a system skill to a chat task and returns refreshed installed state", async () => {
    const pool = poolWithRows([
      [skillRow()],
      [{ created_by: USER_ID, team_id: TEAM_ID }],
      [bindingRow()],
      [],
      [skillRow({ installed: true, installs_count: 2 })],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.bindSkillToTask(
      new Request("http://x/skills/artifact-planning/bindings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope_type: "task", scope_id: TASK_ID }),
      }),
      authCtx,
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as { binding: Record<string, unknown>; skill: Record<string, unknown> };
    expect(body.binding).toMatchObject({ scope_type: "task", scope_id: TASK_ID, skill_id: SKILL_ID });
    expect(body.skill).toMatchObject({ slug: "artifact-planning", installed: true, installs_count: 2 });
    expect(pool.calls[2]?.sql).toContain("INSERT INTO skill_bindings");
    expect(pool.calls[2]?.sql).toContain("ON CONFLICT");
    expect(pool.calls[2]?.params).toEqual([
      SKILL_ID,
      null,
      TEAM_ID,
      "task",
      TASK_ID,
      JSON.stringify({ mode: "pinned" }),
      USER_ID,
    ]);
  });

  test("binds a system skill to a project as an available slash skill", async () => {
    const projectId = "66666666-6666-4666-8666-666666666666";
    const pool = poolWithRows([
      [skillRow()],
      [
        {
          id: projectId,
          visibility: "team",
          default_access: "edit",
          created_by: USER_ID,
        },
      ],
      [],
      [bindingRow({ scope_type: "project", scope_id: projectId })],
      [],
      [skillRow({ installed: true, installs_count: 2 })],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.bindSkillToTask(
      new Request("http://x/skills/artifact-planning/bindings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope_type: "project", scope_id: projectId }),
      }),
      authCtx,
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as { binding: Record<string, unknown>; skill: Record<string, unknown> };
    expect(body.binding).toMatchObject({ scope_type: "project", scope_id: projectId, skill_id: SKILL_ID });
    expect(body.skill).toMatchObject({ installed: true });
    expect(pool.calls[3]?.sql).toContain("INSERT INTO skill_bindings");
    expect(pool.calls[3]?.params).toEqual([
      SKILL_ID,
      null,
      TEAM_ID,
      "project",
      projectId,
      JSON.stringify({ mode: "available", slash_enabled: true }),
      USER_ID,
    ]);
  });

  test("unbinds a skill from a task and returns refreshed installed=false state", async () => {
    const pool = poolWithRows([
      [skillRow({ installed: true })],
      [{ created_by: USER_ID, team_id: TEAM_ID }],
      [],
      [],
      [skillRow({ installed: false, installs_count: 0 })],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.unbindSkillFromTask(
      new Request(`http://x/skills/artifact-planning/bindings?scope_type=task&scope_id=${TASK_ID}`, {
        method: "DELETE",
      }),
      authCtx,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { skill: Record<string, unknown> };
    expect(body.skill).toMatchObject({ slug: "artifact-planning", installed: false, installs_count: 0 });
    expect(pool.calls[2]?.sql).toContain("UPDATE skill_bindings");
    expect(pool.calls[2]?.sql).toContain("enabled = FALSE");
    expect(pool.calls[2]?.params).toEqual([SKILL_ID, TEAM_ID, "task", TASK_ID]);
  });

  test("binds a skill to the whole team (All projects) with team scope", async () => {
    const pool = poolWithRows([
      [skillRow()],
      [bindingRow({ scope_type: "team", scope_id: null })],
      [],
      [skillRow({ installed: true, installs_count: 1 })],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.bindSkillToTask(
      new Request("http://x/skills/artifact-planning/bindings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope_type: "team" }),
      }),
      { ...authCtx, teamRole: "admin" },
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as { skill: Record<string, unknown> };
    expect(body.skill).toMatchObject({ installed: true });
    const insert = pool.calls.find((c) => c.sql.includes("INSERT INTO skill_bindings"));
    expect(insert?.params).toEqual([
      SKILL_ID,
      null,
      TEAM_ID,
      "team",
      null,
      JSON.stringify({ mode: "available", slash_enabled: true }),
      USER_ID,
    ]);
  });

  test("rejects team scope for a regular member", async () => {
    const pool = poolWithRows([[skillRow()]]);
    const routes = createSkillsRoutes({ pool: pool as never });
    await expect(
      routes.bindSkillToTask(
        new Request("http://x/skills/artifact-planning/bindings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope_type: "team" }),
        }),
        authCtx,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(pool.calls.some((call) => call.sql.includes("INSERT INTO skill_bindings"))).toBe(false);
  });

  test("binds user scope only to the signed-in user", async () => {
    const pool = poolWithRows([
      [skillRow()],
      [bindingRow({ scope_type: "user", scope_id: USER_ID })],
      [],
      [skillRow({ installed: true })],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });
    const res = await routes.bindSkillToTask(
      new Request("http://x/skills/artifact-planning/bindings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope_type: "user" }),
      }),
      authCtx,
    );
    expect(res.status).toBe(201);
    expect(pool.calls.find((call) => call.sql.includes("INSERT INTO skill_bindings"))?.params).toEqual([
      SKILL_ID,
      null,
      TEAM_ID,
      "user",
      USER_ID,
      JSON.stringify({ mode: "available", slash_enabled: true }),
      USER_ID,
    ]);
    const otherUser = "99999999-9999-4999-8999-999999999999";
    await expect(
      routes.bindSkillToTask(
        new Request("http://x/skills/artifact-planning/bindings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope_type: "user", scope_id: otherUser }),
        }),
        authCtx,
      ),
    ).rejects.toThrow("user scope can only target the signed-in user");
  });

  test("unbinds a team-scoped skill (All projects) with NULL scope match", async () => {
    const pool = poolWithRows([
      [skillRow({ installed: true })],
      [],
      [],
      [skillRow({ installed: false, installs_count: 0 })],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.unbindSkillFromTask(
      new Request("http://x/skills/artifact-planning/bindings?scope_type=team", { method: "DELETE" }),
      { ...authCtx, teamRole: "admin" },
    );

    expect(res.status).toBe(200);
    const update = pool.calls.find((c) => c.sql.includes("UPDATE skill_bindings"));
    expect(update?.sql).toContain("scope_id IS NOT DISTINCT FROM");
    expect(update?.params).toEqual([SKILL_ID, TEAM_ID, "team", null]);
  });

  test("lists a skill's current enabled bindings", async () => {
    const pool = poolWithRows([
      [skillRow()],
      [bindingRow({ scope_type: "team", scope_id: null }), bindingRow({ scope_type: "project", scope_id: TASK_ID })],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.listSkillBindings(
      new Request("http://x/skills/artifact-planning/bindings", { method: "GET" }),
      authCtx,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { bindings: Array<Record<string, unknown>> };
    expect(body.bindings).toHaveLength(2);
    expect(body.bindings.map((b) => b.scope_type)).toEqual(["team", "project"]);
  });

  test("rejects an unbind request without a valid scope", async () => {
    const pool = poolWithRows([]);
    const routes = createSkillsRoutes({ pool: pool as never });

    await expect(
      routes.unbindSkillFromTask(
        new Request("http://x/skills/artifact-planning/bindings", { method: "DELETE" }),
        authCtx,
      ),
    ).rejects.toThrow("scope_type must be user, team, task, or project");
    expect(pool.calls).toHaveLength(0);
  });

  test("creates a manual skill and binds it to the selected project", async () => {
    const projectId = "66666666-6666-4666-8666-666666666666";
    const versionId = "77777777-7777-4777-8777-777777777777";
    const pool = poolWithRows([
      [
        {
          id: projectId,
          visibility: "team",
          default_access: "edit",
          created_by: USER_ID,
        },
      ],
      [],
      [],
      [{ id: "88888888-8888-4888-8888-888888888888" }],
      [{ id: versionId }],
      [],
      [],
      [],
      [
        skillRow({
          id: "88888888-8888-4888-8888-888888888888",
          slug: "launch-qa-12345678",
          name: "Launch QA",
          description: "Reusable launch review rules.",
          source_kind: "manual",
          visibility: "private",
          owner_team_id: TEAM_ID,
          created_by: USER_ID,
          latest_version_id: versionId,
          validation_status: "pending",
          file_count: 1,
          size_bytes: 11,
          installed: true,
        }),
      ],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.createSkill(
      new Request("http://x/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Launch QA",
          description: "Reusable launch review rules.",
          content: "# Launch QA",
          visibility: "private",
          project_id: projectId,
        }),
      }),
      authCtx,
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as { skill: Record<string, unknown> };
    expect(body.skill).toMatchObject({
      name: "Launch QA",
      source_kind: "manual",
      visibility: "private",
      installed: true,
    });
    expect(pool.calls[2]?.sql).toBe("BEGIN");
    expect(pool.calls[3]?.sql).toContain("INSERT INTO skills");
    expect(pool.calls[4]?.sql).toContain("INSERT INTO skill_versions");
    expect(pool.calls[6]?.sql).toContain("INSERT INTO skill_bindings");
    expect(pool.calls[7]?.sql).toBe("COMMIT");
  });

  test("rolls back manual skill creation when version creation fails", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const query = async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes("INSERT INTO skills")) {
        return { rows: [{ id: "88888888-8888-4888-8888-888888888888" }] };
      }
      if (sql.includes("INSERT INTO skill_versions")) {
        throw new Error("version insert failed");
      }
      return { rows: [] };
    };
    const routes = createSkillsRoutes({
      pool: {
        calls,
        query,
        connect: async () => ({
          query,
          release: () => undefined,
        }),
      } as never,
    });

    await expect(
      routes.createSkill(
        new Request("http://x/skills", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "Launch QA",
            description: "Reusable launch review rules.",
            content: "# Launch QA",
            visibility: "team",
          }),
        }),
        authCtx,
      ),
    ).rejects.toThrow("version insert failed");
    expect(calls.map((call) => call.sql)).toContain("ROLLBACK");
  });

  test("creates text-only prompts and caps their content at 8 KiB", async () => {
    const pool = poolWithRows([
      [],
      [{ id: "88888888-8888-4888-8888-888888888888" }],
      [{ id: "77777777-7777-4777-8777-777777777777" }],
      [],
      [],
      [skillRow({ kind: "prompt", source_kind: "manual", created_by: USER_ID, owner_team_id: TEAM_ID })],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });
    const res = await routes.createSkill(
      new Request("http://x/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Launch prompt",
          description: "A concise launch prompt.",
          content: "Review this launch.",
          kind: "prompt",
          visibility: "team",
        }),
      }),
      authCtx,
    );
    expect(res.status).toBe(201);
    expect(pool.calls.find((call) => call.sql.includes("INSERT INTO skills"))?.params).toContain("prompt");

    for (const body of [
      { content: "x".repeat(8 * 1024 + 1) },
      { content: "ok", files: [{ path: "SKILL.md", content: "not allowed" }] },
    ]) {
      await expect(
        routes.createSkill(
          new Request("http://x/skills", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: "Launch prompt",
              description: "A concise launch prompt.",
              kind: "prompt",
              visibility: "team",
              ...body,
            }),
          }),
          authCtx,
        ),
      ).rejects.toBeInstanceOf(ValidationError);
    }
  });

  test("a user cannot make a skill or prompt public: skills take private or team, prompts team", async () => {
    const routes = createSkillsRoutes({ pool: poolWithRows([]) as never });
    const create = (body: Record<string, unknown>) =>
      routes.createSkill(
        new Request("http://x/skills", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Launch", description: "Launch rules.", content: "# Launch", ...body }),
        }),
        authCtx,
      );
    await expect(create({ visibility: "public" })).rejects.toThrow("visibility must be private or team");
    await expect(create({ visibility: "community" })).rejects.toThrow("visibility must be private or team");
    await expect(create({ kind: "prompt", visibility: "public" })).rejects.toThrow("prompt visibility must be team");
    await expect(create({ kind: "prompt", visibility: "private" })).rejects.toThrow("prompt visibility must be team");
  });

  test("editing cannot make a team skill public", async () => {
    const pool = poolWithRows([
      [skillRow({ source_kind: "manual", owner_team_id: TEAM_ID, created_by: USER_ID, visibility: "team" })],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });
    await expect(
      routes.updateSkill(
        new Request(`http://x/skills/${SKILL_ID}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "Launch",
            description: "Launch rules.",
            content: "# Launch",
            visibility: "public",
          }),
        }),
        authCtx,
      ),
    ).rejects.toThrow("visibility must be private or team");
    expect(pool.calls.some((call) => call.sql.includes("UPDATE skills"))).toBe(false);
  });

  test("an already public prompt cannot stay public on edit", async () => {
    const pool = poolWithRows([
      [
        skillRow({
          source_kind: "manual",
          kind: "prompt",
          owner_team_id: TEAM_ID,
          created_by: USER_ID,
          visibility: "public",
        }),
      ],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });
    await expect(
      routes.updateSkill(
        new Request(`http://x/skills/${SKILL_ID}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "Launch",
            description: "Launch rules.",
            content: "# Launch",
            visibility: "public",
          }),
        }),
        authCtx,
      ),
    ).rejects.toThrow("prompt visibility must be team");
    expect(pool.calls.some((call) => call.sql.includes("UPDATE skills"))).toBe(false);
  });

  test("an already public skill stays public when its owner edits it", async () => {
    const versionId = "99999999-9999-4999-8999-999999999999";
    const publicRow = { source_kind: "manual", owner_team_id: TEAM_ID, created_by: USER_ID, visibility: "public" };
    const pool = poolWithRows([
      [skillRow(publicRow)],
      [],
      [],
      [{ count: "1" }],
      [{ id: versionId }],
      [],
      [],
      [],
      [skillRow({ ...publicRow, latest_version_id: versionId })],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });
    const res = await routes.updateSkill(
      new Request(`http://x/skills/${SKILL_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Launch",
          description: "Launch rules.",
          content: "# Launch",
          visibility: "public",
        }),
      }),
      authCtx,
    );
    expect(res.status).toBe(200);
    const update = pool.calls.find((call) => call.sql.includes("UPDATE skills"));
    expect(update?.params).toContain("public");
  });

  test("updates an owned manual skill and refreshes enabled binding versions", async () => {
    const oldVersionId = "77777777-7777-4777-8777-777777777777";
    const newVersionId = "99999999-9999-4999-8999-999999999999";
    const pool = poolWithRows([
      [
        skillRow({
          source_kind: "manual",
          slug: "launch-qa-12345678",
          owner_team_id: TEAM_ID,
          created_by: USER_ID,
          visibility: "private",
          latest_version_id: oldVersionId,
        }),
      ],
      [],
      [],
      [{ count: "1" }],
      [{ id: newVersionId }],
      [],
      [],
      [],
      [
        skillRow({
          source_kind: "manual",
          slug: "launch-qa-12345678",
          name: "Launch QA updated",
          description: "Reusable updated launch rules.",
          owner_team_id: TEAM_ID,
          created_by: USER_ID,
          visibility: "team",
          latest_version_id: newVersionId,
          validation_status: "pending",
          file_count: 1,
          size_bytes: 22,
        }),
      ],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.updateSkill(
      new Request("http://x/skills/launch-qa-12345678", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Launch QA updated",
          description: "Reusable updated launch rules.",
          long_description: "Use this before launch.",
          content: "# Launch QA\n\nUpdated.",
          visibility: "team",
          category: "Project Ops",
          tags: ["qa"],
        }),
      }),
      authCtx,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { skill: Record<string, unknown> };
    expect(body.skill).toMatchObject({
      name: "Launch QA updated",
      source_kind: "manual",
      visibility: "team",
      latest_version_id: newVersionId,
    });
    expect(pool.calls[4]?.sql).toContain("INSERT INTO skill_versions");
    expect(pool.calls[5]?.sql).toContain("UPDATE skills");
    expect(pool.calls[6]?.sql).toContain("UPDATE skill_bindings");
    expect(pool.calls[6]?.params).toEqual([newVersionId, SKILL_ID, TEAM_ID]);
  });

  test.each([
    [
      "more than 32 files",
      [
        { path: "SKILL.md", content: "# Launch QA" },
        ...Array.from({ length: 32 }, (_, index) => ({
          path: `file-${index}.md`,
          content: "",
        })),
      ],
    ],
    [
      "a non-canonical path alias",
      [
        { path: "SKILL.md", content: "# Launch QA" },
        { path: "references//guide.md", content: "guide" },
      ],
    ],
    [
      "a case-folded duplicate",
      [
        { path: "SKILL.md", content: "# Launch QA" },
        { path: "skill.md", content: "alias" },
      ],
    ],
    ["a lowercase handbook alias", [{ path: "skill.md", content: "# Launch QA" }]],
    ["a blank canonical handbook", [{ path: "SKILL.md", content: "  \n" }]],
  ])("rejects manual skill edits with %s", async (_label, files) => {
    const pool = poolWithRows([
      [
        skillRow({
          source_kind: "manual",
          slug: "launch-qa-12345678",
          owner_team_id: TEAM_ID,
          created_by: USER_ID,
          visibility: "private",
        }),
      ],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    await expect(
      routes.updateSkill(
        new Request("http://x/skills/launch-qa-12345678", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "Launch QA",
            description: "Reusable launch rules.",
            content: "# Launch QA",
            files,
            visibility: "private",
            category: "Project Ops",
          }),
        }),
        authCtx,
      ),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(pool.calls).toHaveLength(1);
  });

  test("reuses an existing manual skill version when edited content is unchanged", async () => {
    const versionId = "77777777-7777-4777-8777-777777777777";
    const pool = poolWithRows([
      [
        skillRow({
          source_kind: "manual",
          slug: "launch-qa-12345678",
          owner_team_id: TEAM_ID,
          created_by: USER_ID,
          visibility: "private",
          latest_version_id: versionId,
        }),
      ],
      [],
      [{ id: versionId }],
      [],
      [],
      [],
      [
        skillRow({
          source_kind: "manual",
          slug: "launch-qa-12345678",
          name: "Launch QA updated",
          owner_team_id: TEAM_ID,
          created_by: USER_ID,
          visibility: "private",
          latest_version_id: versionId,
        }),
      ],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.updateSkill(
      new Request("http://x/skills/launch-qa-12345678", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Launch QA updated",
          description: "Reusable launch review rules.",
          content: "# Launch QA",
          visibility: "private",
          category: "Project Ops",
          tags: ["qa"],
        }),
      }),
      authCtx,
    );

    expect(res.status).toBe(200);
    expect(pool.calls.some((call) => call.sql.includes("INSERT INTO skill_versions"))).toBe(false);
    expect(pool.calls.some((call) => call.sql.includes("UPDATE skills"))).toBe(true);
  });

  test("rejects manual skill edits from non-creators", async () => {
    const pool = poolWithRows([
      [
        skillRow({
          source_kind: "manual",
          slug: "launch-qa-12345678",
          owner_team_id: TEAM_ID,
          created_by: "99999999-9999-4999-8999-999999999999",
          visibility: "team",
        }),
      ],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    await expect(
      routes.updateSkill(
        new Request("http://x/skills/launch-qa-12345678", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "Launch QA updated",
            description: "Reusable launch review rules.",
            content: "# Launch QA",
            visibility: "team",
            category: "Project Ops",
          }),
        }),
        authCtx,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  test("returns manual SKILL.md content from the stored version manifest", async () => {
    const versionId = "77777777-7777-4777-8777-777777777777";
    const pool = poolWithRows([
      [
        skillRow({
          source_kind: "manual",
          slug: "launch-qa-12345678",
          owner_team_id: TEAM_ID,
          created_by: USER_ID,
          latest_version_id: versionId,
        }),
      ],
      [
        {
          manifest: {
            entrypoint: "SKILL.md",
            files: [{ path: "SKILL.md", size_bytes: 11, content: "# Launch QA" }],
          },
        },
      ],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.getSkillFiles(new Request("http://x/skills/launch-qa-12345678/files"), authCtx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entrypoint: string; files: Array<{ path: string; content: string }> };
    expect(body.entrypoint).toBe("SKILL.md");
    expect(body.files[0]).toMatchObject({ path: "SKILL.md", content: "# Launch QA" });
    expect(pool.calls[0]?.sql).toContain("AND sv.skill_id = s.id");
    expect(pool.calls[1]?.sql).toContain("AND skill_id = $2");
    expect(pool.calls[1]?.params).toEqual([versionId, SKILL_ID]);
  });

  test("previews an explicitly frozen version instead of the current latest version", async () => {
    const latestVersionId = "77777777-7777-4777-8777-777777777777";
    const frozenVersionId = "88888888-8888-4888-8888-888888888888";
    const pool = poolWithRows([
      [
        skillRow({
          source_kind: "manual",
          slug: "launch-qa-12345678",
          owner_team_id: TEAM_ID,
          created_by: USER_ID,
          latest_version_id: latestVersionId,
        }),
      ],
      [
        {
          manifest: {
            entrypoint: "SKILL.md",
            files: [{ path: "SKILL.md", content: "# Frozen v1" }],
          },
        },
      ],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.getSkillFiles(
      new Request(`http://x/skills/launch-qa-12345678/files?version_id=${frozenVersionId}`),
      authCtx,
    );

    expect(res.status).toBe(200);
    expect(pool.calls[1]?.params).toEqual([frozenVersionId, SKILL_ID]);
    await expect(res.json()).resolves.toMatchObject({ files: [{ path: "SKILL.md", content: "# Frozen v1" }] });
  });

  test.each([
    ["a lowercase handbook", { entrypoint: "SKILL.md", files: [{ path: "skill.md", content: "# Alias" }] }],
    ["a blank handbook", { entrypoint: "SKILL.md", files: [{ path: "SKILL.md", content: "  \n" }] }],
    ["a mismatched entrypoint", { entrypoint: "skill.md", files: [{ path: "SKILL.md", content: "# Skill" }] }],
  ])("rejects preview manifests with %s", async (_label, manifest) => {
    const versionId = "77777777-7777-4777-8777-777777777777";
    const pool = poolWithRows([
      [
        skillRow({
          source_kind: "manual",
          owner_team_id: TEAM_ID,
          created_by: USER_ID,
          latest_version_id: versionId,
        }),
      ],
      [{ manifest }],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    await expect(
      routes.getSkillFiles(new Request("http://x/skills/artifact-planning/files"), authCtx),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test("refuses a manual version that is not owned by the authorized skill", async () => {
    const versionId = "77777777-7777-4777-8777-777777777777";
    const pool = poolWithRows([
      [
        skillRow({
          source_kind: "manual",
          slug: "launch-qa-12345678",
          owner_team_id: TEAM_ID,
          created_by: USER_ID,
          latest_version_id: versionId,
        }),
      ],
      [],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    await expect(
      routes.getSkillFiles(new Request("http://x/skills/launch-qa-12345678/files"), authCtx),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(pool.calls[1]?.sql).toContain("AND skill_id = $2");
    expect(pool.calls[1]?.params).toEqual([versionId, SKILL_ID]);
  });

  test("pins the managed skill scope wire values", () => {
    expect(MANAGED_SKILL_SCOPES).toEqual(["team", "project", "task", "user"]);
  });

  test("canReadSkill is creator-or-teammate-non-private-or-public-active", () => {
    const actor = { userId: USER_ID, teamId: TEAM_ID };
    expect(
      canReadSkill({ created_by: USER_ID, owner_team_id: TEAM_ID, status: "active", visibility: "private" }, actor),
    ).toBe(true);
    expect(
      canReadSkill({ created_by: "other", owner_team_id: TEAM_ID, status: "active", visibility: "private" }, actor),
    ).toBe(false);
    expect(
      canReadSkill({ created_by: "other", owner_team_id: TEAM_ID, status: "active", visibility: "team" }, actor),
    ).toBe(true);
    expect(
      canReadSkill(
        {
          created_by: "other",
          owner_team_id: "99999999-9999-4999-8999-999999999999",
          status: "active",
          visibility: "public",
        },
        actor,
      ),
    ).toBe(true);
    expect(
      canReadSkill({ created_by: "other", owner_team_id: TEAM_ID, status: "archived", visibility: "team" }, actor),
    ).toBe(false);
  });

  test("default installed state excludes prompt/agent runtime bindings", async () => {
    const pool = poolWithRows([[skillRow()]]);
    const routes = createSkillsRoutes({ pool: pool as never });

    await routes.listSkills(new Request("http://x/skills"), authCtx);
    expect(pool.calls[0]?.sql).toContain("sb.scope_type IN ('team', 'project', 'task')");
  });

  test("listSkillBindings filters out prompt/agent runtime scopes", async () => {
    const pool = poolWithRows([[skillRow()], [bindingRow()]]);
    const routes = createSkillsRoutes({ pool: pool as never });

    const res = await routes.listSkillBindings(
      new Request("http://x/skills/artifact-planning/bindings", { method: "GET" }),
      authCtx,
    );

    expect(res.status).toBe(200);
    expect(pool.calls[1]?.sql).toContain("scope_type IN ('team', 'project', 'task', 'user')");
  });

  test("install count excludes prompt/agent runtime bindings", async () => {
    const pool = poolWithRows([
      [skillRow()],
      [{ created_by: USER_ID, team_id: TEAM_ID }],
      [bindingRow()],
      [],
      [skillRow({ installed: true, installs_count: 2 })],
    ]);
    const routes = createSkillsRoutes({ pool: pool as never });

    await routes.bindSkillToTask(
      new Request("http://x/skills/artifact-planning/bindings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope_type: "task", scope_id: TASK_ID }),
      }),
      authCtx,
    );

    const statsCall = pool.calls.find((c) => c.sql.includes("INSERT INTO skill_stats"));
    expect(statsCall?.sql).toContain("scope_type IN ('team', 'project', 'task', 'user')");
  });

  test("rejects GitHub skills until package materialization exists", async () => {
    const pool = poolWithRows([[skillRow({ source_kind: "github", slug: "humanizer" })]]);
    const routes = createSkillsRoutes({ pool: pool as never });

    await expect(
      routes.bindSkillToTask(
        new Request("http://x/skills/humanizer/bindings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope_type: "task", scope_id: TASK_ID }),
        }),
        authCtx,
      ),
    ).rejects.toThrow("Only Awesomic and manual skills can be enabled right now");
  });
});
